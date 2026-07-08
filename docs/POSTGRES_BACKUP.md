# Postgres backup & restore

Simple local backup/restore for the AAA AI database, with retention. Backups go to
`.backups/` (git-ignored). Uses `pg_dump` / `psql` from the PostgreSQL install — no
extra dependencies.

## Backup

```powershell
npm run postgres:backup
# or with options:
powershell -NoProfile -ExecutionPolicy Bypass -File tools\backup-postgres.ps1 -Keep 20
```

- Writes `.backups/aaa-backup-YYYY-MM-DD-HH-mm.sql` (plain SQL).
- **Retention:** keeps the most recent `-Keep` files (default **10**), prunes older.
- Reads `DATABASE_URL` from env, else defaults to the local
  `postgres://postgres:AAA@localhost:5432/aaa`.
- The password is taken from the connection string and passed to `pg_dump` via a
  transient `PGPASSWORD` (never written to a file).

### What to back up before a pilot

The whole `aaa` database — companies, per-company settings/secrets, knowledge,
conversations, leads, events, jobs.

> **Secrets in the dump are ENCRYPTED at rest** (AES-256-GCM) and are only decryptable
> with the same `SECRETS_ENCRYPTION_KEY`. Therefore:
> - keep `SECRETS_ENCRYPTION_KEY` backed up **separately and securely** (a vault / your
>   secret manager) — without it, restored secrets can't be decrypted;
> - protect the `.backups/` folder (it still contains all customer data).

## Restore (destructive — asks for confirmation)

```powershell
npm run postgres:restore
# restores the NEWEST file in .backups/ after you type RESTORE to confirm.

# explicit file / non-interactive:
powershell -NoProfile -ExecutionPolicy Bypass -File tools\restore-postgres.ps1 `
  -File .backups\aaa-backup-2026-06-25-12-00.sql -Force
```

- Runs the dump through `psql` with `ON_ERROR_STOP=1` against the target DB.
- **Overwrites current data.** Without `-Force` it prompts and only proceeds if you
  type `RESTORE`.

### Verify a restore safely (recommended drill)

Restore into a scratch database and run the smoke against it, so you never risk the
live DB:

```powershell
$env:PGPASSWORD="AAA"
psql -U postgres -h localhost -c "CREATE DATABASE aaa_restore;"
powershell -NoProfile -ExecutionPolicy Bypass -File tools\restore-postgres.ps1 `
  -DatabaseUrl "postgres://postgres:AAA@localhost:5432/aaa_restore" -Force
# point the stack at the restored DB and smoke it:
powershell -NoProfile -ExecutionPolicy Bypass -File tools\run-local-postgres-production.ps1 `
  -DatabaseUrl "postgres://postgres:AAA@localhost:5432/aaa_restore" -Port 4320
psql -U postgres -h localhost -c "DROP DATABASE aaa_restore;"
```

A green `RESULT: PASS` against the scratch DB proves the backup is usable.

## Scheduling (production)

The npm script is manual. For automated backups, run `tools\backup-postgres.ps1` from
**Windows Task Scheduler** (or `cron`/systemd timer on Linux with an equivalent
`pg_dump` command), and copy `.backups/` off-box (S3, another disk). Keep the
encryption key out of the same location as the dumps.

## Troubleshooting

- **`pg_dump not found`** → add `C:\Program Files\PostgreSQL\<ver>\bin` to PATH.
- **auth failed** → check the password in `DATABASE_URL`.
- **restore errors** → it stops on the first error (`ON_ERROR_STOP`); restore into a
  fresh/empty database for a clean result.


## Freshness monitoring + data retention (Phase 7)

- `GET /api/admin/production-check` проверяет `backup_present` (required) и
  `backup_fresh` — последний бэкап моложе 7 дней (warning).
- Алиасы: `npm run backup:postgres` / `npm run restore:postgres`.
- Чистка старых операционных данных: `npm run retention:cleanup` (dry-run;
  `--yes` для выполнения). События 90 дней, завершённые job'ы 30 дней; audit
  logs и данные клиентов не трогаются. Подробнее: docs/DATA_SAFETY.md.
