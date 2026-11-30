# Going live, Gmail, n8n, and the safety sequencing

The pipeline is proven on an adversarial evaluation suite. Connecting it to a real inbox introduces
exactly one irreversible action: **sending an email to a real customer.** You
cannot unsend it, and the first bad one costs more trust than fifty good ones earn.

Everything below is organised around deferring that one action for as long as
possible while still delivering value.

---

## 1. The three permission levels, spend weeks at each

Google's Gmail API scopes map almost perfectly onto a staged rollout. Use that.

| Stage | Scope | What the system can do | What it cannot do |
|---|---|---|---|
| **1. Shadow** | `gmail.readonly` | Read mail, classify, retrieve, draft, log, report | Touch the mailbox in any way |
| **2. Assist** | `gmail.compose` | Everything above **+ create Gmail drafts** | Send, *enforced by our code only* (see note) |
| **3. Auto** | `gmail.send` + `gmail.modify` | Send pre-approved categories, apply labels |, |

> **Correction (important):** an earlier version of this table implied the
> `gmail.compose` credential cannot send. It can, Google's compose scope covers
> sending as well as drafting. Only Stage 1 (`gmail.readonly`) is incapable of
> sending *at the credential level*. In Stage 2 the protection is the code: the
> mail adapter refuses every send unless the mode is `send` or a person approved
> that exact message (`npm run deliver:drills`, `npm run bot:drills`). That is
> tested, but it is a weaker guarantee than a credential that cannot send, and a
> client's security review should be told so plainly.

**Why this ordering is the whole strategy:**

- **Stage 1 is unfalsifiable safety.** With `readonly` the system *physically cannot*
  affect the customer. You can run it against a live inbox on day one with zero
  risk, and spend two weeks collecting real numbers instead of arguing about
  hypotheticals.
- **Stage 2 is where most clients should stop for a long time**, possibly forever.
  A Gmail *draft* is a perfect human-in-the-loop queue: it appears in the agent's
  normal workflow, in the thread, ready to edit and send. No new tool to learn, no
  queue to build. The staff get the time saving; the business keeps a human on
  every outbound word.
- **Stage 3 only applies to categories that earned it**, per category, with
  evidence from Stages 1-2. Not "the system is now trusted", "`order_status`
  with confidence ≥ 0.9 and a retrieved passage is now trusted."

The gate already supports this: `auto_send` is a *recommendation* until you give
the process `gmail.send`. Before that it is simply a label on a draft.

---

## 2. Shadow mode: what it is and why it is the best sales tool you have

Shadow mode = process every email, produce every decision and draft, send nothing,
and log what you *would* have done. Then compare against what the human actually did.

It answers the only question a sceptical buyer really has, *"would it have been
right on MY mail?"*, with their own data, at zero risk. That is a far stronger
pitch than any presentation, and it is also how you discover that their inbox is 40%
something your knowledge base has never heard of.

**Run shadow mode for at least two weeks before proposing Stage 2.** The numbers
to collect, all of which the existing pipeline already produces:
- agreement rate: where the gate said `auto_send`, did the human reply with
  substantially the same information?
- the ranked escalation reasons: this *is* the knowledge-base backlog
- volume by category and hour, which sets the rate limit and the cost projection
- any case where the gate said `auto_send` and the human escalated instead ← study
  every single one of these; each is a missing policy rule

---

## 3. Least privilege, concretely

- **A dedicated Google Cloud project** for this integration. Never reuse one.
- **A service account with domain-wide delegation** (Workspace) or a standard OAuth
  app (personal Gmail). Workspace is the normal client case.
- **Restrict delegation to the single mailbox** being triaged, not the domain.
- **Separate credentials per environment.** The dev key must not be able to touch
  production mail. This is the single most common cause of an "we emailed every
  customer by accident" incident.
- **Never commit a credential.** `.env` is gitignored; the JSON key file must be too.
- **Audit the consent screen scopes** before publishing. Requesting `gmail.send` on
  day one because "we'll need it eventually" throws away the entire staged rollout
  and makes the client's security review much harder.

---

## 4. Where n8n fits, and where it does not

n8n is excellent at the **edges**: polling Gmail, OAuth token refresh, retries at
the transport level, posting to Slack, writing to Sheets, scheduling. Use it there.

n8n is a poor home for the **policy gate**. The gate is 200 lines of deterministic
logic with a 14-case test suite that runs in milliseconds with no API key. As a
chain of visual nodes it becomes untestable, unreviewable, undiffable, and
impossible to show an auditor. "Here is the file, here are its tests" beats a
screenshot of boxes in every conversation that matters.

**Recommended architecture:**

```
  n8n: Gmail trigger (new mail)
        |
        v
  n8n: HTTP Request  ->  this Node service  (classify, retrieve, draft, gate)
        |                      returns {action, draft, reasons[], trace}
        v
  n8n: Switch on `action`
        |-- auto_send      -> Gmail: create draft (Stage 2) / send (Stage 3)
        |-- human_review   -> Gmail: create draft + apply label "needs-review"
        |-- human_urgent   -> Gmail: label "URGENT" + Slack alert
        |-- close          -> Gmail: archive / label "no-reply-needed"
```

The brain stays in code, under test. n8n does what it is genuinely good at: the
plumbing. If a client insists on everything-in-n8n, the honest answer is that the
policy logic needs to be reviewable, and offer to port the *orchestration* only.

---

## 5. Rollout checklist, in order

1. **Google Cloud project + OAuth consent screen**, `gmail.readonly` only.
2. **Shadow mode on a live inbox.** Nothing written anywhere except our own log.
3. **Two weeks of data.** Review the ranked escalation reasons weekly; fill the
   knowledge-base gaps they expose. Expect to rewrite the KB more than the code.
4. **Tune the policy with the client in the room.** The hard-stop list and the
   refund threshold are *their* risk appetite, not your defaults. Make them own it.
5. **Stage 2: `gmail.compose`.** Drafts only. Measure how often staff send the draft
   unedited, that number is your real accuracy, measured by the people who know.
6. **Stage 3, one category at a time**, starting with the highest-volume, lowest-risk
   one (almost always `order_status`). Keep every hard stop in force.
7. **Alerts wired to a channel a human actually reads**, with the silence alert first.
8. **A documented kill switch**: one environment variable that forces every action
   to `human_review`, deployable in under a minute, tested before go-live. The time
   to test the kill switch is never during the incident.

---

## 6. Things that will go wrong (plan for them now)

- **Threads, not emails.** Real mail is conversational. A reply to an existing
  thread needs the thread's history, and the current pipeline classifies single
  messages. Decide early: treat a reply as new, or summarise the thread as context.
- **Auto-replies and loops.** An out-of-office that we reply to, which triggers
  another out-of-office, is a classic mail loop. Never reply to messages with
  `Auto-Submitted` or `List-Id` headers, or to no-reply addresses.
- **Attachments and images.** Customers send photos of damaged goods. Current
  pipeline reads text only; an unread attachment can change the correct answer.
- **Quoted history inflates prompts.** Strip quoted text and signatures before
  classifying, or cost and latency climb on long threads.
- **Non-English mail.** The hard-stop regexes are English-only. For any client with
  international customers, that gap must be stated explicitly, not discovered.
- **The KB goes stale.** Policies change and nobody tells the automation. Schedule
  a quarterly KB review; an outdated passage produces a confidently wrong answer
  with a perfect audit trail, which is worse than no answer.

---

## 7. What to say when a client asks "can it just reply to everything?"

> "It can. The question is what happens the first time it refunds £5,000 or
> answers a lawyer. So we start in shadow mode on your real inbox, it reads,
> decides and drafts, but physically cannot send. In two weeks I'll show you
> exactly what it would have done with your mail, and we'll turn on the
> categories you're comfortable with, one at a time. You'll be able to see the
> precise list of conditions under which it is allowed to email a customer."

That answer closes more deals than a presentation, because it is the answer of someone who
has thought about the failure case. Nobody who has actually shipped this says yes.
