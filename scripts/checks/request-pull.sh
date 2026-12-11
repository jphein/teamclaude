#!/usr/bin/env bash
# CHECK request-pull: copies the proxy's request ledger (one JSONL file per day on the VM, src/request-ledger.js,
# PR 132) next to the usage ledger on familiar, so the plan can read every finished request, not only the 5-minute
# samples (row 6addc194). Every 5 minutes.
#   fail: the destination is a symlink or not a directory; the source could not be listed or copied (rsync's exit
#         code is on the line); the copy is left as it was
#   warn: a source file is shorter than its copy (the VM's ledger only appends, so something rewrote it: the copy is
#         kept whole, never shortened); the source has no day file; another pull still holds the lock
#   ok:   otherwise; the line gives the day files kept, today's lines and the bytes this run brought
# Only regular files named requests-YYYY-MM-DD.jsonl are copied: no symlink, directory or other name. Files are
# appended (rsync --append-verify: the whole file is checked, and a changed prefix is sent again), 0640 in a 0750
# directory like the usage ledger; a file removed on the VM stays here.
# Inputs (tests): CHECK_REQ_SRC (rsync source, ending in /), CHECK_REQ_DIR, CHECK_REQ_RSH, CHECK_REQ_LOCK_WAIT_S.
set -uo pipefail
. "$(dirname "$0")/lib.sh"
NAME=request-pull
NEXT="next run in 5 min · owner teamclaude lane"
src=${CHECK_REQ_SRC:-jp@10.0.6.145:.config/teamclaude-requests/}
dst=${CHECK_REQ_DIR:-$HOME/Projects/plan.realm.watch/data/usage-ledger/requests}
rsh=${CHECK_REQ_RSH:-ssh -o BatchMode=yes -o ConnectTimeout=8}
lock_wait=${CHECK_REQ_LOCK_WAIT_S:-60}
PAT='requests-[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9].jsonl'
FILTERS=(--filter='- */' --filter="+ /$PAT" --filter='- *')

[ -L "$dst" ] && check_emit "$NAME" fail "$dst is a symlink at $(check_now); nothing copied" "$NEXT"
[ -e "$dst" ] && [ ! -d "$dst" ] && check_emit "$NAME" fail "$dst is not a directory at $(check_now); nothing copied" "$NEXT"
mkdir -p "$dst" 2>/dev/null && chmod 0750 "$dst" \
  || check_emit "$NAME" fail "cannot make $dst at $(check_now)" "$NEXT"
[ -L "$dst/.pull.lock" ] && check_emit "$NAME" fail "$dst/.pull.lock is a symlink at $(check_now); nothing copied" "$NEXT"
exec 9>>"$dst/.pull.lock"
flock -w "$lock_wait" 9 || check_emit "$NAME" warn "another pull still running after ${lock_wait} s at $(check_now); nothing copied" "$NEXT"

# the source's sizes first: a file shorter there than here was rewritten on the VM, and --append-verify skips it
listing=$(timeout 90 rsync --list-only --no-human-readable --timeout=60 -r -e "$rsh" "${FILTERS[@]}" "$src" 2>&1); rc=$?
[ $rc -eq 0 ] || check_emit "$NAME" fail "listing $src: rsync exit $rc ($(printf '%s' "$listing" | tail -1 | cut -c1-120)) at $(check_now)" "$NEXT"
declare -A size=()
while read -r perm sz _d _t name; do
  case $perm in -*) ;; *) continue ;; esac
  [[ "$name" =~ ^requests-[0-9]{4}-[0-9]{2}-[0-9]{2}\.jsonl$ && "$sz" =~ ^[0-9]+$ ]] && size[$name]=$sz
done <<<"$listing"
[ ${#size[@]} -gt 0 ] || check_emit "$NAME" warn "no day file at $src at $(check_now) (the proxy writes one a day)" "$NEXT"

shrunk=()
before=0
for name in "${!size[@]}"; do
  f="$dst/$name"
  [ -f "$f" ] && [ ! -L "$f" ] || continue
  here=$(stat -c %s "$f"); before=$(( before + here ))
  [ "$here" -gt "${size[$name]}" ] && shrunk+=("$name (${size[$name]} there, $here here)")
done

out=$(timeout 120 rsync -rtp --chmod=D750,F640 --append-verify --no-links --timeout=60 -e "$rsh" "${FILTERS[@]}" \
  "$src" "$dst/" 2>&1); rc=$?
[ $rc -eq 0 ] || check_emit "$NAME" fail "copying $src: rsync exit $rc ($(printf '%s' "$out" | tail -1 | cut -c1-120)) at $(check_now); the copies are as they were" "$NEXT"

after=0; days=0
for f in "$dst"/requests-*.jsonl; do
  [ -f "$f" ] && [ ! -L "$f" ] || continue
  days=$(( days + 1 ))
  [ -n "${size[$(basename "$f")]+x}" ] && after=$(( after + $(stat -c %s "$f") ))
done
newest=$(printf '%s\n' "${!size[@]}" | sort | tail -1)
lines=$(wc -l < "$dst/$newest" 2>/dev/null || echo 0)
fact="$days day files in $dst, $newest has $lines lines, +$(( after - before )) bytes this run"
if [ ${#shrunk[@]} -gt 0 ]; then
  check_emit "$NAME" warn "shorter on the VM than here, the copy kept whole: $(IFS=';'; echo "${shrunk[*]}"); $fact at $(check_now)" "$NEXT"
fi
check_emit "$NAME" ok "$fact at $(check_now)" "$NEXT"
