#!/usr/bin/env bash
# CHECK fable-use: each seat's Fable cap read with its shared week, and whether any seat can serve Fable
# (docs/CHECKS.md). Daily.
#   Fable is a cap inside the shared weekly pool, not an allowance of its own (JP 2026-12-06 17:3x;
#   Anthropic's 7d_oi bucket is model-scoped): a seat serves Fable only while both its Fable cap and its
#   shared week have room. A seat whose shared week is spent has no Fable left, whatever its cap reads.
#   warn: no enabled seat can serve Fable (every seat has its Fable cap or its shared week at 100 %);
#         names when the soonest seat comes back
#   fail: the quota endpoint does not answer, answers without the accounts list, or holds an account
#         entry that is not an object or a Fable or shared bucket that is present but malformed
#         (utilization outside 0..1, or no numeric reset time): an unreadable bucket is never read as ok
# Seats without a Fable or a shared bucket are named and never counted as able to serve.
# Inputs (tests): CHECK_QUOTA_FILE (read instead of the endpoint), CHECK_QUOTA_URL, CHECK_NOW_MS.
set -uo pipefail
. "$(dirname "$0")/lib.sh"
NAME=fable-use
NEXT="next run tomorrow 07:40 · owner teamclaude lane"
url=${CHECK_QUOTA_URL:-http://127.0.0.1:3456/teamclaude/quota}
if [ -n "${CHECK_QUOTA_FILE:-}" ]; then
  body=$(cat "$CHECK_QUOTA_FILE" 2>/dev/null) || check_emit "$NAME" fail "cannot read $CHECK_QUOTA_FILE at $(check_now)" "$NEXT"
else
  body=$(env -u HTTPS_PROXY -u HTTP_PROXY -u https_proxy -u http_proxy -u ALL_PROXY \
    curl -q -s -f --noproxy '*' --max-time 15 "$url" 2>/dev/null) \
    || check_emit "$NAME" fail "quota endpoint $url did not answer at $(check_now)" "$NEXT"
fi
now_ms=${CHECK_NOW_MS:-$(( $(date +%s) * 1000 ))}
r=$(jq -r -s --argjson now "$now_ms" '
  # the local part only, reduced to [A-Za-z0-9._-]: a name never carries an escape into the line
  def who: (.name // "?") | tostring | split("@")[0] | gsub("[^A-Za-z0-9._-]"; "?");
  def pct: (. * 100 + 0.5 | floor | tostring) + "%";
  # a bucket is either absent (null or missing: named, never able to serve) or valid (utilization in
  # [0,1], a positive numeric resetAt); anything else, or an account entry that is not an object, is BAD
  def valid: type == "object" and (.utilization | type) == "number" and .utilization >= 0 and .utilization <= 1
                 and (.resetAt | type) == "number" and .resetAt > 0;
  def state: if . == null then {u: null} elif valid then {u: .utilization, r: .resetAt} else {bad: true} end;
  if length != 1 or (.[0] | type) != "object" or (.[0].accounts | type) != "array"
     or ([.[0].accounts[] | type == "object"] | all | not) then "BAD" else
  [.[0].accounts[] | select(.disabled != true)
    | {who: who, f: (.buckets.weeklyFable | state), s: (.buckets.weeklyShared | state)}] as $rows
  | if ([$rows[] | .f.bad == true or .s.bad == true] | any) then "BAD" else
  [$rows[] | select(.f.u != null and .s.u != null)] as $known
  | [$known[] | select(.f.u < 1 and .s.u < 1)] as $can
  # a spent seat is back when the later of its spent buckets resets; the soonest such seat, if any
  | ([$known[] | select(.f.u >= 1 or .s.u >= 1)
       | [(.f | select(.u >= 1) | .r), (.s | select(.u >= 1) | .r)] | max | select(. > $now)] | min) as $back
  | [ ($known | length | tostring),
      ([$known[] | "\(.who) \(.f.u | pct) (\(.s.u | pct))"] | join(", ")),
      ($can | length | tostring),
      ([$can[].who] | join(" ")),
      (if $back == null then "" else ($back / 1000 | floor | tostring) end),
      ([$rows[] | select(.f.u == null) | .who] | join(" ")),
      ([$rows[] | select(.f.u != null and .s.u == null) | .who] | join(" "))
    ] | join("\u001f") end end' <<<"$body" 2>/dev/null) || r=BAD
# exactly one record of seven fields, or nothing here can be trusted
[ "$(printf '%s' "$r" | grep -c '')" = 1 ] && [ "$(printf '%s' "$r" | tr -cd '\037' | wc -c)" = 6 ] || r=BAD
[ "$r" = BAD ] || [ -z "$r" ] && check_emit "$NAME" fail "quota endpoint answered without a valid accounts list (or a malformed Fable or shared bucket) at $(check_now)" "$NEXT"
IFS=$'\x1f' read -r count per ncan can back nofable noshared <<<"$r"
status=ok
if [ "$count" = 0 ]; then fact="no seat reports both a Fable and a shared bucket"
else
  fact="Fable cap used (shared week): $per; Fable servable on $ncan of $count"
  if [ "$ncan" = 0 ]; then
    status=warn
    if [ -n "$back" ]; then fact+=", soonest back $(date -d "@$back" '+%a %H:%M %Z')"; else fact+=", no reset ahead is known"; fi
  else fact+=": $can"; fi
fi
[ -n "$nofable" ] && fact+=", no Fable bucket: $nofable"
[ -n "$noshared" ] && fact+=", no shared bucket: $noshared"
fact+=", at $(check_now)"
check_emit "$NAME" "$status" "$fact" "$NEXT"
