#!/usr/bin/env bash
# The pre-merge gate: every check the CI node-24 job runs, locally and in the
# same order (tests, lint, typecheck, the strict-mode ratchet), so a PR is not
# found red only after it is pushed. A green `npm test` alone missed the
# ratchet on PR #56 (2026-11-04).
#
# usage: scripts/gate.sh [base]   base defaults to origin/master (fetched first)
#
# Proxy variables are cleared: the tests start local servers, and a forward
# proxy in the environment (HTTPS_PROXY, NO_PROXY) changes what they reach.
# Exit 0 only when every step passed; otherwise the first failing step's name
# and status. The last line is a one-line summary to quote in a PR comment.
#
# A failing run KEEPS npm test's whole TAP (row a4a2a704): the bare "not ok" lines alone do not say why a test file
# failed (failureType, duration_ms, error). It goes to $GATE_LOG_DIR when that is set (an absolute path to an existing
# directory, else exit 2 before any step), otherwise to <checkout>.gate-logs/ BESIDE the checkout, which outlives the
# callers' cleanup: a job's `rm -rf` of its clone, the remote gate's `git clean -x` of its dedicated clone. Its path
# is printed on the line before the FAILED line. A passing run removes it.
set -u
cd "$(dirname "$0")/.." || exit 2
base=${1:-origin/master}
unset HTTPS_PROXY https_proxy HTTP_PROXY http_proxy ALL_PROXY all_proxy NO_PROXY no_proxy
# tsc and eslint call module.enableCompileCache(), which writes to os.tmpdir()
# when this is unset: 3.6 MB per gate run into familiar's 512 MB RAM-backed
# /tmp (2026-11-07). Keep it on disk unless the caller already chose a place.
export NODE_COMPILE_CACHE=${NODE_COMPILE_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/node-compile-cache}

if [ "$base" = origin/master ]; then
  git fetch -q origin master || { echo "gate: cannot fetch origin/master" >&2; exit 2; }
fi
git rev-parse -q --verify "$base^{commit}" >/dev/null || { echo "gate: unknown base $base" >&2; exit 2; }

head=$(git rev-parse --short HEAD)

if [ -n "${GATE_LOG_DIR+x}" ]; then
  case $GATE_LOG_DIR in
    /*) [ -d "$GATE_LOG_DIR" ] || { echo "gate: GATE_LOG_DIR is not an existing directory: $GATE_LOG_DIR" >&2; exit 2; } ;;
    *) echo "gate: GATE_LOG_DIR must be an absolute path to an existing directory: $GATE_LOG_DIR" >&2; exit 2 ;;
  esac
  logdir=$GATE_LOG_DIR
else
  top=$(pwd -P)
  logdir="$(dirname "$top")/$(basename "$top").gate-logs"
  mkdir -p "$logdir" || { echo "gate: cannot make $logdir for the test log" >&2; exit 2; }
fi
log=$(mktemp "$logdir/tests-$head-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX.tap") || { echo "gate: cannot make the test log in $logdir" >&2; exit 2; }
kept=0
keep_log() {  # a failing run: the TAP stays and its path is said once, before the FAILED line
  [ "$kept" = 1 ] && return 0
  kept=1
  echo "gate: TAP kept: $log ($(wc -l < "$log") lines)" >&2
}
# exit 0 removes the TAP (and the default directory when it is left empty); any other exit keeps it
on_exit() {
  local rc=$?
  if [ "$rc" -eq 0 ]; then
    rm -f "$log"
    [ -n "${GATE_LOG_DIR+x}" ] || rmdir "$logdir" 2>/dev/null
  else
    keep_log
  fi
}
trap on_exit EXIT
summary=()
step() {
  local name=$1; shift
  printf '── gate: %s\n' "$name"
  "$@"
  local status=$?
  if [ $status -ne 0 ]; then
    keep_log
    echo "gate: FAILED at $name (exit $status) on $head" >&2
    exit 1
  fi
  summary+=("$name ok")
}

tests() {
  npm test >"$log" 2>&1
  local status=$?
  grep -E '^# (pass|fail|skipped) ' "$log"
  [ $status -ne 0 ] && grep -E '^not ok' "$log" | head -20
  return $status
}
step tests tests
step lint npm run -s lint
step typecheck npm run -s typecheck
step "strict ratchet" node scripts/typecheck-strict.mjs --base "$(git rev-parse "$base")"

counts=$(grep -E '^# (pass|fail|skipped) ' "$log" | awk '{printf "%s %s, ", $3, $2}' | sed 's/, $//')
echo "gate: PASS on $head vs $(git rev-parse --short "$base") — ${summary[*]} (tests: $counts)"
