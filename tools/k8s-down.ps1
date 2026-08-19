# Deletes the kind cluster.
#
#   pnpm k8s:down
#
# Deletes the cluster outright rather than removing the namespace: the PVCs, the loaded
# images and the control plane are all inside the kind node containers, so removing the
# cluster is the only thing that actually reclaims the disk.
$ErrorActionPreference = 'Stop'
$env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' +
[Environment]::GetEnvironmentVariable('Path', 'User')

kind delete cluster --name shortly
Write-Host 'cluster deleted. `docker compose up -d` to go back to the compose stack.' -ForegroundColor Green
