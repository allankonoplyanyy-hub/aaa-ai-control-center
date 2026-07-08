# First 24h Pilot — Operator Runbook

A step-by-step checklist to take **one real client** live for a 24-hour pilot on the
local Postgres production stack. Follow it top to bottom. Companion docs:
[LOCAL_POSTGRES_PRODUCTION.md](LOCAL_POSTGRES_PRODUCTION.md) (stack details) and
[PILOT_READINESS.md](PILOT_READINESS.md) (the readiness gate).

> Ports: dev/demo = `4300`, **local Postgres production = `4310`**. The pilot runs
> on `4310`.

---

## 0. Environment (env)

| Variable                 | Pilot value                                   | Why |
| ------------------------ | --------------------------------------------- | --- |
| `DATABASE_URL`           | `postgres://postgres:AAA@localhost:5432/aaa`  | Postgres storage. `AAA` is a **local dev** password — replace for anything shared. |
| `STORAGE_MODE`           | `postgres`                                    | durable storage |
| `QUEUE_MODE`             | `postgres`                                    | durable queue |
| `NODE_ENV`               | `production`                                  | honest posture; admin auth enforced |
| `WEBHOOK_SECRET`         | a real secret (not `local-dev-secret`)        | protects `/api/*`; you type this into the panel |
| `SECRETS_ENCRYPTION_KEY` | a real 64-hex key (not the dev default)       | encrypts per-company secrets at rest |
| `WORKER_ENABLED`         | `false` (backend) — worker runs separately    | fast ACK; async processing |

`npm run postgres:local` sets sane local defaults automatically. To use **real**
secrets, export them first:

```powershell
$env:WEBHOOK_SECRET = "<your-real-secret>"
$env:SECRETS_ENCRYPTION_KEY = "<your-64-hex-key>"
npm run postgres:local
```

- [ ] Real `WEBHOOK_SECRET` and `SECRETS_ENCRYPTION_KEY` chosen and kept out of git.

---

## 1. Start the production stack

```powershell
npm run postgres:local
```

Wait for **RESULT: PASS**. It migrates, seeds, validates the driver, starts the
backend + a separate worker on `4310`, runs a webhook smoke, and checks the 24h
gate (admin auth, encryption, durable queue, worker draining).

- [ ] RESULT: PASS, site at http://localhost:4310/
- [ ] Backend PID + Worker PID printed (two processes)

If the port is busy or the password is wrong, see Troubleshooting in
[LOCAL_POSTGRES_PRODUCTION.md](LOCAL_POSTGRES_PRODUCTION.md).

---

## 2. Open the panel and unlock admin

1. Open http://localhost:4310/ in a browser.
2. If you see the amber **"Нужен admin-доступ"** banner, click **Открыть
   Настройки**, paste your `WEBHOOK_SECRET`, and click **Проверить**. Data loads.

- [ ] Banner gone; companies/leads/queue visible.

> In production the panel shows nothing until the secret is entered — that is the
> auth working, not a bug.

---

## 3. Create the client company

Sidebar → **+ Новая компания** → name + slug (latin, used in webhook URLs) →
**Создать**. You land on **AI Контекст** automatically.

- [ ] Company created; it is selected in the switcher.

---

## 4. Fill the AI context

On **AI Контекст**:
- **Системный промт** — how the AI should behave/sell.
- **База компании** — services, prices, process, FAQ (aim for > 120 chars).
- **Ниши** — at least one niche/assistant with keywords + qualifying questions.

Click **Сохранить AI-контекст**. The right-hand preview shows exactly what the AI
receives.

- [ ] Prompt + base + ≥1 niche saved; per-company state reaches `internal_test`/`pilot_24h`
      (see the company card / Production view).

---

## 5. Test the AI (no real lead)

**AI Test Lab** → pick a niche, type a client message (or a scenario chip). It runs
the company's AI **dry-run** — no lead, no usage, no outbound. Try a hot message
with a phone to confirm a lead **preview** and where it would go in CRM.

- [ ] Reply is sensible; **Lead ready = да** for a phone message; CRM preview shows
      the intended target.

To run real OpenAI in the Lab, set the company's `openai.apiKey` (Каналы → OpenAI)
and tick **Live**.

---

## 6. Check the webhook → queue → lead path (real persistence)

With the stack running, send a generic webhook (PowerShell):

```powershell
$body = '{"external_user_id":"pilot-1","user_name":"Test","text":"Меня зовут Тест, телефон +7 701 000 11 22"}'
Invoke-RestMethod -Uri "http://localhost:4310/webhooks/<slug>/generic" -Method Post -Body $body -ContentType "application/json"
# expect: { ok: true, accepted: 1 }
```

Then verify:
- **Очередь** — Production view → **Очередь и worker**: `worker активен`,
  `Готово` increments, `Dead-letter` = 0.
- **Лид** — Лиды view shows the new lead with the phone.
- **События** — Логи view shows `webhook.received` → `inbound.processed` →
  `lead.created`.

- [ ] Webhook accepted · job completed · lead created · events logged · no dead-letter.

---

## 7. Connect the first real channel

On **Каналы**, fill the provider fields for the client's channel:
- **Instagram / WhatsApp (Meta):** app secret + verify token (Настройки → Admin).
- **WhatsApp Cloud / provider (Wazzup etc.):** access token / provider secret.
- **Website / generic:** provider secret header.

Save, then copy the matching URL from **Webhook-адреса этой компании** (shown right
on the Каналы view) into the provider's webhook config.

> ⚠ Instagram/WhatsApp providers require a **public HTTPS** URL. `localhost:4310`
> only works for local website/generic tests. For a real channel you need the stack
> reachable over HTTPS (tunnel or deployed host) and `PUBLIC_BASE_URL` set to it.

- [ ] Channel credentials saved; webhook URL pasted into the provider; provider
      verification (Meta `hub.challenge`) passes.

---

## 8. Connect CRM / Telegram

On **CRM и автоматизации**:
- **Bitrix24** — incoming webhook URL (and optional min lead score).
- **Telegram** — bot token + manager chat id.

Save, then create a hot lead via AI Lab (Live) or a real channel message and confirm
the lead reaches Bitrix24 / the Telegram chat. If a send fails, the job retries and,
after max attempts, appears in **Production → Очередь и worker → Dead-letter** with
the exact error.

- [ ] Lead delivered to CRM/Telegram, **or** CRM consciously left off (leads stay in
      the panel).

---

## 9. Run the 24h test

- [ ] Stack running on `4310` for the full window (backend + worker processes alive).
- [ ] Took a **Postgres backup** first (runbook in
      [LOCAL_POSTGRES_PRODUCTION.md](LOCAL_POSTGRES_PRODUCTION.md)).
- [ ] Periodically check **Production → Очередь и worker**: `worker активен`,
      `Ожидают` not growing, `Dead-letter` = 0.
- [ ] Watch **Лиды** and **Логи** for real conversations.
- [ ] Know how to restart: `npm run postgres:stop ; npm run postgres:local`.

### Optional load sanity check (before client traffic)

```powershell
$env:WEBHOOK_SECRET="<your-real-secret>"; $env:BASE_URL="http://localhost:4310"
$env:COMPANIES="10"; $env:RATE_LIMIT_MAX="100000"
npm run load:test    # expect BASELINE PASS: accepted, drained, no dead-letter
```

### Stop after the pilot

```powershell
npm run postgres:stop
```

- [ ] Backend + worker stopped (only the tracked PIDs); final backup taken.

---

## Quick reference

| Need              | Where |
| ----------------- | ----- |
| Start / stop      | `npm run postgres:local` / `npm run postgres:stop` |
| Queue + errors    | Panel → **Production → Очередь и worker** (or `GET /api/admin/queue`) |
| Global counts     | `GET /api/admin/stats` (admin secret) |
| Per-company state | Panel → **Компании** cards / `GET /api/companies/:id/readiness` |
| Webhook URLs      | Panel → **Каналы → Webhook-адреса** (or **Настройки → Webhook URLs**) |
