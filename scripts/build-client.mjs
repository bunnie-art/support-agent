// Build a ready-to-import n8n triage workflow for ONE client, from their knowledge base.
//
//   node scripts/build-client.mjs --client acme --kb clients/acme/kb
//        [--chat-id 123456789] [--sheet-id <google sheet id>] [--refund-limit 150]
//
// Output: clients/<client>/support-agent.json  →  n8n: Import from File.
//
// WHAT CHANGES PER CLIENT, AND WHAT DOES NOT - the design rule:
//   * KNOWLEDGE (what the agent may SAY) comes from the client's .md files. Edit freely.
//   * RULES (what the agent is ALLOWED TO DO) stay in tested code: hard stops, deny-wins,
//     injection handling, draft inspection. A knowledge file can never loosen them - //     a document that says "refunds up to $5,000 are fine" changes nothing.
//   * The ONE rule exposed as an option is the refund limit, and changing it prints a
//     warning, because it is a business decision the client must sign off.
//
// Knowledge-base format: one .md file per topic; a "# Title" line; one "## Section"
// per answerable topic, with its text underneath. Sections are what gets retrieved.

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { loadKb } from "../src/retrieve.js";

// ---------- arguments ----------
const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1]]] : acc), [])
);
const client = String(args.client ?? "").toLowerCase().replace(/[^a-z0-9-]/g, "");
if (!client || !args.kb) {
  console.error("usage: node scripts/build-client.mjs --client <name> --kb <folder of .md files> [--chat-id N] [--sheet-id ID] [--refund-limit N]");
  process.exit(1);
}
const kbDir = resolve(args.kb);
if (!existsSync(kbDir)) { console.error(`knowledge folder not found: ${kbDir}`); process.exit(1); }

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const template = JSON.parse(read("n8n/workflows/support-agent.json"));

// ---------- 1. the client's knowledge base ----------
const chunks = await loadKb(kbDir);
if (chunks.length === 0) {
  console.error("No sections found. Each .md file needs '## Section' headings with text under them.");
  process.exit(1);
}
const filesSeen = new Set(chunks.map((c) => c.file));
console.log(`\n  knowledge base: ${chunks.length} sections from ${filesSeen.size} files in ${args.kb}`);

// ---------- 2. code nodes: always the CURRENT tested, generated code ----------
// The template's code is replaced, not trusted: whatever src/ says today is what ships.
const retrieveCode = read("n8n/generated/retrieve.code.js").replace(
  /^const KB_CHUNKS = .*;$/m,
  `// CLIENT: ${client} - knowledge base built from ${args.kb} on ${new Date().toISOString().slice(0, 10)}\n` +
  `const KB_CHUNKS = ${JSON.stringify(chunks)};`
);
if (!retrieveCode.includes(`CLIENT: ${client}`)) throw new Error("could not embed the client knowledge base");

let gateCode = read("n8n/generated/gate.code.js");
let checkCode = read("n8n/generated/check-draft.code.js");
if (args["refund-limit"] !== undefined) {
  const limit = Number(args["refund-limit"]);
  if (!Number.isFinite(limit) || limit < 0) { console.error("--refund-limit must be a number"); process.exit(1); }
  gateCode = gateCode.replace("MAX_AUTO_REFUND_USD: 200", `MAX_AUTO_REFUND_USD: ${limit}`);
  checkCode = checkCode.replace("maxRefund: 200", `maxRefund: ${limit}`);
  console.log(`  ⚠ refund limit set to $${limit} - a RULE change. Get the client's written sign-off.`);
}

const CODE = {
  "Retrieve Knowledge (generated from retrieve.js)": retrieveCode,
  "Policy Gate (generated from gate.js)": gateCode,
  "Check Draft (generated from gate.js)": checkCode,
  "Build Log Row (generated from logger.js)": read("n8n/generated/log-row.code.js"),
  "Format Alert (safe)": read("n8n/nodes/format-alert.code.js"),
  "Kill Switch": read("n8n/nodes/kill-switch.code.js"),
};
const wf = structuredClone(template);
for (const [name, code] of Object.entries(CODE)) {
  const node = wf.nodes.find((n) => n.name === name);
  if (!node) throw new Error(`template is missing the "${name}" node`);
  node.parameters.jsCode = code;
}
const drafter = wf.nodes.find((n) => n.name === "Claude: Draft Reply");
drafter.parameters.options.system = read("n8n/generated/drafter-prompt.txt");
wf.name = `Support Agent - ${client}`;
delete wf.meta;

// ---------- 3. self-check: can every section actually be found? ----------
// Runs the REAL generated retrieval node in a sandbox: for each section, an email
// asking about it (its heading + first sentence) must retrieve that section.
function runNode(body, json, nodes) {
  const $ = (n) => ({ item: { json: nodes[n] } });
  return vm.runInNewContext(`(function(){\n${body}\n})()`, { $json: json, $ }).json;
}
const misses = [];
for (const c of chunks) {
  const firstSentence = c.text.split(/(?<=[.!?])\s/)[0].slice(0, 200);
  const out = runNode(retrieveCode, { category: "product_info", security_flag: false },
    { "New Email": { Subject: c.heading, snippet: firstSentence } });
  if (!out.kb_passages.some((p) => p.id === c.id)) misses.push(c.id);
}
const pct = Math.round((1 - misses.length / chunks.length) * 100);
console.log(`  self-retrieval: ${pct}% of sections are found by a question about them`);
if (misses.length) {
  console.log(`  ⚠ not found: ${misses.join(", ")}`);
  console.log("    Fix: give those sections clearer '## ' headings using the words customers use,");
  console.log("    or add the customers' wording to SYNONYMS in src/retrieve.js (then rebuild).");
}

// ---------- 3b. the REAL test: questions in customers' own words ----------
// Self-retrieval above is easy (it asks with each section's own heading words). The
// first real client tried scored 1/5 on real wording until the KB gained
// "Customers may ask:" lines - then 6/6. So every client gets a questions file:
//   clients/<client>/questions.json  =  [{ "q": "customer wording", "expect": "file#section" | null }]
// expect null = the KB does NOT cover it and retrieval must find NOTHING (so a person
// answers instead of the AI guessing).
const qFile = new URL(`../clients/${client}/questions.json`, import.meta.url);
let realScore = null;
if (existsSync(qFile)) {
  const qs = JSON.parse(readFileSync(qFile, "utf8"));
  const valid = new Set(chunks.map((c) => c.id));
  const bad = qs.filter((x) => x.expect && !valid.has(x.expect));
  if (bad.length) { console.error(`  ✖ questions.json names sections that do not exist: ${bad.map((b) => b.expect).join(", ")}`); process.exit(1); }
  let ok = 0;
  const wrong = [];
  for (const { q, expect } of qs) {
    const got = runNode(retrieveCode, { category: "product_info", security_flag: false }, { "New Email": { Subject: "", snippet: q } })
      .kb_passages.map((p) => p.id);
    const pass = expect ? got.includes(expect) : got.length === 0;
    if (pass) ok++; else wrong.push(`"${q}" → got ${got.join(", ") || "(nothing)"}, expected ${expect ?? "(nothing)"}`);
  }
  realScore = Math.round((ok / qs.length) * 100);
  console.log(`  real-wording test: ${ok}/${qs.length} (${realScore}%) from questions.json`);
  for (const w of wrong) console.log(`    ✖ ${w}`);
  if (realScore < 80) console.log("  ⚠ below 80%: add 'Customers may ask: …' lines to the missed sections, then rebuild.");
} else {
  console.log("  ⚠ no questions.json - retrieval is UNTESTED on real customer wording.");
  console.log("    Add 10-20 real past customer questions before going live (see clients/README.md).");
}

// ---------- 4. client settings ----------
let json = JSON.stringify(wf, null, 2);
if (args["chat-id"]) json = json.split("YOUR_TELEGRAM_CHAT_ID").join(String(args["chat-id"]));
if (args["sheet-id"]) json = json.split("YOUR_SPREADSHEET_ID").join(String(args["sheet-id"]));
const todo = [];
if (json.includes("YOUR_TELEGRAM_CHAT_ID")) todo.push("set the Telegram chat id (or pass --chat-id)");
if (json.includes("YOUR_SPREADSHEET_ID")) todo.push("pick the Google Sheet in 'Log to Google Sheets' (or pass --sheet-id)");

const outDir = new URL(`../clients/${client}/`, import.meta.url);
mkdirSync(outDir, { recursive: true });
writeFileSync(new URL("support-agent.json", outDir), json + "\n", "utf8");

console.log(`\n  ✔ wrote clients/${client}/support-agent.json`);
console.log("\n  Next, in the client's n8n:");
console.log("    1. Import from File → the JSON above");
console.log("    2. Attach the client's credentials: Gmail, Claude, Telegram, Google Sheets");
for (const t of todo) console.log(`    •  ${t}`);
console.log("    3. Import n8n/workflows/error-alerts.json too, and select it under Settings → Error Workflow");
console.log("    4. Run in SHADOW first: drafts only, never sends - measure before trusting it.\n");
