<#
.SYNOPSIS
  The full chaos sweep: kill Redis, then kill Kafka, asserting the SLOs through each.

.DESCRIPTION
  Brief section 19 asks for this as chaos.sh. It is .ps1 because the host is Windows and
  every other runner in bench/ is .ps1; the logic is the same and the compose commands are
  identical.

  The two failures are asserted differently on purpose, because the correct behaviour
  differs:

    Redis down   the redirect path falls through to Postgres. Slower is allowed. Wrong is
                 not, and neither is a 5xx. This is docs/adr/0005-fail-open-cache-policy.md.

    Kafka down   the redirect path must not change at all. The click producer is a
                 synchronous push into an in-process ring buffer, so a dead broker is
                 invisible to a request. The p99 threshold stays at 15 ms, and what is
                 expected to move instead is shortly_click_events_dropped_total -- the
                 buffer filling and discarding oldest-first, which is the designed trade.

  Database-replica chaos is deliberately out of scope. PLAN section 19 marks it optional,
  and standing a replica up on this VM costs more memory than the signal is worth.

.EXAMPLE
  pnpm bench:chaos
#>
[CmdletBinding()]
param(
  [int]$Rate = 500,
  [string]$Duration = '60s',
  [ValidateSet('all', 'redis', 'kafka')]
  [string]$Only = 'all'
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $repoRoot

$failures = @()

function Read-DroppedEvents {
  # Straight from the redirect service's own exposition. Reading the metric rather than
  # inferring loss from row counts is the point: the counter exists so that discarded
  # events are visible, and a chaos test that does not look at it cannot tell "the buffer
  # absorbed the outage" from "the buffer overflowed and nobody noticed".
  try {
    $body = (Invoke-WebRequest -UseBasicParsing 'http://localhost:8080/metrics' -TimeoutSec 10).Content
    $line = ($body -split "`n") | Where-Object { $_ -match '^shortly_click_events_dropped_total' } | Select-Object -First 1
    if ($line -match '\s([0-9.e+]+)\s*$') { return [double]$Matches[1] }
  }
  catch { }
  return $null
}

function Invoke-ChaosScenario {
  param(
    [string]$Name,
    [string]$Script,
    [string]$Service,
    [int]$KillAt = 25,
    [int]$DownFor = 20
  )

  Write-Host ''
  Write-Host "=== $Name ===" -ForegroundColor Cyan

  $before = Read-DroppedEvents

  $k6 = Start-Job -ScriptBlock {
    param($root, $rate, $duration, $script)
    Set-Location $root
    docker compose --profile bench run --rm -e RATE=$rate -e DURATION=$duration k6 `
      run --quiet "/bench/$script" 2>&1
  } -ArgumentList $repoRoot, $Rate, $Duration, $Script

  Start-Sleep -Seconds $KillAt
  Write-Host "STOPPING $($Service.ToUpper())" -ForegroundColor Red
  docker compose stop $Service | Out-Null

  Start-Sleep -Seconds $DownFor
  Write-Host "STARTING $($Service.ToUpper())" -ForegroundColor Green
  docker compose start $Service | Out-Null

  $output = Receive-Job -Job $k6 -Wait -AutoRemoveJob
  $output | ForEach-Object { $_ }

  $after = Read-DroppedEvents
  if ($null -ne $before -and $null -ne $after) {
    $delta = $after - $before
    Write-Host ("click events dropped during this scenario: {0}" -f $delta) -ForegroundColor Yellow
  }

  # k6 prints this line and exits non-zero when any threshold is crossed. Matching on the
  # text rather than the exit code because the exit code is the *container's*, and
  # `docker compose run` has swallowed it before now.
  $crossed = $output | Select-String 'thresholds on metrics'
  if ($crossed) {
    Write-Host "FAILED: $Name crossed a threshold" -ForegroundColor Red
    return $false
  }

  Write-Host "PASSED: $Name" -ForegroundColor Green
  return $true
}

try {
  # Single-address load generator; lift the per-IP ceiling so this measures the failure
  # under test rather than the rate limiter. Three separate benchmarks in this project have
  # been ruined by forgetting it.
  $env:REDIRECT_RATE_LIMIT = '100000000'
  docker compose up -d | Out-Null
  Start-Sleep -Seconds 8

  # Both scenarios below are redirect scenarios holding a 15 ms p99, so they get the same
  # isolation the section 19 suite gets, and for the same reason (D14): measured next to the
  # ingest consumer and the aggregator, that threshold fails on this hardware for reasons
  # that have nothing to do with the failure being injected. Stopping the ingest consumer
  # before killing the broker also keeps the Kafka scenario honest -- otherwise it measures
  # a consumer crash-looping against a dead broker as well as the producer's behaviour.
  docker compose stop api web ingest aggregator | Out-Null

  if ($Only -in @('all', 'redis')) {
    if (-not (Invoke-ChaosScenario -Name 'Redis down' -Script 'chaos-redis.js' -Service 'redis')) {
      $failures += 'redis'
    }
  }

  if ($Only -in @('all', 'kafka')) {
    # Let the caches and the buffer settle before the second scenario, so Kafka's result is
    # not contaminated by Redis still refilling.
    Start-Sleep -Seconds 20
    if (-not (Invoke-ChaosScenario -Name 'Kafka down' -Script 'chaos-kafka.js' -Service 'redpanda')) {
      $failures += 'kafka'
    }
  }
}
finally {
  # Never leave the stack missing a component because a run was interrupted.
  #
  # No `2>&1` here, and that is not a style preference. Under $ErrorActionPreference =
  # 'Stop', redirecting a native command's stderr in Windows PowerShell 5.1 wraps compose's
  # routine "Container shortly-redis Starting" in an ErrorRecord and throws -- in a finally
  # block, which meant this script could never reach its own verdict. Fourth appearance of
  # this trap in the project, after 7c's scale test twice and the section 19 suite runner.
  docker compose start redis redpanda api web ingest aggregator | Out-Null
  Pop-Location
}

Write-Host ''
if ($failures.Count -gt 0) {
  Write-Host "CHAOS SWEEP FAILED: $($failures -join ', ')" -ForegroundColor Red
  exit 1
}

Write-Host 'CHAOS SWEEP PASSED: SLOs held through both failures' -ForegroundColor Green
