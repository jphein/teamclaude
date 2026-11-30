#!/bin/sh
# Perturbation harness for the MITM chain's publish, durability and lock (src/mitm.js; row be9d3488, #113).
# Each mutation finds its line of src/mitm.js by exact text (exactly one match, else a loud SKIP), replaces that line
# with a fixed string, runs the MITM test files and restores the file. A guard is covered only when its mutation is RED.
#
#   scripts/perturb-mitm-chain.sh [--only PREFIX]     run in a clean checkout (serialhub-gate.sh <sha> -- sh -s < this)
#   scripts/perturb-mitm-chain.sh --judge FILE RC BASE  judge one run's TAP output (for test/perturb-harness.test.js)
#
# The verdict (judge) is RED unless the run is COMPLETE and clean: no failed and no cancelled test, a zero exit, and
# at least as many tests as the baseline run reported. A test file that never finishes (a hang, a crash, a killed
# runner) reports fewer tests or a cancellation; counting only "# fail" read that as green (round 9's F2: 61 of 73).
set -u

judge() {   # judge TAPFILE RC BASE -> prints "RED|green (counts)" and returns 0 for green, 1 for RED
  f=$1; rc=$2; base=$3
  n=$(sed -n 's/^# tests //p' "$f" | tail -1); fl=$(sed -n 's/^# fail //p' "$f" | tail -1)
  c=$(sed -n 's/^# cancelled //p' "$f" | tail -1); p=$(sed -n 's/^# pass //p' "$f" | tail -1)
  why=
  [ -n "$n" ] || why="$why no summary (the runner did not finish);"
  [ "${fl:-0}" -gt 0 ] && why="$why $fl failed;"
  [ "${c:-0}" -gt 0 ] && why="$why $c cancelled;"
  [ "$rc" != 0 ] && why="$why exit $rc;"
  [ -n "$n" ] && [ "$base" -gt 0 ] && [ "$n" -lt "$base" ] && why="$why $n of $base tests reported;"
  if [ -n "$why" ]; then echo "RED (tests ${n:-?}, pass ${p:-?}, fail ${fl:-?}, cancelled ${c:-?}, rc $rc:$why)"; return 1; fi
  echo "green (tests $n, pass $p, fail ${fl:-0}, cancelled ${c:-0}, rc 0)"; return 0
}

if [ "${1:-}" = --judge ]; then judge "$2" "$3" "$4"; exit $?; fi
# Every mutation is undone with `git checkout -- <file>`, which also discards UNCOMMITTED work in that file (2026-11-29:
# a lane's restore of a whole directory wiped a round's uncommitted scripts). So a run never starts on a dirty tree.
if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then echo "perturb: not in a git work tree; refusing" >&2; exit 2; fi
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "perturb: the tree has uncommitted changes, and restoring a mutation would discard them; commit first. Refusing:" >&2
  git status --short --untracked-files=no >&2
  exit 2
fi
ONLY=
[ "${1:-}" = --only ] && ONLY=$2

T="test/mitm.test.js test/cli-env.test.js test/tls-listener.test.js test/mitm-served-ca.test.js test/mitm-rotate.test.js"
m=src/mitm.js
OUT=$(mktemp); trap 'rm -f "$OUT"; git checkout -q -- "$m"' EXIT
BASE=0
t() {
  label=$1; shift
  node --test --test-timeout=120000 --test-reporter=tap "$@" > "$OUT" 2>&1; rc=$?
  v=$(judge "$OUT" "$rc" "$BASE")
  echo "$label: $v"
  grep -E '^not ok|# cancelled' "$OUT" | head -4
}
at() { r=$(T1=$1 awk '$0 == ENVIRON["T1"] { n++; l = NR } END { print (n == 1 ? l : 0) }' "$m"); [ "$r" = 0 ] && echo "SKIP: no single line is exactly '$1'" >&2; echo "$r"; }
mut() { n=$(at "$1"); [ "$n" = 0 ] && return 1; NEW=$2 awk -v n="$n" 'NR == n { print ENVIRON["NEW"]; next } { print }' "$m" > "$m.p" && mv "$m.p" "$m"; }
run() { label=$1; shift; case $label in "$ONLY"*) ;; *) return 0 ;; esac; if mut "$@"; then t "$label" $T; fi; git checkout -q -- "$m"; }

echo "uid $(id -u) head $(git rev-parse --short HEAD) flock $(flock --version 2>&1 | head -1)"
t "P0 baseline" $T
BASE=$(sed -n 's/^# tests //p' "$OUT" | tail -1); BASE=${BASE:-0}
[ "$BASE" -gt 0 ] || { echo "the baseline reported no tests: nothing below can be judged"; exit 1; }
case "P0" in "$ONLY"*) for r in 2 3; do t "P0 baseline run $r" $T; done ;; esac

run "P2 prune may remove the generation the pointer names" \
  '  const others = entries.filter((e) => e.startsWith(GEN_PREFIX) && e !== cur).sort().reverse();' \
  '  const others = entries.filter((e) => e.startsWith(GEN_PREFIX)).sort().reverse();'
run "P3 a load does not prune" '      await pruneGenerations();' '      ;'
run "P4 the generation dir is not fsynced before the switch" '    await fsyncDir(join(dir, gen));' '    ;'
run "P5 the config dir is not fsynced after the switch, before the copies" '  await fsyncDir(dir);' '  ;'
run "P5b the config dir is not fsynced before the switch" '    await fsyncDir(dir);' '    ;'
run "P6 prune keeps three previous generations" \
  '  for (const e of others.slice(cur ? 1 : 0)) { assertChainLockHeld(); rmSync(join(dir, e), { recursive: true, force: true }); }' \
  '  for (const e of others.slice(cur ? 3 : 0)) { assertChainLockHeld(); rmSync(join(dir, e), { recursive: true, force: true }); }'
for r in 1 2 3; do
  run "F1 no cross-process lock (flock never run) run $r" \
    '    const lock = await takeChainLock(lockPath);' \
    '    const lock = { lost: false, pid: process.pid, start: liveStartTime(process.pid), child: /** @type {any} */ ({ exitCode: null, signalCode: null }), release: async () => {} };   // looks live, holds nothing'
done
run "F2 a missing flock(1) falls back to running unlocked" \
  "    child.on('error', (/** @type {any} */ e) => fail(noFlock(e?.code || e?.message)));" \
  "    child.on('error', () => { if (!settled) { settled = true; clearTimeout(timer); resolve({ ...lock, lost: false }); } });"
run "F3 the lock is released before the critical section runs" \
  '    try { return await fn(); } finally { chainGuard = null; await lock.release(); }' \
  '    chainGuard = null; await lock.release(); return await fn();'
run "F4 the holder does not wait for release (flock exits at once)" \
  "      child = spawn(flockBin, ['-o', '-x', '-w', secs, '-E', String(FLOCK_CONFLICT_EXIT), lockPath, '/bin/sh', '-c', 'echo held; read _'], { stdio: ['pipe', 'pipe', 'pipe'] });" \
  "      child = spawn(flockBin, ['-o', '-x', '-w', secs, '-E', String(FLOCK_CONFLICT_EXIT), lockPath, '/bin/sh', '-c', 'echo held'], { stdio: ['pipe', 'pipe', 'pipe'] });"
run "F5 a lost lock is ignored (writes continue)" \
  "  if (!chainLockLive()) throw new Error('the MITM chain lock was lost (its flock holder exited); aborting before any further write');" \
  "  if (false) throw new Error('lost');"
run "F7 no handshake deadline (a mute flock waits forever)" \
  '      chainLockWaitMs + CHAIN_HANDSHAKE_GRACE_MS);' \
  '      2 ** 31 - 1);'
run "F8 a world-readable lock file is used as it is" \
  '    if (s.mode & 0o077) await fh.chmod(0o600);' \
  '    ;'
run "F9 the lock file is followed through a link" \
  "  const fh = await open(lockPath, fsConstants.O_RDWR | fsConstants.O_CREAT | fsConstants.O_NOFOLLOW, 0o600).catch((/** @type {any} */ e) => {" \
  "  const fh = await open(lockPath, fsConstants.O_RDWR | fsConstants.O_CREAT, 0o600).catch((/** @type {any} */ e) => {"
run "F10 the check reads only what Node has been told (no /proc: the round 8 defect)" \
  '  return g.start !== null && liveStartTime(g.pid) === g.start;' \
  '  return true;'
run "F11 a temp is removed after the lock is lost" \
  '  if (!chainLockLive()) return;' \
  '  ;'
run "F12 the staged generation is removed after the lock is lost" \
  '    if (chainLockLive()) { try { rmSync(join(dir, gen), { recursive: true, force: true }); } catch { /* gone */ } }' \
  '    { try { rmSync(join(dir, gen), { recursive: true, force: true }); } catch { /* gone */ } }'
run "F13 the temp is opened without a check" \
  "  assertChainLockHeld(); const fd = openSync(tmp, 'wx', mode);" \
  "  const fd = openSync(tmp, 'wx', mode);"
git status --short | sed 's/^/left dirty: /'
true
