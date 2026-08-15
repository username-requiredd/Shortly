# The 1 -> N scaling curve, and the evidence for why it stops.
#
#   pnpm k8s:curve
#
# Brief section 16 asks for a scaling curve. The reframed deliverable in PLAN.md asks for
# the curve *plus a bottleneck analysis*, because on a 10-CPU laptop a suspiciously clean
# 4x line would be the less believable artifact. So each point records what the service
# achieved and, at the same moment, where the work went.
#
# Three things make this a measurement rather than a demo:
#
#   1. The HPA is suspended for the duration. Otherwise it moves the independent variable
#      while the experiment is running.
#   2. The generator is pinned to the control-plane node, which runs no application pods.
#      Co-resident load generation is how a scaling curve flattens because the *generator*
#      ran out of CPU, which looks identical to the service saturating.
#   3. A control run offers the identical rate at /health/live. Whatever that achieves is
#      the ceiling of the harness on this machine. Any curve point near it is measuring k6.
[CmdletBinding()]
param(
  [string]$ApiUrl = 'http://api.shortly.localtest.me:8088',
  [string]$Namespace = 'shortly',
  [int[]]$Replicas = @(1, 2, 3, 4, 6),
  [int]$Rate = 4000,
  [string]$Duration = '60s',
  [string]$OutFile = 'bench/results/k8s-scaling-curve.json'
)

$ErrorActionPreference = 'Stop'
$root = Resolve-Path "$PSScriptRoot/.."
$manifestPath = "$root/deploy/k8s/loadtest/curve-test.yaml"

function Step($m) { Write-Host "==> $m" -ForegroundColor Cyan }

# --- Prometheus, for the "where did the work go" half -----------------------------------
# Queried through kubectl exec rather than a port-forward: a port-forward is another
# process to leak and another failure mode midway through a twenty-minute sweep.
function Prom([string]$query) {
  $encoded = [uri]::EscapeDataString($query)
  $raw = kubectl exec -n $Namespace deploy/prometheus -- `
    wget -qO- "http://127.0.0.1:9090/api/v1/query?query=$encoded" 2>$null
  if (-not $raw) { return $null }
  try {
    $parsed = $raw | ConvertFrom-Json
    if ($parsed.data.result.Count -eq 0) { return $null }
    return [double]$parsed.data.result[0].value[1]
  }
  catch { return $null }
}

function RunPoint {
  param([int]$Pods, [string]$Code, [string]$Path, [int]$Status, [string]$Label)

  kubectl delete job -n $Namespace curve-test --ignore-not-found | Out-Null

  $manifest = (Get-Content $manifestPath -Raw).
  Replace('REPLACE_CODE', $Code).
  Replace('REPLACE_RATE', "$Rate").
  Replace('REPLACE_DURATION', $Duration).
  Replace('REPLACE_PATH', $Path).
  Replace('REPLACE_STATUS', "$Status")
  $manifest | kubectl apply -f - | Out-Null

  # Sample the middle of the measured window rather than the end: k6's `measure` scenario
  # starts after the warmup, and a sample taken once the job has finished reads a rate that
  # has already decayed toward zero.
  Start-Sleep -Seconds 55
  $cpu = Prom 'sum(rate(process_cpu_seconds_total{app="redirect"}[30s]))'
  $lag = Prom 'max(nodejs_eventloop_lag_p99_seconds{app="redirect"})'
  # `or vector(0)` on the numerator, and it is not defensive noise. Once the cache is warm
  # the db layer stops emitting entirely, so `sum(rate(...))` over it returns an *empty*
  # vector rather than zero -- and `empty / x` is empty in PromQL, so the whole expression
  # evaluates to nothing. The first run of this sweep reported a hit ratio only for the one
  # point that still had a cold cache, and null for every point where the answer was 100%.
  $hit = Prom '1 - ((sum(rate(shortly_cache_events_total{app="redirect",layer="db",result=~"hit|miss"}[30s])) or vector(0)) / (sum(rate(shortly_cache_events_total{app="redirect",result!~"query|revalidation"}[30s])) > 0))'
  $pgq = Prom '(sum(rate(shortly_cache_events_total{app="redirect",layer="db",result="query"}[30s])) or vector(0))'

  kubectl wait --for=condition=complete --timeout=300s job/curve-test -n $Namespace 2>$null | Out-Null
  $log = kubectl logs -n $Namespace job/curve-test 2>$null | Out-String

  $result = $null
  if ($log -match 'CURVE_RESULT (\{.*\})') { $result = $Matches[1] | ConvertFrom-Json }
  if (-not $result) {
    Write-Host "  no CURVE_RESULT in the job log -- the run produced nothing" -ForegroundColor Red
    return $null
  }

  # Self-checks, because the first run of this sweep published a p99 column that was zero
  # on every row and a hit-ratio column that was null on all but one.
  if ($null -eq $result.p99_ms -or $result.p99_ms -le 0) {
    throw "p99 came back as '$($result.p99_ms)' for $Label. k6 omits p(99) from its " +
    'default trend stats; curve-test.js must set summaryTrendStats.'
  }
  if ($result.achieved_rps -le 0) {
    throw "achieved rps was $($result.achieved_rps) for $Label -- the run served nothing."
  }
  if ($Label -ne 'control' -and $result.failed_rate -gt 0.01) {
    Write-Host ("  WARNING: {0:P1} of requests failed at {1}; this point measures errors, not capacity" -f `
        $result.failed_rate, $Label) -ForegroundColor Yellow
  }

  [pscustomobject]@{
    label             = $Label
    pods              = $Pods
    offered_rps       = $Rate
    achieved_rps      = [math]::Round($result.achieved_rps, 1)
    requests          = [int]$result.requests
    dropped           = [int]$result.dropped_iterations
    failed_rate       = [math]::Round($result.failed_rate, 4)
    p50_ms            = [math]::Round($result.p50_ms, 2)
    p95_ms            = [math]::Round($result.p95_ms, 2)
    p99_ms            = [math]::Round($result.p99_ms, 2)
    max_vus            = [int]$result.max_vus
    redirect_cpu_cores = $(if ($null -ne $cpu) { [math]::Round($cpu, 2) } else { $null })
    eventloop_lag_p99  = $(if ($null -ne $lag) { [math]::Round($lag, 4) } else { $null })
    cache_hit_ratio    = $(if ($null -ne $hit) { [math]::Round($hit, 4) } else { $null })
    db_queries_per_s   = $(if ($null -ne $pgq) { [math]::Round($pgq, 1) } else { $null })
  }
}

# ----------------------------------------------------------------------------------------
Step 'creating a link to drive'
$link = Invoke-RestMethod -Uri "$ApiUrl/api/v1/links" -Method Post `
  -ContentType 'application/json' `
  -Body (@{ longUrl = "https://example.com/curve/$(Get-Random)" } | ConvertTo-Json) `
  -TimeoutSec 30
Write-Host "  short code: $($link.shortCode)"

Step 'suspending the HPA so the replica count stays where it is put'
kubectl delete hpa -n $Namespace redirect --ignore-not-found | Out-Null

$ErrorActionPreference = 'Continue'
$results = @()

try {
  Step "control run: $Rate rps at /health/live with $($Replicas[-1]) pods"
  kubectl scale deployment -n $Namespace redirect --replicas=$($Replicas[-1]) | Out-Null
  kubectl rollout status deployment/redirect -n $Namespace --timeout=300s | Out-Null
  $control = RunPoint -Pods $Replicas[-1] -Code $link.shortCode -Path '/health/live' -Status 200 -Label 'control'
  if ($control) { $results += $control }

  foreach ($n in $Replicas) {
    Step "$n pod(s)"
    kubectl scale deployment -n $Namespace redirect --replicas=$n | Out-Null
    kubectl rollout status deployment/redirect -n $Namespace --timeout=300s | Out-Null
    # Settle: freshly started pods have a cold L1 and an unwarmed JIT, and the warmup
    # scenario inside the job is short.
    Start-Sleep -Seconds 15
    $point = RunPoint -Pods $n -Code $link.shortCode -Path "/$($link.shortCode)" -Status 302 -Label "$n-pods"
    if ($point) { $results += $point }
  }
}
finally {
  Step 'restoring the HPA'
  kubectl apply -f "$root/deploy/k8s/monitoring/hpa.yaml" | Out-Null
  kubectl delete job -n $Namespace curve-test --ignore-not-found | Out-Null
}

# ----------------------------------------------------------------------------------------
Write-Host ''
Write-Host ('{0,-8} {1,5} {2,9} {3,9} {4,7} {5,8} {6,8} {7,7} {8,8} {9,6}' -f `
    'point', 'pods', 'rps', 'rps/pod', 'eff', 'p50ms', 'p99ms', 'cores', 'loopLag', 'hit%')
Write-Host ('-' * 84)
$base = ($results | Where-Object { $_.label -eq '1-pods' } | Select-Object -First 1)
foreach ($r in $results) {
  $perPod = if ($r.pods -gt 0) { [math]::Round($r.achieved_rps / $r.pods, 1) } else { 0 }
  # Scaling efficiency against the single-pod point: 1.00 would be linear. This is the
  # column the bottleneck analysis is about.
  $eff = if ($base -and $r.label -ne 'control' -and $base.achieved_rps -gt 0) {
    [math]::Round(($r.achieved_rps / $r.pods) / $base.achieved_rps, 2)
  }
  else { '-' }

  Write-Host ('{0,-8} {1,5} {2,9} {3,9} {4,7} {5,8} {6,8} {7,7} {8,8} {9,6}' -f `
      $r.label, $r.pods, $r.achieved_rps, $perPod, $eff, $r.p50_ms, $r.p99_ms,
    $r.redirect_cpu_cores, $r.eventloop_lag_p99,
    $(if ($null -ne $r.cache_hit_ratio) { [math]::Round($r.cache_hit_ratio * 100, 1) } else { '-' }))
}

$ctrl = ($results | Where-Object { $_.label -eq 'control' } | Select-Object -First 1)
$peak = ($results | Where-Object { $_.label -ne 'control' } | Sort-Object achieved_rps -Descending | Select-Object -First 1)
if ($ctrl -and $peak) {
  Write-Host ''
  $margin = [math]::Round(($ctrl.achieved_rps / $peak.achieved_rps), 2)
  Write-Host ("harness ceiling {0} rps vs best service point {1} rps ({2}x headroom)" -f `
      $ctrl.achieved_rps, $peak.achieved_rps, $margin)
  if ($margin -lt 1.3) {
    Write-Host 'WARNING: the service is within 30% of the harness ceiling. The flattening at the' -ForegroundColor Yellow
    Write-Host '         top of this curve cannot be attributed to the service alone.' -ForegroundColor Yellow
  }
}

$dir = Split-Path "$root/$OutFile" -Parent
if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Force $dir | Out-Null }
$results | ConvertTo-Json -Depth 4 | Set-Content "$root/$OutFile" -Encoding ascii
Write-Host ''
Write-Host "written to $OutFile" -ForegroundColor Green
