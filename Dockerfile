# ==========================================
# Stage 1: Build stage
# ==========================================
FROM node:22-alpine AS builder

WORKDIR /app

# Copy dependency specifications
COPY package*.json tsconfig.json ./

# Install dependencies needed to build
RUN npm ci

# Copy application source and OpenAPI spec
COPY src/ ./src/
COPY openapi.yaml ./openapi.yaml

# Compile TypeScript into optimized ESM bundles in dist/
RUN npm run build

# Remove devDependencies so only runtime packages remain
RUN npm prune --omit=dev && npm cache clean --force

# ==========================================
# Stage 2: Production runtime stage
# ==========================================
FROM node:22-alpine AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV TZ=UTC
ENV PORT=4000
ENV HOST=0.0.0.0

# Create a non-root user and group
RUN addgroup -S appgroup && adduser -S appuser -G appgroup

# Copy only runtime artifacts (no src/, tests/, or devDependencies)
COPY --from=builder --chown=appuser:appgroup /app/package.json ./package.json
COPY --from=builder --chown=appuser:appgroup /app/node_modules ./node_modules
COPY --from=builder --chown=appuser:appgroup /app/dist ./dist
COPY --from=builder --chown=appuser:appgroup /app/openapi.yaml ./openapi.yaml

# Switch to non-root user
USER appuser

# Expose API port
EXPOSE 4000

# Container healthcheck (overridden on non-HTTP worker service in docker-compose)
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://localhost:4000/health || exit 1

# Start production API server
CMD ["node", "dist/server.js"]
