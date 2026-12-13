#!/usr/bin/env bash
# Builds one release of a hub into its own folder, runs its migrations, then switches the served symlink.
# The old release keeps serving until the switch, so there is no downtime while a release builds.
#
#   deploy/release.sh deployed [git-ref]   live hub (/sso/), default ref origin/main
#   deploy/release.sh test [git-ref]       test hub (/sso-test/), default ref origin/main
#
# Settings, per target (X is DEPLOYED or TEST). No defaults; the operator sets them:
#   PHPTER_REPO                    git checkout that holds sso-hub/
#   PHPTER_X_RELEASES              folder with one <commit>/ per release and a current symlink to the live one
#   PHPTER_X_SHARED                folder with var/ (env file, database, backups); each release links var/ here
#   PHPTER_X_LINK                  path the web server serves; a symlink to PHPTER_X_RELEASES/current
# Optional:
#   PHPTER_NODE_BIN                Node 24 binaries, put first on PATH
#   PHPTER_KEEP                    releases to keep besides the live one (default 5)
#
# Migrations run on the shared database before the switch. Each migration must work with the release
# before it, because the old release keeps running until the symlink moves.
set -euo pipefail

target="${1:-}"
ref="${2:-origin/main}"
case "$target" in
  deployed) config=production; base=/sso/; env_file=hub.env; composer_flags=(--no-dev --optimize-autoloader); key=DEPLOYED ;;
  test)     config=test; base=/sso-test/; env_file=test-hub.env; composer_flags=(--optimize-autoloader); key=TEST ;;
  *) echo "Usage: $0 deployed|test [git-ref]" >&2; exit 2 ;;
esac

REPO="${PHPTER_REPO:?set PHPTER_REPO}"
releases_var="PHPTER_${key}_RELEASES"; shared_var="PHPTER_${key}_SHARED"; link_var="PHPTER_${key}_LINK"
RELEASES="${!releases_var:?set $releases_var}"
SHARED="${!shared_var:?set $shared_var}"
LINK="${!link_var:?set $link_var}"
KEEP="${PHPTER_KEEP:-5}"
if [ -n "${PHPTER_NODE_BIN:-}" ]; then
  export PATH="$PHPTER_NODE_BIN:$PATH"
fi

git -C "$REPO" fetch -q origin
sha="$(git -C "$REPO" rev-parse "$ref^{commit}")"
release="$RELEASES/$sha"

if [ ! -d "$release" ]; then
  building="$release.building"
  rm -rf "$building"
  mkdir -p "$building"
  git -C "$REPO" archive "$sha" sso-hub | tar -x -C "$building" --strip-components=1
  ln -s "$SHARED/var" "$building/var"
  (cd "$building" && composer install "${composer_flags[@]}" --no-interaction)
  (cd "$building/web" && npm ci --no-audit --no-fund && ./node_modules/.bin/ng build --configuration "$config" --base-href "$base")
  rm -rf "$building/web/node_modules"
  mv "$building" "$release"
  echo "built $sha"
else
  echo "$sha already built"
fi

HUB_ENV_FILE="$SHARED/var/$env_file" php "$release/bin/migrate.php"

if [ ! -L "$LINK" ] && [ ! -e "$LINK" ]; then
  ln -s "$RELEASES/current" "$LINK"
fi
ln -sfn "$release" "$RELEASES/current.next"
mv -T "$RELEASES/current.next" "$RELEASES/current"
echo "switched $LINK to $sha"

# Keep the newest KEEP releases besides the live one. Never remove the live release.
find "$RELEASES" -mindepth 1 -maxdepth 1 -type d ! -name '*.building' -printf '%T@ %p\n' \
  | sort -rn | tail -n +"$((KEEP + 1))" | cut -d' ' -f2- \
  | while read -r old; do
      if [ "$(basename "$old")" != "$sha" ]; then
        rm -rf "$old"
        echo "removed old release $(basename "$old")"
      fi
    done
echo "$(date -Is) release $sha live on $target"
