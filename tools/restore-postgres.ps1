<#
.SYNOPSIS
  Restore the AAA AI Postgres database from a .backups/ SQL dump. DESTRUCTIVE.

.DESCRIPTION
  Runs the chosen plain-SQL dump through psql against the target database. This
  OVERWRITES current data. Requires explicit confirmation unless -Force is passed.
  By default restores the most recent file in .backups/.

.EXAMPLE
  npm run postgres:restore
  powershell -NoProfile -ExecutionPolicy Bypass -File tools\restore-postgres.ps1 -File .backups\aaa-backup-2026-06-25-12-00.sql -Force
#>
[CmdletBinding()]
param(
  [string] $DatabaseUrl = $(if ($env:DATABASE_URL) { $env:DATABASE_URL } else { "postgres://postgres:AAA@localhost:5432/aaa" }),
  [string] $File,
  [switch] $Force
)
$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent $PSScriptRoot
$dir = Join-Path $repoRoot ".backups"

function Find-PgTool($name) {
  $cmd = Get-Command $name -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  $found = Get-ChildItem "C:\Program Files\PostgreSQL\*\bin\$name.exe" -ErrorAction SilentlyContinue |
    Sort-Object FullName -Descending | Select-Object -First 1
  if ($found) { return $found.FullName }
  throw "$name not found. Add PostgreSQL bin to PATH."
}

if (-not $File) {
  $latest = Get-ChildItem (Join-Path $dir "aaa-backup-*.sql") -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
  if (-not $latest) { throw "No backups found in $dir. Pass -File explicitly." }
  $File = $latest.FullName
}
if (-not (Test-Path $File)) { throw "Backup file not found: $File" }

$uri = [System.Uri]($DatabaseUrl -replace '^postgres', 'http')
$pgHost = $uri.Host
$pgPort = if ($uri.Port -gt 0) { $uri.Port } else { 5432 }
$pgUser = if ($uri.UserInfo) { $uri.UserInfo.Split(':')[0] } else { "postgres" }
$pgPass = if ($uri.UserInfo -and $uri.UserInfo.Contains(':')) { $uri.UserInfo.Split(':',2)[1] } else { "" }
$pgDb   = $uri.AbsolutePath.TrimStart('/')

Write-Host "RESTORE (DESTRUCTIVE)" -ForegroundColor Yellow
Write-Host "  Target DB : $pgDb on ${pgHost}:${pgPort}"
Write-Host "  From file : $File"
Write-Host "  This OVERWRITES current data." -ForegroundColor Yellow

if (-not $Force) {
  $answer = Read-Host "Type RESTORE to proceed"
  if ($answer -ne "RESTORE") { Write-Host "Aborted." -ForegroundColor Red; exit 1 }
}

$psql = Find-PgTool "psql"
$env:PGPASSWORD = $pgPass
try {
  & $psql -U $pgUser -h $pgHost -p $pgPort -d $pgDb -v ON_ERROR_STOP=1 -f $File
  if ($LASTEXITCODE -ne 0) { throw "psql exited with $LASTEXITCODE" }
} finally {
  Remove-Item Env:\PGPASSWORD -ErrorAction SilentlyContinue
}
Write-Host "  OK  Restore completed from $(Split-Path -Leaf $File)." -ForegroundColor Green
