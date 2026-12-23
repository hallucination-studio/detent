#!/bin/sh
set -eu
umask 077
cd "$(dirname "$0")"
root=$PWD
health=http://127.0.0.1:8082/healthz
if [ ! -f registry.url ]; then health=${QUOTA_HEALTH_URL:-$health}; fi
sha() { shasum -a 256 "$1" | cut -d' ' -f1; }
if command -v sha256sum >/dev/null; then sha() { sha256sum "$1" | cut -d' ' -f1; }; fi
active() {
    if [ -L current ]; then basename "$(readlink current)"; else echo none; fi
}
check() {
    curl -fsS --max-time 1 "$health" 2>/dev/null |
        python3 -c 'import json, sys
data = json.load(sys.stdin)
sys.exit(0 if data["version"] == sys.argv[1] and data["pid"] == int(sys.argv[2]) else 1)' "$1" "$(cat daemon.pid)" 2>/dev/null
}
status() {
    version=$(active)
    check "$version" || return 1
    printf '{"version":"%s","binarySha256":"%s","pid":%s}\n' "$version" "$(sha current/quota_ledger)" "$(cat daemon.pid)"
}
if [ "$#" = 1 ] && [ "$1" = status ]; then status; exit; fi
[ "$#" = 5 ] && [ "$1" = deploy ] || exit 64
next=$2 expected=$3 url=$4 digest=$5
printf '%s' "$next" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+$' || exit 64
case "$next" in *[!v0-9.]*) exit 64;; esac
mkdir .deploy-lock || exit 75
trap 'rm -f .deploy-lock/binary .deploy-lock/link; rmdir .deploy-lock' EXIT
previous=$(active)
[ "$previous" = "$expected" ] && [ "$previous" != "$next" ] || { echo 'version conflict' >&2; exit 73; }
if [ -f registry.url ]; then
    [ "$url" = "$(cat registry.url)/$next/quota_ledger" ] || exit 64
    curl -fsS --max-time 60 --config registry.curl "$url" -o .deploy-lock/binary
else
    # Offline acceptance uses local files and no credentials.
    curl -fsS --proto '=file' "$url" -o .deploy-lock/binary
fi
[ "$(sha .deploy-lock/binary)" = "$digest" ] || { echo 'checksum mismatch' >&2; exit 65; }
mkdir -p "releases/$next"
chmod 700 .deploy-lock/binary
mv .deploy-lock/binary "releases/$next/quota_ledger"
stop() {
    pid=$(cat daemon.pid)
    kill "$pid" || return 1
    for i in $(seq 1 50); do
        kill -0 "$pid" 2>/dev/null || return 0
        case "$(ps -o stat= -p "$pid")" in Z*) return 0;; esac
        sleep .1
    done
    return 1
}
start() {
    ln -s "releases/$1" .deploy-lock/link || return 1
    python3 -c 'import os; os.replace(".deploy-lock/link", "current")' || return 1
    VERSION="$1" nohup "$root/current/quota_ledger" </dev/null >>daemon.log 2>&1 &
    echo "$!" >daemon.pid
    for i in $(seq 1 50); do
        check "$1" && return 0
        kill -0 "$(cat daemon.pid)" 2>/dev/null || break
        sleep .1
    done
    return 1
}
if [ "$previous" != none ]; then check "$previous"; stop; fi
if ! start "$next"; then
    if kill -0 "$(cat daemon.pid)" 2>/dev/null; then stop; fi
    if [ "$previous" = none ]; then unlink current; else start "$previous"; fi
    exit 70
fi
if [ "$previous" != none ]; then
    printf '%s %s %s %s\n' "$(date -u +%FT%TZ)" "$next" "$expected" "$digest" >>rollout.log
fi
status
