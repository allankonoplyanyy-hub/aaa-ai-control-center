<#
.SYNOPSIS
  One command to bring up + verify a LOCAL PostgreSQL production-mode stack on
  Windows (no Docker): migrate -> seed -> driver check -> backend -> worker ->
  /health -> webhook smoke -> readiness check.

.DESCRIPTION
  Starts the backend and a SEPARATE worker process in postgres storage + durable
  queue mode, then runs a quick end-to-end smoke (generic webhook -> job ->
  lead -> events) and prints a clear PASS/FAIL summary with PIDs and stop hints.

  Defaults are LOCAL DEV values only. The password "AAA" and the dev encryption
  key are examples for a local machine — never reuse them in a real deployment.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File tools\run-local-postgres-production.ps1 -KeepRunning
  # bring up, smoke, and leave backend+worker running (pilot workflow)

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File tools\run-local-postgres-production.ps1
  # bring up, smoke, then stop everything (repeatable verification run)
#>
[CmdletBinding()]
param(
  [string] $DatabaseUrl   = "postgres://postgres:AAA@localhost:5432/aaa",
  [string] $WebhookSecret = "local-dev-secret",
  [int]    $Port          = 4310,
  [string] $PublicBaseUrl = "",
  [switch] $SkipTests,     # skip the webhook smoke + API verification (just bring up)
  [switch] $KeepRunning    # leave backend + worker running after a successful smoke
)

$ErrorActionPreference = "Stop"
$repoRoot   = Split-Path -Parent $PSScriptRoot
$runtimeDir = Join-Path $repoRoot ".runtime"
$pidFile    = Join-Path $runtimeDir "local-postgres-production.json"
$backendLog = Join-Path $runtimeDir "backend.log"
$workerLog  = Join-Path $runtimeDir "worker.log"

# Local-dev encryption key (32 bytes hex). Example value for local testing only.
# Override via $env:SECRETS_ENCRYPTION_KEY before running for anything real.
$DevEncryptionKey = if ($env:SECRETS_ENCRYPTION_KEY) { $env:SECRETS_ENCRYPTION_KEY } `
  else { "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" }

New-Item -ItemType Directory -Force -Path $runtimeDir | Out-Null

function Write-Step($n, $msg) { Write-Host "[$n] $msg" -ForegroundColor Cyan }
function Write-Ok($msg)       { Write-Host "    OK  $msg" -ForegroundColor Green }
function Write-Bad($msg)      { Write-Host "    !!  $msg" -ForegroundColor Red }

# Redact the password when echoing the connection string.
function Redact-Url($u) { return ($u -replace '://([^:]+):[^@]+@', '://$1:***@') }

function Print-Summary {
  param($Pass, $Base, $Backend, $Worker, $PidFile, $Failures = @(), [switch]$Running)
  Write-Host ""
  Write-Host "============================================================" -ForegroundColor DarkGray
  if ($Pass) { Write-Host "  RESULT: PASS" -ForegroundColor Green }
  else       { Write-Host "  RESULT: FAIL" -ForegroundColor Red }
  Write-Host "============================================================" -ForegroundColor DarkGray
  Write-Host "  Site URL    : $Base"
  Write-Host "  Backend PID : $Backend"
  Write-Host "  Worker PID  : $Worker"
  if ($Failures -and $Failures.Count -gt 0) {
    Write-Host "  Failures:" -ForegroundColor Red
    foreach ($f in $Failures) { Write-Host "    - $f" -ForegroundColor Red }
  }
  if ($Running) {
    Write-Host ""
    Write-Host "  Services are RUNNING. To stop them:" -ForegroundColor Yellow
    Write-Host "    npm run postgres:stop" -ForegroundColor Yellow
    Write-Host "    (or) powershell -NoProfile -ExecutionPolicy Bypass -File tools\stop-local-postgres-production.ps1"
    Write-Host "  To restart: npm run postgres:stop ; npm run postgres:local" -ForegroundColor Yellow
    Write-Host "  PID file: $PidFile"
  }
  Write-Host ""
}

$startedProcs = @()
function Stop-Started {
  foreach ($p in $startedProcs) {
    try {
      $proc = Get-Process -Id $p.Id -ErrorAction SilentlyContinue
      if ($proc -and $proc.ProcessName -eq "node") { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
    } catch {}
  }
}

# ---------------------------------------------------------------------------
# 0) Parse DB URL + environment
# ---------------------------------------------------------------------------
Write-Host ""
Write-Host "=== AAA AI — Local PostgreSQL production workflow ===" -ForegroundColor Magenta
Write-Host "DATABASE_URL : $(Redact-Url $DatabaseUrl)"
Write-Host "Port         : $Port"
Write-Host "Mode         : storage=postgres queue=postgres NODE_ENV=production"
Write-Host ""

$uri = $null
try { $uri = [System.Uri]($DatabaseUrl -replace '^postgres', 'http') } catch {
  Write-Bad "Could not parse DatabaseUrl. Expected postgres://user:pass@host:port/db"; exit 1
}
$pgHost = $uri.Host
$pgPort = if ($uri.Port -gt 0) { $uri.Port } else { 5432 }

# Backend + worker share these. WORKER_ENABLED=false keeps the backend from
# spawning an in-process worker (production env already prevents it; explicit here).
$env:DATABASE_URL            = $DatabaseUrl
$env:STORAGE_MODE            = "postgres"
$env:QUEUE_MODE              = "postgres"
$env:NODE_ENV                = "production"
$env:WORKER_ENABLED          = "false"
$env:WEBHOOK_SECRET          = $WebhookSecret
$env:SECRETS_ENCRYPTION_KEY  = $DevEncryptionKey
$env:PORT                    = "$Port"
$env:PUBLIC_BASE_URL         = if ($PublicBaseUrl) { $PublicBaseUrl.TrimEnd("/") } else { "http://localhost:$Port" }
# Keep the rate limiter ENABLED (honest production posture) but with a high cap so
# the handful of smoke requests pass. For a load test, lower it or disable via env.
$env:RATE_LIMIT_ENABLED      = "true"
$env:RATE_LIMIT_MAX          = "2000"
$env:RATE_LIMIT_WINDOW_MS    = "60000"

# ---------------------------------------------------------------------------
# 1) PostgreSQL reachable?
# ---------------------------------------------------------------------------
Write-Step 1 "Checking PostgreSQL is listening on ${pgHost}:${pgPort} ..."
$tcp = New-Object System.Net.Sockets.TcpClient
try {
  $iar = $tcp.BeginConnect($pgHost, $pgPort, $null, $null)
  if (-not $iar.AsyncWaitHandle.WaitOne(3000)) { throw "timeout" }
  $tcp.EndConnect($iar)
  Write-Ok "Port ${pgHost}:${pgPort} is open."
} catch {
  Write-Bad "PostgreSQL is not reachable on ${pgHost}:${pgPort}."
  Write-Host "    Start it (Services -> postgresql-x64-*), or check host/port." -ForegroundColor Yellow
  Write-Host "    See docs/LOCAL_POSTGRES_PRODUCTION.md (PostgreSQL service stopped)." -ForegroundColor Yellow
  exit 1
} finally { $tcp.Close() }

# ---------------------------------------------------------------------------
# 1b) Port must be free before we do any heavier work. We re-check later too,
#     just before backend start, to avoid a race with another process.
# ---------------------------------------------------------------------------
$listening = $null
try { $listening = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue } catch {}
if ($listening) {
  $ownerPid = ($listening | Select-Object -First 1).OwningProcess
  Write-Bad "Port $Port is already in use (PID $ownerPid) - backend would not bind."
  Write-Host "    Stop a previous run:  npm run postgres:stop" -ForegroundColor Yellow
  Write-Host "    Or pick another port: -Port 4320" -ForegroundColor Yellow
  exit 1
}
Write-Ok "Port $Port is free."

# ---------------------------------------------------------------------------
# 2) Migrate
# ---------------------------------------------------------------------------
Write-Step 2 "Applying schema (npm run migrate) ..."
Push-Location $repoRoot
try {
  npm.cmd run migrate
  if ($LASTEXITCODE -ne 0) { Write-Bad "Migration failed (check DB name / password)."; Pop-Location; exit 1 }
  Write-Ok "Schema applied."

  # -------------------------------------------------------------------------
  # 3) Seed default company
  # -------------------------------------------------------------------------
  Write-Step 3 "Seeding default company (npm run seed) ..."
  npm.cmd run seed
  if ($LASTEXITCODE -ne 0) { Write-Bad "Seed failed."; Pop-Location; exit 1 }
  Write-Ok "Default company ready."

  # -------------------------------------------------------------------------
  # 4) Postgres driver live check
  # -------------------------------------------------------------------------
  Write-Step 4 "Validating Postgres driver against live DB (--live) ..."
  node tools/check-postgres-driver.mjs --live
  if ($LASTEXITCODE -ne 0) { Write-Bad "Driver live check failed."; Pop-Location; exit 1 }
  Write-Ok "Driver live check passed."
} finally {
  Pop-Location
}

# ---------------------------------------------------------------------------
# 4b) Port must be free — otherwise our backend can't bind and /health would
#     falsely pass against whatever already owns the port.
# ---------------------------------------------------------------------------
# Get-NetTCPConnection detects any listener on the port regardless of bind
# address (IPv4/IPv6/dual-stack) — a TcpListener on loopback misses Node's `::`
# bind on Windows, so use this instead.
$listening = $null
try { $listening = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue } catch {}
if ($listening) {
  $ownerPid = ($listening | Select-Object -First 1).OwningProcess
  Write-Bad "Port $Port is already in use (PID $ownerPid) - backend would not bind."
  Write-Host "    Stop a previous run:  npm run postgres:stop" -ForegroundColor Yellow
  Write-Host "    Or pick another port: -Port 4320" -ForegroundColor Yellow
  exit 1
}

# ---------------------------------------------------------------------------
# 5) Start backend (separate process)
# ---------------------------------------------------------------------------
Write-Step 5 "Starting backend process (node src/server.js) ..."
$backend = Start-Process -FilePath "node" -ArgumentList "src/server.js" `
  -WorkingDirectory $repoRoot -PassThru -WindowStyle Hidden `
  -RedirectStandardOutput $backendLog -RedirectStandardError "$backendLog.err"
$startedProcs += $backend
Write-Ok "Backend PID $($backend.Id) (logs: .runtime/backend.log)"

# ---------------------------------------------------------------------------
# 6) Start worker (separate process)
# ---------------------------------------------------------------------------
Write-Step 6 "Starting worker process (node src/worker.js) ..."
$worker = Start-Process -FilePath "node" -ArgumentList "src/worker.js" `
  -WorkingDirectory $repoRoot -PassThru -WindowStyle Hidden `
  -RedirectStandardOutput $workerLog -RedirectStandardError "$workerLog.err"
$startedProcs += $worker
Write-Ok "Worker PID $($worker.Id) (logs: .runtime/worker.log)"

# Persist PIDs immediately so the stop script can clean up even if we crash later.
$pidData = [ordered]@{
  startedAt   = (Get-Date).ToString("o")
  port        = $Port
  url         = "http://localhost:$Port"
  backendPid  = $backend.Id
  backendStart= $backend.StartTime.Ticks
  workerPid   = $worker.Id
  workerStart = $worker.StartTime.Ticks
}
$pidData | ConvertTo-Json | Set-Content -Path $pidFile -Encoding UTF8

# ---------------------------------------------------------------------------
# 7) Wait for /health
# ---------------------------------------------------------------------------
$base = "http://localhost:$Port"
Write-Step 7 "Waiting for $base/health ..."
$healthy = $false
for ($i = 1; $i -le 30; $i++) {
  Start-Sleep -Milliseconds 500
  if ($backend.HasExited) { Write-Bad "Backend exited early — see .runtime/backend.log"; Stop-Started; exit 1 }
  try {
    $h = Invoke-RestMethod -Uri "$base/health" -TimeoutSec 3
    if ($h.status -eq "ok") { $healthy = $true; break }
  } catch {}
}
if (-not $healthy) { Write-Bad "Backend did not become healthy in time."; Stop-Started; exit 1 }
Write-Ok "Backend healthy."

if ($SkipTests) {
  Write-Host ""
  Write-Host "Smoke skipped (-SkipTests). Services are running." -ForegroundColor Yellow
  Print-Summary -Pass $true -Base $base -Backend $backend.Id -Worker $worker.Id -PidFile $pidFile -Running:$true
  exit 0
}

# ---------------------------------------------------------------------------
# 8) Webhook smoke + verification (via admin API — exercises the real stack)
# ---------------------------------------------------------------------------
$admin = @{ "x-aaa-secret" = $WebhookSecret }
$stamp = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
$failures = @()

Write-Step 8 "Posting generic webhook -> /webhooks/default/generic ..."
$payload = @{
  external_user_id   = "local-smoke-$stamp"
  user_name          = "Local Smoke"
  external_message_id= "msg-$stamp"
  text               = "Меня зовут Тест, телефон +7 701 000 11 22. Нужен AI-менеджер для школы."
} | ConvertTo-Json
try {
  $wh = Invoke-RestMethod -Uri "$base/webhooks/default/generic" -Method Post -Body $payload -ContentType "application/json" -TimeoutSec 5
  if ($wh.ok -and $wh.accepted -ge 1) { Write-Ok "Webhook accepted (accepted=$($wh.accepted))." }
  else { $failures += "webhook not accepted"; Write-Bad "Webhook response: $($wh | ConvertTo-Json -Compress)" }
} catch { $failures += "webhook POST failed: $($_.Exception.Message)"; Write-Bad $_.Exception.Message }

# Resolve the default company id.
$defaultId = $null
try {
  $companies = Invoke-RestMethod -Uri "$base/api/companies" -Headers $admin -TimeoutSec 5
  $defaultId = ($companies.companies | Where-Object { $_.slug -eq "default" } | Select-Object -First 1).id
} catch { $failures += "GET /api/companies failed: $($_.Exception.Message)" }
if (-not $defaultId) { $failures += "could not resolve default company id" }

# Poll for async worker results (job completed -> lead -> events).
Write-Step 9 "Verifying job completed / lead created / events created ..."
$jobOk = $false; $leadOk = $false; $eventsOk = $false
for ($i = 1; $i -le 30; $i++) {
  Start-Sleep -Milliseconds 500
  try {
    $q = Invoke-RestMethod -Uri "$base/api/admin/queue" -Headers $admin -TimeoutSec 5
    if (($q.stats.completed -ge 1) -and ($q.stats.dead_letter -eq 0)) { $jobOk = $true }
  } catch {}
  if ($defaultId) {
    try {
      $leads  = Invoke-RestMethod -Uri "$base/api/companies/$defaultId/leads"  -Headers $admin -TimeoutSec 5
      $events = Invoke-RestMethod -Uri "$base/api/companies/$defaultId/events" -Headers $admin -TimeoutSec 5
      if ($leads.leads.Count  -ge 1) { $leadOk = $true }
      if ($events.events.Count -ge 1) { $eventsOk = $true }
    } catch {}
  }
  if ($jobOk -and $leadOk -and $eventsOk) { break }
}
if ($jobOk)    { Write-Ok "Job completed (no dead-letter)." } else { $failures += "no completed job (or dead-letter present)"; Write-Bad "job not completed" }
if ($leadOk)   { Write-Ok "Lead created." }                  else { $failures += "no lead created"; Write-Bad "lead not created" }
if ($eventsOk) { Write-Ok "Events created." }                else { $failures += "no events created"; Write-Bad "events not created" }

# Readiness flags.
Write-Step 10 "Checking /api/admin/readiness production flags ..."
try {
  $r = Invoke-RestMethod -Uri "$base/api/admin/readiness" -Headers $admin -TimeoutSec 5
  $rp = $r.readyForProduction
  if ($rp.databaseBacked)   { Write-Ok "databaseBacked=true" }   else { $failures += "databaseBacked=false"; Write-Bad "databaseBacked=false" }
  if ($rp.durableQueue)     { Write-Ok "durableQueue=true" }     else { $failures += "durableQueue=false"; Write-Bad "durableQueue=false" }
  if ($rp.secretEncryption) { Write-Ok "secretEncryption=true" } else { $failures += "secretEncryption=false"; Write-Bad "secretEncryption=false" }
} catch { $failures += "GET /api/admin/readiness failed: $($_.Exception.Message)"; Write-Bad $_.Exception.Message }

# ---------------------------------------------------------------------------
# 11) 24h pilot gate: security/ops posture (admin secret, rate limit, worker drain)
# ---------------------------------------------------------------------------
Write-Step 11 "24h pilot gate (admin secret / rate limit / worker drain) ..."
# Admin secret must actually be required: an UNauthenticated admin call returns 401.
# (Windows PowerShell 5.1 throws on non-2xx; a 401 in the catch is the PASS case.)
try {
  $resp = Invoke-WebRequest -Uri "$base/api/admin/queue" -TimeoutSec 5 -UseBasicParsing
  $failures += "admin API not protected (got $($resp.StatusCode) without secret)"
  Write-Bad "admin API returned $($resp.StatusCode) without a secret"
} catch {
  $sc = $_.Exception.Response.StatusCode.value__
  if ($sc -eq 401) { Write-Ok "Admin API requires a secret (401 without it)." }
  else { $failures += "admin auth check failed (status $sc): $($_.Exception.Message)"; Write-Bad $_.Exception.Message }
}
# Rate limiter posture (informational — enabled by this script with a high cap).
try {
  $q2 = Invoke-RestMethod -Uri "$base/api/admin/queue" -Headers $admin -TimeoutSec 5
  Write-Ok "Worker draining: lastProcessedAt=$($q2.lastProcessedAt) deadLetter=$($q2.deadLetterCount)"
  if ($env:RATE_LIMIT_ENABLED -eq "true") { Write-Ok "Rate limit ENABLED (max=$env:RATE_LIMIT_MAX/window)." }
  else { Write-Host "    .. Rate limit DISABLED (conscious local choice)." -ForegroundColor Yellow }
} catch {}

# ---------------------------------------------------------------------------
# Result
# ---------------------------------------------------------------------------
$pass = ($failures.Count -eq 0)

if (-not $KeepRunning) {
  Write-Host ""
  Write-Step "x" "Stopping services (no -KeepRunning) ..."
  Stop-Started
  Remove-Item -Path $pidFile -ErrorAction SilentlyContinue
  Write-Ok "Backend + worker stopped."
}

Print-Summary -Pass $pass -Base $base -Backend $backend.Id -Worker $worker.Id -PidFile $pidFile -Failures $failures -Running:$KeepRunning

if ($pass) { exit 0 } else { exit 1 }




