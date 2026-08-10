# Build context is the repo root. See apps/redirect/Dockerfile for why this is a single
# stage for now.
FROM node:22-alpine

RUN corepack enable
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
COPY packages/db/prisma packages/db/prisma

# The pnpm content-addressable store lives in a BuildKit cache mount rather than in the
# layer, so a rebuild — or a retry after a transient registry failure — reuses packages
# already on disk instead of re-fetching them. Combined with the fetch-retry settings in
# .npmrc, this is what stops a single DNS blip being read as "the image does not build";
# see the note in .npmrc for the two phases that got that diagnosis wrong.
#
# The store being on a different filesystem from /repo means pnpm copies where it would
# otherwise hardlink. That costs some build time and image size, and it buys a build that
# does not need the network twice.
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
  pnpm install --frozen-lockfile --store-dir /pnpm/store

COPY tsconfig.base.json ./
COPY packages/cache packages/cache
COPY packages/core packages/core
COPY packages/db packages/db
COPY apps/api apps/api

RUN pnpm --filter @shortly/core build \
  && pnpm --filter @shortly/cache build \
  && pnpm --filter @shortly/db build \
  && pnpm --filter @shortly/api build

ENV NODE_ENV=production
EXPOSE 3000

# Migrations are never run on boot. They are an explicit step (`pnpm db:migrate`
# locally, a Job before rollout in k8s) so that starting a second replica cannot race
# a schema change.
USER node
CMD ["node", "apps/api/dist/main.js"]
