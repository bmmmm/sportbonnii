#!/bin/sh
# Refreshes the fallback copies and publishes them — the scheduled half of
# pipeline/fallback.mjs. Run it in a clean checkout of main, on a machine the
# sources serve (a GitHub runner is refused, which is why the copies exist).
#
#   scripts/refresh-fallback.sh            refresh, test, commit, push
#   scripts/refresh-fallback.sh --dry-run  refresh and test, leave the result uncommitted
#
# Nothing new at the sources: nothing is written, committed or pushed. It never
# forces a push and never merges: a main that has moved apart from a remote
# stops it with a message.
set -eu

dry=0
[ "${1:-}" = "--dry-run" ] && dry=1

cd "$(dirname "$0")/.."
[ "$(git branch --show-current)" = "main" ] || { echo "refresh-fallback: not on main" >&2; exit 1; }
[ -z "$(git status --porcelain)" ] || { echo "refresh-fallback: the checkout has uncommitted changes" >&2; exit 1; }

remotes=$(git remote)
for remote in $remotes; do
  git fetch --quiet "$remote" main
  git merge --quiet --ff-only "$remote/main" || { echo "refresh-fallback: main and $remote/main have moved apart" >&2; exit 1; }
done

pnpm install --frozen-lockfile --silent
node pipeline/fallback.mjs

if [ -z "$(git status --porcelain registry)" ]; then
  echo "refresh-fallback: the copies are up to date"
  exit 0
fi

node --test "test/**/*.test.mjs" > /dev/null || { echo "refresh-fallback: the tests fail on the new copies — nothing committed" >&2; exit 1; }
[ "$dry" = 1 ] && { echo "refresh-fallback: new copies, left uncommitted (--dry-run)"; exit 0; }

git add registry
git commit --quiet -m "data(registry): refresh the fallback copies"
for remote in $remotes; do git push --quiet "$remote" main; done
echo "refresh-fallback: new copies published ($(git rev-parse --short HEAD))"
