# Rolls the redirect Deployment while traffic is flowing, and reports whether anything
# was dropped.
#
#   pnpm k8s:drain-test
#
# Also checks the other half of the promise. A redirect that succeeds still emits a click
# event into an in-process ring buffer, and Phase 4's "zero loss on clean shutdown" says
# those survive a SIGTERM. So the click-event count is compared before and after: a rollout
# that serves every request but loses the events of the pods it replaced has only half
# worked, and the HTTP result alone would not show it.
[CmdletBinding()]
param(
  [string]$ApiUrl = 'http://api.shortly.localtest.me:8088',
  [string]$Namespace = 'shortly',
  [int]$RestartAfterSeconds = 40
)

$ErrorActionPreference = 'Stop'

Write-Host 'creating a link to drive...' -ForegroundColor Cyan
$link = Invoke-RestMethod -Uri "$ApiUrl/api/v1/links" -Method Post `
  -ContentType 'application/json' `
  -Body (@{ longUrl = "https://example.com/drain-test/$(Get-Random)" } | ConvertTo-Json) `
  -TimeoutSec 30
Write-Host "  short code: $($link.shortCode)"

kubectl delete job -n $Namespace drain-test --ignore-not-found | Out-Null

$manifest = Get-Content "$PSScriptRoot/../deploy/k8s/loadtest/drain-test.yaml" -Raw
$manifest = $manifest.Replace('value: REPLACE_ME', "value: $($link.shortCode)")
$manifest | kubectl apply -f - | Out-Null

$ErrorActionPreference = 'Continue'

Write-Host "traffic started; rolling the deployment in ${RestartAfterSeconds}s..." -ForegroundColor Cyan
Start-Sleep -Seconds $RestartAfterSeconds

$rollStart = Get-Date
kubectl rollout restart deployment -n $Namespace redirect | Out-Null
kubectl rollout status deployment -n $Namespace redirect --timeout=300s
$rollSeconds = [int]((Get-Date) - $rollStart).TotalSeconds
Write-Host "rollout completed in ${rollSeconds}s" -ForegroundColor Cyan

Write-Host 'waiting for the load job to finish...' -ForegroundColor Cyan
kubectl wait --for=condition=complete --timeout=300s job/drain-test -n $Namespace 2>$null | Out-Null

$log = kubectl logs -n $Namespace job/drain-test 2>$null

Write-Host ''
Write-Host '--- k6 result ---' -ForegroundColor Cyan
$log | Select-String -Pattern 'http_reqs|http_req_failed|checks_total|checks_succeeded|checks\.|is 302|iterations\.'

# The threshold is the verdict. k6 exits non-zero when one fails, but the Job's own status
# is easier to misread than the line itself, so it is pulled out explicitly.
$failedLine = $log | Select-String -Pattern 'http_req_failed' | Select-Object -First 1
Write-Host ''
if ($failedLine -match '0\.00%') {
  Write-Host "PASS  no requests dropped across a rolling restart (rollout took ${rollSeconds}s)" -ForegroundColor Green
}
else {
  Write-Host "FAIL  requests were dropped during the rollout: $failedLine" -ForegroundColor Red
}

Write-Host ''
Write-Host '--- click events (Phase 4 drain guarantee) ---' -ForegroundColor Cyan

# How many requests actually got a 302. Only those emit a click event, so this is the
# number the pipeline is accountable for -- not the number k6 sent.
$served = 0
if (($log | Out-String) -match 'checks\.+:\s*[\d.]+%\s+(\d+) out of') { $served = [int]$Matches[1] }

# Read the durable rows, not the analytics endpoint. The endpoint answers from rollups and
# defaults to excluding bots, so it can report zero for a pipeline that lost nothing --
# which is exactly what the first version of this check did.
Write-Host '  waiting for the pipeline to drain...'
$previous = -1
for ($i = 0; $i -lt 30; $i++) {
  Start-Sleep -Seconds 5
  $rows = [int](kubectl exec -n $Namespace postgres-0 -- psql -U shortly -d shortly -t -A -c `
      "SELECT count(*) FROM click_events WHERE link_id = '$($link.id)'" 2>$null)
  if ($rows -eq $previous -and $rows -gt 0) { break }
  $previous = $rows
}

Write-Host "  requests served (302): $served"
Write-Host "  click events written:  $previous"

if ($served -gt 0 -and $previous -ge $served) {
  Write-Host "PASS  every served redirect produced a durable click event" -ForegroundColor Green
}
else {
  Write-Host "FAIL  $($served - $previous) click event(s) missing after the rollout" -ForegroundColor Red
}
