<#
.SYNOPSIS
  Kills Redis in the middle of a sustained redirect load and asserts the service keeps
  answering correctly.

.DESCRIPTION
  The claim being tested is the one in docs/adr/0005-fail-open-cache-policy.md: Redis is
  an accelerator, never a dependency. With it gone the redirect path must fall through to
  Postgres, get slower, and return zero 5xx and zero wrong answers.

  Timeline over a 60s run:
    0-20s   normal, cache warm
    20-40s  Redis stopped
    40-60s  Redis back, caches refilling

  Exits non-zero if k6's thresholds (server_errors == 0, wrong_answers == 0) are crossed.
#>
[CmdletBinding()]
param(
  [int]$Rate = 500,
  [string]$Duration = '60s'
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $repoRoot

try {
  # Single-address load generator; lift the per-IP ceiling so this measures Redis failure
  # rather than rate limiting.
  $env:REDIRECT_RATE_LIMIT = '100000000'
  docker compose up -d redirect | Out-Null
  Start-Sleep -Seconds 5

  Write-Host 'starting load (Redis up)...' -ForegroundColor Cyan
  $k6 = Start-Job -ScriptBlock {
    param($root, $rate, $duration)
    Set-Location $root
    docker compose --profile bench run --rm -e RATE=$rate -e DURATION=$duration k6 `
      run --quiet /bench/chaos-redis.js 2>&1
    $LASTEXITCODE
  } -ArgumentList $repoRoot, $Rate, $Duration

  Start-Sleep -Seconds 25
  Write-Host 'STOPPING REDIS' -ForegroundColor Red
  docker compose stop redis | Out-Null

  Start-Sleep -Seconds 20
  Write-Host 'STARTING REDIS' -ForegroundColor Green
  docker compose start redis | Out-Null

  $output = Receive-Job -Job $k6 -Wait -AutoRemoveJob
  $output | ForEach-Object { $_ }

  $failed = $output | Select-String 'thresholds on metrics'
  if ($failed) {
    Write-Host ''
    Write-Host 'CHAOS TEST FAILED: thresholds crossed' -ForegroundColor Red
    exit 1
  }

  Write-Host ''
  Write-Host 'CHAOS TEST PASSED: zero 5xx and zero wrong answers with Redis down' -ForegroundColor Green
}
finally {
  # Never leave the stack without Redis because a test was interrupted.
  # No `2>&1`: it makes compose's routine stderr a terminating error under 'Stop'.
  docker compose start redis | Out-Null
  Pop-Location
}
