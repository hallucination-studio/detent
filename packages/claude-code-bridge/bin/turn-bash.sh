#!/bin/bash
set -euo pipefail

workspace=$DETENT_TURN_WORKSPACE
scratch=$CLAUDE_CODE_TMPDIR
mounts=(--unshare-all --unshare-user --unshare-net --disable-userns --die-with-parent --new-session --cap-drop ALL --dev /dev --proc /proc)
for path in /usr/bin /usr/sbin /usr/lib /usr/lib64 /usr/libexec /usr/share /usr/include \
            /usr/local/bin /usr/local/lib /usr/local/include /etc/hosts /etc/resolv.conf \
            /etc/nsswitch.conf /etc/ssl/certs /etc/ssl/openssl.cnf /etc/ld.so.cache /etc/alternatives; do
  [[ ! -e "$path" ]] || mounts+=(--ro-bind "$path" "$path")
done
for path in /bin /sbin /lib /lib64; do
  if [[ -L "$path" ]]; then
    mounts+=(--symlink "$(command -p readlink "$path")" "$path")
  elif [[ -d "$path" ]]; then
    mounts+=(--ro-bind "$path" "$path")
  fi
done

# A read-only workspace root also protects governance paths that do not exist yet.
mounts+=(--ro-bind "$workspace" "$workspace" --bind "$scratch" "$scratch")
# Resolve the set per invocation so worktrees checked out mid-turn become writable.
for project in "$workspace"/projects/* "$workspace"/repo; do
  [[ -f "$project/.git/index" && ! -L "$project" && ! -L "$project/.git" ]] || continue
  [[ ! -L "$project/.agent" && ! -L "$project/.claude" && ! -L "$project/.mcp.json" ]] || continue
  # Empty directories reserve missing metadata names without adding files to git status or checkpoints.
  for name in .agent .claude .mcp.json; do
    [[ -e "$project/$name" ]] || command -p mkdir -p -- "$project/$name"
  done
  mounts+=(--bind "$project" "$project")
  for name in .git .agent .claude .mcp.json; do
    mounts+=(--ro-bind "$project/$name" "$project/$name")
  done
done
exec /usr/bin/bwrap "${mounts[@]}" --remount-ro / --chdir "$PWD" --setenv HOME "$scratch" \
  --setenv TMPDIR "$scratch" -- /bin/bash -c "$1"
