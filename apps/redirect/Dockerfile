# Build context is the repo root, not this directory — pnpm needs the workspace manifest
# and lockfile to resolve @shortly/core.
#
# Two stages since Phase 7c. The single-stage note this file used to carry said "image size
# is not on the critical path; Phase 7 slims this down when the k8s manifests need it", and
# they now do: this is the image the redirect HPA replicates, so its size is scale-up
# latency, and a `kind load` of the fat image took 97 s per image per pair of nodes.
#
# The builder is the old single stage unchanged. The runtime stage takes only what the
# process actually opens.
FROM node:22-alpine AS build

RUN corepack enable
# Fetch the pinned pnpm in its own layer, rather than letting corepack download it lazily
# on the first `pnpm` invocation inside the install step.
#
# .npmrc's fetch-retries only govern pnpm's own registry traffic; corepack's bootstrap
# download happens before pnpm exists and is not covered by them. A rebuild of Phase 7b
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

# Flattens this one app plus its production dependency closure into a self-contained
# directory: workspace packages are resolved to their built `dist`, and everything the
# build needed but the process does not — typescript, jest, eslint, turbo, and the Prisma
# engines another app pulls in — is left behind. 575 MB of node_modules becomes ~42 MB.
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
  pnpm deploy --filter @shortly/redirect --prod --store-dir /pnpm/store /out

# ---------------------------------------------------------------------------------------
FROM node:22-alpine AS runtime

# No corepack, no pnpm, no build toolchain. The runtime needs a node binary and a
# node_modules tree; anything else in here is attack surface that cannot be justified by
# something the process opens.
WORKDIR /app
COPY --from=build --chown=node:node /out ./

ENV NODE_ENV=production
EXPOSE 8080

USER node
CMD ["node", "dist/main.js"]
