#!/bin/sh
# Refreshes the fallback copies and publishes them — the scheduled half of
# pipeline/fallback.mjs. Run it in a clean checkout of main, on a machine the
# sources serve (a GitHub runner is refused, which is why the copies exist).
#
#   scripts/refresh-fallback.sh            refresh, test, commit, push
#   scripts/refresh-fallback.sh --dry-run  refresh and test, leave the result uncommitted
#
# A second run on one day with nothing new at the sources writes, commits and
# pushes nothing; the first moves at least the day the copies were confirmed.
# It never forces a push and never merges: a main that has moved apart from a
# remote stops it with a message, and so does a main with a commit no remote
# has — the push would publish it along with the copies.
set -eu

dry=0
[ "${1:-}" = "--dry-run" ] && dry=1

cd "$(dirname "$0")/.."
[ "$(git branch --show-current)" = "main" ] || { echo "refresh-fallback: not on main" >&2; exit 1; }
[ -z "$(git status --porcelain)" ] || { echo "refresh-fallback: the checkout has uncommitted changes" >&2; exit 1; }

remotes=$(git remote)
[ -n "$remotes" ] || { echo "refresh-fallback: no remote to publish to" >&2; exit 1; }
for remote in $remotes; do
  git fetch --quiet "$remote" main
  git merge --quiet --ff-only "$remote/main" || { echo "refresh-fallback: main and $remote/main have moved apart" >&2; exit 1; }
done

# What is pushed below is main: it may hold nothing but what a remote already has, plus the commit made here.
ahead=$(git rev-list --count HEAD $(for remote in $remotes; do printf ' ^%s/main' "$remote"; done))
[ "$ahead" = 0 ] || { echo "refresh-fallback: main holds $ahead commit(s) that no remote has — push or drop them first, nothing refreshed" >&2; exit 1; }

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
