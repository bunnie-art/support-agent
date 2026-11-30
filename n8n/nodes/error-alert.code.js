// n8n Code node "Format Error Alert" - runs in the Error Workflow, fed by the Error Trigger.
// Error messages can contain email text (e.g. a parse error quoting a subject), so they
// are untrusted: escaped like every other alert, or a hostile email could make the
// FAILURE alert itself fail to deliver.
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const e = $json.execution ?? {};
const w = $json.workflow ?? {};
const lines = [
  '❌ <b>Workflow failed</b>',
  '⚙️ ' + esc(w.name ?? 'unknown workflow'),
  '📍 Step: ' + esc(e.lastNodeExecuted ?? 'unknown'),
  '💬 ' + esc(String(e.error?.message ?? 'no error message').slice(0, 400)),
];
if (e.url) lines.push('🔗 ' + esc(e.url));
lines.push('', 'Mail is NOT lost: it stays in the inbox and is retried on the next check.');
return { json: { text: lines.join('\n') } };
