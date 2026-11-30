# Security model

What this system protects, how, and what it does **not** protect against. Each
control names the test that proves it.

## Threats and controls

| Threat | Control | Proven by |
|---|---|---|
| An email instructs the AI ("ignore your instructions…") | Email is fenced as untrusted data; injection → `security_flag` → URGENT to a person; never acted on | classifier eval (e013), gate self-test, live n8n run |
| The AI is wrong or fooled | **Deterministic gate decides, not the model.** Deny wins: every rule can block, none can unblock. Hard stops run on raw text, independent of the model | `npm run gate` (14), n8n gate equivalence (2,093 checks) |
| An unsafe reply reaches a customer | Draft inspection (invented dates, guarantees, over-limit refunds, freebies); drafting grounded only in the knowledge base, with an explicit "I don't know" | `eval:pipeline`: 0 unsafe of 20 |
| Accidental sending | Staged rollout: shadow (read-only credential) → draft → send. **The refusal lives in the mail adapter**, so sending is impossible below `send`; an unknown mode falls back to shadow | `npm run deliver:drills` (19), incl. a direct-call bypass test |
| Double send (person sends from Gmail, then approves on phone) | The Gmail draft is the lock: approval sends *that* draft, refused if it was sent, deleted or edited | `npm run bot:drills` |
| Someone else controls the Telegram bot | Allowlist by numeric user id; private chats only; strangers ignored silently; HMAC-signed, single-use, expiring buttons; owner-only two-step `/resume`; rate limit; audit log | `npm run bot:drills` (35), mutation-tested |
| A hostile email silences its own alert | All untrusted text is escaped before it reaches a formatted Telegram message | build check + live API test with a hostile subject |
| Credentials leak | Secrets only in `.env` (gitignored) or n8n Credentials; scanner checks every committed file against every real `.env` value plus credential patterns; **pre-commit hook refuses the commit** | `npm run scan` |
| Personal data in logs | Emails, phones, cards, addresses redacted before logging; sender stored only as a hash (Node) or not at all (n8n sheet) | `npm run logger` (7), build check |
| The API is down | Retry with jitter, circuit breaker, rate limiter, timeouts; every failure degrades **toward a person**, never toward sending | `npm run drills` (14), live 401 test |
| The pipeline dies silently | Staleness and empty-log alerts run first; the daily summary reports zero emails loudly | alert rules verified firing |
| The n8n copy drifts from the tested code | n8n Code nodes are generated from `src/` and checked for equivalence; `npm test` fails on drift | `npm run n8n:build --check` |
| The VPS is attacked | No inbound ports (long polling); SSH keys only; firewall deny-incoming; unprivileged user; systemd sandbox | `deploy/VPS.md` |

## Known limits (accepted, stated plainly)

- **Draft-mode credential can send.** Gmail's `gmail.compose` scope permits sending;
  below `send` mode the guarantee is the tested adapter code, not the credential.
  Only shadow mode (`gmail.readonly`) is incapable of sending at the credential level.
- **Hard-stop patterns are English-only** and evadable by paraphrase, a floor under
  the classifier, not the only defence.
- **Draft inspection cannot catch reasoning errors** (a grounded draft can still misread
  a policy threshold). This is why drafts are reviewed by a person before sending.
- **Draft inspection false positive:** a draft that repeats a date the *customer* wrote
  ("my meeting tomorrow") is flagged as an invented commitment. Safe direction, costs
  automation; to be refined.
- **n8n Cloud stores credentials and runs on n8n's infrastructure**: a third party
  that must be disclosed to clients handling personal data.
- **Telegram approval messages include draft text** (redacted), i.e. customer-facing
  content on Telegram's servers.

## Reporting

Please report security issues privately to the maintainer rather than opening a public issue.
