# shortly

A Bitly-class link shortener, built to demonstrate three things with evidence rather than
adjectives: **layered caching**, a **measured redirect hot path**, and a **schema that
stays fast at 50M+ click rows**.

> **Status: Phase 0 of 8 — foundation.** No performance claims appear here yet, because
> none have been measured yet. That is the rule for this repo: if a number is not in
> `docs/BENCHMARKS.md` with a git SHA, hardware spec, and a reproducible script in
> `bench/`, it does not go in the README. See [`PLAN.md`](PLAN.md) for the full plan and
> the target table.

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
  api/         NestJS control plane on the Fastify adapter
packages/
  db/          Prisma schema, migrations, SQL that Prisma cannot express
docs/
  adr/         Architecture decision records
```

Apps and packages arrive in the phase that needs them, not before. `PLAN.md` tracks
what exists and what is next.

## Commands

| Command                                                     | Does                                          |
| ----------------------------------------------------------- | --------------------------------------------- |
| `pnpm dev:up` / `pnpm dev:down`                             | Start / stop the local stack                  |
| `pnpm dev:reset`                                            | Tear down **including volumes**, then restart |
| `pnpm db:migrate`                                           | Create and apply a migration                  |
| `pnpm db:studio`                                            | Prisma Studio                                 |
| `pnpm lint` / `pnpm typecheck` / `pnpm build` / `pnpm test` | What CI runs                                  |
| `pnpm format`                                               | Write Prettier formatting                     |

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
