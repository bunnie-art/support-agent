// Production entry point.
//
// `npm start` runs the evaluation fixtures (data/emails.json). THIS is what runs
// against a real mailbox: fetch from the configured inbox, triage, deliver
// according to the delivery mode, log every run.
//
// Default configuration is the safe one: INBOX=file, DELIVERY_MODE=shadow.
// Going live is a config change plus credentials, not a code change - which is
// the payoff for having defined the inbox seam.
//
// Run:
//   npm run triage                     # file inbox, shadow mode (safe default)
//   INBOX=gmail npm run triage         # live Gmail, still shadow - reads only
//   INBOX=gmail DELIVERY_MODE=draft npm run triage    # writes Gmail drafts
//
// Always confirm the banner below says what you expect before walking away.

import "dotenv/config";
import { createInbox, currentMode, killSwitchActive, MODES } from "./inbox.js";
import { loadKb, buildIndex } from "./retrieve.js";
import { processEmail } from "./pipeline.js";
import { deliver } from "./deliver.js";
import { ACTIONS } from "./gate.js";
import { createNotifier } from "./notify.js";
import { Control, approvable } from "./control.js";

const limit = Number(process.argv[2] ?? process.env.BATCH_LIMIT ?? 20);
const inbox = createInbox();
const mode = currentMode();

// A loud, unmissable banner. The single worst outcome in this project is someone
// believing they are in shadow mode while the process is sending email, so the
// configuration is stated every run, and SEND mode says so in the strongest terms.
const banner = {
  [MODES.SHADOW]: "SHADOW - reads only, cannot write to the mailbox",
  [MODES.DRAFT]: "DRAFT - will create drafts for humans to send",
  [MODES.SEND]: "*** SEND - WILL EMAIL REAL CUSTOMERS ***",
}[mode];

console.log("\n" + "=".repeat(70));
console.log(`  inbox        : ${process.env.INBOX ?? "file"}`);
console.log(`  delivery mode: ${banner}`);
if (killSwitchActive()) console.log("  kill switch  : ACTIVE - everything forced to human review");
console.log("=".repeat(70) + "\n");

// Returns a NullNotifier when Telegram is unconfigured, so the loop below never
// branches on whether notifications exist.
const notifier = createNotifier();
if (notifier.enabled) console.log(`  notifications: Telegram (severity: ${notifier.minSeverity})\n`);

const index = buildIndex(await loadKb());
const messages = await inbox.fetch({ limit });
console.log(`fetched ${messages.length} message(s)\n`);

const tally = {};
let delivered = 0, failures = 0;

for (const message of messages) {
  const trace = await processEmail(message, index);
  const result = await deliver(message, trace, inbox);

  tally[trace.action] = (tally[trace.action] ?? 0) + 1;
  if (result.errors.length) failures++;
  else if (result.performed.length) delivered++;

  // Push the ones a person must see. Never throws, and a failure here is
  // reported rather than allowed to interrupt the batch: a missed notification
  // is bad, a halted triage run is worse.
  const note = await notifier.notifyTriage(message, trace);

  // Approval requests: only where something CAN be sent (draft/send mode), only
  // for mail the policy allows a human to approve remotely, and only when the
  // signing secret exists - no secret, no buttons (fail closed, not unsigned).
  if (mode !== MODES.SHADOW && notifier.enabled && trace.draft && trace.grounded) {
    const eligible = trace.action === ACTIONS.HUMAN_REVIEW ||
      (trace.action === ACTIONS.AUTO_SEND && mode === MODES.DRAFT);
    const item = {
      messageId: message.id, threadId: message.threadId, to: message.from,
      subject: message.subject, messageIdHeader: message._headers?.["message-id"],
      draftId: result.draftId, draft: trace.draft, grounded: trace.grounded,
      action: trace.action, category: trace.classification?.category,
      securityFlag: trace.classification?.security_flag, reasons: trace.reasons,
    };
    if (eligible && approvable(item).ok) {
      try {
        const control = new Control();
        const id = control.createApproval(item);
        await notifier.sendApprovalRequest(item, {
          approveData: control.callbackData("a", id),
          rejectData: control.callbackData("r", id),
        });
      } catch (err) {
        console.log(`    approval request skipped: ${err.message}`);
      }
    }
  }

  const flag = trace.action === ACTIONS.HUMAN_URGENT ? "!" : " ";
  const pushed = note.ok ? "  [telegram]" : "";
  console.log(`${flag} ${message.id}  ${trace.action.padEnd(13)} ${result.performed.join(", ") || "-"}${pushed}`);
  if (result.errors.length) console.log(`    ERROR: ${result.errors.join("; ")}`);
  if (note.error) console.log(`    notify: ${note.error}`);
}

console.log("\n" + "-".repeat(70));
for (const [action, count] of Object.entries(tally)) console.log(`  ${action.padEnd(14)} ${count}`);
console.log(`\n  delivered: ${delivered}   failures: ${failures}`);
if (mode === MODES.SHADOW) {
  console.log("\n  Shadow mode: no mailbox was modified. Review with `npm run dashboard`.");
}
console.log("-".repeat(70) + "\n");
