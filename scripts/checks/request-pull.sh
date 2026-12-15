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
# CHECK_REQ_RESERVE_KB.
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
# Bounds on what the VM can make this host store (Claude Security F37, 2026-12-11): the VM chooses the names and the
# sizes, and this side is the operator's home. Only the day files of a recent window are asked for, by name (the
# ledger names a day by its UTC date and keeps 30 days: src/request-ledger.js), each at most a little over the
# ledger's 64 MB day cap, and nothing is promoted when it would leave less than the reserve free on the destination's
# filesystem. So one run moves at most window x max-size, and a day can never grow past max-size here. Promoted
# copies are never pruned: they are the plan's only history once the VM's 30 days pass.
window=${CHECK_REQ_WINDOW_DAYS:-32}
{ [[ "$window" =~ ^[0-9]+$ ]] && [ "$window" -ge 1 ] && [ "$window" -le 400 ]; } || window=32
max_size=${CHECK_REQ_MAX_SIZE:-80M}
[[ "$max_size" =~ ^[0-9]+[KMG]?$ ]] || max_size=80M
reserve_kb=${CHECK_REQ_RESERVE_KB:-1048576}   # 1 GiB
[[ "$reserve_kb" =~ ^[0-9]+$ ]] || reserve_kb=1048576
today=${CHECK_REQ_TODAY:-$(date -u +%F)}   # UTC, as the ledger names its days; tests pin it
[[ "$today" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] && date -u -d "$today" +%F >/dev/null 2>&1 || fail "bad CHECK_REQ_TODAY $today"
declare -A INWIN=()
FILTERS=(--filter='- */')
for i in $(seq -1 $(( window - 1 ))); do   # tomorrow (a clock a little ahead on the VM), today, and window-1 days back
  n="requests-$(date -u -d "$today $(( -i )) days" +%F).jsonl"
  INWIN[$n]=1; FILTERS+=(--filter="+ /$n")
done
FILTERS+=(--filter='- *')
avail_kb() { df -Pk -- "$1" 2>/dev/null | awk 'NR == 2 { print $4 }'; }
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
[ "$a" -ge "$reserve_kb" ] || fail "only $a KiB free under $dst (the reserve is $reserve_kb KiB); nothing copied"
out=$(timeout 180 "$rsync" -rtc --no-links --delete --delete-excluded --max-size="$max_size" --chmod=F600 --timeout=60 -e "$rsh" "${FILTERS[@]}" "$src" "$st/" 2>&1 \
  | tail -c 4096; exit "${PIPESTATUS[0]}"); rc=$?   # only the last 4 KB is kept: the other side decides how much it prints
[ $rc -eq 0 ] || fail "copying $src: rsync exit $rc ($(plain "$out")); the copies are untouched"

promoted=0; differ=(); staged=0
for f in "$st"/*; do
  [ -e "$f" ] || [ -L "$f" ] || continue
  n=$(basename "$f")
  [[ "$n" =~ $RE ]] || continue
  [ -n "${INWIN[$n]:-}" ] || continue   # staged before the window existed, or outside it: never promoted (F37)
  [ -f "$f" ] && [ ! -L "$f" ] || continue
  staged=$(( staged + 1 ))
  c="$dst/$n"
  new=$(stat -c %s "$f") || fail "cannot read the size of staged $n"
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
lines=$(wc -l < "$newest") || fail "cannot count the lines of $newest"
fact="$days day files in $dst, $(basename "$newest") has $lines lines, +$promoted bytes this run"
if [ ${#differ[@]} -gt 0 ]; then
  check_emit "$NAME" warn "differs from the copy on the VM other than by growing, the copy kept: $(IFS=';'; echo "${differ[*]}"); $fact at $(check_now)" "$NEXT"
fi
check_emit "$NAME" ok "$fact at $(check_now)" "$NEXT"
