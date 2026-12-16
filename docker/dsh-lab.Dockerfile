# Isolated stock DeepSeek Harness (DSH) container image for Linux Rootless execution.
# Contains only Node.js + unmodified @deepseek-ai/dsh-sdk-client@0.2.3-alpha.4 and basic CLI tools.
# Zero host credentials, zero repository secrets, non-root runtime user.
ARG NODE_BASE_IMAGE=node:24-slim
FROM ${NODE_BASE_IMAGE}

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git python3 sqlite3 jq \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/dsh
RUN npm init -y >/dev/null 2>&1 \
  && npm install --omit=dev --no-audit --no-fund @deepseek-ai/dsh-sdk-client@0.2.3-alpha.4 \
  && ln -s /opt/dsh/node_modules/.bin/dsh /usr/local/bin/dsh \
  && chmod -R a+rX,a-w /opt/dsh

USER node
ENTRYPOINT ["dsh"]
