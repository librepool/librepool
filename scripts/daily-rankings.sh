#!/usr/bin/env bash
# daily-rankings.sh — refresh the intelligence index (AA + BenchLM + LLM Stats).
#
# Runs catalog/scripts/fetch-rankings.ts --apply: pulls the three leaderboard
# sources (keys from catalog/.env and/or the repo-root .env), merges scores
# into the seed catalog, and bumps the seed version when anything changed so
# routers re-apply on their next 12h poll. The running feed picks the new
# seed up by itself (CatalogStore reloads on file change).
#
# PR mode: with LIBREPOOL_RANKINGS_PR=1 (environment, catalog/.env or the
# repo-root .env) the scores go to a pull request against main instead, and
# this checkout's seed is not touched. The hosted feed reads its seed from
# main, so that is how scores reach production. The job works in a temporary
# worktree of origin/main and owns the `catalog-rankings` branch: it
# force-pushes it and keeps one open PR up to date. It never merges, and does
# nothing on days when only the fetch dates moved. Needs git push access and a
# logged-in gh.
#
# Installed as a macOS LaunchAgent (com.librepool.rankings-daily, daily
# 04:17, RunAtLoad for catch-up) by `npm run dev:full`; see
# scripts/dev-full.mjs. Safe to run by hand. Log: catalog/data/daily-rankings.log
#
# Guards:
#  - mkdir lock with owner PID+timestamp: a lock whose owner is dead or
#    older than 2h is stolen (SIGKILL/power loss can't wedge future runs).
#  - Agent-invoked runs (DAILY_RANKINGS_AGENT=1, set by the plist) skip when
#    a run already merged today UTC — RunAtLoad fires on every login/boot,
#    and re-running would burn AA/LLM Stats quota for no new data. The
#    marker is written when the seed changed (merge happened), even if a
#    source failed and the job exits 1. In PR mode it is written only once
#    the PR is up. Manual runs are never skipped.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT/catalog"

LOCK_DIR="$ROOT/catalog/data/.daily-rankings.lock"
LOCK_OWNER="$LOCK_DIR/owner"
try_lock() { mkdir "$LOCK_DIR" 2>/dev/null; }
if ! try_lock; then
  OWNER_PID=""; OWNER_TS=""
  if [ -f "$LOCK_OWNER" ]; then
    read -r OWNER_PID OWNER_TS < "$LOCK_OWNER" || true
  fi
  NOW="$(date +%s)"
  STALE=0
  if [ -z "${OWNER_TS:-}" ] || ! [ "$OWNER_TS" -eq "$OWNER_TS" ] 2>/dev/null; then
    # Missing/garbled owner: stale only if the lock DIR is also old — a
    # fresh lock may simply not have written its owner file yet.
    LOCK_AGE=$((NOW - $(date -r "$LOCK_DIR" +%s 2>/dev/null || echo "$NOW")))
    [ "$LOCK_AGE" -gt 10 ] && STALE=1
  elif [ $((NOW - OWNER_TS)) -gt 7200 ]; then
    STALE=1
  elif [ -n "${OWNER_PID:-}" ] && ! kill -0 "$OWNER_PID" 2>/dev/null; then
    STALE=1
  fi
  if [ "$STALE" = "1" ]; then
    echo "[$(date -u '+%Y-%m-%dT%H:%M:%SZ')] stealing stale daily rankings lock (owner: ${OWNER_PID:-unknown})"
    rm -rf "$LOCK_DIR"
    try_lock || { echo "lost the lock race; skipping"; exit 0; }
  else
    echo "[$(date -u '+%Y-%m-%dT%H:%M:%SZ')] another daily rankings run is in progress (pid ${OWNER_PID:-unknown}); skipping"
    exit 0
  fi
fi
MY_OWNER="$$ $(date +%s)"
printf '%s\n' "$MY_OWNER" > "$LOCK_OWNER"
# Remove the lock on exit only if it is still OURS: if a stealer took it
# over mid-run, deleting it here would admit a third concurrent run.
WORK_DIR="" # PR mode's temporary worktree
cleanup() {
  if [ -n "$WORK_DIR" ]; then
    git -C "$ROOT" worktree remove --force "$WORK_DIR/repo" 2>/dev/null || true
    rm -rf "$WORK_DIR"
  fi
  local cur_pid=""
  [ -f "$LOCK_OWNER" ] && read -r cur_pid _ < "$LOCK_OWNER" || true
  if [ "$cur_pid" = "$$" ]; then rm -rf "$LOCK_DIR"; fi
}
trap cleanup EXIT

TODAY="$(date -u '+%Y-%m-%d')"
MARKER="$ROOT/catalog/data/.daily-rankings-last-success"
if [ "${DAILY_RANKINGS_AGENT:-}" = "1" ] && [ -f "$MARKER" ] && [ "$(cat "$MARKER")" = "$TODAY" ]; then
  echo "[$(date -u '+%Y-%m-%dT%H:%M:%SZ')] already refreshed today ($TODAY); skipping agent run"
  exit 0
fi

# launchd's PATH knows nothing about nvm; use the node pinned in .nvmrc.
export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
if [ -s "$NVM_DIR/nvm.sh" ]; then
  # shellcheck disable=SC1091
  . "$NVM_DIR/nvm.sh" --no-use
  nvm use --silent
fi

# Same dotenv semantics as the catalog loader (catalog/src/ranking-fetch.ts
# applyEnvFiles, via node:util parseEnv): export prefix, spaces around "=",
# quotes and trailing comments all count, earlier file wins per key and an
# empty value never shadows. An unrecognized non-empty value is an error, not
# a silent fall-through to the local-seed branch, which would look successful
# while never reaching production.
pr_mode() {
  local value
  if [ -n "${LIBREPOOL_RANKINGS_PR:-}" ]; then
    value="$LIBREPOOL_RANKINGS_PR"
  elif ! value="$(node -e '
    const fs = require("node:fs");
    const { parseEnv } = require("node:util");
    // An empty value never shadows, so a KEY= placeholder in the first file
    // must keep looking in the later ones instead of ending the search.
    let value = "";
    for (const file of process.argv.slice(1)) {
      if (!fs.existsSync(file)) continue;
      const candidate = parseEnv(fs.readFileSync(file, "utf8")).LIBREPOOL_RANKINGS_PR;
      if (candidate) { value = candidate; break; }
    }
    process.stdout.write(value);
  ' "$ROOT/catalog/.env" "$ROOT/.env")"; then
    echo "[$(date -u '+%Y-%m-%dT%H:%M:%SZ')] cannot read LIBREPOOL_RANKINGS_PR from $ROOT/catalog/.env or $ROOT/.env" >&2
    exit 2
  fi
  case "$value" in
    "") return 1 ;;
    1) return 0 ;;
    0) return 1 ;;
    *)
      echo "[$(date -u '+%Y-%m-%dT%H:%M:%SZ')] unrecognized LIBREPOOL_RANKINGS_PR value '$value': set it to 1 (PR mode) or 0/unset (local seed)" >&2
      exit 2
      ;;
  esac
}

# Do two seeds differ in anything but the version and the fetch dates?
scores_changed() {
  node -e '
    const read = (f) => {
      const s = JSON.parse(require("fs").readFileSync(f, "utf8"));
      delete s.version;
      return JSON.stringify(s, (k, v) => (k === "sourceDate" ? undefined : v));
    };
    process.exitCode = read(process.argv[1]) === read(process.argv[2]) ? 1 : 0;
  ' "$1" "$2"
}

if pr_mode; then
  BRANCH="catalog-rankings"
  REPO="librepool/librepool" # explicit: gh defaults to a fork's upstream
  SEED_PATH="catalog/data/seed-catalog.json"
  echo "[$(date -u '+%Y-%m-%dT%H:%M:%SZ')] daily rankings refresh, PR mode (node $(node --version))"
  git -C "$ROOT" fetch --quiet origin main
  BASE="$(git -C "$ROOT" rev-parse FETCH_HEAD)"
  WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/librepool-rankings.XXXXXX")"
  TREE="$WORK_DIR/repo"
  git -C "$ROOT" worktree add --quiet --detach "$TREE" "$BASE"
  cp "$TREE/$SEED_PATH" "$WORK_DIR/before.json"

  # This checkout's script, for its keys, quota budget and caches.
  RC=0
  node scripts/fetch-rankings.ts --apply --seed "$TREE/$SEED_PATH" || RC=$?

  if scores_changed "$WORK_DIR/before.json" "$TREE/$SEED_PATH"; then
    "$ROOT/catalog/node_modules/.bin/prettier" --write "$TREE/$SEED_PATH"
    TITLE="catalog: refresh benchmark scores to $TODAY"
    git -C "$TREE" commit --quiet -m "$TITLE" -- "$SEED_PATH"
    git -C "$TREE" push --quiet --force origin "HEAD:refs/heads/$BRANCH"
    BODY="Refreshes the AA, BenchLM and LLM Stats scores in the seed. Only benchmarks and the seed version change; no models are added or removed.

Opened by \`scripts/daily-rankings.sh\`, which force-pushes this branch on its next run, so do not commit to it."
    if [ "$RC" -ne 0 ]; then
      BODY="$BODY

**Partial refresh:** at least one source failed today and keeps its earlier scores. See \`catalog/data/daily-rankings.log\` on the machine that ran the job."
    fi
    OPEN_PR="$(gh pr list -R "$REPO" --head "$BRANCH" --base main --state open --json number --jq '.[0].number // empty')"
    if [ -n "$OPEN_PR" ]; then
      gh pr edit "$OPEN_PR" -R "$REPO" --title "$TITLE" --body "$BODY"
    else
      gh pr create -R "$REPO" --base main --head "$BRANCH" --title "$TITLE" --body "$BODY"
    fi
    printf '%s\n' "$TODAY" > "$MARKER"
  else
    echo "no score changed; no PR needed"
    if [ "$RC" -eq 0 ]; then printf '%s\n' "$TODAY" > "$MARKER"; fi
  fi
  exit "$RC"
fi

SEED="$ROOT/catalog/data/seed-catalog.json"
seed_mtime() { date -r "$SEED" +%s 2>/dev/null || echo 0; } # date -r = file mtime on BSD and GNU
SEED_BEFORE="$(seed_mtime)"

echo "[$(date -u '+%Y-%m-%dT%H:%M:%SZ')] daily rankings refresh (node $(node --version))"
set +e
node scripts/fetch-rankings.ts --apply
RC=$?
set -e
# Marker-worthy when the seed was rewritten (a merge landed), even if a
# source failed — otherwise today's remaining agent triggers re-fetch all.
if [ "$RC" -eq 0 ] || [ "$(seed_mtime)" != "$SEED_BEFORE" ]; then
  printf '%s\n' "$TODAY" > "$MARKER"
fi
exit "$RC"
