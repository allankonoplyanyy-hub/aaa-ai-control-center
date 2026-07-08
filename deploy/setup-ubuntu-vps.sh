#!/usr/bin/env bash
set -euo pipefail

# AAA AI Control Center production VPS bootstrap (Ubuntu 22.04/24.04)
# Run as root or with sudo:
#   sudo bash deploy/setup-ubuntu-vps.sh

APP_USER="aaaai"
APP_DIR="/opt/aaa-ai-control-center"
DB_NAME="aaa"
DB_USER="aaa"
NODE_MAJOR="22"

apt-get update
apt-get install -y ca-certificates curl gnupg git ufw nginx postgresql postgresql-contrib

if ! command -v node >/dev/null 2>&1; then
  mkdir -p /etc/apt/keyrings
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_${NODE_MAJOR}.x nodistro main" > /etc/apt/sources.list.d/nodesource.list
  apt-get update
  apt-get install -y nodejs
fi

id -u "$APP_USER" >/dev/null 2>&1 || useradd --system --create-home --shell /bin/bash "$APP_USER"
mkdir -p "$APP_DIR" /var/backups/aaa-ai
chown -R "$APP_USER:$APP_USER" "$APP_DIR" /var/backups/aaa-ai

# Create DB/user if missing. Change password after running this script.
sudo -u postgres psql -tc "SELECT 1 FROM pg_database WHERE datname='${DB_NAME}'" | grep -q 1 || sudo -u postgres createdb "$DB_NAME"
sudo -u postgres psql -tc "SELECT 1 FROM pg_roles WHERE rolname='${DB_USER}'" | grep -q 1 || sudo -u postgres psql -c "CREATE USER ${DB_USER} WITH PASSWORD 'CHANGE_ME_STRONG_PASSWORD';"
sudo -u postgres psql -c "GRANT ALL PRIVILEGES ON DATABASE ${DB_NAME} TO ${DB_USER};"
sudo -u postgres psql -d "$DB_NAME" -c "GRANT ALL ON SCHEMA public TO ${DB_USER};"

ufw allow OpenSSH || true
ufw allow 'Nginx Full' || true
ufw --force enable || true

cat <<INFO

Base server packages installed.

Next steps:
1. Upload project to: ${APP_DIR}
2. Edit .env.production with real secrets and DATABASE_URL.
3. Copy systemd service files from deploy/ to /etc/systemd/system/.
4. Copy nginx config and enable the site.
5. Run migrations and start services.

IMPORTANT: replace DB password CHANGE_ME_STRONG_PASSWORD before production.

INFO
