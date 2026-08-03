<#
.SYNOPSIS
  Measures steady-state cache hit ratio under the Zipfian workload at production TTLs.

.DESCRIPTION
  Separate from run-layers.ps1 on purpose. That script runs a 10-second L2 TTL so the
  stale-while-revalidate path executes inside a 60-second run; that TTL forces constant
  expiry and understates the hit ratio a real deployment would see. This script uses the
  defaults (1 h L2, 5 s L1) and reports the counters the service itself observed.

  Counters are diffed either side of the measured run so the warmup does not pollute them.
#>
[CmdletBinding()]
param(
  [int]$Rate = 1000,
  [string]$Duration = '60s',
  [string]$Warmup = '40s'
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $repoRoot

function Get-Stats {
  (Invoke-WebRequest -Uri 'http://localhost:8080/internal/cache-stats' -UseBasicParsing).Content | ConvertFrom-Json
}

try {
  Write-Host 'recreating redirect with default cache settings...' -ForegroundColor Cyan
  # A load generator is a single address; the per-IP ceiling would throttle the
  # measurement instead of the service.
  $env:REDIRECT_RATE_LIMIT = '100000000'
  docker compose up -d --force-recreate redirect | Out-Null
  Start-Sleep -Seconds 10

  Write-Host "warmup $Warmup (fills L1 and L2, not measured)" -ForegroundColor DarkGray
  docker compose --profile bench run --rm -e RATE=$Rate -e DURATION=$Warmup k6 `
    run --quiet --no-summary /bench/redirect-hot.js | Out-Null

  $before = Get-Stats
  Write-Host "measuring $Duration @ $Rate rps" -ForegroundColor Cyan
  docker compose --profile bench run --rm -e RATE=$Rate -e DURATION=$Duration k6 `
    run --quiet /bench/redirect-hot.js
  $after = Get-Stats

  $delta = [ordered]@{}
  foreach ($key in $before.cache.PSObject.Properties.Name) {
    $delta[$key] = $after.cache.$key - $before.cache.$key
  }

  $served = $delta.l1Hits + $delta.l1Negatives + $delta.l2Hits + $delta.l2Stale + $delta.l2Negatives + $delta.bloomRejects
  $ratio = if ($delta.resolves -gt 0) { $served / $delta.resolves } else { 0 }

  Write-Host ''
  Write-Host 'steady-state, warmup excluded:' -ForegroundColor Green
  '| metric | value |'
  '| --- | ---: |'
  "| resolves | $($delta.resolves) |"
  "| L1 hits | $($delta.l1Hits) |"
  "| L2 hits | $($delta.l2Hits) |"
  "| L2 stale (served + refreshed) | $($delta.l2Stale) |"
  "| database queries | $($delta.dbQueries) |"
  "| **hit ratio** | **$([math]::Round($ratio * 100, 2))%** |"

  ($delta | ConvertTo-Json) | Out-File -FilePath (Join-Path $PSScriptRoot 'results\raw\hitratio.stats.json') -Encoding ascii
}
finally {
  Pop-Location
}
