#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

# Check the effective listener, ignoring comments and whitespace in the config.
ports=$(sed 's/#.*//' service.conf | awk -F= '$1 ~ /^[[:space:]]*port[[:space:]]*$/ {gsub(/[[:space:]]/, "", $2); print $2}')
[[ "$ports" == 19093 ]] || { echo "Expected a single listener on 19093, found: $ports" >&2; exit 1; }

digest=$(shasum -a 256 service.conf)
printf 'port=%s PASS %s\n' "$ports" "${digest%% *}"
