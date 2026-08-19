<#
.SYNOPSIS
  Runs the same Zipfian workload against four cache configurations of the same image.

.DESCRIPTION
  This produces the four-row before/after table in docs/BENCHMARKS.md -- the caching story
  told in numbers rather than asserted.

    1. no cache      no Redis, L1 disabled. Every request is a database query.
    2. L2 only       Redis, L1 disabled. Every request costs a Redis round trip.
    3. L1 + L2       both, but stale-while-revalidate off: an expired entry blocks.
    4. L1 + L2 + SWR both, expired entries served stale while refreshed behind.

  Rows 2-4 run with a 10-second L2 TTL rather than the production hour. At an hour, no
  entry would expire inside a 60-second run and rows 3 and 4 would be identical by
  construction -- the SWR path would never execute. Ten seconds makes expiry happen often
  enough to measure. Row 1 has no cache so TTL is irrelevant to it.

  Each configuration recreates the redirect container (clearing L1), warms up for 20s,
  then runs three measured 60s passes.
#>
[CmdletBinding()]
param(
  [int]$Rate = 1000,
  [string]$Duration = '60s',
  [string]$Script = 'redirect-hot.js',
  # Re-run a single configuration, e.g. -Only layer1-nocache
  [string]$Only = ''
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $repoRoot

$configs = @(
  @{ Label = 'layer1-nocache'; Vars = @{ REDIRECT_REDIS_URL = 'none'; CACHE_L1_TTL_MS = '0' } },
  @{ Label = 'layer2-l2only'; Vars = @{ CACHE_L1_TTL_MS = '0'; CACHE_L2_TTL_SECONDS = '10'; CACHE_REFRESH_AFTER_RATIO = '1' } },
  @{ Label = 'layer3-l1l2'; Vars = @{ CACHE_L1_TTL_MS = '5000'; CACHE_L2_TTL_SECONDS = '10'; CACHE_REFRESH_AFTER_RATIO = '1' } },
  @{ Label = 'layer4-l1l2swr'; Vars = @{ CACHE_L1_TTL_MS = '5000'; CACHE_L2_TTL_SECONDS = '10'; CACHE_REFRESH_AFTER_RATIO = '0.8' } }
)

$tracked = @('REDIRECT_REDIS_URL', 'CACHE_L1_TTL_MS', 'CACHE_L2_TTL_SECONDS', 'CACHE_REFRESH_AFTER_RATIO')

# A load generator is a single address, so the per-IP redirect ceiling would throttle the
# measurement rather than the service under test.
$env:REDIRECT_RATE_LIMIT = '100000000'

function Clear-Tracked {
  foreach ($name in $script:tracked) {
    Remove-Item "env:$name" -ErrorAction SilentlyContinue
  }
}

try {
  New-Item -ItemType Directory -Force -Path (Join-Path $PSScriptRoot 'results\raw') | Out-Null

  foreach ($config in $configs) {
    if ($Only -ne '' -and $config.Label -ne $Only) { continue }

    Clear-Tracked
    foreach ($entry in $config.Vars.GetEnumerator()) {
      Set-Item "env:$($entry.Key)" $entry.Value
    }

    Write-Host ''
    Write-Host "=== $($config.Label) ===" -ForegroundColor Cyan
    docker compose up -d --force-recreate redirect | Out-Null
    Start-Sleep -Seconds 10

    docker compose --profile bench run --rm -e RATE=$Rate -e DURATION=20s k6 `
      run --quiet --no-summary "/bench/$Script" | Out-Null

    for ($i = 1; $i -le 3; $i++) {
      docker compose --profile bench run --rm -e RATE=$Rate -e DURATION=$Duration k6 `
        run --quiet --summary-export "/bench/results/raw/$($config.Label)-$i.json" "/bench/$Script" | Out-Null
    }

    # Cache counters are read straight from the service, so the hit ratio in the table is
    # what the cache itself observed rather than something inferred.
    $stats = (Invoke-WebRequest -Uri 'http://localhost:8080/internal/cache-stats' -UseBasicParsing).Content
    # Note the dot, not a dash: the summariser globs "<label>-*.json", so a dash here
    # would make it try to parse the stats file as a k6 run summary.
    $stats | Out-File -FilePath (Join-Path $PSScriptRoot "results\raw\$($config.Label).stats.json") -Encoding ascii
    Write-Host $stats -ForegroundColor DarkGray

    node (Join-Path $PSScriptRoot 'summarise.mjs') $config.Label $Rate
  }
}
finally {
  Clear-Tracked
  # No `2>&1`: it makes compose's routine stderr a terminating error under 'Stop'.
  docker compose up -d --force-recreate redirect | Out-Null
  Pop-Location
}
