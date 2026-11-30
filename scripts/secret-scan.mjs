// Secret + personal-data scanner. Runs before every commit (git pre-commit hook)
// and on demand (npm run scan). Exits 1 on ANY finding, so a commit is refused.
//
// Three independent checks, because each misses things the others catch:
//   1. EXACT VALUES: every value in your real .env is searched for, byte for byte,
//      in every file git would commit. This catches your actual keys even if they
//      do not look like keys. The values are never printed.
//   2. PATTERNS: shapes of common credentials (Anthropic, Telegram, Google OAuth,
//      private keys, JWTs, AWS) - catches keys that are NOT in your .env, e.g. one
//      pasted into a test file.
//   3. PERSONAL IDS: your Telegram id, spreadsheet ids, personal email addresses.
//      Not secrets, but they should not be published.
//
// Findings print as  file:line  rule  and a MASKED preview, never the value.

import { readFileSync, existsSync } from "node:fs";
import { execSync } from "node:child_process";

const files = execSync("git ls-files --cached --others --exclude-standard", { encoding: "utf8" })
  .split("\n").map((f) => f.trim()).filter((f) => f && !f.startsWith("node_modules/"));

// --- 1. exact values from .env (never printed) ---
const SAFE_VALUES = new Set(["true", "false", "file", "gmail", "shadow", "draft", "send", "urgent", "warning", "all",
  "workspace", "personal", "claude-haiku-4-5", "claude-sonnet-4-5"]);
const envValues = [];
if (existsSync(".env")) {
  for (const line of readFileSync(".env", "utf8").split(/\r?\n/)) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (!m) continue;
    const value = m[2].trim().replace(/^['"]|['"]$/g, "");
    // Long all-digit values (Telegram ids) ARE checked: an earlier version skipped
    // every numeric value and so never looked for the owner's id. Only short
    // numbers and decimals (thresholds like 0.85, 200) are skipped.
    const isThreshold = /^\d{1,6}$/.test(value) || /^\d+\.\d+$/.test(value);
    if (value.length >= 8 && !SAFE_VALUES.has(value) && !isThreshold
        && !value.startsWith("./") && !/^is:unread/.test(value) && !/^support@yourclient/.test(value)
        && !value.includes("REPLACE_ME"))
      envValues.push({ key: m[1], value });
  }
}

// --- 2. credential shapes ---
const PATTERNS = [
  ["Anthropic API key", /sk-ant-[A-Za-z0-9_-]{20,}/],
  ["OpenAI API key", /\bsk-(proj-)?[A-Za-z0-9]{32,}/],
  ["Telegram bot token", /\b\d{8,10}:AA[A-Za-z0-9_-]{30,}/],
  ["Google OAuth client secret", /GOCSPX-[A-Za-z0-9_-]{20,}/],
  ["Google access token", /ya29\.[A-Za-z0-9_-]{20,}/],
  ["Google refresh token", /\b1\/\/0[A-Za-z0-9_-]{30,}/],
  ["Google API key", /AIza[0-9A-Za-z_-]{35}/],
  ["Private key block", /-----BEGIN (RSA |EC |OPENSSH |)PRIVATE KEY-----/],
  ["Service-account JSON", /"private_key"\s*:\s*"-----BEGIN/],
  ["AWS access key", /\bAKIA[0-9A-Z]{16}\b/],
  ["JWT", /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ["Hex secret assigned in config", /(SECRET|TOKEN|PASSWORD|API_KEY)\s*[=:]\s*['"]?[a-f0-9]{32,}/i],
];

// --- 3. personal identifiers ---
// The specific identifiers live in .scan-private (gitignored), NOT in this file:
// the first version listed them here, so publishing the scanner would have
// published exactly what it guards. Test data uses @example.com (RFC 2606).
const PERSONAL = [["Address at a real email provider", /[A-Za-z0-9._%+-]+@(gmail|yahoo|outlook|hotmail|icloud)\.com/i]];
if (existsSync(".scan-private")) {
  for (const line of readFileSync(".scan-private", "utf8").split(/\r?\n/)) {
    const p = line.trim();
    if (p && !p.startsWith("#")) PERSONAL.push(["Personal identifier (.scan-private)", new RegExp(p, "i")]);
  }
} else {
  console.warn("  ! .scan-private not found - personal identifiers are NOT being checked");
}
const ALLOWED_EMAILS = /^$/; // nothing at a real provider is allowed any more

const findings = [];
const mask = (s) => (s.length <= 8 ? "****" : s.slice(0, 4) + "…" + "*".repeat(6));

for (const file of files) {
  if (!existsSync(file)) continue;
  let text;
  try { text = readFileSync(file, "utf8"); } catch { continue; }
  if (text.includes("\u0000")) continue; // binary
  const lines = text.split("\n");
  lines.forEach((line, i) => {
    for (const { key, value } of envValues)
      if (line.includes(value)) findings.push(`${file}:${i + 1}  REAL .env VALUE (${key})  ${mask(value)}`);
    for (const [rule, re] of PATTERNS) {
      const m = line.match(re);
      if (m) findings.push(`${file}:${i + 1}  ${rule}  ${mask(m[0])}`);
    }
    for (const [rule, re] of PERSONAL) {
      const m = line.match(re);
      if (m && !(rule === "Personal email address" && ALLOWED_EMAILS.test(m[0])))
        findings.push(`${file}:${i + 1}  ${rule}  ${mask(m[0])}`);
    }
  });
}

console.log(`  scanned ${files.length} files against ${envValues.length} real .env values, ${PATTERNS.length} credential patterns, ${PERSONAL.length} personal-id rules`);
if (findings.length) {
  console.error(`\n  ✖ ${findings.length} finding(s) - commit refused:\n    ` + findings.join("\n    "));
  process.exit(1);
}
console.log("  ✔ clean - no secrets or personal identifiers in anything git would commit");
