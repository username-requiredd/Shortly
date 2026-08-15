# Build context is the repo root. Two stages since Phase 7c — see apps/redirect/Dockerfile
# for the measurement that motivated it.
FROM node:22-alpine AS build

RUN corepack enable
# Fetch the pinned pnpm in its own layer, rather than letting corepack download it lazily
# on the first `pnpm` invocation inside the install step.
#
# .npmrc's fetch-retries only govern pnpm's own registry traffic; corepack's bootstrap
# download happens before pnpm exists and is not covered by them. A rebuild of this phase
# failed on exactly that — `EAI_AGAIN registry.npmjs.org` while fetching pnpm-9.15.4.tgz —
# which looks identical to a broken install and is not one. In its own layer it is cached
# until the pinned version changes, so the transient window exists once instead of on every
# source change.
RUN corepack install -g pnpm@9.15.4
WORKDIR /repo

COPY pnpm-lock.yaml pnpm-workspace.yaml package.json .npmrc ./
COPY apps/aggregator/package.json apps/aggregator/
COPY apps/api/package.json apps/api/
COPY apps/ingest/package.json apps/ingest/
COPY apps/redirect/package.json apps/redirect/
COPY packages/cache/package.json packages/cache/
COPY packages/core/package.json packages/core/
COPY packages/db/package.json packages/db/
COPY packages/events/package.json packages/events/
COPY packages/observability/package.json packages/observability/
COPY packages/db/prisma packages/db/prisma

# pnpm's store in a BuildKit cache mount, so a retry after a transient registry failure
# reuses what is already on disk. See apps/api/Dockerfile and .npmrc for the full note.
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
  pnpm install --frozen-lockfile --store-dir /pnpm/store

COPY tsconfig.base.json ./
COPY packages/events packages/events
COPY packages/observability packages/observability
COPY apps/ingest apps/ingest

RUN pnpm --filter @shortly/events build \
  && pnpm --filter @shortly/observability build \
  && pnpm --filter @shortly/ingest build

# See apps/redirect/Dockerfile for what this leaves behind and why.
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
  pnpm deploy --filter @shortly/ingest --prod --store-dir /pnpm/store /out

# ---------------------------------------------------------------------------------------
FROM node:22-alpine AS runtime

WORKDIR /app
COPY --from=build --chown=node:node /out ./

# The checked-in MaxMind *test* database travels with the package rather than being mounted,
# so a pod needs no volume to do geo enrichment. It resolves only a handful of synthetic
# ranges; a real GeoLite2 file is a bring-your-own-key mount (open item O2, docs/privacy.md).
ENV GEOIP_DB_PATH=/app/data/GeoIP2-City-Test.mmdb
ENV NODE_ENV=production
EXPOSE 8081

USER node
CMD ["node", "dist/main.js"]
