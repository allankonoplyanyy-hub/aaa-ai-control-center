<#
.SYNOPSIS
  Stop the backend + worker started by run-local-postgres-production.ps1.

.DESCRIPTION
  Reads .runtime/local-postgres-production.json and stops ONLY those two PIDs —
  and only if the PID still belongs to a `node` process that started at the
  recorded time. This avoids killing unrelated node processes (PID reuse safe).
  It never runs a blanket "kill all node.exe".
#>
[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent $PSScriptRoot
$pidFile  = Join-Path $repoRoot ".runtime\local-postgres-production.json"

if (-not (Test-Path $pidFile)) {
  Write-Host "No PID file at $pidFile — nothing to stop." -ForegroundColor Yellow
  exit 0
}

$data = Get-Content -Raw -Path $pidFile | ConvertFrom-Json

function Stop-Tracked($name, $procId, $startTicks) {
  if (-not $procId) { return }
  $proc = Get-Process -Id $procId -ErrorAction SilentlyContinue
  if (-not $proc) {
    Write-Host "  $name PID $procId not running (already stopped)." -ForegroundColor Yellow
    return
  }
  if ($proc.ProcessName -ne "node") {
    Write-Host "  $name PID $procId is '$($proc.ProcessName)', not node — skipping (PID reused)." -ForegroundColor Yellow
    return
  }
  # Guard against PID reuse: the start time must match what we recorded.
  if ($startTicks) {
    try {
      if ($proc.StartTime.Ticks -ne [long]$startTicks) {
        Write-Host "  $name PID $procId start-time mismatch — skipping (PID reused)." -ForegroundColor Yellow
        return
      }
    } catch {}
  }
  Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
  Write-Host "  Stopped $name PID $procId." -ForegroundColor Green
}

Write-Host "Stopping local PostgreSQL production stack..." -ForegroundColor Cyan
Stop-Tracked "backend" $data.backendPid $data.backendStart
Stop-Tracked "worker"  $data.workerPid  $data.workerStart

Remove-Item -Path $pidFile -ErrorAction SilentlyContinue
Write-Host "Done. PID file removed." -ForegroundColor Green
