# Zone 3 · /opt/detent-helper read-only runtime bundle (Node 24 + helper-mux + stock dsh-ssh/helper)
# Mount read-only into glibc >= 2.28 customer images without requiring Node in the target image.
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

FROM node:24-bookworm-slim AS helper-bundle

RUN mkdir -p /opt/detent-helper/bin /opt/detent-helper/app
COPY --from=build /usr/local/bin/node /opt/detent-helper/bin/node
COPY --from=build /app/package.json /opt/detent-helper/app/package.json
COPY --from=build /app/node_modules/@deepseek-ai /opt/detent-helper/app/node_modules/@deepseek-ai
COPY --from=build /app/node_modules/zod /opt/detent-helper/app/node_modules/zod
COPY --from=build /app/dist/runtime/src/helper /opt/detent-helper/app/dist/runtime/src/helper
COPY --from=build /app/dist/runtime/src/execution /opt/detent-helper/app/dist/runtime/src/execution

RUN node -e "\
const fs = require('node:fs');\
const crypto = require('node:crypto');\
const helperEntry = '/opt/detent-helper/app/node_modules/@deepseek-ai/dsh-ssh/lib/helper-entry.js';\
const helperHash = crypto.createHash('sha256').update(fs.readFileSync(helperEntry)).digest('hex');\
const manifest = { abi: 'glibc', arch: process.arch, nodeVersion: process.version, helperEntry, helperHash };\
fs.writeFileSync('/opt/detent-helper/manifest.json', JSON.stringify(manifest, null, 2) + '\n');\
" && chmod -R a-w /opt/detent-helper

CMD ["/opt/detent-helper/bin/node", "/opt/detent-helper/app/dist/runtime/src/helper/main.js"]
