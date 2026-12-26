#!/usr/bin/env bash
# CHECK models-feed: the Forge's one feed of every model the fleet can reach (Flow 688e7ec2; Sen 09:3x, JP #5490).
# Every 10 min. The work is in models-feed.mjs (data/forge/models.json, forge.models/v1); this prints its one line.
#   ok: written, every source read · warn: written, a source unreadable or stale (named) · fail: not written
set -uo pipefail
. "$(dirname "$0")/lib.sh"
NAME=models-feed
NEXT="next run in 10 min · owner teamclaude lane (page: plan lane)"
out=$(node "$(dirname "$0")/models-feed.mjs" 2>/dev/null) || true
case $out in
  ok$'\t'*|warn$'\t'*|fail$'\t'*) ;;
  *) check_emit "$NAME" fail "the feed produced no verdict at $(check_now)" "$NEXT" ;;
esac
[ "$(printf '%s' "$out" | grep -c '')" = 1 ] || check_emit "$NAME" fail "the feed produced more than one line at $(check_now)" "$NEXT"
check_emit "$NAME" "${out%%$'\t'*}" "${out#*$'\t'}, at $(check_now)" "$NEXT"
