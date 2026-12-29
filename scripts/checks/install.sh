#!/usr/bin/env bash
# Install the teamclaude CHECK timers on familiar from a MERGED commit (never from a working tree):
#   scripts/checks/install.sh <commit>
# Every file is extracted into a staging directory and checked first; only a complete payload is
# published (scripts to ~/.local/libexec/teamclaude-checks/, units to ~/.config/systemd/user/), each
# file moved into place. A commit missing any file publishes nothing. The reviewed claude wrapper
# goes beside the scripts as the reference proxy-wrapper compares each host's wrapper against.
# Rollback: systemctl --user disable --now teamclaude-check-{pool-quota,proxy-wrapper,forge-keys,fable-use,resets-banked,forge-models,models-feed,security-scan,proxy-creds,usage-sample,usage-ledger,master-red,request-pull,gate-host-disk,credit-burn}.timer
set -euo pipefail
[ $# -eq 1 ] || { echo "usage: scripts/checks/install.sh <commit>" >&2; exit 22; }
cd "$(dirname "$0")/../.."
SYSTEMCTL=${CHECK_SYSTEMCTL:-systemctl}
sha=$(git rev-parse --verify "$1^{commit}")
git merge-base --is-ancestor "$sha" origin/master || { echo "install.sh: $1 is not on origin/master; merge first" >&2; exit 3; }
lib="$HOME/.local/libexec/teamclaude-checks"; units="$HOME/.config/systemd/user"
mkdir -p "$lib" "$units"
# one install at a time, for the whole run: a second one would publish while the first restarts timers
exec 8>"$lib/.install.lock"
flock -n 8 || { echo "install.sh: another install is running; nothing installed" >&2; exit 7; }
# On ANY exit after the timers were stopped (a refusal, a failed move, or an unexpected set -e
# failure such as a daemon-reload error) the timers are started again, unless the install finished.
quiesced=0 finished=0 enabling=0 timers=() services=() was_running=() was_off=() was_runtime=()
srcs=() dsts=() moved=0 keep_stage=0   # staged file i goes to dsts[i]; its previous copy is $stage/old/i
# 0 when every timer reads inactive (or not installed); 1 when one is still armed or unreadable
timers_stopped() {
  local t st
  for t in "${timers[@]}"; do
    st=$($SYSTEMCTL --user is-active "$t" 2>/dev/null) || true
    case $st in inactive|failed|unknown) ;; *) return 1 ;; esac
  done
  return 0
}
# put back every file this install moved into place (from the copies kept in $stage/old); every
# step is checked, nothing aborts halfway: 0 when all are back, 1 when any failed (listed in $failed)
failed=()
restore_published() {
  local i ok=0
  failed=()
  for ((i = 0; i < moved; i++)); do
    if [ -e "$stage/old/$i" ]; then cp -p "$stage/old/$i" "${dsts[$i]}" 2>/dev/null || { failed+=("${dsts[$i]}"); ok=1; }
    else rm -f -- "${dsts[$i]}" 2>/dev/null || { failed+=("${dsts[$i]}"); ok=1; }; fi
  done
  return $ok
}
# wait until no check service runs: 0 idle, 1 still busy after the wait, 2 a state cannot be read
services_idle() {
  local _ svc st busy
  for _ in $(seq 1 60); do
    busy=0
    for svc in "${services[@]}"; do
      st=$($SYSTEMCTL --user is-active "$svc" 2>/dev/null) || true
      case $st in
        inactive|failed|unknown) ;;
        active|activating|deactivating|reloading) busy=1 ;;
        *) echo "install.sh: cannot read the state of $svc (${st:-no answer})" >&2; return 2 ;;
      esac
    done
    [ "$busy" = 0 ] && return 0
    sleep "${CHECK_INSTALL_WAIT_STEP:-5}"
  done
  return 1
}
# keep the previous files where they survive this script (one rename), or keep the staging dir
# (sets $kept, $manifest_ok and, when the backups stay in staging, keep_stage=1: never call it in a $(…) subshell).
# The MANIFEST that maps copy i to its path is written whole and read back BEFORE any backup moves (xreview #219 r6.3):
# a short write (a full disk) leaves no MANIFEST and the backups in staging.
kept='' manifest_ok=0
keep_backups() {
  local i m='' f="$stage/old/MANIFEST"
  for ((i = 0; i < moved; i++)); do m+="$i"$'\t'"${dsts[$i]}"$'\n'; done
  manifest_ok=0
  if [ -n "$m" ] && printf '%s' "$m" > "$f.new" 2>/dev/null; then
    # CHECK_INSTALL_MANIFEST_TRUNC=<bytes>: tests only, cuts the written file short as a full disk would
    [ -z "${CHECK_INSTALL_MANIFEST_TRUNC:-}" ] || truncate -s "$CHECK_INSTALL_MANIFEST_TRUNC" "$f.new" 2>/dev/null
    if [ "$(cat "$f.new" 2>/dev/null; printf x)" = "${m}x" ] && mv -f "$f.new" "$f" 2>/dev/null; then manifest_ok=1; fi
  fi
  [ "$manifest_ok" = 1 ] || rm -f -- "$f.new" "$f" 2>/dev/null
  if [ "$manifest_ok" = 1 ]; then
    kept="$lib/.rollback-$(date +%Y%m%dT%H%M%S)"
    mv -T "$stage/old" "$kept" 2>/dev/null && return 0
  fi
  keep_stage=1; kept="$stage/old"
}
incomplete() { # why
  local i
  keep_backups
  if [ "$manifest_ok" = 1 ]; then
    echo "install.sh: ROLLBACK INCOMPLETE: $1; timers left stopped; previous files in $kept (MANIFEST maps each to its path)" >&2
  else
    echo "install.sh: ROLLBACK INCOMPLETE: $1; timers left stopped; previous files in $kept, with NO complete MANIFEST (it could not be written whole); each copy belongs at:" >&2
    for ((i = 0; i < moved; i++)); do
      if [ -e "$kept/$i" ]; then echo "install.sh:   $kept/$i -> ${dsts[$i]}" >&2
      else echo "install.sh:   (no copy: ${dsts[$i]} did not exist before this install)" >&2; fi
    done
  fi
}
cleanup() {
  trap '' TERM INT HUP   # a second signal must not cut the rollback short
  set +e   # an EXIT trap under set -e would stop at the first failing command: every step is checked here
  if [ "$quiesced" = 1 ] && [ "$finished" = 0 ]; then
    # quiet first: stop all five timers (a failed `enable --now` may have started some) and let a
    # check that started finish, so nothing runs while files are put back
    $SYSTEMCTL --user stop "${timers[@]}" 2>/dev/null
    # a failed `enable --now` keeps what it enabled across a reboot: undo that for every timer that was not enabled
    # before, while its unit file is still in place
    if [ "$enabling" = 1 ] && [ ${#was_off[@]} -gt 0 ]; then
      $SYSTEMCTL --user disable "${was_off[@]}" 2>/dev/null \
        || echo "install.sh: ROLLBACK INCOMPLETE: timers may stay enabled. Run: systemctl --user disable ${was_off[*]}" >&2
    fi
    # `enable` made the runtime-enabled ones persistent: take that back now, while the new unit files are in place, and
    # put their runtime enablement back once the previous files are (below)
    rt_back=0
    if [ "$enabling" = 1 ] && [ ${#was_runtime[@]} -gt 0 ]; then
      if $SYSTEMCTL --user disable "${was_runtime[@]}" 2>/dev/null; then rt_back=1
      else echo "install.sh: ROLLBACK INCOMPLETE: timers may not be runtime-enabled as before. Run: systemctl --user disable ${was_runtime[*]}, then systemctl --user enable --runtime ${was_runtime[*]}" >&2; fi
    fi
    local start_ok=1
    if [ "$moved" -gt 0 ]; then
      start_ok=0
      if ! { timers_stopped && services_idle; }; then
        incomplete "a timer or check is still active, so no file was replaced under it; the new files are in place"
      elif ! restore_published; then
        incomplete "could not restore ${failed[*]}"
      elif ! $SYSTEMCTL --user daemon-reload 2>/dev/null; then
        # the backups and the staging stay (xreview #219 r5.4): what is in place was never loaded
        incomplete "previous files restored but systemd did not reload them. Run: systemctl --user daemon-reload, then start ${was_running[*]:-nothing}"
      else
        echo "install.sh: failed after publishing; the previous install is restored" >&2
        start_ok=1
      fi
    fi
    # a timer that was enabled for this boot only gets that back, after the reload, against the previous unit files (one
    # that lives only in the runtime unit dir is loaded from there again); only once those files are back AND reloaded
    # (xreview #219 r5.4), since against the new files it would enable the wrong unit
    if [ "$rt_back" = 1 ] && [ "$start_ok" = 1 ]; then
      $SYSTEMCTL --user enable --runtime "${was_runtime[@]}" 2>/dev/null \
        || echo "install.sh: ROLLBACK INCOMPLETE: timers may not be runtime-enabled as before. Run: systemctl --user enable --runtime ${was_runtime[*]}" >&2
    elif [ "$rt_back" = 1 ]; then
      echo "install.sh: ROLLBACK INCOMPLETE: ${was_runtime[*]} not runtime-enabled again, since the previous unit files are not back and reloaded. Once they are, run: systemctl --user enable --runtime ${was_runtime[*]}" >&2
    fi
    # then start only the timers that were running before this install, and say if that fails
    if [ "$start_ok" = 1 ] && [ ${#was_running[@]} -gt 0 ]; then
      $SYSTEMCTL --user start "${was_running[@]}" 2>/dev/null \
        || echo "install.sh: ROLLBACK INCOMPLETE: the previous install is in place but its timers did not start. Run: systemctl --user start ${was_running[*]}" >&2
    fi
  fi
  [ "$keep_stage" = 1 ] || rm -rf -- "${stage:?}"
}
stage=$(mktemp -d "$lib/.stage.XXXXXX"); trap cleanup EXIT; trap 'exit 143' TERM; trap 'exit 130' INT; trap 'exit 129' HUP
mkdir "$stage/lib" "$stage/units"
scripts=(lib.sh models-feed.sh models-feed.mjs pool-quota.sh proxy-probe.sh proxy-wrapper.sh forge-keys.sh fable-use.sh resets-banked.sh summary.sh forge-models.sh forge-models.mjs forge-direct.json security-scan.sh proxy-creds.sh proxy-creds-probe.sh compose-diff.py usage-sample.mjs usage-ledger.sh master-red.sh request-pull.sh gate-host-disk.sh gate-host-disk-probe.sh credit-burn.sh credit-burn.json)
for f in "${scripts[@]}"; do
  git show "$sha:scripts/checks/$f" > "$stage/lib/$f" || { echo "install.sh: $f missing at $sha; nothing installed" >&2; exit 4; }
done
git show "$sha:scripts/claude-wrapper.sh" > "$stage/lib/claude-wrapper.sh" || { echo "install.sh: claude-wrapper.sh missing at $sha; nothing installed" >&2; exit 4; }
# exactly these units (two per check), nothing more: an extra file is refused, not installed or enabled
checks=(pool-quota proxy-wrapper forge-keys fable-use resets-banked forge-models models-feed security-scan proxy-creds usage-sample usage-ledger master-red request-pull gate-host-disk credit-burn)
want_units=(); timers=()
for n in "${checks[@]}"; do want_units+=("teamclaude-check-$n.service" "teamclaude-check-$n.timer"); timers+=("teamclaude-check-$n.timer"); done
have_units=$(git ls-tree --name-only "$sha" scripts/checks/systemd/ | xargs -rn1 basename | sort)
[ "$have_units" = "$(printf '%s\n' "${want_units[@]}" | sort)" ] \
  || { echo "install.sh: scripts/checks/systemd/ at $sha is not exactly the check units; nothing installed" >&2; exit 4; }
for b in "${want_units[@]}"; do
  git show "$sha:scripts/checks/systemd/$b" > "$stage/units/$b" && [ -s "$stage/units/$b" ] \
    || { echo "install.sh: $b missing at $sha; nothing installed" >&2; exit 4; }
done
for f in "$stage"/lib/*.sh; do bash -n "$f" || { echo "install.sh: $(basename "$f") does not parse; nothing installed" >&2; exit 4; }; done
# forge-models probes Claude only with its own client key (xreview #89 r1.7): without the file it
# fails its Claude rows by name ("seat client key missing"), never falls back to a default login
[ -f "$HOME/.config/teamclaude-client/forge-check.settings.json" ] \
  || echo "install.sh: note: ~/.config/teamclaude-client/forge-check.settings.json is missing; forge-models will fail its Claude rows until it exists (vault item 'teamclaude client key forge-check')" >&2
node --check "$stage/lib/forge-models.mjs" 2>/dev/null || { echo "install.sh: forge-models.mjs does not parse; nothing installed" >&2; exit 4; }
node --check "$stage/lib/usage-sample.mjs" 2>/dev/null || { echo "install.sh: usage-sample.mjs does not parse; nothing installed" >&2; exit 4; }
node --check "$stage/lib/models-feed.mjs" 2>/dev/null || { echo "install.sh: models-feed.mjs does not parse; nothing installed" >&2; exit 4; }
node -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' "$stage/lib/forge-direct.json" 2>/dev/null \
  || { echo "install.sh: forge-direct.json is not JSON; nothing installed" >&2; exit 4; }
node -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' "$stage/lib/credit-burn.json" 2>/dev/null \
  || { echo "install.sh: credit-burn.json is not JSON; nothing installed" >&2; exit 4; }
# quiesce: stop the timers and wait for a running check to finish, so no check runs while its files
# are half replaced (a check started mid-publish could load a new lib.sh with an old script)
for n in "${checks[@]}"; do services+=("teamclaude-check-$n.service"); done
# remember which timers run now (an unreadable state refuses before anything is stopped)
for t in "${timers[@]}"; do
  st=$($SYSTEMCTL --user is-active "$t" 2>/dev/null) || true
  case $st in
    active|activating|reloading) was_running+=("$t") ;;
    inactive|failed|unknown) ;;
    *) echo "install.sh: cannot read the state of $t (${st:-no answer}); nothing installed" >&2; exit 6 ;;
  esac
done
# and how each was enabled, so a rollback can put that back; no answer, or a state it cannot put back, refuses here.
# systemd is asked for every timer, unit file in $units or not (xreview #219 r3.3): one loaded from
# $XDG_RUNTIME_DIR/systemd/user or another search path can be enabled, at runtime too. A unit systemd cannot find is
# not-found (systemd 259 says so on stdout, exit 4; an older one prints nothing, so its load state is asked).
for t in "${timers[@]}"; do
  st=$($SYSTEMCTL --user is-enabled "$t" 2>/dev/null) || true
  if [ -z "$st" ] && [ "$($SYSTEMCTL --user show -p LoadState --value "$t" 2>/dev/null)" = not-found ]; then st=not-found; fi
  case $st in
    enabled) ;;
    disabled|not-found) was_off+=("$t") ;;
    enabled-runtime) was_runtime+=("$t") ;;
    '') echo "install.sh: cannot read whether $t is enabled (no answer); nothing installed" >&2; exit 6 ;;
    *) echo "install.sh: cannot keep the enablement of $t ($st) through a rollback; nothing installed" >&2; exit 6 ;;
  esac
done
quiesced=1
$SYSTEMCTL --user stop "${timers[@]}" 2>/dev/null || true
# a stop that failed leaves a timer armed: refuse unless every timer reads inactive (or is not
# installed yet, which also reads inactive)
# only a recognized answer counts: an empty one (the user manager unreachable) is not "stopped"
for t in "${timers[@]}"; do
  st=$($SYSTEMCTL --user is-active "$t" 2>/dev/null) || true   # 3 = inactive, 4 = no such unit
  case $st in
    inactive|failed|unknown) ;;
    active|activating|reloading) echo "install.sh: $t did not stop; nothing installed" >&2; exit 6 ;;
    *) echo "install.sh: cannot read the state of $t (${st:-no answer}); nothing installed" >&2; exit 6 ;;
  esac
done
rc=0; services_idle || rc=$?
case $rc in
  0) ;;
  1) echo "install.sh: a check is still running after 5 min; nothing installed" >&2; exit 6 ;;
  *) echo "install.sh: nothing installed" >&2; exit 6 ;;
esac
# publish: the complete, checked payload only. Preflight the destinations, keep a copy of what is
# there, and put it all back if any move fails, so scripts and units never mix two commits.
[ -w "$lib" ] && [ -w "$units" ] || { echo "install.sh: $lib or $units is not writable; nothing installed" >&2; exit 5; }
chmod 755 "$stage"/lib/*; chmod 644 "$stage"/units/*
mkdir "$stage/old"
# sources and destinations in two arrays (no delimiter, so any character in $HOME is fine)
for f in "$stage"/lib/*; do srcs+=("$f"); dsts+=("$lib/$(basename "$f")"); done
for f in "$stage"/units/*; do srcs+=("$f"); dsts+=("$units/$(basename "$f")"); done
for i in "${!dsts[@]}"; do
  dst=${dsts[$i]}
  if [ -e "$dst" ] || [ -L "$dst" ]; then
    [ -f "$dst" ] && [ ! -L "$dst" ] || { echo "install.sh: $dst exists and is not a regular file; nothing installed" >&2; exit 5; }
    cp -p "$dst" "$stage/old/$i"
  fi
done
for i in "${!dsts[@]}"; do
  src=${srcs[$i]} dst=${dsts[$i]}
  # CHECK_INSTALL_FAIL_AT=<file name>: tests only, makes that one move fail to prove the restore
  # coverage first: a signal between the move and this line must not leave the file out of the
  # rollback (restoring a destination that was not replaced yet, from its backup, is harmless)
  moved=$((i + 1))
  if [ "${CHECK_INSTALL_FAIL_AT:-}" = "$(basename "$dst")" ] || ! mv -fT "$src" "$dst"; then
    echo "install.sh: publishing $dst failed" >&2; exit 5   # cleanup restores what was moved
  fi
done
$SYSTEMCTL --user daemon-reload
# what systemd runs is a unit's fragment plus its drop-ins (xreview #219 r4.3). Before anything is enabled, each unit
# just installed must load from the file installed here and have no drop-in; otherwise the install is refused (exit 8)
# and the previous files go back (cleanup). A masked unit loads from /dev/null, and one in a higher search path
# (*.control, transient) from there.
bad_units=()
for f in "${dsts[@]}"; do
  [ "${f%/*}" = "$units" ] || continue
  u=${f##*/} frag='' drop=''
  if ! shown=$($SYSTEMCTL --user show -p FragmentPath -p DropInPaths "$u"); then
    bad_units+=("$u: systemd did not say where it loads from"); continue
  fi
  hf=0 hd=0
  while IFS='=' read -r k v; do
    case $k in FragmentPath) frag=$v hf=1 ;; DropInPaths) drop=$v hd=1 ;; esac
  done <<<"$shown"
  # both keys, or it is unknown (xreview #219 r5.5): a missing DropInPaths is not "no drop-ins"
  [ "$hf" = 1 ] || { bad_units+=("$u: systemd did not report FragmentPath"); continue; }
  [ "$hd" = 1 ] || { bad_units+=("$u: systemd did not report DropInPaths"); continue; }
  [ "$frag" = "$f" ] || bad_units+=("$u loads from ${frag:-nowhere}, not $f")
  [ -z "${drop//[[:space:]]/}" ] || bad_units+=("$u has a drop-in this install does not manage: ${drop% }")
done
if [ ${#bad_units[@]} -gt 0 ]; then
  for b in "${bad_units[@]}"; do echo "install.sh: $b" >&2; done
  echo "install.sh: refused before any timer was enabled: remove the drop-in (or the other unit), then install again" >&2
  exit 8
fi
enabling=1
$SYSTEMCTL --user enable --now "${timers[@]}"
finished=1
echo "installed $(git rev-parse --short "$sha"): ${timers[*]}"
