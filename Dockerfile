# Multi-stage build for efficient container size
# node:26-alpine multi-arch index pinned by digest, resolved from Docker Hub 2026-10-02 (Node 26.10.0). Re-resolve deliberately when bumping (security review S5).
FROM node:26.12.1-alpine@sha256:40cd011b55415bc894e45b02fdd5a5dfde056921b7d23a64c74f80497af48797 AS builder

ARG VERSION="unknown"
ARG COMMIT_SHA="unknown"
ARG BUILD_DATE="unknown"

WORKDIR /app

COPY package*.json ./

RUN npm ci --ignore-scripts
RUN npm audit signatures

COPY . .

RUN npm run build

# Prune dev dependencies in the builder stage
RUN npm prune --omit=dev

# Production stage
FROM node:26.12.1-alpine@sha256:40cd011b55415bc894e45b02fdd5a5dfde056921b7d23a64c74f80497af48797 AS production
# Pick up Alpine security fixes published after the pinned base image was built.
RUN apk -U upgrade --no-cache

RUN addgroup -g 1001 -S datto && \
    adduser -S datto -u 1001 -G datto

WORKDIR /app

COPY package*.json ./
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/node_modules ./node_modules

RUN npm cache clean --force

RUN mkdir -p /app/logs && chown -R datto:datto /app

USER datto

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=10s --start-period=5s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://localhost:8080/health || exit 1

ENV NODE_ENV=production
ENV MCP_TRANSPORT=http
ENV MCP_HTTP_PORT=8080
ENV MCP_HTTP_HOST=0.0.0.0
# Default to env mode for backward compatibility; set to 'gateway' for hosted deployment
ENV AUTH_MODE=env

CMD ["node", "dist/index.js"]

ARG VERSION="unknown"
ARG COMMIT_SHA="unknown"
ARG BUILD_DATE="unknown"

LABEL version="${VERSION}"
LABEL description="Datto SaaS Protection MCP Server - Model Context Protocol server for Datto SaaS Protection (Backupify)"
LABEL org.opencontainers.image.title="datto-saas-protection-mcp"
LABEL org.opencontainers.image.description="Model Context Protocol server for Datto SaaS Protection (Backupify)"
LABEL org.opencontainers.image.version="${VERSION}"
LABEL org.opencontainers.image.created="${BUILD_DATE}"
LABEL org.opencontainers.image.revision="${COMMIT_SHA}"
LABEL org.opencontainers.image.source="https://github.com/itsimplyltd/datto-saas-protection-mcp"
LABEL org.opencontainers.image.documentation="https://github.com/itsimplyltd/datto-saas-protection-mcp/blob/main/README.md"
LABEL org.opencontainers.image.vendor="IT Simply Ltd"
LABEL org.opencontainers.image.licenses="Apache-2.0"
LABEL io.modelcontextprotocol.server.name="io.github.itsimplyltd/datto-saas-protection-mcp"
