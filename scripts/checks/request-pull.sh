#!/usr/bin/env bash
# CHECK request-pull: copies the proxy's request ledger (one JSONL file per day on the VM, src/request-ledger.js,
# PR 132) next to the usage ledger on familiar, so the plan can read every finished request, not only the 5-minute
# samples (row 6addc194). Every 5 minutes.
#
# Two steps, so a copy is only ever replaced whole (xreview #134 r1):
#   1. rsync mirrors the VM's day files into a private staging directory, <dst>/.staging (0700). Only regular files
#      named requests-YYYY-MM-DD.jsonl are asked for; no symlink is copied; the staging copy follows the VM exactly.
#      A transfer that fails stops here: the copies are untouched.
#   2. Each staged file is checked here and PROMOTED by an atomic rename: a new day, or a file that starts with
#      exactly the bytes of the copy and is longer. The VM's ledger only appends, so anything else (shorter, the same
#      length but different, or a changed start) is a rewrite there: the run warns and the copy is kept byte for
#      byte. Names other than the dated pattern, and anything that is not a regular file, are never promoted.
#   fail: the destination is a symlink, not a directory or not owned by this user; rsync is older than 3.4.0 (the
#         malicious-sender fixes, CVE-2024-12084..12088: this side receives from the VM); the transfer fails (its
#         exit code and a plain-character excerpt of its message are on the line); a copy's name is taken by
#         something that is not a regular file; a local step fails
#   warn: a VM file differs from its copy other than by growing; the VM has no day file; another run holds the lock
#   ok:   otherwise; the line gives the day files kept, the newest one's lines and the bytes this run promoted
# Trust: the destination's parents belong to this user (the plan's data directory); the VM is not trusted beyond
# rsync's own receiver checks, which is why the version is checked.
# Inputs (tests): CHECK_REQ_SRC (rsync source, ending in /), CHECK_REQ_DIR, CHECK_REQ_RSH, CHECK_REQ_RSYNC,
# CHECK_REQ_LOCK_WAIT_S, CHECK_REQ_MIN_RSYNC, CHECK_REQ_TODAY (UTC YYYY-MM-DD), CHECK_REQ_WINDOW_DAYS, CHECK_REQ_MAX_SIZE,
# CHECK_REQ_RESERVE_KB, CHECK_REQ_DF (the df to run).
set -uo pipefail
. "$(dirname "$0")/lib.sh"
NAME=request-pull
NEXT="next run in 5 min · owner teamclaude lane"
src=${CHECK_REQ_SRC:-jp@10.0.6.145:.config/teamclaude-requests/}
dst=${CHECK_REQ_DIR:-$HOME/Projects/plan.realm.watch/data/usage-ledger/requests}
rsh=${CHECK_REQ_RSH:-ssh -o BatchMode=yes -o ConnectTimeout=8}
rsync=${CHECK_REQ_RSYNC:-rsync}
lock_wait=${CHECK_REQ_LOCK_WAIT_S:-60}
# The upstream release with the malicious-sender fixes. Lowering it is the operator's word that the installed build
# carries them (a distro backport under an older number, such as Ubuntu's 3.2.7-1ubuntu1.1, USN-7206-1): only the
# upstream version number is compared, never the package revision, so an unpatched build of the same number passes
# too. Lower it only after checking the package itself; the tests lower it to exercise transfers, not to vouch for
# any build (xreview #134 r3).
min_rsync=${CHECK_REQ_MIN_RSYNC:-3.4.0}
[[ "$min_rsync" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || min_rsync=3.4.0
RE='^requests-[0-9]{4}-[0-9]{2}-[0-9]{2}\.jsonl$'
fail() { check_emit "$NAME" fail "$1 at $(check_now)" "$NEXT"; }
# Bounds on what the VM can make this host store (Claude Security F37, 2026-12-11; xreview #169 r1): the VM chooses
# the names and the sizes, and this side is the operator's home.
#   names: only the day names of a window are asked for, each by name: tomorrow (a VM clock a little ahead across
#          midnight), today and window-1 days back, so window+1 names (33 by default). Days are UTC dates, as the
#          ledger names them (src/request-ledger.js, which keeps 30); "today" is read once per run. A staged file
#          outside the window is never promoted, and --delete-excluded drops it from the staging mirror.
#   size:  a file over max-size is neither fetched nor promoted (a little over the ledger's 64 MB day cap).
#   space: no transfer starts unless the reserve plus the staging mirror's worst case ((names + 1) x max-size: every
#          name at the cap, plus rsync's temporary copy of the one it is replacing) is free, and no promotion may eat
#          into the reserve. This is best effort, not a quota: other writers on the filesystem are not held off
#          between the reading and the write, and it counts bytes, not the blocks they take.
# Promoted copies are never pruned: they are the plan's only history once the VM's 30 days pass, so the history grows
# by at most a day file a day; what one run can add is bounded, the history's lifetime total is not.
# The overrides are for tests and the operator; a malformed one fails the run rather than falling back silently.
window=${CHECK_REQ_WINDOW_DAYS:-32}
{ [[ "$window" =~ ^[1-9][0-9]{0,2}$ ]] && [ "$window" -le 400 ]; } || fail "bad CHECK_REQ_WINDOW_DAYS (1..400)"
max_size=${CHECK_REQ_MAX_SIZE:-80M}
[[ "$max_size" =~ ^([1-9][0-9]{0,9})([KM]?)$ ]] || fail "bad CHECK_REQ_MAX_SIZE (bytes, or K or M)"
case ${BASH_REMATCH[2]} in K) max_bytes=$(( BASH_REMATCH[1] * 1024 )) ;; M) max_bytes=$(( BASH_REMATCH[1] * 1048576 )) ;; *) max_bytes=${BASH_REMATCH[1]} ;; esac
[ "$max_bytes" -le 1073741824 ] || fail "bad CHECK_REQ_MAX_SIZE (at most 1024M)"
reserve_kb=${CHECK_REQ_RESERVE_KB:-1048576}   # 1 GiB
[[ "$reserve_kb" =~ ^(0|[1-9][0-9]{0,10})$ ]] || fail "bad CHECK_REQ_RESERVE_KB (0..99999999999)"
today=${CHECK_REQ_TODAY:-$(date -u +%F)}   # tests pin it
{ [[ "$today" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] && [ "$(date -u -d "$today" +%F 2>/dev/null)" = "$today" ]; } || fail "bad CHECK_REQ_TODAY"
declare -A INWIN=()
FILTERS=(--filter='- */')
for i in $(seq -1 $(( window - 1 ))); do
  n="requests-$(date -u -d "$today $(( -i )) days" +%F).jsonl"
  INWIN[$n]=1; FILTERS+=(--filter="+ /$n")
done
FILTERS+=(--filter='- *')
names=${#INWIN[@]}
stage_kb=$(( (names + 1) * ((max_bytes + 1023) / 1024) ))
df=${CHECK_REQ_DF:-df}
avail_kb() { "$df" -Pk -- "$1" 2>/dev/null | awk 'NR == 2 { print $4 }'; }
# a transport message, reduced to plain characters on one line: it comes from the other side
plain() { printf '%s' "$1" | tail -n 3 | tr '\n' ' ' | tr -cd 'A-Za-z0-9 ._:/()=-' | cut -c1-120; }

v=$("$rsync" --version 2>/dev/null | head -1 | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1)
[ -n "$v" ] || fail "cannot read the rsync version"
[ "$(printf '%s\n%s\n' "$v" "$min_rsync" | sort -V | head -1)" = "$min_rsync" ] \
  || fail "rsync $v is older than $min_rsync (the malicious-sender fixes); nothing copied"

[ -L "$dst" ] && fail "$dst is a symlink; nothing copied"
[ -e "$dst" ] && [ ! -d "$dst" ] && fail "$dst is not a directory; nothing copied"
mkdir -p "$dst" 2>/dev/null || fail "cannot make $dst"
[ -O "$dst" ] || fail "$dst is not owned by this user; nothing copied"
chmod 0750 "$dst" || fail "cannot set $dst to 0750"
# the lock is the directory itself: opening a directory cannot block, and it cannot be swapped for a FIFO
exec 9<"$dst" || fail "cannot open $dst for its lock"
flock -E 75 -w "$lock_wait" 9; lrc=$?
[ $lrc -eq 75 ] && check_emit "$NAME" warn "another pull still running after ${lock_wait} s at $(check_now); nothing copied" "$NEXT"
[ $lrc -eq 0 ] || fail "cannot take the lock on $dst (flock exit $lrc)"

st="$dst/.staging"
[ -L "$st" ] && fail "$st is a symlink; nothing copied"
mkdir -p "$st" 2>/dev/null && chmod 0700 "$st" || fail "cannot make $st"
a=$(avail_kb "$dst"); [[ "$a" =~ ^[0-9]+$ ]] || fail "cannot read the free space under $dst"
[ "$a" -ge $(( reserve_kb + stage_kb )) ] \
  || fail "only $a KiB free under $dst (the reserve $reserve_kb KiB plus $stage_kb KiB for staging $names days); nothing copied"
out=$(timeout 180 "$rsync" -rtc --no-links --delete --delete-excluded --max-size="$max_bytes" --chmod=F600 --timeout=60 -e "$rsh" "${FILTERS[@]}" "$src" "$st/" 2>&1 \
  | tail -c 4096; exit "${PIPESTATUS[0]}"); rc=$?   # only the last 4 KB is kept: the other side decides how much it prints
[ $rc -eq 0 ] || fail "copying $src: rsync exit $rc ($(plain "$out")); the copies are untouched"

promoted=0; differ=(); over=(); staged=0
for f in "$st"/*; do
  [ -e "$f" ] || [ -L "$f" ] || continue
  n=$(basename "$f")
  [[ "$n" =~ $RE ]] || continue
  [ -n "${INWIN[$n]:-}" ] || continue   # staged before the window existed, or outside it: never promoted (F37)
  [ -f "$f" ] && [ ! -L "$f" ] || continue
  staged=$(( staged + 1 ))
  c="$dst/$n"
  new=$(stat -c %s "$f") || fail "cannot read the size of staged $n"
  # --max-size only decides what is fetched: a file staged before the cap, or by an older run, can still be over it
  if [ "$new" -gt "$max_bytes" ]; then over+=("$n ($new bytes)"); continue; fi
  if [ -e "$c" ] || [ -L "$c" ]; then
    { [ -f "$c" ] && [ ! -L "$c" ]; } || fail "$c is not a regular file; nothing promoted over it"
    old=$(stat -c %s "$c") || fail "cannot read the size of $c"
    if [ "$new" -eq "$old" ] && cmp -s "$f" "$c"; then chmod 0640 "$c" || fail "cannot set $c to 0640"; continue; fi
    if [ "$new" -le "$old" ] || ! cmp -s -n "$old" "$f" "$c"; then
      differ+=("$n ($new bytes there, $old here)"); continue
    fi
  else
    old=0
  fi
  a=$(avail_kb "$dst"); [[ "$a" =~ ^[0-9]+$ ]] || fail "cannot read the free space under $dst"
  [ $(( a - new / 1024 - 1 )) -ge "$reserve_kb" ] \
    || fail "promoting $n ($new bytes) would leave less than $reserve_kb KiB free under $dst; not promoted"
  tmp=$(mktemp "$dst/.promote.XXXXXX") || fail "cannot make a temporary file in $dst"
  { cp "$f" "$tmp" && chmod 0640 "$tmp" && mv -fT "$tmp" "$c"; } || { rm -f "$tmp"; fail "cannot promote $n"; }
  promoted=$(( promoted + new - old ))
done
[ $staged -gt 0 ] || check_emit "$NAME" warn "no day file at $src at $(check_now) (the proxy writes one a day)" "$NEXT"

days=0; newest=""
for c in "$dst"/requests-*.jsonl; do
  [[ "$(basename "$c")" =~ $RE ]] && [ -f "$c" ] && [ ! -L "$c" ] || continue
  days=$(( days + 1 )); newest=$c
done
if [ -n "$newest" ]; then   # none yet when every staged day was refused (over the cap)
  lines=$(wc -l < "$newest") || fail "cannot count the lines of $newest"
  fact="$days day files in $dst, $(basename "$newest") has $lines lines, +$promoted bytes this run"
else
  fact="no day file in $dst yet, +$promoted bytes this run"
fi
if [ ${#over[@]} -gt 0 ]; then
  check_emit "$NAME" warn "over the $max_bytes-byte cap, not promoted: $(IFS=';'; echo "${over[*]}"); $fact at $(check_now)" "$NEXT"
fi
if [ ${#differ[@]} -gt 0 ]; then
  check_emit "$NAME" warn "differs from the copy on the VM other than by growing, the copy kept: $(IFS=';'; echo "${differ[*]}"); $fact at $(check_now)" "$NEXT"
fi
check_emit "$NAME" ok "$fact at $(check_now)" "$NEXT"
