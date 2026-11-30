// Inbox adapter.
//
// The pipeline must not know where email comes from or where replies go. Today
// it is a JSON file; tomorrow it is Gmail; for a different client it may be
// Outlook or a helpdesk API. All of those are the same four operations:
//
//     fetch()            -> messages to triage
//     createDraft(m, t)  -> put a suggested reply where a human will see it
//     send(m, t)         -> deliver to the customer            [GUARDED]
//     label(m, name)     -> mark the message for a human workflow
//
// Defining that seam is what keeps adding a mailbox provider small. Without it, "add Gmail" means
// editing the pipeline, the eval harness and the tests; with it, Gmail is one new
// file and a config change, and every existing test keeps running against the
// file-based inbox with no network.
//
// THE SAFETY PROPERTY LIVES HERE, NOT IN THE CALLER:
// every adapter's send() refuses unless delivery mode is explicitly "send".
// Shadow and draft modes make sending IMPOSSIBLE rather than merely unused, so
// no bug, misconfiguration or future refactor upstream can produce an email a
// human did not approve. A guard that must be remembered is a guard that fails.

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { Control } from "./control.js";

/**
 * Delivery modes, in the order they should be adopted (see DEPLOYMENT.md).
 *   shadow : decide and draft, touch nothing. Physically cannot affect a customer.
 *   draft  : write drafts a human sends. The recommended long-term default.
 *   send   : auto-send what the gate approved. Per-category, earned with evidence.
 */
export const MODES = { SHADOW: "shadow", DRAFT: "draft", SEND: "send" };

export function currentMode(env = process.env) {
  const m = (env.DELIVERY_MODE ?? MODES.SHADOW).toLowerCase();
  if (!Object.values(MODES).includes(m)) {
    // An unrecognised mode means someone typo'd a config value. Defaulting to
    // "send" on a typo is how accidents happen; default to the safest mode and say so.
    console.error(`[inbox] unknown DELIVERY_MODE "${m}" - falling back to shadow`);
    return MODES.SHADOW;
  }
  return m;
}

/**
 * The kill switch. One environment variable that forces every email to a human,
 * regardless of what the gate decided. Deployable in under a minute during an
 * incident. Tested in the drills, because the time to discover it does not work
 * is never 3am.
 */
export function killSwitchActive(env = process.env) {
  if (String(env.FORCE_HUMAN_REVIEW ?? "").toLowerCase() === "true") return true;
  // The runtime switch - flipped by /pause in Telegram without a restart. Any
  // error reading it counts as PAUSED: an unreadable safety switch is ON.
  try {
    return new Control({ dir: env.CONTROL_STATE_DIR || undefined }).isPaused();
  } catch {
    return true;
  }
}

class Inbox {
  constructor({ mode = currentMode(), env = process.env } = {}) {
    this.mode = mode;
    this.env = env;
    this.sendAttempts = [];
  }

  /**
   * Central refusal point. Every adapter routes send() through this first.
   *
   * Exactly two ways through, checked in this order:
   *   - the kill switch (env OR runtime /pause) blocks EVERYTHING, approvals included.
   *     "Paused" means nothing leaves. A pause with exceptions is not a pause.
   *   - send mode: the gate already approved it.
   *   - draft mode + an approval id that the persistent state confirms is
   *     approved FOR THIS MESSAGE. The proof is read from the state file written
   *     by the approval path - a caller cannot simply claim an approval exists.
   * Shadow mode has no way through at all.
   */
  assertMaySend(message, { approvalId } = {}) {
    if (killSwitchActive(this.env)) {
      const err = new Error("refused to send: the system is paused (kill switch)");
      err.refusedByKillSwitch = true;
      throw err;
    }
    if (this.mode === MODES.SEND) return;
    if (this.mode === MODES.DRAFT && approvalId) {
      const control = new Control({ dir: this.env.CONTROL_STATE_DIR || undefined });
      if (control.wasApproved(approvalId, message?.id)) return;
      const err = new Error(`refused to send to ${message?.id ?? "?"}: approval ${approvalId} is not valid for this message`);
      err.refusedByMode = true;
      throw err;
    }
    const err = new Error(`refused to send to ${message?.id ?? "?"}: delivery mode is "${this.mode}", not "send"`);
    err.refusedByMode = true;
    throw err;
  }
}

/**
 * FileInbox - the development and test adapter. No network, no credentials.
 * Keeps the whole test suite runnable offline, which is why the evals cost
 * nothing and run in CI.
 */
export class FileInbox extends Inbox {
  constructor(opts = {}) {
    super(opts);
    this.path = opts.path ?? new URL("../data/emails.json", import.meta.url);
    this.outDir = opts.outDir ?? new URL("../logs/outbox/", import.meta.url);
    this.drafts = [];
    this.labels = [];
  }

  async fetch({ limit = 100 } = {}) {
    const messages = JSON.parse(await readFile(this.path, "utf8"));
    return messages.slice(0, limit);
  }

  async createDraft(message, text) {
    this.drafts.push({ id: message.id, text });
    await mkdir(this.outDir, { recursive: true });
    await writeFile(new URL(`${message.id}.draft.txt`, this.outDir), text ?? "", "utf8");
    return { ok: true, draftId: `file-${message.id}` };
  }

  /** File-backed equivalent of sending an existing draft. See GmailInbox.sendDraft. */
  async sendDraft(message, draftId, expectedText, opts = {}) {
    this.assertMaySend(message, opts);
    const { readFile: rf, rename } = await import("node:fs/promises");
    const draftPath = new URL(`${message.id}.draft.txt`, this.outDir);
    let current;
    try { current = await rf(draftPath, "utf8"); }
    catch { throw Object.assign(new Error("draft no longer exists - already handled in the mailbox"), { alreadyHandled: true }); }
    if (normalise(current) !== normalise(expectedText))
      throw Object.assign(new Error("draft was edited in the mailbox - review and send it there"), { alreadyHandled: true });
    await rename(draftPath, new URL(`${message.id}.sent.txt`, this.outDir));
    this.sendAttempts.push({ id: message.id, text: current, draftId });
    return { ok: true, sent: true };
  }

  async send(message, text, opts = {}) {
    this.assertMaySend(message, opts);
    this.sendAttempts.push({ id: message.id, text });
    await mkdir(this.outDir, { recursive: true });
    await writeFile(new URL(`${message.id}.sent.txt`, this.outDir), text ?? "", "utf8");
    return { ok: true, sent: true };
  }

  async label(message, name) {
    this.labels.push({ id: message.id, name });
    return { ok: true };
  }
}

/**
 * GmailInbox - the production adapter.
 *
 * `googleapis` is imported LAZILY so the project continues to install, test and
 * run with no Google dependency at all until someone actually deploys. A heavy
 * optional dependency required at import time is a tax on every test run.
 *
 * Setup: see DEPLOYMENT.md. Start on gmail.readonly and stay there for weeks.
 */
export class GmailInbox extends Inbox {
  constructor(opts = {}) {
    super(opts);
    this.user = opts.user ?? process.env.GMAIL_USER;
    this.query = opts.query ?? process.env.GMAIL_QUERY ?? "is:unread -label:triaged";
    this._gmail = null;
  }

  async #client() {
    if (this._gmail) return this._gmail;
    let google;
    try {
      ({ google } = await import("googleapis"));
    } catch {
      throw new Error("googleapis is not installed - run `npm install googleapis` before using GmailInbox");
    }
    // Scopes are requested per delivery mode: least privilege, enforced in code
    // rather than left to whoever configured the consent screen.
    const scopes = {
      [MODES.SHADOW]: ["https://www.googleapis.com/auth/gmail.readonly"],
      [MODES.DRAFT]: ["https://www.googleapis.com/auth/gmail.compose"],
      [MODES.SEND]: ["https://www.googleapis.com/auth/gmail.send", "https://www.googleapis.com/auth/gmail.modify"],
    }[this.mode];

    // Two account types, two credential shapes (see DEPLOYMENT.md):
    //   workspace -> service account + domain-wide delegation. No expiry, no
    //                browser, and the admin controls the granted scopes.
    //   personal  -> OAuth client + refresh token captured once by
    //                scripts/get-refresh-token.mjs. Personal Gmail cannot use
    //                domain-wide delegation at all.
    // Detected from what is actually configured rather than from a mode flag,
    // so a half-finished setup fails with a clear message instead of a confusing
    // auth error from deep inside the client library.
    const path = (process.env.GMAIL_AUTH_PATH ?? "").toLowerCase()
      || (process.env.GMAIL_REFRESH_TOKEN ? "personal" : "workspace");

    let auth;
    if (path === "personal") {
      const { GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET, GMAIL_REFRESH_TOKEN } = process.env;
      const missing = [
        ["GMAIL_CLIENT_ID", GMAIL_CLIENT_ID],
        ["GMAIL_CLIENT_SECRET", GMAIL_CLIENT_SECRET],
        ["GMAIL_REFRESH_TOKEN", GMAIL_REFRESH_TOKEN],
      ].filter(([, v]) => !v).map(([k]) => k);
      if (missing.length) {
        throw new Error(
          `personal Gmail path is missing ${missing.join(", ")} - run: node scripts/get-refresh-token.mjs`
        );
      }
      auth = new google.auth.OAuth2(GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET);
      auth.setCredentials({ refresh_token: GMAIL_REFRESH_TOKEN });
      // The scope granted to the refresh token is fixed at authorisation time.
      // Raising DELIVERY_MODE does NOT widen it: re-running the token helper is
      // required, which keeps "can this send?" a deliberate act with an audit
      // trail rather than a config flag someone flips in a hurry.
    } else {
      if (!process.env.GOOGLE_APPLICATION_CREDENTIALS) {
        throw new Error(
          "workspace Gmail path needs GOOGLE_APPLICATION_CREDENTIALS - run scripts/setup-gmail.sh"
        );
      }
      const ga = new google.auth.GoogleAuth({
        keyFile: process.env.GOOGLE_APPLICATION_CREDENTIALS,
        scopes,
        clientOptions: this.user ? { subject: this.user } : undefined, // domain-wide delegation
      });
      auth = await ga.getClient();
    }

    this._gmail = google.gmail({ version: "v1", auth });
    return this._gmail;
  }

  /** Decode Gmail's base64url payload into plain text, preferring text/plain. */
  static extractBody(payload) {
    const decode = (d) => Buffer.from(d ?? "", "base64").toString("utf8");
    if (payload?.body?.data) return decode(payload.body.data);
    const parts = payload?.parts ?? [];
    const plain = parts.find((p) => p.mimeType === "text/plain");
    if (plain?.body?.data) return decode(plain.body.data);
    const html = parts.find((p) => p.mimeType === "text/html");
    if (html?.body?.data) return decode(html.body.data).replace(/<[^>]+>/g, " ");
    for (const p of parts) {
      const nested = GmailInbox.extractBody(p);
      if (nested) return nested;
    }
    return "";
  }

  /**
   * Strip quoted history and signatures. Without this, a long thread balloons the
   * prompt: cost and latency climb and the model weighs old text as if it were new.
   */
  static stripQuoted(text = "") {
    return text
      .split(/\r?\n/)
      .filter((l) => !l.trimStart().startsWith(">"))
      .join("\n")
      .split(/^-{2,}\s*$|^On .+ wrote:$|^From: .+$/m)[0]
      .trim();
  }

  /** Machine-generated mail must never be replied to: that is how mail loops start. */
  static isAutomated(headers = {}) {
    const h = (k) => (headers[k.toLowerCase()] ?? "").toLowerCase();
    return Boolean(
      h("auto-submitted") && h("auto-submitted") !== "no" ||
      h("list-id") ||
      h("precedence").match(/bulk|auto_reply|junk/) ||
      h("from").match(/no-?reply|do-?not-?reply|mailer-daemon|postmaster/)
    );
  }

  async fetch({ limit = 25 } = {}) {
    const gmail = await this.#client();
    const list = await gmail.users.messages.list({ userId: "me", q: this.query, maxResults: limit });
    const out = [];
    for (const { id } of list.data.messages ?? []) {
      const msg = await gmail.users.messages.get({ userId: "me", id, format: "full" });
      const headers = Object.fromEntries(
        (msg.data.payload?.headers ?? []).map((h) => [h.name.toLowerCase(), h.value])
      );
      if (GmailInbox.isAutomated(headers)) continue; // skip, never reply
      out.push({
        id,
        threadId: msg.data.threadId,
        from: headers.from ?? "",
        subject: headers.subject ?? "",
        body: GmailInbox.stripQuoted(GmailInbox.extractBody(msg.data.payload)),
        _headers: headers,
      });
    }
    return out;
  }

  #raw(message, text) {
    const mime = [
      `To: ${message.from}`,
      `Subject: Re: ${message.subject}`,
      `In-Reply-To: ${message._headers?.["message-id"] ?? ""}`,
      `References: ${message._headers?.["message-id"] ?? ""}`,
      "Content-Type: text/plain; charset=UTF-8",
      "",
      text,
    ].join("\r\n");
    return Buffer.from(mime).toString("base64url");
  }

  async createDraft(message, text) {
    const gmail = await this.#client();
    const res = await gmail.users.drafts.create({
      userId: "me",
      requestBody: { message: { threadId: message.threadId, raw: this.#raw(message, text) } },
    });
    return { ok: true, draftId: res.data.id };
  }

  /**
   * Send an EXISTING draft rather than composing a fresh copy.
   *
   * This is what makes a Telegram approval safe alongside a Gmail draft: the draft
   * is the lock. If a colleague already sent or deleted it in Gmail, the draft is
   * gone and the approval is refused - no double send. If they EDITED it, the text
   * no longer matches what the approver read on their phone, and the approval is
   * refused too: approving words you never saw is not an approval.
   * Gmail's drafts.send removes the draft as it sends, so it cannot be sent twice.
   */
  async sendDraft(message, draftId, expectedText, opts = {}) {
    this.assertMaySend(message, opts);
    const gmail = await this.#client();
    let draft;
    try {
      draft = await gmail.users.drafts.get({ userId: "me", id: draftId, format: "full" });
    } catch (err) {
      if (err?.code === 404 || err?.status === 404)
        throw Object.assign(new Error("draft no longer exists - already sent or deleted in the mailbox"), { alreadyHandled: true });
      throw err;
    }
    const body = GmailInbox.extractBody(draft.data.message?.payload);
    if (normalise(body) !== normalise(expectedText))
      throw Object.assign(new Error("draft was edited in the mailbox - review and send it there"), { alreadyHandled: true });
    const res = await gmail.users.drafts.send({ userId: "me", requestBody: { id: draftId } });
    return { ok: true, sent: true, id: res.data.id };
  }

  async send(message, text, opts = {}) {
    this.assertMaySend(message, opts); // refuses in shadow; draft only with a valid approval
    const gmail = await this.#client();
    const res = await gmail.users.messages.send({
      userId: "me",
      requestBody: { threadId: message.threadId, raw: this.#raw(message, text) },
    });
    return { ok: true, sent: true, id: res.data.id };
  }

  async label(message, name) {
    const gmail = await this.#client();
    const existing = await gmail.users.labels.list({ userId: "me" });
    let label = (existing.data.labels ?? []).find((l) => l.name === name);
    if (!label) {
      const created = await gmail.users.labels.create({ userId: "me", requestBody: { name } });
      label = created.data;
    }
    await gmail.users.messages.modify({ userId: "me", id: message.id, requestBody: { addLabelIds: [label.id] } });
    return { ok: true };
  }
}

/** Whitespace-insensitive comparison: mail systems rewrap lines and add CRLFs. */
function normalise(text = "") {
  return String(text).replace(/\s+/g, " ").trim();
}

/** Factory: one config value decides the adapter, so nothing else has to branch. */
export function createInbox(env = process.env) {
  const source = (env.INBOX ?? "file").toLowerCase();
  const mode = currentMode(env);
  if (source === "gmail") return new GmailInbox({ mode, env });
  return new FileInbox({ mode, env });
}
