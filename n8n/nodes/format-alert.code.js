// n8n Code node "Format Alert (safe)" - hand-written, n8n-only (not generated).
// Builds the Telegram alert from the decision. Every piece of untrusted text (email
// subject, gate reasons, the AI's draft) is HTML-escaped: without this an attacker
// could put < > & in a subject and make an URGENT alert fail to deliver.
// Tested by scripts/build-n8n-gate.mjs (hostile-input case) before upload.
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const heads = {
  auto_send: '✅ <b>SAFE TO SEND</b> - draft saved in Gmail, a person clicks Send',
  human_review: '👤 <b>NEEDS A PERSON</b>',
  human_urgent: '🚨 <b>URGENT - needs a person now</b>',
};
const subject = $('New Email').item.json.Subject;
const lines = [
  heads[$json.action] ?? '⚠️ <b>UNKNOWN DECISION - treat as urgent</b>',
  '🏷 ' + esc($json.category) + ' · urgency ' + esc($json.urgency) + ' · confidence ' + esc($json.confidence),
  '📧 ' + esc(subject),
  '🧭 Why: ' + esc(($json.reasons ?? []).join(' | ')),
];
if (($json.kb_passages ?? []).length) lines.push('📚 Policy used: ' + esc($json.kb_passages.map((p) => p.id).join(', ')));
if ($json.draft) lines.push('', '✍️ <b>Draft reply</b> (saved in Gmail - review before sending):', esc(String($json.draft).slice(0, 700)));
return { json: { ...$json, alert: lines.join('\n') } };
