#!/usr/bin/env bash
# CHECK master-red: the default branch is red → this check is red (docs/CHECKS.md). Hourly.
# Sen 2026-11-24 06:4x (the date-bomb class, #99): a red master is a Flow row within the hour, filed by whoever sees
# it (test/README.md). Sen 2026-12-02 21:07 (#122 r1 ruling): a red master fails, full stop; a row only says who owns
# it. It reads the NEWEST commit of the branch and that commit's check runs, nothing older:
#   fail: a check run on the head concluded failure, timed_out, cancelled, action_required or startup_failure. The
#         line names every failing Actions run id with its failing jobs (the workflow name read for the first 3, the
#         rest "+N more" by id), a check from another app by app and check-run id, since when (the earliest
#         completion among the failing runs; failing runs with no completion time are named, never dropped), and the
#         open Flow rows that name the red ("owned by"), or that none does.
#   warn: UNMEASURED, never ok: the head's runs are queued or in progress, it has none, or none is from GitHub
#         Actions; or the reading cannot be trusted: any gh call exited non-zero (a rate limit included; its error is
#         quoted), a reply is not the shape asked for (the workflow lookup too), total_count is not the number of runs
#         in the reply, a run is for another commit than the head, a run completed with another conclusion, or there
#         are more runs than one page holds.
#   ok:   the head has check runs, at least one from GitHub Actions, and every one completed as success, skipped or
#         neutral; the line says how many were read.
# A Flow row names the red when its text carries the head's short sha, or the repo name with "master" (or "main")
# and "red".
# Inputs (tests): CHECK_MR_REPO, CHECK_MR_BRANCH, CHECK_NOW_MS. gh and flow are found on PATH: the tests put fakes
# there that serve fixtures, so what they exercise is this acquisition, not a stand-in for it.
set -uo pipefail
. "$(dirname "$0")/lib.sh"
NAME=master-red
NEXT="next run in 1 h · owner teamclaude lane"
repo=${CHECK_MR_REPO:-jphein/teamclaude}
branch=${CHECK_MR_BRANCH:-master}
now_ms=${CHECK_NOW_MS:-$(( $(date +%s) * 1000 ))}
now_s=$(( now_ms / 1000 ))
tmp=$(mktemp -d) || check_emit "$NAME" fail "no temp dir for the readings at $(check_now)" "$NEXT"
trap 'rm -rf "$tmp"' EXIT
clean() { tr '\n' ' ' | sed 's/ *$//' | tr -c 'A-Za-z0-9 ._:/()#,=@-' '?' | head -c 240; }
unmeasured() { check_emit "$NAME" warn "UNMEASURED: $1, at $(check_now)" "$NEXT"; }

# gh_get <key> <path>: the reply in $tmp/<key>; a non-zero exit is UNMEASURED with gh's own error text
gh_get() {
  gh api "$2" > "$tmp/$1" 2> "$tmp/$1.err"
  local rc=$?
  [ "$rc" = 0 ] || unmeasured "gh api $2 exited $rc: $(clean < "$tmp/$1.err")"
}

gh_get head "repos/$repo/commits/$branch"
sha=$(jq -r 'if type == "object" and (.sha | type) == "string" and (.sha | test("^[0-9a-f]{40}$")) then .sha else empty end' "$tmp/head" 2>/dev/null)
[ -n "$sha" ] || unmeasured "the head of $repo $branch did not parse"
short=${sha:0:7}

gh_get runs "repos/$repo/commits/$sha/check-runs?per_page=100"
# one verdict object; every field it prints is sanitised, so the line carries no text GitHub did not mean as a name
v=$(jq -c --argjson now "$now_s" --arg sha "$sha" '
  def secs: sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601;
  def red_c: ["failure", "timed_out", "cancelled", "action_required", "startup_failure"];
  def ok_c: ["success", "skipped", "neutral"];
  def nm: tostring | gsub("[^A-Za-z0-9 ._:()#,=@-]"; "?") | .[0:80];
  def actions: (.app.slug // "") == "github-actions" or ((.html_url // "") | test("/actions/runs/[0-9]+/job/"));
  if type != "object" or (.check_runs | type) != "array" or (.total_count | type) != "number" then {v: "BAD", why: "the check-runs reply has no check_runs array or total_count"}
  elif any(.check_runs[]; type != "object" or (.id | type) != "number" or (.name | type) != "string" or (.status | type) != "string") then {v: "BAD", why: "a check run without its id, name or status"}
  elif .total_count > (.check_runs | length) then {v: "BAD", why: "\(.total_count) check runs, more than the \(.check_runs | length) one page holds"}
  elif .total_count != (.check_runs | length) then {v: "BAD", why: "total_count \(.total_count) but \(.check_runs | length) check runs in the reply"}
  # every run must be for the commit asked about (#122 r2 point 3): a reply carrying an older commit is not this head
  elif any(.check_runs[]; .head_sha != $sha) then {v: "BAD", why: "check runs for another commit (\([.check_runs[] | select(.head_sha != $sha) | (.head_sha // "none") | tostring | .[0:7] | nm] | unique | join(", ")))"}
  elif (.check_runs | length) == 0 then {v: "NONE"}
  else .check_runs as $r
  | [$r[] | select(.conclusion as $k | red_c | index($k))] as $red
  | if ($red | length) > 0 then
      {v: "RED",
       reds: [$red[] | {id, name: (.name | nm), concl: (.conclusion | nm), app: ((.app.slug // "?") | nm),
                        run: (((.html_url // "") + " " + (.details_url // "")) | capture("/actions/runs/(?<r>[0-9]+)/job/").r // null),
                        at: (if (.completed_at | type) == "string" then (.completed_at | try secs catch null) else null end)}]}
      | .since = ([.reds[].at | select(. != null)] | min)
      | .unknown = [.reds[] | select(.at == null) | .name]
    elif any($r[]; .status != "completed") then
      {v: "PENDING", what: ([$r[] | select(.status != "completed") | .status | nm] | group_by(.) | map("\(length) \(.[0])") | join(", ")), n: ($r | length)}
    # green needs CI itself among the runs: other apps passing say nothing of the tests (#122 r2 point 1)
    elif all($r[]; .conclusion as $k | ok_c | index($k)) and any($r[]; actions) then {v: "GREEN", n: ($r | length)}
    elif all($r[]; .conclusion as $k | ok_c | index($k)) then {v: "BAD", why: "\($r | length) check runs read, none from GitHub Actions"}
    else {v: "BAD", why: "check runs completed as \([$r[] | .conclusion | nm] | unique | join(", "))"}
    end
  end' "$tmp/runs" 2>/dev/null)
verdict=$(jq -r '.v // empty' <<<"$v" 2>/dev/null)
case $verdict in
  GREEN) check_emit "$NAME" ok "$repo $branch is green at $short ($(jq -r .n <<<"$v") check runs, all passed), at $(check_now)" "$NEXT" ;;
  NONE) unmeasured "$repo $branch $short has no check runs yet (0 check runs read)" ;;
  PENDING) unmeasured "$repo $branch $short undecided: $(jq -r .what <<<"$v") of $(jq -r .n <<<"$v") check runs" ;;
  BAD) unmeasured "$repo $branch $short: $(jq -r .why <<<"$v")" ;;
  RED) ;;
  *) unmeasured "the check runs of $repo $branch $short did not parse" ;;
esac

# red: name what failed. Every failing Actions run by its run id and failing jobs; the workflow name is read for the
# first 3 (one gh_get each, so a failed or malformed lookup is UNMEASURED like every other read, #122 r2 point 2), and
# the rest are named "+N more" by id (point 4); other apps by app and check-run id
what=""
n=0
more=""
nmore=0
for run in $(jq -r '[.reds[].run | select(. != null)] | unique | .[]' <<<"$v"); do
  [[ $run =~ ^[0-9]+$ ]] || unmeasured "a failing run of $repo $branch $short has a run id that is not a number"
  jobs=$(jq -r --arg r "$run" '[.reds[] | select(.run == $r) | "\(.name): \(.concl)"] | join(", ")' <<<"$v")
  n=$((n + 1))
  if [ "$n" -le 3 ]; then
    gh_get "wf$n" "repos/$repo/actions/runs/$run"
    name=$(jq -r --argjson id "$run" 'if type == "object" and .id == $id and (.name | type) == "string" then .name | gsub("[^A-Za-z0-9 ._:()#,=@-]"; "?") | .[0:60] else empty end' "$tmp/wf$n" 2>/dev/null)
    [ -n "$name" ] || unmeasured "$repo $branch $short is red, but the reply for Actions run $run did not parse"
    what+="${what:+; }workflow \"$name\" run $run ($jobs)"
  else
    nmore=$((nmore + 1))
    more+="${more:+; }run $run ($jobs)"
  fi
done
[ "$nmore" -gt 0 ] && what+="; +$nmore more (workflow not looked up): $more"
others=$(jq -r '[.reds[] | select(.run == null) | "app \(.app) check run \(.id) (\(.name): \(.concl))"] | join("; ")' <<<"$v")
[ -n "$others" ] && what+="${what:+; }$others"
hm() { date -d "@$1" '+%a %H:%M %Z'; }
since=$(jq -r '.since // empty' <<<"$v")
unknown=$(jq -r '.unknown | join(", ")' <<<"$v")
if [ -n "$since" ]; then
  when="since $(hm "$since") ($(( (now_s - since) / 3600 )) h)"
  [ -n "$unknown" ] && when+="; failing with no completion time, so possibly earlier: $unknown"
else
  when="since unknown: no failing run has a completion time ($unknown)"
fi
facts="$repo $branch is red at $short: $what, $when"

if flow --who teamclaude-42 list --open --json > "$tmp/rows" 2>/dev/null; then
  named=$(jq -r -n --rawfile rows "$tmp/rows" --arg short "$short" --arg repo "${repo##*/}" '
    ($rows | try fromjson catch null) as $open
    | if ($open | type) != "array" then "UNREAD" else
      [$open[] | select(type == "object")
       | select(((.what // "") + " " + (.last_line // "")) as $t
         | ($t | contains($short)) or (($t | test("\\b" + $repo + "\\b"; "i")) and ($t | test("\\b(master|main)\\b"; "i")) and ($t | test("\\bred\\b"; "i"))))
       | .id | tostring | gsub("[^0-9a-f]"; "")] | join(" ") end' 2>/dev/null) || named=UNREAD
else
  named=UNREAD
fi
case $named in
  UNREAD) check_emit "$NAME" fail "$facts; the open Flow rows could not be read, so no owner can be shown, at $(check_now)" "$NEXT" ;;
  "") check_emit "$NAME" fail "$facts; no open Flow row names it: file one (test/README.md: a red master is a row within the hour), at $(check_now)" "$NEXT" ;;
  *) check_emit "$NAME" fail "$facts; owned by Flow row(s) $named, at $(check_now)" "$NEXT" ;;
esac
