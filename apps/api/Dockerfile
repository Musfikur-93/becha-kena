# syntax=docker/dockerfile:1.7

# -----------------------------------------------------------------------------
# Stage 1: Builder (Installs workspace deps, builds @becha-kena/shared & @becha-kena/api)
# -----------------------------------------------------------------------------
FROM node:20-alpine AS builder

RUN apk add --no-cache libc6-compat python3 make g++ vips-dev libheif-dev \
  && corepack enable \
  && corepack prepare pnpm@9.15.4 --activate

WORKDIR /workspace

COPY pnpm-lock.yaml pnpm-workspace.yaml package.json tsconfig.base.json ./
COPY packages/shared/package.json ./packages/shared/package.json
COPY apps/api/package.json ./apps/api/package.json

RUN pnpm install --frozen-lockfile

COPY packages/shared ./packages/shared
COPY apps/api ./apps/api

RUN pnpm --filter @becha-kena/shared build \
  && pnpm --filter @becha-kena/api build \
  && pnpm --filter @becha-kena/api --prod deploy /prod/api

# -----------------------------------------------------------------------------
# Stage 2: Production Runtime (Minimal Alpine image, non-root `node` user)
# Supports both API (`node dist/server.js`) and Worker (`node dist/worker.js`)
# -----------------------------------------------------------------------------
FROM node:20-alpine AS runner

RUN apk add --no-cache vips libheif tini

ENV NODE_ENV=production
ENV PORT=4000

WORKDIR /app

COPY --from=builder --chown=node:node /prod/api/node_modules ./node_modules
COPY --from=builder --chown=node:node /prod/api/package.json ./package.json
COPY --from=builder --chown=node:node /workspace/apps/api/dist ./dist
COPY --from=builder --chown=node:node /workspace/apps/api/src/data ./src/data
COPY --from=builder --chown=node:node /workspace/apps/api/src/data ./dist/data

USER node

EXPOSE 4000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://127.0.0.1:4000/api/v1/health/live || exit 1

ENTRYPOINT ["/sbin/tini", "--"]

# Default command starts the REST + Socket.io API server.
# Override with `["node", "dist/worker.js"]` for the dedicated BullMQ worker container.
CMD ["node", "dist/server.js"]
