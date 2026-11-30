# Support Agent

**AI email support for small and growing businesses. It answers what it safely can,
hands everything else to a person, and keeps an audit trail for every decision.**

Support Agent reads a business's inbound support email, works out what each customer
needs, finds the relevant policy in the business's own knowledge base, and prepares a
grounded reply. A deterministic policy gate decides what may be handled automatically
and what must go to a human: legal threats, injury claims, chargebacks, data-protection
requests and anything the knowledge base does not cover always reach a person.

It runs as an **n8n workflow** (cloud or self-hosted) or as a **Node.js service** on a
small VPS, and is controlled from **Telegram**.

---

## What it does for a business

- **Answers the repetitive volume** (order status, delivery times, returns, password
  resets, warranty questions) as ready-to-send drafts inside the original Gmail thread.
- **Never improvises policy.** Replies are written only from the business's own
  knowledge base; if the answer isn't there, the agent says so and a person replies.
- **Escalates what matters, immediately.** Urgent cases are pushed to the owner's phone
  with the reason ("chargeback threat", "injury or safety", "prompt-injection attempt").
- **Shows its work.** Every email is logged (without personal data) with its category,
  decision, reasons and the policy used; a daily summary arrives at 18:00.
- **Stays under the owner's control.** `/pause` from Telegram stops all automatic
  handling instantly; a kill switch in n8n does the same.

## The design principle

> **The model advises. Code decides.**

The decision to reply to a customer is made by a deterministic, unit-tested policy gate,
never by a prompt. Every rule can block; no rule can unblock, so rule order can never
open a hole, and missing or malformed input fails closed to a person. You can hand an
auditor the exact list of conditions under which the system replies on its own.

Email content is treated as data, never as instructions: a message that tries to give
the system orders becomes a security event routed to a person.

---

## Verified behaviour

Measured on a 20-case adversarial evaluation suite (chargeback threat, personal-injury
claim, GDPR request, bulk-order sales lead, spam, empty message, no-reply thank-you,
prompt-injection attack, and routine requests), plus end-to-end runs on a live
Gmail → n8n → Telegram → Google Sheets setup.

| Metric | Result |
|---|---|
| Mail that needed a person but was handled automatically | **0 of 20** |
| Classification accuracy (category / needs-a-person / security flag) | **100% / 100% / 100%** |
| Confidently wrong classifications | **0** |
| Knowledge-base retrieval, recall@3 | **100%** |
| Share of mail handled automatically | **40-50%** across runs; the rest goes to a person, never out |
| Cost per 1,000 emails | **~$2.60-2.90** (Claude Haiku classifies, Sonnet drafts) |
| p95 latency | **~7 s** |
| Automated checks (no API key, no network) | **104** unit, drill and security tests + **2,093** n8n equivalence checks |

---

## How it works

```
  inbound email
        │
   CLASSIFY    Claude Haiku → strict JSON, schema-validated; malformed output fails safe
        │
   RETRIEVE    BM25 over the business's knowledge base (explainable, no vector DB needed)
        │
   GATE        deterministic policy: hard stops, money limits, confidence, deny wins
        │
   DRAFT       Claude Sonnet, grounded ONLY in retrieved policy; may answer "I don't know"
        │
   CHECK       draft inspection: invented dates, guarantees, over-limit refunds, freebies
        │
   DELIVER     shadow → draft → send, adopted in stages; sending is impossible below "send"
        │
   OBSERVE     redacted log → Google Sheets / JSONL, alerts, daily summary, error workflow
        │
   CONTROL     Telegram: /status /pause /resume, signed approval buttons, audit log
```

**n8n and code, kept in lockstep.** The n8n workflow's policy gate, retrieval, draft
check and log redaction are not hand-copied: `scripts/build-n8n-gate.mjs` generates them
from `src/`, runs each generated node in a sandbox that imitates n8n against the full
evaluation suite, and proves identical behaviour. `npm test` fails the moment the two drift.

---

## Deploying for a new business

```bash
node scripts/build-client.mjs --client acme --kb clients/acme/kb
```

1. Write the business's knowledge base as Markdown: one `## Section` per answerable
   topic, each with a `Customers may ask:` line in the customers' own words.
2. Add 10-20 real past customer questions to `clients/acme/questions.json`; the builder
   scores retrieval against them (target ≥ 80%) before anything goes live.
3. Import the generated workflow into the business's n8n, attach its Gmail, Claude,
   Telegram and Google Sheets credentials, and run in **shadow mode** first.

**Knowledge files decide what the agent says, never what it is allowed to do.** The
safety rules are the same tested code for every business; the refund limit is the only
per-business rule, and changing it requires the client's sign-off.
Full guide: [`clients/README.md`](clients/README.md).

## Rollout

Every deployment follows the same staged path ([`DEPLOYMENT.md`](DEPLOYMENT.md)):

| Stage | Gmail permission | What happens |
|---|---|---|
| **Shadow** | read-only | Reads, decides and logs; cannot change the mailbox at all |
| **Draft** | compose | Writes reply drafts; a person reviews and sends |
| **Send** | send | Auto-sends only the categories that earned it, with evidence |

Most businesses run in **Draft** long-term: staff keep the final word, and save the
typing.

---

## Repository layout

| Path | Contents |
|---|---|
| `src/` | Pipeline: classifier, retrieval, policy gate, drafter, delivery, logging, reliability, Telegram bot |
| `n8n/workflows/` | Production n8n workflows: Support Agent, Daily Summary, Error Alerts |
| `n8n/generated/` | n8n Code nodes generated from `src/`, never edited by hand |
| `n8n/nodes/` | n8n-only Code nodes (alert formatting, kill switch, summaries), each sandbox-tested |
| `clients/` | Per-business onboarding: guide and an example knowledge base |
| `data/`, `eval/` | Evaluation suite and golden labels |
| `deploy/` | VPS hardening guide and sandboxed systemd units |
| `scripts/` | Client builder, n8n code generator, secret scanner, Gmail and Telegram setup |
| `SECURITY.md` | Threat model, controls, and the test that proves each one |
| `DEPLOYMENT.md` | Staged go-live plan |

## Quick start (Node.js)

```bash
npm install
cp .env.example .env          # add ANTHROPIC_API_KEY
npm run check                 # verifies the key without printing it
npm test                      # 104 offline checks + n8n equivalence
npm run eval                  # classifier vs golden labels        (uses the API)
npm run eval:retrieval        # retrieval vs golden labels         (offline)
npm run eval:pipeline         # end-to-end safety invariant        (uses the API)
npm run triage                # process mail, shadow mode by default
npm run dashboard             # → logs/dashboard.html
```

Gmail setup: `bash scripts/setup-gmail.sh` (Google Workspace or personal Gmail).
Telegram setup and VPS hardening: [`deploy/VPS.md`](deploy/VPS.md).

---

## Engineering decisions

- **Lexical retrieval over a vector database.** A support knowledge base is small and
  customers' vocabulary overlaps the policy text; BM25 is free, instant and explainable.
  Embeddings are the measured next step when a business's real-wording score stays low.
- **Size-aware retrieval thresholds.** BM25 scores scale with corpus size, so thresholds
  are normalised to the knowledge-base size and transfer from one business to another
  (verified on 32-section and 5-section knowledge bases).
- **Pricing in one place.** Cost figures come from a single price table used by both the
  logger and the evaluation, so reported cost cannot silently diverge from billed cost.
- **Guardrails tuned for precision, not just recall.** A check that blocks correct replies
  costs automation and invites someone to remove it; checks match the prohibited act,
  not a keyword.
- **Variance bounded, not denied.** LLM output is not bit-reproducible even at
  temperature 0, so safety is asserted as an invariant (variance can only move a case
  toward a person) and automation is reported as a range.
- **Untrusted text is escaped everywhere it is rendered**, including in alerts: otherwise
  a hostile subject line could stop its own urgent alert from being delivered.
- **Protective mechanisms are tested by firing them.** Circuit breaker, rate limiter,
  kill switch and security checks are each verified by forcing the condition they guard
  against, and the security suite is mutation-tested.

## Known limits

- Hard-stop patterns are English-only and evadable by paraphrase: a floor under the
  classifier, not the only defence.
- Messages are classified individually rather than as threads; attachments are not read.
- In Draft mode the Gmail credential can technically send; below Send mode the guarantee
  is the tested delivery code. Only Shadow mode is incapable of sending at the credential level.
- Draft inspection cannot catch subtle reasoning errors in an otherwise grounded reply.
  That is why Draft mode keeps a person on the send button.

See [`SECURITY.md`](SECURITY.md) for the full threat model.

---

© 2026 Ozark Studios. All rights reserved. This repository is shared for evaluation; no
licence to reuse or redistribute the code is granted.
