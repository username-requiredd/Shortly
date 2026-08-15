# Build context is the repo root, like every other service here.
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
COPY packages/observability/package.json packages/observability/
# No `COPY packages/db/prisma` here, unlike the service images: the dashboard never touches
# Prisma. It talks to the API over HTTP and holds no database client.

# Filtered to the dashboard's own dependency subtree. An unfiltered workspace install pulls
# NestJS, kafkajs, ioredis and the Prisma engines â€” hundreds of megabytes this image never
# loads â€” which is both a slower build and a larger attack surface in the shipped layer.
#
# pnpm's store also lives in a BuildKit cache mount, so a retry after a transient registry
# failure reuses what is already on disk. This image is where that mattered most: Phase 6
# saw three consecutive `EAI_AGAIN` failures here and concluded the image could not be
# built at all. It builds. See .npmrc for the full note.
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
  pnpm install --frozen-lockfile --filter @shortly/web... --store-dir /pnpm/store

COPY tsconfig.base.json ./
COPY apps/web apps/web

# The rewrite target is baked in at build time by next.config.ts, so it has to be the
# address the *container* can reach â€” not localhost, which inside this container is itself.
ENV API_ORIGIN=http://api:3000
# Windows cannot create the symlinks a standalone build needs, so the flag lives here
# rather than in next.config.ts unconditionally. See the comment there.
ENV NEXT_STANDALONE=true
ENV NEXT_TELEMETRY_DISABLED=1

RUN pnpm --filter @shortly/web build

# `output: standalone` does not include the static assets, and this is not an oversight to
# work around â€” it is documented Next behaviour. The traced output contains the server and
# the modules it reaches; `.next/static` is served by a CDN in most deployments, so Next
# leaves placing it to the deployer.
#
# Here there is no CDN, the standalone server serves its own assets, and without this copy
# every `/_next/static/chunks/*.js` request 404s. The failure is quiet in the worst way: the
# server still renders HTML, so the dashboard looks like it loaded and simply never
# hydrates â€” every panel sits on "Loadingâ€¦" forever with a 200 on the page itself.
#
# Phase 6 shipped this bug and did not find it, because the image never built, so the
# container was never run. It was found in Phase 7b by pointing the Playwright suite at the
# containerised stack for the first time.
RUN cp -r apps/web/.next/static apps/web/.next/standalone/apps/web/.next/static

ENV NODE_ENV=production
EXPOSE 3002

USER node
CMD ["node", "apps/web/.next/standalone/apps/web/server.js"]
