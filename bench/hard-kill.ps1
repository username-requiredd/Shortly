<#
.SYNOPSIS
  Kills the ingest consumer with SIGKILL mid-batch and asserts the events are redelivered
  rather than lost or double-counted.

.DESCRIPTION
  Carried over from Phase 4, where only the *clean* shutdown path was proven. Clean
  shutdown and hard kill test different guarantees:

    SIGTERM  - the drain path runs. Nothing in memory is lost.
    SIGKILL  - nothing runs. Whatever was in flight is gone, and correctness has to come
               from Kafka redelivering uncommitted offsets and the insert being idempotent.

  The second is the one that actually matters in production, because that is what an OOM
  kill, a node failure or a `kubectl delete pod --force` looks like.

  The claim under test: offsets are committed only after the durable write, so a consumer
  killed mid-batch reprocesses that batch on restart, and the per-partition unique index on
  event_id makes the reprocessing a no-op. Expected outcome is exactly N rows -- not fewer
  (loss), not more (double counting).
#>
[CmdletBinding()]
param(
  [int]$Events = 60000
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $repoRoot

function RowCount {
  $n = docker exec shortly-postgres psql -U shortly -d shortly -t -A -c "select count(*) from click_events"
  return [int64]($n -replace '\s', '')
}

try {
  Write-Host 'stopping the consumer so a backlog builds...' -ForegroundColor Cyan
  docker compose stop ingest | Out-Null

  $before = RowCount
  Write-Host "  click_events before: $before"

  node (Join-Path $PSScriptRoot 'ingest-throughput.mjs') --produce --events $Events | Out-Null
  Write-Host "  produced $Events events"

  Write-Host 'starting the consumer, then killing it mid-drain...' -ForegroundColor Cyan
  docker compose up -d --scale ingest=1 ingest | Out-Null

  # Long enough to be well inside a batch, short enough to be nowhere near finished.
  Start-Sleep -Seconds 12
  $partial = RowCount
  Write-Host "  written before the kill: $($partial - $before)"

  $container = (docker compose ps -q ingest | Select-Object -First 1)
  Write-Host "  SIGKILL -> $container" -ForegroundColor Red
  docker kill --signal=KILL $container | Out-Null

  Start-Sleep -Seconds 3
  Write-Host 'restarting the consumer...' -ForegroundColor Cyan
  docker compose up -d --scale ingest=1 ingest | Out-Null

  # Wait for the row count to settle.
  $last = -1
  $stable = 0
  for ($i = 0; $i -lt 180; $i++) {
    Start-Sleep -Seconds 2
    $current = RowCount
    if ($current -eq $last) { $stable++ } else { $stable = 0 }
    $last = $current
    if ($stable -ge 5 -and ($current - $before) -ge $Events) { break }
    if ($stable -ge 15) { break }
  }

  $written = $last - $before

  Write-Host ''
  '| metric | value |'
  '| --- | ---: |'
  "| events produced | $Events |"
  "| written before SIGKILL | $($partial - $before) |"
  "| rows after recovery | $written |"
  "| lost | $($Events - $written) |"
  "| duplicated | $([Math]::Max(0, $written - $Events)) |"

  if ($written -eq $Events) {
    Write-Host ''
    Write-Host 'PASS: exactly-once outcome from at-least-once delivery' -ForegroundColor Green
  }
  elseif ($written -lt $Events) {
    Write-Host ''
    Write-Host "FAIL: $($Events - $written) event(s) lost" -ForegroundColor Red
  }
  else {
    Write-Host ''
    Write-Host "FAIL: $($written - $Events) event(s) double-counted" -ForegroundColor Red
  }
}
finally {
  # No 2>&1 here: redirecting a native command's stderr in Windows PowerShell 5.1 wraps
  # every line in a NativeCommandError and fails the script from its own cleanup block,
  # which reported a passing run as exit 1.
  docker compose up -d --scale ingest=1 ingest | Out-Null
  Pop-Location
}
