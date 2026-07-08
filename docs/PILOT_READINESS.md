# AAA AI — Pilot Readiness (honest)

## Does the platform handle 100 companies?

**As an operator panel — yes.** The UI is used by a handful of operators, not by
millions of end users.

**As a message backend — yes for ~100 companies, but only with the production path:**
- `STORAGE_MODE=postgres` (not JSON files);
- `QUEUE_MODE=postgres` (durable queue) — or Redis/BullMQ;
- a separate worker process (`npm run worker`);
- per-company isolated settings/data (already implemented);
- fast webhook ACK + async outbound (already implemented);
- a real load test on the target VPS;
- correctly sized server.

Run live: `docker compose up -d` → `npm run migrate` → start web + worker with
`STORAGE_MODE=postgres QUEUE_MODE=postgres`.

## AI response speed — the honest target

| What | Target |
|------|--------|
| Webhook ACK (provider gets 200) | **< 1s** (guaranteed — store + enqueue, no AI wait) |
| Cached/demo/local routing | < 1s |
| Full AI answer via OpenAI/provider | **1–5s** (model/provider dependent) |

We do **not** promise every full AI answer under 1 second through an external
provider. For human-like UX use typing indicators / slightly delayed async sends.
This distinction is shown in the **Production** screen and `/api/admin/readiness`.

## Three readiness tiers (shown in the Production screen)

Statuses: `ready` · `needs live test` · `missing` · `future scale`.

1. **Local pilot (today)** — app running, company isolation, queue/worker visible,
   AI Lab dry-run, per-company config, write-only secrets, async outbound, no
   dead-letter. → mostly `ready`.
2. **100 companies** — Postgres, durable queue, separate worker, secret encryption,
   admin auth, JWT login, per-company webhook signatures, load test, backups.
   → `needs live test` / `missing` until run on real infra.
3. **Millions of requests (future scale)** — load balancer, multiple web/worker
   nodes, Redis/BullMQ, managed Postgres + pooling, caching, per-company rate
   limits, observability, provider limits. → `future scale`.

## Per-company Pilot Mode

`GET /api/companies/:id/readiness` returns a state:
- **not_ready** — no AI context;
- **internal_test** — AI context exists (test in AI Lab / demo webhook);
- **pilot_24h** — AI context + healthy queue (demo webhook always available, CRM can
  be intentionally disabled — leads stay in the panel);
- **production** — pilot + live channel secrets + Postgres + durable queue + encryption.

## 24h Pilot Gate

Most of the gate is **automated** by `npm run postgres:local` (see
`docs/LOCAL_POSTGRES_PRODUCTION.md`). It prints `RESULT: PASS` only when every
item below holds. A few items are **manual** (one-time, ops).

**Automated (the script asserts these):**
- [x] PostgreSQL connected (`databaseBacked=true`)
- [x] Durable queue active (`durableQueue=true`)
- [x] Backend `/health` ok
- [x] Worker draining the queue (`lastProcessedAt` set, advancing)
- [x] No dead-letter jobs (`deadLetterCount=0`)
- [x] Generic webhook accepted
- [x] Job completed
- [x] Lead created
- [x] Events created
- [x] Secrets encryption enabled (`secretEncryption=true`)
- [x] Admin secret enforced (admin API returns `401` without it)
- [x] Rate limiter enabled (high cap for the smoke; tune per env)

**Manual (do once before the pilot):**
- [ ] Set a **real** `SECRETS_ENCRYPTION_KEY` and `WEBHOOK_SECRET` (not the dev
      defaults), kept out of git.
- [ ] Fill at least one company's AI context (prompt + base/niche + assistant) so
      its per-company state reaches `pilot_24h`.
- [ ] Decide CRM/Telegram per company (configure, or consciously leave leads in the
      panel).
- [ ] Take a Postgres **backup** and verify a **restore** (runbook in
      `docs/LOCAL_POSTGRES_PRODUCTION.md`).
- [ ] Know how to **restart** (`npm run postgres:stop ; npm run postgres:local`) and
      **stop** (`npm run postgres:stop`).
- [ ] Run a small **baseline load test** (`npm run load:test`) and confirm
      `BASELINE PASS`.

## AI Test Lab is dry-run by default

`POST /api/companies/:id/ai-lab` runs the company's AI **without persisting**
anything — no lead, no message, no usage, no outbound. It returns the reply, the
contract, a lead preview, and a "what would be sent to CRM" preview. Tick **Live**
to use the company's real OpenAI key (still no persistence). This makes the Lab safe
for sales demos and 24h pilots.

## What is NOT done yet (honest)

- JWT/session operator login (RBAC interfaces exist; APIs guarded by admin secret).
- Real outbound sends are wired (Bitrix24/Telegram/channel) but need live
  credentials + a live test before client traffic.
- Postgres path validated offline only — needs one live `migrate` + smoke run.
- BullMQ/Redis driver (interface ready), multi-node scale, caching, observability.
