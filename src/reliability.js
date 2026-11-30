// Reliability primitives.
//
// Everything so far assumed the API answers. It will not always. This file is the
// difference between a prototype and something you can leave running, and it is the
// part clients are actually paying for: anyone can call an LLM, few can keep one
// alive unattended.
//
// THE GOVERNING RULE: every failure mode degrades toward a human, never toward
// sending. A system that cannot classify must not guess and send; it must queue.
// Fail-safe, never fail-open. Each primitive below is written to preserve that.
//
// Four distinct problems, four distinct mechanisms - they are not interchangeable:
//
//   429 / 5xx / network blip  -> RETRY with exponential backoff + jitter
//   sustained outage          -> CIRCUIT BREAKER (stop hammering a dead service)
//   our own burst rate        -> RATE LIMITER (don't cause the 429 in the first place)
//   hung request              -> TIMEOUT (a request that never returns is worse
//                                than one that fails, because it blocks the queue)
//
// Run the drills: npm run drills

import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// Classifying errors: retryable or not. Getting this wrong is expensive in both
// directions - retrying a 401 wastes time on something that will never succeed,
// and NOT retrying a 429 throws away a request that would have worked in 2s.
// ---------------------------------------------------------------------------
export function isRetryable(err) {
  // Malformed/off-schema model output: a flaky dependency, not a permanent fault.
  // Flagged explicitly rather than by status code, because the "422" the caller
  // attaches is a local marker, not an HTTP response, and the numeric rules below
  // would reject it. Keeping the flag separate stops that from being a silent
  // no-op the day someone changes the number.
  if (err?.retryableParse) return true;

  const status = err?.status ?? err?.statusCode;
  if (status) {
    if (status === 408 || status === 409 || status === 429) return true; // timeout, conflict, rate limit
    return status >= 500; // server-side: worth another try
  }
  // No status = transport-level failure. These are the classic transient ones.
  const code = err?.code ?? "";
  return ["ECONNRESET", "ETIMEDOUT", "ECONNREFUSED", "ENOTFOUND", "EPIPE", "EAI_AGAIN"].includes(code);
}

/** Honour a server-provided Retry-After (seconds, or an HTTP date) when present. */
export function retryAfterMs(err) {
  const h = err?.headers?.["retry-after"] ?? err?.response?.headers?.["retry-after"];
  if (!h) return null;
  const secs = Number(h);
  if (!Number.isNaN(secs)) return secs * 1000;
  const when = Date.parse(h);
  return Number.isNaN(when) ? null : Math.max(0, when - Date.now());
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Retry with exponential backoff and FULL JITTER.
 *
 * Why jitter is not optional: without it, every client that failed at the same
 * moment retries at the same moment, and the thundering herd re-creates the
 * outage it is recovering from. Randomising across the whole window spreads the
 * load. This is the single most commonly omitted line in retry code.
 *
 * The server's Retry-After always wins over our own schedule when supplied.
 */
export async function withRetry(fn, opts = {}) {
  const maxRetries = Number(opts.maxRetries ?? process.env.MAX_RETRIES ?? 3);
  const baseMs = Number(opts.baseMs ?? process.env.RETRY_BASE_MS ?? 500);
  const maxDelayMs = Number(opts.maxDelayMs ?? 20_000);
  const onRetry = opts.onRetry ?? (() => {});
  const sleepFn = opts.sleepFn ?? sleep; // injectable so drills run instantly

  let attempt = 0;
  for (;;) {
    try {
      return await fn(attempt);
    } catch (err) {
      const canRetry = isRetryable(err) && attempt < maxRetries;
      if (!canRetry) {
        err.attempts = attempt + 1;
        throw err;
      }
      const exponential = Math.min(maxDelayMs, baseMs * 2 ** attempt);
      const jittered = Math.random() * exponential;      // full jitter
      const delay = retryAfterMs(err) ?? jittered;
      attempt++;
      onRetry({ attempt, delay: Math.round(delay), status: err?.status, message: err?.message });
      await sleepFn(delay);
    }
  }
}

// ---------------------------------------------------------------------------
// Circuit breaker.
//
// Retries handle a blip. They make a sustained outage WORSE: every request burns
// its full retry budget before failing, so latency explodes and the queue backs
// up behind requests that were never going to succeed. The breaker notices the
// service is down and fails immediately instead - turning a 40-second timeout
// into a 0ms "route to human".
//
// closed -> (failures >= threshold) -> open -> (after cooldown) -> half-open
// half-open lets ONE probe through: success closes it, failure re-opens it.
// ---------------------------------------------------------------------------
export class CircuitBreaker {
  constructor({ threshold = 5, cooldownMs = 30_000, name = "api", now = () => Date.now() } = {}) {
    Object.assign(this, { threshold, cooldownMs, name, now });
    this.state = "closed";
    this.failures = 0;
    this.openedAt = 0;
    this.rejected = 0;
  }

  get isOpen() {
    if (this.state !== "open") return false;
    if (this.now() - this.openedAt >= this.cooldownMs) {
      this.state = "half-open"; // allow a single probe
      return false;
    }
    return true;
  }

  async run(fn) {
    if (this.isOpen) {
      this.rejected++;
      const err = new Error(`circuit open for "${this.name}" - failing fast`);
      err.circuitOpen = true;
      throw err;
    }
    try {
      const out = await fn();
      this.failures = 0;
      this.state = "closed";
      return out;
    } catch (err) {
      this.failures++;
      if (this.state === "half-open" || this.failures >= this.threshold) {
        this.state = "open";
        this.openedAt = this.now();
      }
      throw err;
    }
  }
}

// ---------------------------------------------------------------------------
// Rate limiter (token bucket). The cheapest 429 is the one you never trigger.
// ---------------------------------------------------------------------------
export class RateLimiter {
  constructor({ perMinute = Number(process.env.REQUESTS_PER_MINUTE ?? 20), now = () => Date.now() } = {}) {
    this.capacity = perMinute;
    this.tokens = perMinute;
    this.refillPerMs = perMinute / 60_000;
    this.now = now;
    this.last = now();
  }

  #refill() {
    const t = this.now();
    this.tokens = Math.min(this.capacity, this.tokens + (t - this.last) * this.refillPerMs);
    this.last = t;
  }

  /** ms the caller must wait for a token; 0 if one is available now. */
  delayFor() {
    this.#refill();
    if (this.tokens >= 1) return 0;
    return Math.ceil((1 - this.tokens) / this.refillPerMs);
  }

  async acquire(sleepFn = sleep) {
    const wait = this.delayFor();
    if (wait > 0) await sleepFn(wait);
    this.#refill();
    this.tokens -= 1;
  }
}

/**
 * Timeout wrapper. A hung request is worse than a failed one: it holds a slot and
 * provides no signal. AbortSignal is passed through so the underlying request is
 * actually cancelled rather than merely abandoned.
 */
export async function withTimeout(fn, ms = 30_000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fn(ctrl.signal);
  } catch (err) {
    if (ctrl.signal.aborted) {
      const e = new Error(`timed out after ${ms}ms`);
      e.status = 408; // classified as retryable
      throw e;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The safe classification used when the classifier cannot be trusted or reached.
 * This is the fail-safe default, and the reason the whole file can claim to
 * degrade safely: confidence 0 and requires_human true mean the gate can only
 * route it to a person. Nothing downstream has to remember to handle the error.
 */
export function failSafeClassification(reason) {
  return {
    category: "other",
    urgency: "normal",
    confidence: 0,
    requires_human: true,
    security_flag: false,
    _degraded: true,
    _reason: reason,
  };
}

// ---------------------------------------------------------------------------
// Shared, process-wide instances. The breaker and the limiter must be SHARED to
// mean anything: a breaker created per call never accumulates failures and never
// opens, and a limiter created per call never throttles. This is the commonest
// way a correct implementation ends up doing nothing at all.
// ---------------------------------------------------------------------------
export const apiBreaker = new CircuitBreaker({
  threshold: 5,
  cooldownMs: 30_000,
  name: "anthropic",
});

export const apiLimiter = new RateLimiter();

/**
 * The single guarded path to the model API. Composes all four mechanisms in the
 * order that makes sense:
 *   rate limit (avoid causing a 429) -> breaker (skip a dead service)
 *   -> retry (survive a blip) -> timeout (bound each individual attempt)
 * Timeout is INSIDE retry so each attempt gets its own budget, not one shared
 * across all attempts.
 */
export async function callModel(fn, { timeoutMs = 30_000, onRetry, ...opts } = {}) {
  await apiLimiter.acquire();
  return apiBreaker.run(() =>
    withRetry((attempt) => withTimeout((signal) => fn({ signal, attempt }), timeoutMs), {
      ...opts,
      onRetry: (info) => {
        console.error(`[retry] attempt ${info.attempt} after ${info.delay}ms (${info.status ?? info.message})`);
        onRetry?.(info);
      },
    })
  );
}

// ---------------------------------------------------------------------------
// DRILLS - deliberately break things and assert the system degrades safely.
// No API key, no network, instant: failures are injected into fake callables and
// sleeps are stubbed. A reliability story you cannot demonstrate is a claim.
// ---------------------------------------------------------------------------
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const noSleep = async () => {};
  let pass = 0, total = 0;
  const check = (name, ok, detail = "") => {
    total++;
    if (ok) pass++;
    console.log(`  ${ok ? "PASS" : "**FAIL**"}  ${name}${detail ? ` - ${detail}` : ""}`);
  };

  const mkErr = (status, code) => Object.assign(new Error(`injected ${status ?? code}`), { status, code });

  console.log("\n  FAILURE DRILLS (no API key, no network, instant)\n");

  // --- Drill 1: 429 then success ---
  {
    let calls = 0;
    const retries = [];
    const out = await withRetry(
      async () => {
        calls++;
        if (calls < 3) throw mkErr(429);
        return "ok";
      },
      { baseMs: 10, sleepFn: noSleep, onRetry: (r) => retries.push(r) }
    );
    check("429 x2 then success: recovers", out === "ok" && calls === 3, `${retries.length} retries`);
  }

  // --- Drill 2: 401 is NOT retried ---
  {
    let calls = 0;
    try {
      await withRetry(async () => { calls++; throw mkErr(401); }, { baseMs: 10, sleepFn: noSleep });
    } catch { /* expected */ }
    check("401 auth error: fails immediately, no wasted retries", calls === 1, `${calls} call(s)`);
  }

  // --- Drill 3: retry budget exhausted ---
  {
    let calls = 0;
    let threw = false;
    try {
      await withRetry(async () => { calls++; throw mkErr(503); }, { maxRetries: 3, baseMs: 10, sleepFn: noSleep });
    } catch (e) { threw = e.attempts === 4; }
    check("persistent 503: exhausts budget then throws", threw && calls === 4, `${calls} attempts`);
  }

  // --- Drill 4: Retry-After header respected ---
  {
    const err = Object.assign(new Error("rate limited"), { status: 429, headers: { "retry-after": "7" } });
    check("Retry-After header honoured over our own backoff", retryAfterMs(err) === 7000, `${retryAfterMs(err)}ms`);
  }

  // --- Drill 5: jitter actually varies ---
  {
    const delays = new Set();
    for (let i = 0; i < 20; i++) {
      let seen = 0;
      await withRetry(
        async (a) => { if (a === 0) throw mkErr(500); return "ok"; },
        { baseMs: 1000, sleepFn: noSleep, onRetry: (r) => (seen = r.delay) }
      );
      delays.add(seen);
    }
    check("full jitter spreads retries (no thundering herd)", delays.size > 10, `${delays.size} distinct delays in 20 runs`);
  }

  // --- Drill 6: circuit breaker opens, then fails fast ---
  {
    const cb = new CircuitBreaker({ threshold: 3, cooldownMs: 1000, name: "drill" });
    for (let i = 0; i < 3; i++) {
      try { await cb.run(async () => { throw mkErr(500); }); } catch {}
    }
    const opened = cb.state === "open";
    let fastFail = false;
    const t0 = Date.now();
    try { await cb.run(async () => "should not run"); } catch (e) { fastFail = e.circuitOpen === true; }
    check("circuit opens after threshold failures", opened, `state=${cb.state}`);
    check("open circuit fails fast without calling the API", fastFail && Date.now() - t0 < 50);
  }

  // --- Drill 7: breaker recovers via half-open probe ---
  {
    let clock = 0;
    const cb = new CircuitBreaker({ threshold: 2, cooldownMs: 1000, name: "drill", now: () => clock });
    for (let i = 0; i < 2; i++) { try { await cb.run(async () => { throw mkErr(500); }); } catch {} }
    clock += 1500; // cooldown elapses
    const recovered = await cb.run(async () => "service back");
    check("after cooldown, half-open probe closes the circuit", recovered === "service back" && cb.state === "closed");
  }

  // --- Drill 8: rate limiter paces requests ---
  {
    let clock = 0;
    const rl = new RateLimiter({ perMinute: 60, now: () => clock }); // 1/sec
    for (let i = 0; i < 60; i++) await rl.acquire(noSleep);
    const waited = rl.delayFor();
    check("rate limiter throttles once the bucket empties", waited > 900 && waited <= 1000, `next token in ${waited}ms`);
  }

  // --- Drill 9: timeout fires and is retryable ---
  {
    let threw = null;
    try {
      await withTimeout(async (signal) => new Promise((_, rej) => signal.addEventListener("abort", () => rej(new Error("aborted")))), 20);
    } catch (e) { threw = e; }
    check("hung request times out", threw?.status === 408, threw?.message);
    check("timeout is classified retryable", isRetryable(threw));
  }

  // --- Drill 10: malformed model output degrades safely ---
  {
    const safe = failSafeClassification("classifier returned malformed JSON");
    const { decide } = await import("./gate.js");
    const verdict = decide({ email: { subject: "hi", body: "where is my order" }, classification: safe, passages: [{ id: "x" }] });
    check("malformed classifier output -> never auto-sends", verdict.action !== "auto_send", verdict.action);
  }

  // --- Drill 11: total API outage -> every email still routed, none sent ---
  {
    const { decide } = await import("./gate.js");
    const results = [];
    for (let i = 0; i < 5; i++) {
      let cls;
      try {
        cls = await withRetry(async () => { throw mkErr(503); }, { maxRetries: 2, baseMs: 1, sleepFn: noSleep });
      } catch (e) {
        cls = failSafeClassification(`API unavailable: ${e.message}`);
      }
      results.push(decide({ email: { subject: "x", body: "y" }, classification: cls, passages: [] }).action);
    }
    check("full outage: all 5 emails routed to a human, 0 auto-sent",
      results.every((a) => a === "human_review" || a === "human_urgent"), results.join(", "));
  }

  // --- Drill 12: null/garbage classification fails CLOSED ---
  {
    const { decide } = await import("./gate.js");
    const bad = [null, undefined, "not an object", 42];
    const actions = bad.map((c) => decide({ email: { subject: "x", body: "y" }, classification: c, passages: [] }).action);
    check("garbage classification fails closed", actions.every((a) => a === "human_urgent"), actions.join(", "));
  }

  console.log(`\n  ${pass}/${total} drills passed\n`);
  process.exit(pass === total ? 0 : 1);
}
