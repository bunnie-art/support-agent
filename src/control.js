// Runtime control state: pause, approvals, confirmations, audit.
//
// Telegram commands need somewhere to change the system's behaviour WHILE IT
// RUNS. Environment variables cannot do that (they are read at start-up), so the
// live controls live in a small JSON state file that every component reads.
//
// SECURITY PROPERTIES THIS FILE GUARANTEES:
//
// 1. FAIL CLOSED ON A BAD STATE FILE. If control.json exists but cannot be
//    parsed, the system reports PAUSED. A corrupted or tampered file must never
//    be read as "everything is fine, carry on sending".
//
// 2. SIGNED BUTTONS. Every Telegram button carries an HMAC signature made with a
//    secret only the server holds. A forged, edited or replayed button press is
//    rejected before anything looks at what it asks for.
//
// 3. SINGLE-USE, EXPIRING APPROVALS. An approval can be used exactly once and
//    expires (24h). A confirmation (e.g. for /resume) expires in 60s and only the
//    person who requested it can confirm it.
//
// 4. POLICY RE-CHECKED AT CREATION AND AT USE. Nothing carrying a hard stop, a
//    security flag, or an always-human category can become an approval at all.
//    A Telegram tap can never override the policy gate.
//
// 5. AUDIT EVERYTHING. Every command, button and refusal - including attempts by
//    strangers - is appended to state/audit.jsonl. Who did what, when.
//
// Files: state/control.json (mode 0600), state/audit.jsonl (mode 0600).

import { readFileSync, writeFileSync, mkdirSync, renameSync, appendFileSync, existsSync } from "node:fs";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { ACTIONS } from "./gate.js";

const DEFAULT_DIR = fileURLToPath(new URL("../state/", import.meta.url));
const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;
const CONFIRM_TTL_MS = 60 * 1000;
const PRUNE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

export const ROLES = { OWNER: "owner", OPERATOR: "operator" };

/**
 * Who may control the system, by Telegram NUMERIC USER ID.
 * Never by username (users can change it, and a freed username can be claimed by
 * someone else) and never by chat id (a chat can contain other people).
 *
 *   TELEGRAM_OWNER_ID=123456789            exactly one owner: every command
 *   TELEGRAM_OPERATOR_IDS=987654321,555    operators: everything except /resume
 *
 * To add a person later, append their ID to TELEGRAM_OPERATOR_IDS and restart.
 */
export function parseRoles(env = process.env) {
  const ids = (s) => String(s ?? "").split(",").map((x) => x.trim()).filter((x) => /^\d{1,20}$/.test(x));
  const roles = new Map();
  for (const id of ids(env.TELEGRAM_OPERATOR_IDS)) roles.set(id, ROLES.OPERATOR);
  const owners = ids(env.TELEGRAM_OWNER_ID);
  if (owners.length > 1) throw new Error("TELEGRAM_OWNER_ID must be a single user id");
  for (const id of owners) roles.set(id, ROLES.OWNER); // owner wins over operator
  return roles;
}

/**
 * May this triaged item be approved from a phone at all? Pure policy, used both
 * when an approval is created and again when it is used.
 */
export function approvable(item) {
  if (!item) return { ok: false, reason: "unknown item" };
  if (![ACTIONS.AUTO_SEND, ACTIONS.HUMAN_REVIEW].includes(item.action))
    return { ok: false, reason: `"${item.action}" mail is never approvable from Telegram` };
  if (item.securityFlag) return { ok: false, reason: "security event - handle in the mailbox" };
  if ((item.reasons ?? []).some((r) => /^(hard stop|security_flag)/.test(r)))
    return { ok: false, reason: "a hard stop applies - handle in the mailbox" };
  if (["legal_safety", "sales_lead"].includes(item.category))
    return { ok: false, reason: `category "${item.category}" always needs a person in the mailbox` };
  if (!item.draft || item.grounded !== true)
    return { ok: false, reason: "no grounded draft to approve" };
  return { ok: true };
}

export class Control {
  constructor({
    dir = process.env.CONTROL_STATE_DIR || DEFAULT_DIR,
    secret = process.env.TELEGRAM_CALLBACK_SECRET,
    now = () => Date.now(),
  } = {}) {
    this.dir = dir;
    this.file = path.join(dir, "control.json");
    this.auditFile = path.join(dir, "audit.jsonl");
    this.secret = secret;
    this.now = now;
  }

  // ---------- state ----------
  load() {
    if (!existsSync(this.file)) return { paused: false, approvals: {}, confirms: {} };
    try {
      const s = JSON.parse(readFileSync(this.file, "utf8"));
      return { ...s, paused: s.paused === true, approvals: s.approvals ?? {}, confirms: s.confirms ?? {} };
    } catch {
      return { paused: true, corrupt: true, approvals: {}, confirms: {} }; // fail CLOSED
    }
  }

  #mutate(fn) {
    const s = this.load();
    if (s.corrupt) throw new Error(`state file is corrupt - inspect ${this.file} by hand`);
    const out = fn(s);
    const cutoff = this.now() - PRUNE_AFTER_MS;
    for (const [id, a] of Object.entries(s.approvals)) if (a.createdAt < cutoff) delete s.approvals[id];
    for (const [id, c] of Object.entries(s.confirms)) if (c.expiresAt < this.now()) delete s.confirms[id];
    mkdirSync(this.dir, { recursive: true });
    const tmp = this.file + ".tmp";
    writeFileSync(tmp, JSON.stringify(s, null, 2), { mode: 0o600 });
    renameSync(tmp, this.file); // atomic: a crash mid-write never leaves half a file
    return out;
  }

  isPaused() { return this.load().paused === true; }

  setPaused(paused, by) {
    this.#mutate((s) => { s.paused = paused; s.pausedBy = by; s.pausedAt = new Date(this.now()).toISOString(); });
    this.audit({ user: by, event: paused ? "pause" : "resume" });
  }

  // ---------- signing ----------
  #sign(payload) {
    if (!this.secret || this.secret.length < 32)
      throw new Error("TELEGRAM_CALLBACK_SECRET missing or shorter than 32 characters");
    return createHmac("sha256", this.secret).update(payload).digest("base64url").slice(0, 22);
  }

  #verify(payload, sig) {
    let expected;
    try { expected = this.#sign(payload); } catch { return false; }
    const a = Buffer.from(String(sig));
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b); // constant time: no timing oracle
  }

  /** Telegram allows 64 bytes of callback data: "v:<24 hex>:<22 sig>" = 49. */
  callbackData(verb, id) {
    const p = `${verb}:${id}`;
    return `${p}:${this.#sign(p)}`;
  }

  /** Returns {verb, id} for a genuine button, or null for anything forged/edited. */
  parseCallback(data) {
    const parts = String(data ?? "").split(":");
    if (parts.length !== 3) return null;
    const [verb, id, sig] = parts;
    if (!["a", "r", "c"].includes(verb)) return null;
    if (!/^[a-f0-9]{24}$/.test(id)) return null;
    return this.#verify(`${verb}:${id}`, sig) ? { verb, id } : null;
  }

  // ---------- approvals ----------
  createApproval(item) {
    const check = approvable(item);
    if (!check.ok) throw new Error(`not approvable: ${check.reason}`);
    const id = randomBytes(12).toString("hex");
    const t = this.now();
    this.#mutate((s) => {
      s.approvals[id] = { ...item, id, status: "pending", createdAt: t, expiresAt: t + APPROVAL_TTL_MS };
    });
    this.audit({ event: "approval_created", approval: id, message: item.messageId });
    return id;
  }

  getApproval(id) { return this.load().approvals[id] ?? null; }

  pendingApprovals() {
    return Object.values(this.load().approvals)
      .filter((a) => a.status === "pending" && a.expiresAt > this.now())
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  /** Approve or reject. Single use: only a PENDING, unexpired approval can change. */
  decide(id, decision, by) {
    return this.#mutate((s) => {
      const a = s.approvals[id];
      if (!a) return { ok: false, reason: "unknown approval" };
      if (a.status !== "pending") return { ok: false, reason: `already ${a.status}` };
      if (a.expiresAt <= this.now()) { a.status = "expired"; return { ok: false, reason: "expired" }; }
      const recheck = approvable(a);
      if (decision === "approve" && !recheck.ok) { a.status = "refused"; return { ok: false, reason: recheck.reason }; }
      a.status = decision === "approve" ? "approved" : "rejected";
      a.decidedBy = by;
      a.decidedAt = this.now();
      return { ok: true, approval: { ...a } };
    });
  }

  /** The proof the mail adapter checks before an approved send. */
  wasApproved(id, messageId) {
    const a = this.getApproval(id);
    return Boolean(a && a.status === "approved" && a.messageId === messageId);
  }

  markSent(id) {
    this.#mutate((s) => { if (s.approvals[id]) { s.approvals[id].status = "sent"; s.approvals[id].sentAt = this.now(); } });
    this.audit({ event: "approval_sent", approval: id });
  }

  markFailed(id, reason) {
    this.#mutate((s) => { if (s.approvals[id]) { s.approvals[id].status = "failed"; s.approvals[id].failure = reason; } });
    this.audit({ event: "approval_failed", approval: id, reason });
  }

  // ---------- confirmations (two-step for risky commands) ----------
  createConfirm(action, by) {
    const id = randomBytes(12).toString("hex");
    this.#mutate((s) => { s.confirms[id] = { action, by, expiresAt: this.now() + CONFIRM_TTL_MS }; });
    return id;
  }

  consumeConfirm(id, by) {
    return this.#mutate((s) => {
      const c = s.confirms[id];
      if (!c) return { ok: false, reason: "unknown or already used" };
      delete s.confirms[id]; // single use, whatever happens next
      if (c.expiresAt <= this.now()) return { ok: false, reason: "expired - run the command again" };
      if (c.by !== by) return { ok: false, reason: "only the person who asked can confirm" };
      return { ok: true, action: c.action };
    });
  }

  // ---------- audit ----------
  audit(entry) {
    try {
      mkdirSync(this.dir, { recursive: true });
      appendFileSync(this.auditFile, JSON.stringify({ ts: new Date(this.now()).toISOString(), ...entry }) + "\n", { mode: 0o600 });
    } catch { /* auditing must never take the system down */ }
  }
}
