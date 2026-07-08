# AAA AI Control Center — 100 Companies Readiness (multi-tenant SaaS)

How one deployment serves 100+ isolated companies: what is ready, the limits, how
to run/test, and how to onboard a new company. Companion docs:
[LOCAL_POSTGRES_PRODUCTION.md](LOCAL_POSTGRES_PRODUCTION.md),
[PILOT_CHECKLIST.md](PILOT_CHECKLIST.md), [PILOT_READINESS.md](PILOT_READINESS.md).

---

## What is already ready

**Tenant isolation (everything is keyed by `company_id`).**
- Per-company webhooks: `POST /webhooks/:slug/:channel` for `generic | instagram | whatsapp | telegram`. The company is resolved by slug; there is no cross-tenant fallback in production.
- Every repository read/write requires a `companyId` (companies, settings, secrets, knowledge, assistants, conversations, messages, **leads**, **events**, usage, jobs). One company's leads/events/knowledge are not reachable through another's id.
- Per-company dedup: the same provider `message_id` from different companies are both accepted (unique on `company_id + channel + external_message_id`).

**Per-company configuration** (`company_settings` + write-only `company_secrets`):
`openai.apiKey`, `openai.model`, `telegram.botToken`, `telegram.managerChatId`,
`telegram.webhookSecret`, `whatsapp.*`, `instagram.*`, `metaAppSecret`,
`providerWebhookSecret`, `bitrix24.*`, `channels.autoSendReplies`, plus per-company
knowledge (`system_prompt`, `company_base`) and assistants/niches.

**Worker / queue (durable, per-tenant).**
- Inbound webhook → fast ACK → job enqueued **with `companyId`** → separate worker process processes it strictly in that company's context (its OpenAI key/prompt/knowledge via the cached bundle).
- Outbound jobs (`channel.reply`, `telegram.notify`, `crm.bitrix24`) use **that company's** credentials only (`companySenders` reads the resolved runtime, never the global config).
- Jobs retry and dead-letter independently — one company's failing CRM/Telegram send does not block other companies. Postgres `FOR UPDATE SKIP LOCKED` lets multiple workers run safely.

**Performance for 100 companies.**
- Dashboard readiness is one **batched snapshot** (`readinessSnapshot`, ~5 queries total) — not N×30 round trips — and is **TTL-cached** (10s) with explicit invalidation on writes.
- Per-company runtime/AI-context (config + decrypted secrets + compiled prompt) is **cached ~45s with invalidation** on settings/AI-context changes, so repeated messages of the same company don't re-read ~19 settings each time.
- List endpoints are bounded: `leads/conversations/events` (`?limit=&offset=`, safe defaults + max), `companies` (returns `total`, capped), `/api/admin/queue` recent (capped). No unbounded payloads.

**Security.**
- Secrets are **write-only**: the panel sees only `isSet` flags; raw keys/tokens are never returned by any API.
- Admin/company APIs require `WEBHOOK_SECRET` (`x-aaa-secret`). Webhooks verify per-company secrets: Meta HMAC (`x-hub-signature-256`), Telegram secret token (`x-telegram-bot-api-secret-token`), generic provider secret.
- **Log redaction**: `logger` strips Bearer tokens, `sk-…` keys, Telegram bot tokens, Bitrix webhook codes, and `key:value` secret pairs from every line. Telegram/CRM admin endpoints never echo the token, even in error messages.

**Telegram management (per company), in the panel → Каналы → "Telegram-бот компании":**
- `GET  /api/companies/:id/telegram` — expected URL + current webhook status (no token).
- `POST /api/companies/:id/telegram/set-webhook` — registers `…/webhooks/:slug/telegram` with the company's token + secret.
- `POST /api/companies/:id/telegram/test` — sends a test message to the manager chat.
Buttons: **Сохранить и установить webhook**, **Проверить**, **Отправить тест**, with the result shown inline.

**Admin panel for many companies:** company switcher + Companies grid with search, per-company readiness state (`not_ready / internal_test / pilot_24h / production`) and AI/Channels/CRM/Queue chips, quick jump into each company's settings, tabs (Каналы, AI Контекст, CRM, Лиды, События, AI Lab, Production, Настройки). The selected company is shown in the switcher, the title, and each view's subtitle; admin-lock banner appears until `WEBHOOK_SECRET` is entered.

---

## What is needed for production at 100 companies

- **Real per-company credentials** (OpenAI key, Meta app secret + verify token, WhatsApp/Telegram tokens, Bitrix24 webhook) entered per company.
- **Public HTTPS** endpoint with `PUBLIC_BASE_URL` set to it — required by Meta/Telegram webhooks (localhost is for generic/website tests only).
- **Real secrets**: non-default `WEBHOOK_SECRET` and 32-byte `SECRETS_ENCRYPTION_KEY` (AES-256-GCM), kept out of git.
- **Operator auth (JWT/session)** for a team of operators — currently the admin secret guards the whole panel (RBAC interfaces exist; login is the next step).
- **Postgres tuning**: raise the driver pool (`max: 10`) and add a **jobs retention/prune** routine for long-running traffic.
- **Backups + restore drill** before client traffic (runbook in LOCAL_POSTGRES_PRODUCTION.md).

## Known limits (do not over-promise)

- Single web + single worker process per host; rate limiting is **per-IP, in-process** (not per-company, not shared across nodes). Horizontal scale (multiple web/worker nodes, Redis/BullMQ, managed Postgres, per-company rate limits, observability) is **future scale**, not in this build.
- Full AI answers via an external provider are **1–5s**; only the webhook ACK is guaranteed `<1s`.
- The deterministic fallback AI (no OpenAI key) sells AAA AI services but has no memory beyond the conversation history passed in the OpenAI path.

---

## How to run

```powershell
npm run postgres:local     # migrate + seed + driver check + backend + separate worker on :4310 + smoke
# open http://localhost:4310/ , enter WEBHOOK_SECRET in Настройки to unlock the panel
npm run postgres:stop      # stop only what it started
```

## How to test

```powershell
npm run test:all           # unit + multi-tenant isolation + smoke (memory mode)
npm run postgres:check     # offline driver parity
npm run postgres:check:live # live driver (needs DATABASE_URL + running Postgres)
# baseline load across many companies (stack must be running):
$env:WEBHOOK_SECRET="<secret>"; $env:BASE_URL="http://localhost:4310"
$env:COMPANIES="100"; $env:RATE_LIMIT_MAX="100000"; npm run load:test
```

Multi-tenant test coverage (in `test/multitenant.test.mjs`): company A cannot read B's
leads/events; A's system prompt + knowledge never appear for B; each company resolves
its **own** Telegram token + webhook URL; every queue job carries a `companyId`;
`platformReadiness` handles 100+ companies in one batched, fast pass.

---

## How to onboard a new company

1. **Создать компанию** — sidebar → "+ Новая компания" (name + latin slug). Lands on AI Контекст.
2. **AI Контекст** — fill system prompt + company base + at least one niche/assistant, save.
3. **Каналы / CRM** — enter that company's `openai.apiKey`, channel tokens, and CRM/Telegram credentials (all stored per-company, write-only).
4. **Telegram** (Каналы → "Telegram-бот компании") — paste bot token + manager chat ID + webhook secret → **Сохранить и установить webhook** → **Отправить тест**.
5. **Webhook URLs** — copy this company's `…/webhooks/:slug/{channel}` from Каналы into the provider (Meta/Wazzup/website form). Needs public HTTPS for Meta/Telegram.
6. **AI Lab** — dry-run the company's AI (no real lead) to confirm answers and CRM routing.
7. **Production / Очередь и worker** — confirm the company reaches `pilot_24h` and the queue is draining with no dead-letter.

Each company is fully isolated — repeat for the next tenant without touching the others.
