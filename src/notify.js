// Telegram notifications (OUTBOUND ONLY).
//
// Purpose: the human queue is useless if nobody looks at it. A chargeback or an
// injury claim landing in a Gmail label at 18:05 on a Friday is not an
// escalation, it is a delay. This pushes the ones that matter to a phone.
//
// DELIBERATELY OUTBOUND ONLY, for now. The bot sends; it does not listen. That
// means there is no command surface to authenticate, no way for a stranger who
// found the bot to do anything, and no path from a Telegram message into the
// system's behaviour. Inbound commands (/pause, approve buttons) are a separate,
// later step that needs a chat allowlist and signed callbacks - and the safe
// half is useful on its own, so it ships first.
//
// WHAT IS SENT, AND WHY SO LITTLE:
// Customer email put into Telegram means customer personal data on a third
// party's servers, which for a GDPR-exposed client is a processor they must
// declare. So notifications carry the DECISION and the REASONS - the things a
// human needs in order to act - plus a short redacted preview, never the full
// message. The reasons are the useful part anyway: "chargeback threat" tells
// you what to do; the customer's phone number does not.
//
// Configure (all optional - absent token = notifications silently disabled):
//   TELEGRAM_BOT_TOKEN   from @BotFather
//   TELEGRAM_CHAT_ID     your chat/group id (see scripts/telegram-chat-id.mjs)
//   TELEGRAM_MIN_SEVERITY  urgent | warning | all   (default: urgent)
//
// Drills: npm run notify:drills

import { redact } from "./logger.js";
import { ACTIONS } from "./gate.js";
import { fileURLToPath } from "node:url";

const API = "https://api.telegram.org";

/** Remove a bot token from any string before it can be logged or displayed. */
export function redactToken(text = "", token = "") {
  let out = String(text);
  if (token) out = out.split(token).join("<redacted-token>");
  return out.replace(/bot\d+:[A-Za-z0-9_-]{30,}/g, "bot<redacted-token>");
}

/** Escape for Telegram MarkdownV2, which rejects unescaped punctuation. */
export function escapeMd(text = "") {
  return String(text).replace(/[_*[\]()~`>#+\-=|{}.!\\]/g, (c) => "\\" + c);
}

/**
 * No-op notifier. Used when Telegram is not configured, so every caller can
 * notify unconditionally instead of guarding each call site. A notifier that
 * must be checked before use is a notifier someone forgets to check.
 */
export class NullNotifier {
  constructor(reason = "not configured") { this.reason = reason; this.sent = []; }
  get enabled() { return false; }
  async send() { return { ok: false, skipped: this.reason }; }
  async notifyTriage() { return { ok: false, skipped: this.reason }; }
  async notifyAlerts() { return { ok: false, skipped: this.reason }; }
}

export class TelegramNotifier {
  constructor({ token, chatId, minSeverity = "urgent", fetchImpl = globalThis.fetch } = {}) {
    this.token = token;
    this.chatId = String(chatId);
    this.minSeverity = minSeverity;
    this.fetch = fetchImpl;
    this.sent = [];
  }

  get enabled() { return Boolean(this.token && this.chatId); }

  /**
   * Low-level send. Never throws: a notification failure must not break triage.
   * Losing an alert is bad; dropping a customer email because Telegram was down
   * is worse. Failures are returned and logged by the caller, not propagated.
   */
  async send(text, { silent = false, buttons = null } = {}) {
    if (!this.enabled) return { ok: false, skipped: "not configured" };
    this.sent.push(text);
    try {
      const res = await this.fetch(`${API}/bot${this.token}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          chat_id: this.chatId,
          text,
          parse_mode: "MarkdownV2",
          disable_notification: silent,
          link_preview_options: { is_disabled: true },
          ...(buttons ? { reply_markup: { inline_keyboard: buttons } } : {}),
        }),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        // 401/404 here almost always means a revoked token or wrong chat id.
        return { ok: false, error: `telegram ${res.status}: ${redactToken(body.slice(0, 200), this.token)}` };
      }
      return { ok: true };
    } catch (err) {
      // Network errors can embed the request URL, and the URL contains the bot
      // token. Never let the token reach a log line.
      return { ok: false, error: `telegram unreachable: ${redactToken(err.message, this.token)}` };
    }
  }

  /**
   * Ask for approval of one draft, with signed Approve / Leave buttons.
   * PRIVACY NOTE: unlike plain notifications, this must include the draft text -    * you cannot responsibly approve words you have not read. The draft is passed
   * through the same redactor (emails, cards, phones, addresses), but names in a
   * greeting remain. Enabling approvals therefore puts reply text on Telegram;
   * declare that to the client.
   */
  async sendApprovalRequest(approval, { approveData, rejectData }) {
    const subject = escapeMd(redact(approval.subject ?? "(no subject)").slice(0, 120));
    const reasons = (approval.reasons ?? []).filter((r) => r !== "all policy checks passed")
      .map((r) => `• ${escapeMd(r)}`).join("\n");
    const draft = escapeMd(redact(approval.draft ?? "").slice(0, 1500));
    const text =
      `✉️ *Draft ready for approval*\n\n*${subject}*\n` +
      (reasons ? `\n${reasons}\n` : "") +
      `\n${draft}\n\n_Expires in 24h\. Approving sends this exact text\._`;
    return this.send(text, {
      silent: true,
      buttons: [[
        { text: "✅ Approve & send", callback_data: approveData },
        { text: "✋ Leave for a person", callback_data: rejectData },
      ]],
    });
  }

  /** Should an email of this action be pushed, given the configured threshold? */
  shouldNotify(action) {
    if (this.minSeverity === "all") return true;
    if (this.minSeverity === "warning") {
      return action === ACTIONS.HUMAN_URGENT || action === ACTIONS.HUMAN_REVIEW;
    }
    return action === ACTIONS.HUMAN_URGENT; // default
  }

  /**
   * Notify about one triaged email.
   * Everything interpolated is redacted and escaped: the subject goes through
   * the same redactor the log uses, and the body is never included at all.
   */
  async notifyTriage(message, trace) {
    if (!this.shouldNotify(trace.action)) return { ok: false, skipped: "below severity threshold" };

    const urgent = trace.action === ACTIONS.HUMAN_URGENT;
    const head = urgent ? "🚨 *URGENT - needs a person*" : "📥 *Needs review*";
    const subject = escapeMd(redact(message.subject ?? "(no subject)").slice(0, 120));
    const reasons = (trace.reasons ?? []).map((r) => `• ${escapeMd(r)}`).join("\n");
    const preview = trace.draft
      ? `\n\n_Draft prepared \\(${trace.draft.length} chars\\) - review in the mailbox\\._`
      : "";

    const text =
      `${head}\n\n*${subject}*\n\n${reasons}${preview}\n\n` +
      `_${escapeMd(message.id ?? "")} · ${escapeMd(trace.classification?.category ?? "unknown")}_`;

    // Urgent pushes with sound; review-level is delivered silently so the
    // channel stays worth having notifications enabled for.
    return this.send(text, { silent: !urgent });
  }

  /** Post the alert evaluation. Criticals push; the rest stay silent. */
  async notifyAlerts(alerts) {
    if (!alerts?.length) return { ok: false, skipped: "no alerts" };
    const critical = alerts.filter((a) => a.severity === "critical");
    const relevant = this.minSeverity === "all" ? alerts : alerts.filter((a) => a.severity !== "info");
    if (!relevant.length) return { ok: false, skipped: "nothing above threshold" };

    const icon = { critical: "🔴", warning: "🟠", info: "🔵" };
    const body = relevant
      .map((a) => `${icon[a.severity]} *${escapeMd(a.name)}*\n${escapeMd(a.detail)}\n_→ ${escapeMd(a.action)}_`)
      .join("\n\n");

    return this.send(`*Support Agent - alerts*\n\n${body}`, { silent: critical.length === 0 });
  }
}

/**
 * Build a notifier from the environment. Returns a NullNotifier when Telegram
 * is not configured, so callers never branch and the system behaves identically
 * with or without it.
 */
export function createNotifier(env = process.env) {
  const token = env.TELEGRAM_BOT_TOKEN;
  const chatId = env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return new NullNotifier("TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID not set");
  return new TelegramNotifier({
    token,
    chatId,
    minSeverity: (env.TELEGRAM_MIN_SEVERITY ?? "urgent").toLowerCase(),
  });
}

// ---- DRILLS ----
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  let pass = 0, total = 0;
  const check = (name, ok, detail = "") => {
    total++; if (ok) pass++;
    console.log(`  ${ok ? "PASS" : "**FAIL**"}  ${name}${detail ? ` - ${detail}` : ""}`);
  };

  // A fetch stub that records what would have been sent.
  const calls = [];
  const fakeFetch = async (url, opts) => {
    calls.push({ url, body: JSON.parse(opts.body) });
    return { ok: true, status: 200, text: async () => "" };
  };

  console.log("\n  TELEGRAM NOTIFIER DRILLS (no network)\n");

  const msg = {
    id: "e009",
    from: "lawyer@firm.com",
    subject: "Notice of claim - contact me on +44 7700 900123",
    body: "Our client Daniel Ruiz, card 4242 4242 4242 4242, suffered burns. Call 07700900123.",
  };
  const trace = {
    action: ACTIONS.HUMAN_URGENT,
    reasons: ["hard stop: legal language", "hard stop: injury or safety"],
    classification: { category: "legal_safety" },
  };

  // 1. unconfigured -> null notifier, no crash, no send
  {
    const n = createNotifier({});
    const r = await n.notifyTriage(msg, trace);
    check("unconfigured: returns a NullNotifier and sends nothing", !n.enabled && r.ok === false);
  }

  // 2. urgent is sent
  {
    calls.length = 0;
    const n = new TelegramNotifier({ token: "T", chatId: "1", fetchImpl: fakeFetch });
    const r = await n.notifyTriage(msg, trace);
    check("urgent email is pushed", r.ok === true && calls.length === 1);
    check("urgent pushes with sound", calls[0].body.disable_notification === false);
  }

  // 3. THE PRIVACY TEST: no customer body, no PII in what is sent
  {
    calls.length = 0;
    const n = new TelegramNotifier({ token: "T", chatId: "1", fetchImpl: fakeFetch });
    await n.notifyTriage(msg, trace);
    const sent = calls[0].body.text;
    check("email BODY is never sent", !sent.includes("Daniel Ruiz") && !sent.includes("burns"));
    check("card number never sent", !sent.includes("4242"));
    check("phone number redacted from the subject", !sent.includes("7700 900123"));
    check("the actionable reasons ARE sent", sent.includes("legal language") && sent.includes("injury"));
  }

  // 4. severity threshold respected
  {
    const review = { ...trace, action: ACTIONS.HUMAN_REVIEW };
    const def = new TelegramNotifier({ token: "T", chatId: "1", fetchImpl: fakeFetch });
    check("default severity: human_review not pushed", (await def.notifyTriage(msg, review)).ok !== true);
    const warn = new TelegramNotifier({ token: "T", chatId: "1", minSeverity: "warning", fetchImpl: fakeFetch });
    check("severity=warning: human_review IS pushed", (await warn.notifyTriage(msg, review)).ok === true);
    const auto = { ...trace, action: ACTIONS.AUTO_SEND };
    check("auto_send never pushed at default severity", (await def.notifyTriage(msg, auto)).ok !== true);
  }

  // 5. failures never throw
  {
    const boom = new TelegramNotifier({ token: "T", chatId: "1", fetchImpl: async () => { throw new Error("ENETDOWN"); } });
    const r = await boom.notifyTriage(msg, trace);
    check("network failure returns an error, never throws", r.ok === false && /unreachable/.test(r.error));
    const bad = new TelegramNotifier({ token: "T", chatId: "1", fetchImpl: async () => ({ ok: false, status: 401, text: async () => "Unauthorized" }) });
    check("401 from Telegram is reported, not thrown", (await bad.notifyTriage(msg, trace)).error.includes("401"));
  }

  // 6. markdown escaping (an unescaped '.' makes Telegram reject the message)
  {
    check("MarkdownV2 special characters escaped", escapeMd("a.b-c!(d)") === "a\\.b\\-c\\!\\(d\\)");
  }

  // 7. alerts
  {
    calls.length = 0;
    const n = new TelegramNotifier({ token: "T", chatId: "1", fetchImpl: fakeFetch });
    const r = await n.notifyAlerts([
      { severity: "critical", name: "pipeline appears stopped", detail: "no run for 300 minutes", action: "check the scheduler" },
      { severity: "info", name: "injection attempts", detail: "1 blocked", action: "no action" },
    ]);
    check("critical alert is pushed with sound", r.ok === true && calls[0].body.disable_notification === false);
    check("info-only alerts are filtered out at default severity", !calls[0].body.text.includes("injection attempts"));
  }

  console.log(`\n  ${pass}/${total} notifier drills passed\n`);
  process.exit(pass === total ? 0 : 1);
}
