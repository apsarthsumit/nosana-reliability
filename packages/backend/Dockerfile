FROM node:22-bookworm-slim AS builder

ENV CI=true

WORKDIR /app

# Install native build tools for compiling better-sqlite3 if needed
RUN apt-get update && apt-get install -y python3 make g++ && rm -rf /var/lib/apt/lists/*

# Enable pnpm
RUN corepack enable && corepack prepare pnpm@11.20.0 --activate

# Copy root manifest files and package manifests for layer caching
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/backend/package.json ./packages/backend/
COPY packages/dashboard/package.json ./packages/dashboard/

# Install dependencies for backend workspace
RUN pnpm install --frozen-lockfile --filter @nosana-reliability/backend...

# Copy backend source files
COPY packages/backend ./packages/backend

# Build TypeScript to dist
RUN pnpm --filter @nosana-reliability/backend build

# Prune devDependencies to keep only production dependencies in node_modules
RUN pnpm install --prod --frozen-lockfile --filter @nosana-reliability/backend...

# Final runner stage
FROM node:22-bookworm-slim AS runner

ENV NODE_ENV=production
ENV PORT=3001
ENV DATABASE_PATH=/app/data/reliability.db

WORKDIR /app

# Create persistent data directory owned by node user
RUN mkdir -p /app/data && chown -R node:node /app

# Copy production node_modules and built backend package from builder stage
COPY --chown=node:node --from=builder /app/node_modules ./node_modules
COPY --chown=node:node --from=builder /app/package.json ./package.json
COPY --chown=node:node --from=builder /app/pnpm-workspace.yaml ./pnpm-workspace.yaml
COPY --chown=node:node --from=builder /app/packages/backend ./packages/backend

USER node

WORKDIR /app/packages/backend

EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3001/api/health').then(r => r.ok ? process.exit(0) : process.exit(1)).catch(() => process.exit(1))"

CMD ["node", "dist/index.js"]
