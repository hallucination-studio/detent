# Zone 2 · detent-runtime (zero real external credentials, clean invocation processCwd)
ARG NODE_BASE_IMAGE=node:24-bookworm-slim
FROM ${NODE_BASE_IMAGE} AS build

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund

COPY tsconfig.json tsconfig.build.json ./
COPY storage ./storage
COPY clearinghouse ./clearinghouse
COPY effects ./effects
COPY gitlab ./gitlab
COPY runtime ./runtime
COPY scripts ./scripts
COPY colleague ./colleague
COPY executor ./executor
COPY channels ./channels

RUN npm run build && chmod -R a+rX,a-w /app/dist \
  && find /app/dist/colleague/skills -type d -exec chmod u+w {} +

FROM ${NODE_BASE_IMAGE} AS prod-deps

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
  && chmod -R a+rX,a-w /app/node_modules

FROM ${NODE_BASE_IMAGE} AS runtime

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git openssh-client \
  && rm -rf /var/lib/apt/lists/* \
  && install -d -o node -g node -m 0755 /var/lib/detent/runtime-cwd /opt/detent-runtime

WORKDIR /opt/detent-runtime
COPY --from=prod-deps /app/package.json /app/package-lock.json ./
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
RUN chmod a+rX,a-w /opt/detent-runtime

# Run from an empty clean directory so credentials-local never reads untrusted <cwd>/.env.
WORKDIR /var/lib/detent/runtime-cwd
USER 1000:1000

ENV NODE_ENV=production \
    DSH_TELEMETRY_DISABLED=1 \
    DETENT_RUNTIME_PROCESS_CWD=/var/lib/detent/runtime-cwd \
    TMPDIR=/tmp

ENTRYPOINT ["node", "/opt/detent-runtime/dist/runtime/src/runtime/main.js"]
