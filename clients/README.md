# Onboarding a new client

One command turns a client's knowledge base into a ready-to-import n8n workflow.
Client folders are gitignored (`clients/*`): client data is never published.
Only `clients/example/` is part of the repository.

## The rule that keeps this safe

**Knowledge files decide what the agent may SAY. They never decide what it may DO.**
Hard stops (lawyers, injury, chargebacks, GDPR, "I want a manager"), deny-wins, injection
handling and draft inspection are tested code, the same for every client. A knowledge
file saying "refunds up to $5,000 are fine" changes nothing. The only rule exposed per
client is the refund limit (`--refund-limit`), and changing it needs the client's sign-off.

## Steps

**1. Create the folder** `clients/<client>/kb/` with one `.md` file per topic:

```markdown
# Shop Name, Shipping

## Delivery times
Customers may ask: how long, when will it arrive, delivery date, shipping time.
Standard delivery takes 3-5 business days. Express is 1-2 days for $9.99.
```

- `# Title` once per file; one `## Section` per answerable topic.
- The **`Customers may ask:`** line is essential. Retrieval matches words, and customers
  rarely use the policy's words ("pause" vs "freezing"). On the first real test, a
  client's KB scored **1/5 without these lines and 6/6 with them**.
- Write only facts the business stands behind. If it's not in the KB, the agent says
  so and a person answers, it never guesses.

**2. Collect real questions** in `clients/<client>/questions.json`: 10-20 questions taken
from the client's *past* emails, in the customers' own words:

```json
[
  { "q": "Can I pause my membership while I travel?", "expect": "memberships#freezing-a-membership" },
  { "q": "Do you sell protein shakes?", "expect": null }
]
```

`expect` is `file#section-slug`; `null` means "not covered, must find nothing".
Include a few `null` questions: finding nothing for an uncovered topic is correct.

**3. Build:**

```bash
node scripts/build-client.mjs --client acme --kb clients/acme/kb \
  [--chat-id <telegram id>] [--sheet-id <google sheet id>] [--refund-limit 150]
```

Target **≥ 80%** on the real-wording test. Fix misses by improving the
`Customers may ask:` lines, then rebuild.

**4. Install in the client's n8n:** Import `clients/<client>/support-agent.json` and
`n8n/workflows/error-alerts.json`; attach the client's Gmail, Claude, Telegram and Google
Sheets credentials; select the error workflow under *Settings → Error Workflow*.

**5. Shadow first.** Drafts only, nothing is ever sent. Run it for ~2 weeks, compare
the drafts with what staff actually sent, then decide per category what to trust.

## Known limit

Retrieval is lexical (BM25). It is fast, free and explainable, but it depends on
shared words, hence the `Customers may ask:` lines. If a client's real-wording score
stays low despite good lines, that is the measured signal to add semantic
(embedding) retrieval for that client.
