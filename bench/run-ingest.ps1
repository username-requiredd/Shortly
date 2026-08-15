<#
.SYNOPSIS
  Measures sustained ingest throughput against a pre-loaded backlog.

.DESCRIPTION
  Stops the consumers, produces the whole event set into clicks.raw, then starts the
  consumers and times the drain.

  The two phases have to be separate. With the consumers running during production they
  drain as fast as the producer fills, the timer catches only the tail, and the reported
  rate is meaningless -- the first attempt at this measurement reported 88,000 events/sec
  that way, which was the drain of a few thousand leftovers rather than the pipeline's
  actual capacity.

  -Replicas exercises the consumer-group scaling path: 12 partitions means up to 12
  consumers, and this is how that claim gets a number rather than an assertion.
#>
[CmdletBinding()]
param(
  [int]$Events = 300000,
  [int]$Replicas = 1,
  [int]$BatchSize = 1000
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $repoRoot

try {
  Write-Host "stopping consumers so a real backlog can build..." -ForegroundColor Cyan
  docker compose stop ingest | Out-Null

  node (Join-Path $PSScriptRoot 'ingest-throughput.mjs') --produce --events $Events

  Write-Host "starting $Replicas consumer replica(s)" -ForegroundColor Cyan
  $env:INGEST_BATCH_SIZE = "$BatchSize"
  docker compose up -d --scale ingest=$Replicas ingest | Out-Null

  node (Join-Path $PSScriptRoot 'ingest-throughput.mjs') --drain --events $Events
}
finally {
  Remove-Item env:INGEST_BATCH_SIZE -ErrorAction SilentlyContinue
  Pop-Location
}
