#!/usr/bin/env bash
# CHECK usage-ledger: the usage ledger is being written (docs/CHECKS.md). Every 15 minutes.
#   fail: no answered sample (ok:true) in the last 15 minutes: a sample was missed (the sampler stopped,
#         or the proxy did not answer it); or the ledger cannot be read, or its newest lines do not parse
#   warn: the gateway spend has not been read for over 2 hours (the hourly spend line failed or stopped)
#   ok:   otherwise; the line gives the newest sample, how many answered in the last hour, live_seats,
#         walls today and the newest spend reading
# This reads the ledger, not the proxy: the sampler (usage-sample.mjs, every 5 minutes) cannot vouch for
# itself, and a stopped sampler writes nothing.
# Inputs (tests): CHECK_LEDGER_DIR, CHECK_NOW_MS.
set -uo pipefail
. "$(dirname "$0")/lib.sh"
NAME=usage-ledger
NEXT="next run in 15 min · owner teamclaude lane"
dir=${CHECK_LEDGER_DIR:-$HOME/Projects/plan.realm.watch/data/usage-ledger}
now_ms=${CHECK_NOW_MS:-$(( $(date +%s) * 1000 ))}
now_s=$(( now_ms / 1000 ))
today=$(date -d "@$now_s" +%F); yesterday=$(date -d "@$(( now_s - 86400 ))" +%F)
files=()
for d in "$yesterday" "$today"; do [ -f "$dir/$d.jsonl" ] && files+=("$dir/$d.jsonl"); done
[ ${#files[@]} -gt 0 ] || check_emit "$NAME" fail "no ledger file for $today or $yesterday in $dir at $(check_now): the sampler is not writing" "$NEXT"
r=$(cat "${files[@]}" | jq -r -s --argjson now "$now_s" --arg today "$today" '
  def ts: sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601;
  def hm: strflocaltime("%H:%M %Z");
  [.[] | select(type == "object" and (.at | type) == "string")] as $all
  | [$all[] | select(.t == "sample" and .ok == true)] as $ok
  | [$all[] | select(.t == "sample" and .ok == false)] as $miss
  | [$all[] | select(.t == "spend" and .ok == true)] as $spend
  | [$all[] | select(.t == "wall")] as $walls
  | ($ok | last) as $last
  | [ (if $last then ($last.at | ts | tostring) else "" end),
      ([$ok[] | select((.at | ts) > $now - 3600)] | length | tostring),
      ([$miss[] | select((.at | ts) > $now - 3600)] | length | tostring),
      ([$miss[] | select((.at | ts) > $now - 3600)] | last | .error // "" | gsub("[^A-Za-z0-9 ._:/-]"; "?")),
      (if $last then ($last.live_seats // "?" | tostring) else "" end),
      ([$walls[] | select(.state == "start" and ((.at | ts) | strflocaltime("%F")) == $today)] | length | tostring),
      (($walls | last) as $w | if $w and $w.state == "start" then ($w.at | ts | hm) else "" end),
      (if ($spend | last) then (($spend | last).at | ts | tostring) else "" end),
      (($spend | last) as $s | if $s then ([$s.rows[] | select(.day == $today) | .spend] | add // 0 | . * 100 | round / 100 | tostring) else "" end)
    ] | join("\u001f")' 2>/dev/null) || r=BAD
[ "$r" != BAD ] && [ "$(printf '%s' "$r" | grep -c '')" = 1 ] && [ "$(printf '%s' "$r" | tr -cd '\037' | wc -c)" = 8 ] \
  || check_emit "$NAME" fail "the ledger in $dir does not parse at $(check_now)" "$NEXT"
IFS=$'\037' read -r last n_ok n_miss miss_err live walls wall_open spend_at spend_today <<<"$r"
hm() { date -d "@$1" '+%H:%M %Z'; }
[ -n "$last" ] || check_emit "$NAME" fail "no answered sample in $today's or $yesterday's ledger at $(check_now)" "$NEXT"
age=$(( (now_s - last) / 60 ))
facts="last sample $(hm "$last") ($age min ago), $n_ok answered in the last hour"
[ "$n_miss" -gt 0 ] && facts+=", $n_miss missed (last: $miss_err)"
facts+=", live_seats $live, walls today $walls"
[ -n "$wall_open" ] && facts+=" (one open since $wall_open)"
status=ok
if [ "$age" -gt 15 ]; then
  check_emit "$NAME" fail "no answered sample for $age min: $facts, at $(check_now)" "$NEXT"
fi
if [ -z "$spend_at" ]; then
  status=warn; facts+="; gateway spend never read in these two days"
else
  sage=$(( (now_s - spend_at) / 60 ))
  facts+="; gateway spend read $(hm "$spend_at"), today \$$spend_today"
  [ "$sage" -gt 120 ] && { status=warn; facts+=" (not read for $sage min)"; }
fi
check_emit "$NAME" "$status" "$facts, at $(check_now)" "$NEXT"
