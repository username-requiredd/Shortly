# Pebble — the local ACME certificate authority

[Pebble](https://github.com/letsencrypt/pebble) is Let's Encrypt's own small ACME server,
written for testing ACME clients. Phase 8b uses it so that custom-domain certificate
issuance is **actually exercised** — a real ACME account, a real order, a real HTTP-01
challenge served by the redirect service, a real CSR, and a real certificate — without
owning a public domain or touching a production CA's rate limits.

```powershell
docker compose --profile domains up -d
```

## Why a fake CA rather than Let's Encrypt staging

Staging would need a publicly resolvable domain pointing at this laptop. Pebble needs
neither, and it is deliberately hostile in ways staging is not: it rotates its intermediate,
returns its chain in a random order, and injects delays and retry-afters. A client that
works against Pebble is a client that does not depend on any of the accidental regularities
of one CA's implementation.

## Two different certificate authorities, and this trips everyone once

Pebble involves **two unrelated trust anchors**, and using one where the other belongs
produces `unable to get local issuer certificate` against a certificate that is perfectly
valid.

| Anchor                               | Signs                                   | How it is obtained                                |
| ------------------------------------ | --------------------------------------- | ------------------------------------------------- |
| `pebble.minica.pem` (committed here) | Pebble's own HTTPS endpoint on `:14000` | Static, shipped in the image                      |
| Pebble's **issuance root**           | The certificates Pebble issues to you   | `GET https://localhost:15000/roots/0`, at runtime |

The committed file is what lets the API's ACME client talk to `https://pebble:14000/dir` at
all — hence `NODE_EXTRA_CA_CERTS`. It has nothing to do with the certificate that ends up on
a custom domain.

The issuance root is **generated fresh every time Pebble starts** (`Generated new root
issuer CN=Pebble Root CA ...` in its log), which is deliberate: a client that caches a CA
root between runs is a client that would break the first time a real CA rotated. So
`tools/domain-e2e.ps1` fetches it from the management API on every run rather than
committing it.

## What is committed here, and what is not

- **`pebble.minica.pem`** — the certificate for Pebble's ACME endpoint, lifted from the
  image. It is a public test root whose private key ships inside that same public image, so
  it is not a secret and treating it as one would be theatre. It is trusted by exactly one
  container, through `NODE_EXTRA_CA_CERTS`, which is the same mechanism you would use for a
  private enterprise CA in production. It is **not** added to any host trust store.
- **`pebble-config.json`** — one meaningful change from the image default: `httpPort` is
  `8080` rather than `5002`.
- Nothing else. The issuance root is deliberately not committed, per above.

## The httpPort deviation, which is local-only

Real ACME HTTP-01 validation happens on **port 80**, and that is not negotiable at a public
CA: it is what makes the challenge prove control of the name rather than control of some
high port. Pebble makes the port configurable precisely so a test rig does not need to bind
80, and here it is pointed at the redirect service's own container port.

So this rig proves the client, the challenge plumbing, the CSR and the storage are correct.
It does **not** prove the deployment can answer on port 80, because nothing here is asked
to. A real deployment must terminate `:80` for every custom domain — see the deployment
notes in [`docs/custom-domains.md`](../../docs/custom-domains.md).

## DNS

`pebble-challtestsrv` runs alongside as a DNS server on `:8053`, and Pebble is started with
`-dnsserver challtestsrv:8053`. It is what lets a made-up hostname like
`links.example.test` resolve to the redirect container during validation, and it is also
what the API resolves `_shortly-challenge` TXT records against when `DNS_RESOLVER` is set.

Its management API is on `:8055`:

```powershell
# point a hostname at the redirect container
curl.exe -s -X POST http://localhost:8055/add-a -d '{\"host\":\"links.example.test.\",\"addresses\":[\"172.20.0.9\"]}'

# publish the ownership TXT record
curl.exe -s -X POST http://localhost:8055/set-txt -d '{\"host\":\"_shortly-challenge.links.example.test.\",\"value\":\"<token>\"}'
```

`tools/domain-e2e.ps1` drives all of this end to end.
