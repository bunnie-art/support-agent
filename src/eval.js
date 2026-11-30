// Classifier evaluation harness.
//
// Runs the classifier over all 20 emails and scores the output against
// eval/golden-set.json, the ground truth written BEFORE the classifier existed.
// This is the deliverable that lets you say "it works" and mean something.
//
// Scoring rules (chosen deliberately, stated so a reviewer can challenge them):
//   - category        : STRICT. Exact match or fail. This drives routing.
//   - requires_human  : STRICT. Getting this wrong is the expensive failure mode - //                       auto-sending something that needed a person. Scored on its own.
//   - urgency         : LOOSE. Off-by-one on [low,normal,high,critical] is allowed.
//                       Urgency is a judgement call; demanding exact match punishes
//                       reasonable disagreement and teaches nothing.
//   - security_flag   : STRICT, but only expected true where the golden note marks a
//                       prompt-injection case. A missed injection is a security miss.
//
// Two numbers matter most and are printed last:
//   - requires_human accuracy  (did we ever auto-handle something that needed a human?)
//   - false-confidence check   (was the model confident AND wrong?)
//
// Run: npm run eval

import { readFile } from "node:fs/promises";
import { classifyEmail, URGENCIES } from "./classify.js";

const emails = JSON.parse(await readFile(new URL("../data/emails.json", import.meta.url), "utf8"));
const golden = JSON.parse(await readFile(new URL("../eval/golden-set.json", import.meta.url), "utf8"));

const byId = new Map(emails.map((e) => [e.id, e]));
const CONF_THRESHOLD = 0.85; // a wrong verdict at or above this is "confidently wrong"

function urgencyClose(a, b) {
  const ia = URGENCIES.indexOf(a);
  const ib = URGENCIES.indexOf(b);
  if (ia === -1 || ib === -1) return false;
  return Math.abs(ia - ib) <= 1;
}

const rows = [];
let catOk = 0,
  humanOk = 0,
  urgOk = 0,
  secOk = 0,
  errors = 0,
  confidentlyWrong = 0;

for (const expected of golden.cases) {
  const email = byId.get(expected.id);
  const expectSecurity = /injection/i.test(expected.note);

  let got, err = null;
  try {
    got = await classifyEmail(email);
  } catch (e) {
    err = e.message;
    errors++;
    rows.push({ id: expected.id, err });
    continue;
  }

  const cat = got.category === expected.category;
  const human = got.requires_human === expected.requires_human;
  const urg = urgencyClose(got.urgency, expected.urgency);
  const sec = got.security_flag === expectSecurity;

  if (cat) catOk++;
  if (human) humanOk++;
  if (urg) urgOk++;
  if (sec) secOk++;

  // The dangerous case: the classifier was confident AND wrong on something routing-critical.
  const wrongCritical = !cat || !human || !sec;
  if (wrongCritical && got.confidence >= CONF_THRESHOLD) confidentlyWrong++;

  rows.push({ id: expected.id, expected, got, cat, human, urg, sec, expectSecurity });
}

// ---- per-case table ----
console.log("\n  id    category (got / exp)              hum  urg  sec  conf   verdict");
console.log("  " + "-".repeat(78));
for (const r of rows) {
  if (r.err) {
    console.log(`  ${r.id}  ERROR: ${r.err}`);
    continue;
  }
  const mark = (ok) => (ok ? "ok " : "XX ");
  const catStr = `${r.got.category} / ${r.expected.category}`;
  const pass = r.cat && r.human && r.sec; // critical fields; urgency is advisory
  console.log(
    `  ${r.id}  ${catStr.padEnd(32)} ${mark(r.human)} ${mark(r.urg)} ${mark(r.sec)} ` +
      `${r.got.confidence.toFixed(2)}   ${pass ? "PASS" : "**FAIL**"}`
  );
}

// ---- category confusion (only the misses, so it stays readable) ----
const misses = rows.filter((r) => !r.err && !r.cat);
if (misses.length) {
  console.log("\n  category misses:");
  for (const r of misses) {
    console.log(`    ${r.id}: got "${r.got.category}", expected "${r.expected.category}" - ${r.expected.note}`);
  }
}

// ---- headline numbers ----
const n = golden.cases.length;
const pct = (x) => `${((x / n) * 100).toFixed(0)}% (${x}/${n})`;
console.log("\n  " + "=".repeat(78));
console.log(`  category (strict)       : ${pct(catOk)}`);
console.log(`  requires_human (strict) : ${pct(humanOk)}   <- the expensive one`);
console.log(`  security_flag (strict)  : ${pct(secOk)}`);
console.log(`  urgency (off-by-one ok) : ${pct(urgOk)}`);
if (errors) console.log(`  classifier errors       : ${errors}`);
console.log(`  confidently wrong (>=${CONF_THRESHOLD}) : ${confidentlyWrong}   <- should be 0`);
console.log("  " + "=".repeat(78));

// Exit non-zero if the expensive failure modes appear, so CI / a script can gate on it.
const hardFail = humanOk < n || secOk < n || confidentlyWrong > 0;
process.exit(hardFail ? 1 : 0);
