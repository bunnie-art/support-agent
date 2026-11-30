// Find your Telegram chat ID, and verify the bot can reach you.
//
// Run this AFTER creating a bot with @BotFather and putting the token in .env.
//
//   1. Open Telegram, find your bot by the @username BotFather gave you
//   2. Send it any message (literally "hi")
//   3. node scripts/telegram-chat-id.mjs
//
// It reads pending updates, shows every chat that has messaged the bot, writes
// the chat ID to .env, and sends a confirmation message so you know the whole
// path works before relying on it for a chargeback at 11pm.
//
// Why a script rather than "look it up": the common failure is a bot that
// cannot message you because you never started a conversation with it. Telegram
// bots cannot initiate contact - the human must message first. Discovering that
// during an incident is the wrong time.

import "dotenv/config";
import { readFile, writeFile } from "node:fs/promises";

const token = process.env.TELEGRAM_BOT_TOKEN;
if (!token) {
  console.error("TELEGRAM_BOT_TOKEN is not set in .env.");
  console.error("Create a bot: open Telegram, message @BotFather, send /newbot,");
  console.error("then paste the token into .env as TELEGRAM_BOT_TOKEN=...");
  process.exit(1);
}

const api = (m) => `https://api.telegram.org/bot${token}/${m}`;

const me = await fetch(api("getMe")).then((r) => r.json()).catch(() => null);
if (!me?.ok) {
  console.error("Telegram rejected the token. Check TELEGRAM_BOT_TOKEN in .env.");
  console.error(me?.description ? `  ${me.description}` : "");
  process.exit(1);
}
console.log(`\nBot: @${me.result.username} (${me.result.first_name})\n`);

const updates = await fetch(api("getUpdates")).then((r) => r.json());
const chats = new Map();
for (const u of updates.result ?? []) {
  const c = u.message?.chat ?? u.channel_post?.chat;
  if (c) chats.set(c.id, c);
}

if (chats.size === 0) {
  console.error("No messages found.\n");
  console.error(`Open Telegram, search for @${me.result.username}, press START,`);
  console.error("send it any message, then run this again.\n");
  console.error("Note: a bot can never message you first - you must contact it once.");
  process.exit(1);
}

console.log("Chats that have messaged this bot:\n");
for (const [id, c] of chats) {
  const name = c.title ?? [c.first_name, c.last_name].filter(Boolean).join(" ") ?? "(unknown)";
  console.log(`  ${id}   ${c.type.padEnd(10)} ${name}`);
}

const [chatId] = [...chats.keys()];
if (chats.size > 1) {
  console.log(`\nMultiple chats found; using the first (${chatId}).`);
  console.log("Edit TELEGRAM_CHAT_ID in .env by hand if that is the wrong one.");
}

// Upsert, so re-running never leaves two TELEGRAM_CHAT_ID lines.
const envPath = new URL("../.env", import.meta.url);
let env = "";
try { env = await readFile(envPath, "utf8"); } catch { /* first run */ }
const line = `TELEGRAM_CHAT_ID='${chatId}'`;
env = /^TELEGRAM_CHAT_ID=/m.test(env)
  ? env.replace(/^TELEGRAM_CHAT_ID=.*$/m, line)
  : (env === "" || env.endsWith("\n") ? env : env + "\n") + line + "\n";
await writeFile(envPath, env, "utf8");
console.log(`\nWrote TELEGRAM_CHAT_ID=${chatId} to .env`);

// Prove the full path works, now, rather than assuming it.
const test = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    chat_id: chatId,
    text: "Support Agent connected. Urgent escalations will arrive here.",
  }),
}).then((r) => r.json());

console.log(test.ok
  ? "Sent a test message - check Telegram.\n"
  : `Test message FAILED: ${test.description}\n`);
