#!/usr/bin/env bash
# CHECK pool-quota: who in the teamclaude pool can serve right now, and when each barred seat comes back, every 15
# minutes (docs/CHECKS.md). The line is the per-seat picture lanes read before calling a notice a wall (Sen 2026-11-19:
# the lead's seat drew six per-seat notices in 18 h while the line read "5h 45-99% left", the 5h capacity of seats whose
# week was spent).
#   A seat (not disabled, status active) is
#     serving     when each governing bucket is under the proxy's OWN switch threshold for it: 5 hours under the
#                 unified5h threshold, the week under the unified7d one (fleet row d313214f, 12-28),
#     5h-full     when its week has room but its 5 hours do not: back at its 5h reset,
#     week-spent  when its week is at or over its threshold: back at its weekly reset,
#     unknown     when its weekly use is not reported (missing or not a number): never serving, never spent; named.
#   The thresholds come from GET /teamclaude/status, resolved the way the proxy resolves them (resolveFleetThreshold
#   in src/model.js): switchThresholds[<bucket>], then switchThresholds.default, then the bare switchThreshold. When
#   they cannot be read (no answer, no usable number in (0, 1]) the line says so and warns, and the old literals decide:
#   5 hours at 97 %, the week at 98 %. A seat with its own threshold in the status (accounts[].switchThreshold, #409)
#   is judged by it, resolved as the proxy does (resolveSwitchThreshold): its bare number, else its table entry for the
#   bucket, else its table default, else the fleet value. A seat the proxy and the check count differently (the
#   status's per-seat `unavailable`, null when the proxy would route to it) is named, and warns.
#   The per-seat back-at times, "week resets" and the line's "at" time carry their zone (the host's local time, e.g.
#   "Thu 20:59 PST"); the touch times keep #108's form (HH:MM today, "Sat 14:00" another day) by the lead's rule.
#   The touches (#108/#109): every seat's last reset and its keep-warm touch, from the stagger's follower; a touch more
#   than 60 s late, or missing 60 s after its reset, warns. The weekly reset is named ("week resets").
#   There is no weekly fail at a pool figure: the per-seat week state replaces it (a lane holds on "0 serving").
#   The count of serving seats is the seats named serving above; the proxy's live_seats never overrides it, and a
#   disagreement with it is said in the line and warns (an unknown-only pool can never read as serving).
#   fail: no seat serves (a real wall: the line names when the first seat comes back), the proxy serves no seat at
#         all (a wall too: the status names every seat the check reads serving as one it does not serve, lists no
#         active seat it serves, and live_seats, when reported, is 0), the endpoint does not answer, or it answers
#         without the aggregate numbers. A fail line never carries "a seat notice is not a wall while a seat serves".
#   warn: one seat serves, the servable 5h headroom is under 15 % (the raw figure when the proxy reports no servable
#         one), the weekly-shared remaining is at or under 15 %, or a seat bucket whose reset time is more than
#         15 minutes past still shows usage (the numbers stopped updating)
# Inputs (tests): CHECK_QUOTA_FILE (read instead of the endpoint), CHECK_QUOTA_URL, CHECK_STATUS_FILE (read instead of
# the status endpoint; a run with CHECK_QUOTA_FILE and no CHECK_STATUS_FILE never asks the live proxy), CHECK_STATUS_URL,
# CHECK_NOW_MS.
set -uo pipefail
. "$(dirname "$0")/lib.sh"
NAME=pool-quota
NEXT="a seat notice is not a wall while a seat serves · next run in 15 min · owner teamclaude lane"
NEXT_FAIL="next run in 15 min · owner teamclaude lane"   # a fail line drops the "not a wall" clause (#242 r2 N1)
url=${CHECK_QUOTA_URL:-http://127.0.0.1:3456/teamclaude/quota}
if [ -n "${CHECK_QUOTA_FILE:-}" ]; then
  body=$(cat "$CHECK_QUOTA_FILE" 2>/dev/null) || check_emit "$NAME" fail "cannot read $CHECK_QUOTA_FILE at $(check_now)" "$NEXT_FAIL"
else
  body=$(env -u HTTPS_PROXY -u HTTP_PROXY -u https_proxy -u http_proxy -u ALL_PROXY \
    curl -q -s -f --noproxy '*' --max-time 15 "$url" 2>/dev/null) \
    || check_emit "$NAME" fail "quota endpoint $url did not answer at $(check_now)" "$NEXT_FAIL"
fi
now_ms=${CHECK_NOW_MS:-$(( $(date +%s) * 1000 ))}
# The proxy's own switch thresholds and per-seat verdicts (fleet row d313214f, second item): one status read.
status_url=${CHECK_STATUS_URL:-http://127.0.0.1:3456/teamclaude/status}
sbody= sfail=
if [ -n "${CHECK_STATUS_FILE:-}" ]; then
  sbody=$(cat "$CHECK_STATUS_FILE" 2>/dev/null) || sfail="the status endpoint did not answer"
elif [ -n "${CHECK_QUOTA_FILE:-}" ]; then
  sfail="no status file given"   # a fixture run never reaches the live proxy
else
  sbody=$(env -u HTTPS_PROXY -u HTTP_PROXY -u https_proxy -u http_proxy -u ALL_PROXY \
    curl -q -s -f --noproxy '*' --max-time 15 "$status_url" 2>/dev/null) || sfail="the status endpoint did not answer"
fi
th=BAD
[ -n "$sfail" ] || th=$(jq -r '
  def thr($b): (if (.switchThresholds | type) == "object" then (.switchThresholds[$b] // .switchThresholds.default) else null end) as $v
    | (if ($v | type) == "number" then $v elif (.switchThreshold | type) == "number" then .switchThreshold else null end)
    | if type == "number" and . > 0 and . <= 1 then . else null end;
  if type != "object" then "BAD" else [thr("unified5h"), thr("unified7d")] | if any(. == null) then "BAD" else map(tostring) | join(" ") end end' <<<"$sbody" 2>/dev/null) || th=BAD
if [[ $th =~ ^[0-9.eE+-]+\ [0-9.eE+-]+$ ]]; then read -r t5 t7 <<<"$th"
else t5=0.97 t7=0.98; [ -n "$sfail" ] || sfail="no switch thresholds in it"; fi
# full name -> {u: the proxy's reason the seat cannot serve (null when it can), t5 and t7: the seat's own switch
# thresholds, resolved as the proxy resolves them (resolveSwitchThreshold, #409): its bare number, else its table entry
# for the bucket, else its table default (an entry outside (0, 1] is dropped, as the proxy's sanitizer drops it), else
# the fleet value}; {} when the status gave none. Keyed by the full name: two seats sharing a local part keep their own.
sv=$( [ -n "$sbody" ] && jq -c --argjson t5 "$t5" --argjson t7 "$t7" '
  def ok: if type == "number" and . > 0 and . <= 1 then . else null end;
  def own($b; $fleet): (if type == "number" then ok elif type == "object" then ((.[$b] | ok) // (.default | ok)) else null end) // $fleet;
  if type != "object" then {} else
  reduce ((.accounts // [])[]? | select(type == "object")) as $a ({};
    .[($a.name // "?") | tostring] = {
      u: ($a.unavailable | if . == null then null else tostring | gsub("[^A-Za-z0-9 ._:-]"; "?") | .[0:40] end),
      t5: ($a.switchThreshold | own("unified5h"; $t5)), t7: ($a.switchThreshold | own("unified7d"; $t7))}) end' <<<"$sbody" 2>/dev/null)
[[ $sv == \{* ]] || sv='{}'
# One record, \x1f-separated: five, servable, week, live, total, serving, fivefull, spent, stale, inactive, first_back_s,
# nlocal, unknown, reset_s, disagree, nout, nserved. serving: "name (5h x%, week y% used)" items joined by ", ";
# fivefull and spent: "names Day HH:MM" groups, soonest first, joined by ", " (seats whose resets fall in the same
# minute share one group). nlocal: the seats the seat data calls servable, which can differ from the proxy's own
# live_seats. nout: those of them the status names as seats the proxy does not serve. nserved: the active seats, in any
# state, the status names as seats the proxy serves (unavailable null).
r=$(jq -r -s --argjson now "$now_ms" --argjson t5 "$t5" --argjson t7 "$t7" --argjson sv "$sv" '
  # the local part only, reduced to [A-Za-z0-9._-]: a name never carries an escape into the line
  def who: (.name // "?") | tostring | (split("@")[0] // "") | gsub("[^A-Za-z0-9._-]"; "?") | if . == "" then "?" else . end;
  def u($b): (.buckets[$b].utilization // null) | if type == "number" then . else null end;
  # the full name of the seat (the key of $sv) and its own switch thresholds, the fleet values when the status has none
  def key: (.name // "?") | tostring;
  def T5: ($sv[key].t5 // $t5);
  def T7: ($sv[key].t7 // $t7);
  def at($b): (.buckets[$b].resetAt // null) | if type == "number" and . > 0 and . < 1e14 then (. / 1000 | floor) else null end;
  def p: if . == null then "?" else (. * 100 + 0.5 | floor | tostring) + "%" end;
  def hm: if . == null then "?" else strflocaltime("%a %H:%M %Z") end;
  # a week-spent seat serves again only when every blocking bucket has reset: its week, and its 5 hours too when those
  # are full; an unknown blocking reset makes the return unknown
  def wkback: at("weeklyShared") as $w
    | if (u("fiveHour") // 0) >= T5 then at("fiveHour") as $f | (if $w == null or $f == null then null else ([$w, $f] | max) end)
      else $w end;
  # [{t, who}] -> "a b Thu 20:59, c Fri 12:00": by time, a group per minute, unknown times last
  def backs: map({k: (if .t == null then 1e12 else (.t / 60 | floor) end), t, who}) | sort_by(.k, .who) | group_by(.k)
             | map("\(map(.who) | join(" ")) \(.[0].t | hm)") | join(", ");
  if length != 1 or (.[0] | type) != "object" then "BAD" else .[0] end
  | if . == "BAD" then "BAD" else
  .aggregate as $a
  | if ($a.fiveHour.remaining | type) != "number" or ($a.weeklyShared.remaining | type) != "number" then "BAD"
    else
      [.accounts[]? | select(.disabled != true)] as $seats
      | [$seats[] | select(.status == "active")] as $act
      | [$act[] | select(u("weeklyShared") != null and u("weeklyShared") < T7 and (u("fiveHour") // 0) < T5)] as $srv
      | [$act[] | select(u("weeklyShared") != null and u("weeklyShared") < T7 and (u("fiveHour") // 0) >= T5)] as $f5
      | [$act[] | select(u("weeklyShared") != null and u("weeklyShared") >= T7)] as $wk
      | [$act[] | select(u("weeklyShared") == null)] as $unk
      | ([$f5[] | at("fiveHour")] + [$wk[] | wkback] | map(select(. != null)) | min) as $first
      | [ $a.fiveHour.remaining,
          ($a.fiveHour.servableRemaining | if type == "number" then . else "" end),
          $a.weeklyShared.remaining,
          (.live_seats | if type == "number" then . else "" end),
          ($seats | length),
          ([$srv[] | "\(who) (5h \(u("fiveHour") | p), week \(u("weeklyShared") | p) used)"] | join(", ")),
          ([$f5[] | {t: at("fiveHour"), who: who}] | backs),
          ([$wk[] | {t: wkback, who: who}] | backs),
          ([$seats[] | . as $s
              | [.buckets[]? | select(type == "object" and (.resetAt | type) == "number"
                                      and .resetAt < ($now - 900000) and (.utilization // 0) > 0)]
              | select(length > 0) | $s | who] | unique | join(" ")),
          ([$seats[] | select(.status != "active") | "\(who)=\(.status | tostring | gsub("[^A-Za-z0-9._-]"; "?"))"] | join(" ")),
          (if $first == null then "" else ($first | hm) end),
          ($srv | length),
          ([$unk[] | who] | join(" ")),
          (if ($a.weeklyShared.nextResetAt | type) == "number" and $a.weeklyShared.nextResetAt > 0
             then ($a.weeklyShared.nextResetAt / 1000 | floor) else "" end),
          # a seat the proxy and the check count differently, by the per-seat verdict of the status, \u001e between them
          ([$seats[] | who as $w | key as $k | select($sv | has($k))
              | (if u("weeklyShared") == null then "weekly use unknown"
                 elif .status != "active" then "not active"
                 elif u("weeklyShared") >= T7 then "week-spent"
                 elif (u("fiveHour") // 0) >= T5 then "5h-full" else "serving" end) as $mine
              | $sv[$k].u as $pu
              | if $pu == null and $mine != "serving" then "proxy serves \($w), the check reads it \($mine)"
                elif $pu != null and $mine == "serving" then "the check reads \($w) serving, the proxy does not (\($pu))"
                else empty end] | unique | join("\u001e")),
          # the seats read serving that the status names as ones the proxy does not serve
          ([$srv[] | key as $k | select($sv | has($k) and .[$k].u != null)] | length),
          # the active seats, whatever the check reads them, that the status names as ones the proxy serves
          ([$act[] | key as $k | select($sv | has($k) and .[$k].u == null)] | length)
        ] | map(tostring) | join("\u001f") end end' <<<"$body" 2>/dev/null) || r=BAD
# exactly one record of seventeen fields, or nothing here can be trusted
[ "$(printf '%s' "$r" | grep -c '')" = 1 ] && [ "$(printf '%s' "$r" | tr -cd '\037' | wc -c)" = 16 ] || r=BAD
[ "$r" = BAD ] || [ -z "$r" ] && check_emit "$NAME" fail "quota endpoint answered without aggregate numbers at $(check_now)" "$NEXT_FAIL"
# \x1f, not a tab: read collapses runs of a whitespace IFS, so an empty field would shift the rest
IFS=$'\x1f' read -r five servable week live total serving fivefull spent stale inactive first_s nlocal unknown reset_s disagree nout nserved <<<"$r"
pct() { awk -v x="$1" 'BEGIN { printf "%d%%", x * 100 + 0.5 }'; }
[[ $live =~ ^[0-9]+$ ]] || live=   # the proxy's live_seats, or empty when it reports none
[[ $total =~ ^[0-9]+$ ]] || total=0
[[ $nlocal =~ ^[0-9]+$ ]] || nlocal=0
[[ $nout =~ ^[0-9]+$ ]] || nout=0
[[ $nserved =~ ^[0-9]+$ ]] || nserved=0
# The verdict follows the seats the line can NAME as serving (in window, week known and not spent). live_seats never
# overrides it (Sen 06:24 Sun): an unknown-only pool can never read as serving. A disagreement is said, and warns.
status=ok; why=()
if [ "$nlocal" = 0 ]; then
  if [ -n "$unknown" ]; then status=warn; why+=("no seat known to serve: weekly use unknown")
  else status=fail; why+=("no seat serves: a wall"); fi
elif [ "$nout" = "$nlocal" ] && [ "$nserved" = 0 ] && { [ -z "$live" ] || [ "$live" = 0 ]; }; then
  # the proxy serves no seat at all (#242 r1 row 2, r2 row 4): the status names every seat the check reads serving as
  # one it does not serve and lists no active seat it serves, and live_seats, when reported, is 0. A seat the proxy
  # serves that the check reads otherwise (week unknown, 5h-full) keeps it a warn, with its disagreement line.
  status=fail; why+=("the proxy serves none of the seats read serving: a wall")
elif [ "$nlocal" = 1 ]; then status=warn; why+=("one seat serves"); fi
if [ -n "$live" ] && [ "$live" != "$nlocal" ]; then
  [ "$status" = fail ] || status=warn
  why+=("proxy reports $live live, the seats read $nlocal serving")
fi
if [ -n "$disagree" ]; then
  [ "$status" = fail ] || status=warn
  IFS=$'\x1e' read -r -a dis <<<"$disagree"; why+=("${dis[@]}")
fi
if [ -n "$sfail" ]; then
  [ "$status" = fail ] || status=warn
  why+=("switch thresholds unreadable ($sfail): the old 5h 97% / week 98% rule")
fi
room=${servable:-$five}
awk -v x="$room" 'BEGIN { exit !(x < 0.15) }' && { [ "$status" = fail ] || status=warn; why+=("5h servable under 15%"); }
awk -v x="$week" 'BEGIN { exit !(x <= 0.15) }' && { [ "$status" = fail ] || status=warn; why+=("week at or under 15%"); }
[ -n "$stale" ] && { [ "$status" = fail ] || status=warn; why+=("stale buckets: $stale"); }
# The touches (row f8f91adf, JP 2026-11-27 13:0x; the lead's ruling on PR 108 round 1): every seat, from the
# stagger's follower, as "reset HH:MM, touch HH:MM, lag Ns", or "reset unknown, slot HH:MM starts it", or "reset
# unknown, no touch planned (<why>)". A touch more than 60 s after its reset warns, and so does a reset more than
# 60 s past with no touch, whatever its note says; the note (a failure, a skip) is appended, never an excuse.
# A window a request started right after the reset is a touch the proxy records as one (touchedBy "request").
tl=$(jq -r '
  def who: (.name // "?") | tostring | split("@")[0] | gsub("[^A-Za-z0-9._-]"; "?");
  def secs: if type == "string" then (try (sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601) catch "") else "" end;
  def clean: tostring | gsub("[^A-Za-z0-9 ._:()%+-]"; "?") | .[0:60];
  if (.stagger | type) != "object" then "NONE"
  elif .stagger.enabled != true then "OFF"
  else (.stagger.seats // [])[] | select(type == "object")
    # the reset reported: a pending one (no successful touch yet: retrying, given up, skipped) when it is newer
    # than the last reset a touch succeeded for, and then with no touch
    | (.lastResetAt | secs) as $l | (.pendingResetAt | secs) as $p
    | (if ($p | type) == "number" and (($l | type) != "number" or $p > $l) then [$p, "", ""]
       else [$l, (.touchedAt | secs), (if (.touchLagSeconds | type) == "number" then .touchLagSeconds else "" end)] end) as $rt
    | [who, $rt[0], $rt[1], $rt[2],
       ((.followNote // "") | clean), (.nextFollowAt | secs),
       (if (.slot | type) == "string" and (.slot | test("^[0-2][0-9]:[0-5][0-9]$")) then .slot else "" end),
       ((.last // "") | tostring | (try capture("^no slot today \\((?<w>[^)]*)\\)").w catch "") | clean)]
    | map(tostring) | join("\u001f") end' <<<"$body" 2>/dev/null) || tl=NONE
touches=
case $tl in
  NONE) ;;
  OFF) touches="stagger off" ;;
  *)
    parts=(); late=(); missing=()
    # HH:MM for a time today, "Sat 14:00" for any other day (a weekly reset days away must not read as today)
    today=$(date -d "@$(( now_ms / 1000 ))" '+%F')
    hm() { if [ "$(date -d "@$1" '+%F')" = "$today" ]; then date -d "@$1" '+%H:%M'; else date -d "@$1" '+%a %H:%M'; fi; }
    okt() { [[ $1 =~ ^[0-9]{9,11}$ ]]; }
    while IFS=$'\x1f' read -r w r tch lag note nxt slot nwhy; do
      [ -n "$w" ] || continue
      if okt "$r"; then
        if [[ $lag =~ ^-?[0-9]+$ ]] && okt "$tch"; then
          parts+=("$w reset $(hm "$r"), touch $(hm "$tch"), lag ${lag}s${note:+ ($note)}")
          [ "$lag" -gt 60 ] && late+=("$w +${lag}s")
        elif [ $(( now_ms / 1000 - r )) -gt 60 ]; then parts+=("$w reset $(hm "$r"), no touch${note:+ ($note)}"); missing+=("$w")
        else parts+=("$w reset $(hm "$r"), touch due${note:+ ($note)}"); fi
      elif okt "$nxt"; then parts+=("$w reset $(hm "$nxt"), touch due")
      elif [ -n "$slot" ]; then parts+=("$w reset unknown, slot $slot starts it")
      else parts+=("$w reset unknown, no touch planned${nwhy:+ ($nwhy)}"); fi
    done <<<"$tl"
    [ ${#late[@]} -gt 0 ] && { [ "$status" = fail ] || status=warn; why+=("touch late: ${late[*]}"); }
    [ ${#missing[@]} -gt 0 ] && { [ "$status" = fail ] || status=warn; why+=("touch missing: ${missing[*]}"); }
    touches=$( [ ${#parts[@]} -gt 0 ] && { IFS=$'\x1f'; echo "${parts[*]}"; } | sed $'s/\x1f/; /g')
    touches=${touches:-no seat} ;;
esac

fact="serving $nlocal of $total seats"
if [ "$nlocal" = 0 ]; then [ -n "$first_s" ] && fact+=", first back $first_s"
else fact+=": $serving"; fi
[ -n "$fivefull" ] && fact+="; 5h-full, back: $fivefull"
[ -n "$spent" ] && fact+="; week-spent, back: $spent"
[ -n "$unknown" ] && fact+="; weekly use unknown (never counted serving or spent): $unknown"
if [ -n "$servable" ]; then fact+="; 5h servable $(pct "$servable") (raw $(pct "$five")), week $(pct "$week") left"
else fact+="; 5h $(pct "$five") left, week $(pct "$week") left"; fi
[ ${#why[@]} -gt 0 ] && fact+=" ($(IFS=';'; echo "${why[*]}" | sed 's/;/; /g'))"
[[ $reset_s =~ ^[0-9]{9,11}$ ]] && fact+=", week resets $(date -d "@$reset_s" '+%a %m-%d %H:%M %Z')"
[ -n "$inactive" ] && fact+=", not active: $inactive"
[ -n "$touches" ] && fact+=", touches: $touches"
fact+=", at $(date '+%H:%M %Z')"
[ "$status" = fail ] && NEXT=$NEXT_FAIL
check_emit "$NAME" "$status" "$fact" "$NEXT"
