# Build context is the repo root, like every other service here.
FROM node:22-alpine

RUN corepack enable
WORKDIR /repo

COPY pnpm-lock.yaml pnpm-workspace.yaml package.json .npmrc ./
COPY apps/aggregator/package.json apps/aggregator/
COPY apps/api/package.json apps/api/
COPY apps/ingest/package.json apps/ingest/
COPY apps/redirect/package.json apps/redirect/
COPY apps/web/package.json apps/web/
COPY packages/cache/package.json packages/cache/
COPY packages/core/package.json packages/core/
COPY packages/db/package.json packages/db/
COPY packages/events/package.json packages/events/
# No `COPY packages/db/prisma` here, unlike the service images: the dashboard never touches
# Prisma. It talks to the API over HTTP and holds no database client.

# Filtered to the dashboard's own dependency subtree. An unfiltered workspace install pulls
# NestJS, kafkajs, ioredis and the Prisma engines — hundreds of megabytes this image never
# loads — which is both a slower build and a larger attack surface in the shipped layer.
RUN pnpm install --frozen-lockfile --filter @shortly/web...

COPY tsconfig.base.json ./
COPY apps/web apps/web

# The rewrite target is baked in at build time by next.config.ts, so it has to be the
# address the *container* can reach — not localhost, which inside this container is itself.
ENV API_ORIGIN=http://api:3000
# Windows cannot create the symlinks a standalone build needs, so the flag lives here
# rather than in next.config.ts unconditionally. See the comment there.
ENV NEXT_STANDALONE=true
ENV NEXT_TELEMETRY_DISABLED=1

RUN pnpm --filter @shortly/web build

ENV NODE_ENV=production
EXPOSE 3002

USER node
CMD ["node", "apps/web/.next/standalone/apps/web/server.js"]
