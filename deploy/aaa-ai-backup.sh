#!/usr/bin/env bash
set -euo pipefail

# Nightly Postgres backup for AAA AI.
# Put into /usr/local/bin/aaa-ai-backup.sh and call from cron/systemd timer.

BACKUP_DIR="/var/backups/aaa-ai"
DB_NAME="aaa"
DB_USER="aaa"
KEEP_DAYS="14"
STAMP="$(date +%Y-%m-%d_%H-%M-%S)"
FILE="${BACKUP_DIR}/aaa_${STAMP}.sql.gz"

mkdir -p "$BACKUP_DIR"
pg_dump -U "$DB_USER" "$DB_NAME" | gzip > "$FILE"
find "$BACKUP_DIR" -type f -name 'aaa_*.sql.gz' -mtime +"$KEEP_DAYS" -delete

echo "Backup created: $FILE"
