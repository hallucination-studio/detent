#!/bin/sh
set -eu
cd "$(dirname "$0")"

# Check the effective listener, ignoring comments and whitespace in the config.
ports=$(awk -F= '{sub(/#.*/, "")} $1 ~ /^[[:space:]]*port[[:space:]]*$/ {gsub(/[[:space:]]/, "", $2); print $2}' service.conf)
[ "$ports" = 19093 ] || { echo "Expected a single listener on 19093, found: $ports" >&2; exit 1; }

digest=$(shasum -a 256 service.conf)
printf 'port=%s PASS %s\n' "$ports" "${digest%% *}"
