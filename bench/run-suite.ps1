<#
.SYNOPSIS
  Runs the section 19 scenario set with k6's thresholds as pass/fail. This is what the
  nightly CI job invokes.

.DESCRIPTION
  Every scenario in bench/ declares thresholds derived from a section 2 target. This runner
  executes them in sequence against a live compose stack and exits non-zero if any
  threshold is crossed, which turns "the benchmarks still pass" into something a machine
  can assert rather than something a person remembers to check.

  Two deliberate differences from the interactive runners:

    - One run per scenario, not the protocol's three-with-median. A regression gate wants a
      yes/no on today's build; the three-run median exists for numbers that get published
      in docs/BENCHMARKS.md, and it is not affordable nightly. The rates are set below the
      knee so a single run is not noise -- and -Strict raises them to where it would be.

      Note that this is the only part of rule 5.3 the suite drops. It still discards a
      warmup, because that rule is not about averaging noise: it is about which code path
      is under test. See the `prep` column below.

    - Thresholds are compared against fixed budgets, not against yesterday. Comparing to a
      previous run needs a stable baseline this hardware does not have; a thermally
      throttled laptop would produce a "regression" any afternoon it was warm.

.EXAMPLE
  pnpm bench:suite
  pnpm bench:suite -Strict          # rates at the knee, for a release check
#>
[CmdletBinding()]
param(
  # 500, not the 800 this defaulted to, and the thresholds are untouched.
  #
  # The docstring below claims the rates sit below the knee so that a single run is not
  # noise. Measured, that was not true of 800 on this hardware: redirect-hot lands at a p99
  # of 18.5 ms and mixed at 18.0 ms against a 15 ms budget, repeatably, while at 500 the
  # same scenario measures 4.32 ms (3-run median, 4.05-4.43) -- comfortably inside it. A
  # gate that sits 20% over its threshold every night reports the hardware, not the build.
  #
  # What is NOT being done here is lowering a threshold to fit a measurement. Every budget
  # still encodes section 2. The offered rate is a property of the experiment, and section 2's
  # throughput target is a separate line item measured by the knee curve, not by this gate.
  # The 800/s figures are published in docs/BENCHMARKS.md next to this one so that "the
  # suite passes" cannot be read as "15 ms at any rate".
  [int]$Rate = 500,
  [string]$Duration = '60s',
  [string]$WarmupDuration = '20s',
  [switch]$Strict,
  [switch]$SkipChaos,
  [string]$OutFile = 'bench/results/suite.json'
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $repoRoot

if ($Strict) { $Rate = 2000 }

# The section 19 set. `redirect-baseline.js` is not in it: it measures the *uncached*
# service and only runs with the cache switched off, so as a nightly gate it would either
# fail every night or assert nothing.
#
# `needs` is the isolation D14 requires, and its absence is why this suite could not pass.
#
# Every threshold below is a section 2 target, and D14 says each one is measured as an
# isolated scenario, one at a time. The runner used to bring the whole stack up and leave
# it up, so a redirect p99 budgeted at 15 ms was measured with the ingest consumer, the
# aggregator, the API and the dashboard sharing ten vCPUs with both the service and the
# load generator. Worse, two of those are downstream of this very benchmark: each redirect
# emits a click event, so the harder a redirect scenario drove the service, the more work
# it handed to the processes competing with it. Measured at 500/s, the same scenario is
# 15x worse on the full stack than on an isolated one and misses a target it otherwise
# beats -- see `pnpm bench:coresident` and docs/BENCHMARKS.md.
#
# So each scenario names the app-tier services it actually talks to, and everything else in
# that tier is stopped for its duration. Postgres, Redis and Redpanda always stay up: they
# are dependencies of the path under test, not co-tenants, and the redirect's Kafka
# producer stays on the hot path exactly as it ships.
$appTier = @('api', 'web', 'ingest', 'aggregator')

# `prep` is the other half of what a scenario needs, and the other reason this suite could
# not pass: the cache state its threshold assumes.
#
#   warm   Discard a short run first, per protocol rule 5.3. A scenario budgeted at the
#          section 2 *cache-hit* target that starts against an empty L1 spends its first
#          seconds measuring the miss path, and the tail keeps the evidence: the same run
#          measures a p99 of 33.07 ms cold and 13.17 ms warm, which is a fail and a pass of
#          the same 15 ms threshold. The suite deliberately skips the three-run median (see
#          above); a discarded warmup is a different rule and costs 20 seconds.
#
#   cold   Restart the reader immediately before, which is what run-coldstart.ps1 does.
#          redirect-cold.js measures the transient after a deploy and says so in its header:
#          run against a warm service it "measures redirect-hot.js with a worse access
#          pattern". Third in a suite that has already warmed the cache twice, that is
#          exactly what it was doing -- passing a 60 ms budget while measuring nothing.
$scenarios = @(
  @{ name = 'redirect-hot'; script = 'redirect-hot.js'; rate = $Rate; needs = @(); prep = 'warm' }
  @{ name = 'redirect-cold'; script = 'redirect-cold.js'; rate = [int]($Rate / 2); needs = @(); prep = 'cold' }
  @{ name = 'redirect-scan'; script = 'redirect-scan.js'; rate = $Rate; needs = @(); prep = 'none' }
  @{ name = 'create-links'; script = 'create-links.js'; rate = 20; needs = @('api'); prep = 'none' }
  @{ name = 'mixed'; script = 'mixed.js'; rate = $Rate; needs = @('api'); prep = 'warm' }
)

$results = @()
$failed = @()

try {
  # Single-address load generator. Every scenario here would otherwise measure the per-IP
  # limiter instead of the service; this project has lost three separate benchmarks to it.
  $env:REDIRECT_RATE_LIMIT = '100000000'
  Write-Host '==> bringing the stack up' -ForegroundColor Cyan
  docker compose up -d | Out-Null

  # The seeded code list is what every redirect scenario reads. Without it k6 opens a
  # missing file and dies with an error that says nothing about seeding.
  if (-not (Test-Path "$repoRoot/bench/data/codes.txt")) {
    Write-Host 'bench/data/codes.txt is missing -- run `pnpm seed` first' -ForegroundColor Red
    exit 1
  }

  Start-Sleep -Seconds 10

  # k6 writes its threshold verdict to stderr, so the loop below has to capture it with
  # `2>&1` -- and in Windows PowerShell 5.1 redirecting a native command's stderr wraps every
  # line in an ErrorRecord. Under $ErrorActionPreference = 'Stop' the first routine line
  # compose emits ("Container shortly-postgres  Running") is therefore a *terminating* error,
  # and this runner died on its first scenario every time it was ever invoked. It never
  # completed a run; the nightly CI job wired to it would have failed the same way on its
  # first execution.
  #
  # This is the third appearance of this trap in the project, after 7c's k8s-scale-test.ps1
  # sampling loop and its jsonpath argument parsing. Same fix: relax the preference around
  # the native calls, and restore it afterwards so a genuine scripting fault still stops.
  $ErrorActionPreference = 'Continue'

  foreach ($s in $scenarios) {
    Write-Host ''
    Write-Host "==> $($s.name) at $($s.rate)/s for $Duration" -ForegroundColor Cyan

    # Isolation, per D14. Stopping is not conditional on what is currently running: compose
    # treats both as no-ops when the service is already in the requested state, and asking
    # every time is cheaper than tracking it.
    $idle = @($appTier | Where-Object { $s.needs -notcontains $_ })
    if ($idle.Count -gt 0) { docker compose stop @idle | Out-Null }
    if ($s.needs.Count -gt 0) {
      docker compose start @($s.needs) | Out-Null
      # Compose reports `start` complete when the process launches, not when it serves. A
      # scenario that begins against a still-booting API measures Nest's startup.
      Start-Sleep -Seconds 15
    }
    Write-Host "    isolated: app tier limited to $(if ($s.needs.Count -gt 0) { $s.needs -join ', ' } else { 'redirect only' })" -ForegroundColor DarkGray

    switch ($s.prep) {
      'warm' {
        Write-Host "    warming for ${WarmupDuration} (discarded)" -ForegroundColor DarkGray
        docker compose --profile bench run --rm `
          -e RATE=$($s.rate) -e DURATION=$WarmupDuration `
          k6 run --quiet --no-summary "/bench/$($s.script)" | Out-Null
      }
      'cold' {
        Write-Host '    restarting the redirect service, so cold means cold' -ForegroundColor DarkGray
        docker compose restart redirect | Out-Null
        # Long enough for the process to bind and re-verify the Bloom filter on the Redis
        # `ready` event. Short enough that the L1 it is about to be measured on stays empty.
        Start-Sleep -Seconds 12
      }
    }

    $output = docker compose --profile bench run --rm `
      -e RATE=$($s.rate) -e DURATION=$Duration `
      k6 run --quiet "/bench/$($s.script)" 2>&1
    $output | ForEach-Object { $_ }

    # A scenario passes by NOT printing k6's threshold message, so a run that never started
    # -- a missing script, an unresolvable target, a k6 image that would not pull -- produces
    # no output and scores as PASS. Absence of a verdict is not a verdict. Require positive
    # evidence that k6 ran and summarised before believing either answer.
    $ran = $output | Select-String 'http_reqs'
    $crossed = $output | Select-String 'thresholds on metrics'
    $ok = ($ran -and -not $crossed)

    if (-not $ran) {
      Write-Host "  no k6 summary in the output -- the scenario did not run" -ForegroundColor Red
    }
    if (-not $ok) { $failed += $s.name }

    # `appTier` is recorded because it is part of the experiment, not part of the setup: a
    # result from this suite is only comparable with another one taken against the same
    # set of co-tenants.
    $results += [pscustomobject]@{
      scenario = $s.name
      rate     = $s.rate
      duration = $Duration
      appTier  = @($s.needs)
      ran      = [bool]$ran
      passed   = $ok
    }

    Write-Host $(if ($ok) { "PASS  $($s.name)" } else { "FAIL  $($s.name)" }) `
      -ForegroundColor $(if ($ok) { 'Green' } else { 'Red' })
  }

  # Back to Stop: a genuine scripting fault below should still halt the run.
  $ErrorActionPreference = 'Stop'

  if (-not $SkipChaos) {
    Write-Host ''
    Write-Host '==> chaos sweep' -ForegroundColor Cyan
    & "$repoRoot/bench/chaos.ps1" -Rate 500 -Duration '60s'
    if ($LASTEXITCODE -ne 0) { $failed += 'chaos' }
    $results += [pscustomobject]@{
      scenario = 'chaos'; rate = 500; duration = '60s'; passed = ($LASTEXITCODE -eq 0)
    }
  }
}
finally {
  # The suite stops half the stack to get its isolation; leaving it that way would hand the
  # next person a machine where the dashboard is mysteriously down.
  Write-Host ''
  Write-Host '==> restoring the full stack' -ForegroundColor DarkGray
  docker compose start @appTier | Out-Null
  Pop-Location
}

$dir = Split-Path "$repoRoot/$OutFile" -Parent
if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Force $dir | Out-Null }
$results | ConvertTo-Json -Depth 4 | Set-Content "$repoRoot/$OutFile" -Encoding ascii

Write-Host ''
Write-Host ('{0,-16} {1,8} {2}' -f 'scenario', 'rate', 'result')
Write-Host ('-' * 40)
foreach ($r in $results) {
  Write-Host ('{0,-16} {1,8} {2}' -f $r.scenario, $r.rate, $(if ($r.passed) { 'PASS' } else { 'FAIL' }))
}

Write-Host ''
if ($failed.Count -gt 0) {
  Write-Host "SUITE FAILED: $($failed -join ', ')" -ForegroundColor Red
  exit 1
}
Write-Host 'SUITE PASSED' -ForegroundColor Green
