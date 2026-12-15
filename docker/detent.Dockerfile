# Kubernetes entrypoints for this image
# Control Plane: ["node", "dist/gitlab/src/server.js"]
# Standalone P0 Kill Switch: ["node", "dist/effects/src/kill-switch-server.js"]
# Migrations InitContainer/Job: ["node", "dist/scripts/apply-migrations.js", "--role", "<role>", "--domain", "<domain>"]
ARG NODE_BASE_IMAGE=node:24-slim
FROM ${NODE_BASE_IMAGE} AS builder
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY storage/ storage/
COPY clearinghouse/ clearinghouse/
COPY effects/ effects/
COPY verification/ verification/
COPY runtime/ runtime/
COPY gitlab/ gitlab/
COPY solutions/ solutions/
COPY scripts/ scripts/
RUN npm run build

FROM ${NODE_BASE_IMAGE} AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM ${NODE_BASE_IMAGE}
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json ./
COPY --from=prod-deps /app/node_modules/ node_modules/
COPY --from=builder /app/dist/ dist/
COPY dsh/ dsh/
COPY skills/ skills/
COPY gitlab/migrations/ gitlab/migrations/
COPY runtime/migrations/ runtime/migrations/
COPY clearinghouse/migrations/ clearinghouse/migrations/
COPY effects/migrations/ effects/migrations/
RUN chmod -R a+rX,a-w /app
USER node
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 TMPDIR=/tmp
EXPOSE 3000
CMD ["node", "dist/gitlab/src/server.js"]
