# Local PostgreSQL production mode (Windows, no Docker)

A repeatable local "production" workflow: **one command** brings up a PostgreSQL
storage + durable‑queue backend, a **separate worker** process, and runs a quick
end‑to‑end smoke. **One command** stops it cleanly.

```powershell
npm run postgres:local   # migrate + seed + driver check + backend + worker + smoke (keeps running)
npm run postgres:stop    # stop only the backend + worker started above
```

## Ports

To avoid colliding with a dev/demo server, the local Postgres production workflow
uses a **dedicated port**:

| Purpose                         | Port   | URL                       |
| ------------------------------- | ------ | ------------------------- |
| Dev / demo server (`npm start`) | `4300` | http://localhost:4300/    |
| **Local Postgres production**   | `4310` | **http://localhost:4310/**|

`npm run postgres:local` starts the backend + worker on **4310**, so the site is at
**http://localhost:4310/**. Port `4300` is never touched by this workflow. Need a
different port? Pass `-Port`:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tools\run-local-postgres-production.ps1 -Port 4320 -KeepRunning
```

---

## Why PostgreSQL

In `memory` mode (dev/test) state lives in process memory and a durable queue does
not exist — fine for unit tests, wrong for a pilot. Real multi‑company operation
needs:

- **Durable storage** — companies, conversations, leads, events survive restarts.
- **Durable queue** — inbound jobs survive a crash; the worker claims them with
  `FOR UPDATE SKIP LOCKED`, so you can run several workers safely.
- **Secret encryption at rest** — per‑company secrets are AES‑256‑GCM encrypted.
- **A separate worker process** — the web tier ACKs webhooks fast; the worker does
  the slow AI/CRM work asynchronously.

`/api/admin/readiness` reports the three production flags this workflow turns on:
`databaseBacked`, `durableQueue`, `secretEncryption`.

---

## Install PostgreSQL directly (no Docker)

1. Download the EnterpriseDB Windows installer:
   https://www.postgresql.org/download/windows/
2. Install PostgreSQL 14+ (defaults are fine). Remember the **postgres** superuser
   password you set during install. For local dev this guide uses `AAA`.
3. The installer registers a Windows service named like `postgresql-x64-16`. It is
   set to start automatically.
4. (Optional) Add `C:\Program Files\PostgreSQL\<ver>\bin` to `PATH` so `psql` works
   from any terminal.

### Create the `aaa` database

Using `psql` (or pgAdmin → right‑click *Databases* → *Create*):

```powershell
# enter the postgres superuser password when prompted (e.g. AAA)
psql -U postgres -h localhost -c "CREATE DATABASE aaa;"
```

The default connection string used everywhere below:

```
DATABASE_URL = postgres://postgres:AAA@localhost:5432/aaa
```

> `AAA` is a **local‑dev example password only**. Never reuse it on a shared or
> internet‑reachable machine.

### Check the password / connection

```powershell
psql "postgres://postgres:AAA@localhost:5432/aaa" -c "SELECT 1;"
```

If that returns `1`, the URL, password, and database are all correct.

---

## Run local production mode

```powershell
npm run postgres:local
```

This runs `tools/run-local-postgres-production.ps1 -KeepRunning`, which:

1. Confirms PostgreSQL is listening on `localhost:5432`.
2. `npm run migrate` — applies the schema (idempotent).
3. `npm run seed` — creates/refreshes the default company.
4. `node tools/check-postgres-driver.mjs --live` — verifies the driver against the
   live DB.
5. Starts the **backend** (`node src/server.js`) as a separate process.
6. Starts the **worker** (`node src/worker.js`) as a separate process.
7. Waits for `GET /health`.
8. POSTs a test message to `/webhooks/default/generic` (a name + phone).
9. Verifies via the admin API: **job completed**, **lead created**, **events
   created**, and readiness `databaseBacked / durableQueue / secretEncryption = true`.
10. Prints a **PASS/FAIL** summary with backend PID, worker PID, the site URL, and
    the stop command.

### Parameters (all optional)

| Param            | Default                                          | Meaning                                   |
| ---------------- | ------------------------------------------------ | ----------------------------------------- |
| `-DatabaseUrl`   | `postgres://postgres:AAA@localhost:5432/aaa`     | Postgres connection string                |
| `-WebhookSecret` | `local-dev-secret`                               | Admin secret (`x-aaa-secret`) for `/api/*`|
| `-Port`          | `4310`                                           | HTTP port for the backend                 |
| `-SkipTests`     | off                                              | Bring services up, skip the webhook smoke |
| `-KeepRunning`   | off (on via `npm run postgres:local`)            | Leave backend + worker running after smoke|

Run it directly to customize:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tools\run-local-postgres-production.ps1 `
  -DatabaseUrl "postgres://postgres:AAA@localhost:5432/aaa" -Port 4310 -KeepRunning
```

> Without `-KeepRunning` the script stops the backend + worker after the smoke —
> a clean, repeatable verification run that leaves nothing behind.

The encryption key for local runs defaults to a documented dev value. To override:

```powershell
$env:SECRETS_ENCRYPTION_KEY = "<your 64-hex-char key>"
npm run postgres:local
```

---

## Stop the backend / worker

```powershell
npm run postgres:stop
```

This reads `.runtime/local-postgres-production.json` and stops **only** the two
PIDs it recorded — and only if each PID is still a `node` process that started at
the recorded time. It never runs a blanket "kill all node.exe", so other Node apps
are safe.

---

## Other Postgres commands

```powershell
npm run postgres:check        # offline driver parity check (no DB needed)
npm run postgres:check:live   # live driver check (needs DATABASE_URL + running DB)
npm run postgres:migrate      # apply schema only
npm run postgres:seed         # seed default company only
```

`postgres:migrate` and `postgres:seed` read `DATABASE_URL` from the environment:

```powershell
$env:DATABASE_URL = "postgres://postgres:AAA@localhost:5432/aaa"
npm run postgres:migrate
npm run postgres:seed
```

---

## Observability — is the worker alive?

There is no separate monitoring stack. Two admin endpoints give you everything you
need (send the admin secret as `x-aaa-secret`):

```powershell
$h = @{ "x-aaa-secret" = "local-dev-secret" }
# Queue + worker health
Invoke-RestMethod -Uri "http://localhost:4310/api/admin/queue" -Headers $h
# Global counts (companies, leads, messages today) + queue snapshot
Invoke-RestMethod -Uri "http://localhost:4310/api/admin/stats" -Headers $h
```

`/api/admin/queue` returns:

| Field             | Meaning                                                         |
| ----------------- | -------------------------------------------------------------- |
| `stats`           | counts by status: waiting / active / completed / failed / dead_letter |
| `lastProcessedAt` | newest **completed** job time — should advance while traffic flows |
| `oldestWaitingAt` | age of the oldest backlog item — grows if the worker is down   |
| `deadLetterCount` | jobs that exhausted retries (should be `0`)                    |
| `deadLetter`      | recent dead-letter jobs with `lastError` for triage           |
| `recent`          | recent jobs (bound with `?limit=`, max 200)                   |

**Worker is alive** if, while you post webhooks, `stats.waiting` does not keep
growing and `lastProcessedAt` keeps moving. If `waiting` climbs and
`lastProcessedAt` is stale, the worker process is down — check `.runtime/worker.log`
and restart with `npm run postgres:stop ; npm run postgres:local`.

All list endpoints accept `?limit=` and `?offset=` and are bounded by a safe max:

| Endpoint                                   | default | max  |
| ------------------------------------------ | ------- | ---- |
| `/api/companies/:id/leads`                 | 100     | 500  |
| `/api/companies/:id/conversations`         | 100     | 500  |
| `/api/companies/:id/events`                | 200     | 1000 |
| `/api/admin/queue?limit=` (recent)         | 30      | 200  |
| `/api/companies` (returns `total`)         | 1000    | 5000 |

---

## Rate limiting

Inbound traffic (including generic webhooks) passes through an in-process,
per-IP fixed-window limiter. Configure via env:

| Env                    | Default | Notes                                        |
| ---------------------- | ------- | -------------------------------------------- |
| `RATE_LIMIT_ENABLED`   | `true`  | master switch                                |
| `RATE_LIMIT_MAX`       | `60`    | requests per window per IP                   |
| `RATE_LIMIT_WINDOW_MS` | `60000` | window length                                |

`npm run postgres:local` sets `RATE_LIMIT_ENABLED=true` with a high `RATE_LIMIT_MAX`
(2000) so the smoke passes while the limiter is genuinely active. For a load test
from one IP, raise `RATE_LIMIT_MAX` or set `RATE_LIMIT_ENABLED=false` for that run.

> Single-instance limiter. For multiple web nodes, rate-limit at the reverse proxy
> or move the bucket store to Redis (future scale).

---

## 100 companies baseline (load test)

`tools/load-test-webhooks.mjs` drives a **running** stack over HTTP. Start the
production stack first (`npm run postgres:local`), then:

```powershell
$env:WEBHOOK_SECRET = "local-dev-secret"
$env:BASE_URL = "http://localhost:4310"
$env:COMPANIES = "100"; $env:USERS_PER_COMPANY = "10"; $env:MESSAGES_PER_USER = "2"
$env:RATE_LIMIT_MAX = "100000"   # the limiter is per-IP; raise it for one-IP load
npm run load:test
```

It ensures N companies exist, sends `COMPANIES × USERS_PER_COMPANY ×
MESSAGES_PER_USER` webhooks (with a `DUP_RATE` of duplicates), waits for the queue
to drain (`DRAIN_SECONDS`, default 60), and prints a **Baseline summary**:
companies, messages sent, accepted, duplicate skips, failed, completed jobs,
dead-letter, leads created, whether the queue drained, duration, and approximate
throughput. Exit code `0` = `BASELINE PASS` (no failures, no dead-letter, drained).

Start small (5–10 companies) to confirm the pipeline, then scale up. Throughput
depends on your machine and the Postgres pool size (`max: 10` in the driver).

---

## Backup / restore runbook (local Postgres)

`pg_dump` / `pg_restore` ship with the PostgreSQL install
(`C:\Program Files\PostgreSQL\<ver>\bin`). Set `PGPASSWORD` for the session so you
are not prompted (do not hard-code it in scripts):

```powershell
$env:PGPASSWORD = "AAA"   # local dev password only

# --- Backup (custom format, compressed) — do this BEFORE the pilot ---
pg_dump -U postgres -h localhost -p 5432 -d aaa -F c -f aaa_backup.dump

# (or a plain SQL backup, human-readable)
pg_dump -U postgres -h localhost -p 5432 -d aaa -f aaa_backup.sql
```

**What to back up before a pilot:** the whole `aaa` database (companies,
per-company settings/secrets, knowledge, conversations, leads, events, jobs). The
encrypted secrets are only readable with the same `SECRETS_ENCRYPTION_KEY`, so
**back up that key separately and securely** — without it the restored secrets
cannot be decrypted.

```powershell
# --- Restore into a fresh database and verify ---
psql -U postgres -h localhost -c "CREATE DATABASE aaa_restore;"
pg_restore -U postgres -h localhost -d aaa_restore aaa_backup.dump
# (for the .sql form:  psql -U postgres -h localhost -d aaa_restore -f aaa_backup.sql)

# Verify row counts look right
psql -U postgres -h localhost -d aaa_restore -c "SELECT
  (SELECT count(*) FROM companies) AS companies,
  (SELECT count(*) FROM leads)     AS leads,
  (SELECT count(*) FROM jobs)      AS jobs;"
```

To validate a restore end-to-end, point the stack at the restored DB and run the
smoke:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tools\run-local-postgres-production.ps1 `
  -DatabaseUrl "postgres://postgres:AAA@localhost:5432/aaa_restore" -Port 4320
```

A green RESULT: PASS against `aaa_restore` proves the backup is usable. Drop the
scratch DB afterwards: `psql -U postgres -h localhost -c "DROP DATABASE aaa_restore;"`.

---

## What counts as a PASS

`npm run postgres:local` prints **RESULT: PASS** only when all of these hold:

- PostgreSQL reachable; migrate + seed succeeded.
- `check-postgres-driver.mjs --live` passed (full contract + live ping).
- Backend answered `GET /health` with `status: ok`.
- The generic webhook was accepted (`accepted >= 1`).
- A queue job **completed** and there are **no dead‑letter** jobs.
- At least one **lead** was created for the default company.
- At least one **event** was created.
- Readiness `databaseBacked = true`, `durableQueue = true`, `secretEncryption = true`.
- **24h pilot gate:** the admin API returns `401` without a secret (auth enforced),
  the worker is draining (`lastProcessedAt` set, `deadLetterCount = 0`), and the
  rate limiter is enabled.

Any failed check lists the reason and exits non‑zero (RESULT: FAIL).

---

## Troubleshooting

### Port already in use
The script aborts up front with `Port 4310 is already in use (PID ...)` (it checks
before starting, so it never tests someone else's server by mistake).

```powershell
# find what holds the production port (4310)
Get-NetTCPConnection -LocalPort 4310 | Select-Object OwningProcess
# stop a previous run cleanly first
npm run postgres:stop
# or run on a different port
powershell -NoProfile -ExecutionPolicy Bypass -File tools\run-local-postgres-production.ps1 -Port 4320 -KeepRunning
```

> Port `4300` is left for the dev/demo server (`npm start`). The production
> workflow defaults to `4310` and never touches `4300`.

### Wrong password
Migration fails with `password authentication failed for user "postgres"`.
Verify the password and re‑run with the correct URL:

```powershell
psql "postgres://postgres:<password>@localhost:5432/aaa" -c "SELECT 1;"
powershell -NoProfile -ExecutionPolicy Bypass -File tools\run-local-postgres-production.ps1 `
  -DatabaseUrl "postgres://postgres:<password>@localhost:5432/aaa" -KeepRunning
```

### PostgreSQL service stopped
Step 1 fails with `PostgreSQL is not reachable on localhost:5432`.

```powershell
Get-Service postgresql*            # see status
Start-Service postgresql-x64-16    # adjust the name to your version
```

Then re‑run `npm run postgres:local`.

### `pg` package missing
`check-postgres-driver` reports `'pg' package not importable`.

```powershell
npm install pg
```

### Logs
Process output is in `.runtime/backend.log`, `.runtime/backend.log.err`,
`.runtime/worker.log`, `.runtime/worker.log.err`. The `.runtime/` directory is
git‑ignored and contains PIDs + logs only — **no secrets**.

---

## Before the 24h pilot

1. Run `npm run postgres:local` and confirm **RESULT: PASS**.
2. Run `npm run test:all` (memory‑mode unit + smoke must stay green).
3. Set a **real** `SECRETS_ENCRYPTION_KEY` (not the dev default) and a real
   `WEBHOOK_SECRET`; keep them out of git.
4. Configure at least one company's AI context (system prompt + base/niche) and an
   assistant so per‑company readiness reaches `pilot_24h`.
5. Decide CRM/Telegram per company (configure, or intentionally leave leads in the
   panel).
6. Plan a Postgres backup + restore check before going live.
