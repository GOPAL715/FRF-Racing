<#
.SYNOPSIS
  Timestamped backup of FRF Race persistence.
.DESCRIPTION
  - PostgreSQL mode ($env:DATABASE_URL set): pg_dump to backups\frf_yyyyMMdd-HHmmss.sql
    (requires pg_dump in PATH — from a PostgreSQL install).
  - JSON mode (default): copies server\data.json to backups\frf_yyyyMMdd-HHmmss.json
    (includes players/races/history/feedback/clubs — the whole JsonStore file).

  Restore:
  - PG:   psql $env:DATABASE_URL -f backups\frf_....sql
  - JSON: stop the server, Copy-Item backups\frf_....json server\data.json -Force, restart.

  Schedule with Task Scheduler or cron:  powershell -File scripts\backup.ps1
#>
param(
  [string]$OutDir = (Join-Path $PSScriptRoot '..\backups')
)

$ErrorActionPreference = 'Stop'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

if ($env:DATABASE_URL) {
  $dump = Get-Command pg_dump -ErrorAction SilentlyContinue
  if (-not $dump) { throw 'pg_dump not found in PATH - install PostgreSQL client tools, or unset DATABASE_URL for a JSON-mode backup.' }
  $outFile = Join-Path $OutDir "frf_$stamp.sql"
  pg_dump $env:DATABASE_URL -f $outFile
  if ($LASTEXITCODE -ne 0) { throw "pg_dump failed (exit $LASTEXITCODE)" }
  Write-Host "Backup written: $outFile"
} else {
  $src = Join-Path $PSScriptRoot '..\server\data.json'
  if (-not (Test-Path $src)) { throw "No server\data.json found ($src) - start the server once to create it, or set DATABASE_URL for a PostgreSQL backup." }
  $outFile = Join-Path $OutDir "frf_$stamp.json"
  Copy-Item $src $outFile -Force
  Write-Host "Backup written: $outFile"
}
