#!/bin/sh
# Perturbation harness for the API-key overflow (src/api-overflow.js, src/api-prices.js and the hook points in src/server.js).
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
T="test/api-overflow.test.js test/api-overflow-proxy.test.js test/api-prices.test.js"
S=src/server.js; L=src/api-overflow.js; P=src/api-prices.js; A=src/account-manager.js
OUT=$(mktemp); trap 'rm -f "$OUT"; git checkout -q -- "$S" "$L" "$P" "$A"' EXIT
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
  '  if (!direct && liveSeatsFor(am, ctx.model, ctx.advisorModel, ctx.longLimited, p.includeCapped) > 0) return false;' '  void 0;'
run "M2 a seat that answered a long retry-after counts as live" "$S" \
  '    if (notLive?.has(a)) continue;' '    void 0;'
run "M2b the long retry-after is not recorded" "$S" \
  '      if (retryAfter > RATE_LIMIT_ABSORB_MAX_SECONDS) (ctx.longLimited ||= new Set()).add(account);' '      void 0;'
run "M3 no overflow at the dry-pool point" "$S" \
  '    if (await maybeApiOverflow(req, res, body, ctx, accountManager)) return;' '    void 0;'
run "M4 no overflow after a seat's long 429" "$S" \
  '      if (await maybeApiOverflow(req, res, body, ctx, accountManager)) return;' '      void 0;'
run "M5 an API failure is relayed" "$S" \
  '  if (failure || (errText == null && (r.status === 400 || r.status === 402 || r.status === 422 || r.status === 429))) {' '  if (false) {'
run "M6 a redirect is followed" "$S" \
  "    r = await fetch(target, { method: 'POST', headers: overflowHeaders(req.headers, key, { decoded, bearer: base != null }), body: /** @type {any} */ (body), signal: ctx.signal, redirect: 'error' });" \
  "    r = await fetch(target, { method: 'POST', headers: overflowHeaders(req.headers, key, { decoded, bearer: base != null }), body: /** @type {any} */ (body), signal: ctx.signal, redirect: 'follow' });"
run "M7 an API answer is counted as pool" "$S" \
  "          if (ctx.apiBilled) routeStats.record('api', ctx.tokens, ctx.model ?? null, { client, reason: ctx.apiReason });" "          if (ctx.apiBilled) routeStats.record('pool', ctx.tokens, ctx.model ?? null);"
run "M8 the client opt-in is ignored" "$S" \
  '  if (!isOverflowPath(req.method, req.url) || !overflowAllowsClient(p, ctx.client) || !overflowAllowsModel(p, ctx.model)) return false;' '  if (!isOverflowPath(req.method, req.url) || !overflowAllowsModel(p, ctx.model)) return false;'
run "M9 the stand-in before the API" "$S" \
  '    if (await maybeApiOverflow(req, res, body, ctx, accountManager)) return;' '    if (await maybeFailover(req, res, body, ctx, accountManager, { immediate: true }) || await maybeApiOverflow(req, res, body, ctx, accountManager)) return;'
run "A1 a key file others can read is used" "$L" \
  "    if ((st.mode & 0o077) !== 0) return { ok: false, why: \`overflow.keyFile \${file} is readable by others (mode \${(st.mode & 0o777).toString(8)}; it must be 0600 or tighter)\` };" '  void 0;'
run "A2 a symlinked key file is followed" "$L" \
  '  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); } catch (/** @type {any} */ err) {' '  try { fd = fs.openSync(file, fs.constants.O_RDONLY); } catch (/** @type {any} */ err) {'
run "A3 the oauth beta flag is kept" "$L" \
  "    const kept = out['anthropic-beta'].split(',').map((s) => s.trim()).filter((s) => s && !/^oauth-/i.test(s));" \
  "    const kept = out['anthropic-beta'].split(',').map((s) => s.trim()).filter((s) => s);"
run "A4 Authorization and cookies go to the API" "$L" \
  "const FORWARD = ['content-type', 'content-encoding', 'accept', 'anthropic-version', 'anthropic-beta', 'user-agent'];" \
  "const FORWARD = ['content-type', 'content-encoding', 'accept', 'anthropic-version', 'anthropic-beta', 'user-agent', 'authorization', 'cookie'];"
run "A5 only a 5xx is an API failure" "$L" \
  '  return status === 401 || status === 402 || status === 403 || status === 429 || status >= 500;' '  return status >= 500;'
run "A6 a stream's output tokens are not read" "$L" \
  "      else if (ev?.type === 'message_delta') this._take(ev.usage, { input: false });" "      else if (ev?.type === 'message_delta') void 0;"
run "A7 any POST path goes on the key" "$L" \
  "  return method === 'POST' && /^\\/v1\\/messages(\\/count_tokens)?(\\?|\$)/.test(String(url || ''));" "  return method === 'POST';"
run "A8 on without overflow.enabled" "$L" \
  "  const asked = !!(o && typeof o === 'object' && o.enabled === true);" '  const asked = !!o;'
run "A11 no default key file" "$L" \
  "  const keyFile = enabled ? (named || defaultKeyFile || defaultOverflowKeyFile()) : null;" '  const keyFile = enabled ? named : null;'
run "A9 today never rolls over" "$L" \
  "    if (d !== this.day) { this.day = d; this.today = { pool: zero(), api: zero() }; this.todayModels = {}; this.todayReasons = reasons(); this.todayClients = byName(); }" '    if (d !== this.day) { this.day = d; }'
run "A10 a key with whitespace inside is used" "$L" \
  "  if (!/^[\\x21-\\x7e]+\$/.test(key)) return { ok: false, why: \`overflow.keyFile \${file} does not hold one key (whitespace or non-ASCII inside it)\` };" '  void 0;'

run "B1 a 402 is not read as out of credit" "$L" \
  "  if (status === 402) return { kind: 'credit' };" '  void 0;'
run "B2 a 400 naming the credit balance is relayed" "$L" \
  "  if (status === 400 && namesCredit(bodyText)) return { kind: 'credit' };" '  void 0;'
run "B3 a buffered 400 is not relayed to the client" "$S" \
  '      if (!clientGone(res)) res.write(errText);' '      void 0;'
run "E1 a decoded body keeps its content-encoding (module)" "$L" \
  "  if (decoded) delete out['content-encoding'];" '  void 0;'
run "E2 a decoded body keeps its content-encoding (proxy)" "$S" \
  '    const decoded = (!!ctx.familyDropEncoding || !!ctx.overflowRewritten) && plainJsonBody(body);' '    const decoded = !!ctx.overflowRewritten && plainJsonBody(body);'
run "C1 the daily cap is not checked" "$S" \
  '  if (p.dailyUsdCap != null && st && st.todayApiUsd() >= p.dailyUsdCap) {' '  if (false) {'
run "C2 the cap line is written on every request" "$S" \
  '    if (st.cappedLoggedDay !== st.day) {' '    if (true) {'
run "C3 no warning when the cap is unset" "$S" \
  '  if (p.enabled && p.dailyUsdCap == null) {' '  if (false) {'
run "C4 API answers are not priced" "$L" \
  "    const usd = route === 'api' ? usdFor(model, usage) : 0;" '    const usd = 0;'
run "C5 /quota never says capped" "$L" \
  '      capped: cap != null && this.today.api.usd >= cap,' '      capped: false,'
run "K1 an operator-capped seat is a wall" "$S" \
  '    else if (!capsAreWalls && OPERATOR_CAP_REASONS.has(why)' '    else if (false'
run "K2 overflow.includeCapped is ignored" "$S" \
  '  if (!direct && liveSeatsFor(am, ctx.model, ctx.advisorModel, ctx.longLimited, p.includeCapped) > 0) return false;' '  if (!direct && liveSeatsFor(am, ctx.model, ctx.advisorModel, ctx.longLimited, false) > 0) return false;'
run "D1 overflow.models is ignored" "$L" \
  '  if (policy.models == null) return true;' '  return true;'
run "D2 no per-model counts" "$L" \
  '      buckets.push(this.sinceModels[id] ||= zero(), this.todayModels[id] ||= zero());' '      void 0;'
run "L1 refusals are logged on every request" "$L" \
  '    if (key === this._lastLogKey && now - this._lastLogAt < LOG_REPEAT_MS) return false;' '    void 0;'
run "P1 cache reads are free" "$P" \
  '  return (n(usage.input_tokens) * i + n(usage.output_tokens) * o + n(usage.cache_creation_input_tokens) * w + n(usage.cache_read_input_tokens) * r) / 1e6;' \
  '  return (n(usage.input_tokens) * i + n(usage.output_tokens) * o + n(usage.cache_creation_input_tokens) * w) / 1e6;'
run "P2 a context tag hides the model" "$P" \
  "  const id = typeof model === 'string' ? model.replace(/\\[[^\\]]*\\]\$/, '').trim() : '';" "  const id = typeof model === 'string' ? model.trim() : '';"
run "P3 an unlisted family member is priced as the dearest of all" "$P" \
  '  if (fam) return dearest(Object.entries(API_PRICES).filter(([k]) => k.startsWith(fam)).map(([, r]) => r));' '  void 0;'

run "B1a a capped seat whose quota is spent counts as live (round 2 B1)" "$S" \
  '      && am.unavailableReason(a, model || null, advisorModel || null, { ignoreCap: true }) == null) live++;' '      ) live++;'
run "B1b ignoreCap does not set the cap aside" "$A" \
  '    const cap = ignoreCap ? null : this.capExceeded(account, model);' '    const cap = this.capExceeded(account, model);'
run "B1c ignoreCap keeps the advisor family cap" "$A" \
  '      const advisorCap = ignoreCap ? null : this._familyCapExceeded(account, advisorModel);' '      const advisorCap = this._familyCapExceeded(account, advisorModel);'
run "B2a an API answer counts only when delivered (round 2 B2)" "$S" \
  "          if (ctx.apiBilled) routeStats.record('api', ctx.tokens, ctx.model ?? null, { client, reason: ctx.apiReason });" "          if (ctx.apiBilled && ctx.delivered) routeStats.record('api', ctx.tokens, ctx.model ?? null, { client, reason: ctx.apiReason });"
run "B2b a stream that fails or is dropped mid-read is not settled" "$S" \
  '    settleUsage(); // a 2xx cut midway, or dropped by the client (the request signal), was billed too' '    void 0;'
run "B2c unknown usage counts 0" "$S" \
  '      u.input_tokens = estimateInputTokens(body?.length ?? 0);' '      void 0;'

run "F1 overflow.baseUrl is ignored" "$S" \
  '  const target = `${ctx.overflowOrigin || base || API_ORIGIN}${req.url}`;' '  const target = `${ctx.overflowOrigin || API_ORIGIN}${req.url}`;'
run "F2 a gateway gets x-api-key, not a Bearer token" "$S" \
  "    r = await fetch(target, { method: 'POST', headers: overflowHeaders(req.headers, key, { decoded, bearer: base != null }), body: /** @type {any} */ (body), signal: ctx.signal, redirect: 'error' });" \
  "    r = await fetch(target, { method: 'POST', headers: overflowHeaders(req.headers, key, { decoded, bearer: false }), body: /** @type {any} */ (body), signal: ctx.signal, redirect: 'error' });"
run "F3 an unusable baseUrl leaves the overflow on" "$L" \
  '  const enabled = asked && !base.error;' '  const enabled = asked;'
run "F4 the trailing slash is kept" "$L" \
  "  return { url: (u.origin + u.pathname).replace(/\/+\$/, ''), error: null };" '  return { url: u.origin + u.pathname, error: null };'
run "F5 a baseUrl with credentials is taken" "$L" \
  "  if (u.username || u.password) return { url: null, error: 'must not carry credentials (the key comes from keyFile)' };" '  void 0;'
run "F6 a baseUrl with a query or fragment is taken" "$L" \
  "  if (u.search || u.hash || v.includes('?') || v.includes('#')) return { url: null, error: 'must have no query or fragment' };" '  void 0;'
run "G1 an unmapped model overflows" "$S" \
  '  if (sendModel == null) return false;' '  void 0;'
run "G2 Fable and Mythos can be mapped" "$L" \
  "  if (fam === 'fable' || fam === 'mythos') return null;" '  void 0;'
run "G3 the body keeps the requested model" "$S" \
  '    sendBody = Buffer.from(JSON.stringify({ ...msg, model: sendModel }));' '    void 0;'
run "G4 the [1m] tag is compared" "$L" \
  "  const id = model.replace(/\[[^\]]*\]\$/, '').trim();" '  const id = model;'
run "G5 globs are tried before exact ids" "$L" \
  "  return [...pairs.filter(([k]) => !k.includes('*')), ...pairs.filter(([k]) => k.includes('*'))];" '  return pairs;'
run "H1 a gateway budget refusal is relayed" "$L" \
  "  if ((status === 400 || status === 422 || status === 429) && namesBudget(bodyText)) return { kind: 'credit' };" '  void 0;'
run "H2 a 422 body is not read" "$S" \
  '  if (r.status === 400 || r.status === 402 || r.status === 422 || r.status === 429) errText = await readBounded(r, 64 * 1024, ctx.signal || AbortSignal.timeout(30_000)).catch(() => null);' \
  '  if (r.status === 400 || r.status === 402) errText = await readBounded(r, 64 * 1024, ctx.signal || AbortSignal.timeout(30_000)).catch(() => null);'
# round 3 B3: a request the client drops before the API's headers is counted; a refused connection is not
run "R1 a drop before the headers is not counted" "$S" \
  '    if (ctx.signal?.aborted) {' '    if (false) {'
run "R2 a refused connection is counted as a drop" "$S" \
  '    if (ctx.signal?.aborted) {' '    if (true) {'
run "R3 a drop before the headers is not billed" "$S" \
  "      ctx.route = 'api'; ctx.account = '(api overflow)'; ctx.apiBilled = true;" "      ctx.route = 'api'; ctx.account = '(api overflow)';"
run "R4 a drop before the headers counts no tokens" "$S" \
  '      ctx.onTokens?.({ input_tokens: estimateInputTokens(body?.length ?? 0) });' '      void 0;'
# round 3 B4: an advisor-capped seat is a cap, through the one shared list
run "R5 advisor-capped is not an operator cap" "$A" \
  "export const OPERATOR_CAP_REASONS = Object.freeze(new Set(['capped', 'spend-capped', 'advisor-capped']));" \
  "export const OPERATOR_CAP_REASONS = Object.freeze(new Set(['capped', 'spend-capped']));"
run "R6 liveSeatsFor keeps its own list" "$S" \
  '    else if (!capsAreWalls && OPERATOR_CAP_REASONS.has(why)' "    else if (!capsAreWalls && (why === 'capped' || why === 'spend-capped')"

# overflow.directClients
run "X1 a direct client is held to the wall" "$S" \
  '  if (!direct && liveSeatsFor(am, ctx.model, ctx.advisorModel, ctx.longLimited, p.includeCapped) > 0) return false;' \
  '  if (liveSeatsFor(am, ctx.model, ctx.advisorModel, ctx.longLimited, p.includeCapped) > 0) return false;'
run "X2 a direct non-2xx is relayed" "$S" \
  "  if (ctx.apiReason === 'direct' && (r.status < 200 || r.status >= 300)) {" '  if (false) {'
run "X3 the API is asked again at the wall" "$S" \
  '  if (!direct && ctx.apiRefused) { ctx.apiRefused = false; return false; }' '  void 0;'
run "X4 a drain does not stop a direct request" "$S" \
  '  if (direct && (am.draining || ctx.unknownPin)) return false;' '  void 0;'
run "X5 every answer is counted as a wall" "$S" \
  "  ctx.apiReason = direct ? 'direct' : 'wall';" "  ctx.apiReason = 'wall';"

# the day's totals across a restart
run "X6 an older stored day is restored as today" "$L" \
  '    if (saved?.day !== this.day) return;' '    void 0;'
run "X7 nothing is restored" "$L" \
  '    if (saved?.day !== this.day) return;' '    return;'
run "X8 the per-client totals are not restored" "$L" \
  '    for (const [name, b] of storedEntries(saved.clients)) this.todayClients[name] = b;' '    void 0;'

echo "---"
echo "mutants: $total, red: $red, survived or skipped: $bad"
[ "$bad" = 0 ] && [ "$red" = "$total" ] && echo "ALL RED" || { echo "PERTURB FAIL"; exit 1; }
