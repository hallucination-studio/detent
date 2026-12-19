# DEPRECATED / DISABLED (Phase 0.1): legacy 2-Zone worker-pool is fail-closed disabled.
# Do not deploy in production; rotate any legacy DETENT_WORKER_SECRET and destroy existing workers.
# Platform-agnostic stateless one-shot DSH Execution Worker (Single-Pool Topology 2).
# Unprivileged, zero host credentials, zero docker.sock / nested sandbox / orchestration APIs.
# Connects outbound to Host WorkerPoolBroker, executes at most one bound session lease, then PID 1 exits.
ARG NODE_BASE_IMAGE=node:24-slim
FROM ${NODE_BASE_IMAGE} AS tools
ARG TARGETARCH
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /tmp/tools
RUN set -eu; \
  curl -fsSLo helm.tar.gz "https://get.helm.sh/helm-v3.17.2-linux-${TARGETARCH}.tar.gz"; \
  case "${TARGETARCH}" in \
    amd64) checksum=90c28792a1eb5fb0b50028e39ebf826531ebfcf73f599050dbd79bab2f277241 ;; \
    arm64) checksum=d78d76ec7625a94991e887ac049d93f44bd70e4876200b945f813c9e1ed1df7c ;; \
    *) exit 1 ;; \
  esac; \
  echo "${checksum}  helm.tar.gz" | sha256sum -c -; \
  tar -xzf helm.tar.gz "linux-${TARGETARCH}/helm"; \
  install -m 0755 "linux-${TARGETARCH}/helm" /usr/local/bin/helm

FROM ${NODE_BASE_IMAGE} AS builder
WORKDIR /build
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
RUN npm run build

FROM ${NODE_BASE_IMAGE}
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git python3 ansible sqlite3 jq \
  && rm -rf /var/lib/apt/lists/*
COPY --from=tools /usr/local/bin/helm /usr/local/bin/helm
WORKDIR /opt/detent
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --omit=dev --no-audit --no-fund \
  && ln -s /opt/detent/node_modules/.bin/dsh /usr/local/bin/dsh
COPY --from=builder /build/dist/ dist/
RUN chmod -R a+rX,a-w /opt/detent

USER node
ENV NODE_ENV=production TMPDIR=/tmp
ENTRYPOINT ["node", "/opt/detent/dist/runtime/src/isolation/worker-supervisor.js"]
