# Build context is the repo root, not this directory â€” pnpm needs the workspace manifest
# and lockfile to resolve @shortly/core.
#
# Single stage on purpose for now. These images exist so benchmarks run inside the
# compose network rather than through Docker Desktop's host port proxy, which inflates
# latency and caps throughput enough to make every number wrong. Image size is not on
# the critical path; Phase 7 slims this down when the k8s manifests need it.
FROM node:22-alpine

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

# Manifests first so the dependency layer caches independently of source changes.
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
# @shortly/db's postinstall runs `prisma generate`, which needs the schema present.
COPY packages/db/prisma packages/db/prisma

# pnpm's store in a BuildKit cache mount, so a retry after a transient registry failure
# reuses what is already on disk. See apps/api/Dockerfile and .npmrc for the full note.
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
  pnpm install --frozen-lockfile --store-dir /pnpm/store

COPY tsconfig.base.json ./
COPY packages/cache packages/cache
COPY packages/core packages/core
COPY packages/events packages/events
COPY packages/observability packages/observability
COPY apps/redirect apps/redirect

RUN pnpm --filter @shortly/core build \
  && pnpm --filter @shortly/cache build \
  && pnpm --filter @shortly/events build \
  && pnpm --filter @shortly/observability build \
  && pnpm --filter @shortly/redirect build

ENV NODE_ENV=production
EXPOSE 8080

USER node
CMD ["node", "apps/redirect/dist/main.js"]
