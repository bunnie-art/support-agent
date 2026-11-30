// GENERATED from src/logger.js by scripts/build-n8n-gate.mjs - DO NOT EDIT IN n8n.
// Edit the source, re-run the script, and re-paste. Source hash: f3d42e9326281947

function redact(text = "") {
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

// ---- n8n adapter ----
// The final decision lives in Format Alert on the alert paths; the closed (spam)
// path never runs Format Alert, so fall back to the gate's decision there.
let d;
try { d = $('Format Alert (safe)').item.json; } catch (e) { d = $('Policy Gate (generated from gate.js)').item.json; }
const t = $('New Email').item.json;
return { json: {
  time: new Date().toISOString(),
  email_id: t.id ?? '',
  category: d.category ?? '',
  urgency: d.urgency ?? '',
  confidence: d.confidence ?? '',
  action: d.action ?? '',
  reasons: (d.reasons ?? []).join(' | '),
  policies: (d.kb_passages ?? []).map((p) => p.id).join(', '),
  drafted: d.draft ? 'yes' : 'no',
  degraded: d.degraded ? 'yes' : 'no',
  subject: redact(String(t.Subject ?? '')).slice(0, 120),
} };
