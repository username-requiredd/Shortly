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

# pnpm's store in a BuildKit cache mount, so a retry after a transient registry failure
# reuses what is already on disk. See apps/api/Dockerfile and .npmrc for the full note.
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
  pnpm install --frozen-lockfile --store-dir /pnpm/store

COPY tsconfig.base.json ./
COPY packages/events packages/events
COPY apps/aggregator apps/aggregator

RUN pnpm --filter @shortly/events build && pnpm --filter @shortly/aggregator build

ENV NODE_ENV=production
EXPOSE 8082

USER node
CMD ["node", "apps/aggregator/dist/main.js"]
