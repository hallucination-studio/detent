# GitLab channel: ["node", "dist/channels/gitlab/main.js"]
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
COPY runtime/ runtime/
COPY gitlab/ gitlab/
COPY scripts/ scripts/
COPY colleague/ colleague/
COPY executor/ executor/
COPY channels/ channels/
# cpSync preserves directory modes. Only root owns the originals, but the
# non-root Lab owner must be able to remove files from its staged copies.
RUN npm run build && chmod -R a+rX,a-w /app/dist \
  && find /app/dist/colleague/skills -type d -exec chmod u+w {} +

FROM ${NODE_BASE_IMAGE} AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
  && chmod -R a+rX,a-w /app/node_modules

FROM ${NODE_BASE_IMAGE} AS static-assets
WORKDIR /assets
COPY package.json ./
COPY clearinghouse/migrations/ clearinghouse/migrations/
COPY effects/migrations/ effects/migrations/
COPY executor/migrations/ executor/migrations/
# COPY of directory contents otherwise creates the destination roots as 0755.
RUN mkdir dist node_modules && chmod -R a+rX,a-w /assets

FROM ${NODE_BASE_IMAGE}
# Stock DSH needs bwrap on Linux hosts without Landlock enforcement.
RUN apt-get update \
  && apt-get install -y --no-install-recommends bubblewrap ca-certificates git openssh-client \
  && chmod 0755 /usr/bin/bwrap \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=prod-deps /app/node_modules/ node_modules/
COPY --from=static-assets /assets/ ./
COPY --from=builder /app/dist/ dist/
RUN chmod a+rX,a-w /app
USER node
RUN node --input-type=module -e "import { cpSync, mkdtempSync, rmSync } from 'node:fs'; \
  const dir = mkdtempSync('/tmp/detent-skills-'); cpSync('./dist/colleague/skills', dir, { recursive: true }); rmSync(dir, { recursive: true }); \
  await Promise.all(['executor/main','colleague/profile','channels/gitlab/main','effects/src/kill-switch-server','runtime/src/runtime/main'].map(p => import('./dist/'+p+'.js')))"
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3001 TMPDIR=/tmp
EXPOSE 3001
CMD ["node", "dist/effects/src/kill-switch-server.js"]
