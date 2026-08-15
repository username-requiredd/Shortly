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

    - Thresholds are compared against fixed budgets, not against yesterday. Comparing to a
      previous run needs a stable baseline this hardware does not have; a thermally
      throttled laptop would produce a "regression" any afternoon it was warm.

.EXAMPLE
  pnpm bench:suite
  pnpm bench:suite -Strict          # rates at the knee, for a release check
#>
[CmdletBinding()]
param(
  [int]$Rate = 800,
  [string]$Duration = '60s',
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
$scenarios = @(
  @{ name = 'redirect-hot'; script = 'redirect-hot.js'; rate = $Rate }
  @{ name = 'redirect-cold'; script = 'redirect-cold.js'; rate = [int]($Rate / 2) }
  @{ name = 'redirect-scan'; script = 'redirect-scan.js'; rate = $Rate }
  @{ name = 'create-links'; script = 'create-links.js'; rate = 20 }
  @{ name = 'mixed'; script = 'mixed.js'; rate = $Rate }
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

  foreach ($s in $scenarios) {
    Write-Host ''
    Write-Host "==> $($s.name) at $($s.rate)/s for $Duration" -ForegroundColor Cyan

    $output = docker compose --profile bench run --rm `
      -e RATE=$($s.rate) -e DURATION=$Duration `
      k6 run --quiet "/bench/$($s.script)" 2>&1
    $output | ForEach-Object { $_ }

    $crossed = $output | Select-String 'thresholds on metrics'
    $ok = -not $crossed
    if (-not $ok) { $failed += $s.name }

    $results += [pscustomobject]@{
      scenario = $s.name
      rate     = $s.rate
      duration = $Duration
      passed   = $ok
    }

    Write-Host $(if ($ok) { "PASS  $($s.name)" } else { "FAIL  $($s.name)" }) `
      -ForegroundColor $(if ($ok) { 'Green' } else { 'Red' })
  }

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
