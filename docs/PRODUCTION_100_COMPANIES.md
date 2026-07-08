# Production deployment — AAA AI Control Center for 100 companies

This document covers running the multi-tenant platform (v3) for the first ~100
client companies on a single VPS, with a clear path to scale out.

## Architecture in one picture

```
Provider (IG/WA/site)
      │  POST /webhooks/:companySlug/:channel
      ▼
[ Web server ]  verify → resolve company → store message (idempotent) → enqueue → 200 OK   (fast, no AI wait)
      │                                                         │
      │ (Postgres)                                              ▼
      └───────────────────────────────────────────────► [ jobs table ]
                                                                │  FOR UPDATE SKIP LOCKED
                                                                ▼
                                              [ Worker process(es) ]  load company ctx → AI → lead → CRM/TG → reply
                                                                │
                                                                ▼
                                              leads / messages / events / usage  (per company_id)
```

Storage and queue are behind driver interfaces:
- **Storage**: `STORAGE_MODE=postgres` (prod) or `memory` (dev/test).
- **Queue**: `QUEUE_MODE=postgres` (durable, recommended) or `memory` (dev) or `redis` (BullMQ, future).

### Why Postgres-backed queue instead of Redis/BullMQ
For the first 100 companies the message volume is modest and **one datastore to
run, back up and monitor** is a big operational win. The `jobs` table uses
`SELECT … FOR UPDATE SKIP LOCKED` for safe concurrent claiming, plus attempts,
backoff `run_at`, and a `dead_letter` status. Move to Redis + BullMQ when you need
very high throughput, delayed/cron jobs at scale, or many worker nodes — the
`enqueue`/`claim` interface stays the same.

## Recommended VPS (first 100 companies)

- **4 vCPU / 8 GB RAM / 80 GB SSD** (e.g. Hetzner CPX31 / DO 8GB).
- Postgres 14+ on the same box to start (move to managed Postgres when leads matter).
- Processes (pm2 or systemd): 1× web server, 1–2× worker.
- Reverse proxy (Caddy/Nginx) with TLS; HTTPS is required for Meta webhooks.

Scale path: split DB to managed Postgres → add worker nodes → switch queue to Redis/BullMQ.

## 1. Postgres setup

```bash
sudo apt install postgresql
sudo -u postgres psql -c "CREATE DATABASE aaa;"
sudo -u postgres psql -c "CREATE USER aaa WITH PASSWORD 'strong-password';"
sudo -u postgres psql -c "GRANT ALL PRIVILEGES ON DATABASE aaa TO aaa;"
```

## 2. Install + env

```bash
npm install            # installs pg (optionalDependency) for production
cp .env.example .env    # then edit
```

Required env (see `.env.example`):

```env
APP_BASE_URL=https://panel.example.com
STORAGE_MODE=postgres
QUEUE_MODE=postgres
DATABASE_URL=postgres://aaa:strong-password@localhost:5432/aaa
WORKER_ENABLED=true
WORKER_CONCURRENCY=5
WEBHOOK_SECRET=<long-random>          # protects admin/company APIs
SECRETS_ENCRYPTION_KEY=<32-byte hex>  # openssl rand -hex 32
NODE_ENV=production
```

## 3. Migrate + seed + import

```bash
npm run migrate        # applies src/db/schema.sql (idempotent)
npm run seed           # creates the "default" company from legacy knowledge files
npm run import:json    # imports data/leads.json, conversations, events into "default"
```

## 4. Run

```bash
# web (terminates webhooks fast, serves the panel + APIs)
NODE_ENV=production npm start

# worker — SEPARATE process; scale by running more
NODE_ENV=production npm run worker
```

In production the web server does **not** run an in-process worker (that only
happens in `development`), so you must run `npm run worker` separately. Run 1–2
to start; add more as volume grows (they claim jobs safely).

## 5. Redis (only if/when you switch QUEUE_MODE=redis)

Not required for the Postgres queue. When needed: install Redis, set `REDIS_URL`,
implement the BullMQ driver behind the existing queue interface (`enqueueJob` /
`claimJob` in the repositories), and set `QUEUE_MODE=redis`.

## Webhook URLs (per company)

Each company has its own URLs built from its slug:

```
POST {APP_BASE_URL}/webhooks/{slug}/instagram
POST {APP_BASE_URL}/webhooks/{slug}/whatsapp
POST {APP_BASE_URL}/webhooks/{slug}/generic     # website widget
```

Configure these in each provider. Per-company Meta App Secret / provider secret
is set in that company's settings (stored encrypted).

## Backup strategy

- **Postgres**: nightly `pg_dump` + WAL archiving (or managed-DB PITR). Test restore monthly.
- **Secrets**: `SECRETS_ENCRYPTION_KEY` lives only in env / a secrets manager —
  back it up separately and securely; losing it makes encrypted secrets unrecoverable.
- Keep the last 7 daily + 4 weekly dumps off-box.

## Monitoring checklist

Poll `GET /api/admin/readiness` and `GET /api/admin/queue` (admin-auth):

- `storage.connected` is true.
- `queue.stats.dead_letter` is 0 (alert if it grows).
- `queue.stats.waiting` is not growing unbounded (worker keeping up).
- `worker` process alive (pm2/systemd healthcheck).
- `missing.openai/channel/crm` — companies not finished onboarding.
- `readyForProduction` flags all true (databaseBacked, durableQueue, secretEncryption).
- Disk/connection counts on Postgres.

## Before onboarding real clients — watch list

1. `STORAGE_MODE=postgres` and `QUEUE_MODE=postgres` (readiness flags green).
2. `SECRETS_ENCRYPTION_KEY` set (secretEncryption=true).
3. `WEBHOOK_SECRET` set (admin APIs protected) — and replace with real JWT/session auth (next step).
4. At least one worker process running and draining the queue.
5. HTTPS + Meta signature verification per company (Meta App Secret set).
6. Backups configured and a restore tested.
7. Per-company OpenAI key + channel + CRM configured (no `missing.*` for live companies).
8. Rate limiting tuned for real provider traffic.

## Frontend: company switcher

The panel has a **company switcher** (sidebar): list/create/select companies, each
with status + plan. All company-scoped views (AI Context, Channels, CRM, Leads,
Logs, dashboard readiness) read/write the **selected** company via the v2 API
(`/api/companies/:id/...`). Global server settings (admin / verify token / custom
connections) stay on the global `/api/settings`. Secrets are write-only.

## Postgres driver validation

The Postgres driver implements the full 45-method repository contract (parity with
the memory driver) and loads with real `pg`. It was wiring-validated offline
(`node tools/check-postgres-driver.mjs`). Run it against a live DB before clients:

```bash
docker compose up -d
DATABASE_URL=postgres://aaa:aaa@localhost:5432/aaa npm run migrate
DATABASE_URL=postgres://aaa:aaa@localhost:5432/aaa STORAGE_MODE=postgres npm run seed
```

## Known remaining work

- Real per-company outbound sends (OpenAI with the company key, Bitrix24, Telegram,
  provider reply) — currently recorded as queued events; wire the HTTP calls using
  the per-company runtime config.
- JWT/session login (RBAC access-check interfaces exist; APIs guarded by admin secret).
- AI Lab still tests the global demo brain (sandbox); a per-company dry-run endpoint
  that doesn't persist test leads is the follow-up.
- BullMQ/Redis queue driver (interface ready).
- Live-DB run of the Postgres path (one command above; needs Docker/Postgres).
