// Delivery - turning a gate decision into an action on a real mailbox.
//
// This is the last mile, and the only place in the system that can affect a
// customer. It is deliberately small and boring.
//
// The mapping from decision to action depends on the delivery mode, and the
// table below IS the deployment plan from DEPLOYMENT.md expressed in code:
//
//   action        | shadow        | draft                  | send
//   --------------|---------------|------------------------|------------------------
//   auto_send     | record only   | draft + label           | SEND + label
//   human_review  | record only   | draft + label needs-review | draft + label
//   human_urgent  | record only   | label URGENT (no draft) | label URGENT (no draft)
//   close         | record only   | label no-reply-needed   | label + archive
//
// Note what does NOT change across modes: urgent mail never gets an auto-drafted
// reply, and nothing is ever sent that the gate did not approve. Raising the mode
// loosens one cell of this table, not the policy.
//
// Run the delivery drills: npm run deliver:drills

import { MODES, killSwitchActive } from "./inbox.js";
import { ACTIONS } from "./gate.js";
import { fileURLToPath } from "node:url";

export const LABELS = {
  [ACTIONS.AUTO_SEND]: "triage/auto-handled",
  [ACTIONS.HUMAN_REVIEW]: "triage/needs-review",
  [ACTIONS.HUMAN_URGENT]: "triage/URGENT",
  [ACTIONS.CLOSE_NO_REPLY]: "triage/no-reply-needed",
};

/**
 * Execute the decision in `trace` against `inbox`.
 * Returns what was actually done - never what was intended, so the log reflects
 * reality. A delivery failure is reported, never thrown: a mailbox API problem
 * must not lose the triage work already done.
 */
export async function deliver(message, trace, inbox, env = process.env) {
  const mode = inbox.mode;
  const performed = [];
  const errors = [];

  // The kill switch is applied HERE as well as inside the inbox, deliberately.
  // Belt and braces on the only irreversible action in the system: the inbox
  // refusal is the guarantee, this one makes the behaviour visible in the log
  // rather than surfacing as a caught exception.
  const killed = killSwitchActive(env);
  const action = killed && trace.action === ACTIONS.AUTO_SEND ? ACTIONS.HUMAN_REVIEW : trace.action;
  if (killed) performed.push("kill-switch:forced-human-review");

  // Shadow mode: decide, record, touch nothing. This is not a simulation of the
  // real thing - it IS the real thing, minus the mailbox writes.
  if (mode === MODES.SHADOW) {
    return { mode, action, performed: ["shadow:no-mailbox-changes"], wouldHave: action, errors };
  }

  const label = LABELS[action];
  const canDraft = Boolean(trace.draft) && action !== ACTIONS.HUMAN_URGENT && action !== ACTIONS.CLOSE_NO_REPLY;
  let draftId = null; // returned so a Telegram approval can send THIS draft, not a copy

  try {
    if (action === ACTIONS.AUTO_SEND && mode === MODES.SEND) {
      await inbox.send(message, trace.draft);
      performed.push("sent");
    } else if (canDraft) {
      const r = await inbox.createDraft(message, trace.draft);
      draftId = r?.draftId ?? null;
      performed.push("drafted");
    }
  } catch (err) {
    // A refusal is expected behaviour in the wrong mode, not an incident: record
    // it plainly so the log distinguishes "policy stopped this" from "Gmail broke".
    if (err.refusedByMode || err.refusedByKillSwitch) performed.push(`refused:${err.message}`);
    else errors.push(`delivery: ${err.message}`);
  }

  try {
    if (label) {
      await inbox.label(message, label);
      performed.push(`labelled:${label}`);
    }
  } catch (err) {
    errors.push(`label: ${err.message}`);
  }

  return { mode, action, performed, errors, draftId };
}

// ---- DRILLS: prove that sending is IMPOSSIBLE outside send mode ----
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  // Isolate the drills from the real runtime state: a genuine /pause on this
  // machine must not change test outcomes, and the tests must never write to it.
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  process.env.CONTROL_STATE_DIR = mkdtempSync(join(tmpdir(), "triage-deliver-"));

  const { FileInbox } = await import("./inbox.js");
  let pass = 0, total = 0;
  const check = (name, ok, detail = "") => {
    total++; if (ok) pass++;
    console.log(`  ${ok ? "PASS" : "**FAIL**"}  ${name}${detail ? ` - ${detail}` : ""}`);
  };

  const msg = { id: "t1", from: "a@b.com", subject: "Where is my order?" };
  const approved = { action: ACTIONS.AUTO_SEND, draft: "Your parcel is delayed.", reasons: [] };

  console.log("\n  DELIVERY DRILLS - the only irreversible action in the system\n");

  // 1. shadow cannot touch the mailbox
  {
    const inbox = new FileInbox({ mode: MODES.SHADOW });
    const r = await deliver(msg, approved, inbox, {});
    check("shadow: gate approved a send, nothing was sent", inbox.sendAttempts.length === 0 && r.performed[0].startsWith("shadow"));
    check("shadow: no draft written either", inbox.drafts.length === 0);
    check("shadow: records what it WOULD have done", r.wouldHave === ACTIONS.AUTO_SEND);
  }

  // 2. draft mode drafts but refuses to send
  {
    const inbox = new FileInbox({ mode: MODES.DRAFT });
    const r = await deliver(msg, approved, inbox, {});
    check("draft mode: creates a draft", inbox.drafts.length === 1);
    check("draft mode: sends nothing", inbox.sendAttempts.length === 0, r.performed.join(","));
  }

  // 3. direct send() call is refused by the adapter itself
  {
    const inbox = new FileInbox({ mode: MODES.DRAFT });
    let refused = false;
    try { await inbox.send(msg, "text"); } catch (e) { refused = e.refusedByMode === true; }
    check("adapter refuses a DIRECT send() in draft mode (bypassing deliver)", refused && inbox.sendAttempts.length === 0);
  }

  // 4. send mode actually sends
  {
    const inbox = new FileInbox({ mode: MODES.SEND });
    await deliver(msg, approved, inbox, {});
    check("send mode: sends the approved reply", inbox.sendAttempts.length === 1);
  }

  // 5. kill switch overrides send mode
  {
    const inbox = new FileInbox({ mode: MODES.SEND, env: { FORCE_HUMAN_REVIEW: "true" } });
    const r = await deliver(msg, approved, inbox, { FORCE_HUMAN_REVIEW: "true" });
    check("kill switch: nothing sent even in send mode", inbox.sendAttempts.length === 0, r.performed.join(","));
    check("kill switch: downgraded to a draft for a human", inbox.drafts.length === 1);
  }

  // 6. urgent mail never gets an auto-draft, in any mode
  {
    for (const mode of [MODES.DRAFT, MODES.SEND]) {
      const inbox = new FileInbox({ mode });
      await deliver(msg, { action: ACTIONS.HUMAN_URGENT, draft: "should not exist", reasons: [] }, inbox, {});
      check(`urgent in ${mode} mode: no draft, no send, just a label`,
        inbox.drafts.length === 0 && inbox.sendAttempts.length === 0 && inbox.labels[0]?.name === LABELS[ACTIONS.HUMAN_URGENT]);
    }
  }

  // 7. a typo'd mode falls back to shadow, never to send
  {
    const { currentMode } = await import("./inbox.js");
    check("unknown DELIVERY_MODE falls back to shadow, not send", currentMode({ DELIVERY_MODE: "sned" }) === MODES.SHADOW);
    check("missing DELIVERY_MODE defaults to shadow", currentMode({}) === MODES.SHADOW);
  }

  // 8. automated mail is never replied to (loop prevention)
  {
    const { GmailInbox } = await import("./inbox.js");
    const cases = [
      ["auto-submitted", { "auto-submitted": "auto-replied" }, true],
      ["list mail", { "list-id": "<news.example.com>" }, true],
      ["no-reply sender", { from: "no-reply@example.com" }, true],
      ["bulk precedence", { precedence: "bulk" }, true],
      ["normal customer", { from: "amara@example.com" }, false],
    ];
    for (const [name, headers, expected] of cases) {
      check(`loop guard: ${name}`, GmailInbox.isAutomated(headers) === expected);
    }
  }

  // 9. quoted history is stripped before classification
  {
    const { GmailInbox } = await import("./inbox.js");
    const threaded = "Where is my order?\n\nOn Mon, Support wrote:\n> Thanks for contacting us\n> We will look into it";
    const stripped = GmailInbox.stripQuoted(threaded);
    check("quoted thread history stripped", !stripped.includes("Thanks for contacting us") && stripped.includes("Where is my order"));
  }

  console.log(`\n  ${pass}/${total} delivery drills passed\n`);
  process.exit(pass === total ? 0 : 1);
}
