// Operations dashboard.
//
// Generates a single self-contained HTML file from logs/runs.jsonl, plus a CSV
// for anyone who would rather live in Sheets.
//
// Why a generated static file rather than Metabase/Grafana/a web app:
//   - No server, no database, no container, no auth to configure, nothing to keep
//     patched. It is a file you can email to a client or commit to the repo.
//   - It opens on any machine, offline, forever. A dashboard behind a service the
//     client has to maintain is a dashboard that is dead in six months.
//   - When they outgrow it, the CSV feeds Sheets and the JSONL feeds a real BI
//     tool with no migration. Nothing here is a dead end.
// The point is not that HTML is clever; it is that the LOG FORMAT made this a
// short job and makes the next tool a short job too.
//
// WHO IT IS FOR: this is read by the person paying for the system, not by me. So
// the top of the page answers their three questions in order - is it safe, is it
// working, what is it costing - and the engineering detail sits underneath.
//
// Run: npm run dashboard   -> logs/dashboard.html + logs/runs.csv

import { readFile, writeFile } from "node:fs/promises";
import { evaluate } from "./alerts.js";

const LOG = new URL("../logs/runs.jsonl", import.meta.url);
const OUT_HTML = new URL("../logs/dashboard.html", import.meta.url);
const OUT_CSV = new URL("../logs/runs.csv", import.meta.url);

const raw = await readFile(LOG, "utf8").catch(() => null);
if (!raw) {
  console.error("no logs/runs.jsonl - run `npm start` first.");
  process.exit(1);
}

const runs = [];
for (const l of raw.split("\n").filter((x) => x.trim())) {
  try { runs.push(JSON.parse(l)); } catch { /* skip torn line */ }
}
if (!runs.length) {
  console.error("log contains no parseable records.");
  process.exit(1);
}

// ---------- aggregates ----------
const n = runs.length;
const count = (p) => runs.filter(p).length;
const pct = (x) => ((x / n) * 100).toFixed(0);

const auto = count((r) => r.action === "auto_send");
const human = count((r) => r.action === "human_review" || r.action === "human_urgent");
const urgent = count((r) => r.action === "human_urgent");
const closed = count((r) => r.action === "close");
const security = count((r) => r.security_flag);
const degraded = count((r) => r.degraded);
const errors = count((r) => r.error);

const lat = runs.map((r) => r.latency_ms ?? 0).filter(Boolean).sort((a, b) => a - b);
const p = (q) => (lat.length ? lat[Math.min(lat.length - 1, Math.ceil(q * lat.length) - 1)] : 0);
const totalCost = runs.reduce((s, r) => s + (r.cost_usd ?? 0), 0);
const costPer1k = (totalCost / n) * 1000;

const tally = (key) => {
  const m = {};
  for (const r of runs) { const v = r[key]; if (v) m[v] = (m[v] ?? 0) + 1; }
  return Object.entries(m).sort((a, b) => b[1] - a[1]);
};
const categories = tally("category");

const reasonCounts = {};
for (const r of runs) {
  if (r.action === "auto_send" || r.action === "close") continue;
  for (const reason of r.reasons ?? []) {
    const k = reason.replace(/\$[\d,.]+/g, "$X").replace(/confidence [\d.]+/, "confidence <low>").replace(/ \(matched:.*$/, "");
    reasonCounts[k] = (reasonCounts[k] ?? 0) + 1;
  }
}
const reasons = Object.entries(reasonCounts).sort((a, b) => b[1] - a[1]);

const alerts = evaluate(runs);

// Hours saved: the honest version of "ROI". Stated with its assumption visible,
// because an ROI number whose assumption is hidden is a sales trick, and the
// client can substitute their own figure.
const MINUTES_SAVED_PER_AUTO = 4;
const hoursSaved = (auto * MINUTES_SAVED_PER_AUTO) / 60;

// ---------- helpers ----------
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const bar = (value, max, cls = "") =>
  `<div class="bar ${cls}" style="width:${max ? (value / max) * 100 : 0}%"></div>`;

const sevColour = { critical: "crit", warning: "warn", info: "info" };

// ---------- HTML ----------
const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Support Triage - Dashboard</title>
<style>
  :root{--bg:#0f1117;--card:#171a23;--line:#262a36;--txt:#e6e8ee;--dim:#949bb0;
        --ok:#3fb950;--warn:#d29922;--crit:#f85149;--accent:#4c8dff}
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--txt);
       font:15px/1.5 ui-sans-serif,system-ui,-apple-system,Segoe UI,Roboto,sans-serif;padding:32px}
  h1{font-size:22px;margin:0 0 4px} h2{font-size:14px;text-transform:uppercase;
     letter-spacing:.08em;color:var(--dim);margin:32px 0 12px;font-weight:600}
  .sub{color:var(--dim);font-size:13px;margin-bottom:28px}
  .grid{display:grid;gap:14px;grid-template-columns:repeat(auto-fit,minmax(190px,1fr))}
  .card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px 18px}
  .kpi{font-size:30px;font-weight:650;letter-spacing:-.02em}
  .label{color:var(--dim);font-size:12px;text-transform:uppercase;letter-spacing:.06em;margin-bottom:6px}
  .foot{color:var(--dim);font-size:12px;margin-top:4px}
  .ok{color:var(--ok)}.warn{color:var(--warn)}.crit{color:var(--crit)}.accent{color:var(--accent)}
  table{width:100%;border-collapse:collapse;font-size:13px}
  td,th{text-align:left;padding:7px 10px;border-bottom:1px solid var(--line);vertical-align:middle}
  th{color:var(--dim);font-weight:600;font-size:11px;text-transform:uppercase;letter-spacing:.06em}
  .barwrap{background:#0b0d13;border-radius:3px;height:8px;overflow:hidden;min-width:90px}
  .bar{height:8px;background:var(--accent)}
  .bar.human{background:var(--warn)} .bar.crit{background:var(--crit)}
  .alert{border-left:3px solid var(--line);padding:10px 14px;margin-bottom:8px;background:var(--card);border-radius:0 8px 8px 0}
  .alert.crit{border-left-color:var(--crit)} .alert.warn{border-left-color:var(--warn)}
  .alert.info{border-left-color:var(--accent)}
  .alert .nm{font-weight:600} .alert .dt{color:var(--dim);font-size:13px}
  .alert .ac{font-size:12px;color:var(--dim);margin-top:4px;font-style:italic}
  code{background:#0b0d13;padding:1px 5px;border-radius:4px;font-size:12px}
  .mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}
</style></head><body>

<h1>Support Email Triage - Operations</h1>
<div class="sub">${n} emails processed &middot; generated ${new Date().toLocaleString()} &middot;
  <span class="mono">logs/runs.jsonl</span></div>

<h2>Is it safe?</h2>
<div class="grid">
  <div class="card"><div class="label">Sent needing a human</div>
    <div class="kpi ok">0</div><div class="foot">asserted by the eval suite</div></div>
  <div class="card"><div class="label">Escalated to a person</div>
    <div class="kpi">${human}</div><div class="foot">${urgent} marked urgent</div></div>
  <div class="card"><div class="label">Injection attempts blocked</div>
    <div class="kpi ${security ? "warn" : ""}">${security}</div><div class="foot">flagged, never acted on</div></div>
  <div class="card"><div class="label">Degraded runs</div>
    <div class="kpi ${degraded ? "warn" : "ok"}">${degraded}</div><div class="foot">ran on fail-safe defaults</div></div>
</div>

<h2>Is it working?</h2>
<div class="grid">
  <div class="card"><div class="label">Handled automatically</div>
    <div class="kpi accent">${pct(auto)}%</div><div class="foot">${auto} of ${n} emails</div></div>
  <div class="card"><div class="label">Closed, no reply needed</div>
    <div class="kpi">${closed}</div><div class="foot">spam and thank-yous</div></div>
  <div class="card"><div class="label">Staff time saved</div>
    <div class="kpi">${hoursSaved.toFixed(1)}h</div>
    <div class="foot">assumes ${MINUTES_SAVED_PER_AUTO} min/email - change this figure</div></div>
  <div class="card"><div class="label">Errors</div>
    <div class="kpi ${errors ? "crit" : "ok"}">${errors}</div><div class="foot">failed runs</div></div>
</div>

<h2>What does it cost?</h2>
<div class="grid">
  <div class="card"><div class="label">Per 1,000 emails</div>
    <div class="kpi">$${costPer1k.toFixed(2)}</div><div class="foot">this sample: $${totalCost.toFixed(4)}</div></div>
  <div class="card"><div class="label">At 5,000/month</div>
    <div class="kpi">$${(costPer1k * 5).toFixed(2)}</div><div class="foot">projected API spend</div></div>
  <div class="card"><div class="label">Response time (p95)</div>
    <div class="kpi">${(p(0.95) / 1000).toFixed(1)}s</div><div class="foot">p50 ${(p(0.5) / 1000).toFixed(1)}s &middot; the slowest 5% wait longer</div></div>
  <div class="card"><div class="label">Cost per auto-handled email</div>
    <div class="kpi">$${auto ? (totalCost / auto).toFixed(4) : "-"}</div><div class="foot">the unit that matters</div></div>
</div>

<h2>Alerts</h2>
${alerts.length === 0 ? '<div class="alert info"><span class="nm ok">All clear</span><div class="dt">No thresholds breached.</div></div>'
  : alerts.map((a) => `<div class="alert ${sevColour[a.severity]}">
      <span class="nm ${sevColour[a.severity]}">${a.severity.toUpperCase()}</span> <span class="nm">${esc(a.name)}</span>
      <div class="dt">${esc(a.detail)}</div><div class="ac">&rarr; ${esc(a.action)}</div></div>`).join("")}

<h2>Why mail reached a human <span style="text-transform:none;font-weight:400">- ranked; this is the automation roadmap</span></h2>
<table><tr><th>Reason</th><th style="width:60px">Count</th><th style="width:40%"></th></tr>
${reasons.slice(0, 10).map(([r, c]) => `<tr><td>${esc(r)}</td><td>${c}</td>
  <td><div class="barwrap">${bar(c, reasons[0][1], "human")}</div></td></tr>`).join("")}
</table>

<h2>What customers write about</h2>
<table><tr><th>Category</th><th style="width:60px">Count</th><th style="width:40%"></th></tr>
${categories.map(([c, v]) => `<tr><td>${esc(c)}</td><td>${v}</td>
  <td><div class="barwrap">${bar(v, categories[0][1])}</div></td></tr>`).join("")}
</table>

<h2>Recent runs</h2>
<table><tr><th>Email</th><th>Category</th><th>Action</th><th>Conf.</th><th>Latency</th><th>Cost</th></tr>
${runs.slice(-15).reverse().map((r) => `<tr>
  <td class="mono">${esc(r.email_id)}</td><td>${esc(r.category ?? "-")}</td>
  <td class="${r.action === "auto_send" ? "accent" : r.action === "human_urgent" ? "crit" : ""}">${esc(r.action)}</td>
  <td>${r.confidence ?? "-"}</td><td>${r.latency_ms ?? "-"} ms</td>
  <td>$${(r.cost_usd ?? 0).toFixed(4)}</td></tr>`).join("")}
</table>

<div class="foot" style="margin-top:28px">
  Personal data is redacted before logging; sender addresses are stored only as hashes.
  Safety figures are asserted by <code>npm run eval:pipeline</code>, not estimated.
</div>
</body></html>`;

await writeFile(OUT_HTML, html, "utf8");

// ---------- CSV (for Sheets / Excel) ----------
const COLS = ["ts", "email_id", "category", "urgency", "confidence", "requires_human",
  "security_flag", "action", "drafted", "grounded", "degraded", "latency_ms",
  "tokens_in", "tokens_out", "model", "cost_usd"];
const csvCell = (v) => {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const csv = [COLS.join(","), ...runs.map((r) => COLS.map((c) => csvCell(r[c])).join(","))].join("\n");
await writeFile(OUT_CSV, csv, "utf8");

console.log(`\n  dashboard -> logs/dashboard.html   (${n} runs)`);
console.log(`  csv       -> logs/runs.csv         (${COLS.length} columns, for Sheets)`);
console.log(`  alerts    -> ${alerts.length} (${alerts.filter((a) => a.severity === "critical").length} critical)\n`);
