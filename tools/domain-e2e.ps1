#Requires -Version 5.1
<#
.SYNOPSIS
  Drives a custom domain from registration to a working HTTPS redirect, against a real ACME
  certificate authority.

.DESCRIPTION
  Every step is the real thing. Nothing here is stubbed:

    1. POST /domains                     register, receive the TXT record to publish
    2. publish that TXT via challtestsrv so the record genuinely resolves
    3. POST /domains/:id/verify          the API performs a real DNS TXT lookup
    4. point the hostname at the redirect container, so the CA can reach it
    5. POST /domains/:id/certificate     a real ACME order against Pebble:
                                           - account registration
                                           - order + http-01 authorization
                                           - the CA fetches the challenge from OUR service
                                           - CSR, finalize, download
    6. restart redirect so it loads the new certificate into its SNI table
    7. request the short link over HTTPS, verifying the chain against Pebble's root

  A pass means a certificate authority independently confirmed control of the name, issued
  a certificate, and a TLS client accepted it. See docs/custom-domains.md.

.NOTES
  Local rig only. The httpPort deviation (8080, not 80) is explained in
  deploy/pebble/README.md.
#>
[CmdletBinding()]
param(
  [string]$Hostname = 'links.example.test',
  # Deliberately not defaulted to a hardcoded host:port. This repo's own .env publishes the
  # API on 3001 because something else owns 3000 on the dev box, and bench/shutdown-drain.ps1
  # was broken for an entire phase by exactly that assumption -- it created no link, printed
  # "link  ()", and reported a SQL error instead of "the API was not there".
  [string]$ApiBase = "http://localhost:$(if ($env:API_PORT) { $env:API_PORT } else { '3000' })/api/v1",
  [int]$ChalltestsrvPort = 8055,
  [int]$TlsPort = 8443
)

# Every failure is fatal and visible. Without this a failed step prints an error and the
# script sails on to report a pass -- the exact trap that hid a broken shutdown-drain test
# for an entire phase.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$script:failed = $false

function Step($message) { Write-Host "`n=== $message" -ForegroundColor Cyan }
function Ok($message) { Write-Host "  PASS  $message" -ForegroundColor Green }
function Bad($message) {
  Write-Host "  FAIL  $message" -ForegroundColor Red
  $script:failed = $true
}

function Invoke-Json($Method, $Uri, $Body) {
  $params = @{ Method = $Method; Uri = $Uri; TimeoutSec = 300 }

  # Content-Type is set only when there is a body. Fastify rejects an empty body that
  # claims to be application/json -- correctly -- and the verify and certificate endpoints
  # are both bodyless POSTs.
  if ($null -ne $Body) {
    $params.ContentType = 'application/json'
    $params.Body = ($Body | ConvertTo-Json -Compress -Depth 6)
  }

  return Invoke-RestMethod @params
}

Step "Preflight"

# A stale row from a previous run would collide on the unique hostname index and the failure
# would read as a bug rather than as leftover state.
try {
  $existing = (Invoke-Json GET "$ApiBase/domains" $null).data | Where-Object { $_.hostname -eq $Hostname }
  foreach ($row in $existing) {
    Invoke-RestMethod -Method Delete -Uri "$ApiBase/domains/$($row.id)" -TimeoutSec 60 | Out-Null
    Write-Host "  removed a previous $Hostname"
  }
} catch {
  Write-Host "  could not list domains: $($_.Exception.Message)" -ForegroundColor Yellow
  Write-Host "  is the API up, and did you start the domains profile?" -ForegroundColor Yellow
  exit 1
}

# The address the CA must reach. Read from Docker rather than assumed: the compose network
# subnet is not stable across `docker compose down`.
$redirectIp = (docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' shortly-redirect).Trim()
if ([string]::IsNullOrWhiteSpace($redirectIp)) { Bad "could not determine the redirect container IP"; exit 1 }
Write-Host "  redirect container is $redirectIp"

Step "1. Register the domain"
$domain = Invoke-Json POST "$ApiBase/domains" @{ hostname = $Hostname }
if ($domain.verified) { Bad "a freshly registered domain must not be verified" } else { Ok "registered, not yet verified" }
Write-Host "  publish $($domain.dns.name) TXT $($domain.dns.value)"

Step "2. Verification must fail before the record exists"
$before = Invoke-Json POST "$ApiBase/domains/$($domain.id)/verify" $null
if ($before.verified) {
  Bad "verification passed with no TXT record published -- the ownership check is not real"
} else {
  Ok "refused: $($before.detail)"
}

Step "3. Publish the TXT record and the A record"
Invoke-Json POST "http://localhost:$ChalltestsrvPort/set-txt" @{
  host  = "$($domain.dns.name)."
  value = $domain.dns.value
} | Out-Null
Invoke-Json POST "http://localhost:$ChalltestsrvPort/add-a" @{
  host      = "$Hostname."
  addresses = @($redirectIp)
} | Out-Null
Ok "TXT and A records published"

Step "4. Verify ownership"
$verified = Invoke-Json POST "$ApiBase/domains/$($domain.id)/verify" $null
if ($verified.verified) { Ok "ownership confirmed by a real TXT lookup" } else { Bad "verification failed: $($verified.detail)" }

Step "5. Issue a certificate over ACME"
$issued = Invoke-Json POST "$ApiBase/domains/$($domain.id)/certificate" $null
if ($issued.sslStatus -eq 'ACTIVE') {
  Ok "certificate issued, expires $($issued.certNotAfter)"
} else {
  Bad "issuance failed: $($issued.lastError)"
  exit 1
}

Step "6. Reload the redirect service so it picks the certificate up"
# docker compose writes its progress to stderr even on success. Under
# $ErrorActionPreference = 'Stop' that is fatal, and `2>&1` makes it worse rather than
# better: PowerShell 5.1 wraps each redirected stderr line in a NativeCommandError, so the
# redirect manufactures the very terminating error it was meant to suppress. Dropping to
# 'Continue' around the call is the pattern that actually works.
$previousPreference = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
docker compose restart redirect | Out-Null
$ErrorActionPreference = $previousPreference
$ready = $false
foreach ($attempt in 1..40) {
  Start-Sleep -Seconds 2
  try {
    $stats = Invoke-RestMethod -Uri "http://localhost:8080/internal/cert-stats" -TimeoutSec 10
    if ($stats.hostname -contains $Hostname -or ($stats | Where-Object { $_.hostname -eq $Hostname })) {
      $ready = $true; break
    }
  } catch { }
}
if ($ready) { Ok "redirect is holding a certificate for $Hostname" } else { Bad "redirect never loaded the certificate" }

Step "7. Create a link and follow it over HTTPS"
$link = Invoke-Json POST "$ApiBase/links" @{ longUrl = 'https://example.com/custom-domain-works' }
Ok "created $($link.shortCode)"

# The trust anchor has to come from Pebble's management API at runtime, and this is easy to
# get wrong: deploy/pebble/pebble.minica.pem is the CA for Pebble's own ACME *endpoint*
# (:14000), which is why the API trusts it via NODE_EXTRA_CA_CERTS. It is NOT the root that
# signs issued certificates -- Pebble generates a fresh issuance root and intermediate on
# every start. Verifying against the minica fails with "unable to get local issuer".
$root = Join-Path $env:TEMP 'shortly-pebble-root.pem'
& curl.exe -sk https://localhost:15000/roots/0 -o $root 2>&1 | Out-Null
if (-not (Test-Path $root) -or (Get-Item $root).Length -eq 0) {
  Bad "could not fetch Pebble's issuance root from :15000"
} else {
  Ok "fetched Pebble's runtime issuance root"
}

# Node rather than curl, deliberately. See tools/https-probe.mjs: curl on Windows is built
# against Schannel, which rejects any chain whose revocation status it cannot determine,
# and Pebble publishes neither OCSP nor a CRL. That failure says nothing about the
# certificate.
$probe = & node tools/https-probe.mjs --host $Hostname --connect 127.0.0.1 --port $TlsPort --path "/$($link.shortCode)" --ca $root 2>&1 | Out-String
$result = $probe | ConvertFrom-Json

if ($result.ok -and $result.status -eq 302) {
  Ok "302 over HTTPS, certificate issued by $($result.issuer), valid to $($result.validTo)"
} else {
  Bad "expected a verified 302 over HTTPS, got: $probe"
}

if ($result.location -eq 'https://example.com/custom-domain-works') {
  Ok "Location is the real destination"
} else {
  Bad "wrong or missing Location header: $($result.location)"
}

Step "8. The certificate must not be accepted without the CA"
# The inverse check. Without it, step 7 proves only that something answered on :8443 --
# not that the chain was verified at all.
$untrusted = & node tools/https-probe.mjs --host $Hostname --connect 127.0.0.1 --port $TlsPort --path '/' 2>&1 | Out-String
$untrustedResult = $untrusted | ConvertFrom-Json

if (-not $untrustedResult.ok -and $untrustedResult.code -eq 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY') {
  Ok "rejected by a client that does not trust Pebble, as it must be"
} else {
  Bad "an untrusting client accepted the certificate: $untrusted"
}

Write-Host ""
if ($script:failed) {
  Write-Host "DOMAIN E2E FAILED" -ForegroundColor Red
  exit 1
}
Write-Host "DOMAIN E2E PASSED" -ForegroundColor Green
exit 0
