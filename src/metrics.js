// Metrics over the run log.
//
// Reads logs/runs.jsonl and answers BUSINESS questions, not engineering ones.
// The distinction matters: "2,143 output tokens" is a fact nobody can act on.
// "$0.98 per 1,000 emails, 50% handled without a person" is a decision.
//
// Deliberate choices, stated for reviewers:
//
// - P95 LATENCY, NOT AVERAGE. The average hides the tail, and the tail is what
//   people actually experience and complain about. One 30-second request buried
//   among nineteen fast ones vanishes from a mean. If a single number is shown,
//   it should be the one that describes the bad day.
//
// - ESCALATION REASONS ARE RANKED. The histogram of why mail went to a human IS
//   the product roadmap: the most common reason is the next thing worth
//   automating, or the next gap in the knowledge base. This turns the log from a
//   record into a prioritisation tool.
//
// - COST IS PROJECTED, NOT JUST SUMMED. Nobody budgets in fractions of a cent.
//   Monthly cost at a stated volume is the number a client can approve.
//
// - UNPRICED CALLS ARE REPORTED. If any record has price_known:false the totals
//   are an understatement and say so. A cost report that quietly omits what it
//   could not price is worse than no report.
//
// Run: npm run metrics  [volumePerMonth]

import { readFile } from "node:fs/promises";

const LOG_FILE = new URL("../logs/runs.jsonl", import.meta.url);
const monthlyVolume = Number(process.argv[2] ?? 5000);

let raw;
try {
  raw = await readFile(LOG_FILE, "utf8");
} catch {
  console.error("no logs/runs.jsonl yet - run `npm start` first.");
  process.exit(1);
}

// Tolerate a torn final line: a crash mid-append must not break reporting.
const lines = raw.split("\n").filter((l) => l.trim());
const runs = [];
let malformed = 0;
for (const l of lines) {
  try { runs.push(JSON.parse(l)); } catch { malformed++; }
}
if (runs.length === 0) {
  console.error("log file contains no parseable records.");
  process.exit(1);
}

const pct = (x, n) => (n ? ((x / n) * 100).toFixed(0) + "%" : "n/a");
function percentile(values, p) {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  // Nearest-rank: index of the first value at or above the p-th percentile.
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
}

const n = runs.length;
const byAction = {};
for (const r of runs) byAction[r.action] = (byAction[r.action] ?? 0) + 1;

const auto = byAction.auto_send ?? 0;
const humans = (byAction.human_review ?? 0) + (byAction.human_urgent ?? 0);
const closed = byAction.close ?? 0;

const latencies = runs.map((r) => r.latency_ms ?? 0).filter(Boolean);
const totalCost = runs.reduce((s, r) => s + (r.cost_usd ?? 0), 0);
const costPerEmail = totalCost / n;
const unpriced = runs.filter((r) => r.price_known === false).length;
const errors = runs.filter((r) => r.error).length;
const degraded = runs.filter((r) => r.degraded).length;
const securityEvents = runs.filter((r) => r.security_flag).length;
const ungrounded = runs.filter((r) => r.drafted && r.grounded === false).length;

// Why mail reached a human - ranked. This is the roadmap.
const reasonCounts = {};
for (const r of runs) {
  if (r.action === "auto_send" || r.action === "close") continue;
  for (const reason of r.reasons ?? []) {
    // Collapse the variable part ("amount $450 exceeds...") so like groups with like.
    const key = reason.replace(/\$[\d,.]+/g, "$X").replace(/confidence [\d.]+/, "confidence <low>");
    reasonCounts[key] = (reasonCounts[key] ?? 0) + 1;
  }
}
const rankedReasons = Object.entries(reasonCounts).sort((a, b) => b[1] - a[1]);

const categoryCounts = {};
for (const r of runs) if (r.category) categoryCounts[r.category] = (categoryCounts[r.category] ?? 0) + 1;
const rankedCategories = Object.entries(categoryCounts).sort((a, b) => b[1] - a[1]);

const W = 68;
console.log("\n" + "=".repeat(W));
console.log(`  SUPPORT AGENT - METRICS      ${n} runs logged`);
console.log("=".repeat(W));

console.log("\n  VOLUME & ROUTING");
console.log(`    handled automatically    ${String(auto).padStart(4)}   ${pct(auto, n)}`);
console.log(`    routed to a human        ${String(humans).padStart(4)}   ${pct(humans, n)}`);
console.log(`    closed without reply     ${String(closed).padStart(4)}   ${pct(closed, n)}`);

console.log("\n  COST");
console.log(`    this log                 $${totalCost.toFixed(4)}`);
console.log(`    per email                $${costPerEmail.toFixed(5)}`);
console.log(`    per 1,000 emails         $${(costPerEmail * 1000).toFixed(2)}`);
console.log(`    projected at ${monthlyVolume.toLocaleString()}/month  $${(costPerEmail * monthlyVolume).toFixed(2)}`);
if (unpriced) console.log(`    !! ${unpriced} run(s) had no price for their model - totals are an UNDERSTATEMENT`);

console.log("\n  LATENCY  (p95 is the number that matters, not the average)");
console.log(`    p50                      ${percentile(latencies, 50)} ms`);
console.log(`    p95                      ${percentile(latencies, 95)} ms`);
console.log(`    max                      ${Math.max(...latencies)} ms`);
console.log(`    mean (for contrast)      ${Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)} ms`);

console.log("\n  WHY MAIL REACHED A HUMAN  (ranked = the automation roadmap)");
for (const [reason, count] of rankedReasons.slice(0, 8)) {
  console.log(`    ${String(count).padStart(3)}  ${reason}`);
}

console.log("\n  CATEGORY MIX  (what customers actually write about)");
for (const [cat, count] of rankedCategories) {
  const bar = "#".repeat(Math.round((count / n) * 40));
  console.log(`    ${cat.padEnd(14)} ${String(count).padStart(3)}  ${bar}`);
}

console.log("\n  HEALTH  (alerts.js thresholds these)");
console.log(`    errors                   ${errors}`);
console.log(`    degraded runs            ${degraded}   ${degraded ? "<-- running on fail-safe defaults" : ""}`);
console.log(`    security events          ${securityEvents}`);
console.log(`    ungrounded drafts        ${ungrounded}   (drafter admitted it could not answer)`);
console.log(`    malformed log lines      ${malformed}`);

console.log("\n" + "=".repeat(W) + "\n");
