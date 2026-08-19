<#
.SYNOPSIS
  Before/after for CLICK_PRODUCER_MODE: does moving the Kafka producer to a worker thread
  take the click pipeline off the redirect tail?

.DESCRIPTION
  Runs the same scenario in both modes, interleaved inline/worker/worker/inline, so that a
  machine drifting during the sequence cannot be mistaken for an effect. That is not
  paranoia: the first attempt at this measurement produced 17.7, 228, 932 and 1,260 ms in
  sequence, degrading monotonically regardless of which mode was running.

  The cause of that degradation is what this script exists to control. A 60-second run at
  800 rps produces ~48,000 click events, and with the ingest consumer stopped for isolation
  (D14) they accumulate in `clicks.raw` forever. Redpanda's log grows, its flushing competes
  for the same ten vCPUs, and every subsequent run is slower than the last. So each
  measurement is preceded by draining the topic: start the consumer, wait for lag to reach
  zero, stop it again.

  Two further preconditions the earlier attempts got wrong, both of which cost a whole run:

    - The Bloom filter and the entire L2 live in a Redis that runs without persistence, so
      anything that restarts it -- notably the chaos sweep -- leaves the next benchmark
      measuring cache misses against Postgres. `pnpm seed` is what re-arms the filter.
    - A cold L2 at 800 rps is not a hot-path measurement at all. The cache is warmed once
      up front and then kept warm; restarting the redirect between modes only clears L1.

.EXAMPLE
  pnpm bench:click-mode
  pnpm bench:click-mode -Rate 500 -Runs 2
#>
[CmdletBinding()]
param(
  [int]$Rate = 800,
  [string]$Duration = '60s',
  [string]$WarmupDuration = '20s',
  [string]$Script = 'redirect-hot.js',
  # inline first, then worker twice, then inline: any monotonic drift shows up as the two
  # passes of a mode disagreeing with each other.
  [string[]]$Sequence = @('inline', 'worker', 'worker', 'inline'),
  [int]$DrainTimeoutSeconds = 180
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $repoRoot

$env:REDIRECT_RATE_LIMIT = '100000000'

function Get-ConsumerLag {
  $ErrorActionPreference = 'Continue'
  $output = docker exec shortly-redpanda rpk group describe shortly-ingest
  $ErrorActionPreference = 'Stop'

  # Joined and matched unanchored on purpose. `docker exec` sometimes hands PowerShell an
  # array of lines and sometimes a single multi-line string; with `^TOTAL-LAG` against the
  # second shape the anchor binds to the start of the whole blob, which begins with GROUP,
  # so the match never fires and a perfectly healthy drain reads as "never finished".
  $text = ($output | Out-String)
  if ($text -match 'TOTAL-LAG\s+(\d+)') { return [int]$Matches[1] }
  return -1
}

function Clear-Backlog {
  Write-Host '    draining clicks.raw' -ForegroundColor DarkGray
  docker compose start ingest | Out-Null

  $deadline = (Get-Date).AddSeconds($DrainTimeoutSeconds)
  $unreadable = 0

  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Seconds 5
    $lag = Get-ConsumerLag

    # An unreadable lag is not a large lag. Failing loudly beats waiting out the timeout and
    # then blaming the broker, which is exactly what the first version of this did.
    if ($lag -lt 0) {
      $unreadable += 1
      if ($unreadable -ge 12) {
        throw 'could not read consumer lag from rpk for a minute; the drain check is broken, not the drain'
      }
      continue
    }

    $unreadable = 0
    Write-Host "      lag $lag" -ForegroundColor DarkGray
    if ($lag -eq 0) {
      docker compose stop ingest | Out-Null
      # Let the broker and the database settle after the drain, or the measurement starts
      # while the machine is still busy with the previous run's exhaust.
      #
      # Thirty seconds, not fifteen, and it is still a guess. Draining N events means
      # writing N rows into a 24 GB partitioned table on a box Phase 5 measured as I/O-bound
      # with a checkpoint sync phase running for hours. At 800 rps the drain is ~50,000 rows
      # and the settle never wins: every pass measured 450-630 ms regardless of mode. At
      # 500 rps it is ~30,000 and the machine keeps up. That ceiling is a property of this
      # laptop, not of the thing being compared.
      Start-Sleep -Seconds 30
      return
    }
  }

  throw "clicks.raw did not drain within $DrainTimeoutSeconds seconds; refusing to measure on a backlogged broker"
}

function Measure-Mode {
  param([string]$Mode)

  $env:CLICK_PRODUCER_MODE = $Mode
  docker compose up -d redirect | Out-Null
  Start-Sleep -Seconds 12

  docker compose --profile bench run --rm -e RATE=$Rate -e DURATION=$WarmupDuration `
    k6 run --quiet --no-summary "/bench/$Script" | Out-Null

  $summaryPath = "bench/results/raw/click-mode-$Mode-$(Get-Random).json"
  docker compose --profile bench run --rm -e RATE=$Rate -e DURATION=$Duration `
    k6 run --quiet --summary-export "/$summaryPath" "/bench/$Script" | Out-Null

  $summary = Get-Content (Join-Path $repoRoot $summaryPath) -Raw | ConvertFrom-Json
  $metrics = $summary.metrics
  $duration = if ($metrics.http_req_duration.PSObject.Properties.Name -contains 'values') {
    $metrics.http_req_duration.values
  } else { $metrics.http_req_duration }
  $reqs = if ($metrics.http_reqs.PSObject.Properties.Name -contains 'values') {
    $metrics.http_reqs.values
  } else { $metrics.http_reqs }

  $achieved = [double]$reqs.rate
  if ($achieved -lt $Rate * 0.95) {
    throw "mode '$Mode' sustained $([math]::Round($achieved)) rps of $Rate offered; something throttled the load"
  }

  return [pscustomobject]@{
    mode = $Mode
    p50  = [double]$duration.med
    p95  = [double]$duration.'p(95)'
    p99  = [double]$duration.'p(99)'
    max  = [double]$duration.max
    rps  = $achieved
  }
}

try {
  New-Item -ItemType Directory -Force -Path (Join-Path $PSScriptRoot 'results\raw') | Out-Null

  Write-Host '==> isolating the app tier (D14)' -ForegroundColor Cyan
  docker compose up -d postgres redis redpanda redirect | Out-Null
  docker compose stop api web aggregator | Out-Null
  Start-Sleep -Seconds 8

  Write-Host '==> warming the cache once, up front' -ForegroundColor Cyan
  docker compose --profile bench run --rm -e RATE=$Rate -e DURATION=90s `
    k6 run --quiet --no-summary "/bench/$Script" | Out-Null

  $results = @()
  $pass = 0
  foreach ($mode in $Sequence) {
    $pass += 1
    Write-Host ''
    Write-Host "==> pass $pass of $($Sequence.Count): $mode" -ForegroundColor Cyan
    Clear-Backlog
    $results += Measure-Mode -Mode $mode
  }

  Write-Host ''
  Write-Host ('| pass | mode | p50 (ms) | p95 (ms) | p99 (ms) | max (ms) | rps |')
  Write-Host ('| ---: | --- | ---: | ---: | ---: | ---: | ---: |')
  $i = 0
  foreach ($row in $results) {
    $i += 1
    Write-Host ('| {0} | {1} | {2:N2} | {3:N2} | {4:N2} | {5:N2} | {6:N0} |' -f `
        $i, $row.mode, $row.p50, $row.p95, $row.p99, $row.max, $row.rps)
  }

  # Two passes of the same mode disagreeing by more than 2x means the machine moved under
  # the measurement, and the comparison between modes is not worth reading.
  foreach ($mode in ($Sequence | Sort-Object -Unique)) {
    $passes = @($results | Where-Object { $_.mode -eq $mode })
    if ($passes.Count -lt 2) { continue }
    $spread = ($passes | Measure-Object -Property p99 -Maximum).Maximum /
      [math]::Max(0.001, ($passes | Measure-Object -Property p99 -Minimum).Minimum)
    if ($spread -gt 2) {
      Write-Host ''
      Write-Host ("WARNING: '$mode' varied {0:N1}x between its own passes. The machine moved; " -f $spread) -ForegroundColor Yellow
      Write-Host '         treat the mode comparison as unreadable and repeat on a quiet box.' -ForegroundColor Yellow
    }
  }
}
finally {
  Remove-Item Env:\CLICK_PRODUCER_MODE -ErrorAction SilentlyContinue
  Write-Host ''
  Write-Host '==> restoring the stack' -ForegroundColor DarkGray
  docker compose start api web ingest aggregator | Out-Null
  Pop-Location
}
