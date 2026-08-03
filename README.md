# shortly

A Bitly-class link shortener, built to demonstrate three things with evidence rather than
adjectives: **layered caching**, a **measured redirect hot path**, and a **schema that
stays fast at 50M+ click rows**.

> **Status: Phase 3 of 8 — rate limiting and expiry.** The rule for this repo: if a number is not in
> [`docs/BENCHMARKS.md`](docs/BENCHMARKS.md) with hardware, method, and a reproducible
> script in [`bench/`](bench/), it does not appear here. See [`PLAN.md`](PLAN.md) for the
> full plan and the target table.

## What the cache is worth

The same Zipfian workload against four configurations of the same image. 1,000 rps,
median of three 60-second runs.

| Configuration | p50     | p99      | DB queries / 200k requests |
| ------------- | ------- | -------- | -------------------------- |
| No cache      | 1.22 ms | 12.80 ms | 197,658                    |
| L2 only       | 0.85 ms | 5.01 ms  | 17,228                     |
| L1 + L2       | 0.54 ms | 3.26 ms  | 17,410                     |
| L1 + L2 + SWR | 0.56 ms | 3.26 ms  | 17,428                     |

**p99 improves 3.9× and database load drops 11.5×.** L2 does the load shedding; L1 does
the latency. Stale-while-revalidate made no measurable difference at this scale and is
[reported as such](docs/BENCHMARKS.md) rather than credited with a benefit it did not
demonstrate.

Two other results worth pulling out:

- **An enumeration scan of 60,000 non-existent codes costs one database query.** The Bloom
  filter rejected 59,999 of them. Without it, every one is an index lookup.
- **Redis can be killed mid-load with zero wrong answers and zero 5xx** — verified by
  `bench/chaos-redis.ps1`, which failed the first time and found a real bug: a Redis
  restart brought back an empty Bloom filter, and the cached "filter is ready" flag made
  the service 404 valid links. See [ADR 0005](docs/adr/0005-fail-open-cache-policy.md).

Not met: the ≥98% cache hit ratio target. Measured 93.6% and still climbing after four
minutes of warm-up — the window is too short for a Zipfian tail over 100k links, and
`docs/BENCHMARKS.md` shows the trend rather than rounding up.

## Expiry and limits

Links expire three independent ways — a deadline, a click limit, or a password — and all
three are evaluated **from the cached payload**, never from the cache's own TTL. A link
that expires at noon stops working at noon whether or not its cache entry is fresh.

```bash
curl -X POST localhost:3000/api/v1/links -H 'content-type: application/json' \
  -d '{"longUrl":"https://example.com/x","maxClicks":3}'
# 302 302 302 410 410 — exactly three, then Gone
```

Expired links answer **410 Gone** with a branded page, not 404: the link existed, and the
difference matters to whoever followed it. Password-protected links bounce to an
interstitial and issue a short-lived signed cookie scoped to that one code.

Rate limiting is two different implementations for two different problems, argued in
[ADR 0006](docs/adr/0006-token-bucket-over-sliding-window.md). Link creation uses an
atomic Lua token bucket in Redis — **exactly 100 admitted out of 500 simultaneous attempts
across 50 connections**. The redirect path uses an in-process limiter instead, because a
Redis round trip on every redirect would undo most of what the caching phase bought.

## Quickstart

Requires **Node 22**, **pnpm 9**, and **Docker**.

```bash
pnpm install
cp .env.example .env          # PowerShell: Copy-Item .env.example .env
docker compose up -d          # Postgres 17 + Redis 7.4 (redis-stack, for RedisBloom)
pnpm db:migrate               # applies migrations, generates the Prisma client
pnpm --filter @shortly/api dev
```

Then:

```bash
curl localhost:3000/health/live     # process is alive
curl localhost:3000/health/ready    # Postgres + Redis are reachable
```

The two probes mean deliberately different things. `live` never touches a dependency —
a liveness probe that checks Postgres will restart every healthy pod in the fleet the
moment the database has a bad minute. `ready` does check dependencies, and returns `503`
with a per-dependency breakdown when one is down.

## Layout

```
apps/
  api/         NestJS control plane on the Fastify adapter — links CRUD
  redirect/    Standalone Fastify. The hot path. No Prisma, no Nest, raw SQL
packages/
  core/        Short code codec, alias/URL validation, blocklist. Pure, no I/O
  db/          Prisma schema, migrations, SQL that Prisma cannot express
bench/         k6 scripts and the measurement protocol
docs/
  adr/         Architecture decision records
```

Apps and packages arrive in the phase that needs them, not before. `PLAN.md` tracks
what exists and what is next.

The redirect service is deliberately a separate process from the API: different traffic
profile, different scaling signal, and a bug in link CRUD or an analytics query cannot
make redirects slower if it is not in the same heap. Argued in
[ADR 0003](docs/adr/0003-separate-redirect-service.md).

## Try it

```bash
pnpm seed                                  # 100k links, and the k6 code list

curl -X POST localhost:3000/api/v1/links \
  -H 'content-type: application/json' \
  -d '{"longUrl":"https://example.com/hello"}'
# -> {"shortCode":"iCsq2SS","shortUrl":"http://localhost:8080/iCsq2SS", ...}

curl -i localhost:8080/iCsq2SS
# HTTP/1.1 302 Found
# location: https://example.com/hello
# cache-control: private, no-store
```

302, never 301. A 301 is cached by the browser indefinitely, so the second click never
reaches us — the click is never counted and the destination can never be changed or taken
down. It is the most common mistake in this genre and it is
[its own ADR](docs/adr/0004-302-not-301.md), with a test whose only job is to keep it
from regressing.

Destinations are validated on creation: `javascript:`, `data:` and `file:` schemes,
private and link-local addresses (including the cloud metadata endpoint), embedded
credentials, and links back to the shortener itself are all refused.

## Commands

| Command                                                     | Does                                          |
| ----------------------------------------------------------- | --------------------------------------------- |
| `pnpm dev:up` / `pnpm dev:down`                             | Start / stop the local stack                  |
| `pnpm dev:reset`                                            | Tear down **including volumes**, then restart |
| `pnpm db:migrate`                                           | Create and apply a migration                  |
| `pnpm db:studio`                                            | Prisma Studio                                 |
| `pnpm seed`                                                 | Seed 100k links, write `bench/data/codes.txt` |
| `pnpm bench:codec`                                          | Short code encode/decode microbenchmark       |
| `pnpm lint` / `pnpm typecheck` / `pnpm build` / `pnpm test` | What CI runs                                  |
| `pnpm format`                                               | Write Prettier formatting                     |

Load tests run k6 as a container on the compose network — never against a published host
port, because Docker Desktop proxies those through userspace and the extra hop corrupts
every latency measurement. See [`bench/README.md`](bench/README.md).

```powershell
powershell -File bench/run-baseline.ps1 -Rate 1000 -Duration 60s -Label baseline-1000
```

## Notes on the local stack

- **Postgres 17** runs with `pg_stat_statements` preloaded from day one, so the
  database-optimization work in Phase 7 has real top-N query evidence accumulated over
  the whole build rather than EXPLAINs hand-picked after the fact.
- **Redis** is `redis-stack-server` rather than plain Redis, because the Phase 2
  existence pre-check needs RedisBloom's `BF.EXISTS`.
- **Postgres is published on host port `5434`**, not 5432. Developer machines very often
  already run a native Postgres on the default port, and the failure mode is nasty: the
  connection succeeds against the _wrong_ server and Prisma reports `P1000` authentication
  failed, which reads like a credentials bug. Override with `POSTGRES_PORT` if you like.
- `docker-compose.yml` sits at the repo root so `docker compose up` works with no
  arguments. `deploy/` is reserved for genuine deploy artifacts (k8s, CDN, Grafana).
