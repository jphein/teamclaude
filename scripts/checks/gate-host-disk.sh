#!/usr/bin/env bash
# CHECK gate-host-disk: root free space on the gate hosts (docs/CHECKS.md; Flow e6539510). Every 4 min, at :01, :05 ... :57
# (Flow 5b1015ba: an hourly reading saw serialhub at 20.6 G and nothing more until it was at 7 G). A run reads one df per
# host; the consumers below are read only on a host at warn or worse.
#   fail: a host has under 10 G free on /, or no host could be read at all
#   warn: a host has under 25 G free, or a host did not answer (UNREAD: never counted as ok)
# A host that warns or fails is named with its top three consumers, read on that host by gate-host-disk-probe.sh:
# docker images as one sum, the docker build cache, and the dirs in CHECK_DISK_DIRS. The line is public: it names no
# docker name of any kind (repository, registry, tag, compose project), and only the labels the probe prints are read
# (xreview #216 r1).
#   warn: a host falling fast enough to reach the fail floor within CHECK_DISK_RUNWAY_H hours (3), whatever its level
# The runway (Flow 20e1c2e9: gpu0 went 20.8 G -> 14.2 G free in 33 min under a wave of gates, and the hourly level said
# only "under 25G" twice): each host's last reading is kept in <state>/gate-host-disk.free, one `<host> <epoch> <KiB>`
# line per host (an unread host keeps its old line), read and written under <state>/gate-host-disk.free.lock: a run
# that cannot have that lock at once rates nothing and writes nothing (overlapping runs never lose a newer reading).
# A rate comes only from a reading 10 min to 3 h old that was higher; a reading from the future, a rise, a malformed,
# unterminated or duplicated line, a NUL, or a state path that is a symlink gives no rate, never a guessed one. The
# clause names the rate and the time left: ", falling 12.0G/h (10G floor in about 1h30m)"; a host that warns by its
# runway is named with its consumers like any other (the probe is told the level it warns at this run).
# The consumer read (du, docker) is the expensive part, so a host's consumers are read at most once every
# CHECK_DISK_CONSUMERS_MIN minutes (60; #251 C1). The df runs every time. A read sooner happens only when the host's level
# worsens into a worse band (runway -> under 25G -> under 10G). In between, the line repeats the last read's top three
# and says when it was taken: "(consumers at 10:42)". The reads are kept in <state>/gate-host-disk.consumers, one
# tab-separated `<host> <epoch> <band 1|2|3> <flags -|d|r|i> [<KiB> <label>]{0,3}` line per host, under the same lock,
# read as strictly as the readings. A missing, corrupt, duplicated or future entry, or no lock, means a read now: it
# fails toward seeing.
# Inputs (tests): CHECK_HOSTS (default "serialhub gpu0 gpu1"), CHECK_DISK_FAIL_G (10), CHECK_DISK_WARN_G (25),
# CHECK_DISK_DIRS (default below), CHECK_DISK_SSH (a command taking the host and the remote command, as ssh does),
# CHECK_DISK_RUNWAY_H (3, 1 to 99), CHECK_DISK_CONSUMERS_MIN (60, 1 to 1440), CHECK_DISK_NOW (the clock: epoch seconds, or @FILE to read the seconds from FILE at
# every reading, so a test can move it while hosts are read; default date +%s, read again for each host).
set -uo pipefail
here=$(dirname "$0")
. "$here/lib.sh"
NAME=gate-host-disk
NEXT="next run in 4 min · owner teamclaude lane"
# a host's answer holds at most 64 consumer lines, and each label's sum stays below 10^15 KiB (xreview #216 r1)
USES_MAX=64 SUM_MAX=1000000000000000
ANSWER_MAX=65536   # bytes of a host's answer read at most (row d200a7a2); a full answer is far under 8 KiB
FAIL_G=${CHECK_DISK_FAIL_G:-10} WARN_G=${CHECK_DISK_WARN_G:-25}
{ [[ "$FAIL_G" =~ ^[1-9][0-9]{0,3}$ && "$WARN_G" =~ ^[1-9][0-9]{0,3}$ ]] && [ "$FAIL_G" -lt "$WARN_G" ]; } \
  || check_emit "$NAME" fail "bad thresholds (fail under ${FAIL_G:0:8}G, warn under ${WARN_G:0:8}G), at $(check_now)" "$NEXT"
fail_kb=$((FAIL_G * 1048576)) warn_kb=$((WARN_G * 1048576))
RUNWAY_H=${CHECK_DISK_RUNWAY_H:-3}
[[ "$RUNWAY_H" =~ ^[1-9][0-9]?$ ]] || check_emit "$NAME" fail "bad runway (CHECK_DISK_RUNWAY_H not 1 to 99 hours), at $(check_now)" "$NEXT"
CONS_MIN=${CHECK_DISK_CONSUMERS_MIN:-60}
{ [[ "$CONS_MIN" =~ ^[1-9][0-9]{0,3}$ ]] && [ "$CONS_MIN" -le 1440 ]; } \
  || check_emit "$NAME" fail "bad consumer interval (CHECK_DISK_CONSUMERS_MIN not 1 to 1440 minutes), at $(check_now)" "$NEXT"
RATE_MIN_S=600 RATE_MAX_S=10800   # a reading 10 min to 3 h old gives a rate: closer is noise, older is another day

# the whole value (every line), each entry a plain host name: never an ssh option
read -r -d '' -a hosts <<<"${CHECK_HOSTS:-serialhub gpu0 gpu1}" || true
[ ${#hosts[@]} -gt 0 ] || check_emit "$NAME" fail "no hosts to read (CHECK_HOSTS is blank), at $(check_now)" "$NEXT"
for h in "${hosts[@]}"; do
  [[ "$h" =~ ^[A-Za-z0-9][A-Za-z0-9.-]*$ ]] || check_emit "$NAME" fail "bad host entry in CHECK_HOSTS, at $(check_now)" "$NEXT"
done
read -r -d '' -a dirs <<<"${CHECK_DISK_DIRS:-~/.cache ~/.claude/projects /var/lib/llama-dev/models ~/models}" || true
for d in "${dirs[@]}"; do
  [[ "$d" =~ ^(~/|/)[A-Za-z0-9._/-]*$ && "$d" != *..* ]] && [ ${#d} -le 100 ] || check_emit "$NAME" fail "bad dir entry in CHECK_DISK_DIRS, at $(check_now)" "$NEXT"
done
# the probe prints a line per dir and two for docker, so more dirs than 62 could not be answered within the bound
[ ${#dirs[@]} -le $((USES_MAX - 2)) ] || check_emit "$NAME" fail "too many dir entries in CHECK_DISK_DIRS (over $((USES_MAX - 2))), at $(check_now)" "$NEXT"
declare -A isdir prev_t prev_f now_f now_t inlist
for h in "${hosts[@]}"; do inlist[$h]=1; done
# The last readings (xreview #221 r1 #3-#6). The lock is taken before the read and held to after the write (fd 7 stays
# open until the script exits), so two runs never interleave a read and a write; a run that cannot have it at once
# neither rates nor writes. The file: a regular file only (never through a symlink), at most 16 KiB read, a NUL made a
# visible \001 (bash would drop it and join the digits around it), an unterminated last line never read (a cut can
# leave a shorter number that still parses), one line per listed host: a host named twice is ambiguous, no rate.
state_dir=${CHECK_STATE_DIR:-$HOME/.local/state/checks}
free_file=$state_dir/$NAME.free lock_file=$state_dir/$NAME.free.lock have_state=0
# xreview #221 r2: the lock path must be absent or a regular file before it is opened (a FIFO would block the open
# itself, before the non-blocking flock); the clock is read after the lock, so a run that took its time before the
# lock never stamps an older reading over a newer one, and no host's stamp is ever moved back when the state is kept.
# The file is read whole or not at all: over 16 KiB it is ignored (a cap that cut a record or hid a second one could
# otherwise leave a reading that should not count). A listed host's name as the first field of any line, valid or
# not, terminated or not, counts as an occurrence; a host named more than once is ambiguous, no rate.
if mkdir -p "$state_dir" 2>/dev/null && [ ! -L "$lock_file" ] && { [ ! -e "$lock_file" ] || [ -f "$lock_file" ]; } \
   && exec 7>>"$lock_file" 2>/dev/null && flock -n 7; then
  have_state=1
fi
# clock: epoch seconds, read for each host just before its probe (df is the probe's first read), so each reading
# carries its own time and a slow host never lends its delay to the next one's rate (xreview #221 r3 #2)
clock() {
  local c
  case ${CHECK_DISK_NOW-} in
    @?*) c=$(head -c 32 -- "${CHECK_DISK_NOW#@}" 2>/dev/null | tr -d '\n') ;;
    *) c=${CHECK_DISK_NOW-$(date +%s)} ;;
  esac
  [[ "$c" =~ ^[1-9][0-9]{0,11}$ ]] || return 1
  printf '%s' "$c"
}
clock >/dev/null || check_emit "$NAME" fail "bad clock (no epoch seconds to rate a fall by), at $(check_now)" "$NEXT"
declare -A occ
if [ "$have_state" = 1 ] && [ -f "$free_file" ] && [ ! -L "$free_file" ]; then
  raw=$(head -c 16385 -- "$free_file" 2>/dev/null | tr '\000' '\001'; printf x); raw=${raw%x}
  if [ -n "$raw" ] && [ "$(printf '%s' "$raw" | wc -c)" -le 16384 ]; then
    mapfile -t S < <(printf '%s' "$raw")
    last=$(( ${#S[@]} - 1 )) term=0
    [[ "$raw" == *$'\n' ]] && term=1
    for i in "${!S[@]}"; do
      l=${S[i]} ph=${S[i]#"${S[i]%%[![:space:]]*}"}; ph=${ph%%[[:space:]]*}   # the first field, by any whitespace (r3 #1)
      [ -n "$ph" ] && [ -n "${inlist[$ph]-}" ] || continue
      occ[$ph]=$(( ${occ[$ph]:-0} + 1 ))
      { [ "$i" -lt "$last" ] || [ "$term" = 1 ]; } || continue      # an unterminated last line is never read
      [[ "$l" =~ ^([A-Za-z0-9][A-Za-z0-9.-]*)\ ([1-9][0-9]{0,11})\ ([0-9]{1,15})$ ]] || continue
      prev_t[$ph]=${BASH_REMATCH[2]} prev_f[$ph]=$((10#${BASH_REMATCH[3]}))
    done
    for ph in "${!occ[@]}"; do [ "${occ[$ph]}" = 1 ] || unset "prev_t[$ph]" "prev_f[$ph]"; done
  fi
fi
# The last consumer read per host (#251 C1), read like the readings: a regular file under the same lock, whole or not at
# all (16 KiB), terminated lines only, a host named once. Every field is checked, and so is every label: it must be one
# the probe prints (the two docker labels, a configured dir), so a line taken from the state names nothing else.
cons_file=$state_dir/$NAME.consumers
declare -A c_t c_band c_flags c_items c_line cocc new_c
cons_parse() { # one line -> c_* for its host, or 1
  local IFS=$'\t' f i its=""
  read -r -a f <<<"$1" || [ ${#f[@]} -gt 0 ] || return 1
  [ ${#f[@]} -ge 4 ] && [ ${#f[@]} -le 10 ] && [ $(( ${#f[@]} % 2 )) = 0 ] || return 1
  [[ "${f[1]}" =~ ^[1-9][0-9]{0,11}$ && "${f[2]}" =~ ^[123]$ && "${f[3]}" =~ ^(-|d?r?i?)$ && -n "${f[3]}" ]] || return 1
  for ((i = 4; i < ${#f[@]}; i += 2)); do
    [[ "${f[i]}" =~ ^[0-9]{1,15}$ ]] || return 1
    case ${f[i+1]} in "docker images"|"docker build cache") ;; *) [ -n "${isdir[${f[i+1]}]-}" ] || return 1 ;; esac
    its+="$((10#${f[i]}))"$'\t'"${f[i+1]}"$'\n'
  done
  c_t[${f[0]}]=${f[1]} c_band[${f[0]}]=${f[2]} c_flags[${f[0]}]=${f[3]} c_items[${f[0]}]=$its c_line[${f[0]}]=$1
}
for d in "${dirs[@]}"; do isdir[$d]=1; done
if [ "$have_state" = 1 ] && [ -f "$cons_file" ] && [ ! -L "$cons_file" ]; then
  raw=$(head -c 16385 -- "$cons_file" 2>/dev/null | tr '\000' '\001'; printf x); raw=${raw%x}
  if [ -n "$raw" ] && [ "$(printf '%s' "$raw" | wc -c)" -le 16384 ]; then
    mapfile -t S < <(printf '%s' "$raw")
    last=$(( ${#S[@]} - 1 )) term=0
    [[ "$raw" == *$'\n' ]] && term=1
    for i in "${!S[@]}"; do
      l=${S[i]} ph=${S[i]%%$'\t'*}
      [ -n "$ph" ] && [ -n "${inlist[$ph]-}" ] || continue
      cocc[$ph]=$(( ${cocc[$ph]:-0} + 1 ))
      { [ "$i" -lt "$last" ] || [ "$term" = 1 ]; } || continue      # an unterminated last line is never read
      cons_parse "$l" || continue
    done
    for ph in "${!cocc[@]}"; do [ "${cocc[$ph]}" = 1 ] || unset "c_t[$ph]" "c_band[$ph]" "c_flags[$ph]" "c_items[$ph]" "c_line[$ph]"; done
  fi
fi
# falling HOST FREE_KB: the clause when the host fell since a reading in the window and would reach the fail floor
# within RUNWAY_H hours at that rate; nothing otherwise (a host already under the floor fails without it)
falling() { # host free_kb time
  local t0=${prev_t[$1]-} f0=${prev_f[$1]-} dt
  [ -n "$t0" ] || return 0
  dt=$(($3 - t0))
  [ "$dt" -ge "$RATE_MIN_S" ] && [ "$dt" -le "$RATE_MAX_S" ] && [ "$f0" -gt "$2" ] && [ "$2" -ge "$fail_kb" ] || return 0
  awk -v f0="$f0" -v f="$2" -v dt="$dt" -v fl="$fail_kb" -v rh="$RUNWAY_H" -v fg="$FAIL_G" 'BEGIN {
    rate = (f0 - f) / dt; left = (f - fl) / rate          # KiB a second; seconds to the floor
    if (left > rh * 3600) exit 0                          # within the runway: its end included (r1 #1)
    m = int(left / 60); t = (m < 60) ? sprintf("%d min", m) : sprintf("%dh%02dm", int(m / 60), m % 60)
    g = rate * 3600 / 1048576; gs = (g < 0.05) ? "<0.1" : sprintf("%.1f", g)   # a real fall never reads 0.0 (r1 #7)
    printf ", falling %sG/h (%sG floor in about %s)", gs, fg, t }'
}
# thr_for HOST: the level under which this host warns this run, told to the probe so it reads consumers exactly then
# (r1 #2): the warn line, or higher when the host's last reading says that a fall to below it would reach the floor
# within the runway. At free f, dt after reading f0, with R the runway in seconds: (f - fl) * dt / (f0 - f) <= R
# exactly when f <= (fl * dt + R * f0) / (dt + R); the integer after that is the probe's strict "under".
thr_for() { # host time
  local t0=${prev_t[$1]-} f0=${prev_f[$1]-} dt
  [ -n "$t0" ] || { printf '%s' "$warn_kb"; return; }
  dt=$(($2 - t0))
  [ "$dt" -ge "$RATE_MIN_S" ] && [ "$dt" -le "$RATE_MAX_S" ] || { printf '%s' "$warn_kb"; return; }
  awk -v f0="$f0" -v dt="$dt" -v fl="$fail_kb" -v r="$((RUNWAY_H * 3600))" -v w="$warn_kb" 'BEGIN {
    t = int((fl * dt + r * f0) / (dt + r)) + 1; if (t > 999999999999999) t = 999999999999999
    if (t < w) t = w; printf "%.0f", t }'
}
# the remote command, each argument quoted for the remote shell (ssh joins its arguments into one command line)
# The probe has its own deadline on the host (240 s, KILL 10 s later), inside the local bound on ssh (300 s, KILL 10 s
# later), so a hung remote read ends on the host as well as here.
probe() { # host level: the probe reads consumers only under level
  local remote
  remote="timeout -k 10 240 bash -s --$(printf ' %q' "$2" "${dirs[@]}")"
  if [ -n "${CHECK_DISK_SSH:-}" ]; then $CHECK_DISK_SSH "$1" "$remote" < "$here/gate-host-disk-probe.sh"
  else timeout -k 10 300 ssh -o BatchMode=yes -o ConnectTimeout=8 -- "$1" "$remote" < "$here/gate-host-disk-probe.sh"; fi
}
gib() { awk -v k="$1" 'BEGIN { printf "%.1fG", k / 1048576 }'; }

failed=() unread=() warned=() fine=()
declare -A sum
for h in "${hosts[@]}"; do
  # xreview #212 r2: the bytes as sent. A NUL becomes a visible \001 (bash would drop it and join the digits around
  # it) and the trailing lines stay (the x guard keeps a command substitution from stripping them), so a NUL or a blank
  # line anywhere is outside the protocol below. pipefail keeps the transport's exit as the status.
  # Row d200a7a2: at most ANSWER_MAX bytes and one more are read, so a host cannot make the CHECK buffer an endless
  # answer; the extra byte tells an answer that fits exactly from one that is longer. Longer is UNREAD, checked before
  # the transport's exit (cutting the read can end the transport with SIGPIPE), and nothing of it is shown.
  th=$(clock) || check_emit "$NAME" fail "bad clock (no epoch seconds to rate a fall by), at $(check_now)" "$NEXT"
  thr=$(thr_for "$h" "$th")
  [[ "$thr" =~ ^[0-9]{1,15}$ ]] || thr=$warn_kb
  # #251 C1: a read is due with no valid entry, one stamped in the future, or one CONS_MIN or more old; otherwise the
  # probe reads consumers only when the host is under the next worse band than its last read's (lvl, capped at thr)
  lvl=$thr cached=""
  if [ -n "${c_t[$h]-}" ] && [ "${c_t[$h]}" -le "$th" ] && [ $((th - c_t[$h])) -lt $((CONS_MIN * 60)) ]; then
    case ${c_band[$h]} in 3) lvl=0 ;; 2) lvl=$fail_kb ;; *) lvl=$warn_kb ;; esac
    [ "$lvl" -le "$thr" ] || lvl=$thr
    cached=1
  fi
  out=$(probe "$h" "$lvl" 2>/dev/null | head -c $((ANSWER_MAX + 1)) | tr '\000' '\001'; r=$?; printf x; exit "$r"); prc=$?
  out=${out%x}
  if [ "$(printf '%s' "$out" | wc -c)" -gt "$ANSWER_MAX" ]; then unread+=("$h UNREAD (answer over 64 KiB)"); continue; fi
  # xreview #212 r1: the transport first. A timeout (124, or 137 after the KILL), ssh's own failure (255) or any other
  # non-zero exit is UNREAD whatever was printed before it.
  if [ "$prc" != 0 ]; then
    case $prc in 124|137|255) unread+=("$h UNREAD (no answer)") ;; *) unread+=("$h UNREAD (no free-space reading)") ;; esac
    continue
  fi
  mapfile -t L < <(printf '%s' "$out")
  if [[ ! "${L[0]-}" =~ ^free_kb\ ([0-9]{1,15})\ size_kb\ ([0-9]{1,15})$ ]] \
     || [ "${BASH_REMATCH[2]}" -lt 1 ] || [ "${BASH_REMATCH[1]}" -gt "${BASH_REMATCH[2]}" ]; then
    unread+=("$h UNREAD (no free-space reading)"); continue   # no reading, or one that cannot be true
  fi
  free=${BASH_REMATCH[1]}
  # then the whole answer: the reading, the probe's own lines, and "end" last. Anything else, a cut-off answer, or a
  # consumer line from a host above the warn line (the probe reads none there) is outside the protocol: UNREAD.
  n=${#L[@]} items=() note="" odd=0 noio="" dirnote=""   # per host: an unread host's notes stay with it (r8)
  sum=() uses=0
  [ "$n" -ge 2 ] && [ "${L[n-1]}" = end ] && [[ "$out" == *$'\n'end$'\n' ]] || odd=1   # end, terminated, last
  [ "$free" -lt "$lvl" ] || [ "$n" = 2 ] || odd=1
  m=$((n >= 2 ? n - 2 : 0))
  for l in "${L[@]:1:m}"; do
    if [[ "$l" =~ ^use\ ([0-9]{1,15})\ ([A-Za-z0-9\ ._/~:@+-]{1,120})$ ]]; then
      kb=$((10#${BASH_REMATCH[1]})) label=${BASH_REMATCH[2]}
      # The line is public: only the labels the probe prints are read. An older probe's "docker image:<repository>" or
      # "docker compose:<project>" folds into docker images; any other label (a repository, a dir not configured) is
      # outside the protocol, and the host is UNREAD with nothing of it shown.
      case $label in
        "docker images"|"docker build cache") ;;
        "docker image:"*|"docker compose:"*) label="docker images" ;;
        *) [ -n "${isdir[$label]-}" ] || { odd=1; break; } ;;
      esac
      # the bounds, checked before the addition so a sum cannot wrap
      uses=$((uses + 1)) cur=${sum[$label]:-0}
      if [ "$uses" -gt "$USES_MAX" ] || [ "$kb" -ge $((SUM_MAX - cur)) ]; then odd=1; break; fi
      sum[$label]=$((cur + kb))
    elif [ "$l" = "note docker unreadable" ]; then note=" (docker unreadable)"   # a flag, said once (xreview #216 r2 #5)
    elif [ "$l" = "note no idle io priority" ]; then noio=" (no idle I/O priority)"
    elif [ "$l" = "note dir unreadable" ]; then dirnote=" (dir unreadable)"
    else odd=1; fi
  done
  [ "$odd" = 0 ] || { unread+=("$h UNREAD (answer not in the probe shape)"); continue; }
  now_f[$h]=$free now_t[$h]=$th fall=$(falling "$h" "$free" "$th")
  for label in "${!sum[@]}"; do items+=("${sum[$label]}"$'\t'"$label"); done
  if [ "$free" -ge "$warn_kb" ] && [ -z "$fall" ]; then fine+=("$h $(gib "$free") free"); continue; fi
  band=1; [ "$free" -lt "$warn_kb" ] && band=2; [ "$free" -lt "$fail_kb" ] && band=3
  age=""
  if [ "$free" -lt "$lvl" ]; then   # read this run: kept as the host's last read
    flags=""; [ -n "$note" ] && flags+=d; [ -n "$dirnote" ] && flags+=r; [ -n "$noio" ] && flags+=i
    new_c[$h]="$h"$'\t'"$th"$'\t'"$band"$'\t'"${flags:--}"
  elif [ -n "$cached" ]; then       # not due: the last read, its notes and its time
    items=(); while IFS= read -r l; do [ -n "$l" ] && items+=("$l"); done <<<"${c_items[$h]}"
    note="" dirnote="" noio=""
    [[ "${c_flags[$h]}" == *d* ]] && note=" (docker unreadable)"
    [[ "${c_flags[$h]}" == *r* ]] && dirnote=" (dir unreadable)"
    [[ "${c_flags[$h]}" == *i* ]] && noio=" (no idle I/O priority)"
    age=" (consumers at $(date -d "@${c_t[$h]}" +%H:%M))"
  fi
  note="$note$dirnote$noio"
  top=""
  if [ ${#items[@]} -gt 0 ]; then
    while IFS=$'\t' read -r kb label; do
      top+="${top:+, }$label $(gib "$kb")"
      [ -z "${new_c[$h]-}" ] || new_c[$h]+=$'\t'"$kb"$'\t'"$label"
    done < <(printf '%s\n' "${items[@]}" | LC_ALL=C sort -t $'\t' -k1,1nr -k2,2 | head -n 3)   # equal sizes by label, C byte order
  fi
  [ -n "$top" ] || top="no consumer read"
  top+=$age
  if [ "$free" -lt "$fail_kb" ]; then failed+=("$h $(gib "$free") free, under ${FAIL_G}G: $top$note")
  elif [ "$free" -lt "$warn_kb" ]; then warned+=("$h $(gib "$free") free, under ${WARN_G}G: $top$note$fall")
  else warned+=("$h $(gib "$free") free: $top$note$fall"); fi
done

# keep this run's readings (an unread host keeps its last one) for the next run's rate: a new file renamed into place,
# never written through a symlink; a failed write only costs the next run its rate. A stored reading under RATE_MIN_S
# old is kept, not replaced (Flow 5b1015ba): runs 4 min apart would otherwise always leave a reading too young to rate
# from, and the runway would never speak. It is replaced by the first reading 10 min or more after it.
if [ "$have_state" = 1 ] && [ ! -L "$free_file" ] && tmpf=$(mktemp "$state_dir/$NAME.free.XXXXXX" 2>/dev/null); then
  declare -A put=()
  for h in "${hosts[@]}"; do
    [ -z "${put[$h]-}" ] || continue; put[$h]=1
    if [ -n "${now_f[$h]-}" ] && ! { [ -n "${prev_t[$h]-}" ] && [ "$((now_t[$h] - prev_t[$h]))" -lt "$RATE_MIN_S" ]; }; then
      printf '%s %s %s\n' "$h" "${now_t[$h]}" "${now_f[$h]}"
    elif [ -n "${prev_t[$h]-}" ]; then printf '%s %s %s\n' "$h" "${prev_t[$h]}" "${prev_f[$h]}"; fi
  done > "$tmpf" && mv -f -T -- "$tmpf" "$free_file" || rm -f -- "$tmpf"   # -T: never into a dir a link names (r1 #4)
fi

# keep each host's last consumer read (#251 C1): this run's, else the one it had; a failed write costs a read next run
if [ "$have_state" = 1 ] && [ ! -L "$cons_file" ] && tmpc=$(mktemp "$state_dir/$NAME.consumers.XXXXXX" 2>/dev/null); then
  declare -A putc=()
  for h in "${hosts[@]}"; do
    [ -z "${putc[$h]-}" ] || continue; putc[$h]=1
    if [ -n "${new_c[$h]-}" ]; then printf '%s\n' "${new_c[$h]}"
    elif [ -n "${c_line[$h]-}" ]; then printf '%s\n' "${c_line[$h]}"; fi
  done > "$tmpc" && mv -f -T -- "$tmpc" "$cons_file" || rm -f -- "$tmpc"
fi

if [ ${#failed[@]} -gt 0 ] || [ ${#unread[@]} = ${#hosts[@]} ]; then status=fail
elif [ ${#unread[@]} -gt 0 ] || [ ${#warned[@]} -gt 0 ]; then status=warn
else status=ok; fi
all=("${failed[@]}" "${unread[@]}" "${warned[@]}" "${fine[@]}")
fact=$(printf '%s; ' "${all[@]}"); fact=${fact%; }
check_emit "$NAME" "$status" "$fact, at $(check_now)" "$NEXT"
