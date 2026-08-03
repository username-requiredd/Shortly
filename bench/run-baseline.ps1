<#
.SYNOPSIS
  Runs the Phase 1 redirect baseline: one discarded warmup, then three measured runs.

.DESCRIPTION
  Three runs, not one. This benchmark machine is a 15 W laptop part that throttles under
  sustained load, so a single run is noise rather than a measurement. The summariser
  reports the median across runs plus the spread, and BENCHMARKS.md records both.

  k6 runs as a container on the compose network so traffic never crosses Docker
  Desktop's host port proxy.
#>
[CmdletBinding()]
param(
  [int]$Rate = 1000,
  [string]$Duration = '60s',
  [string]$Script = 'redirect-baseline.js',
  [string]$Label = 'baseline',
  [int]$Runs = 3
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $repoRoot

try {
  $rawDir = Join-Path $PSScriptRoot 'results\raw'
  New-Item -ItemType Directory -Force -Path $rawDir | Out-Null

  # A load generator is a single address, so the per-IP redirect ceiling would throttle
  # the measurement rather than the service under test.
  $env:REDIRECT_RATE_LIMIT = '100000000'
  docker compose up -d redirect | Out-Null
  Start-Sleep -Seconds 5

  Write-Host "warmup (discarded): 20s @ $Rate rps" -ForegroundColor DarkGray
  docker compose --profile bench run --rm -e RATE=$Rate -e DURATION=20s k6 `
    run --quiet --no-summary "/bench/$Script" | Out-Null

  for ($i = 1; $i -le $Runs; $i++) {
    Write-Host "run $i/$Runs : $Duration @ $Rate rps" -ForegroundColor Cyan
    docker compose --profile bench run --rm -e RATE=$Rate -e DURATION=$Duration k6 `
      run --quiet --summary-export "/bench/results/raw/$Label-$i.json" "/bench/$Script"
  }

  Write-Host ''
  node (Join-Path $PSScriptRoot 'summarise.mjs') $Label $Rate
}
finally {
  Pop-Location
}
