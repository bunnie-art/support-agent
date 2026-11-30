// The full pipeline, end to end.
//
//   CLASSIFY -> RETRIEVE (gated) -> DRAFT (grounded) -> GATE (deterministic)
//                                                        -> INSPECT the draft
//
// The ordering matters and is deliberate:
//   - Retrieval is gated on classification, so spam costs nothing downstream.
//   - Drafting is skipped entirely when the gate has already decided a human must
//     handle it AND no draft would help (security events). Never spend a model
//     call to produce text nobody may send.
//   - The gate runs on the classification BEFORE drafting (may we reply at all?)
//     and inspectDraft runs AFTER (is THIS reply safe?). Two different questions.
//
// Run: npm start            (all 20 emails)
//      npm start e003       (one email)

import "dotenv/config";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { classifyEmailSafe } from "./classify.js";
import { loadKb, buildIndex, retrieve, emailToQuery, shouldRetrieve } from "./retrieve.js";
import { decide, inspectDraft, ACTIONS } from "./gate.js";
import { draftReply, NO_ANSWER } from "./draft.js";
import { logRun } from "./logger.js";

/**
 * @param {object} opts
 * @param {boolean} [opts.log=true]  write a JSONL run record. Logging is on by
 *   default and failures inside it are swallowed by the logger: observability
 *   must never be the reason a customer email goes unprocessed.
 */
export async function processEmail(email, index, config = process.env, { log = true } = {}) {
  const t0 = Date.now();
  const trace = { id: email.id, subject: email.subject };

  // 1. CLASSIFY - never throws. A failure returns the fail-safe classification
  //    (confidence 0, requires_human true), which the gate can only route to a
  //    human. Degradation is carried by the DATA, so no caller has to remember
  //    to handle an error path.
  const classification = await classifyEmailSafe(email);
  trace.classification = classification;
  if (classification._degraded) {
    trace.degraded = true;
    trace.error = `classifier degraded: ${classification._reason}`;
  }

  // 2. RETRIEVE (gated on the classification)
  const passages = classification && shouldRetrieve(classification)
    ? retrieve(emailToQuery(email), index, { k: 3 })
    : [];
  trace.passages = passages.map((p) => p.id);

  // 3. GATE - may we reply at all?
  const verdict = decide({ email, classification, passages, config });
  trace.action = verdict.action;
  trace.reasons = verdict.reasons;

  // 4. DRAFT - only where a reply could plausibly be sent or would help a human.
  //    Skipped for closed mail and for security events (no draft should exist for
  //    a message that tried to manipulate the system).
  const worthDrafting =
    passages.length > 0 &&
    verdict.action !== ACTIONS.CLOSE_NO_REPLY &&
    !classification?.security_flag;

  if (worthDrafting) {
    // A drafting failure is survivable: the human gets no suggested reply, which
    // is simply the pre-automation status quo. It must never drop the email.
    let d;
    try {
      d = await draftReply(email, passages);
    } catch (err) {
      trace.error = [trace.error, `draft failed: ${err.message}`].filter(Boolean).join("; ");
      trace.degraded = true;
      d = { text: null, grounded: false, _tokens: { in: 0, out: 0 } };
    }
    trace.draft = d.text;
    trace.grounded = d.grounded;

    // 5. INSPECT - is THIS text safe? Can downgrade auto_send, never upgrade.
    if (d.grounded) {
      const insp = inspectDraft(d.text, { maxRefund: Number(config.MAX_AUTO_REFUND_USD ?? 200) });
      if (!insp.safe) {
        trace.action = ACTIONS.HUMAN_REVIEW;
        trace.reasons = [...trace.reasons, ...insp.violations.map((v) => `draft inspection: ${v}`)];
      }
    } else {
      // The drafter admitted it could not ground an answer. That is the honest
      // path working - route to a human rather than send a non-answer.
      if (trace.action === ACTIONS.AUTO_SEND) {
        trace.action = ACTIONS.HUMAN_REVIEW;
        trace.reasons = [...trace.reasons, `drafter returned ${NO_ANSWER} - not grounded`];
      }
    }
    trace.tokens = d._tokens;
  }

  trace.totalMs = Date.now() - t0;
  trace.from = email.from; // hashed by the logger, never stored in the clear
  if (log) trace.record = await logRun(trace);
  return trace;
}

// ---- CLI ----
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const emails = JSON.parse(await readFile(new URL("../data/emails.json", import.meta.url), "utf8"));
  const only = process.argv[2];
  const targets = only ? emails.filter((e) => e.id === only) : emails;
  const index = buildIndex(await loadKb());

  const counts = {};
  const results = [];

  for (const email of targets) {
    const t = await processEmail(email, index);
    results.push(t);
    counts[t.action] = (counts[t.action] ?? 0) + 1;

    const label = {
      [ACTIONS.AUTO_SEND]: "AUTO-SEND  ",
      [ACTIONS.HUMAN_REVIEW]: "human      ",
      [ACTIONS.HUMAN_URGENT]: "HUMAN!     ",
      [ACTIONS.CLOSE_NO_REPLY]: "closed     ",
    }[t.action];

    console.log(`\n${t.id}  ${label} "${t.subject}"`);
    console.log(`      why: ${t.reasons.join(" | ")}`);
    if (t.passages.length) console.log(`      kb : ${t.passages.join(", ")}`);
    if (t.draft && only) console.log(`\n--- draft ---\n${t.draft}\n-------------`);
    else if (t.draft) console.log(`      draft: ${t.draft.replace(/\s+/g, " ").slice(0, 90)}…`);
  }

  console.log("\n" + "=".repeat(70));
  console.log("  routing summary:");
  for (const [k, v] of Object.entries(counts)) console.log(`    ${k.padEnd(14)} ${v}`);
  const auto = counts[ACTIONS.AUTO_SEND] ?? 0;
  console.log(`\n  automation rate: ${((auto / targets.length) * 100).toFixed(0)}% auto-sent`);
  console.log(`  total time: ${results.reduce((s, r) => s + r.totalMs, 0)} ms`);
  console.log("=".repeat(70));
}
