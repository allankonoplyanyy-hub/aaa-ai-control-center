# Changelog

## v2.0.1 - Codex hardening pass

- Hardened Meta HMAC verification against malformed non-hex signatures.
- Added a unit test that confirms invalid hex signatures are rejected without throwing.
- Replaced broken dash encoding in runtime configuration warnings.
- Re-ran full offline validation: 15 unit tests and 18 smoke checks passed.

## v2.0.0 - Commercial-grade backend upgrade

Additive upgrade over the original MVP. Existing public endpoints and response fields were preserved.

### Security

- Added Meta HMAC verification for `X-Hub-Signature-256` on Instagram and WhatsApp webhooks.
- Added shared-secret verification for generic provider webhooks.
- Added constant-time secret comparison for admin/provider secrets.
- Admin endpoints now fail closed when `WEBHOOK_SECRET` is empty.
- Added secret redaction in logs for Bearer tokens, OpenAI keys, Telegram tokens and Bitrix webhook fragments.
- Added request body limit and input text sanitization.
- Added boot-time configuration warnings for unsafe defaults.

### Reliability

- Added in-process queue with concurrency, exponential backoff and dead-letter support.
- Added retry/timeout helpers for outbound calls.
- Added timeouts for OpenAI, providers, Bitrix24 and Telegram calls.
- Added OpenAI retry on 429/5xx and demo fallback when AI request fails.
- Added per-file mutex and atomic JSON writes.
- Added graceful shutdown and global error handlers.

### Sales and AI logic

- Added strict AI JSON contract normalization.
- Added structured lead scoring with hot/warm/cold grades.
- Added niche profiles in `knowledge/niches.json`.
- Added company knowledge base in `knowledge/company.md`.
- Improved AI manager prompt for qualification, objections, pricing and lead handoff.

### Channels

- Added Meta batch parsing for Instagram and WhatsApp payloads.
- Added skipping of echo messages and delivery/status receipts.
- Kept simple provider payload support for easier Manychat/Wazzup/Chat2Desk-style integration.

### Ops and docs

- Added rate limiting per IP.
- Added JSON logger with request IDs.
- Added admin endpoints: `/api/events` and `/api/stats`.
- Added `PROCESS_MODE=inline|async` for full-response testing or fast Meta ACK.
- Added README, integration guide, payload guide and production checklist.
- Added unit and smoke tests.
