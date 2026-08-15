<#
.SYNOPSIS
  Applies full load to a completely cold cache and measures what happens.

.DESCRIPTION
  Carried over from Phase 2. Every other scenario warms up first, which is exactly the
  condition under which stampede protection never runs. This one does the opposite: it
  empties L2, recreates the service so L1 starts empty, and then applies the full offered
  rate immediately with no warmup at all.

  This is the scenario singleflight exists for. With a cold cache, hundreds of concurrent
  requests arrive for codes nothing has cached, and without collapsing them each one
  becomes its own database query. The number to watch is `dbQueries` against `resolves`:
  the gap is duplicate work that never reached Postgres.

  It is also the realistic shape of a deploy -- every new pod starts here.
#>
[CmdletBinding()]
param(
  [int]$Rate = 1000,
  [string]$Duration = '60s',
  [string]$Script = 'redirect-hot.js'
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $repoRoot

try {
  Write-Host 'emptying L2 (link payloads only, leaving the Bloom filter intact)...' -ForegroundColor Cyan
  # Deliberately not FLUSHDB: that would destroy bf:codes and its readiness marker, and
  # the service would correctly disable the Bloom pre-check, changing what is measured.
  $keys = docker exec shortly-redis redis-cli --scan --pattern 'link:*'
  $count = 0
  foreach ($key in $keys) {
    if ($key) { docker exec shortly-redis redis-cli DEL $key | Out-Null; $count++ }
  }
  Write-Host "  deleted $count cached payloads"

  Write-Host 'recreating the service so L1 starts empty...' -ForegroundColor Cyan
  # k6 is a single address, so the per-IP redirect ceiling would throttle the measurement
  # rather than the service. Lifted for the duration of the run.
  $env:REDIRECT_RATE_LIMIT = '100000000'
  docker compose up -d --force-recreate redirect | Out-Null
  Start-Sleep -Seconds 10

  $before = (Invoke-WebRequest -Uri 'http://localhost:8080/internal/cache-stats' -UseBasicParsing).Content | ConvertFrom-Json

  Write-Host "applying $Rate rps immediately, no warmup" -ForegroundColor Cyan
  docker compose --profile bench run --rm -e RATE=$Rate -e DURATION=$Duration k6 `
    run --quiet "/bench/$Script"

  $after = (Invoke-WebRequest -Uri 'http://localhost:8080/internal/cache-stats' -UseBasicParsing).Content | ConvertFrom-Json

  $resolves = $after.cache.resolves - $before.cache.resolves
  $queries = $after.cache.dbQueries - $before.cache.dbQueries
  $l1 = $after.cache.l1Hits - $before.cache.l1Hits
  $l2 = $after.cache.l2Hits - $before.cache.l2Hits

  Write-Host ''
  Write-Host 'cold start, warmup deliberately omitted:' -ForegroundColor Green
  '| metric | value |'
  '| --- | ---: |'
  "| resolves | $resolves |"
  "| L1 hits | $l1 |"
  "| L2 hits | $l2 |"
  "| database queries | $queries |"
  "| hit ratio | $([math]::Round((1 - ($queries / [math]::Max(1, $resolves))) * 100, 2))% |"
}
finally {
  Pop-Location
}
