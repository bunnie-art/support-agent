// n8n Code node "Summarize Today" (mode: Run Once for All Items) - hand-written.
// Input: every row of the Triage Log sheet. Output: one HTML-escaped Telegram summary.
// Business numbers, not engineering ones: what came in, what was handled, what needs
// a person, and WHY mail reached a person (the ranked reasons = the automation roadmap).
// Zero emails today is reported LOUDLY: a dead pipeline produces a perfectly clean
// log, so silence must never look like a quiet day.
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const today = new Date().toISOString().slice(0, 10);
const rows = $input.all().map((i) => i.json).filter((r) => String(r.time ?? '').startsWith(today));

if (rows.length === 0) {
  return [{ json: { total: 0, summary: '📊 <b>Daily summary - ' + today + '</b>\n⚠️ <b>No emails were processed today.</b>\nIf mail was expected, check the triage workflow is switched on and its credentials still work.' } }];
}

const count = (a) => rows.filter((r) => r.action === a).length;
const tally = (key) => {
  const m = {};
  for (const r of rows) { const k = r[key] || 'unknown'; m[k] = (m[k] ?? 0) + 1; }
  return Object.entries(m).sort((a, b) => b[1] - a[1]);
};
const reasons = {};
for (const r of rows) {
  if (r.action !== 'human_review' && r.action !== 'human_urgent') continue;
  for (const x of String(r.reasons ?? '').split(' | ')) if (x) reasons[x] = (reasons[x] ?? 0) + 1;
}
const topReasons = Object.entries(reasons).sort((a, b) => b[1] - a[1]).slice(0, 3);
const degraded = rows.filter((r) => r.degraded === 'yes').length;
const drafted = rows.filter((r) => r.drafted === 'yes').length;

const lines = [
  '📊 <b>Daily summary - ' + today + '</b>',
  '',
  '📥 Emails processed: <b>' + rows.length + '</b>',
  '✅ Safe to send (draft ready): ' + count('auto_send'),
  '👤 Needed a person: ' + count('human_review'),
  '🚨 Urgent: ' + count('human_urgent'),
  '🗑 Closed (spam / no reply): ' + count('close'),
  '✍️ Drafts saved in Gmail: ' + drafted,
  '',
  '<b>What customers wrote about</b>',
  ...tally('category').slice(0, 5).map(([c, n]) => '  ' + esc(c) + ': ' + n),
];
if (topReasons.length) {
  lines.push('', '<b>Top reasons mail needed a person</b>');
  for (const [r, n] of topReasons) lines.push('  ' + n + '× ' + esc(r));
}
if (degraded) lines.push('', '⚠️ ' + degraded + ' email(s) ran on fail-safe defaults - check the AI connection.');
return [{ json: { total: rows.length, summary: lines.join('\n') } }];
