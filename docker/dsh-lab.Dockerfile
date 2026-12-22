# Stock DSH and a general-purpose toolchain. Project tools belong in the Lab or its project image.
ARG NODE_BASE_IMAGE=node:24-slim
FROM ${NODE_BASE_IMAGE}

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates curl git python3 python3-pip python3-venv jq ripgrep \
    openssh-client unzip xz-utils build-essential \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/dsh
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --omit=dev --no-audit --no-fund \
  && ln -s /opt/dsh/node_modules/.bin/dsh /usr/local/bin/dsh \
  && chmod -R a+rX,a-w /opt/dsh

USER node
ENTRYPOINT ["dsh"]
