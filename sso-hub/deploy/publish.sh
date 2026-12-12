#!/usr/bin/env bash
# Builds one of the two SSO hub deployments on this machine.
# These are examples for an operator, not a required path. Override with environment variables:
#   PHPTER_REPO      git checkout that holds sso-hub/ (default: the parent of this sso-hub folder)
#   PHPTER_DEPLOYED  folder for the deployed build (must be set; the placeholder is refused)
#   DEPLOY_REF       git ref the deployed build is exported from (default origin/release/1.0)
#
#   deploy/publish.sh test                 rebuild the test build in place (/sso-test/)
#   deploy/publish.sh deployed [git-ref]   export git-ref (default $DEPLOY_REF) to $PHPTER_DEPLOYED and build it (/sso/)
# Node 24 must be first on PATH. Nothing here starts or restarts a web server.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REPO="${PHPTER_REPO:-$(cd "$ROOT/.." && pwd)}"
DEPLOYED="${PHPTER_DEPLOYED:-/path/to/phpter-deployed}"
DEPLOY_REF="${DEPLOY_REF:-origin/release/1.0}"
target="${1:-}"

case "$target" in
  test)
    cd "$ROOT/web"
    npm ci
    ./node_modules/.bin/ng build --configuration test --base-href /sso-test/
    cd "$ROOT"
    composer install --no-interaction
    echo "Test build ready: $ROOT/web/dist/test/browser (served at /sso-test/)"
    ;;
  deployed)
    ref="${2:-$DEPLOY_REF}"
    if [ "$DEPLOYED" = "/path/to/phpter-deployed" ]; then
      echo "Set PHPTER_DEPLOYED to the deployed folder first (see docs/DEPLOY.md)." >&2
      exit 2
    fi
    git -C "$REPO" fetch origin
    # Replace the code but keep var/ (database and hub.env), which lives only on this machine.
    mkdir -p "$DEPLOYED/var"
    find "$DEPLOYED" -mindepth 1 -maxdepth 1 ! -name var -exec rm -rf {} +
    git -C "$REPO" archive "$ref" sso-hub | tar -x -C "$DEPLOYED" --strip-components=1
    cd "$DEPLOYED"
    composer install --no-dev --optimize-autoloader --no-interaction
    cd "$DEPLOYED/web"
    npm ci
    ./node_modules/.bin/ng build --configuration production --base-href /sso/
    echo "Deployed build ready: $DEPLOYED/web/dist/deployed/browser (served at /sso/)"
    echo "Check that $DEPLOYED/var/hub.env exists (see deploy/env/deployed-hub.env.example)."
    ;;
  *)
    echo "Usage: $0 test | deployed [git-ref]" >&2
    exit 2
    ;;
esac
