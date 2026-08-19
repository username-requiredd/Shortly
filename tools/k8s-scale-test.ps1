# Runs the in-cluster scale test and reports what the HPA did.
#
#   pnpm k8s:scale-test
#
# Creates a link through the API, substitutes its code into the k6 Job, runs it, and
# samples the HPA and the replica count every few seconds so the scale-up is a recorded
# observation rather than something you had to be watching for.
#
# The code is substituted rather than set afterwards because a Job's pod template is
# immutable -- `kubectl set env job/...` fails, which is how this script came to exist.
[CmdletBinding()]
param(
  [string]$ApiUrl = 'http://api.shortly.localtest.me:8088',
  [string]$Namespace = 'shortly',
  [int]$SampleSeconds = 10
)

$ErrorActionPreference = 'Stop'

Write-Host 'creating a link to drive...' -ForegroundColor Cyan
$link = Invoke-RestMethod -Uri "$ApiUrl/api/v1/links" -Method Post `
  -ContentType 'application/json' `
  -Body (@{ longUrl = "https://example.com/scale-test/$(Get-Random)" } | ConvertTo-Json) `
  -TimeoutSec 30
Write-Host "  short code: $($link.shortCode)"

# Warm the caches before measuring. A cold L1 makes the first seconds of the run a
# database benchmark, and the HPA would be reacting to a transient that says nothing about
# steady-state capacity.
Write-Host 'warming the cache...' -ForegroundColor Cyan
for ($i = 0; $i -lt 20; $i++) {
  try { Invoke-WebRequest -UseBasicParsing "$ApiUrl/api/v1/links/$($link.id)" -TimeoutSec 10 | Out-Null } catch { }
}

kubectl delete job -n $Namespace scale-test --ignore-not-found | Out-Null

$manifest = Get-Content "$PSScriptRoot/../deploy/k8s/loadtest/scale-test.yaml" -Raw
$manifest = $manifest.Replace('value: REPLACE_ME', "value: $($link.shortCode)")
$manifest | kubectl apply -f - | Out-Null

Write-Host 'scale test running. sampling the autoscaler...' -ForegroundColor Cyan
Write-Host ''
Write-Host ('{0,-9} {1,-14} {2,-9} {3}' -f 'elapsed', 'hpa target', 'replicas', 'ready pods')
Write-Host ('-' * 58)

# kubectl writes to stderr routinely, and with $ErrorActionPreference = 'Stop' that turns
# an empty jsonpath result into a terminating error that kills the sampling loop on its
# first iteration. The first version of this script did exactly that and reported a single
# sample taken after the run had already finished -- a monitoring loop that monitored
# nothing. Sampling runs with the preference relaxed.
$ErrorActionPreference = 'Continue'

$started = Get-Date
$peak = 0
$samples = 0
while ($true) {
  $elapsed = [int]((Get-Date) - $started).TotalSeconds

  $phase = (kubectl get job -n $Namespace scale-test -o jsonpath='{.status.conditions[0].type}' 2>$null)
  $hpa = (kubectl get hpa -n $Namespace redirect -o jsonpath='{.status.currentMetrics[0].pods.current.averageValue}' 2>$null)
  $desired = (kubectl get hpa -n $Namespace redirect -o jsonpath='{.status.desiredReplicas}' 2>$null)
  # A flat jsonpath, not a {range}{end} loop emitting {"\n"}. That form returns nothing at
  # all through PowerShell -- the embedded escape does not survive argument parsing -- so
  # the column silently read 0 ready pods for an entire run while three were serving.
  # Space-separated output split here instead.
  $ready = @((kubectl get pods -n $Namespace -l app.kubernetes.io/name=redirect `
        -o 'jsonpath={.items[*].status.containerStatuses[0].ready}' 2>$null) -split '\s+' |
    Where-Object { $_ -eq 'true' }).Count

  if ([int]$desired -gt $peak) { $peak = [int]$desired }
  $samples++

  Write-Host ('{0,-9} {1,-14} {2,-9} {3}' -f "${elapsed}s", "$hpa/800", $desired, $ready)

  if ($phase -eq 'Complete' -or $phase -eq 'Failed') { break }
  if ($elapsed -gt 600) { Write-Host 'timed out waiting for the job'; break }
  Start-Sleep -Seconds $SampleSeconds
}

# A run that produced one sample measured nothing, whatever the peak says.
if ($samples -lt 5) {
  Write-Host "only $samples sample(s) taken -- the loop is broken, not the autoscaler" -ForegroundColor Red
}

Write-Host ''
Write-Host "peak desired replicas: $peak" -ForegroundColor Green
Write-Host ''
kubectl logs -n $Namespace job/scale-test --tail=40
