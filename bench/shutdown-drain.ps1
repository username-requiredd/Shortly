<#
.SYNOPSIS
  Proves that a clean shutdown loses no click events.

.DESCRIPTION
  The third Phase 4 definition-of-done condition. Click events are buffered in memory and
  flushed in batches, which is what keeps the redirect path fast -- and which means a
  process that exits carelessly drops whatever it was holding.

  To make the test meaningful the flush interval is raised to a minute and the batch size
  above the number of events sent, so nothing flushes on its own: every event is still in
  the ring buffer when SIGTERM arrives. If the drain-on-shutdown path did not work, the
  count would come back at zero.

  `docker compose stop` sends SIGTERM and waits out the grace period, which is exactly the
  signal Kubernetes sends before terminating a pod.
#>
[CmdletBinding()]
param(
  [int]$Clicks = 400
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $repoRoot

try {
  Write-Host 'creating a dedicated link so the events can be counted exactly...' -ForegroundColor Cyan
  docker exec shortly-redis redis-cli --scan --pattern 'rl:ip-create:*' | ForEach-Object {
    if ($_) { docker exec shortly-redis redis-cli DEL $_ | Out-Null }
  }

  $body = "$env:TEMP\drain-link.json"
  '{"longUrl":"https://example.com/shutdown-drain-test"}' | Out-File -FilePath $body -Encoding ascii -NoNewline
  # API_PORT, not a hardcoded 3000. This repo's own .env publishes the API on 3001 because
  # something else owns 3000 on the dev box, and with the port wrong this script created no
  # link, printed "link  ()", and went on to run `where link_id = ''` -- reporting a
  # database error rather than "the API was not there". Phase 5 lost a benchmark to the
  # identical mistake in the other direction, silently measuring an unrelated dev server.
  $apiPort = if ($env:API_PORT) { $env:API_PORT } else { '3000' }
  $created = curl.exe -s -X POST "http://localhost:$apiPort/api/v1/links" -H 'content-type: application/json' --data-binary "@$body" | ConvertFrom-Json
  $code = $created.shortCode
  $linkId = $created.id

  if (-not $code -or -not $linkId) {
    throw "the API at localhost:$apiPort did not return a link; set API_PORT or start the api service"
  }

  Write-Host "  link $code ($linkId)"

  Write-Host 'restarting redirect so nothing flushes before the signal...' -ForegroundColor Cyan
  # One minute between flushes and a batch larger than the run, so every event is still
  # in the buffer when SIGTERM lands.
  $env:CLICK_FLUSH_INTERVAL_MS = '60000'
  $env:CLICK_BATCH_SIZE = "$($Clicks * 10)"
  $env:REDIRECT_RATE_LIMIT = '100000000'
  docker compose up -d --force-recreate redirect | Out-Null
  Start-Sleep -Seconds 12

  Write-Host "firing $Clicks redirects..." -ForegroundColor Cyan
  for ($i = 0; $i -lt $Clicks; $i++) {
    curl.exe -s -o NUL "http://localhost:8080/$code"
  }

  $stats = (Invoke-WebRequest -Uri 'http://localhost:8080/internal/cache-stats' -UseBasicParsing).Content | ConvertFrom-Json
  Write-Host "  buffered in memory, unflushed: $($stats.events.buffered)" -ForegroundColor Yellow
  Write-Host "  already produced: $($stats.events.producedTotal)"

  Write-Host 'sending SIGTERM (docker compose stop)...' -ForegroundColor Red
  docker compose stop redirect | Out-Null
  docker compose logs redirect --tail 5 | Select-String 'drained'

  Write-Host 'waiting for ingest to write them...' -ForegroundColor Cyan
  Start-Sleep -Seconds 20

  $written = docker exec shortly-postgres psql -U shortly -d shortly -t -A -c "select count(*) from click_events where link_id = '$linkId'"
  $written = [int]($written -replace '\s', '')

  Write-Host ''
  '| metric | value |'
  '| --- | ---: |'
  "| redirects served | $Clicks |"
  "| buffered at SIGTERM | $($stats.events.buffered) |"
  "| rows written after shutdown | $written |"
  "| **lost** | **$($Clicks - $written)** |"

  if ($written -eq $Clicks) {
    Write-Host ''
    Write-Host 'PASS: zero events lost on clean shutdown' -ForegroundColor Green
  }
  else {
    Write-Host ''
    Write-Host "FAIL: $($Clicks - $written) event(s) lost" -ForegroundColor Red
  }
}
finally {
  Remove-Item env:CLICK_FLUSH_INTERVAL_MS, env:CLICK_BATCH_SIZE, env:REDIRECT_RATE_LIMIT -ErrorAction SilentlyContinue
  # No `2>&1`: under $ErrorActionPreference = 'Stop' it turns compose's routine
  # "Container shortly-postgres Running" into a terminating error. Here that happened after
  # the test had already printed PASS, so a passing run still exited 1.
  docker compose up -d redirect | Out-Null
  Pop-Location
}
