ARG NODE_BASE_IMAGE=node:24-slim
FROM ${NODE_BASE_IMAGE} AS builder
WORKDIR /opt/detent-runner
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
RUN npm run build && node scripts/runner-image-manifest.ts \
  && chmod -R a+rX,a-w dist manifest.json package.json

FROM ${NODE_BASE_IMAGE} AS prod-deps
WORKDIR /opt/detent-runner
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
  && chmod -R a+rX,a-w node_modules

FROM ${NODE_BASE_IMAGE}
WORKDIR /opt/detent-runner
COPY --from=prod-deps /opt/detent-runner/node_modules/ node_modules/
COPY --from=builder /opt/detent-runner/dist/ dist/
COPY --from=builder /opt/detent-runner/manifest.json /opt/detent-runner/package.json /opt/detent-runner/package-lock.json ./
RUN chmod a+rX,a-w /opt/detent-runner dist node_modules manifest.json package.json package-lock.json
ENV NODE_ENV=production
