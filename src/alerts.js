// Alerting - threshold alerts over the run log.
//
// The hard part of alerting is not detection, it is RESTRAINT. Every metric you
// can compute is a candidate alert, and a channel that fires constantly gets
// muted - at which point the one real incident is invisible. So three rules
// govern this file:
//
//   1. ALERT ON SYMPTOMS, NOT CAUSES. "p95 latency above 20s" is something a
//      customer feels. "Token count rose 12%" is not. Causes belong on the
//      dashboard, for the human who is already investigating.
//
//   2. EVERY ALERT NAMES AN ACTION. If nobody knows what to do when it fires, it
//      is not an alert, it is anxiety. Each rule below carries an `action` field
//      and it is printed with the alert.
//
//   3. SILENCE IS A FAILURE MODE. The alert nobody writes is "no emails have been
//      processed at all". A crashed poller produces a perfectly clean dashboard:
//      zero errors, zero bad classifications, zero cost. Absence of data must be
//      louder than bad data, not quieter.
//
// Severity contract: CRITICAL = wake someone / stop automating. WARNING = look
// today. INFO = context, never paged.
//
// Exit code is 2 on any critical, 1 on any warning, 0 clean - so cron, CI or a
// scheduler can act on it without parsing the output.
//
// Run: npm run alerts

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const LOG_FILE = new URL("../logs/runs.jsonl", import.meta.url);

// Thresholds live in one place, with a stated rationale each. A threshold with no
// rationale gets "tuned" by whoever is annoyed by it that week.
export const THRESHOLDS = {
  minAutomationRate: 0.20,   // below this, the system is costing money without saving work
  maxEscalationRate: 0.85,   // nearly everything going to humans = policy or KB problem
  maxErrorRate: 0.05,        // 1 in 20 failing is a broken dependency, not noise
  maxDegradedRate: 0.10,     // running on fail-safe defaults = the API is unhealthy
  maxP95LatencyMs: 20_000,   // the slowest tenth of senders are waiting this long
  maxCostPer1k: 10.00,       // ~3.5x the measured baseline of ~$2.90
  maxUngroundedRate: 0.25,   // drafter often can't answer => the KB has gaps
  maxSilenceMinutes: 120,    // no runs in 2h during business hours = pipeline is dead
  minRunsForRates: 10,       // below this, percentages are noise - see below
};

/**
 * Evaluate the log and return alerts. Pure, so it is testable and reusable by the
 * dashboard without duplicating the rules.
 */
export function evaluate(runs, thresholds = THRESHOLDS, now = Date.now()) {
  const alerts = [];
  const add = (severity, name, detail, action) => alerts.push({ severity, name, detail, action });

  // --- Silence check runs FIRST and is independent of every other rule, because
  // an empty or stale log makes all the rates below meaningless (and reassuring).
  if (runs.length === 0) {
    add("critical", "no runs logged at all",
      "the log is empty",
      "check the pipeline is running and can write to logs/runs.jsonl");
    return alerts;
  }

  const latest = runs.reduce((m, r) => Math.max(m, Date.parse(r.ts ?? 0) || 0), 0);
  const silentMin = (now - latest) / 60_000;
  if (silentMin > thresholds.maxSilenceMinutes) {
    add("critical", "pipeline appears stopped",
      `no run logged for ${Math.round(silentMin)} minutes (threshold ${thresholds.maxSilenceMinutes})`,
      "check the poller/scheduler is alive - a dead pipeline shows a perfectly clean dashboard");
  }

  const n = runs.length;
  const rate = (p) => runs.filter(p).length / n;

  // --- Rates need a minimum sample. One failure in three runs is not a 33% error
  // rate, it is one failure; paging on it teaches people to ignore the channel.
  const enoughData = n >= thresholds.minRunsForRates;

  const errorRate = rate((r) => r.error);
  const degradedRate = rate((r) => r.degraded);
  const autoRate = rate((r) => r.action === "auto_send");
  const humanRate = rate((r) => r.action === "human_review" || r.action === "human_urgent");
  const drafted = runs.filter((r) => r.drafted);
  const ungroundedRate = drafted.length ? drafted.filter((r) => r.grounded === false).length / drafted.length : 0;

  if (enoughData) {
    if (errorRate > thresholds.maxErrorRate)
      add("critical", "error rate elevated",
        `${(errorRate * 100).toFixed(0)}% of runs errored (threshold ${(thresholds.maxErrorRate * 100).toFixed(0)}%)`,
        "check provider status and the last error messages in the log");

    if (degradedRate > thresholds.maxDegradedRate)
      add("critical", "running on fail-safe defaults",
        `${(degradedRate * 100).toFixed(0)}% of runs degraded`,
        "the model API is unhealthy; mail is being queued to humans, so staff the queue");

    if (autoRate < thresholds.minAutomationRate)
      add("warning", "automation rate collapsed",
        `only ${(autoRate * 100).toFixed(0)}% auto-sent (threshold ${(thresholds.minAutomationRate * 100).toFixed(0)}%)`,
        "compare the ranked escalation reasons against last week - usually a KB gap or a classifier shift");

    if (humanRate > thresholds.maxEscalationRate)
      add("warning", "nearly everything is escalating",
        `${(humanRate * 100).toFixed(0)}% routed to humans`,
        "check whether a policy rule is over-firing before assuming the mail changed");

    if (ungroundedRate > thresholds.maxUngroundedRate)
      add("warning", "drafter often cannot answer",
        `${(ungroundedRate * 100).toFixed(0)}% of drafts were ungrounded`,
        "the knowledge base is missing topics customers are asking about - this is a content task");
  } else {
    add("info", "sample too small for rate alerts",
      `${n} run(s), need ${thresholds.minRunsForRates}`,
      "no action - rate thresholds are suppressed to avoid false alarms");
  }

  // --- Latency: p95, not mean. Absolute, so it works on any sample size.
  const lat = runs.map((r) => r.latency_ms ?? 0).filter(Boolean).sort((a, b) => a - b);
  if (lat.length) {
    const p95 = lat[Math.min(lat.length - 1, Math.ceil(0.95 * lat.length) - 1)];
    if (p95 > thresholds.maxP95LatencyMs)
      add("warning", "p95 latency high",
        `p95 ${(p95 / 1000).toFixed(1)}s (threshold ${thresholds.maxP95LatencyMs / 1000}s)`,
        "check provider latency and whether retries are firing");
  }

  // --- Cost: projected per 1,000, the unit a human can judge.
  const costed = runs.filter((r) => typeof r.cost_usd === "number");
  if (costed.length) {
    const per1k = (costed.reduce((s, r) => s + r.cost_usd, 0) / costed.length) * 1000;
    if (per1k > thresholds.maxCostPer1k)
      add("critical", "cost per 1,000 emails above budget",
        `$${per1k.toFixed(2)} (threshold $${thresholds.maxCostPer1k.toFixed(2)})`,
        "check for a model change, a retry storm, or oversized prompts");
  }

  const unpriced = runs.filter((r) => r.price_known === false).length;
  if (unpriced)
    add("warning", "some runs could not be priced",
      `${unpriced} run(s) used a model with no price entry - cost figures are an UNDERSTATEMENT`,
      "add the model to PRICES in src/logger.js");

  // --- Security events are INFO by count but always surfaced: the system handled
  // them correctly by design, so this is awareness, not an incident. It becomes
  // one only if the volume spikes, which a human reading the dashboard will see.
  const sec = runs.filter((r) => r.security_flag).length;
  if (sec)
    add("info", "prompt-injection attempts detected",
      `${sec} message(s) flagged and routed to a human`,
      "no action - the gate blocked these by design; investigate only if the rate climbs");

  return alerts;
}

// ---- CLI ----
// Guarded by isMain. Without this, `import { evaluate } from "./alerts.js"` runs
// the whole CLI as a side effect of importing - including process.exit(), which
// killed the dashboard mid-generation before it wrote a single file. Any module
// meant to be BOTH a command and a library needs this guard; a module that exits
// on import cannot be reused by anything.
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  let raw = "";
  try {
    raw = await readFile(LOG_FILE, "utf8");
  } catch {
    console.error("CRITICAL  no logs/runs.jsonl - the pipeline has never run, or cannot write.");
    process.exit(2);
  }

  const runs = [];
  for (const line of raw.split("\n").filter((l) => l.trim())) {
    try { runs.push(JSON.parse(line)); } catch { /* torn line; metrics reports the count */ }
  }

  const alerts = evaluate(runs);
  const ICONS = { critical: "CRITICAL", warning: "WARNING ", info: "INFO    " };

  console.log(`\n  ALERTS - ${runs.length} runs evaluated\n`);
  if (alerts.length === 0) {
    console.log("  all clear - no thresholds breached\n");
    process.exit(0);
  }

  for (const a of alerts) {
    console.log(`  ${ICONS[a.severity]}  ${a.name}`);
    console.log(`            ${a.detail}`);
    console.log(`            -> ${a.action}\n`);
  }

  const worst = alerts.some((a) => a.severity === "critical") ? 2
    : alerts.some((a) => a.severity === "warning") ? 1 : 0;
  console.log(`  ${alerts.length} alert(s); exit ${worst}\n`);
  process.exit(worst);
}
