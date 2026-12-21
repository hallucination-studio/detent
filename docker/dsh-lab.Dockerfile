# Isolated stock DeepSeek Harness (DSH) container image for Linux Rootless execution.
# Contains Node.js + lockfile-pinned unmodified @deepseek-ai/dsh-sdk-client@0.3.0-rc.4 and engineering CLIs.
# Zero host credentials, zero repository secrets, non-root runtime user.
ARG NODE_BASE_IMAGE=node:24-slim
FROM ${NODE_BASE_IMAGE}

ARG HELM_VERSION=v3.17.3
ARG KUBECTL_VERSION=v1.32.3
ARG YQ_VERSION=v4.45.1

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    git \
    python3 \
    sqlite3 \
    jq \
    ripgrep \
    openssh-client \
    ansible-core \
    ansible-lint \
  && rm -rf /var/lib/apt/lists/*

RUN set -eu; \
  ARCH="$(dpkg --print-architecture)"; \
  case "${ARCH}" in \
    amd64|arm64) ;; \
    *) echo "unsupported architecture: ${ARCH}" >&2; exit 1 ;; \
  esac; \
  TMP="$(mktemp -d)"; \
  trap 'rm -rf "${TMP}"' EXIT; \
  curl -fsSLo "${TMP}/helm.tar.gz" "https://get.helm.sh/helm-${HELM_VERSION}-linux-${ARCH}.tar.gz"; \
  curl -fsSLo "${TMP}/helm.sha256sum" "https://get.helm.sh/helm-${HELM_VERSION}-linux-${ARCH}.tar.gz.sha256sum"; \
  HELM_HASH="$(awk '{print $1}' "${TMP}/helm.sha256sum")"; \
  printf '%s  %s\n' "${HELM_HASH}" "${TMP}/helm.tar.gz" | sha256sum -c -; \
  tar -xzf "${TMP}/helm.tar.gz" -C "${TMP}" "linux-${ARCH}/helm"; \
  install -m 0755 "${TMP}/linux-${ARCH}/helm" /usr/local/bin/helm; \
  curl -fsSLo "${TMP}/kubectl" "https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/${ARCH}/kubectl"; \
  curl -fsSLo "${TMP}/kubectl.sha256" "https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/${ARCH}/kubectl.sha256"; \
  printf '%s  %s\n' "$(cat "${TMP}/kubectl.sha256")" "${TMP}/kubectl" | sha256sum -c -; \
  install -m 0755 "${TMP}/kubectl" /usr/local/bin/kubectl; \
  curl -fsSLo "${TMP}/yq" "https://github.com/mikefarah/yq/releases/download/${YQ_VERSION}/yq_linux_${ARCH}"; \
  curl -fsSLo "${TMP}/checksums" "https://github.com/mikefarah/yq/releases/download/${YQ_VERSION}/checksums"; \
  curl -fsSLo "${TMP}/checksums_hashes_order" "https://github.com/mikefarah/yq/releases/download/${YQ_VERSION}/checksums_hashes_order"; \
  SHA_LINE="$(grep -m 1 -n '^SHA-256$' "${TMP}/checksums_hashes_order" | cut -d: -f1)"; \
  COL="$((SHA_LINE + 1))"; \
  YQ_HASH="$(grep -E "^yq_linux_${ARCH}[[:space:]]" "${TMP}/checksums" | awk -v col="${COL}" '{print $col}')"; \
  test -n "${YQ_HASH}"; \
  printf '%s  %s\n' "${YQ_HASH}" "${TMP}/yq" | sha256sum -c -; \
  install -m 0755 "${TMP}/yq" /usr/local/bin/yq

WORKDIR /opt/dsh
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --omit=dev --no-audit --no-fund \
  && ln -s /opt/dsh/node_modules/.bin/dsh /usr/local/bin/dsh \
  && chmod -R a+rX,a-w /opt/dsh

USER node
ENTRYPOINT ["dsh"]
