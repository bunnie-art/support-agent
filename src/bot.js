// Telegram control bot.
//
// Lets the owner and named operators control the running system from a phone:
//   /status /queue /pause /resume /alerts /mode /whoami /help
//   + Approve / Leave-for-a-person buttons under each draft
//
// THE GOVERNING RULE: Telegram can always make the system MORE careful, and can
// never make it LESS careful than the configuration on the server.
//   - /pause is instant and available to every authorised person.
//   - /resume only returns to the server's configured baseline, needs the owner,
//     and needs a second confirming tap within 60 seconds.
//   - Changing the delivery mode (shadow/draft/send) is NOT possible from here.
//   - An approval can never override a hard stop, a security flag, or an
//     always-human category. Those are handled in the mailbox, by a person.
// So the worst case if a phone is stolen or the bot token leaks: someone pauses
// the system, or approves a draft that policy already allowed. They cannot make
// it email customers freely, and every action they take is in the audit log.
//
// TRANSPORT: long polling (getUpdates), NOT a webhook. The server makes outbound
// HTTPS requests to Telegram and opens NO inbound port. There is no endpoint for
// anyone to attack, no TLS certificate to manage, and the VPS firewall can deny
// all incoming traffic except SSH.
//
// Run:   npm run bot          (long-running; on a VPS, under systemd)
// Test:  npm run bot:drills   (no network, no token)

import "dotenv/config";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Control, ROLES, parseRoles, approvable } from "./control.js";
import { createInbox, currentMode, MODES } from "./inbox.js";
import { inspectDraft } from "./gate.js";
import { redact } from "./logger.js";
import { redactToken } from "./notify.js";

const API = "https://api.telegram.org";
const RATE_LIMIT_PER_MIN = 20;

// ------------------------------------------------------------------ transport
export function telegramApi(token, fetchImpl = globalThis.fetch) {
  async function call(method, body) {
    const res = await fetchImpl(`${API}/bot${token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const json = await res.json().catch(() => ({ ok: false, description: `HTTP ${res.status}` }));
    if (!json.ok) throw new Error(redactToken(`${method}: ${json.description ?? res.status}`, token));
    return json.result;
  }
  return {
    call,
    send: (chatId, text, { buttons } = {}) =>
      call("sendMessage", {
        chat_id: chatId,
        text: String(text).slice(0, 4000),
        link_preview_options: { is_disabled: true },
        ...(buttons ? { reply_markup: { inline_keyboard: buttons } } : {}),
      }),
    answer: (callbackId, text) =>
      call("answerCallbackQuery", { callback_query_id: callbackId, text: String(text ?? "").slice(0, 190) }),
    clearButtons: (chatId, messageId) =>
      call("editMessageReplyMarkup", { chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: [] } })
        .catch(() => {}),
  };
}

// ------------------------------------------------------------------ helpers
function rateLimited(ctx, userId) {
  const now = ctx.now();
  const recent = (ctx.rate.get(userId) ?? []).filter((t) => now - t < 60_000);
  recent.push(now);
  ctx.rate.set(userId, recent);
  return recent.length > RATE_LIMIT_PER_MIN;
}

function helpText(role) {
  return [
    "Support Agent - commands",
    "",
    "/status   today's numbers and system state",
    "/queue    drafts waiting for approval",
    "/pause    stop ALL sending immediately",
    role === ROLES.OWNER ? "/resume   restart sending (asks you to confirm)" : null,
    "/alerts   run the health check now",
    "/mode     show the delivery mode (read-only)",
    "/whoami   your Telegram id and role",
    "",
    "Changing the delivery mode is only possible on the server, by design.",
  ].filter((l) => l !== null).join("\n");
}

export function readRunsToday(logFile = new URL("../logs/runs.jsonl", import.meta.url), now = Date.now()) {
  let raw = "";
  try { raw = readFileSync(logFile, "utf8"); } catch { return []; }
  const today = new Date(now).toISOString().slice(0, 10);
  const out = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try { const r = JSON.parse(line); if (String(r.ts ?? "").startsWith(today)) out.push(r); } catch { /* torn line */ }
  }
  return out;
}

export function statusText({ env = process.env, control, runs = [] }) {
  const count = (a) => runs.filter((r) => r.action === a).length;
  const cost = runs.reduce((s, r) => s + (r.cost_usd ?? 0), 0);
  const envKill = String(env.FORCE_HUMAN_REVIEW ?? "").toLowerCase() === "true";
  const paused = control.isPaused();
  return [
    `State: ${paused || envKill ? "⏸ PAUSED" : "▶️ running"}${envKill ? " (server kill switch)" : ""}`,
    `Mode: ${currentMode(env)}`,
    "",
    `Today: ${runs.length} emails`,
    `  handled automatically: ${count("auto_send")}`,
    `  waiting for a person:  ${count("human_review")}`,
    `  urgent:                ${count("human_urgent")}`,
    `  closed (no reply):     ${count("close")}`,
    `  cost: $${cost.toFixed(4)}`,
    "",
    `Drafts awaiting approval: ${control.pendingApprovals().length}`,
  ].join("\n");
}

/**
 * Send an approved draft. Every check is repeated here, at the moment of use,
 * because time has passed since the approval was requested: the system may have
 * been paused, the mode changed, or a colleague may have handled the mail.
 */
export async function deliverApproval(approval, { env = process.env, control, createInboxFn = createInbox }) {
  const mode = currentMode(env);
  if (mode === MODES.SHADOW) return { ok: false, reason: "shadow mode - nothing can be sent" };
  const policy = approvable(approval);
  if (!policy.ok) return { ok: false, reason: policy.reason };
  const insp = inspectDraft(approval.draft, { maxRefund: Number(env.MAX_AUTO_REFUND_USD ?? 200) });
  if (!insp.safe) return { ok: false, reason: `draft failed inspection: ${insp.violations.join("; ")}` };

  const inbox = createInboxFn(env);
  const message = {
    id: approval.messageId,
    threadId: approval.threadId,
    from: approval.to,
    subject: approval.subject,
    _headers: approval.messageIdHeader ? { "message-id": approval.messageIdHeader } : {},
  };
  try {
    if (approval.draftId) await inbox.sendDraft(message, approval.draftId, approval.draft, { approvalId: approval.id });
    else await inbox.send(message, approval.draft, { approvalId: approval.id });
    control.markSent(approval.id);
    return { ok: true };
  } catch (err) {
    control.markFailed(approval.id, err.message);
    return { ok: false, reason: err.message };
  }
}

// ------------------------------------------------------------------ the handler
/**
 * Handle one Telegram update. All security decisions happen here, in a fixed
 * order, before any command logic runs:
 *   1. private chats only        (a group could contain anyone)
 *   2. allowlisted user id only  (strangers are ignored SILENTLY: no reply means
 *                                 no confirmation the bot exists or what it does)
 *   3. per-user rate limit
 *   4. buttons: signature verified before the payload is even looked at
 */
export async function handleUpdate(update, ctx) {
  const { control, roles, api } = ctx;

  // ---------------- text commands ----------------
  if (update.message) {
    const m = update.message;
    const userId = String(m.from?.id ?? "");
    if (m.chat?.type !== "private" || String(m.chat?.id) !== userId) {
      control.audit({ event: "denied", reason: "not a private chat", user: userId, chat: m.chat?.id });
      return { ignored: "not a private chat" };
    }
    const role = roles.get(userId);
    if (!role || m.from?.is_bot) {
      control.audit({ event: "denied", reason: "not allowlisted", user: userId });
      return { ignored: "stranger" };
    }
    if (rateLimited(ctx, userId)) {
      control.audit({ event: "denied", reason: "rate limited", user: userId });
      return { ignored: "rate limited" };
    }

    const cmd = String(m.text ?? "").trim().split(/\s+/)[0].toLowerCase().replace(/@\S+$/, "");
    const reply = (text, opts) => api.send(m.chat.id, text, opts);
    control.audit({ event: "command", user: userId, role, cmd });

    switch (cmd) {
      case "/start":
      case "/help":
        await reply(helpText(role));
        return { handled: cmd };

      case "/whoami":
        await reply(`Telegram id: ${userId}\nRole: ${role}`);
        return { handled: cmd };

      case "/status":
        await reply(ctx.status());
        return { handled: cmd };

      case "/mode":
        await reply(`Delivery mode: ${currentMode(ctx.env)}\n\nThis cannot be changed from Telegram. It is a deliberate change on the server.`);
        return { handled: cmd };

      case "/alerts":
        await reply(ctx.alerts());
        return { handled: cmd };

      case "/queue": {
        const pending = control.pendingApprovals();
        if (!pending.length) { await reply("No drafts awaiting approval."); return { handled: cmd }; }
        const lines = pending.slice(0, 15).map((a) => {
          const mins = Math.round((ctx.now() - a.createdAt) / 60_000);
          return `• ${redact(a.subject ?? "(no subject)").slice(0, 60)}  (${mins} min ago)`;
        });
        await reply(`${pending.length} draft(s) awaiting approval - buttons are on each draft message:\n\n${lines.join("\n")}`);
        return { handled: cmd };
      }

      case "/pause":
        if (control.isPaused()) { await reply("Already paused."); return { handled: cmd }; }
        control.setPaused(true, userId);
        await reply("⏸ PAUSED. Nothing will be sent - automatically or by approval.\nMail is still read and queued for people.\n/status to check.");
        return { handled: cmd };

      case "/resume": {
        if (role !== ROLES.OWNER) {
          control.audit({ event: "refused", reason: "resume needs owner", user: userId });
          await reply("Only the owner can resume. You can /pause at any time.");
          return { refused: "not owner" };
        }
        if (String(ctx.env.FORCE_HUMAN_REVIEW ?? "").toLowerCase() === "true") {
          await reply("The SERVER kill switch (FORCE_HUMAN_REVIEW=true) is on. That can only be turned off on the server.");
          return { refused: "server kill switch" };
        }
        if (!control.isPaused()) { await reply("Not paused."); return { handled: cmd }; }
        const id = control.createConfirm("resume", userId);
        await reply("Resume sending? This button works once, for 60 seconds.", {
          buttons: [[{ text: "▶️ Yes, resume", callback_data: control.callbackData("c", id) }]],
        });
        return { handled: cmd, pendingConfirm: id };
      }

      default:
        await reply("Unknown command. /help lists what I can do.");
        return { handled: "unknown" };
    }
  }

  // ---------------- buttons ----------------
  if (update.callback_query) {
    const q = update.callback_query;
    const userId = String(q.from?.id ?? "");
    const role = roles.get(userId);
    if (!role) {
      control.audit({ event: "denied", reason: "button from non-allowlisted user", user: userId });
      return { ignored: "stranger" };
    }
    if (q.message?.chat?.type !== "private") {
      control.audit({ event: "denied", reason: "button outside private chat", user: userId });
      return { ignored: "not a private chat" };
    }
    if (rateLimited(ctx, userId)) return { ignored: "rate limited" };

    const parsed = control.parseCallback(q.data);
    if (!parsed) {
      control.audit({ event: "denied", reason: "bad button signature", user: userId });
      await api.answer(q.id, "This button is invalid.");
      return { refused: "bad signature" };
    }

    const finish = async (text, result) => {
      await api.answer(q.id, text);
      if (q.message) {
        await api.clearButtons(q.message.chat.id, q.message.message_id); // no second press
        await api.send(q.message.chat.id, text);
      }
      control.audit({ event: "button", user: userId, role, verb: parsed.verb, id: parsed.id, result: text });
      return result;
    };

    if (parsed.verb === "c") {
      const c = control.consumeConfirm(parsed.id, userId);
      if (!c.ok) return finish(`Not done: ${c.reason}`, { refused: c.reason });
      if (c.action === "resume") {
        if (role !== ROLES.OWNER) return finish("Only the owner can resume.", { refused: "not owner" });
        control.setPaused(false, userId);
        return finish("▶️ Resumed. Sending returns to the server's configured mode.", { handled: "resume" });
      }
      return finish("Unknown confirmation.", { refused: "unknown action" });
    }

    if (parsed.verb === "r") {
      const d = control.decide(parsed.id, "reject", userId);
      if (!d.ok) return finish(`Not done: ${d.reason}`, { refused: d.reason });
      return finish("✋ Left for a person in the mailbox.", { handled: "reject" });
    }

    if (parsed.verb === "a") {
      // Paused means nothing leaves - checked BEFORE consuming the approval, so
      // it stays pending and can be approved again after a resume.
      if (control.isPaused() || String(ctx.env.FORCE_HUMAN_REVIEW ?? "").toLowerCase() === "true") {
        await api.answer(q.id, "System is paused - approvals are blocked. It stays in the queue.");
        control.audit({ event: "refused", reason: "approve while paused", user: userId, id: parsed.id });
        return { refused: "paused" };
      }
      const d = control.decide(parsed.id, "approve", userId);
      if (!d.ok) return finish(`Not sent: ${d.reason}`, { refused: d.reason });
      const r = await ctx.deliver(d.approval);
      return r.ok
        ? finish("✅ Sent.", { handled: "approve" })
        : finish(`Not sent: ${r.reason}`, { refused: r.reason });
    }
  }

  return { ignored: "unsupported update" };
}

// ------------------------------------------------------------------ main loop
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const env = process.env;
  const token = env.TELEGRAM_BOT_TOKEN;

  // Refuse to start in any insecure configuration, with a clear reason.
  const problems = [];
  if (!token) problems.push("TELEGRAM_BOT_TOKEN is not set");
  let roles;
  try { roles = parseRoles(env); } catch (e) { problems.push(e.message); roles = new Map(); }
  if (![...roles.values()].includes(ROLES.OWNER)) problems.push("TELEGRAM_OWNER_ID is not set");
  if (!env.TELEGRAM_CALLBACK_SECRET || env.TELEGRAM_CALLBACK_SECRET.length < 32)
    problems.push("TELEGRAM_CALLBACK_SECRET missing or under 32 chars (generate: node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\")");
  if (problems.length) {
    console.error("Bot will not start:\n  - " + problems.join("\n  - "));
    process.exit(1);
  }

  const control = new Control();
  const api = telegramApi(token);
  const { evaluate } = await import("./alerts.js");

  const ctx = {
    env, control, roles, api,
    now: () => Date.now(),
    rate: new Map(),
    status: () => statusText({ env, control, runs: readRunsToday() }),
    alerts: () => {
      const a = evaluate(readRunsToday());
      return a.length ? a.map((x) => `[${x.severity.toUpperCase()}] ${x.name}\n${x.detail}\n→ ${x.action}`).join("\n\n") : "All clear.";
    },
    deliver: (approval) => deliverApproval(approval, { env, control }),
  };

  // A webhook and long polling cannot coexist; clear any webhook left behind.
  await api.call("deleteWebhook", { drop_pending_updates: false }).catch(() => {});
  const me = await api.call("getMe", {});
  const owners = [...roles.values()].filter((r) => r === ROLES.OWNER).length;
  const operators = [...roles.values()].filter((r) => r === ROLES.OPERATOR).length;
  console.log(`bot @${me.username} listening (long polling, no inbound port) - ${owners} owner, ${operators} operator(s)`);
  control.audit({ event: "bot_started", owners, operators });

  let offset = 0;
  let backoff = 1000;
  for (;;) {
    try {
      const updates = await api.call("getUpdates", {
        offset, timeout: 30, allowed_updates: ["message", "callback_query"],
      });
      for (const u of updates) {
        offset = u.update_id + 1; // advance FIRST: a crashing update is never redelivered forever
        try {
          await handleUpdate(u, ctx);
        } catch (err) {
          console.error(`[bot] handler error: ${redactToken(err.message, token)}`);
          control.audit({ event: "handler_error", error: redactToken(err.message, token) });
        }
      }
      backoff = 1000;
    } catch (err) {
      console.error(`[bot] poll error: ${redactToken(err.message, token)} - retrying in ${backoff}ms`);
      await new Promise((r) => setTimeout(r, backoff));
      backoff = Math.min(backoff * 2, 60_000);
    }
  }
}
