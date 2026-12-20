# Zone 2 · detent-runtime (zero real external credentials, clean invocation processCwd)
FROM node:24-bookworm-slim AS build

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json tsconfig.build.json ./
COPY storage ./storage
COPY clearinghouse ./clearinghouse
COPY effects ./effects
COPY gitlab ./gitlab
COPY runtime ./runtime
COPY colleague ./colleague
COPY executor ./executor
COPY channels ./channels

RUN npm run build

FROM node:24-bookworm-slim AS runtime

RUN groupadd -r detent-rt && useradd -r -g detent-rt -d /home/detent-rt -m detent-rt \
  && mkdir -p /var/lib/detent/runtime-cwd /opt/detent-runtime \
  && chown -R detent-rt:detent-rt /var/lib/detent/runtime-cwd /opt/detent-runtime

WORKDIR /opt/detent-runtime
COPY --from=build /app/package.json /app/package-lock.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist

# Run from an empty clean directory so credentials-local never reads untrusted <cwd>/.env.
WORKDIR /var/lib/detent/runtime-cwd
USER detent-rt

ENV NODE_ENV=production \
    DSH_TELEMETRY_DISABLED=1 \
    DETENT_RUNTIME_PROCESS_CWD=/var/lib/detent/runtime-cwd

ENTRYPOINT ["node", "/opt/detent-runtime/dist/runtime/src/runtime/main.js"]
