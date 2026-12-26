#!/bin/sh
# Perturbation harness for the API-key overflow (src/api-overflow.js and its hook points in src/server.js).
# Each mutation finds its line by exact text (exactly one match, else a loud SKIP that fails the run), replaces that
# line with a fixed string, runs the two overflow test files and restores the file. A guard is covered only when its
# mutation is RED. The judge is perturb-mitm-chain.sh's: RED unless the run is complete and clean.
#
#   scripts/perturb-api-overflow.sh [--only PREFIX]     in a clean checkout (proxy env cleared, as for every proxy test)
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
T="test/api-overflow.test.js test/api-overflow-proxy.test.js"
S=src/server.js; L=src/api-overflow.js
OUT=$(mktemp); trap 'rm -f "$OUT"; git checkout -q -- "$S" "$L"' EXIT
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

run "M1 the wall is not read (overflow with a seat free)" "$S" \
  '  if (liveSeatsFor(am, ctx.model, ctx.advisorModel, ctx.longLimited) > 0) return false;' '  void 0;'
run "M2 a seat that answered a long retry-after counts as live" "$S" \
  '    if (notLive?.has(a)) continue;' '    void 0;'
run "M2b the long retry-after is not recorded" "$S" \
  '      if (retryAfter > RATE_LIMIT_ABSORB_MAX_SECONDS) (ctx.longLimited ||= new Set()).add(account);' '      void 0;'
run "M3 no overflow at the dry-pool point" "$S" \
  '    if (await maybeApiOverflow(req, res, body, ctx, accountManager)) return;' '    void 0;'
run "M4 no overflow after a seat's long 429" "$S" \
  '      if (await maybeApiOverflow(req, res, body, ctx, accountManager)) return;' '      void 0;'
run "M5 an API failure is relayed" "$S" \
  '  if (overflowFailed(r.status)) {' '  if (false) {'
run "M6 a redirect is followed" "$S" \
  "    r = await fetch(target, { method: 'POST', headers: overflowHeaders(req.headers, key), body: /** @type {any} */ (body), signal: ctx.signal, redirect: 'error' });" \
  "    r = await fetch(target, { method: 'POST', headers: overflowHeaders(req.headers, key), body: /** @type {any} */ (body), signal: ctx.signal, redirect: 'follow' });"
run "M7 an API answer is counted as pool" "$S" \
  "          if (ctx.route === 'api') routeStats.record('api', ctx.tokens);" "          if (ctx.route === 'api') routeStats.record('pool', ctx.tokens);"
run "M8 the client opt-in is ignored" "$S" \
  '  if (!isOverflowPath(req.method, req.url) || !overflowAllowsClient(p, ctx.client)) return false;' '  if (!isOverflowPath(req.method, req.url)) return false;'
run "M9 the stand-in before the API" "$S" \
  '    if (await maybeApiOverflow(req, res, body, ctx, accountManager)) return;' '    if (await maybeFailover(req, res, body, ctx, accountManager, { immediate: true }) || await maybeApiOverflow(req, res, body, ctx, accountManager)) return;'
run "A1 a key file others can read is used" "$L" \
  "  if ((st.mode & 0o077) !== 0) return { ok: false, why: \`overflow.keyFile \${file} is readable by others (mode \${(st.mode & 0o777).toString(8)}; it must be 0600 or tighter)\` };" '  void 0;'
run "A2 a symlinked key file is followed" "$L" \
  '  try { st = fs.lstatSync(file); } catch (/** @type {any} */ err) {' '  try { st = fs.statSync(file); } catch (/** @type {any} */ err) {'
run "A3 the oauth beta flag is kept" "$L" \
  "    const kept = out['anthropic-beta'].split(',').map((s) => s.trim()).filter((s) => s && !/^oauth-/i.test(s));" \
  "    const kept = out['anthropic-beta'].split(',').map((s) => s.trim()).filter((s) => s);"
run "A4 Authorization and cookies go to the API" "$L" \
  "const FORWARD = ['content-type', 'content-encoding', 'accept', 'anthropic-version', 'anthropic-beta', 'user-agent'];" \
  "const FORWARD = ['content-type', 'content-encoding', 'accept', 'anthropic-version', 'anthropic-beta', 'user-agent', 'authorization', 'cookie'];"
run "A5 only a 5xx is an API failure" "$L" \
  '  return status === 401 || status === 403 || status === 429 || status >= 500;' '  return status >= 500;'
run "A6 a stream's output tokens are not read" "$L" \
  "      else if (ev?.type === 'message_delta') this._take(ev.usage, { input: false });" "      else if (ev?.type === 'message_delta') void 0;"
run "A7 any POST path goes on the key" "$L" \
  "  return method === 'POST' && /^\\/v1\\/messages(\\/count_tokens)?(\\?|\$)/.test(String(url || ''));" "  return method === 'POST';"
run "A8 on without overflow.enabled" "$L" \
  "  const enabled = !!(o && typeof o === 'object' && o.enabled === true);" '  const enabled = !!o;'
run "A11 no default key file" "$L" \
  "  const keyFile = enabled ? (named || defaultKeyFile || defaultOverflowKeyFile()) : null;" '  const keyFile = enabled ? named : null;'
run "A9 today never rolls over" "$L" \
  "    if (d !== this.day) { this.day = d; this.today = { pool: zero(), api: zero() }; }" '    if (d !== this.day) { this.day = d; }'
run "A10 a key with whitespace inside is used" "$L" \
  "  if (!/^[\\x21-\\x7e]+\$/.test(key)) return { ok: false, why: \`overflow.keyFile \${file} does not hold one key (whitespace or non-ASCII inside it)\` };" '  void 0;'

echo "---"
echo "mutants: $total, red: $red, survived or skipped: $bad"
[ "$bad" = 0 ] && [ "$red" = "$total" ] && echo "ALL RED" || { echo "PERTURB FAIL"; exit 1; }
