<#
.SYNOPSIS
  Measures what the rest of the compose stack costs the redirect tail, by running the same
  scenario twice and sampling per-container CPU through both.

.DESCRIPTION
  Phase 2 measured the hot redirect path at a p99 of 3.26 ms. Phase 7d measured 38.76 ms
  and could not account for roughly 12x of it. The candidate list in docs/BENCHMARKS.md
  named the 7b metrics collectors, thermal throttling, and a single unrepeated run -- and
  did not name the thing that had actually changed between the two measurements, which is
  the number of services `docker compose up` starts.

  In Phase 2 the stack was postgres, redis and redirect. By Phase 7d the same command also
  starts the api, the dashboard, the ingest consumer, the aggregator, pgbouncer and a Kafka
  broker, on the same 10 vCPUs as the load generator. Worse, two of them are downstream of
  the benchmark itself: every redirect emits a click event, so driving redirects harder
  gives ingest and the aggregator more work to do next to the service under test. The
  benchmark competes with its own exhaust.

  This script runs the busy configuration FIRST and the quiet one second, deliberately. A
  thermally throttled laptop gets slower as it works, so that ordering biases the result
  against the hypothesis: if the second run is still faster, the difference is not heat.

.EXAMPLE
  pnpm bench:coresident
  pnpm bench:coresident -Rate 1000 -Duration 60s
#>
[CmdletBinding()]
param(
  [int]$Rate = 500,
  [string]$Duration = '60s',
  [string]$Script = 'redirect-hot.js',
  # Stopped for the quiet phase. Not postgres/redis/redpanda: those are dependencies of the
  # path under test, and removing them would measure a different service.
  [string[]]$Services = @('api', 'web', 'ingest', 'aggregator'),
  [int]$MinSamples = 8
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $repoRoot

# A load generator is one address, so without this the per-IP ceiling throttles the
# measurement instead of the service. This project has published two benchmarks of its own
# rate limiter already.
$env:REDIRECT_RATE_LIMIT = '100000000'

$rawDir = Join-Path $PSScriptRoot 'results\raw'
New-Item -ItemType Directory -Force -Path $rawDir | Out-Null

function Invoke-Phase {
  param([string]$Label)

  $summaryPath = "$rawDir\coresident-$Label.json"
  if (Test-Path $summaryPath) { Remove-Item $summaryPath -Force }

  $stdout = [System.IO.Path]::GetTempFileName()
  $stderr = [System.IO.Path]::GetTempFileName()

  $arguments = @(
    'compose', '--profile', 'bench', 'run', '--rm',
    '-e', "RATE=$Rate", '-e', "DURATION=$Duration",
    'k6', 'run', '--quiet',
    '--summary-export', "/bench/results/raw/coresident-$Label.json",
    "/bench/$Script"
  )

  Write-Host "  running $Script at $Rate/s for $Duration" -ForegroundColor DarkGray
  $process = Start-Process -FilePath 'docker' -ArgumentList $arguments `
    -NoNewWindow -PassThru -RedirectStandardOutput $stdout -RedirectStandardError $stderr

  # Sampled while the load runs, not before or after. The first version of 7c's scale test
  # took its only sample once the test had finished and reported an idle machine.
  $samples = @()
  while (-not $process.HasExited) {
    $line = docker stats --no-stream --format '{{.Name}}|{{.CPUPerc}}'
    if ($LASTEXITCODE -eq 0 -and $line) { $samples += , @($line -split "`n") }
    Start-Sleep -Milliseconds 1500
  }
  $process.WaitForExit()

  Remove-Item $stdout, $stderr -Force -ErrorAction SilentlyContinue

  if ($samples.Count -lt $MinSamples) {
    throw "only $($samples.Count) CPU samples for phase '$Label'; refusing to report a run that was barely observed"
  }

  # Mean CPU percent per container across the run. Docker reports percent of one core, so
  # 100 means one core saturated and the sum can exceed 100 on a multi-core box.
  $cpu = @{}
  foreach ($sample in $samples) {
    foreach ($row in $sample) {
      if (-not $row) { continue }
      $parts = $row -split '\|'
      if ($parts.Count -lt 2) { continue }
      $name = $parts[0].Trim()
      $percent = [double]($parts[1] -replace '%', '')
      if (-not $cpu.ContainsKey($name)) { $cpu[$name] = @() }
      $cpu[$name] += $percent
    }
  }

  if (-not (Test-Path $summaryPath)) {
    throw "k6 wrote no summary for phase '$Label' -- the scenario did not run"
  }

  $summary = Get-Content $summaryPath -Raw | ConvertFrom-Json
  $metrics = $summary.metrics
  $duration = if ($metrics.http_req_duration.PSObject.Properties.Name -contains 'values') {
    $metrics.http_req_duration.values
  } else { $metrics.http_req_duration }
  $reqs = if ($metrics.http_reqs.PSObject.Properties.Name -contains 'values') {
    $metrics.http_reqs.values
  } else { $metrics.http_reqs }
  $failed = if ($metrics.http_req_failed.PSObject.Properties.Name -contains 'values') {
    $metrics.http_req_failed.values
  } else { $metrics.http_req_failed }

  $p99 = [double]$duration.'p(99)'
  $achieved = [double]$reqs.rate
  $errorRate = [double]$failed.rate

  # A p99 of zero is a broken measurement -- k6 omits p(99) from its default
  # summaryTrendStats -- so it is still fatal here, as it is in bench/summarise.mjs.
  if ($p99 -le 0) { throw "phase '$Label' reported a p99 of $p99; the scenario must set summaryTrendStats" }

  # A rate shortfall is NOT fatal here, and that difference is deliberate. summarise.mjs
  # refuses one, because it publishes headline numbers and a shortfall means the offered
  # rate was never offered. This script exists to compare a healthy configuration against
  # an unhealthy one, and "the generator could not sustain 500/s against the full stack" is
  # the result, not a broken run. Refusing to report it would throw away the finding. So it
  # is reported loudly and carried into the table instead.
  $notes = @()
  if ($achieved -lt $Rate * 0.95) {
    $notes += "achieved $([math]::Round($achieved)) rps of $Rate offered"
    Write-Host ("  WARNING: phase '$Label' sustained only {0:N0} of {1:N0} offered rps" -f $achieved, $Rate) -ForegroundColor Yellow
  }
  if ($errorRate -gt 0.01) {
    $notes += "$([math]::Round($errorRate * 100, 2))% failed"
    Write-Host ("  WARNING: phase '$Label' failed {0:N2}% of requests" -f ($errorRate * 100)) -ForegroundColor Yellow
  }

  # Below half the offered rate the latency figures stop describing the service at all:
  # everything is queue, and the comparison would be between two different experiments.
  if ($achieved -lt $Rate * 0.5) {
    throw "phase '$Label' sustained $([math]::Round($achieved)) rps against $Rate offered; that is not a latency measurement"
  }

  return [pscustomobject]@{
    label    = $Label
    p50      = [double]$duration.med
    p95      = [double]$duration.'p(95)'
    p99      = $p99
    max      = [double]$duration.max
    rps      = $achieved
    samples  = $samples.Count
    cpu      = $cpu
    notes    = $notes
  }
}

try {
  Write-Host '==> busy: the full stack, as `docker compose up` leaves it' -ForegroundColor Cyan
  docker compose up -d | Out-Null
  Start-Sleep -Seconds 15
  $busy = Invoke-Phase -Label 'busy'

  Write-Host ''
  Write-Host "==> quiet: $($Services -join ', ') stopped" -ForegroundColor Cyan
  docker compose stop @Services | Out-Null
  Start-Sleep -Seconds 10
  $quiet = Invoke-Phase -Label 'quiet'

  Write-Host ''
  Write-Host 'latency, same scenario and rate in both phases' -ForegroundColor Cyan
  Write-Host ''
  Write-Host ('| phase | p50 (ms) | p95 (ms) | p99 (ms) | max (ms) | achieved rps | notes |')
  Write-Host ('| --- | ---: | ---: | ---: | ---: | ---: | --- |')
  foreach ($phase in @($busy, $quiet)) {
    Write-Host ('| {0} | {1:N2} | {2:N2} | {3:N2} | {4:N2} | {5:N0} | {6} |' -f `
        $phase.label, $phase.p50, $phase.p95, $phase.p99, $phase.max, $phase.rps, ($phase.notes -join '; '))
  }
  Write-Host ''
  Write-Host ('p99 ratio busy/quiet: {0:N1}x' -f ($busy.p99 / $quiet.p99)) -ForegroundColor Yellow

  Write-Host ''
  Write-Host 'mean CPU percent per container during each phase (100 = one core)' -ForegroundColor Cyan
  Write-Host ''
  Write-Host ('| container | busy | quiet |')
  Write-Host ('| --- | ---: | ---: |')

  $names = @($busy.cpu.Keys + $quiet.cpu.Keys | Sort-Object -Unique)
  $busyTotal = 0.0
  $quietTotal = 0.0
  foreach ($name in $names) {
    $b = if ($busy.cpu.ContainsKey($name)) { ($busy.cpu[$name] | Measure-Object -Average).Average } else { 0 }
    $q = if ($quiet.cpu.ContainsKey($name)) { ($quiet.cpu[$name] | Measure-Object -Average).Average } else { 0 }
    $busyTotal += $b
    $quietTotal += $q
    Write-Host ('| {0} | {1:N1} | {2:N1} |' -f $name, $b, $q)
  }
  Write-Host ('| **total** | **{0:N1}** | **{1:N1}** |' -f $busyTotal, $quietTotal)
  Write-Host ''
  Write-Host ("samples: $($busy.samples) busy, $($quiet.samples) quiet")

  Write-Host ''
  Write-Host '==> restoring the stack' -ForegroundColor DarkGray
  docker compose start @Services | Out-Null
}
finally {
  Pop-Location
}
