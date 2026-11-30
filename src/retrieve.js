// Retrieval over the knowledge base.
//
// Job: given an email, return the handful of KB passages a reply is ALLOWED to
// be grounded in. The drafter writes only from what this returns. If the right
// passage is not retrieved, the drafter cannot answer correctly - so retrieval
// quality sets the ceiling on everything downstream. That is why it gets its
// own eval (src/eval-retrieval.js) rather than being judged by eye.
//
// DESIGN DECISION: lexical BM25 over markdown sections. No embeddings, no
// vector database. Defended, because a reviewer will ask:
//   - The corpus is 6 files / ~30 sections / ~8 KB. It fits in memory twice over.
//   - Embeddings would add an API call per query (latency + cost + a failure
//     mode) and a vector store to operate, to search thirty short paragraphs.
//   - Support email is overwhelmingly literal: customers say "tracking",
//     "warranty", "discount code", "GDPR" - the exact words the KB uses.
//     Lexical matching is strong precisely where the vocabulary is shared.
//   - BM25 is deterministic and explainable: you can show WHY a passage scored.
//     "The model felt these were similar" is not an audit trail.
// WHEN I WOULD SWITCH: when the KB passes a few hundred sections, when customers
// phrase things in vocabulary the KB does not use (paraphrase/synonym gap), or
// when recall@k measurably drops below target on the golden set. The eval is
// what tells us - the switch would be evidence-driven, not fashion-driven.
//
// Run as a CLI:
//   node src/retrieve.js                 -> show the chunked KB index
//   node src/retrieve.js e001            -> top passages for one email
//   node src/retrieve.js "lost parcel"   -> top passages for a free-text query
//
// Import:
//   import { loadKb, retrieve } from "./retrieve.js";

import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const KB_DIR = new URL("../data/kb/", import.meta.url);

// Words carrying no retrieval signal. Deliberately short: over-aggressive stop
// lists delete real query terms ("no" in "no reply", "out" in "out of warranty").
const STOPWORDS = new Set(
  `a an and are as at be been but by can cant do does did for from had has have he her his
   i if in is it its me my of on or our so that the their them then there these they this
   to was we were what when where which who will with would you your just get got about
   please hi hello thanks thank regards dear sir madam`.split(/\s+/)
);

// Light suffix stripping so "shipping"/"shipped"/"ships" collide. A real stemmer
// (Porter) is overkill here and introduces its own errors on a corpus this size.
//
// Two guards, both added after the eval caught them producing false matches:
//   - Never stem a short word. Without this, "app" -> "ap" (the doubled-consonant
//     rule firing on an unsuffixed word) and matched "apply"/"application".
//   - Only collapse a doubled consonant if a suffix was ACTUALLY stripped.
//     "shipping" -> "shipp" -> "ship" is right; "app" -> "ap" is not.
// Measured effect: killed the bogus [ap], [fre], [rep], [statu] matches that put
// unrelated passages in front of spam and thank-you mail.
function stem(w) {
  if (w.length <= 4) return w;
  const stripped = w.replace(/(ing|edly|ed|ly|es|s)$/u, "");
  if (stripped === w) return w; // no suffix removed -> nothing to collapse
  if (stripped.length < 3) return w; // stripping would leave a stub
  return stripped.replace(/([bdfglmnprt])\1$/u, "$1");
}

// Domain thesaurus. Customers describe symptoms; the KB states policy, and the
// two use different words. "My product broke" never contains "warranty";
// "did my order go through" never contains "tracking". Expanding the QUERY ONLY
// (never the documents) is textbook lexical-IR practice and keeps the index
// honest. This is the cheap half of what an embedding model buys you - and the
// map is the explicit, auditable version: you can read why a term matched.
// Keep it to genuine domain vocabulary, never per-test-case patches.
const SYNONYMS = new Map(
  Object.entries({
    broke: ["warranty", "defect", "fault"],
    broken: ["warranty", "defect", "fault"],
    stopped: ["warranty", "defect", "fault"],
    faulty: ["warranty", "defect"],
    damaged: ["defect", "fault"],
    confirmation: ["tracking", "email"],
    order: ["tracking", "delivery"],
    parcel: ["tracking", "delivery"],
    package: ["tracking", "delivery"],
    delivery: ["tracking", "shipping"],
    refund: ["refund", "return"],
    charged: ["billing", "payment"],
    charge: ["billing", "payment"],
    subscription: ["billing", "plan"],
    login: ["password", "account"],
    password: ["reset", "account"],
    crash: ["app", "version"],
    gdpr: ["data", "deletion"],
    lawyer: ["legal", "claim"],
    injury: ["safety", "hazard"],
    manager: ["escalate", "human"],
    supervisor: ["escalate", "human"],
  }).map(([k, v]) => [stem(k), v.map(stem)])
);

export function tokenize(text, { expand = false } = {}) {
  const base = (text.toLowerCase().match(/[a-z0-9$#]+/g) ?? [])
    .filter((w) => w.length > 1 && !STOPWORDS.has(w))
    .map(stem);
  if (!expand) return base;
  const out = [...base];
  for (const t of new Set(base)) {
    const syn = SYNONYMS.get(t);
    if (syn) out.push(...syn);
  }
  return out;
}

// Categories whose answer can legitimately come from the knowledge base.
// The classifier already tells us what the email IS; retrieval should not have to
// rediscover that spam is spam. Gating here is why spam and no-op mail retrieve
// nothing - a pipeline decision, not a lexical trick.
const ANSWERABLE = new Set([
  "order_status", "refund_return", "technical", "billing",
  "product_info", "sales_lead", "legal_safety",
]);

/**
 * Should we retrieve at all for this email?
 * Takes the classifier's output. `spam` and `other` have no KB answer by
 * definition - EXCEPT when security_flag is set, where we deliberately pull the
 * injection policy so the gate and any human reviewer can see the governing rule.
 */
export function shouldRetrieve(classification) {
  if (!classification) return true; // no classifier in the loop -> retrieve and let scoring decide
  if (classification.security_flag) return true;
  return ANSWERABLE.has(classification.category);
}

/**
 * Split the KB into retrievable chunks: one per `##` section, each carrying its
 * document title so a section inherits its file's context ("Tracking" alone is
 * ambiguous; "Shipping & Delivery Policy > Tracking" is not).
 */
export async function loadKb(dir = KB_DIR) {
  // `dir` may be a URL or a filesystem path, so a client's own knowledge folder can
  // be loaded (scripts/build-client.mjs). Default: this project's data/kb/.
  const base = typeof dir === "string" ? pathToFileURL(dir.endsWith("/") ? dir : dir + "/") : dir;
  const files = (await readdir(base)).filter((f) => f.endsWith(".md")).sort();
  const chunks = [];

  for (const file of files) {
    const raw = await readFile(new URL(file, base), "utf8");
    const docTitle = raw.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? file;

    // Split on "## " headings, keeping the heading with its body.
    const parts = raw.split(/^##\s+/m).slice(1);
    for (const part of parts) {
      const nl = part.indexOf("\n");
      const heading = (nl === -1 ? part : part.slice(0, nl)).trim();
      const body = (nl === -1 ? "" : part.slice(nl + 1)).trim();
      if (!body) continue;
      const slug = heading.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
      chunks.push({
        id: `${file.replace(/\.md$/, "")}#${slug}`,
        file,
        docTitle,
        heading,
        text: body,
        // Heading terms are repeated so a section whose TITLE matches the query
        // outranks one that merely mentions the word in passing.
        tokens: [...tokenize(heading), ...tokenize(heading), ...tokenize(body)],
      });
    }
  }
  return chunks;
}

/** Build the BM25 statistics the scorer needs. */
export function buildIndex(chunks) {
  const df = new Map();
  for (const c of chunks) {
    for (const t of new Set(c.tokens)) df.set(t, (df.get(t) ?? 0) + 1);
  }
  const avgLen = chunks.reduce((s, c) => s + c.tokens.length, 0) / chunks.length;
  return { chunks, df, avgLen, N: chunks.length };
}

const K1 = 1.5; // term-frequency saturation
const B = 0.75; // length normalisation

/**
 * BM25 score of one chunk against query terms.
 * Standard Okapi BM25 - chosen because it is the well-understood baseline that
 * any serious retrieval system is measured against, and it needs no training data.
 */
function bm25(queryTerms, chunk, { df, avgLen, N }) {
  const tf = new Map();
  for (const t of chunk.tokens) tf.set(t, (tf.get(t) ?? 0) + 1);

  let score = 0;
  const matched = [];
  for (const q of new Set(queryTerms)) {
    const f = tf.get(q);
    if (!f) continue;
    const n = df.get(q) ?? 0;
    const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
    const norm = f * (K1 + 1) / (f + K1 * (1 - B + B * (chunk.tokens.length / avgLen)));
    score += idf * norm;
    matched.push(q);
  }
  return { score, matched };
}

/**
 * Retrieve the top-k KB passages for a query.
 *
 * Three gates, so that an unrelated email (spam, a thank-you) retrieves NOTHING
 * rather than the least-irrelevant passage. "No relevant passage" is a valid and
 * important answer: the escalation policy says if the KB does not contain the
 * answer, say so and route to a human - never guess. A retriever that always
 * returns something makes that rule impossible to honour.
 *
 *  1. minTerms - a passage must match at least this many DISTINCT query terms.
 *     The eval showed every false hit matched exactly one incidental word
 *     ([dashboard], [month], [replacement]) while every true hit matched 3-7.
 *     Term COUNT separates signal from noise far better than score does.
 *     Exception: a single match on a rare, high-IDF term ("gdpr", "chargeback")
 *     is real, so a very high single-term score still passes.
 *  2. minScore - absolute floor, removes weak matches outright.
 *  3. dropRatio - relative floor: discard anything scoring below this fraction
 *     of the best hit. Keeps the tail off when one passage clearly dominates.
 *
 * @returns {Array<{id,file,heading,docTitle,text,score,matched}>}
 */
export function retrieve(
  query,
  index,
  { k = 3, minScore = 4.0, minTerms = 2, soloTermScore = 6.0, dropRatio = 0.35 } = {}
) {
  const terms = tokenize(query, { expand: true });
  if (terms.length === 0) return [];

  // Score thresholds are SIZE-AWARE. BM25 scores grow with corpus size (a term in
  // 1 of 32 sections has a higher IDF than a term in 1 of 5), so absolute thresholds
  // tuned on this project's 32-section KB silently rejected honest two-word matches
  // in a 5-section client KB. Scaling by the IDF of a term found in exactly one
  // section keeps the thresholds EXACTLY unchanged at N = 32 (scale = 1), and
  // proportional elsewhere. Found by the first client's real-wording test.
  const idfOne = (n) => Math.log(1 + (n - 1 + 0.5) / (1 + 0.5));
  const scale = idfOne(index.N) / idfOne(32);
  const minScoreN = minScore * scale;
  const soloTermScoreN = soloTermScore * scale;

  const scored = index.chunks
    .map((c) => {
      const { score, matched } = bm25(terms, c, index);
      return { ...c, score, matched, tokens: undefined };
    })
    .filter((c) => c.score >= minScoreN)
    .filter((c) => c.matched.length >= minTerms || c.score >= soloTermScoreN)
    .sort((a, b) => b.score - a.score);

  if (scored.length === 0) return [];
  const cutoff = scored[0].score * dropRatio;
  return scored.filter((c) => c.score >= cutoff).slice(0, k);
}

/** Convenience: the text to put in front of the drafter. */
export function formatPassages(passages) {
  if (passages.length === 0) return "(no relevant knowledge-base passage found)";
  return passages
    .map((p) => `[${p.id}] ${p.docTitle} > ${p.heading}\n${p.text}`)
    .join("\n\n---\n\n");
}

/** Build the retrieval query from an email: subject carries high signal, so it repeats. */
export function emailToQuery(email) {
  return `${email.subject ?? ""} ${email.subject ?? ""} ${email.body ?? ""}`;
}

// ---- CLI ----
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const chunks = await loadKb();
  const index = buildIndex(chunks);
  const arg = process.argv[2];

  if (!arg) {
    console.log(`\nKB index: ${chunks.length} sections from ${new Set(chunks.map((c) => c.file)).size} files\n`);
    for (const c of chunks) console.log(`  ${c.id.padEnd(42)} ${c.tokens.length} tokens - ${c.heading}`);
    console.log("\nUsage: node src/retrieve.js <emailId|free text query>");
  } else {
    const emails = JSON.parse(await readFile(new URL("../data/emails.json", import.meta.url), "utf8"));
    const email = emails.find((e) => e.id === arg);
    const query = email ? emailToQuery(email) : arg;

    if (email) console.log(`\n${email.id}  "${email.subject}"`);
    else console.log(`\nquery: "${arg}"`);

    const hits = retrieve(query, index, { k: 3 });
    if (hits.length === 0) {
      console.log("  -> no passage above the score threshold (correct for spam / no-op mail)");
    } else {
      for (const h of hits) {
        console.log(`\n  ${h.score.toFixed(2)}  ${h.id}`);
        console.log(`        matched: ${h.matched.join(", ")}`);
        console.log(`        ${h.text.replace(/\s+/g, " ").slice(0, 150)}…`);
      }
    }
  }
}
