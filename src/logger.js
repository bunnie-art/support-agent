// Structured logging.
//
// One JSON object per processed email, one per line, appended to logs/runs.jsonl.
//
// Why JSONL rather than a database or pretty text:
//   - Append-only. A crash mid-write loses at most the last line, never the file.
//   - Every line is independently parseable; no schema migration to read old data.
//   - `grep`, `jq`, DuckDB, Pandas, BigQuery and Sheets all ingest it directly,
//     which is what makes the dashboard a short job instead of a project.
//   - Human-readable under version control and in an incident, at 3am, over SSH.
//
// Three things this file takes seriously:
//
// 1. REDACTION. Support email is full of personal data. Logs get copied into
//    dashboards, shared in tickets and retained for months, so they are exactly
//    where a GDPR problem is born. Addresses, phone numbers, card-like digits and
//    postcodes are masked before anything touches disk. The customer's address is
//    hashed, not stored: you can still count repeat senders without holding PII.
//
// 2. SCHEMA VERSION. Every line carries schema_version. The day a field changes
//    meaning, old lines are still interpretable rather than silently miscounted.
//
// 3. COST AT WRITE TIME. Token counts are converted to dollars using a price table
//    captured in the log line itself. Prices change; a stored cost computed with
//    today's prices stays correct, while recomputing historical cost with new
//    prices quietly rewrites the past.

import "dotenv/config"; // without this, model names are undefined and every cost
                        // silently prices at $0 - see priceFor's warning below.
import { appendFile, mkdir } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

export const SCHEMA_VERSION = 1;

const LOG_DIR = new URL("../logs/", import.meta.url);
const LOG_FILE = new URL("runs.jsonl", LOG_DIR);

// $ per 1M tokens. Keep model keys as substrings so minor version suffixes match.
export const PRICES = {
  "haiku":  { in: 1.00, out: 5.00 },
  "sonnet": { in: 3.00, out: 15.00 },
  "opus":   { in: 15.00, out: 75.00 },
};

// An unknown model must not price silently at $0. A cost metric that fails to zero
// is worse than one that fails loudly: it under-reports forever, looks like good
// news, and nobody investigates a bill that appears to be falling. Warn once per
// unknown model, and surface it in the record via `price_known: false`.
const warnedModels = new Set();
export function priceFor(model = "") {
  const key = Object.keys(PRICES).find((k) => model.includes(k));
  if (!key) {
    if (!warnedModels.has(model)) {
      warnedModels.add(model);
      console.error(`[logger] WARNING: no price for model "${model}" - cost logged as 0 and flagged price_known:false`);
    }
    return { in: 0, out: 0, known: false };
  }
  return { ...PRICES[key], known: true };
}

export function costOf(model, tokensIn = 0, tokensOut = 0) {
  const p = priceFor(model);
  return (tokensIn * p.in + tokensOut * p.out) / 1_000_000;
}

/** Hash an identifier so repeat senders are countable without storing the address. */
export function pseudonymise(value = "") {
  return "sha256:" + createHash("sha256").update(value.toLowerCase().trim()).digest("hex").slice(0, 16);
}

/**
 * Mask personal data in free text before it is written anywhere.
 * Order matters: card-like digit runs are masked before phone numbers, or a
 * 16-digit card would be partially eaten by the looser phone pattern.
 */
export function redact(text = "") {
  return text
    .replace(/\b(?:\d[ -]*?){13,19}\b/g, "[CARD]")
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "[EMAIL]")
    .replace(/\b(?:\+?\d{1,3}[ -]?)?(?:\(?\d{3,5}\)?[ -]?){2,4}\d{2,4}\b/g, "[PHONE]")
    .replace(/\b[A-Z]{1,2}\d[A-Z\d]?\s?\d[A-Z]{2}\b/gi, "[POSTCODE]")
    // Street type may come AFTER the name ("42 Lafayette Street") or BEFORE it
    // ("42 Rue Lafayette", "42 Via Roma"). The first version only handled English
    // word order and missed every French address in the test data - a redaction
    // gap, i.e. a privacy bug, created by an unexamined language assumption.
    .replace(
      /\b\d+[,\s]+(?:(?:Rue|Via|Calle|Avenida|Strasse|Stra\u00dfe|Plaza|Place)\s+[A-Z][\w-]+|(?:[A-Z][\w-]+\s){1,3}(?:Street|St|Road|Rd|Avenue|Ave|Lane|Ln|Drive|Dr|Close|Way|Court|Ct)\b)/gi,
      "[ADDRESS]"
    );
}

/**
 * Turn a pipeline trace into the log record. Pure - returns the object without
 * writing it, so it can be unit-tested and so callers can inspect before writing.
 */
export function buildRecord(trace, { models = {} } = {}) {
  const tokensIn = trace.tokens?.in ?? 0;
  const tokensOut = trace.tokens?.out ?? 0;
  const classifierModel = models.classifier ?? process.env.CLASSIFIER_MODEL ?? "";
  const drafterModel = models.drafter ?? process.env.DRAFTER_MODEL ?? "";

  // Drafting dominates cost, so attribute token spend to the drafter where a draft
  // exists. Per-stage attribution is a planned refinement; this is honest for now
  // because the field says which model the figure was priced against.
  const model = trace.draft ? drafterModel : classifierModel;

  return {
    schema_version: SCHEMA_VERSION,
    run_id: randomUUID(),
    ts: new Date().toISOString(),
    email_id: trace.id,
    sender_hash: trace.from ? pseudonymise(trace.from) : null,
    subject: redact(trace.subject ?? "").slice(0, 120),

    // what the model said
    category: trace.classification?.category ?? null,
    urgency: trace.classification?.urgency ?? null,
    confidence: trace.classification?.confidence ?? null,
    requires_human: trace.classification?.requires_human ?? null,
    security_flag: trace.classification?.security_flag ?? false,

    // what the code decided
    action: trace.action,
    reasons: trace.reasons ?? [],
    kb_passages: trace.passages ?? [],
    grounded: trace.grounded ?? null,
    drafted: Boolean(trace.draft),
    draft_preview: trace.draft ? redact(trace.draft).replace(/\s+/g, " ").slice(0, 200) : null,

    // operations
    latency_ms: trace.totalMs ?? null,
    tokens_in: tokensIn,
    tokens_out: tokensOut,
    model,
    cost_usd: Number(costOf(model, tokensIn, tokensOut).toFixed(6)),
    price_known: priceFor(model).known === true,
    // Degradation must be visible in the metrics, not just in stderr. A system
    // silently running on fail-safe defaults still "works" from the outside - it
    // routes everything to humans - so without this field a total classifier
    // outage looks like a quiet week with a low automation rate.
    degraded: trace.degraded === true,
    error: trace.error ?? null,
  };
}

/**
 * Append one record. Logging must never take the pipeline down: a failure here is
 * reported to stderr and swallowed. Losing a log line is bad; dropping a customer
 * email because the disk was full is worse.
 */
export async function logRun(trace, opts = {}) {
  const record = buildRecord(trace, opts);
  try {
    await mkdir(LOG_DIR, { recursive: true });
    await appendFile(LOG_FILE, JSON.stringify(record) + "\n", "utf8");
  } catch (err) {
    console.error(`[logger] failed to write run log: ${err.message}`);
  }
  return record;
}

// ---- self-test: redaction, pricing, record shape. No API key needed. ----
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const cases = [
    ["email", "Contact me at amara.okafor@example.com please", "[EMAIL]"],
    ["card", "my card 4242 4242 4242 4242 was charged", "[CARD]"],
    ["phone", "call me on +44 7700 900123 today", "[PHONE]"],
    ["postcode", "deliver to SW1A 1AA next week", "[POSTCODE]"],
    ["address", "moved to 42 Rue Lafayette recently", "[ADDRESS]"],
  ];
  let pass = 0;
  console.log("\n  logger self-test (redaction + pricing)\n");
  for (const [name, input, expected] of cases) {
    const out = redact(input);
    const ok = out.includes(expected);
    if (ok) pass++;
    console.log(`  ${ok ? "PASS" : "**FAIL**"}  redact ${name}: ${out}`);
  }

  const c = costOf("claude-haiku-4-5", 1_000_000, 1_000_000);
  const okCost = Math.abs(c - 6.0) < 1e-9;
  if (okCost) pass++;
  console.log(`  ${okCost ? "PASS" : "**FAIL**"}  pricing: 1M in + 1M out on haiku = $${c.toFixed(2)} (expect $6.00)`);

  const rec = buildRecord({
    id: "e001", from: "a@b.com", subject: "Where is my order?",
    classification: { category: "order_status", urgency: "normal", confidence: 0.95, requires_human: false, security_flag: false },
    action: "auto_send", reasons: ["all policy checks passed"], passages: ["shipping#tracking"],
    draft: "Hi, your parcel is delayed.", totalMs: 4200, tokens: { in: 500, out: 120 },
  });
  const okRec = rec.schema_version === 1 && rec.sender_hash.startsWith("sha256:") && rec.cost_usd > 0;
  if (okRec) pass++;
  console.log(`  ${okRec ? "PASS" : "**FAIL**"}  record shape: sender hashed, cost $${rec.cost_usd}, schema v${rec.schema_version}`);

  const total = cases.length + 2;
  console.log(`\n  ${pass}/${total} logger tests passed\n`);
  process.exit(pass === total ? 0 : 1);
}
