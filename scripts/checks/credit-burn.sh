#!/usr/bin/env bash
# CHECK credit-burn: the Anthropic Team API credit pinned in credit-burn.json burns out at least margin_days (7) before
# it expires (docs/CHECKS.md; Flow 262570f5 item 4, Sen 2026-12-24 09:58). Daily at 08:05, so the lead's 08:11 pass
# carries it.
#   Source: `forge spend --since <since> --json` (forge.spend/v1, UTC days). Claude spend is the rows whose key_alias is
#   in key_aliases (this CLI buckets them as provider "other").
#   spent counts the days before the UTC day of expiry only; that day straddles the instant.
#   rate = the mean of that spend over the last 3 complete UTC days (fewer only right after the grant); projected
#   burn-out = now + left / rate (a rate of 0 never burns out).
#   ok:   it burns out on or before expiry minus margin_days, or nothing is left
#   warn: it burns out later than that but by expiry
#   fail: it burns out after expiry, or never, or cannot be told (no complete UTC day since the grant yet); credit
#         left at expiry; forge failing, or answering anything but a full forge.spend/v1 reading for today (an
#         instrument zero is never ok); a malformed or repeated row anywhere in the answer; a bad conf
# forge.spend/v1 carries ok, schema, since, tz, today and rows, and forge exits non-zero on incomplete data: an answer
# with any other field, or with another today, is not read.
# The line always carries spent, left, today's spend, the rate, the projected date and the daily target (left / days
# to expiry minus margin_days). Nothing forge prints on its own is published.
# Inputs (tests; the unit sets none of them): CHECK_NOW (epoch seconds), CHECK_NOW_AFTER (epoch seconds: the clock
# once forge is done), CHECK_NOW_FINAL (epoch seconds: the clock before the time-dependent arithmetic); the last two are
# read only with CHECK_NOW and default to the one before. CHECK_CREDIT_CONF (default: credit-burn.json beside this
# script), CHECK_FORGE_TIMEOUT (seconds, 1..60; only shortens), CHECK_READ_TIMEOUT (seconds, 1..10, each read of the
# answer; only shortens), CHECK_DEADLINE (seconds, 1..100, the whole check; only shortens), CHECK_CREDIT_WORK (an
# executable run as the work in place of this script's own, to drive the result channel), CHECK_STATE_DIR.
#
# Three layers (xreview #219 r6.1, #222 r1.1-4), one deadline:
#   outer      (no argument; what the unit runs): shell builtins only, plus `timeout`, `kill`, `sleep` from the default
#              PATH. It runs the supervisor under `timeout -k 2 <deadline>` (100 s) and waits. The supervisor exits 0
#              only once its line is published AND read back from the state directory; any other end (the deadline,
#              a crash, a result that could not be written, a TERM/INT/HUP to the outer layer) makes the outer layer
#              print a fail line itself (builtins only) and try once to write it to the state directory, bounded by
#              FALLBACK_S (5 s) with its own 2 s lock wait, then exit 1. The bound on every path: deadline 100 + KILL
#              grace 2 + fallback 5 + its KILL grace 1 = 108 s, under the unit's TimeoutStartSec=120; a signal adds
#              at most 2 s of waiting for the supervisor's process group to end.
#   supervisor (__cb_supervise__): lib.sh, the state and work directories, the result file (opened on fd 5 and
#              unlinked), the work, the one record it reads back, the publish. Everything it does is under the deadline.
#   work       (__cb_work__): the reading. Its result is ONE record on fd 5, "status<TAB>fact<NL>", written with a
#              checked printf (a failed write is exit 1). The supervisor accepts it only when the work exited 0, the
#              read succeeded, the record ends in its newline, nothing follows it, and it is a status and a fact.
# Outside the guarantee: SIGKILL of the outer layer (nothing can run after it; the supervisor then finishes or not on its
# own, still under its deadline). When the state directory cannot take a line (unwritable, full, locked by another run
# for longer than the lock waits, stalled), the fail line still goes to stdout (the journal), stderr says the state was
# not updated, the unit exits 1 (so it shows as failed), and credit-burn.line keeps its last result until summary.sh
# calls it stale (older than 2880 min).
set -uo pipefail
NAME=credit-burn
NEXT="next run tomorrow 08:05 · owner teamclaude lane"
DEADLINE_MAX=100     # seconds the whole check may take (CHECK_DEADLINE only shortens it)
FALLBACK_S=5         # seconds the outer layer's own fail publish may take
case ${1:-} in
  __cb_supervise__|__cb_work__) ;;
  *)
    deadline=${CHECK_DEADLINE:-$DEADLINE_MAX}
    { [[ "$deadline" =~ ^[1-9][0-9]{0,2}$ ]] && [ "$deadline" -le "$DEADLINE_MAX" ]; } || deadline=$DEADLINE_MAX
    sdir=${CHECK_STATE_DIR:-$HOME/.local/state/checks}
    cpid=
    fallback() { # fact: printed with builtins, then one bounded attempt at the state files
      trap '' TERM INT HUP
      local line="CHECK $NAME fail · $1 · $NEXT"
      printf '%s\n' "$line"
      # shellcheck disable=SC2016  # the child shell's arguments, expanded there
      if ! command -p timeout -k 1 "$FALLBACK_S" "$BASH" -c 'PATH=/usr/bin:/bin
        { flock -w 2 8 || exit 3
          t=$(mktemp "$1/$2.line.XXXXXX") || exit 4
          { printf "%s\n" "$3" > "$t" && mv -f "$t" "$1/$2.line"; } || { rm -f "$t"; exit 4; }
          printf "%s %s\n" "$(date -Iseconds)" "$3" >> "$1/$2.log"
        } 8<"$1"' _ "$sdir" "$NAME" "$line" 2>/dev/null; then
        printf '%s\n' "credit-burn: this fail could not be written to $sdir/$NAME.line (unwritable, locked or stalled); the last result there stands until summary.sh calls it stale (2880 min)" >&2
      fi
      exit 1
    }
    # shellcheck disable=SC2329  # invoked from the traps below
    stop() { # the signal's name: end the supervisor's process group (2 s, then KILL), then publish the fail
      trap '' TERM INT HUP
      if [ -n "$cpid" ]; then
        kill -TERM -- "-$cpid" 2>/dev/null || kill -TERM "$cpid" 2>/dev/null
        for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do kill -0 "$cpid" 2>/dev/null || break; command -p sleep 0.1; done
        kill -KILL -- "-$cpid" 2>/dev/null; kill -KILL "$cpid" 2>/dev/null
      fi
      fallback "credit-burn was stopped by $1 before it published, at $(printf '%(%H:%M)T' -1)"
    }
    trap 'stop TERM' TERM; trap 'stop INT' INT; trap 'stop HUP' HUP
    # in the background, so a trapped signal ends the wait at once
    command -p timeout -k 2 "$deadline" "$BASH" "$0" __cb_supervise__ &
    cpid=$!
    wait "$cpid"; rc=$?
    case $rc in
      0) exit 0 ;;
      124|137) fallback "credit-burn did not finish within its $deadline s deadline, at $(printf '%(%H:%M)T' -1)" ;;
      3) fallback "credit-burn's line could not be written to $sdir/$NAME.line, at $(printf '%(%H:%M)T' -1)" ;;
      *) fallback "credit-burn stopped without publishing (exit $rc), at $(printf '%(%H:%M)T' -1)" ;;
    esac
    ;;
esac
here=$(dirname "$0")
. "$here/lib.sh"

if [ "$1" = __cb_supervise__ ]; then
  sdir=${CHECK_STATE_DIR:-$HOME/.local/state/checks}
  work=''
  trap '[ -z "$work" ] || rm -rf -- "$work"' EXIT
  # the publish: check_emit on the system's tools, then the line read back; exit 0 only when it is there, else 3
  publish() { # status fact
    local got=''
    [ -z "$work" ] || { rm -rf -- "$work"; work=''; }
    # shellcheck disable=SC2030  # the system PATH for the publish only: the subshell is the point
    ( PATH=/usr/local/bin:/usr/bin:/bin; check_emit "$NAME" "$1" "$2" "$NEXT" )
    IFS= read -r got < "$sdir/$NAME.line" 2>/dev/null
    [ "$got" = "CHECK $NAME $1 · $2 · $NEXT" ] && exit 0
    exit 3
  }
  if ! { mkdir -p "$sdir" 2>/dev/null && work=$(mktemp -d "$sdir/.$NAME.XXXXXX") && resf=$(mktemp "$work/r.XXXXXX") \
      && exec 5>"$resf" && rm -f -- "$resf"; }; then
    publish fail "no private directory for the check's work under $sdir, at $(check_now)"
  fi
  if [ -n "${CHECK_CREDIT_WORK:-}" ]; then CB_WORK=$work "$CHECK_CREDIT_WORK" > /dev/null 2>&1; wrc=$?
  else CB_WORK=$work "$BASH" "$0" __cb_work__ > /dev/null 2>&1; wrc=$?; fi
  # the one record, read back through the fd (a fresh open of the unlinked file): at most 4096 bytes and its size
  size=$(stat -L -c %s /proc/self/fd/5 2>/dev/null) || size=-1
  rec=$(head -c 4097 /proc/self/fd/5 2>/dev/null && printf x) || rec=''
  exec 5>&-
  case $rec in
    *x) rec=${rec%x} ;;
    *) publish fail "the work's result could not be read back, at $(check_now)" ;;
  esac
  [ "$wrc" = 0 ] || publish fail "the work stopped (exit $wrc) without a whole result, at $(check_now)"
  n=$(LC_ALL=C; printf '%s' "${#rec}")
  [ "$n" = "$size" ] && [ "$size" -le 4096 ] || publish fail "the work's result is not one readable record ($size bytes), at $(check_now)"
  [[ "$rec" == *$'\n' ]] || publish fail "the work's result was cut short (no end of record), at $(check_now)"
  body=${rec%$'\n'}
  [[ "$body" != *$'\n'* ]] || publish fail "the work's result holds more than one record, at $(check_now)"
  st=${body%%$'\t'*} fact=${body#*$'\t'}
  { [[ "$st" =~ ^(ok|warn|fail)$ ]] && [ "$fact" != "$body" ] && [ -n "$fact" ] && [[ "$fact" != *$'\t'* ]]; } \
    || publish fail "the work's result is not a status and a fact, at $(check_now)"
  publish "$st" "$fact"
  # shellcheck disable=SC2317  # a guard: publish always exits
  exit 3   # not reached: publish exits
fi

# the work (__cb_work__): its one result goes to the supervisor on fd 5, checked, never published from here
check_emit() { printf '%s\t%s\n' "$2" "$3" >&5 || exit 1; exit 0; }
{ : >&5; } 2>/dev/null || exit 2
ANSWER_MAX=8388608   # bytes of forge's answer read at most; 2026-12-24's answer was about 60 KiB
CONF_MAX=65536       # bytes of the conf read at most; the shipped one is under 300
CONF_S=10            # seconds the conf may take to read
DAY=86400
forge_s=${CHECK_FORGE_TIMEOUT:-60}
[[ "$forge_s" =~ ^([1-9]|[1-5][0-9]|60)$ ]] || forge_s=60
read_s=${CHECK_READ_TIMEOUT:-10}
[[ "$read_s" =~ ^([1-9]|10)$ ]] || read_s=10
tmp=${CB_WORK:-}
[ -d "$tmp" ] || check_emit "$NAME" fail "no private directory for the check's work, at $(check_now)" "$NEXT"
now=${CHECK_NOW:-$(date +%s)}
# no leading zero: $(( )) would read it as octal
[[ "$now" =~ ^(0|[1-9][0-9]{0,11})$ ]] || check_emit "$NAME" fail "bad CHECK_NOW, at $(check_now)" "$NEXT"

# the conf: a regular file (after links), at most CONF_MAX bytes, read within CONF_S seconds into a copy only this
# check writes; every field in shape, or nothing is asked (xreview #219 r3.1: a FIFO with no writer would block the
# read before any deadline starts, and /dev/zero never ends). The fd is opened and fstat'ed under the timeout, so a
# file swapped for a FIFO after the test is cut there too.
conf=${CHECK_CREDIT_CONF:-$here/credit-burn.json}
cname=$(basename -- "$conf")
today=$(date -u -d "@$now" +%F)
rconf=$(realpath -e -- "$conf" 2>/dev/null) || rconf=
[ -n "$rconf" ] || check_emit "$NAME" fail "bad conf $cname: unreadable or not JSON, at $(check_now)" "$NEXT"
[ -f "$rconf" ] || check_emit "$NAME" fail "bad conf $cname: not a regular file, at $(check_now)" "$NEXT"
# shellcheck disable=SC2016  # $1 and $2 are the child shell's arguments, expanded there
timeout -k 2 "$CONF_S" bash -c 'exec 3< "$1" || exit 2
  [ -f /proc/self/fd/3 ] || exit 9
  exec head -c "$2" <&3' _ "$rconf" $((CONF_MAX + 1)) > "$tmp/conf" 2>/dev/null
case $? in
  0) ;;
  9) check_emit "$NAME" fail "bad conf $cname: not a regular file, at $(check_now)" "$NEXT" ;;
  124|137) check_emit "$NAME" fail "bad conf $cname: not read within $CONF_S s, at $(check_now)" "$NEXT" ;;
  *) check_emit "$NAME" fail "bad conf $cname: unreadable or not JSON, at $(check_now)" "$NEXT" ;;
esac
[ "$(stat -c %s -- "$tmp/conf")" -le "$CONF_MAX" ] || check_emit "$NAME" fail "bad conf $cname: over 64 KiB, at $(check_now)" "$NEXT"
c=$(jq -r -s --arg today "$today" '
  # a date on the calendar: it survives the round trip (strptime alone reads February 30 as March 2)
  def date: . as $d | type == "string" and test("^[0-9]{4}-[0-9]{2}-[0-9]{2}$")
    and (try (strptime("%Y-%m-%d") | mktime | strftime("%Y-%m-%d") == $d) catch false);
  if length != 1 then "not exactly one JSON document" else .[0]
  | if type != "object" then "not an object"
    elif .schema != "teamclaude.credit/v1" then "schema"
    elif (.label | type) != "string" or (.label | test("^[A-Za-z0-9 ._()-]{1,60}$") | not) then "label"
    elif (.total_usd | type) != "number" or .total_usd <= 0 or .total_usd > 1000000 then "total_usd"
    elif (.since | date | not) then "since"
    elif (.expires | type) != "string"
      or (.expires | test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2})?(Z|[+-][0-9]{2}:[0-9]{2})$") | not) then "expires"
    elif .expires[0:10] <= .since then "expires is not after since"
    elif .since > $today then "since is later than today"
    elif (.margin_days | type) != "number" or .margin_days < 0 or .margin_days > 60 or (.margin_days | floor) != .margin_days then "margin_days"
    elif (.key_aliases | type) != "array" or (.key_aliases | length) == 0
      or ([.key_aliases[] | type == "string" and test("^[A-Za-z0-9._-]{1,64}$")] | all | not) then "key_aliases"
    elif (.display_tz | type) != "string" or (.display_tz | test("^[A-Za-z_]+(/[A-Za-z_+-]+){0,2}$") | not) then "display_tz"
    else ["OK", .label, (.total_usd | tostring), .since, .expires, (.margin_days | tostring), (.key_aliases | tojson), .display_tz] | join("\t") end
  end
' "$tmp/conf" 2>/dev/null) || c=
rm -f -- "$tmp/conf"   # read; nothing of the check's stays at a path while forge runs
IFS=$'\t' read -r cok label total since expires margin aliases tz <<<"$c"
[ "$cok" = OK ] || check_emit "$NAME" fail "bad conf $cname: ${c:-unreadable or not JSON}, at $(check_now)" "$NEXT"
# date -d is what refuses a day or hour that does not exist
exp=$(date -d "$expires" +%s 2>/dev/null) || check_emit "$NAME" fail "bad conf $cname: expires, at $(check_now)" "$NEXT"
[ -f "/usr/share/zoneinfo/$tz" ] || check_emit "$NAME" fail "bad conf $cname: display_tz, at $(check_now)" "$NEXT"
target=$((exp - margin * DAY))
expday=$(date -u -d "@$exp" +%F)
m() { LC_ALL=C printf '$%.2f' "$1"; }
when() { TZ=$tz date -d "@$1" '+%F %H:%M %Z'; }

# the reading: forge with only PATH and HOME (as models-feed runs it), bounded in time and in bytes. A failed or cut
# transport is never a zero; the bytes forge prints are not published. forge is given no path (xreview #219 r5): its
# stdout is a pipe the check's own head reads. The pipe ends only when every holder of forge's stdout has closed it, so
# a child that outlives forge and keeps it open (writing or not) runs the read into its deadline, forge's plus 3 s: a
# fail. Nothing is hunted or killed.
# The answer is at no path (xreview #219 r6.2): head writes it to a file opened on fd 3 and unlinked before forge
# starts, and every read (the size, the NUL test, the reading) goes through that fd (/proc/self/fd/3 in the reading
# process: a fresh open of the same file); forge gets neither fd 3 nor fd 5. So a producer that lists the state
# directory finds nothing of the check's to rewrite or swap. Out of scope: a same-uid process that deliberately reopens
# the check's own fds through /proc/<pid>/fd (a single-user host, the trust model of every check here).
ulimit -c 0
if ! { ans=$(mktemp "$tmp/a.XXXXXX") && exec 3>"$ans" && rm -f -- "$ans"; }; then
  check_emit "$NAME" fail "no private file for forge's answer, at $(check_now)" "$NEXT"
fi
# shellcheck disable=SC2031  # this is the work's own PATH; the publish's subshell PATH never reaches here
env -i PATH="$PATH" HOME="$HOME" timeout -k 2 "$forge_s" forge spend --since "$since" --json 2>/dev/null < /dev/null 3>&- 5>&- \
  | timeout -k 2 "$((forge_s + 3))" head -c $((ANSWER_MAX + 1)) >&3
st=("${PIPESTATUS[@]}"); frc=${st[0]} hrc=${st[1]}
case $hrc in
  0) ;;
  124|137) check_emit "$NAME" fail "a writer outlived forge or forge timed out (no end of its output within $((forge_s + 3)) s), at $(check_now)" "$NEXT" ;;
  *) check_emit "$NAME" fail "forge spend answer could not be stored (exit $hrc), at $(check_now)" "$NEXT" ;;
esac
size=$(stat -L -c %s /proc/self/fd/3 2>/dev/null) || size=0
[ "$size" -le "$ANSWER_MAX" ] || check_emit "$NAME" fail "forge spend answer over 8 MiB, at $(check_now)" "$NEXT"
case $frc in
  0) ;;
  124|137) check_emit "$NAME" fail "forge spend timed out ($forge_s s), at $(check_now)" "$NEXT" ;;
  *) check_emit "$NAME" fail "forge spend failed (exit $frc), at $(check_now)" "$NEXT" ;;
esac
# every read of the answer is bounded and a timeout is a fail (and the whole check is under the deadline above)
if ! nonul=$(timeout -k 2 "$read_s" tr -d '\000' < /proc/self/fd/3 | timeout -k 2 "$read_s" wc -c); then
  check_emit "$NAME" fail "forge spend answer not read within $read_s s, at $(check_now)" "$NEXT"
fi
[ "$nonul" = "$size" ] || check_emit "$NAME" fail "forge spend answer holds a NUL byte, at $(check_now)" "$NEXT"

# the decision uses the clock once the answer is in, not the one read before forge ran (xreview #219 r4.2): forge may
# take up to its deadline, and expiry or burn-out can fall inside that. An acquisition that crosses a UTC day is not
# judged (its days and its rate were read against another day), nor one over which the clock went back.
if [ -n "${CHECK_NOW:-}" ]; then now2=${CHECK_NOW_AFTER:-$now}; else now2=$(date +%s); fi
[[ "$now2" =~ ^(0|[1-9][0-9]{0,11})$ ]] || check_emit "$NAME" fail "bad CHECK_NOW_AFTER, at $(check_now)" "$NEXT"
[ "$now2" -ge "$now" ] || check_emit "$NAME" fail "the clock went back during acquisition, at $(check_now)" "$NEXT"
day0=$(date -u -d "@$now" +%F)
[ "$(date -u -d "@$now2" +%F)" = "$day0" ] || check_emit "$NAME" fail "acquisition crossed a UTC day (began $day0), at $(check_now)" "$NEXT"
now=$now2

# the last 3 complete UTC days, none before the grant
win=()
for k in 3 2 1; do d=$(date -u -d "@$((now - k * DAY))" +%F); [[ "$d" < "$since" ]] || win+=("$d"); done
wjson=$(jq -n -c '$ARGS.positional' --args "${win[@]}")

# shellcheck disable=SC2016  # a jq program behind timeout: its $names are jq's
r=$(timeout -k 2 "$read_s" jq -r -s --arg since "$since" --arg today "$today" --arg expday "$expday" --argjson win "$wjson" --argjson aliases "$aliases" \
  --argjson total "$total" '
  def day: . as $d | type == "string" and test("^[0-9]{4}-[0-9]{2}-[0-9]{2}$")
    and (try (strptime("%Y-%m-%d") | mktime | strftime("%Y-%m-%d") == $d) catch false);
  def name: type == "string" and length > 0;
  def money: type == "number" and . >= 0 and . < 1000000;
  if length != 1 or (.[0] | type) != "object" then "BAD\tforge spend answer is not one JSON object"
  else .[0] as $a
  | if $a.ok != true then "BAD\tforge spend answered ok: false"
    elif $a.schema != "forge.spend/v1" then "BAD\tforge spend answer is not forge.spend/v1"
    elif $a.since != $since then "BAD\tforge spend answered for \($a.since | tostring | .[0:10] | gsub("[^0-9-]"; "?")), not \($since)"
    elif $a.tz != "UTC" then "BAD\tforge spend days are not UTC days"
    elif $a.today != $today then "BAD\tforge spend answer is not for today (\($today) UTC)"
    elif ($a | keys - ["ok", "rows", "schema", "since", "today", "tz"] | length) > 0
      then "BAD\tforge spend answer has fields forge.spend/v1 does not (not read as a full answer)"
    elif ($a.rows | type) != "array" then "BAD\tforge spend answer has no rows list"
    elif ($a.rows | length) == 0 then "BAD\tforge spend answered no rows at all (a ledger that shows nothing is not a zero)"
    else
      # the whole answer in shape, every row, or none of it is read (never a partial sum)
      ([$a.rows | to_entries[] | select((.value | type) != "object" or (.value.day | day | not) or .value.day < $since
          or .value.day > $today or (.value.key_alias | name | not) or (.value.provider | name | not) or (.value.model | name | not)
          or (.value.spend_usd | money | not)) | .key + 1]
        | first) as $bad
      | if $bad != null then "BAD\tforge spend row \($bad) of \($a.rows | length) is malformed"
        else
        # one row per day, key alias, provider and model: a repeat would be summed twice
        (reduce ($a.rows | to_entries[]) as $e ({seen: {}, at: null};
          ($e.value | [.day, .key_alias, .provider, .model] | tojson) as $k
          | if .at != null then . elif .seen[$k] then .at = $e.key + 1 else .seen[$k] = true end) | .at) as $rep
        | if $rep != null then "BAD\tforge spend row \($rep) of \($a.rows | length) repeats an earlier day, key alias, provider and model"
        else [$a.rows[] | select(.key_alias | IN($aliases[]))] as $c
        # only a day that ended before the expiry instant is surely the credit: the expiry day itself cannot be split
        | ($c | map(select(.day < $expday) | .spend_usd) | add // 0) as $spent
        | ($c | map(select(.day == $today) | .spend_usd) | add // 0) as $tday
        | ($c | map(select(.day | IN($win[])) | .spend_usd) | add // 0) as $wsum
        | ($total - $spent | if . < 0 then 0 else . end) as $left
        | (if ($win | length) == 0 then null else $wsum / ($win | length) end) as $rate
        | ["OK", $spent, $left, $tday, ($rate // "unknown")] | map(tostring) | join("\t")
        end
        end
    end
  end' /proc/self/fd/3 2>/dev/null); jrc=$?
case $jrc in
  0) ;;
  124|137) check_emit "$NAME" fail "forge spend answer not read within $read_s s, at $(check_now)" "$NEXT" ;;
  *) r=$'BAD\tforge spend answer is not one JSON object' ;;
esac
IFS=$'\t' read -r rok spent left tday rate <<<"$r"
[ "$rok" = OK ] || check_emit "$NAME" fail "${spent:-forge spend answer not read}, at $(check_now)" "$NEXT"

# the clock again, right before the time-dependent arithmetic (xreview #222 r1.5): the reading above may have taken
# up to its bound, and expiry, the margin date or burn-out can fall inside it. The same rules as after acquisition.
if [ -n "${CHECK_NOW:-}" ]; then now3=${CHECK_NOW_FINAL:-$now}; else now3=$(date +%s); fi
[[ "$now3" =~ ^(0|[1-9][0-9]{0,11})$ ]] || check_emit "$NAME" fail "bad CHECK_NOW_FINAL, at $(check_now)" "$NEXT"
[ "$now3" -ge "$now" ] || check_emit "$NAME" fail "the clock went back while the answer was read, at $(check_now)" "$NEXT"
[ "$(date -u -d "@$now3" +%F)" = "$day0" ] || check_emit "$NAME" fail "the reading crossed a UTC day (began $day0), at $(check_now)" "$NEXT"
now=$now3
# shellcheck disable=SC2016  # a jq program behind timeout: its $names are jq's
c=$(timeout -k 2 "$read_s" jq -n -r --argjson left "$left" --arg rate "$rate" --argjson now "$now" --argjson exp "$exp" --argjson target "$target" '
  ($rate | if . == "unknown" then null else tonumber end) as $rate
  # the projected burn-out instant, rounded up (a reading never lands earlier than it is)
  | (if $left <= 0 then "spent" elif $rate == null then "unknown" elif $rate == 0 then "never"
     else ($now + $left / $rate * 86400 | ceil) | if . > $now + 3650 * 86400 then "far" else . end end) as $out
  | (if $left <= 0 or $now >= $exp then ["none", 0]
     elif $target > $now then ["margin", $left / (($target - $now) / 86400)]
     else ["expiry", $left / (($exp - $now) / 86400)] end) as $goal
  | (if $rate == null or $rate == 0 or $now >= $exp then $left
     else ($left - $rate * ($exp - $now) / 86400) | if . < 0 then 0 else . end end) as $unspent
  | ["OK", $out, $goal[0], $goal[1], $unspent] | map(tostring) | join("\t")' 2>/dev/null) || c=
IFS=$'\t' read -r cok burnout goal goalrate unspent <<<"$c"
[ "$cok" = OK ] || check_emit "$NAME" fail "the projection could not be computed within $read_s s, at $(check_now)" "$NEXT"

if [ "$rate" = unknown ]; then ratetxt="rate unknown (no complete UTC day since the grant yet)"
else ratetxt="rate $(m "$rate")/day over ${win[0]:5}..${win[-1]:5} UTC"; fi
if [ "$now" -ge "$exp" ]; then
  if [ "$burnout" = spent ]; then status=ok burn="already spent"
  else status=fail burn="never: expired $(when "$exp") with $(m "$left") unspent"; fi
else
  case $burnout in
    spent) status=ok burn="already spent" ;;
    unknown) status=fail burn="unknown (no rate yet)" ;;
    never) status=fail burn="never at this rate ($(m "$unspent") would expire unspent)" ;;
    far) status=fail burn="not within 10 years at this rate ($(m "$unspent") would expire unspent)" ;;
    *)
      if [ "$burnout" -le "$target" ]; then status=ok burn="~$(when "$burnout"), on or before $(when "$target") ($margin days before expiry)"
      elif [ "$burnout" -le "$exp" ]; then status=warn burn="~$(when "$burnout"), after $(when "$target") ($margin days before expiry)"
      else status=fail burn="~$(when "$burnout"), after expiry ($(m "$unspent") would expire unspent)"; fi ;;
  esac
fi
case $goal in
  margin) goaltxt="target $(m "$goalrate")/day to burn out by $(when "$target")" ;;
  expiry) goaltxt="target $(m "$goalrate")/day to burn out by expiry (the $margin-day margin date has passed)" ;;
  *) if [ "$burnout" = spent ]; then goaltxt="target $(m 0)/day (nothing left)"; else goaltxt="target $(m 0)/day (expired)"; fi ;;
esac
# the last guard before the line (xreview #222 r1.5): judged at $now, so the line stands only if the clock has not
# gone back, at most 2 s have passed, and no decision boundary (expiry, the margin date, the end of the UTC day) fell
# in between; otherwise the decision is not trusted
line="$label: $(m "$spent") spent, $(m "$left") left of $(m "$total") (expires $(when "$exp")); today $(m "$tday"); $ratetxt; burns out $burn; $goaltxt, at $(check_now)"
eod=$(( $(date -u -d "$day0" +%s) + DAY ))
if [ -n "${CHECK_NOW:-}" ]; then now4=$now; else now4=$(date +%s); fi
for b in "$exp" "$target" "$eod"; do
  if [ "$now4" -lt "$now" ] || [ "$((now4 - now))" -gt 2 ] || { [ "$b" -gt "$now" ] && [ "$b" -le "$now4" ]; }; then
    check_emit "$NAME" fail "the judgement took $((now4 - now)) s or crossed a decision boundary (expiry, the margin date or a UTC day), so it is not published, at $(check_now)" "$NEXT"
  fi
done
check_emit "$NAME" "$status" "$line" "$NEXT"
