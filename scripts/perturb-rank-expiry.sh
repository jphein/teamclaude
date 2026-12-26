#!/bin/sh
# Perturbation harness for ranking by effective expiry (accounts[].cancelAt: src/cancel-at.js, its readers in
# src/account-manager.js, src/settings.js and src/sync-accounts.js). Each mutation finds its line by exact text
# (exactly one match, else a loud SKIP that fails the run), replaces that line with a fixed string, runs the rank test
# file and restores the file. A guard is covered only when its
# mutation is RED. The judge is perturb-mitm-chain.sh's: RED unless the run is complete and clean.
#
#   scripts/perturb-rank-expiry.sh [--only PREFIX]     in a clean checkout (proxy env cleared, as for every proxy test)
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
if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then echo "perturb: not in a git work tree; refusing" >&2; exit 2; fi
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "perturb: the tree has uncommitted changes, and restoring a mutation would discard them; commit first. Refusing:" >&2
  git status --short --untracked-files=no >&2
  exit 2
fi
ONLY=
[ "${1:-}" = --only ] && ONLY=$2
T="test/rank-effective-expiry.test.js"
A=src/account-manager.js; C=src/cancel-at.js; ST=src/settings.js; SY=src/sync-accounts.js
OUT=$(mktemp); trap 'rm -f "$OUT"; git checkout -q -- "$A" "$C" "$ST" "$SY"' EXIT
BASE=0; bad=0; red=0; total=0
t() {
  label=$1; shift
  env -u NO_PROXY -u no_proxy -u HTTPS_PROXY -u https_proxy -u HTTP_PROXY -u http_proxy \
    node --test --test-timeout=120000 --test-reporter=tap "$@" > "$OUT" 2>&1; rc=$?
  v=$(judge "$OUT" "$rc" "$BASE"); vr=$?
  echo "$label: $v"
  grep -E '^not ok' "$OUT" | head -3
  return $vr
}
at() { r=$(T1=$2 awk '$0 == ENVIRON["T1"] { n++; l = NR } END { print (n == 1 ? l : 0) }' "$1"); echo "$r"; }
run() {   # run LABEL FILE OLDLINE NEWLINE
  label=$1; f=$2; case $label in "$ONLY"*) ;; *) return 0 ;; esac
  total=$((total + 1))
  n=$(at "$f" "$3")
  if [ "$n" = 0 ]; then echo "$label: SKIP: no single line of $f is exactly the mutation's text"; bad=$((bad + 1)); return 0; fi
  NEW=$4 awk -v n="$n" 'NR == n { print ENVIRON["NEW"]; next } { print }' "$f" > "$f.p" && mv "$f.p" "$f"
  if t "$label" $T; then bad=$((bad + 1)); echo "  SURVIVED"; else red=$((red + 1)); fi
  git checkout -q -- "$f"
}
echo "head $(git rev-parse --short HEAD)"
t "P0 baseline" $T || { echo "the baseline is not green: nothing below can be judged"; exit 1; }
BASE=$(sed -n 's/^# tests //p' "$OUT" | tail -1); BASE=${BASE:-0}


run "R1 the band ignores the date" "$A" \
  "          resetAt: this._effectiveExpiry(a, typeof reset === 'number' && reset ? reset : null)," "          resetAt: typeof reset === 'number' && reset ? reset : null,"
run "R2 the pickers' reset ignores the date (routing on)" "$A" \
  "    return this._effectiveExpiry(account, this._governingWindow(account, model).resetAt ?? null);" "    return this._governingWindow(account, model).resetAt ?? null;"
run "R3 the later of the two, not the earlier" "$A" \
  "    return known == null ? cancel : Math.min(known, cancel);" "    return known == null ? cancel : Math.max(known, cancel);"
run "R4 a date with no known reset is not used" "$A" \
  "    return known == null ? cancel : Math.min(known, cancel);" "    return known == null ? null : Math.min(known, cancel);"
run "R5 the tie key ignores headroom" "$A" \
  "    return -(1 + spendable);" "    return -1;"
run "R6 a dated seat does not win the tie (key 0)" "$A" \
  "    if (this._liveCancelAt(account) == null) return 0;" "    return 0;"
run "R7 best-available picker drops the tie key" "$A" \
  "          || (sameRefresh && pressure === bestPressure && weeklyReset === bestReset && tie < bestTie)) {" "          || false) {"
run "R8 even picker drops the tie key" "$A" \
  "        || (sameLoad && sessions === bestSessions && inFlight === bestInFlight && pressure === bestPressure && reset === bestReset && tie < bestTie)) {" "        || false) {"
run "R9 refresh nearest: a dated seat is not first" "$A" \
  "      if (cancel <= bound) return 0;" "      void 0;"
run "R10 refresh nearest: a past date still sorts first" "$A" \
  "    const cancel = this._liveCancelAt(account, now);" "    const cancel = typeof account.cancelAt === 'number' ? account.cancelAt : null;"
run "R18 refresh nearest: a date after the weekly reset still sorts first" "$A" \
  "      const bound = typeof reset === 'number' && reset > now ? reset : now + ASSUMED_RESET_WITHIN_MS;" "      const bound = Infinity;"
run "R25 refresh nearest: a clockless seat assumes no reset within the week" "$A" \
  "      const bound = typeof reset === 'number' && reset > now ? reset : now + ASSUMED_RESET_WITHIN_MS;" "      const bound = typeof reset === 'number' && reset > now ? reset : Infinity;"
run "R26 a date that does not exist rolls over" "$C" \
  "  if (day.getUTCFullYear() !== y || day.getUTCMonth() !== mo - 1 || day.getUTCDate() !== d) return null;" "  void 0;"
run "R27 a time out of range is read" "$C" \
  "  if (h > 23 || mi > 59 || sec > 59 || oh > 23 || om > 59) return null;" "  void 0;"
run "R28 an empty cancelAt warns" "$C" \
  "  if (raw == null || raw === '' || parseCancelAt(raw) != null) { warnedRaw.delete(account); return; }" "  if (raw == null || parseCancelAt(raw) != null) { warnedRaw.delete(account); return; }"
run "R19 a passed date is used (the seat starves)" "$A" \
  "    if (cancel > now) return cancel;" "    return cancel;"
run "R20 no warning for a passed date" "$A" \
  "      cancelPassedWarned.add(account);" "      return null;"
run "R21 no warning for a malformed date" "$C" \
  "  warnedRaw.set(account, shown);" "  return;"
run "R22 a malformed date warns on every reload" "$C" \
  "  if (warnedRaw.get(account) === shown) return;" "  void 0;"
run "R23 makeAccount does not warn" "$A" \
  "  noteCancelAt(account, acct.name, acct.cancelAt);" "  void 0;"
run "R24 a reload does not warn" "$SY" \
  "    noteCancelAt(mgr, diskAcct.name ?? mgr.name, diskAcct.cancelAt);" "    void 0;"
run "R11 makeAccount never reads the date" "$A" \
  "    cancelAt: parseCancelAt(acct.cancelAt)," "    cancelAt: null,"
run "R12 status does not echo the date" "$A" \
  "        cancelAt: a.cancelAt != null ? new Date(a.cancelAt).toISOString() : null," "        cancelAt: null,"
run "R13 a zone-less time is read" "$C" \
  "  const m = /^(\\d{4})-(\\d{2})-(\\d{2})T(\\d{2}):(\\d{2})(?::(\\d{2})(?:\\.\\d{1,9})?)?(?:Z|[+-](\\d{2}):(\\d{2}))\$/.exec(v);" "  const m = /^(\\d{4})-(\\d{2})-(\\d{2})T(\\d{2}):(\\d{2})(?::(\\d{2})(?:\\.\\d{1,9})?)?(?:Z|[+-](\\d{2}):(\\d{2}))?\$/.exec(v);"
# R14 (Date.parse NaN not refused) retired: the UTC round trip and the range checks above it refuse every
# shape-valid impossible date first, so no input reaches Date.parse as NaN (equivalent mutant).
run "R15 the settings row accepts anything" "$ST" \
  "    check: (v) => (v == null || v === '' || parseCancelAt(v) != null ? null : 'must be an ISO 8601 instant with a time and a zone, e.g. 2027-01-15T08:00:00-08:00') }," "    check: () => null },"
run "R16 a reload never applies the date" "$SY" \
  "    mgr.cancelAt = parseCancelAt(diskAcct.cancelAt);" "    void 0;"
run "R17 the config entry keeps a removed date" "$SY" \
  "  if (diskAcct.cancelAt != null) cfgAcct.cancelAt = diskAcct.cancelAt; else delete cfgAcct.cancelAt;" "  if (diskAcct.cancelAt != null) cfgAcct.cancelAt = diskAcct.cancelAt;"

echo "---"
echo "mutants: $total, red: $red, survived or skipped: $bad"
[ "$bad" = 0 ] && [ "$red" = "$total" ] && echo "ALL RED" || { echo "PERTURB FAIL"; exit 1; }
