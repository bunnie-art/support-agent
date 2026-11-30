// Generate the n8n versions of the tested policy, and PROVE they still match.
//
// The rule from N8N-PLAN.md: n8n must run exactly the code the test suite covers.
// Hand-copying 200 lines into a Code node would silently fork the policy the day
// someone edits one copy and not the other. So the n8n artefacts are GENERATED
// from the source files, and `--check` fails if they drift.
//
// Produces:
//   n8n/generated/gate.code.js          body of the n8n "Policy Gate" Code node
//   n8n/generated/classifier-prompt.txt the exact system prompt the evals scored
//
// Run:   node scripts/build-n8n-gate.mjs           (write the files)
//        node scripts/build-n8n-gate.mjs --check   (CI: fail if stale or not equivalent)

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import vm from "node:vm";

const root = new URL("../", import.meta.url);
const read = (p) => readFileSync(new URL(p, root), "utf8");
const sha = (s) => createHash("sha256").update(s).digest("hex").slice(0, 16);

// ---- 1. gate.js -> pure definitions (drop the import, the exports, the CLI) ----
const gateSrc = read("src/gate.js");
const cut = gateSrc.indexOf("// ---- Policy self-test");
if (cut < 0) throw new Error("gate.js layout changed: self-test marker not found");
const GATE_DEFS = gateSrc
  .slice(0, cut)
  .split("\n")
  .filter((l) => !/^import\s/.test(l))
  .join("\n")
  .replace(/^export\s+/gm, "")
  .trim();

// ---- 2. the n8n adapter: maps n8n items onto decide() ----
// Kept tiny and obvious, because it is the one part NOT covered by gate.js tests.
const ADAPTER = `
// ---- n8n adapter (the only hand-written part) ----
// Email text comes from the trigger node; the classification is this item.
// kb_passages is filled in by the retrieval node; if it is empty (nothing relevant), which
// means the gate can never auto-send - "no knowledge-base passage" blocks it.
const trigger = $('New Email').item.json;
const email = { subject: trigger.Subject ?? '', body: trigger.snippet ?? '' };
const verdict = decide({
  email,
  classification: $json,
  passages: $json.kb_passages ?? [],
  config: { AUTO_SEND_MIN_CONFIDENCE: 0.85, MAX_AUTO_REFUND_USD: 200 },
});
return { json: { ...$json, action: verdict.action, reasons: verdict.reasons, autoSendable: verdict.autoSendable } };
`.trim();

const header = (src) =>
  `// GENERATED from ${src} by scripts/build-n8n-gate.mjs - DO NOT EDIT IN n8n.\n` +
  `// Edit the source, re-run the script, and re-paste. Source hash: ${sha(read(src))}\n`;

const GATE_NODE = `${header("src/gate.js")}\n${GATE_DEFS}\n\n${ADAPTER}\n`;

// ---- 3. the classifier prompt, byte-for-byte the one the evals scored ----
const cls = read("src/classify.js");
const m = cls.match(/const SYSTEM_PROMPT = `([\s\S]*?)`;/);
if (!m) throw new Error("classify.js layout changed: SYSTEM_PROMPT not found");
const PROMPT = m[1];

// ---- 4. equivalence proof: generated gate vs the real gate.js ----
async function proveEquivalent() {
  const real = await import(new URL("src/gate.js", root));
  const sandbox = {};
  vm.runInNewContext(`${GATE_DEFS}\nthis.decide = decide; this.inspectDraft = inspectDraft;`, sandbox);

  const cats = ["order_status", "refund_return", "technical", "billing", "product_info", "sales_lead", "legal_safety", "spam", "other"];
  const texts = [
    ["Where is my order?", "Tracking has not updated."],
    ["Refund", "I want my $450.00 back."],
    ["Refund", "I want my $45.00 back."],
    ["Claim", "Our lawyers will contact you about the injury."],
    ["Help", "I want to speak to a manager."],
    ["GDPR", "This is a subject access request."],
    ["", ""],
  ];
  let n = 0;
  for (const category of cats)
    for (const security_flag of [false, true])
      for (const requires_human of [false, true])
        for (const confidence of [0.3, 0.9])
          for (const urgency of ["low", "critical"])
            for (const passages of [[], [{ id: "x" }]])
              for (const [subject, body] of texts) {
                const input = { email: { subject, body }, classification: { category, security_flag, requires_human, confidence, urgency }, passages };
                const a = JSON.stringify(real.decide(input));
                const b = JSON.stringify(sandbox.decide(input));
                if (a !== b) throw new Error(`NOT EQUIVALENT on ${JSON.stringify(input)}\n real: ${a}\n gen:  ${b}`);
                n++;
              }
  for (const input of [null, undefined, "garbage"]) {
    if (JSON.stringify(real.decide({ email: {}, classification: input })) !== JSON.stringify(sandbox.decide({ email: {}, classification: input })))
      throw new Error("NOT EQUIVALENT on malformed classification");
    n++;
  }
  return n;
}

// ---- 5. retrieval: retrieve.js -> Code node with the knowledge base embedded ----
// The Node version reads data/kb/*.md from disk; n8n Cloud has no such disk, so the
// chunks are built HERE by the real loadKb() and embedded as data. Same chunking,
// same tokens, same scorer.
const retSrc = read("src/retrieve.js");
const retCut = retSrc.indexOf("// ---- CLI ----");
if (retCut < 0) throw new Error("retrieve.js layout changed: CLI marker not found");
const RETRIEVE_DEFS = retSrc
  .slice(0, retCut)
  // Remove ONLY loadKb (it needs a disk) and its own doc comment. The comment body
  // may not contain "*/", so the match cannot start at an EARLIER comment and
  // swallow everything in between - the first version did exactly that and deleted
  // shouldRetrieve(); the sandbox run below caught it.
  .replace(/\/\*\*(?:(?!\*\/)[^])*\*\/\s*export async function loadKb\([^)]*\)[^]*?\n}\n/, "")
  .split("\n")
  .filter((l) => !/^import\s/.test(l) && !l.includes("import.meta"))
  .join("\n")
  .replace(/^export\s+/gm, "")
  .trim();
if (RETRIEVE_DEFS.includes("function loadKb")) throw new Error("loadKb was not stripped");
for (const fn of ["function tokenize", "function shouldRetrieve", "function buildIndex", "function retrieve", "function formatPassages", "function emailToQuery", "function bm25"])
  if (!RETRIEVE_DEFS.includes(fn)) throw new Error(`retrieval extraction lost "${fn}"`);

const realRetrieve = await import(new URL("src/retrieve.js", root));
const KB_CHUNKS = await realRetrieve.loadKb();

const RETRIEVE_ADAPTER = `
// ---- n8n adapter ----
// Retrieval is gated on the classification (spam/no-op mail retrieves nothing).
const INDEX = buildIndex(KB_CHUNKS);
const trigger = $('New Email').item.json;
const email = { subject: trigger.Subject ?? '', body: trigger.snippet ?? '' };
const hits = shouldRetrieve($json) ? retrieve(emailToQuery(email), INDEX, { k: 3 }) : [];
return { json: { ...$json,
  kb_passages: hits.map((h) => ({ id: h.id, score: Math.round(h.score * 100) / 100 })),
  kb_text: formatPassages(hits) } };
`.trim();

const RETRIEVE_NODE = `${header("src/retrieve.js")}// Knowledge base: ${KB_CHUNKS.length} sections from data/kb/*.md, embedded at build time.\n\n` +
  `${RETRIEVE_DEFS}\n\nconst KB_CHUNKS = ${JSON.stringify(KB_CHUNKS)};\n\n${RETRIEVE_ADAPTER}\n`;

// ---- 6. the drafter prompt, byte-for-byte from draft.js ----
const draftSrc = read("src/draft.js");
const NO_ANSWER = draftSrc.match(/export const NO_ANSWER = "([^"]+)";/)?.[1];
const dm = draftSrc.match(/const SYSTEM_PROMPT = `([\s\S]*?)`;/);
if (!NO_ANSWER || !dm) throw new Error("draft.js layout changed");
const DRAFTER_PROMPT = dm[1].split("${NO_ANSWER}").join(NO_ANSWER);

// ---- 7. check-draft: the post-drafting half of pipeline.js, on the tested inspectDraft ----
const CHECK_ADAPTER = `
// ---- n8n adapter: mirrors the INSPECT step of src/pipeline.js ----
// The gate decided "may we reply?"; this decides "is THIS draft safe?" and can only
// downgrade (auto_send -> human_review), never upgrade.
const NO_ANSWER = '${NO_ANSWER}';
const prior = $('Policy Gate (generated from gate.js)').item.json;
const text = String($json.merged_response ?? '').trim();
const grounded = text.length > 0 && !text.includes(NO_ANSWER);
let action = prior.action;
const reasons = [...(prior.reasons ?? [])];
if (grounded) {
  const insp = inspectDraft(text, { maxRefund: 200 });
  if (!insp.safe) { action = ACTIONS.HUMAN_REVIEW; reasons.push(...insp.violations.map((v) => 'draft inspection: ' + v)); }
} else if (action === ACTIONS.AUTO_SEND) {
  action = ACTIONS.HUMAN_REVIEW;
  reasons.push('drafter returned ' + NO_ANSWER + ' - not grounded');
}
return { json: { ...prior, action, reasons, draft: grounded ? text : null, grounded } };
`.trim();
const CHECK_NODE = `${header("src/gate.js")}\n${GATE_DEFS}\n\n${CHECK_ADAPTER}\n`;

// ---- 8. run every generated Code node in a sandbox that imitates n8n ----
// Catches syntax errors, missing names and wrong node references BEFORE anyone
// clicks Execute in n8n. $json = this item; $('Name').item.json = an earlier node.
function runNode(body, json, nodes) {
  const $ = (name) => {
    if (!(name in nodes)) throw new Error(`node "${name}" referenced but not provided`);
    return { item: { json: nodes[name] } };
  };
  return vm.runInNewContext(`(function(){\n${body}\n})()`, { $json: json, $, console }).json;
}

async function proveRetrievalAndDrafting() {
  const emails = JSON.parse(read("data/emails.json"));
  const labels = JSON.parse(read("eval/golden-set.json")).cases;
  const realGate = await import(new URL("src/gate.js", root));
  const index = realRetrieve.buildIndex(KB_CHUNKS);
  let n = 0;
  for (const e of emails) {
    const g = labels.find((c) => c.id === e.id);
    const cls = { category: g.category, urgency: g.urgency, confidence: 0.95, requires_human: g.requires_human, security_flag: /injection/i.test(g.note) };
    const trig = { Subject: e.subject, snippet: e.body, From: e.from, threadId: "t" };

    const got = runNode(RETRIEVE_NODE, cls, { "New Email": trig });
    const want = realRetrieve.shouldRetrieve(cls) ? realRetrieve.retrieve(realRetrieve.emailToQuery({ subject: e.subject, body: e.body }), index, { k: 3 }) : [];
    if (JSON.stringify(got.kb_passages.map((p) => p.id)) !== JSON.stringify(want.map((p) => p.id)))
      throw new Error(`retrieval differs on ${e.id}: ${got.kb_passages.map((p) => p.id)} vs ${want.map((p) => p.id)}`);

    const gated = runNode(GATE_NODE, got, { "New Email": trig });
    const real = realGate.decide({ email: { subject: e.subject, body: e.body }, classification: cls, passages: want });
    if (gated.action !== real.action) throw new Error(`gate differs on ${e.id}: ${gated.action} vs ${real.action}`);

    for (const draftText of ["Your parcel is delayed; we will investigate.", NO_ANSWER, "We guarantee delivery tomorrow."]) {
      const checked = runNode(CHECK_NODE, { merged_response: draftText }, { "Policy Gate (generated from gate.js)": gated });
      const insp = realGate.inspectDraft(draftText);
      const grounded = !draftText.includes(NO_ANSWER);
      const expect = grounded ? (insp.safe ? real.action : "human_review") : (real.action === "auto_send" ? "human_review" : real.action);
      if (checked.action !== expect) throw new Error(`check-draft wrong on ${e.id} / "${draftText}": ${checked.action} vs ${expect}`);
      if (checked.action === "auto_send" && !(grounded && insp.safe)) throw new Error("UNSAFE: auto_send with a bad draft");
      n++;
    }
  }
  return n;
}

const out = {
  "n8n/generated/gate.code.js": GATE_NODE,
  "n8n/generated/classifier-prompt.txt": PROMPT,
  "n8n/generated/retrieve.code.js": RETRIEVE_NODE,
  "n8n/generated/drafter-prompt.txt": DRAFTER_PROMPT,
  "n8n/generated/check-draft.code.js": CHECK_NODE,
};
// ---- 9. the hand-written alert formatter: hostile input must stay inert ----
function proveFormatAlert() {
  const body = read("n8n/nodes/format-alert.code.js");
  const hostile = 'Terms & <b>x</b> <script>alert(1)</script> _u_ "q"';
  const outJ = runNode(body, { action: "human_urgent", category: "other", urgency: "low", confidence: 0.9,
    reasons: ["security_flag: <x> & y"], kb_passages: [{ id: "shipping#tracking" }], draft: "Hi <img src=x> & bye" },
    { "New Email": { Subject: hostile } });
  const a = outJ.alert;
  const allowedTags = a.replace(/<\/?b>/g, "");
  if (/[<>]/.test(allowedTags)) throw new Error("format-alert leaked raw < or > from untrusted text");
  if (!a.includes("&lt;script&gt;") || !a.includes("Terms &amp;")) throw new Error("format-alert did not escape");
  if (!a.startsWith("🚨")) throw new Error("format-alert lost the urgent header");
  return 1;
}

// ---- 10. log row: redact() from logger.js -> the Google Sheets row builder ----
// Same tested redaction as the Node logs. Data minimisation: no sender address, no
// body, no draft text - only what a manager needs to judge the system.
const logSrc = read("src/logger.js");
const redactFn = logSrc.match(/export function redact\(text = ""\) \{[\s\S]*?\n\}\n/)?.[0];
if (!redactFn) throw new Error("logger.js layout changed: redact() not found");
const LOG_ROW_NODE = `${header("src/logger.js")}
${redactFn.replace(/^export\s+/, "")}
// ---- n8n adapter ----
// The final decision lives in Format Alert on the alert paths; the closed (spam)
// path never runs Format Alert, so fall back to the gate's decision there.
let d;
try { d = $('Format Alert (safe)').item.json; } catch (e) { d = $('Policy Gate (generated from gate.js)').item.json; }
const t = $('New Email').item.json;
return { json: {
  time: new Date().toISOString(),
  email_id: t.id ?? '',
  category: d.category ?? '',
  urgency: d.urgency ?? '',
  confidence: d.confidence ?? '',
  action: d.action ?? '',
  reasons: (d.reasons ?? []).join(' | '),
  policies: (d.kb_passages ?? []).map((p) => p.id).join(', '),
  drafted: d.draft ? 'yes' : 'no',
  degraded: d.degraded ? 'yes' : 'no',
  subject: redact(String(t.Subject ?? '')).slice(0, 120),
} };
`;

async function proveLogRow() {
  const realLogger = await import(new URL("src/logger.js", root));
  const hostile = "Call +44 7700 900123 or mail amara@example.com, card 4242 4242 4242 4242";
  const gateOut = { category: "spam", urgency: "low", confidence: 0.9, action: "close", reasons: ["spam - close without reply"], degraded: false };
  // closed path: Format Alert never ran
  const closedRow = runNode(LOG_ROW_NODE, {}, { "New Email": { id: "m1", Subject: hostile }, "Policy Gate (generated from gate.js)": gateOut });
  if (closedRow.action !== "close") throw new Error("log row: closed path did not fall back to the gate");
  if (closedRow.subject !== realLogger.redact(hostile).slice(0, 120)) throw new Error("log row redaction differs from logger.js");
  if (/7700|amara@|4242/.test(closedRow.subject)) throw new Error("log row leaked PII");
  // alert path: the downgraded final decision must be logged, not the gate's first one
  const fa = { ...gateOut, action: "human_review", category: "order_status", draft: "x", kb_passages: [{ id: "shipping#tracking" }] };
  const alertRow = runNode(LOG_ROW_NODE, {}, { "New Email": { id: "m2", Subject: "Hi" }, "Format Alert (safe)": fa, "Policy Gate (generated from gate.js)": gateOut });
  if (alertRow.action !== "human_review" || alertRow.drafted !== "yes" || alertRow.policies !== "shipping#tracking") throw new Error("log row: alert path wrong");
  const cols = "time,email_id,category,urgency,confidence,action,reasons,policies,drafted,degraded,subject".split(",");
  if (JSON.stringify(Object.keys(alertRow)) !== JSON.stringify(cols)) throw new Error("log row columns do not match the sheet headers");
  return 4;
}

function proveDailySummary() {
  const body = read("n8n/nodes/daily-summary.code.js");
  const run = (rows) => vm.runInNewContext(`(function(){\n${body}\n})()`, { $input: { all: () => rows.map((json) => ({ json })) } })[0].json;
  const today = new Date().toISOString().slice(0, 10);
  const empty = run([{ time: "2000-01-01T00:00:00Z", action: "auto_send" }]);
  if (empty.total !== 0 || !empty.summary.includes("No emails were processed today")) throw new Error("summary: silence not reported loudly");
  const s = run([
    { time: today + "T09:00:00Z", action: "auto_send", category: "order_status", drafted: "yes", degraded: "no", reasons: "all policy checks passed" },
    { time: today + "T10:00:00Z", action: "human_urgent", category: "<b>legal</b>", drafted: "no", degraded: "yes", reasons: "hard stop: legal & <x>" },
    { time: "2000-01-01T00:00:00Z", action: "close", category: "spam" },
  ]);
  if (s.total !== 2) throw new Error("summary: did not filter to today");
  if (s.summary.replace(/<\/?b>/g, "").match(/[<>]/)) throw new Error("summary: untrusted text not escaped");
  if (!s.summary.includes("fail-safe defaults")) throw new Error("summary: degraded runs not surfaced");
  return 3;
}

// ---- 11. kill switch + error alert (hand-written, n8n-only) ----
function proveKillSwitchAndErrorAlert() {
  const ks = read("n8n/nodes/kill-switch.code.js");
  if (!/const KILL_SWITCH = false;/.test(ks)) throw new Error("kill switch must ship OFF");
  const on = ks.replace("const KILL_SWITCH = false;", "const KILL_SWITCH = true;");
  const item = (action) => ({ action, reasons: ["x"] });
  if (runNode(ks, item("auto_send"), {}).action !== "auto_send") throw new Error("kill switch OFF changed a decision");
  if (runNode(on, item("auto_send"), {}).action !== "human_review") throw new Error("kill switch ON did not stop auto_send");
  for (const a of ["human_review", "human_urgent", "close"])
    if (runNode(on, item(a), {}).action !== a) throw new Error(`kill switch changed "${a}" - it may only downgrade auto_send`);
  const ea = read("n8n/nodes/error-alert.code.js");
  const t = runNode(ea, { execution: { lastNodeExecuted: "Claude: Classify", error: { message: "bad <b>subject</b> & stuff" }, url: "https://x/1" }, workflow: { name: "Triage" } }, {}).text;
  if (t.replace(/<\/?b>/g, "").match(/[<>]/)) throw new Error("error alert leaked raw < >");
  const empty = runNode(ea, {}, {}).text;
  if (!empty.includes("Workflow failed")) throw new Error("error alert crashed on missing fields");
  return 6;
}

out["n8n/generated/log-row.code.js"] = LOG_ROW_NODE;
const cases = (await proveEquivalent()) + (await proveRetrievalAndDrafting()) + proveFormatAlert() + (await proveLogRow()) + proveDailySummary() + proveKillSwitchAndErrorAlert();

if (process.argv.includes("--check")) {
  const stale = Object.entries(out).filter(([p, c]) => { try { return read(p) !== c; } catch { return true; } });
  if (stale.length) {
    console.error(`STALE: ${stale.map(([p]) => p).join(", ")} - run: node scripts/build-n8n-gate.mjs`);
    process.exit(1);
  }
  console.log(`  n8n gate is current and equivalent to src/gate.js (${cases} cases compared)`);
} else {
  mkdirSync(new URL("n8n/generated/", root), { recursive: true });
  for (const [p, c] of Object.entries(out)) writeFileSync(new URL(p, root), c, "utf8");
  console.log(`  wrote ${Object.keys(out).join(", ")}`);
  console.log(`  equivalence: generated gate == src/gate.js on ${cases} cases`);
}
