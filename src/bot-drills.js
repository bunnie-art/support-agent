// Security drills for the Telegram control bot. No network, no real token.
//
// Each drill is an attack or a mistake that can really happen, asserted to fail
// safely. These are the tests to show anyone who asks "is this safe?".
//
// Run: npm run bot:drills

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Isolated state: drills never touch the real state/ directory.
const DIR = mkdtempSync(join(tmpdir(), "support-bot-"));
process.env.CONTROL_STATE_DIR = DIR;

const { Control, parseRoles } = await import("./control.js");
const { handleUpdate, deliverApproval, statusText } = await import("./bot.js");
const { FileInbox, killSwitchActive, MODES } = await import("./inbox.js");
const { redactToken } = await import("./notify.js");

const SECRET = "s".repeat(48);
const OWNER = "111", OPERATOR = "222", STRANGER = "999";
const env = {
  TELEGRAM_OWNER_ID: OWNER,
  TELEGRAM_OPERATOR_IDS: OPERATOR,
  INBOX: "file",
  DELIVERY_MODE: "draft",
  CONTROL_STATE_DIR: DIR,
};

let clock = Date.now();
const control = new Control({ dir: DIR, secret: SECRET, now: () => clock });
const roles = parseRoles(env);

const sent = [], answers = [];
const api = {
  send: async (chatId, text, opts = {}) => { sent.push({ chatId, text, opts }); },
  answer: async (id, text) => { answers.push(text); },
  clearButtons: async () => {},
};

let deliverCalls = 0;
const ctx = {
  env, control, roles, api,
  now: () => clock,
  rate: new Map(),
  status: () => statusText({ env, control, runs: [] }),
  alerts: () => "All clear.",
  deliver: async (a) => { deliverCalls++; return deliverApproval(a, { env, control }); },
};

let uid = 0;
const msg = (from, text, chatType = "private") => ({
  update_id: ++uid,
  message: { message_id: uid, from: { id: Number(from) }, chat: { id: Number(from), type: chatType }, text },
});
const press = (from, data) => ({
  update_id: ++uid,
  callback_query: { id: `q${uid}`, from: { id: Number(from) }, data, message: { message_id: 50, chat: { id: Number(from), type: "private" } } },
});

let pass = 0, total = 0;
const check = (name, ok, detail = "") => {
  total++; if (ok) pass++;
  console.log(`  ${ok ? "PASS" : "**FAIL**"}  ${name}${detail ? ` - ${detail}` : ""}`);
};
const reset = () => { sent.length = 0; answers.length = 0; };

// A legitimate, approvable draft (written to the file inbox as a real draft).
async function makeApproval(overrides = {}) {
  const messageId = `drill-${++uid}`;
  const inbox = new FileInbox({ mode: MODES.DRAFT, env });
  const text = overrides.draft ?? "Your parcel is delayed. We will investigate and update you.";
  const { draftId } = await inbox.createDraft({ id: messageId }, text);
  const item = {
    messageId, draftId, to: "customer@example.com", subject: "Where is my order?",
    draft: text, grounded: true, action: "auto_send", category: "order_status",
    reasons: ["all policy checks passed"], ...overrides,
  };
  return { id: control.createApproval(item), item, inbox };
}

console.log("\n  TELEGRAM CONTROL - SECURITY DRILLS (no network)\n");

// ── Who can talk to it ──────────────────────────────────────────────────
console.log("  who can control it");
{
  reset();
  const r = await handleUpdate(msg(STRANGER, "/pause"), ctx);
  check("stranger sends /pause: ignored, system NOT paused", r.ignored === "stranger" && !control.isPaused());
  check("stranger gets NO reply (bot does not reveal itself)", sent.length === 0);
}
{
  reset();
  const r = await handleUpdate(msg(OWNER, "/pause", "group"), ctx);
  check("owner's command from a GROUP chat: ignored", r.ignored === "not a private chat" && !control.isPaused());
}
{
  const r = await handleUpdate({ update_id: ++uid, message: { from: { id: Number(STRANGER) }, chat: { id: Number(OWNER), type: "private" }, text: "/pause" } }, ctx);
  check("stranger spoofing the owner's chat id: ignored", r.ignored && !control.isPaused());
}
{
  let threw = false;
  try { parseRoles({ TELEGRAM_OWNER_ID: "1,2" }); } catch { threw = true; }
  check("two owners configured: refused (exactly one owner)", threw);
  check("usernames are not accepted as ids", parseRoles({ TELEGRAM_OWNER_ID: "@someone" }).size === 0);
}

// ── Pause / resume ───────────────────────────────────────────────────────
console.log("\n  pause and resume");
{
  reset();
  await handleUpdate(msg(OPERATOR, "/pause"), ctx);
  check("operator can /pause", control.isPaused());
  check("pause reaches the mail adapter (kill switch on)", killSwitchActive(env));
}
{
  reset();
  const r = await handleUpdate(msg(OPERATOR, "/resume"), ctx);
  check("operator cannot /resume", r.refused === "not owner" && control.isPaused());
}
let confirmId;
{
  reset();
  const r = await handleUpdate(msg(OWNER, "/resume"), ctx);
  confirmId = r.pendingConfirm;
  check("owner /resume asks for confirmation, does NOT resume yet", Boolean(confirmId) && control.isPaused());
  const btn = sent[0]?.opts?.buttons?.[0]?.[0]?.callback_data;
  reset();
  const r2 = await handleUpdate(press(OPERATOR, btn), ctx);
  check("operator pressing the owner's confirm button: refused", Boolean(r2.refused) && control.isPaused());
}
{
  reset();
  const r = await handleUpdate(msg(OWNER, "/resume"), ctx);
  const btn = sent[0].opts.buttons[0][0].callback_data;
  clock += 61_000; // the confirmation window passes
  const r2 = await handleUpdate(press(OWNER, btn), ctx);
  check("confirm pressed after 60s: refused, still paused", Boolean(r2.refused) && control.isPaused(), r2.refused);
}
{
  reset();
  await handleUpdate(msg(OWNER, "/resume"), ctx);
  const btn = sent[0].opts.buttons[0][0].callback_data;
  await handleUpdate(press(OWNER, btn), ctx);
  check("owner confirms within 60s: resumed", !control.isPaused());
  const r = await handleUpdate(press(OWNER, btn), ctx);
  check("same confirm button pressed twice: second refused", Boolean(r.refused));
}
{
  reset();
  const r = await handleUpdate(msg(OWNER, "/resume"), { ...ctx, env: { ...env, FORCE_HUMAN_REVIEW: "true" } });
  check("/resume cannot override the SERVER kill switch", r.refused === "server kill switch");
}

// ── Forged and tampered buttons ─────────────────────────────────────────
console.log("\n  forged buttons");
{
  const { id } = await makeApproval();
  reset();
  const r1 = await handleUpdate(press(OWNER, `a:${id}:AAAAAAAAAAAAAAAAAAAAAA`), ctx);
  check("approve button with a forged signature: refused", r1.refused === "bad signature" && deliverCalls === 0);
  const genuine = control.callbackData("r", id);
  const tampered = genuine.replace(/^r:/, "a:"); // turn a REJECT button into an APPROVE
  const r2 = await handleUpdate(press(OWNER, tampered), ctx);
  check("reject button edited into approve: refused", r2.refused === "bad signature" && deliverCalls === 0);
  const other = new Control({ dir: DIR, secret: "x".repeat(48) }).callbackData("a", id);
  const r3 = await handleUpdate(press(OWNER, other), ctx);
  check("button signed with a different secret: refused", r3.refused === "bad signature");
  const r4 = await handleUpdate(press(STRANGER, control.callbackData("a", id)), ctx);
  check("stranger pressing a GENUINE forwarded button: ignored", r4.ignored === "stranger" && deliverCalls === 0);
}

// ── Approvals ────────────────────────────────────────────────────────────
console.log("\n  approvals");
{
  let threw = 0;
  const bad = [
    { reasons: ["hard stop: chargeback threat"] },
    { category: "legal_safety" },
    { securityFlag: true },
    { action: "human_urgent" },
    { grounded: false },
  ];
  for (const b of bad) { try { await makeApproval(b); } catch { threw++; } }
  check("cannot even CREATE an approval for: hard stop / legal / security / urgent / ungrounded", threw === bad.length, `${threw}/${bad.length} refused`);
}
{
  const { id, item } = await makeApproval();
  reset();
  deliverCalls = 0;
  const r = await handleUpdate(press(OPERATOR, control.callbackData("a", id)), ctx);
  check("valid approval by operator: sent", r.handled === "approve" && control.getApproval(id).status === "sent", r.refused);
  const r2 = await handleUpdate(press(OWNER, control.callbackData("a", id)), ctx);
  check("same approval pressed again: refused (single use)", Boolean(r2.refused), r2.refused);
}
{
  const { id } = await makeApproval();
  control.setPaused(true, OWNER);
  reset();
  const r = await handleUpdate(press(OWNER, control.callbackData("a", id)), ctx);
  check("approve while PAUSED: refused, stays in the queue", r.refused === "paused" && control.getApproval(id).status === "pending");
  control.setPaused(false, OWNER);
}
{
  const { id } = await makeApproval();
  clock += 25 * 60 * 60 * 1000; // 25 hours later
  const r = await handleUpdate(press(OWNER, control.callbackData("a", id)), ctx);
  check("approval used after 24h: refused (expired)", Boolean(r.refused), r.refused);
}
{
  // Double-send protection: a colleague already sent it from Gmail.
  const { id, item } = await makeApproval();
  const { rm } = await import("node:fs/promises");
  await rm(new URL(`${item.messageId}.draft.txt`, new URL("../logs/outbox/", import.meta.url)));
  const r = await handleUpdate(press(OWNER, control.callbackData("a", id)), ctx);
  check("draft already sent/deleted in the mailbox: approval refused (no double send)", Boolean(r.refused), r.refused);
}
{
  // A colleague edited the draft after the phone showed it.
  const { id, item } = await makeApproval();
  writeFileSync(new URL(`${item.messageId}.draft.txt`, new URL("../logs/outbox/", import.meta.url)), "We will refund you $5,000 today.");
  const r = await handleUpdate(press(OWNER, control.callbackData("a", id)), ctx);
  check("draft EDITED in the mailbox since you saw it: refused", Boolean(r.refused), r.refused);
}
{
  const { id } = await makeApproval();
  const shadowCtx = { ...ctx, env: { ...env, DELIVERY_MODE: "shadow" }, deliver: (a) => deliverApproval(a, { env: { ...env, DELIVERY_MODE: "shadow" }, control }) };
  const r = await handleUpdate(press(OWNER, control.callbackData("a", id)), shadowCtx);
  check("approve in SHADOW mode: nothing can be sent", Boolean(r.refused), r.refused);
}

// ── The mail adapter, attacked directly ─────────────────────────────────
console.log("\n  mail adapter (bypassing the bot)");
{
  const inbox = new FileInbox({ mode: MODES.DRAFT, env });
  let refused = 0;
  try { await inbox.send({ id: "x1" }, "hi"); } catch (e) { if (e.refusedByMode) refused++; }
  try { await inbox.send({ id: "x1" }, "hi", { approvalId: "a".repeat(24) }); } catch (e) { if (e.refusedByMode) refused++; }
  const { id } = await makeApproval();
  control.decide(id, "approve", OWNER);
  try { await inbox.send({ id: "some-OTHER-message" }, "hi", { approvalId: id }); } catch (e) { if (e.refusedByMode) refused++; }
  check("draft mode: send with no approval / fake approval / approval for ANOTHER message: all refused", refused === 3, `${refused}/3`);
}

// ── Failure safety ───────────────────────────────────────────────────────
console.log("\n  failure safety");
{
  const bad = mkdtempSync(join(tmpdir(), "triage-corrupt-"));
  writeFileSync(join(bad, "control.json"), "{ this is not json");
  check("corrupt state file reads as PAUSED (fail closed)", new Control({ dir: bad }).isPaused());
  check("corrupt state file engages the kill switch", killSwitchActive({ CONTROL_STATE_DIR: bad }));
}
{
  const t = "123456789:AAH" + "x".repeat(32);
  const leaked = `request to https://api.telegram.org/bot${t}/getUpdates failed`;
  check("bot token never appears in error text", !redactToken(leaked, t).includes(t) && !redactToken(leaked).includes(t));
}
{
  const fresh = { ...ctx, rate: new Map() };
  let ignored = 0;
  for (let i = 0; i < 30; i++) { const r = await handleUpdate(msg(OWNER, "/status"), fresh); if (r.ignored === "rate limited") ignored++; }
  check("command flood: limited to 20/minute", ignored === 10, `${ignored} dropped`);
}
{
  const fresh = new Control({ dir: mkdtempSync(join(tmpdir(), "triage-nosecret-")), secret: "" });
  let threw = false;
  try { fresh.callbackData("a", "a".repeat(24)); } catch { threw = true; }
  check("no signing secret configured: buttons cannot be created", threw);
}
{
  const { readFileSync } = await import("node:fs");
  const audit = readFileSync(join(DIR, "audit.jsonl"), "utf8");
  check("strangers' attempts are in the audit log", audit.includes('"reason":"not allowlisted"'));
  check("forged buttons are in the audit log", audit.includes('"reason":"bad button signature"'));
}

console.log(`\n  ${pass}/${total} security drills passed\n`);
process.exit(pass === total ? 0 : 1);
