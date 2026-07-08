# Next Step: Live Postgres Test for 100 Companies

Current status:
- v3 multi-tenant memory-mode tests are green.
- Postgres driver contract is valid offline.
- Docker is not installed or not available in PATH on this machine right now.

Why this step is first:
Before wiring real OpenAI/Bitrix24/Telegram per company, we must prove the production storage path works on a real database. Otherwise outbound integrations may work in demo mode but fail under real multi-company load.

## Install first
Install Docker Desktop for Windows, then restart PowerShell/Codex:
https://www.docker.com/products/docker-desktop/

After install, verify:

```powershell
docker --version
docker compose version
```

## One-command project check
From project folder:

```powershell
powershell -ExecutionPolicy Bypass -File tools\run-postgres-live-check.ps1
```

## What the script does
1. Starts Postgres from `docker-compose.yml`.
2. Waits until Postgres accepts connections.
3. Runs `npm run migrate` with `STORAGE_MODE=postgres` and `QUEUE_MODE=postgres`.
4. Runs `npm run seed`.
5. Runs `npm run import:json`.
6. Runs `node tools/check-postgres-driver.mjs`.
7. Runs `npm.cmd run test:all`.

## If this passes
Then the next work item is real per-company outbound:
- OpenAI with company-specific key/config;
- Bitrix24 per company;
- Telegram per company;
- channel reply per company;
- AI Lab dry-run endpoint for selected company.

## If this fails
Fix Postgres repository/schema/migration first. Do not start real outbound integrations until live DB path is green.
