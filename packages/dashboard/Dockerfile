FROM node:22-bookworm-slim AS builder

ENV CI=true

WORKDIR /app

# Enable pnpm
RUN corepack enable && corepack prepare pnpm@11.20.0 --activate

# Copy root manifest files and package manifests for layer caching
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/backend/package.json ./packages/backend/
COPY packages/dashboard/package.json ./packages/dashboard/

# Install dependencies for dashboard workspace
RUN pnpm install --frozen-lockfile --filter @nosana-reliability/dashboard...

# Copy dashboard source files
COPY packages/dashboard ./packages/dashboard

# Ensure public directory exists so COPY step in runner does not fail if empty or missing
RUN mkdir -p packages/dashboard/public

# Build Next.js application
RUN pnpm --filter @nosana-reliability/dashboard build

# Final runner stage
FROM node:22-bookworm-slim AS runner

ENV NODE_ENV=production
ENV PORT=3000
ENV HOSTNAME=0.0.0.0

WORKDIR /app

# Copy standalone build output and static/public assets
COPY --chown=node:node --from=builder /app/packages/dashboard/.next/standalone ./
COPY --chown=node:node --from=builder /app/packages/dashboard/.next/static ./packages/dashboard/.next/static
COPY --chown=node:node --from=builder /app/packages/dashboard/public ./packages/dashboard/public

USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/').then(r => r.ok ? process.exit(0) : process.exit(1)).catch(() => process.exit(1))"

CMD ["node", "packages/dashboard/server.js"]
