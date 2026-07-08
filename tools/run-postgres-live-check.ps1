$ErrorActionPreference = "Stop"

$env:DATABASE_URL = "postgres://aaa:aaa@localhost:5432/aaa"
$env:STORAGE_MODE = "postgres"
$env:QUEUE_MODE = "postgres"
$env:SECRETS_ENCRYPTION_KEY = if ($env:SECRETS_ENCRYPTION_KEY) { $env:SECRETS_ENCRYPTION_KEY } else { "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" }
$env:WEBHOOK_SECRET = if ($env:WEBHOOK_SECRET) { $env:WEBHOOK_SECRET } else { "local-dev-secret" }

Write-Host "[1/7] Checking Docker..." -ForegroundColor Cyan
docker --version
docker compose version

Write-Host "[2/7] Starting Postgres..." -ForegroundColor Cyan
docker compose up -d postgres

Write-Host "[3/7] Waiting for Postgres..." -ForegroundColor Cyan
$ready = $false
for ($i = 1; $i -le 30; $i++) {
  try {
    docker exec aaa-postgres pg_isready -U aaa | Out-Null
    if ($LASTEXITCODE -eq 0) { $ready = $true; break }
  } catch {}
  Start-Sleep -Seconds 2
}
if (-not $ready) { throw "Postgres did not become ready in time." }

Write-Host "[4/7] Running migrations..." -ForegroundColor Cyan
npm.cmd run migrate

Write-Host "[5/7] Seeding default company..." -ForegroundColor Cyan
npm.cmd run seed

Write-Host "[6/7] Importing legacy JSON data..." -ForegroundColor Cyan
npm.cmd run import:json

Write-Host "[7/7] Running driver check + tests..." -ForegroundColor Cyan
node tools\check-postgres-driver.mjs
npm.cmd run test:all

Write-Host "DONE: Postgres live path is green." -ForegroundColor Green
