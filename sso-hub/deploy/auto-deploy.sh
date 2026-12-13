#!/usr/bin/env bash
# Releases origin/main to each hub (live /sso/, test /sso-test/) when it moves past that hub's live release.
# Run every 10 minutes from cron. A hub with none of its PHPTER_<X>_* settings is skipped. Each release builds in its own folder before the symlink switches (deploy/release.sh).
# Settings are the ones release.sh documents, for both targets, plus:
#   PHPTER_REPO      git checkout that holds sso-hub/ (the cron entry sets it)
#   PHPTER_NODE_BIN  Node 24 binaries, put first on PATH (optional)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REPO="${PHPTER_REPO:?set PHPTER_REPO}"
export PHPTER_REPO="$REPO"
if [ -n "${PHPTER_NODE_BIN:-}" ]; then
  export PATH="$PHPTER_NODE_BIN:$PATH"
fi

git -C "$REPO" fetch -q origin
NEW="$(git -C "$REPO" rev-parse "origin/main^{commit}")"

for target in deployed test; do
  key="${target^^}"
  releases_var="PHPTER_${key}_RELEASES"
  shared_var="PHPTER_${key}_SHARED"
  link_var="PHPTER_${key}_LINK"
  # A hub whose settings are all unset is not set up on this box (for example, no test hub on the live box): skip it.
  if [ -z "${!releases_var:-}" ] && [ -z "${!shared_var:-}" ] && [ -z "${!link_var:-}" ]; then
    echo "$(date -Is) $target: not configured here, skipped"
    continue
  fi
  releases="${!releases_var:?set $releases_var}"
  : "${!shared_var:?set $shared_var}" "${!link_var:?set $link_var}"
  live="$(basename "$(readlink "$releases/current" 2>/dev/null || echo none)")"
  if [ "$live" != "$NEW" ]; then
    echo "$(date -Is) $target: $NEW (was $live)"
    "$ROOT/deploy/release.sh" "$target" "$NEW"
  fi
done
