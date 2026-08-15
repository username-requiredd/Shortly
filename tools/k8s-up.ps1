# Creates the kind cluster and brings the whole stack up from nothing.
#
#   pnpm k8s:up
#
# Idempotent: re-running against an existing cluster reloads images and re-applies, which
# is the normal inner loop after a rebuild.
[CmdletBinding()]
param(
  [switch]$SkipImages,
  [switch]$Recreate
)

$ErrorActionPreference = 'Stop'
$root = Resolve-Path "$PSScriptRoot/.."
$cluster = 'shortly'

# winget puts kind on the machine PATH, which a shell started before the install will not
# have. Picking it up explicitly avoids "kind is not recognized" on a fresh terminal.
$env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' +
[Environment]::GetEnvironmentVariable('Path', 'User')

function Step($message) { Write-Host "==> $message" -ForegroundColor Cyan }

if ($Recreate) {
  Step 'deleting the existing cluster'
  kind delete cluster --name $cluster
}

$existing = (kind get clusters 2>$null) -split '\r?\n' | Where-Object { $_ -eq $cluster }
if (-not $existing) {
  Step 'creating the kind cluster (1 control-plane + 2 workers)'
  kind create cluster --config "$root/deploy/k8s/kind-cluster.yaml" --wait 180s
}
else {
  Step "cluster '$cluster' already exists"
}

kubectl config use-context "kind-$cluster" | Out-Null

if (-not $SkipImages) {
  # Loaded from the host daemon rather than pulled by the nodes. Two reasons: the service
  # images are built locally and exist nowhere else, and the third-party ones are already
  # on the host from docker compose -- letting containerd re-pull them took over seven
  # minutes on a flaky connection and looked exactly like a hung cluster.
  #
  # Workers only. The control plane is tainted and runs no application pods, so loading
  # there is a third of the time and disk for nothing.
  $images = @(
    'shortly-redirect:latest'
    'shortly-api:latest'
    'shortly-ingest:latest'
    'shortly-aggregator:latest'
    'shortly-web:latest'
    'postgres:17-alpine'
    'redis/redis-stack-server:7.4.0-v3'
    'redpandadata/redpanda:v24.2.18'
    'minio/minio:RELEASE.2025-04-22T22-12-26Z'
    'grafana/k6:0.55.0'
  )

  foreach ($image in $images) {
    $present = docker image inspect $image 2>$null
    if (-not $present) {
      Write-Host "  skipping $image (not on the host; run 'docker compose build' first)" -ForegroundColor Yellow
      continue
    }
    Step "loading $image"
    kind load docker-image $image --name $cluster --nodes "$cluster-worker,$cluster-worker2"
  }
}

Step 'installing ingress-nginx (pinned, with the placement patch)'
kubectl apply -k "$root/deploy/k8s/ingress-nginx"

Step 'waiting for the ingress admission webhook'
# The Ingress in base/ is rejected until this is serving, and the error names a webhook
# rather than a timing problem, so it reads like a misconfiguration.
kubectl wait --namespace ingress-nginx `
  --for=condition=ready pod `
  --selector=app.kubernetes.io/component=controller `
  --timeout=300s

Step 'applying the application'
kubectl apply -k "$root/deploy/k8s/base"

Step 'applying monitoring and autoscaling'
kubectl apply -k "$root/deploy/k8s/monitoring"

Step 'waiting for the migration Job'
kubectl wait --namespace shortly --for=condition=complete job/shortly-migrate --timeout=300s

Step 'waiting for the workloads'
$ErrorActionPreference = 'Continue'
foreach ($d in 'redirect', 'api', 'ingest', 'aggregator', 'web') {
  kubectl rollout status deployment/$d -n shortly --timeout=300s
}

Write-Host ''
kubectl get pods -n shortly
Write-Host ''
kubectl get hpa -n shortly
Write-Host ''
Write-Host 'dashboard  http://app.shortly.localtest.me:8088' -ForegroundColor Green
Write-Host 'api        http://api.shortly.localtest.me:8088' -ForegroundColor Green
Write-Host 'redirects  http://go.shortly.localtest.me:8088/<code>' -ForegroundColor Green
