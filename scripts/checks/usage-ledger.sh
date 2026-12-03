#!/usr/bin/env bash
# CHECK usage-ledger: the usage ledger is being written (docs/CHECKS.md). Every 15 minutes.
#   fail: no answered sample (ok:true) in the last 900 s: a sample was missed (the sampler stopped, or the proxy did
#         not answer it, or answered without its collections: unmeasured, never zero); the newest answered sample is
#         dated more than 60 s ahead of now; today's file is missing after 00:20 local; a ledger file of today or
#         yesterday is not a regular readable file, or holds a malformed line other than a partial last line (a
#         write cut short), or stays locked by the sampler for over 30 s
#   Each file is read under a shared flock, the sampler's exclusive one keeping its cut-and-append whole.
#   warn: the gateway spend has not been read for over 2 hours, or not in these two days; the day's file hit its cap
#   ok:   otherwise; the line gives the newest sample, how many answered in the last hour, live_seats, walls started
#         today and an open wall's start (carried on every sample, so it is found however old it is)
# This reads the ledger, not the proxy: the sampler (usage-sample.mjs, every 5 minutes) cannot vouch for itself.
# Inputs (tests): CHECK_LEDGER_DIR, CHECK_NOW_MS, CHECK_LEDGER_LOCK_WAIT_S.
set -uo pipefail
. "$(dirname "$0")/lib.sh"
NAME=usage-ledger
NEXT="next run in 15 min · owner teamclaude lane"
dir=${CHECK_LEDGER_DIR:-$HOME/Projects/plan.realm.watch/data/usage-ledger}
now_ms=${CHECK_NOW_MS:-$(( $(date +%s) * 1000 ))}
lock_wait=${CHECK_LEDGER_LOCK_WAIT_S:-30}
now_s=$(( now_ms / 1000 ))
today=$(date -d "@$now_s" +%F)
# by the calendar, not now - 86400 s: a DST day is 23 or 25 h. "yesterday", not "-1 day": coreutils 9.4 (serialhub)
# reads "12:00 -1 day" as noon at UTC-1 plus one day, i.e. tomorrow (9.5+ reads it as meant)
yesterday=$(date -d "$today 12:00 yesterday" +%F)
hhmm=$(date -d "@$now_s" +%H%M)
files=()
for d in "$yesterday" "$today"; do
  f="$dir/$d.jsonl"
  if [ -e "$f" ] || [ -L "$f" ]; then
    { [ -f "$f" ] && [ ! -L "$f" ]; } || check_emit "$NAME" fail "$d.jsonl in $dir is not a regular file at $(check_now)" "$NEXT"
    [ -r "$f" ] || check_emit "$NAME" fail "$d.jsonl in $dir cannot be read at $(check_now)" "$NEXT"
    files+=("$f")
  elif [ "$d" = "$today" ] && [ "$((10#$hhmm))" -ge 20 ]; then
    check_emit "$NAME" fail "no ledger file for today ($today) in $dir at $(check_now): the sampler is not writing" "$NEXT"
  fi
done
[ ${#files[@]} -gt 0 ] || check_emit "$NAME" fail "no ledger file for $today or $yesterday in $dir at $(check_now): the sampler is not writing" "$NEXT"
# each file on its own: every line must parse, except a partial last line (a write cut short); the good ones go on
recs=""
for f in "${files[@]}"; do
  # only an UNTERMINATED last line is a write cut short; a last line that ends in a newline was written whole, so
  # malformed there is malformed (#120 r2 (4))
  # under a shared flock on the file: the sampler takes it exclusive to cut a fragment and append, so this read
  # never sees the cut without the records that replace it (#120 r3 (1)); 75 is the lock's own timeout
  out=$(flock -s -w "$lock_wait" -E 75 "$f" jq -R -s -c 'endswith("\n") as $whole | split("\n") | (if .[-1] == "" then .[:-1] else . end) as $l
    | [range(0; $l | length) as $i | ($l[$i] | try fromjson catch null) as $o | {i: $i, o: $o}] as $p
    | ([$p[] | select(.o == null or (.o | type) != "object") | select($whole or .i < ($l | length) - 1)] | length) as $bad
    | if $bad > 0 then "BAD \($bad)" else ($p[] | select(.o != null and (.o | type) == "object") | .o | tojson) end' "$f" 2>/dev/null)
  rc=$?
  [ "$rc" = 75 ] && check_emit "$NAME" fail "$(basename "$f") in $dir stayed locked for writing over $lock_wait s at $(check_now): the sampler is stuck mid-write" "$NEXT"
  [ "$rc" = 0 ] || check_emit "$NAME" fail "$(basename "$f") in $dir could not be read whole (exit $rc) at $(check_now)" "$NEXT"
  case $out in '"BAD '*) check_emit "$NAME" fail "$(basename "$f") in $dir holds $(sed 's/^"BAD \([0-9]*\)"$/\1/' <<<"$out") malformed line(s) at $(check_now)" "$NEXT" ;; esac
  recs+="$out"$'\n'
done
r=$(jq -r -s --argjson now "$now_s" --arg today "$today" '
  def ts: (.at // "") | sub("\\.[0-9]+Z$"; "Z") | try fromdateiso8601 catch null;
  def hm: strflocaltime("%H:%M %Z");
  [.[] | fromjson | select(type == "object" and (.at | type) == "string")] as $all
  | [$all[] | select(.t == "sample" and .ok == true and (ts != null))] as $ok
  | [$all[] | select(.t == "sample" and .ok == false and (ts != null))] as $miss
  | [$all[] | select(.t == "spend" and .ok == true and (ts != null))] as $spend
  | ($ok | max_by(ts)) as $last
  | [ (if $last then ($last | ts | tostring) else "" end),
      ([$ok[] | select(ts > $now - 3600 and ts <= $now + 60)] | length | tostring),
      ([$miss[] | select(ts > $now - 3600)] | length | tostring),
      ([$miss[] | select(ts > $now - 3600)] | max_by(ts) | .error // "" | gsub("[^A-Za-z0-9 ._:/,-]"; "?")),
      (if $last then ($last.live_seats // "?" | tostring) else "" end),
      ([$all[] | select(.t == "wall" and .state == "start" and (ts != null) and (ts | strflocaltime("%F")) == $today)] | length | tostring),
      # the wall as the NEWEST sample knows it: after a failed sample it is unknown from the first failure on, and
      # the open wall of the last answered sample is obsolete (#120 r2 (5))
      (([$miss[] | select(($last | not) or ts > ($last | ts))] | min_by(ts)) as $unk
       | if $unk then "?" + ($unk | ts | hm)
         elif $last and $last.wall.open == true and ($last.wall.since | type) == "string" then ($last.wall.since | sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601 | hm) else "" end),
      (if ($spend | length) > 0 then ($spend | max_by(ts) | ts | tostring) else "" end),
      (if ($spend | length) > 0 then ([($spend | max_by(ts)).rows[]? | select(.day == $today) | .spend] | add // 0 | . * 100 | round / 100 | tostring) else "" end),
      ([$all[] | select(.t == "overflow" and (ts != null) and (ts | strflocaltime("%F")) == $today)] | length | tostring)
    ] | join("\u001f")' <<<"${recs%$'\n'}" 2>/dev/null) || r=BAD
[ "$r" != BAD ] && [ "$(printf '%s' "$r" | grep -c '')" = 1 ] && [ "$(printf '%s' "$r" | tr -cd '\037' | wc -c)" = 9 ] \
  || check_emit "$NAME" fail "the ledger in $dir does not parse at $(check_now)" "$NEXT"
IFS=$'\037' read -r last n_ok n_miss miss_err live walls wall_open spend_at spend_today overflow <<<"$r"
hm() { date -d "@$1" '+%H:%M %Z'; }
[ -n "$last" ] || check_emit "$NAME" fail "no answered sample in $today's or $yesterday's ledger at $(check_now)" "$NEXT"
age_s=$(( now_s - last ))
[ "$age_s" -lt -60 ] && check_emit "$NAME" fail "the newest answered sample is dated $(hm "$last"), $(( -age_s )) s ahead of now, at $(check_now)" "$NEXT"
facts="last sample $(hm "$last") ($(( age_s > 0 ? age_s / 60 : 0 )) min ago), $n_ok answered in the last hour"
[ "$n_miss" -gt 0 ] && facts+=", $n_miss missed (last: $miss_err)"
facts+=", live_seats $live, walls started today $walls"
case $wall_open in
  '?'*) facts+=" (the wall unknown since ${wall_open#?}: no answered sample since)" ;;
  ?*) facts+=" (one open since $wall_open)" ;;
esac
[ "$age_s" -gt 900 ] && check_emit "$NAME" fail "no answered sample for $age_s s: $facts, at $(check_now)" "$NEXT"
status=ok
if [ -z "$spend_at" ]; then
  status=warn; facts+="; gateway spend never read in these two days"
else
  sage=$(( (now_s - spend_at) / 60 ))
  facts+="; gateway spend read $(hm "$spend_at"), today \$$spend_today"
  [ "$sage" -gt 120 ] && { status=warn; facts+=" (not read for $sage min)"; }
fi
[ "$overflow" -gt 0 ] && { status=warn; facts+="; today's file reached its size cap: later samples were not written"; }
check_emit "$NAME" "$status" "$facts, at $(check_now)" "$NEXT"
