<#
.SYNOPSIS
  Back up the AAA AI Postgres database to .backups/ with retention.

.DESCRIPTION
  Runs pg_dump (plain SQL) to .backups/aaa-backup-YYYY-MM-DD-HH-mm.sql and keeps
  only the most recent N backups. The dump contains company secrets in their
  ENCRYPTED-at-rest form (decryptable only with the same SECRETS_ENCRYPTION_KEY),
  so keep that key stored separately and protect the .backups folder.

.EXAMPLE
  npm run postgres:backup
  powershell -NoProfile -ExecutionPolicy Bypass -File tools\backup-postgres.ps1 -Keep 20
#>
[CmdletBinding()]
param(
  [string] $DatabaseUrl = $(if ($env:DATABASE_URL) { $env:DATABASE_URL } else { "postgres://postgres:AAA@localhost:5432/aaa" }),
  [int]    $Keep        = 10,
  [string] $OutDir      = ".backups"
)
$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent $PSScriptRoot
$dir = Join-Path $repoRoot $OutDir

function Find-PgTool($name) {
  $cmd = Get-Command $name -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  $found = Get-ChildItem "C:\Program Files\PostgreSQL\*\bin\$name.exe" -ErrorAction SilentlyContinue |
    Sort-Object FullName -Descending | Select-Object -First 1
  if ($found) { return $found.FullName }
  throw "$name not found. Add PostgreSQL bin to PATH (C:\Program Files\PostgreSQL\<ver>\bin)."
}

# Parse postgres://user:pass@host:port/db
$uri = [System.Uri]($DatabaseUrl -replace '^postgres', 'http')
$pgHost = $uri.Host
$pgPort = if ($uri.Port -gt 0) { $uri.Port } else { 5432 }
$pgUser = if ($uri.UserInfo) { $uri.UserInfo.Split(':')[0] } else { "postgres" }
$pgPass = if ($uri.UserInfo -and $uri.UserInfo.Contains(':')) { $uri.UserInfo.Split(':',2)[1] } else { "" }
$pgDb   = $uri.AbsolutePath.TrimStart('/')

$pgDump = Find-PgTool "pg_dump"
New-Item -ItemType Directory -Force -Path $dir | Out-Null

$stamp = (Get-Date).ToString("yyyy-MM-dd-HH-mm")
$file = Join-Path $dir "aaa-backup-$stamp.sql"

Write-Host "Backing up '$pgDb' on ${pgHost}:${pgPort} -> $file" -ForegroundColor Cyan
$env:PGPASSWORD = $pgPass
try {
  & $pgDump -U $pgUser -h $pgHost -p $pgPort -d $pgDb -f $file
  if ($LASTEXITCODE -ne 0) { throw "pg_dump exited with $LASTEXITCODE" }
} finally {
  Remove-Item Env:\PGPASSWORD -ErrorAction SilentlyContinue
}

$size = [math]::Round((Get-Item $file).Length / 1KB, 1)
Write-Host "  OK  Backup written ($size KB)." -ForegroundColor Green

# Retention: keep the most recent $Keep dumps.
$all = Get-ChildItem (Join-Path $dir "aaa-backup-*.sql") | Sort-Object LastWriteTime -Descending
if ($all.Count -gt $Keep) {
  $old = $all | Select-Object -Skip $Keep
  foreach ($f in $old) { Remove-Item $f.FullName -Force; Write-Host "  pruned old backup: $($f.Name)" -ForegroundColor DarkGray }
}
Write-Host "Backups kept: $([math]::Min($all.Count, $Keep)) (retention: $Keep)." -ForegroundColor Green
