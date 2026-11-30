# syntax=docker/dockerfile:1.7
FROM node:22-bookworm-slim AS base
RUN corepack enable && apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /repo

FROM base AS build
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/api/package.json apps/api/
RUN pnpm install --frozen-lockfile --filter @fintrack/api... 
COPY packages/shared packages/shared
COPY apps/api apps/api
RUN pnpm --filter @fintrack/shared build && pnpm --filter @fintrack/api build \
 && pnpm deploy --filter @fintrack/api --prod --legacy /out \
 && cp -r apps/api/dist apps/api/prisma apps/api/assets /out/ \
 && cd /out && npx prisma generate

# One image, three roles: the API (default), the worker (`node dist/worker.js`) and the release-time migration
# (`npx --no-install prisma migrate deploy`, run as the migrator database role, never from API pods).
FROM node:22-bookworm-slim AS runtime
RUN apt-get update && apt-get upgrade -y && apt-get install -y --no-install-recommends openssl ca-certificates tini \
 && rm -rf /var/lib/apt/lists/*
ARG VERSION=dev
ARG REVISION=unknown
LABEL org.opencontainers.image.title="fintrack-api" \
      org.opencontainers.image.description="FinTrack API, worker and migrations" \
      org.opencontainers.image.version=$VERSION \
      org.opencontainers.image.revision=$REVISION
ENV NODE_ENV=production FINTRACK_VERSION=$VERSION
WORKDIR /app
COPY --from=build --chown=root:root /out .
# Numeric user so Kubernetes can enforce runAsNonRoot; the app files stay owned by root and read-only to it.
USER 1000:1000
EXPOSE 4000
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/main.js"]
