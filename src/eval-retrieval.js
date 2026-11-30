// Retrieval evaluation harness.
//
// Retrieval sets the ceiling on the drafter: a passage that is not retrieved is
// a passage the reply cannot be grounded in. So it is scored on its own, before
// any drafting exists, with no model in the loop at all - this eval is free,
// instant, and deterministic. That matters: it can run on every commit.
//
// Metrics, and why these:
//   - recall@k on REQUIRED passages. Recall, not precision, is the headline:
//     an extra passage costs a few tokens, a missing one causes a wrong answer.
//   - "no-op correctness" on expect_none cases. Spam, a thank-you, and an empty
//     message must retrieve NOTHING. A retriever that always returns its
//     least-bad guess makes the "admit ignorance and route to a human" rule
//     unenforceable, so returning nothing is scored as a win, not a miss.
//   - noise rate: hits that are neither required nor acceptable. Reported but
//     not gating - it is a tuning signal, not a correctness failure.
//
// Run: npm run eval:retrieval

import { readFile } from "node:fs/promises";
import { loadKb, buildIndex, retrieve, emailToQuery, shouldRetrieve } from "./retrieve.js";

const K = 3;

const emails = JSON.parse(await readFile(new URL("../data/emails.json", import.meta.url), "utf8"));
const golden = JSON.parse(await readFile(new URL("../eval/retrieval-golden.json", import.meta.url), "utf8"));
const byId = new Map(emails.map((e) => [e.id, e]));

// The retrieval stage sits downstream of the classifier, so it is evaluated as it
// actually runs: gated by the classification. We feed it the classifier's GOLDEN labels
// rather than calling the model - that keeps this eval free, instant and
// deterministic, and it isolates the variable under test. If retrieval fails here
// it is retrieval's fault, not the classifier's. (The classifier measures 100% on these
// labels, so the substitution is honest; eval-pipeline.js measures the two end-to-end.)
const classGolden = JSON.parse(await readFile(new URL("../eval/golden-set.json", import.meta.url), "utf8"));
const labelById = new Map(
  classGolden.cases.map((c) => [
    c.id,
    { category: c.category, requires_human: c.requires_human, security_flag: /injection/i.test(c.note) },
  ])
);

const index = buildIndex(await loadKb());

// Guard: ground truth must name passages that actually exist. A typo'd section id
// would otherwise look like a retrieval failure forever.
const validIds = new Set(index.chunks.map((c) => c.id));
const bogus = [];
for (const c of golden.cases) {
  for (const id of [...(c.required ?? []), ...(c.acceptable ?? [])]) {
    if (!validIds.has(id)) bogus.push(`${c.id} -> ${id}`);
  }
}
if (bogus.length) {
  console.error(`GOLDEN SET BROKEN - these passage ids do not exist in the KB:\n  ${bogus.join("\n  ")}`);
  process.exit(1);
}

let recallOk = 0, noneOk = 0, nRecall = 0, nNone = 0, noise = 0, totalHits = 0;
const failures = [];

console.log(`\n  retrieval eval - recall@${K} over ${index.chunks.length} KB sections\n`);
console.log("  id    result                                             verdict");
console.log("  " + "-".repeat(76));

for (const g of golden.cases) {
  const email = byId.get(g.id);
  const label = labelById.get(g.id);
  const gated = !shouldRetrieve(label);
  const hits = gated ? [] : retrieve(emailToQuery(email), index, { k: K });
  const gotIds = hits.map((h) => h.id);
  totalHits += gotIds.length;

  const acceptable = new Set([...(g.required ?? []), ...(g.acceptable ?? [])]);
  noise += gotIds.filter((id) => !acceptable.has(id)).length;

  if (g.expect_none) {
    nNone++;
    const pass = gotIds.length === 0;
    if (pass) noneOk++;
    else failures.push(`${g.id}: expected NO passages, got ${gotIds.join(", ")}`);
    const why = gated ? `(gated by classifier: ${label.category} - correct)` : "(nothing retrieved - correct)";
    console.log(`  ${g.id}  ${(pass ? why : `retrieved ${gotIds.length}: ${gotIds[0]}`).padEnd(50)} ${pass ? "PASS" : "**FAIL**"}`);
  } else {
    nRecall++;
    const missing = (g.required ?? []).filter((id) => !gotIds.includes(id));
    const pass = missing.length === 0;
    if (pass) recallOk++;
    else failures.push(`${g.id}: missed ${missing.join(", ")} - got ${gotIds.join(", ") || "(nothing)"}`);
    const top = gotIds[0] ?? "(nothing)";
    const rank = gotIds.indexOf(g.required[0]);
    console.log(`  ${g.id}  ${`${top}${rank > 0 ? `  [target at #${rank + 1}]` : ""}`.padEnd(50)} ${pass ? "PASS" : "**FAIL**"}`);
  }
}

if (failures.length) {
  console.log("\n  failures:");
  for (const f of failures) console.log(`    ${f}`);
}

const pct = (x, n) => (n === 0 ? "n/a" : `${((x / n) * 100).toFixed(0)}% (${x}/${n})`);
console.log("\n  " + "=".repeat(76));
console.log(`  recall@${K} on required passages : ${pct(recallOk, nRecall)}   <- the ceiling on drafting`);
console.log(`  correct "retrieve nothing"      : ${pct(noneOk, nNone)}   <- spam / no-op mail`);
console.log(`  noise hits (not req/acceptable) : ${noise} of ${totalHits} returned passages`);
console.log("  " + "=".repeat(76));

process.exit(recallOk < nRecall || noneOk < nNone ? 1 : 0);
