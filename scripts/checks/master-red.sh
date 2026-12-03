#!/usr/bin/env bash
# CHECK master-red: the default branch is green, or its red is on a Flow row (docs/CHECKS.md). Hourly.
# Sen 2026-11-24 06:4x (the date-bomb class, #99): a red master is a Flow row within the hour, filed by whoever sees
# it (test/README.md); this check is that rule's mechanism.
#   fail: the newest decided commit on the default branch is red, it has been red for over 6 hours (since the first
#         failing run of the oldest red commit after the last green one), and no open Flow row names it; or the
#         branch or its check runs cannot be read
#   warn: red with an open Flow row that names it (the row is quoted), or red for under 6 hours with none yet
#   ok:   the newest decided commit is green
# A commit is red when any check run concluded failure, timed_out, cancelled, action_required or startup_failure;
# green when it has runs and every one completed as success, skipped or neutral; otherwise undecided (still
# running), and the walk goes on to the next older commit. A Flow row names the red when its text carries the
# head's short sha, or the repo name with "master" (or "main") and "red".
# Inputs (tests): CHECK_MR_COMMITS_FILE (the commits with their runs, as JSON, instead of GitHub), CHECK_MR_FLOW_FILE
# (open Flow rows, as `flow list --open --json` prints them), CHECK_MR_REPO, CHECK_MR_BRANCH, CHECK_NOW_MS.
set -uo pipefail
. "$(dirname "$0")/lib.sh"
NAME=master-red
NEXT="next run in 1 h · owner teamclaude lane"
repo=${CHECK_MR_REPO:-jphein/teamclaude}
branch=${CHECK_MR_BRANCH:-master}
now_ms=${CHECK_NOW_MS:-$(( $(date +%s) * 1000 ))}
if [ -n "${CHECK_MR_COMMITS_FILE:-}" ]; then
  commits=$(cat "$CHECK_MR_COMMITS_FILE" 2>/dev/null) || check_emit "$NAME" fail "cannot read $CHECK_MR_COMMITS_FILE at $(check_now)" "$NEXT"
else
  list=$(gh api "repos/$repo/commits?sha=$branch&per_page=10" --jq '[.[] | {sha, date: .commit.committer.date}]' 2>/dev/null) \
    || check_emit "$NAME" fail "cannot read the commits of $repo $branch at $(check_now)" "$NEXT"
  commits="["; sep=""
  for sha in $(jq -r '.[].sha' <<<"$list"); do
    [[ $sha =~ ^[0-9a-f]{40}$ ]] || check_emit "$NAME" fail "the commits of $repo $branch did not parse at $(check_now)" "$NEXT"
    runs=$(gh api "repos/$repo/commits/$sha/check-runs?per_page=100" --jq '[.check_runs[] | {name, status, conclusion, completed_at}]' 2>/dev/null) \
      || check_emit "$NAME" fail "cannot read the check runs of $repo ${sha:0:7} at $(check_now)" "$NEXT"
    commits+="$sep$(jq -c --arg sha "$sha" --argjson runs "$runs" '.[] | select(.sha == $sha) | . + {runs: $runs}' <<<"$list")"; sep=","
  done
  commits+="]"
fi
if [ -n "${CHECK_MR_FLOW_FILE:-}" ]; then
  rows=$(cat "$CHECK_MR_FLOW_FILE" 2>/dev/null) || check_emit "$NAME" fail "cannot read $CHECK_MR_FLOW_FILE at $(check_now)" "$NEXT"
else
  rows=$(flow --who teamclaude-42 list --open --json 2>/dev/null) || rows=""
fi
# the inputs go in as files, not arguments: the open Flow listing is ~300 KB, over the kernel's 128 KB limit for one
# argument, and jq would never start (measured 2026-12-02)
r=$(jq -r -n --argjson now "$((now_ms / 1000))" --rawfile craw <(printf '%s' "$commits") --rawfile rows <(printf '%s' "$rows") --arg repo "${repo##*/}" '
  ($craw | try fromjson catch null) as $c |
  def secs: sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601;
  def red_c: ["failure", "timed_out", "cancelled", "action_required", "startup_failure"];
  def state: if (.runs | type) != "array" then "undecided"
    elif any(.runs[]; .conclusion as $k | red_c | index($k)) then "red"
    elif (.runs | length) > 0 and all(.runs[]; .status == "completed" and (.conclusion | IN("success", "skipped", "neutral"))) then "green"
    else "undecided" end;
  if ($c | type) != "array" or ($c | length) == 0 then "BAD" else
  [$c[] | . + {s: state}] as $all
  | [$all[] | select(.s != "undecided")] as $dec
  | if ($dec | length) == 0 then "UNDECIDED\u001f\($all[0].sha[0:7])"
    elif $dec[0].s == "green" then "GREEN\u001f\($dec[0].sha[0:7])"
    else
      ([$dec | to_entries[] | select(.value.s == "green") | .key] | first // ($dec | length)) as $g
      | $dec[0:$g] as $reds
      | ([$reds[] | .runs[] | select(.conclusion as $k | red_c | index($k)) | .completed_at | select(type == "string") | secs] | min) as $since
      | ([$reds[0].runs[] | select(.conclusion as $k | red_c | index($k)) | .name | gsub("[^A-Za-z0-9 ._-]"; "?")] | unique | join(", ")) as $names
      | ($rows | try fromjson catch null) as $open
      | ($reds[0].sha[0:7]) as $short
      | (if ($open | type) == "array" then [$open[] | select(type == "object")
           | select(((.what // "") + " " + (.last_line // "")) as $t
             | ($t | contains($short)) or (($t | test("\\b" + $repo + "\\b"; "i")) and ($t | test("\\b(master|main)\\b"; "i")) and ($t | test("\\bred\\b"; "i"))))
           | .id | tostring | gsub("[^0-9a-f]"; "")] else null end) as $named
      | "RED\u001f\($short)\u001f\($since // "")\u001f\($names)\u001f\(if $named == null then "UNREAD" else ($named | join(" ")) end)\u001f\($reds | length)"
    end end' 2>/dev/null) || r=BAD
IFS=$'\037' read -r verdict a b c2 d e <<<"$r"
hm() { date -d "@$1" '+%a %H:%M %Z'; }
case $verdict in
  GREEN) check_emit "$NAME" ok "$repo $branch is green at $a, at $(check_now)" "$NEXT" ;;
  UNDECIDED) check_emit "$NAME" ok "$repo $branch: no decided commit among the last 10 (newest $a still running), at $(check_now)" "$NEXT" ;;
  RED) ;;
  *) check_emit "$NAME" fail "the commits or check runs of $repo $branch did not parse at $(check_now)" "$NEXT" ;;
esac
short=$a since=$b names=$c2 named=$d nred=$e
[ -n "$since" ] || check_emit "$NAME" fail "$repo $branch is red at $short ($names) with no completion time on its failing runs, at $(check_now)" "$NEXT"
age_h=$(( ($((now_ms / 1000)) - since) / 3600 ))
facts="$repo $branch is red at $short ($names), $nred red commit(s) since $(hm "$since") ($age_h h)"
if [ "$named" = UNREAD ]; then
  check_emit "$NAME" fail "$facts; the open Flow rows could not be read, so no row can be shown to name it, at $(check_now)" "$NEXT"
elif [ -n "$named" ]; then
  check_emit "$NAME" warn "$facts; on Flow row(s) $named, at $(check_now)" "$NEXT"
elif [ $(( $((now_ms / 1000)) - since )) -gt 21600 ]; then
  check_emit "$NAME" fail "$facts and no open Flow row names it: file one (test/README.md: a red master is a row within the hour), at $(check_now)" "$NEXT"
else
  check_emit "$NAME" warn "$facts; no Flow row names it yet: file one within the hour, at $(check_now)" "$NEXT"
fi
