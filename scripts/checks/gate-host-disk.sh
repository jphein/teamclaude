#!/usr/bin/env bash
# CHECK gate-host-disk: root free space on the gate hosts (docs/CHECKS.md; Flow e6539510). Hourly at :41.
#   fail: a host has under 10 G free on /, or no host could be read at all
#   warn: a host has under 25 G free, or a host did not answer (UNREAD: never counted as ok)
# A host that warns or fails is named with its top three consumers, read on that host by gate-host-disk-probe.sh:
# docker images by compose project (else by repository), the docker build cache, and the dirs in CHECK_DISK_DIRS.
# Inputs (tests): CHECK_HOSTS (default "serialhub gpu0 gpu1"), CHECK_DISK_FAIL_G (10), CHECK_DISK_WARN_G (25),
# CHECK_DISK_DIRS (default below), CHECK_DISK_SSH (a command taking the host and the remote command, as ssh does).
set -uo pipefail
here=$(dirname "$0")
. "$here/lib.sh"
NAME=gate-host-disk
NEXT="next run in 1 h · owner teamclaude lane"
FAIL_G=${CHECK_DISK_FAIL_G:-10} WARN_G=${CHECK_DISK_WARN_G:-25}
{ [[ "$FAIL_G" =~ ^[1-9][0-9]{0,3}$ && "$WARN_G" =~ ^[1-9][0-9]{0,3}$ ]] && [ "$FAIL_G" -lt "$WARN_G" ]; } \
  || check_emit "$NAME" fail "bad thresholds (fail under ${FAIL_G:0:8}G, warn under ${WARN_G:0:8}G), at $(check_now)" "$NEXT"
fail_kb=$((FAIL_G * 1048576)) warn_kb=$((WARN_G * 1048576))

# the whole value (every line), each entry a plain host name: never an ssh option
read -r -d '' -a hosts <<<"${CHECK_HOSTS:-serialhub gpu0 gpu1}" || true
[ ${#hosts[@]} -gt 0 ] || check_emit "$NAME" fail "no hosts to read (CHECK_HOSTS is blank), at $(check_now)" "$NEXT"
for h in "${hosts[@]}"; do
  [[ "$h" =~ ^[A-Za-z0-9][A-Za-z0-9.-]*$ ]] || check_emit "$NAME" fail "bad host entry in CHECK_HOSTS, at $(check_now)" "$NEXT"
done
read -r -d '' -a dirs <<<"${CHECK_DISK_DIRS:-~/.cache ~/.claude/projects /var/lib/llama-dev/models ~/models}" || true
for d in "${dirs[@]}"; do
  [[ "$d" =~ ^(~/|/)[A-Za-z0-9._/-]*$ && "$d" != *..* ]] || check_emit "$NAME" fail "bad dir entry in CHECK_DISK_DIRS, at $(check_now)" "$NEXT"
done
# the remote command, each argument quoted for the remote shell (ssh joins its arguments into one command line)
remote="bash -s --$(printf ' %q' "$warn_kb" "${dirs[@]}")"
probe() {
  if [ -n "${CHECK_DISK_SSH:-}" ]; then $CHECK_DISK_SSH "$1" "$remote" < "$here/gate-host-disk-probe.sh"
  else timeout 300 ssh -o BatchMode=yes -o ConnectTimeout=8 -- "$1" "$remote" < "$here/gate-host-disk-probe.sh"; fi
}
gib() { awk -v k="$1" 'BEGIN { printf "%.1fG", k / 1048576 }'; }

failed=() unread=() warned=() fine=()
for h in "${hosts[@]}"; do
  out=$(probe "$h" 2>/dev/null); prc=$?
  first=$(head -n 1 <<<"$out")
  if [[ ! "$first" =~ ^free_kb\ ([0-9]{1,15})\ size_kb\ ([0-9]{1,15})$ ]]; then
    case $prc in 124|255) unread+=("$h UNREAD (no answer)") ;; *) unread+=("$h UNREAD (no free-space reading)") ;; esac
    continue
  fi
  free=${BASH_REMATCH[1]}
  if [ "$free" -ge "$warn_kb" ]; then fine+=("$h $(gib "$free") free"); continue; fi
  items=() note="" odd=0
  while IFS= read -r l; do
    if [[ "$l" =~ ^use\ ([0-9]{1,15})\ ([A-Za-z0-9\ ._/~:@+-]{1,120})$ ]]; then items+=("${BASH_REMATCH[1]}"$'\t'"${BASH_REMATCH[2]}")
    elif [ "$l" = "note docker unreadable" ]; then note=" (docker unreadable)"
    else odd=$((odd + 1)); fi
  done < <(tail -n +2 <<<"$out")
  [ "$odd" = 0 ] || note="$note ($odd probe lines not understood)"
  top=""
  if [ ${#items[@]} -gt 0 ]; then
    while IFS=$'\t' read -r kb label; do top+="${top:+, }$label $(gib "$kb")"; done \
      < <(printf '%s\n' "${items[@]}" | sort -t $'\t' -k1,1nr -k2,2 | head -n 3)
  fi
  [ -n "$top" ] || top="no consumer read"
  if [ "$free" -lt "$fail_kb" ]; then failed+=("$h $(gib "$free") free, under ${FAIL_G}G: $top$note")
  else warned+=("$h $(gib "$free") free, under ${WARN_G}G: $top$note"); fi
done

if [ ${#failed[@]} -gt 0 ] || [ ${#unread[@]} = ${#hosts[@]} ]; then status=fail
elif [ ${#unread[@]} -gt 0 ] || [ ${#warned[@]} -gt 0 ]; then status=warn
else status=ok; fi
all=("${failed[@]}" "${unread[@]}" "${warned[@]}" "${fine[@]}")
fact=$(printf '%s; ' "${all[@]}"); fact=${fact%; }
check_emit "$NAME" "$status" "$fact, at $(check_now)" "$NEXT"
