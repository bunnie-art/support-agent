// n8n Code node "Kill Switch" - the n8n equivalent of FORCE_HUMAN_REVIEW in the Node build.
// To stop all automatic handling: open this node, change false to true, SAVE.
// Every email then goes to a person. n8n's workflow history records who flipped it.
// It can only make the system MORE careful: it downgrades auto_send, never upgrades.
const KILL_SWITCH = false;
if (!KILL_SWITCH || $json.action !== 'auto_send') return { json: $json };
return { json: { ...$json, action: 'human_review', reasons: [...($json.reasons ?? []), 'kill switch is ON - every email goes to a person'] } };
