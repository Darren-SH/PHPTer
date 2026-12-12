#!/usr/bin/env bash
# Rebuilds the hub when $DEPLOY_REF moves. Run every 10 minutes from cron.
# These are examples for an operator, not a required path. Override with environment variables:
#   PHPTER_REPO      git checkout that holds sso-hub/ (default: the parent of this sso-hub folder)
#   PHPTER_DEPLOYED  folder for the deployed build (see deploy/publish.sh)
#   DEPLOY_REF       branch or ref to follow (default origin/release/1.0)
#   PHPTER_NODE_BIN  directory of the Node 24 binaries, put first on PATH (optional)
#   /sso/       deployed build, from origin (publish.sh deployed), then migrations.
#   /sso-test/  test UI, rebuilt from the same commit into web/dist/test/browser.
# The test PHP still runs from the checked-out working copy (nginx SCRIPT_FILENAME).
# nginx is reloaded only in a run that rebuilds because git changed, and only when deploy/nginx changed
# (or an earlier reload failed). That needs one sudoers rule (see docs/DEPLOY.md, "Auto-deploy").
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REPO="${PHPTER_REPO:-$(cd "$ROOT/.." && pwd)}"
DEPLOYED="${PHPTER_DEPLOYED:-/path/to/phpter-deployed}"
DEPLOY_REF="${DEPLOY_REF:-origin/release/1.0}"
STATE="$ROOT/var/deployed.sha"
PENDING="$ROOT/var/nginx-reload-pending"
EXPORT="$ROOT/var/test-export"
if [ -n "${PHPTER_NODE_BIN:-}" ]; then
  export PATH="$PHPTER_NODE_BIN:$PATH"
fi

# Test the config, then reload. Returns non-zero (and leaves the reload pending) if sudo refuses.
reload_nginx() {
  if sudo -n /usr/sbin/nginx -t >/dev/null 2>&1 && sudo -n /usr/bin/systemctl reload nginx; then
    rm -f "$PENDING"
    echo "$(date -Is) nginx reloaded"
  else
    touch "$PENDING"
    echo "$(date -Is) nginx reload failed (sudo rule missing, or nginx -t failed); will retry"
    return 1
  fi
}

git -C "$REPO" fetch -q origin
NEW="$(git -C "$REPO" rev-parse "$DEPLOY_REF")"
OLD="$(cat "$STATE" 2>/dev/null || true)"
if [ "$NEW" = "$OLD" ]; then
  exit 0
fi

echo "$(date -Is) building $NEW (was ${OLD:-none})"
NGINX_CHANGED=1
if [ -n "$OLD" ] && git -C "$REPO" diff --quiet "$OLD" "$NEW" -- sso-hub/deploy/nginx; then
  NGINX_CHANGED=0
fi
[ "$NGINX_CHANGED" = 1 ] && touch "$PENDING"
"$ROOT/deploy/publish.sh" deployed "$NEW"
# Migrate with the deployed copy of the code, which is what was just published. The working copy is not
# updated here, so its migrations can be older than the deployed ones.
HUB_ENV_FILE="$DEPLOYED/var/hub.env" php "$DEPLOYED/bin/migrate.php"

rm -rf "$EXPORT"
mkdir -p "$EXPORT"
git -C "$REPO" archive "$NEW" sso-hub | tar -x -C "$EXPORT" --strip-components=1
(cd "$EXPORT/web" && npm ci --no-audit --no-fund && ./node_modules/.bin/ng build --configuration test --base-href /sso-test/)
rm -rf "$ROOT/web/dist/test/browser"
mkdir -p "$ROOT/web/dist/test"
cp -r "$EXPORT/web/dist/test/browser" "$ROOT/web/dist/test/browser"
rm -rf "$EXPORT"

echo "$NEW" > "$STATE"
if [ -f "$PENDING" ]; then reload_nginx || true; fi
echo "$(date -Is) done $NEW"
