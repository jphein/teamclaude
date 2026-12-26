// CHECK forge-models (docs/CHECKS.md): the Forge lists every model the fleet can reach, and every listed
// model answers. Nightly. JP 2026-11-17 05:03 (via Sen): "Make sure the forge has comprehensive of all
// available models I notice some missing": the page listed 14 rows (2 dead) of 64 reachable.
//
// Listed = the gateway registry (`forge route show`), the host feed's stems and forge-direct.json (Claude
// seats, other local). Reachable is read from each provider's own catalog: the seat picker (through the
// proxy), Nebius /v1/models (free: Nebius bills inference per token, a list spends none; vault, only when
// already unlocked), running model units and containers, katana's ollama tags.
//   fail: a reachable model is unlisted; a probed one did not answer; the gateway still enables an Azure route
//   warn: a source could not be read (named), or a desktop host is asleep
// No paid call (the owner's order, 2026-12-26 09:28: "stop using azure completely and check to make sure we have nothing
// spending money after 0 credit"): nothing here touches Azure (no az login, no Foundry, no Azure Speech; a vendor
// probe to an Azure or Microsoft cloud host, or to an IP literal not configured local, is refused). A gateway route
// is answer-probed only when its provider is in the config's probeProviders (default: local, the fleet's own hosts); a
// paid provider still on credit may be listed there with `one: true`, which probes its first enabled model once, with
// no retry. Every other route is listed as "not probed (paid)", never counted dead. A paid call (that one gateway
// probe, or a vendor probe with a body) is allowed once per provider and host per run, one count across both paths;
// a GET probe is a free authenticated list. Claude probes run with a scrubbed environment through the seat proxy
// only, and the proxy's own per-client counter must rise by one per probe (proof they went through the seats).
// Only fixed words reach the CHECK line and direct.json (r1.2): never a provider's or a tool's text.
//
// Inputs (tests): CHECK_FM_INPUTS=<json> replaces collect(); CHECK_FM_URLS=<json> points the HTTP reads at
// a test server; CHECK_FM_PLAN (the plan data dir), CHECK_FM_OUT, CHECK_FM_NOW_MS, CHECK_FM_CONFIG,
// CHECK_FM_PACE_MS (probe spacing), CHECK_FM_HOME, CHECK_FM_CREDITS_GONE_AFTER_STAT=1 (the credit line is removed
// between its stat and its read).
import { readFileSync, writeFileSync, renameSync, existsSync, lstatSync, statSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { connect } from 'node:net';
import { join, dirname, sep } from 'node:path';
import { homedir, userInfo } from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const HOME = process.env.CHECK_FM_HOME || homedir();
const CFG_PATH = process.env.CHECK_FM_CONFIG || join(HERE, 'forge-direct.json');
const CFG = JSON.parse(readFileSync(CFG_PATH, 'utf8'));
const PLAN = process.env.CHECK_FM_PLAN || join(HOME, 'srv/plan.realm.watch/data/forge');
const URLS = { nebius: 'https://api.tokenfactory.nebius.com/v1/models', katana: 'http://katana:11434/api/tags',
  status: 'http://127.0.0.1:3456/teamclaude/status', quota: 'http://127.0.0.1:3456/teamclaude/quota', ...(process.env.CHECK_FM_URLS ? JSON.parse(process.env.CHECK_FM_URLS) : {}) };
const PACE = Number(process.env.CHECK_FM_PACE_MS ?? 3500);
// The forge-probe key allows one request at a time (max_parallel_requests 1): a slow call ahead of a probe holds
// the slot and the probe is answered 429. On 2026-12-01 one held it about 90 s (ubox0 LiteLLM log 21:10–21:11Z),
// so a rate_limited answer is waited out: three more tries, RATE_WAIT, 2x and 3x apart (2 min in all by default).
const RATE_WAIT = Number(process.env.CHECK_FM_RATE_WAIT_MS ?? 20_000);
// An acceptance (row 1d742c98) runs at most this long, so no red becomes a standing exception nobody revisits.
const ACCEPT_MAX_MS = 31 * 24 * 3600_000;
const FEED_STALE_MS = 15 * 60_000;
const MODEL_UNIT = /(llama|ollama|wyoming|piper|whisper|vllm|sglang|embed|kokoro|parakeet|wakeword|scribe|qwen|donkey|tts|asr)/i;
const NOT_A_MODEL = /^(teamclaude-|realm-|forge-|palace|mempalace)/;
const CLAUDE_RE = /claude|anthropic/i;
// the only words a probe error may carry onto the line or the page
const GATEWAY_ERRORS = new Set(['auth', 'rate_limited', 'not_found', 'bad_request', 'upstream', 'timeout_or_unreachable', 'probe key missing',
  'gateway registry unreadable', 'not registered', 'gateway host unreachable']);
// a probe failure worth one retry: the gateway's transient classes, or an answer it did not classify (no JSON,
// unknown words); every other class it names is a definite answer (auth, not_found, bad_request, budget_exceeded, …)
const TRANSIENT = (e) => e === 'upstream' || e === 'timeout_or_unreachable' || (!GATEWAY_ERRORS.has(e) && e !== 'budget_exceeded');
// A provider-supplied id reaches the line or the page only when it looks like a model id: plain
// segments, no run of 20+ letters/digits (a key shape), no credential words (xreview #89 r2.3).
export function safeId(s) {
  const v = String(s ?? '');
  return /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/.test(v) && !/[A-Za-z0-9+]{20,}/.test(v) && !/(bearer|sk-|key|token|secret|password)/i.test(v) ? v : '(unrecognized id)';
}

// A registry row's disabled_reason is a CODE from this fixed vocabulary, compared exactly (the lead's
// ruling on #102, comment 7149024330). The CHECK line prints no free text from the registry, so there is
// no sanitizer to get wrong: it prints the model id and the code, and anything outside the vocabulary
// prints "reason not shown" while still accounting for the model. A human note, if wanted, goes in a
// field this check never reads.
// awaiting-key (row 1d742c98): forge-gateway #47 ships a provider off until its vault item exists.
export const REASON_CODES = Object.freeze(['no-published-price', 'upstream-deprecated', 'cost', 'quality', 'duplicate', 'policy', 'awaiting-key', 'other']);
const REASON_CODE_SET = new Set(REASON_CODES);
// An ACCEPTED red's code (config `accepted`) is from the registry vocabulary or `left-catalog` (Sen 14:2x 2026-12-22):
// an id gone from its provider's catalog, accepted by name with the date it left (`left`) and `until` as its review.
// The registry's own vocabulary above is unchanged (forge-gateway's registry mirrors it).
const ACCEPT_CODE_SET = new Set([...REASON_CODES, 'left-catalog']);
/** @param {unknown} s @returns {number|null} UTC midnight of a real calendar date written YYYY-MM-DD, else null */
function calendarDay(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const t = Date.parse(`${s}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s ? t : null;
}
/** @param {unknown} s @returns {string} the code itself, or "reason not shown" */
export function reasonCode(s) {
  return typeof s === 'string' && REASON_CODE_SET.has(s) ? s : 'reason not shown';
}

/**
 * A date-time with a zone (`YYYY-MM-DDTHH:MM[:SS](Z|±HH:MM)`) as epoch ms, or null. Every calendar field is
 * checked by round trip, not left to Date.parse, which rolls 2026-11-31 over to December 1 (lead ruling on
 * #119 round 1). Offsets run to ±14:00, the widest real ones.
 * @param {unknown} s @returns {number|null}
 */
export function strictInstant(s) {
  const m = typeof s === 'string' && /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?(?:Z|([+-])(\d{2}):(\d{2}))$/.exec(s);
  if (!m) return null;
  const [y, mo, d, h, mi, se] = m.slice(1, 7).map((v) => Number(v ?? 0)), oh = Number(m[8] ?? 0), om = Number(m[9] ?? 0);
  if (h > 23 || mi > 59 || se > 59 || oh > 14 || om > 59 || (oh === 14 && om > 0)) return null;
  const local = new Date(Date.UTC(y, mo - 1, d, h, mi, se));
  if (local.getUTCFullYear() !== y || local.getUTCMonth() !== mo - 1 || local.getUTCDate() !== d) return null;
  return local.getTime() - (m[7] === '-' ? -1 : 1) * (oh * 60 + om) * 60_000;
}

// a vault item name for the line and the page: names are written by people, so only plain ones pass
// (r1.5) Not a guarantee against a secret typed into a name, but a credential's usual shapes are refused: a long
// run, a known key prefix, or a 16+ character word mixing letters and digits.
export function safeName(s) {
  const v = String(s ?? '').trim();
  if (!/^[A-Za-z0-9 ._:()\/@,'-]{1,90}$/.test(v) || /[A-Za-z0-9+]{24,}/.test(v)) return '(unrecognized name)';
  if (/(^|[^A-Za-z0-9])(sk|pk|rk|nvapi|gsk|hf|r8|fal|xai|ghp|gho|ghs|glpat|xox[abpr]|AIza)[-_]?[A-Za-z0-9]{8,}/i.test(v)) return '(unrecognized name)';
  if (v.split(/[ ._:()\/@,'-]+/).some((w) => w.length >= 16 && /[0-9]/.test(w) && /[A-Za-z]/.test(w))) return '(unrecognized name)';
  return v;
}
// (r1.4, r2.2) vendorScan patterns are a restricted language: literals, classes, anchors and alternation, with NO
// quantifier at all (+ * { ?), so the matcher has no loop: alternation can still multiply paths, but only up to a
// fixed bound set by the 40-character cap, per position of a 200-character name. Each must compile on its own; a bad
// one makes the whole config "bad", never a hang or a crash.
export function scanPatterns(list) {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const p of list) {
    if (typeof p !== 'string' || !/^[A-Za-z0-9 ._^$()|\[\]\\-]{1,40}$/.test(p) || /\\[^bB.\-()]/.test(p)) return null;
    try { out.push(new RegExp(p, 'i')); } catch { return null; }
  }
  return out;
}
// (Sen 2026-12-17) identifiers kept in a vault password field are not credentials: forge-gateway's palace federation
// ids (deploy/palace-ids.sh), the shapes its check-env.sh checks. collect reads each item's value against these and
// keeps only the shape's NAME; judge accounts an item as an identifier only when vendorScan.identifiers lists its name
// with that shape. A shape alone exempts nothing, and a listed name holding anything else still fails.
export const ID_SHAPES = Object.freeze({
  'anthropic-federation-rule': /^fdrl_[A-Za-z0-9]{8,64}$/,
  'anthropic-service-account': /^svac_[A-Za-z0-9]{8,64}$/,
  'anthropic-workspace': /^wrkspc_[A-Za-z0-9]{8,64}$/,
  // a UUID cannot be told from a UUID-format key by its shape: the residual is in docs/CHECKS.md (xreview r1 #1)
  uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
});
export function idShapeOf(v) {
  if (typeof v !== 'string' || v.length > 80) return null;
  return Object.keys(ID_SHAPES).find((k) => ID_SHAPES[k].test(v)) ?? null;
}
const VENDOR_ERRORS = /^(http [0-9]{1,3}|bad answer|no answer|key not read|bad probe spec|vault locked|accepts a bad key|azure off|second paid call)$/;
// Azure is off (2026-12-26): a host under any of these Azure or Microsoft cloud suffixes is refused (#231 r1 B1). The host
// is normalised first: WHATWG URL parsing lowercases it, maps IDN to punycode and fullwidth forms to ASCII and decodes
// %2e; then trailing dots go (a fully qualified name's root dot, which TLS accepts). It is a string test with no DNS
// step, so a custom domain CNAMEd to Azure is not seen (docs/CHECKS.md).
const AZURE_SUFFIXES = ['azure.com', 'azure.net', 'azure.us', 'azure.cn', 'microsoft.com', 'microsoftonline.com', 'windows.net', 'azure-api.net',
  'azureedge.net', 'azurewebsites.net', 'azurefd.net', 'cloudapp.net', 'trafficmanager.net', 'azurecontainerapps.io', 'msappproxy.net',
  'microsofttranslator.com'];
export const normHost = (h) => String(h ?? '').toLowerCase().replace(/\.+$/, '');
const azureName = (h) => { const x = normHost(h); return AZURE_SUFFIXES.some((d) => x === d || x.endsWith(`.${d}`)); };
export function azureHost(url) { try { return azureName(new URL(url).hostname); } catch { return false; } }
// an address literal (IPv4 as WHATWG prints it, after it reads hex, octal and single-number forms; or [IPv6])
const ipLiteral = (h) => /^[0-9]{1,3}(\.[0-9]{1,3}){3}$/.test(h) || /^\[[0-9a-f:.]+\]$/i.test(h);
// loopback, RFC 1918, link-local, or an IPv6 loopback, ULA or link-local address
function privateIp(h) {
  if (h.startsWith('[')) { const v = h.slice(1, -1).toLowerCase(); return v === '::1' || /^f[cd][0-9a-f]{0,2}:/.test(v) || /^fe[89ab][0-9a-f]?:/.test(v); }
  const [a, b] = h.split('.').map(Number);
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}
// an Azure route on the gateway: a provider that names Azure, Foundry or Microsoft, or a LiteLLM azure/ or azure_ai/ upstream
// (a model id like nebius/microsoft/Phi-4 on another provider is not one)
export function azureRoute(m) { return /azure|foundry|microsoft/i.test(String(m?.provider ?? '')) || /^azure(_ai)?\//i.test(String(m?.upstream ?? '')); }
// One paid call per provider per run, across the gateway and the vendors (#231 r1 B2). A call holds keys: the provider
// id, normalised, and for a vendor the probe's host (with its port). It is sent only when none of its keys is taken.
export const paidKey = (x) => String(x ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
function paidCap() {
  const used = new Set();
  return (keys) => { if (keys.some((k) => used.has(k))) return false; for (const k of keys) used.add(k); return true; };
}
// a vendor probe from the repo's config: https only, a plain header name, a known scheme, a fixed shape to expect,
// a vault key (the only credential), never an Azure host, and an IP literal only when it is private and set `local: true`
export function vendorSpec(p) {
  let u;
  try { u = new URL(p?.url); } catch { return null; }
  const testHttp = !!process.env.CHECK_FM_URLS && u.protocol === 'http:' && u.hostname === '127.0.0.1';   // the tests' local server only
  const host = normHost(u.hostname);
  if ((u.protocol !== 'https:' && !testHttp) || u.username || u.password || azureName(host)) return null;
  if (ipLiteral(host) ? !(testHttp || (p.local === true && privateIp(host))) : p.local === true) return null;
  if (!/^[A-Za-z][A-Za-z0-9-]{0,39}$/.test(p.header || '') || !['', 'Bearer ', 'Key '].includes(p.scheme ?? '')) return null;
  if (!/^(array|[a-z_]{1,20})$/.test(p.expect || '')) return null;
  if (p.body !== undefined && (typeof p.body !== 'object' || p.body === null)) return null;
  if ((p.auth ?? 'vault') !== 'vault') return null;
  return { url: u.href, host: host + (u.port ? `:${u.port}` : ''), header: p.header, scheme: p.scheme ?? '', expect: p.expect, allowEmpty: p.allowEmpty === true, body: p.body };
}
// Which gateway providers get answer-probes (2026-12-26: no paid call). Config `probeProviders`: {<provider>: {why, one}};
// `one: true` probes only the first enabled model by name, once, no retry (a paid provider still on credit). No Azure,
// Foundry or Microsoft provider can be listed.
// Absent = local only. A bad entry probes nothing and is named as a config error (fail).
export function probePolicy(cfg) {
  const raw = cfg?.probeProviders === undefined ? { local: { why: "the fleet's own hosts", one: false } } : cfg.probeProviders;
  const map = new Map(), bad = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { map, bad: ['probeProviders'] };
  for (const [prov, x] of Object.entries(raw)) {
    if (!/^[a-z0-9][a-z0-9-]{0,19}$/.test(prov) || azureRoute({ provider: prov }) || CLAUDE_RE.test(prov) || !x || typeof x !== 'object'
      || typeof x.why !== 'string' || !x.why.trim() || (x.one !== undefined && typeof x.one !== 'boolean')) { bad.push(`probeProviders.${safeId(prov)}`); continue; }
    map.set(prov, { one: x.one === true });
  }
  return { map, bad };
}
async function vendorProbe(spec, key) {
  const h = { [spec.header]: spec.scheme + key, 'User-Agent': 'forge-models', Accept: 'application/json' };
  if (spec.body) h['Content-Type'] = 'application/json';
  const r = await get(spec.url, h, 30_000, spec.body ? 'POST' : 'GET', spec.body ? JSON.stringify(spec.body) : undefined);
  if (r.status === 0) return { ok: false, error: 'no answer' };
  if (r.status !== 200) return { ok: false, error: `http ${r.status}` };
  const d = json(r.body.toString());
  const x = spec.expect === 'array' ? d : d?.[spec.expect];
  const shaped = Array.isArray(x) && (spec.allowEmpty || x.length > 0);   // every configured shape is an array (r1.3)
  return { ok: shaped, error: shaped ? null : 'bad answer' };
}
// (r1.3, r2.1) the instrument proves itself each night: the same request with a WELL-FORMED WRONG credential (the
// real one, its last characters shifted within their class) must be refused as unauthenticated (401/403), or a 200
// below could come from an endpoint that answers any key of the right shape. It goes only where the real key goes,
// and a refusal happens before any work, so it costs nothing. Measured 2026-11-17: all eight vendors 401/403.
export function wrongKey(k) {
  const n = Math.min(8, Math.floor(k.length / 2));
  const shift = (c) => /[0-9]/.test(c) ? String((+c + 1) % 10) : /[a-z]/.test(c) ? String.fromCharCode((c.charCodeAt(0) - 97 + 1) % 26 + 97)
    : /[A-Z]/.test(c) ? String.fromCharCode((c.charCodeAt(0) - 65 + 1) % 26 + 65) : c;
  return k.slice(0, k.length - n) + [...k.slice(k.length - n)].map(shift).join('');
}
// 'refused' (the instrument is proven), 'no answer' (nothing came back: a reset or timeout proves nothing either
// way, 2026-11-17 11:59 Azure reset TLS mid-run and the row read "accepts a bad key"), or 'accepted' (any status
// but 401/403, a 400 for a malformed key included: format checking is not authentication, r2.1)
async function wrongKeyVerdict(spec, key) {
  const bad = wrongKey(key);
  if (bad === key) return 'accepted';   // nothing to shift: no control, so no proof
  const h = { [spec.header]: spec.scheme + bad, 'User-Agent': 'forge-models', Accept: 'application/json' };
  if (spec.body) h['Content-Type'] = 'application/json';
  const send = () => get(spec.url, h, 30_000, spec.body ? 'POST' : 'GET', spec.body ? JSON.stringify(spec.body) : undefined);
  let r = await send();
  if (r.status === 0 && !spec.body) { await sleep(PACE); r = await send(); }   // a GET control gets the probe's one retry; a POST never
  return r.status === 401 || r.status === 403 ? 'refused' : r.status === 0 ? 'no answer' : 'accepted';
}
// one probe: the control first, then the real key; a GET (free, read only) gets one retry, a POST never (r1.2)
async function probeVendor(spec, key) {
  const control = await wrongKeyVerdict(spec, key);
  if (control === 'no answer') return { ok: false, error: 'no answer' };
  if (control !== 'refused') return { ok: false, error: 'accepts a bad key' };
  let res = await vendorProbe(spec, key);
  if (!res.ok && !spec.body) { await sleep(PACE); res = await vendorProbe(spec, key); }
  return res;
}
const hostOf = (uri) => { try { return new URL(/^[a-z]+:\/\//i.test(uri) ? uri : `https://${uri}`).hostname.toLowerCase(); } catch { return ''; } };

// a child's environment: no proxy, no alternate Claude provider, no API key from the caller's shell,
// and nothing a calling Claude session or interactive shell lends it (CLAUDE_*, the CA trust), so a
// run by hand sees what the timer sees (2026-11-17: a hand run passed on the shell's CA, the timer failed)
function scrubbed() {
  const e = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(https?_proxy|all_proxy|no_proxy)$/i.test(k)) continue;
    if (/^(ANTHROPIC_|CLAUDE_|AWS_|AZURE_|VERTEX_|CLOUD_ML_|GOOGLE_)/.test(k)) continue;
    if (/^(NODE_|SSL_CERT_)/.test(k)) continue;   // CA trust, NODE_TLS_REJECT_UNAUTHORIZED, --require hooks (r1.1)
    e[k] = v;
  }
  return e;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 120_000, maxBuffer: 8 << 20, env: scrubbed(), input: '', ...opts });
const json = (s) => { try { return JSON.parse(s); } catch { return null; } };
async function get(url, headers = {}, ms = 20_000, method = 'GET', body) {
  try {
    const r = await fetch(url, { method, headers, body, redirect: 'error', signal: AbortSignal.timeout(ms) });
    return { status: r.status, body: Buffer.from(await r.arrayBuffer()) };
  } catch { return { status: 0, body: Buffer.alloc(0) }; }
}
// The vault is read only when it is ALREADY unlocked, and bw is told never to prompt (r1.3).
function vaultUnlocked() {
  const r = run('bw', ['status', '--nointeraction'], { timeout: 90_000, env: { ...scrubbed(), BW_NOINTERACTION: 'true' } });
  return r.status === 0 && json(r.stdout)?.status === 'unlocked';
}
function vault(item) {
  const r = run('bw', ['get', 'password', item, '--nointeraction'], { timeout: 90_000, env: { ...scrubbed(), BW_NOINTERACTION: 'true' } });   // bw can take ~30 s
  const v = (r.stdout || '').trim();
  return r.status === 0 && v && !/\s/.test(v) ? v : null;
}
// the check's own seat client key: a 0600 settings file whose proxy is the local forwarder (r1.7)
function seatSettings() {
  const f = join(HOME, '.config/teamclaude-client/forge-check.settings.json');
  try {
    const st = statSync(f);
    if (!st.isFile() || (st.mode & 0o077) !== 0) return null;
    const p = json(readFileSync(f, 'utf8'))?.env?.HTTPS_PROXY || '';
    return /^http:\/\/(tc-[0-9a-f]{48}):\1@127\.0\.0\.1:3456$/.test(p) ? f : null;
  } catch { return null; }
}
// the MITM CA the seat proxy presents: Claude Code trusts it only through NODE_EXTRA_CA_CERTS. It
// becomes a trust root for the child, so only a file this account owns and nobody else can replace (r1.2)
const SEAT_CA = join(HOME, '.config/teamclaude-ca.pem');
function seatCa() {
  const mine = (st) => st.uid === process.getuid() && (st.mode & 0o022) === 0;
  try {
    const d = lstatSync(dirname(SEAT_CA)), f = lstatSync(SEAT_CA);
    return d.isDirectory() && mine(d) && f.isFile() && mine(f) && f.size > 0 ? SEAT_CA : null;
  } catch { return null; }
}
const SEAT_SETUP = new Set(['seat client key missing', 'seat CA missing']);
const NO_SEAT = 'Claude models (the pool has no live seat)';
function seatCount() {   // forge-check's request counter at the proxy (null when unreadable)
  const r = run('curl', ['-q', '-s', '-f', '--noproxy', '*', '--max-time', '15', URLS.status], { timeout: 30_000 });
  const n = json(r.stdout)?.clients?.['forge-check']?.requests;
  return r.status === 0 && Number.isInteger(n) ? n : null;
}

// ---------- reads (each returns null when its source can't be read)
/**
 * The gateway registry as `forge route show --json` printed it, normalized for judge(), or null when
 * unreadable. Pure, so the collection boundary (the raw `disabled_reason` field) is tested directly
 * (xreview #102 round 1).
 * @param {number|null} status the command's exit status @param {any} reg its parsed stdout
 */
// The credit check that accounts for the gateway's Claude rows (row 93b5a22b): its status and when it ran.
// Fail-closed (#121 r1 #1): a missing file is null (no result); any other read failure (no permission, a
// directory, the file gone between the stat and the read) is status 'unreadable' with the error code, never a throw.
// Its time is the file's mtime: the line states only "at HH:MM", no date (#121 r1 #2). The timer behind it is
// /etc/systemd/system/forge-check-claude-credits.timer, OnCalendar=*-*-* 07:10 (daily), so 26 h is one run plus slack.
export function readCreditsCheck(path) {
  let st;
  try { st = statSync(path); } catch (e) {
    return e?.code === 'ENOENT' ? null : { status: 'unreadable', at: null, error: String(e?.code || 'error') };
  }
  // test input: the file is removed between the stat and the read (a deterministic stand-in for that race)
  if (process.env.CHECK_FM_CREDITS_GONE_AFTER_STAT === '1') rmSync(path, { force: true });
  try {
    const lines = readFileSync(path, 'utf8').trim().split('\n');
    const status = lines.length === 1 ? /^CHECK forge-claude-credits (ok|warn|fail) · /.exec(lines[0])?.[1] : null;
    return { status: status || 'unreadable', at: st.mtimeMs, ...(status ? {} : { error: 'malformed' }) };
  } catch (e) {
    // gone between the stat and the read: no result, as the stat's ENOENT is (#121 r2)
    return e?.code === 'ENOENT' ? null : { status: 'unreadable', at: null, error: String(e?.code || 'error') };
  }
}

export function registryRows(status, reg) {
  if (status !== 0 || !reg?.ok || !Array.isArray(reg.models)) return null;
  // Every row an object with a string name before any property is read; one malformed row makes the
  // whole registry unreadable (null), never a partial list (xreview #102 round 2).
  if (!reg.models.every((/** @type {any} */ m) => m !== null && typeof m === 'object' && !Array.isArray(m) && typeof m.name === 'string')) return null;
  return reg.models.map((/** @type {any} */ m) => ({ name: String(m.name), provider: String(m.provider), enabled: !!m.enabled, mode: m.mode || 'chat',
    upstream: String(m.upstream || ''), disabledReason: typeof m.disabled_reason === 'string' ? m.disabled_reason.trim() : '' }));
}

export async function collect() {
  const inp = {};
  // 1. the gateway registry, then one probe per enabled model whose provider costs nothing to call (probePolicy):
  // never Azure, never Claude through the gateway, never a paid provider not listed as on credit
  const show = run('forge', ['route', 'show', '--json'], { timeout: 60_000 });
  const reg = json(show.stdout);
  inp.registry = registryRows(show.status, reg);
  inp.gatewayProbes = {};
  const policy = probePolicy(CFG).map, takePaid = paidCap();   // one paid count for the whole run, gateway and vendors
  for (const m of (inp.registry || []).filter((x) => x.enabled).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (azureRoute(m)) { inp.gatewayProbes[m.name] = { ok: false, error: 'not probed: azure off' }; continue; }
    if (CLAUDE_RE.test(`${m.name} ${m.upstream}`)) { inp.gatewayProbes[m.name] = { ok: false, error: 'not probed: claude' }; continue; }
    const pol = policy.get(m.provider);
    if (!pol) { inp.gatewayProbes[m.name] = { ok: false, error: 'not probed: paid' }; continue; }
    if (pol.one && !takePaid([`p:${paidKey(m.provider)}`])) { inp.gatewayProbes[m.name] = { ok: false, error: 'not probed: one per provider' }; continue; }
    let p = null;
    // one retry: a single upstream error is not a dead model; rate_limited gets three, waited out (RATE_WAIT)
    // Each answer decides the next step (lead ruling on #119 round 1): rate_limited waits and tries again, up to
    // four attempts; a transient first failure (upstream, a timeout, or no recognisable answer) gets the one
    // retry; any other answer (auth, not_found, bad_request, budget, ...) is final, and so is any non-429
    // answer after a 429. A paid provider on credit (one: true) gets exactly one attempt: a retry after a timeout or an
    // upstream error can bill twice (#231 r1 B2).
    for (let i = 0, last = null; i < (pol.one ? 1 : 4); i++) {
      if (i) {
        if (last === 'rate_limited') await sleep(RATE_WAIT * i);
        else if (i === 1 && TRANSIENT(last)) await sleep(PACE * 3);
        else break;
      }
      p = json(run('forge', ['probe', m.name, '--who', 'forge-models', '--json'], { timeout: 90_000 }).stdout);
      await sleep(PACE);   // the forge-probe key allows 20 requests a minute
      if (p?.ok) break;
      // a non-429 after a 429 needs no break of its own: from the second attempt on, only rate_limited continues
      last = p?.error === 'rate_limited' ? 'rate_limited' : String(p?.error ?? 'no answer');
    }
    inp.gatewayProbes[m.name] = { ok: !!p?.ok, error: p?.ok ? null : (GATEWAY_ERRORS.has(p?.error) ? p.error : 'no answer') };
  }
  inp.creditsCheck = readCreditsCheck(join(HOME, '.local/state/checks/forge-claude-credits.line'));
  // 3. the host feed
  inp.feed = {};
  inp.feedAt = Date.now();   // judged at this time, not the run's end (a run can last 25 min)
  for (const stem of Object.keys(CFG.feedStems)) {
    const f = join(PLAN, 'hosts', `${stem}.json`);
    const d = existsSync(f) ? json(readFileSync(f, 'utf8')) : null;
    inp.feed[stem] = d && typeof d.state === 'string' && typeof d.ts === 'string' ? { state: d.state, ts: d.ts } : null;
  }
  // 4. Claude seats: the picker through the proxy, then one probe each with the check's own client key
  const pick = run('curl', ['-q', '-s', '-f', '--max-time', '30', '-x', 'http://127.0.0.1:3456', '--noproxy', '', '--cacert', join(HOME, '.config/teamclaude-ca.pem'),
    '-H', 'Authorization: Bearer placeholder', '-H', 'anthropic-beta: oauth-2025-04-20', 'https://api.anthropic.com/api/model_selector/code'], { timeout: 60_000 });
  const pj = json(pick.stdout);
  inp.claudeCatalog = pick.status === 0 && Array.isArray(pj?.model_selector_config) ? pj.model_selector_config.flatMap((c) => (Array.isArray(c?.models) ? c.models : []).map((m) => String(m?.id))) : null;
  inp.claudeProbes = {};
  const settings = seatSettings(), ca = seatCa();
  // With no live seat every probe fails, which says nothing about the models (the instrument cannot see).
  // Only an affirmative 0 skips them; an unreadable pool probes as before.
  const q = run('curl', ['-q', '-s', '-f', '--noproxy', '*', '--max-time', '15', URLS.quota], { timeout: 30_000 });
  const live = q.status === 0 ? json(q.stdout)?.live_seats : null;
  inp.liveSeats = Number.isInteger(live) ? live : null;
  for (const c of CFG.claude) {
    if (inp.liveSeats === 0) { inp.claudeProbes[c.id] = { ok: false, served: [], seen: false, error: 'no live seat' }; continue; }
    if (!settings || !ca) { inp.claudeProbes[c.id] = { ok: false, served: [], seen: false, error: settings ? 'seat CA missing' : 'seat client key missing' }; continue; }
    let d = null, seen = false;
    for (let i = 0; i < 2 && !(d && !d.is_error); i++) {   // one retry, as for the gateway
      if (i) await sleep(PACE * 3);
      // each invocation must itself show at the proxy under forge-check (r1.1/r2.1): a counter that
      // does not move across THIS call means this call went somewhere else
      const before = seatCount();
      d = json(run('claude', ['-p', '--settings', settings, '--setting-sources', '', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence',
        '--model', c.id, '--system-prompt', 'Answer with one word.', '--tools', '', '--output-format', 'json', 'Say ok.'], { timeout: 120_000, cwd: HOME, env: { ...scrubbed(), NODE_EXTRA_CA_CERTS: ca } }).stdout);
      const after = seatCount();
      seen = before !== null && after !== null && after > before;
    }
    const served = Object.keys(d?.modelUsage || {}).filter((k) => /^[a-z0-9.-]{1,60}$/.test(k));
    inp.claudeProbes[c.id] = { ok: !!d && !d.is_error, served, seen, error: d ? (d.is_error ? 'error' : null) : 'no answer' };
  }
  // 5. the Nebius catalog (a free list: Nebius bills inference per token), from the vault only when it is already unlocked
  const unlocked = vaultUnlocked();
  inp.nebius = null;
  const nk = unlocked ? vault(CFG.vault.nebius) : null;
  if (nk) {
    const r = await get(URLS.nebius, { Authorization: `Bearer ${nk}` });
    const d = r.status === 200 ? json(r.body.toString()) : null;
    if (Array.isArray(d?.data) && d.data.every((m) => typeof m?.id === 'string')) inp.nebius = d.data.map((m) => m.id);
  }
  // 7. AI vendors (JP 07:43, plan-chat 2414: "The forge is missing assembly ai?"): the vault's item NAMES
  // (only items holding a password; nothing else is kept), then one free authenticated call per vendor key
  inp.vaultItems = null;
  if (unlocked) {
    const r = run('bw', ['list', 'items', '--nointeraction'], { timeout: 120_000, maxBuffer: 64 << 20, env: { ...scrubbed(), BW_NOINTERACTION: 'true' } });
    const all = r.status === 0 ? json(r.stdout) : null;
    if (Array.isArray(all)) inp.vaultItems = all.filter((i) => i?.type === 1 && typeof i?.login?.password === 'string' && i.login.password.length > 0)
      .map((i) => ({ name: String(i.name ?? '').trim(), hosts: (Array.isArray(i.login.uris) ? i.login.uris : []).map((u) => hostOf(String(u?.uri ?? ''))).filter(Boolean),
        idShape: idShapeOf(i.login.password) }));   // the shape's name only; the value stays here
  }
  inp.vendorProbes = {};
  // an inference probe (a body) takes the run's paid count for its provider and its host; a GET list is free
  for (const v of CFG.vendors || []) {
    if (!v.probe) continue;
    if (azureHost(v.probe.url) || v.probe.auth === 'entra') { inp.vendorProbes[v.id] = { ok: false, error: 'azure off' }; continue; }
    const spec = vendorSpec(v.probe);
    if (!spec) { inp.vendorProbes[v.id] = { ok: false, error: 'bad probe spec' }; continue; }
    if (spec.body && !takePaid([`h:${spec.host}`, `p:${paidKey(v.provider ?? v.id)}`])) { inp.vendorProbes[v.id] = { ok: false, error: 'second paid call' }; continue; }
    if (!unlocked) { inp.vendorProbes[v.id] = { ok: false, error: 'vault locked' }; continue; }
    const k = vault(v.vault);
    if (!k) { inp.vendorProbes[v.id] = { ok: false, error: 'key not read' }; continue; }
    inp.vendorProbes[v.id] = await probeVendor(spec, k);
  }
  // 6. local: every scope must be read, or the unit list is unread (r1.5)
  const scopes = [run('systemctl', ['--user', 'list-units', '--type=service', '--state=running', '--no-legend', '--plain'], { timeout: 30_000 }),
    run('systemctl', ['list-units', '--type=service', '--state=running', '--no-legend', '--plain'], { timeout: 30_000 })];
  const dk = run('docker', ['ps', '--format', '{{.Names}}'], { timeout: 30_000 });
  inp.units = scopes.every((r) => r.status === 0) && dk.status === 0
    ? [...scopes.flatMap((r) => r.stdout.split('\n').map((l) => l.trim().split(/\s+/)[0]).filter(Boolean).map((u) => u.replace(/\.service$/, ''))), ...dk.stdout.split('\n').filter(Boolean)]
    : null;
  const kt = await get(URLS.katana, {}, 5_000);
  const kj = kt.status === 200 ? json(kt.body.toString()) : null;
  inp.katanaTags = Array.isArray(kj?.models) && kj.models.every((m) => typeof m?.name === 'string') ? kj.models.map((m) => m.name) : null;
  const health = CFG.local.find((l) => l.health)?.health;
  inp.embedHealth = health ? (await get(health, {}, 5_000)).status === 200 : false;
  inp.wake = await describe(CFG.local.find((l) => l.wyoming)?.wyoming);
  return inp;
}
function describe(port) {   // Wyoming describe → the wake word names, or null
  return new Promise((res) => {
    if (!port) return res(null);
    let done = false;
    // an absolute deadline and a size cap (r6.1): a peer trickling bytes resets an idle timeout forever
    const deadline = setTimeout(() => settle(null), 10_000);
    const settle = (v) => { if (!done) { done = true; clearTimeout(deadline); s.destroy(); res(v); } };
    const s = connect({ host: '127.0.0.1', port }, () => s.write('{"type": "describe"}\n'));
    let buf = '';
    s.setTimeout(5000, () => settle(null));
    s.on('error', () => settle(null));
    s.on('end', () => settle(null));     // an early EOF or a truncated answer is no answer (r4.2)
    s.on('close', () => settle(null));
    s.on('data', (d) => {
      buf += d;
      if (buf.length > 256 * 1024) return settle(null);
      const nl = buf.indexOf('\n'); if (nl < 0) return;
      const hdr = json(buf.slice(0, nl)); const need = hdr?.data_length || 0;
      if (buf.length - nl - 1 < need) return;
      // every nested entry is checked, and nothing here can throw out of the socket callback (r7.2)
      try {
        const data = need ? json(buf.slice(nl + 1, nl + 1 + need)) : hdr?.data;
        const wake = data?.wake;
        const ok = Array.isArray(wake) && wake.every((p) => p && typeof p === 'object' && Array.isArray(p.models)
          && p.models.every((m) => m && typeof m === 'object' && typeof m.name === 'string'));
        settle(ok ? wake.flatMap((p) => p.models.map((m) => m.name)) : null);
      } catch { settle(null); }
    });
  });
}

// ---------- the verdict (pure)
export function judge(cfg, inp, nowMs) {
  const unlisted = [], unreachable = [], unread = [], asleep = [];
  const azureOn = [], paidSkipped = new Map();   // Azure routes the gateway still enables (fail); paid routes not probed, per provider (noted)
  const badPolicy = probePolicy(cfg).bad;
  const reg = inp.registry;
  if (!reg) unread.push('gateway registry');
  const enabled = (reg || []).filter((m) => m.enabled);
  const upstreams = new Set(enabled.map((m) => m.upstream).filter(Boolean));
  // A registry row enabled:false with a disabled_reason states why its upstream stays unlisted (row
  // 1d742c98, ubox0-93 2026-11-24): it is accounted for, the line warns and quotes the reason. A
  // disabled row with no reason accounts for nothing: its upstream stays unlisted (fail).
  const disabledWhy = new Map((reg || []).filter((m) => !m.enabled && m.upstream && String(m.disabledReason ?? '').trim())
    .map((m) => [m.upstream, String(m.disabledReason).trim()]));
  const accounted = [];
  /** @param {string} upstream @param {string} label @returns {boolean} the upstream is listed or accounted for */
  const coveredOrAccounted = (upstream, label) => {
    if (upstreams.has(upstream)) return true;
    const why = disabledWhy.get(upstream);
    if (why == null) return false;
    accounted.push(`${label} (${reasonCode(why)})`);
    return true;
  };
  const asleepStems = new Set();
  for (const [stem, gw] of Object.entries(cfg.feedStems)) {
    const f = inp.feed?.[stem];
    const t = Date.parse(f?.ts || '');
    if (!f || !Number.isFinite(t) || (Number.isFinite(inp.feedAt) ? inp.feedAt : nowMs) - t > FEED_STALE_MS) { unread.push(`host feed ${stem}`); continue; }
    if (f.state === 'asleep') { asleep.push(stem); if (gw) asleepStems.add(gw); }
    else if (f.state === 'down' && !gw) unreachable.push(`${stem} (down)`);   // an LLM stem is judged by its gateway probe
  }
  // Claude rows on the gateway (provider anthropic, row 93b5a22b) are not probed: a probe spends the credit.
  // CHECK forge-claude-credits watches that credit; while its result is fresh (26 h, it runs daily) and not
  // failing, they are accounted to it. Any other provider with a Claude name still fails (Marketplace billing).
  const cc = inp.creditsCheck;
  const ccAge = cc && Number.isFinite(cc.at) ? nowMs - cc.at : null;
  // A file time up to one minute ahead of the run is clock skew between writers, not a future result.
  const ccWhy = !cc ? 'has no result'
    : !['ok', 'warn', 'fail'].includes(cc.status) || ccAge === null ? `result is unreadable (${safeId(cc.error || 'malformed')})`
    : cc.status === 'fail' ? 'fails' : ccAge < -60_000 ? 'result is dated in the future'
      : ccAge > 26 * 3_600_000 ? `result is ${Math.floor(ccAge / 3_600_000)} h old` : null;
  // Reds expected while a provider's key is stopped (Sen 11:2x 2026-12-22: money's Nebius STOP, the key paused until
  // forge-gateway #94's lifetime cap lands, Flow 6c693fa3): `expectedWhileStop: [{provider, errors, until, row, ref}]`.
  // A gateway probe of that provider's model failing with one of `errors` warns, each listed with row/ref and the date.
  // not_found is never expected (an id gone from the catalog is not explained by a stopped key), and `until` is at most
  // 31 days ahead, so an expectation cannot outlive the STOP unseen: past it the reds fail again and the line says so.
  // Every field must be valid or the row expects nothing and is a named config error (fail), as an acceptance is.
  const stops = [], badStops = [], lapsed = [], expectedStop = [];
  for (const [i, x] of (Array.isArray(cfg.expectedWhileStop) ? cfg.expectedWhileStop : []).entries()) {
    const t = strictInstant(x?.until);
    const errs = Array.isArray(x?.errors) ? x.errors : null;
    if (typeof x?.provider !== 'string' || !/^[a-z0-9][a-z0-9-]{0,19}$/.test(x.provider) || !errs || !errs.length
      || !errs.every((e) => typeof e === 'string' && GATEWAY_ERRORS.has(e) && e !== 'not_found')
      || t === null || t - nowMs > ACCEPT_MAX_MS || typeof x.row !== 'string' || !/^[0-9a-f]{8}$/.test(x.row)
      || typeof x.ref !== 'string' || !/^[a-z]{1,8}#[0-9]{1,6}$/.test(x.ref)) {
      badStops.push(`expectedWhileStop[${i}] (${typeof x?.provider === 'string' && /^[a-z0-9-]{1,20}$/.test(x.provider) ? x.provider : 'provider?'})`);
      continue;
    }
    const s = { provider: x.provider, errors: new Set(errs), t, day: x.until.slice(0, 10), tag: `${x.row}/${x.ref}`, hits: [] };
    if (nowMs >= t) lapsed.push(`${s.provider} (${s.tag}, ${s.day})`); else stops.push(s);
  }
  const creditCovered = [];
  for (const m of enabled) {
    const p = inp.gatewayProbes?.[m.name];
    // Azure is off (2026-12-26): an Azure route still enabled at the gateway can spend; it fails until the gateway turns it off
    if (azureRoute(m)) { azureOn.push(safeId(m.name)); continue; }
    if (p?.ok) continue;
    if (p?.error === 'not probed: paid' || p?.error === 'not probed: one per provider') {
      const k = safeId(m.provider); paidSkipped.set(k, (paidSkipped.get(k) || 0) + 1); continue;
    }
    if (asleepStems.has(m.name)) continue;   // a desktop asleep: warn above, not unreachable
    const st = p && stops.find((s) => s.provider === m.provider && s.errors.has(p.error));
    if (st) { st.hits.push(`${safeId(m.name)} (${p.error})`); continue; }
    if (m.provider === 'anthropic' && p?.error === 'not probed: claude') {
      if (ccWhy === null) creditCovered.push(safeId(m.name));
      else unreachable.push(`${safeId(m.name)} (not probed: claude; CHECK forge-claude-credits ${ccWhy})`);
      continue;
    }
    unreachable.push(`${safeId(m.name)} (${p ? (GATEWAY_ERRORS.has(p.error) || /^not probed: /.test(p.error || '') ? p.error : 'no answer') : 'not probed'})`);
  }
  // Claude seats: listed and probed, in the catalog, served as itself, and seen at the proxy
  const cl = new Set(cfg.claude.map((c) => c.id));
  const inCatalog = (id) => !!inp.claudeCatalog?.includes(id);
  if (!inp.claudeCatalog) unread.push('seat model catalog');
  else {
    for (const id of new Set(inp.claudeCatalog)) if (!cl.has(id)) unlisted.push(`claude:${safeId(id)}`);
    for (const id of cl) if (!inCatalog(id)) unreachable.push(`${id} (left the seat catalog)`);
  }
  // affirmative proof only (r2.2): a probe counts when it answered, as itself, and was seen at the proxy
  const claudeOk = (id) => { const p = inp.claudeProbes?.[id]; return !!p?.ok && p.served.includes(id) && p.seen === true && (!inp.claudeCatalog || inCatalog(id)); };
  for (const c of cfg.claude) {
    const p = inp.claudeProbes?.[c.id];
    if (p?.error === 'no live seat') { if (!unread.includes(NO_SEAT)) unread.push(NO_SEAT); continue; }
    if (!p) unreachable.push(`${c.id} (not probed)`);
    else if (!p.ok) unreachable.push(`${c.id} (${SEAT_SETUP.has(p.error) ? p.error : 'error'})`);
    else if (!p.served.includes(c.id)) unreachable.push(`${c.id} (served as ${p.served.map(safeId).join('+') || 'nothing'})`);
    else if (p.seen !== true) unreachable.push(`${c.id} (not seen at the seat proxy)`);
  }
  if (!inp.nebius) unread.push('Nebius catalog (vault locked?)');
  else for (const id of new Set(inp.nebius)) if (!coveredOrAccounted(`nebius/${id}`, `nebius:${safeId(id)}`)) unlisted.push(`nebius:${safeId(id)}`);
  if (!inp.units) unread.push('running units');
  else for (const u of new Set(inp.units)) if (MODEL_UNIT.test(u) && !NOT_A_MODEL.test(u) && !(u in cfg.localUnits)) unlisted.push(`unit:${safeId(u)}`);
  if (inp.katanaTags) { for (const t of inp.katanaTags) if (!(t in cfg.katanaTags)) unlisted.push(`katana:${safeId(t)}`); }
  else if (!asleep.includes('katana')) unread.push('katana tags');
  const localOk = { embedding: inp.embedHealth === true, wake: Array.isArray(inp.wake) && inp.wake.length > 0 };
  for (const l of cfg.local) if (!localOk[l.kind]) unreachable.push(`${l.id} (no answer)`);

  // AI vendors: every vault item an AI-vendor pattern matches is listed or accounted for, and every listed key answers
  const vendors = cfg.vendors || [], scan = cfg.vendorScan || {};
  const accountedNames = new Set([...vendors.map((v) => v.vault).filter(Boolean), cfg.vault?.nebius,...Object.values(scan.accountedNames || {}).flat()]
    .filter(Boolean).map((n) => String(n).trim()));
  const aiList = scanPatterns(scan.patterns || []), accountedRx = scanPatterns(Object.keys(scan.accountedPatterns || {}));
  const badScan = !aiList || !accountedRx;
  if (badScan) unlisted.push('config: a vendorScan pattern is not allowed (no quantifier, at most 40 characters)');
  const ids = scan.identifiers === undefined ? {} : scan.identifiers;
  // (xreview r1 #3) a shape name must be a string: hasOwn coerces, so ['uuid'] or {toString} would pass as 'uuid'
  const badIds = !ids || typeof ids !== 'object' || Array.isArray(ids) || Object.values(ids).some((s) => typeof s !== 'string' || !Object.hasOwn(ID_SHAPES, s));
  if (badIds) unlisted.push('config: a vendorScan identifier names an unknown shape');
  const idWhy = 'identifiers, not credentials (each listed, holding its declared id shape)';
  const aiRx = !badScan && aiList.length ? { test: (t) => aiList.some((r) => r.test(String(t).slice(0, 200))) } : null;
  const vaultMatched = new Map();   // accounted-pattern reason -> count, for the page
  if (vendors.length || aiRx) {
    if (!inp.vaultItems) unread.push('vault item list (vault locked?)');
    else if (aiRx) for (const name of new Set(inp.vaultItems.filter((i) => aiRx.test(i.name) || i.hosts.some((h) => aiRx.test(h))).map((i) => i.name))) {
      if (accountedNames.has(name)) continue;
      if (!badIds && Object.hasOwn(ids, name)) {
        if (inp.vaultItems.filter((i) => i.name === name).every((i) => i.idShape === ids[name])) { vaultMatched.set(idWhy, (vaultMatched.get(idWhy) || 0) + 1); continue; }
        unlisted.push(`vault:${safeName(name)} (not its declared id shape)`); continue;
      }
      const hit = Object.keys(scan.accountedPatterns || {}).find((p, j) => accountedRx[j].test(name.slice(0, 200)));
      if (hit) { const why = scan.accountedPatterns[hit]; vaultMatched.set(why, (vaultMatched.get(why) || 0) + 1); continue; }
      unlisted.push(`vault:${safeName(name)}`);
    }
  }
  const vendorErr = (v) => { const p = inp.vendorProbes?.[v.id]; return !p ? 'not probed' : VENDOR_ERRORS.test(p.error || '') ? p.error : 'no answer'; };
  for (const v of vendors) {
    if (!v.probe || inp.vendorProbes?.[v.id]?.ok) continue;
    if (inp.vendorProbes?.[v.id]?.error === 'vault locked') { if (!unread.includes('vendor keys (vault locked?)')) unread.push('vendor keys (vault locked?)'); continue; }
    unreachable.push(`${safeId(v.id)} (${vendorErr(v)})`);
  }

  // A red accepted until a date (row 1d742c98, Sen 2026-11-30): `accepted: [{id, until, code, row}]` in the config.
  // The id is the entry's exact id (before " ("); until is an ISO date-time with a zone, at most 31 days ahead;
  // code is from REASON_CODES (else "reason not shown"), row a Flow id (else omitted). Accepted reds stay on
  // the line (warn); past `until` they are reds again and the line says the acceptance expired.
  const acceptedReds = [], expired = [];
  const acc = new Map();
  // Every field must be valid or the entry accepts nothing and is a named config error (lead ruling on #119
  // round 1): an exact id, a real calendar date-time with a zone, a code from REASON_CODES, a Flow row.
  // Each bad entry is named by its index and id, with the config path, so the operator knows which to fix
  // (xreview 7328659171, #119 round 2). An id is printed only through safeId.
  const badAccepts = [];
  for (const [i, a] of (Array.isArray(cfg.accepted) ? cfg.accepted : []).entries()) {
    const t = strictInstant(a?.until);
    // left-catalog: `left` is a real YYYY-MM-DD, not after now and not after the review day (`until`'s date)
    const leftT = a?.code === 'left-catalog' ? calendarDay(a?.left) : 0;
    if (typeof a?.id !== 'string' || !a.id || t === null || t - nowMs > ACCEPT_MAX_MS
      || typeof a.code !== 'string' || !ACCEPT_CODE_SET.has(a.code) || typeof a.row !== 'string' || !/^[0-9a-f]{8}$/.test(a.row)
      || leftT === null || (a.code === 'left-catalog' && (leftT > nowMs || a.left > a.until.slice(0, 10)))) {
      badAccepts.push(`accepted[${i}] (${typeof a?.id === 'string' && a.id ? `id ${safeId(a.id)}` : 'no id'})`);
      continue;
    }
    acc.set(a.id, { t, day: a.until.slice(0, 10), code: a.code, row: a.row, left: a.code === 'left-catalog' ? a.left : null });
  }
  for (let k = unreachable.length - 1; k >= 0; k--) {
    const e = unreachable[k], id = e.slice(0, e.indexOf(' (') < 0 ? e.length : e.indexOf(' (')), a = acc.get(id);
    if (!a) continue;
    // an id that left the catalog answers not_found; any other error on it is a different red and still fails
    if (a.left && !e.endsWith(' (not_found)')) continue;
    if (nowMs >= a.t) { expired.unshift(`${safeId(id)} (${a.day})`); continue; }
    unreachable.splice(k, 1);
    acceptedReds.unshift(a.left ? `${e.slice(0, -1)}; left the catalog ${a.left}, review ${a.day}, row ${a.row})`
      : `${e.slice(0, -1)}; ${a.code} until ${a.day}, row ${a.row})`);
  }

  const nGateway = enabled.length, nFeed = Object.values(cfg.feedStems).filter((g) => !g).length;
  const nDirect = cfg.claude.length + cfg.local.length;
  for (const s of stops) if (s.hits.length) expectedStop.push(`${s.provider} STOP (${s.tag}) until ${s.day}: ${s.hits.join(', ')}`);
  const state = unlisted.length || unreachable.length || azureOn.length || badPolicy.length || badAccepts.length || badStops.length ? 'fail'
    : unread.length || asleep.length || accounted.length || acceptedReds.length || expectedStop.length || lapsed.length ? 'warn' : 'ok';
  const few = (a) => a.slice(0, 6).join(', ') + (a.length > 6 ? ` +${a.length - 6} more` : '');
  let fact = `${nGateway + nFeed + nDirect} listed (${nGateway} gateway, ${nFeed} host-feed voices, ${nDirect} direct)`;
  if (vendors.length) fact += `; ${vendors.length} vendor keys (${vendors.filter((v) => v.probe).length} probed)`;
  fact += unreachable.length ? `; didn't answer: ${few(unreachable)}` : acceptedReds.length || expectedStop.length ? '; no other model failed'
    : unread.length || asleep.length ? '; none of the models probed failed' : '; every listed model answered';
  // every one, like "unlisted on purpose": each is a dated decision and must stay in sight
  if (acceptedReds.length) fact += `; accepted until a date: ${acceptedReds.join(', ')}`;
  if (expired.length) fact += `; acceptance expired: ${expired.join(', ')}`;
  // every one, never "+N more": each is a standing decision tied to its row and PR
  if (expectedStop.length) fact += `; expected while ${expectedStop.join('; expected while ')}`;
  if (lapsed.length) fact += `; STOP expectation lapsed: ${lapsed.join(', ')}`;
  if (badStops.length) fact += `; config: a STOP expectation needs a provider, gateway error words (never not_found), a real date with a time zone at most 31 days ahead, a Flow row and a ref like fg#94, in ${CFG_PATH}: ${badStops.join(', ')}`;
  if (badAccepts.length) fact += `; config: an acceptance needs an exact id, a real date with a time zone at most 31 days ahead, a reason code and a Flow row, in ${CFG_PATH}: ${badAccepts.join(', ')}`;
  if (unlisted.length) fact += `; reachable but unlisted: ${few(unlisted)}`;
  // Every one, never "+N more": each entry is a standing decision, and its id and reason must stay in
  // sight (xreview #102 round 1).
  if (accounted.length) fact += `; unlisted on purpose: ${accounted.join(', ')}`;
  if (creditCovered.length) fact += `; Claude through the gateway, not probed: ${creditCovered.join(', ')} (credit watched by CHECK forge-claude-credits, ${cc.status}, its file written ${Math.max(0, Math.floor(ccAge / 3_600_000))} h ago)`;
  // every one: an Azure route left on is money that can still go out
  if (azureOn.length) fact += `; Azure is off (2026-12-26) but the gateway enables: ${azureOn.join(', ')}`;
  if (badPolicy.length) fact += `; config: a probe provider needs a plain name (never azure or Claude) and a reason, in ${CFG_PATH}: ${badPolicy.join(', ')}`;
  if (paidSkipped.size) fact += `; not probed (paid, no free call): ${[...paidSkipped].map(([p, n]) => `${p} ${n}`).join(', ')}`;
  if (asleep.length) fact += `; asleep: ${asleep.join(', ')}`;
  if (unread.length) fact += `; not read: ${few(unread)}`;

  // the page's rows: the same conditions as the verdict, fixed words only
  const at = new Date(nowMs).toISOString();
  const row = (o, ok, error, instrument) => ({ ...o, reachable: !!ok, checked: at, instrument, error: ok ? null : error });
  const claudeErr = (id) => { const p = inp.claudeProbes?.[id];
    return !p ? 'not probed' : SEAT_SETUP.has(p.error) || p.error === 'no live seat' ? p.error : !p.ok ? 'error' : !p.served.includes(id) ? 'served as another model'
      : p.seen !== true ? 'not seen at the seat proxy' : inp.claudeCatalog && !inCatalog(id) ? 'left the seat catalog' : 'error'; };
  const vendorRows = vendors.map((v) => {
    const o = { name: v.id, label: v.label, route: 'vendor', provider: v.provider, kind: v.modality?.[0], modality: v.modality, tier: v.tier, policy: v.policy,
      ...(v.vault ? { vault: safeName(v.vault) } : { auth: v.probe?.auth || 'none' }), ...(v.note ? { note: v.note } : {}) };
    return v.probe ? row(o, inp.vendorProbes?.[v.id]?.ok, vendorErr(v), v.instrument)
      : { ...o, reachable: null, checked: at, instrument: 'none', error: `not probed: ${v.why || 'no free call known'}` };
  });
  const rows = [
    ...vendorRows,
    ...cfg.claude.map((c) => row({ name: c.id, label: c.label, route: 'teamclaude', kind: 'llm', group: c.group, tier: 'seat', policy: 'claude-teamclaude-only' }, claudeOk(c.id), claudeErr(c.id), 'claude -p through the seats')),
    ...cfg.local.map((l) => row({ name: l.id, label: l.label, route: 'local', kind: l.kind, host: l.host, tier: 'local', policy: 'local' }, localOk[l.kind], 'no answer', l.health ? 'health endpoint' : 'wyoming describe')),
  ];
  return { state, fact, unlisted, accounted, unreachable, unread, asleep, azureOn, paidSkipped: Object.fromEntries(paidSkipped),
    direct: { schema: 'forge.direct/v1', ts: at, poller: 'teamclaude-check-forge-models', models: rows,
      ...(vendors.length || aiRx ? { vendorsWithoutKey: (cfg.vendorsWithoutKey || []).map((x) => ({ vendor: safeName(x.vendor), status: String(x.status ?? '').slice(0, 120) })),
        vaultAccounted: [...Object.entries(scan.accountedNames || {}).map(([why, names]) => ({ why, names: names.map(safeName) })),
          ...[...vaultMatched].map(([why, count]) => ({ why, count }))] } : {}) } };
}

// Publish into the plan's data dir (r1.4): every directory from HOME down is a real directory owned by
// this user and not group/world-writable (no symlink anywhere on the path), the same directory before
// and after the write; the file is created exclusively (O_EXCL never follows) and renamed over the
// target (rename replaces a symlink, never its target). HOME is held to the same rule (r2.5).
// Threat model: every directory checked is this user's and writable by no one else, so only this
// uid could swap one between the check and the rename, and that uid already owns the file outright;
// Node has no openat(), so a descriptor-anchored publish is not available here.
// this user's primary group when it is provably private, else null (fail closed, r8.1): resolved through NSS
// (getent), the group lists no member but this user, and no other account has it as its primary group.
function privateGroup() {
  try {
    const gid = process.getgid(), user = userInfo().username;   // from the passwd entry, not the environment
    // enumeration proves exclusivity only when every account is local (r9.1): NSS passwd and group
    // must come from files (and systemd's own users) alone; LDAP/SSSD/NIS may hide accounts from it
    const nss = readFileSync(process.env.CHECK_FM_NSSWITCH || '/etc/nsswitch.conf', 'utf8');
    for (const db of ['passwd', 'group']) {
      const srcs = (nss.match(new RegExp(`^${db}:\\s*(.*)$`, 'm'))?.[1] || '').replace(/\[[^\]]*\]/g, ' ').trim().split(/\s+/).filter(Boolean);
      if (!srcs.length || srcs.some((x) => x !== 'files' && x !== 'systemd')) return null;
    }
    const g = run('getent', ['group'], { timeout: 30_000 });
    const pw = run('getent', ['passwd'], { timeout: 30_000 });
    if (g.status !== 0 || pw.status !== 0) return null;
    // EVERY group entry with this gid (a duplicate gid line is a second group): each must be this
    // user's own, with no member but this user
    const same = g.stdout.split('\n').filter(Boolean).map((l) => l.split(':')).filter((f) => f[2] === String(gid));
    if (!same.length || same.some(([name, , , members = '']) => name !== user || !(members === '' || members === user))) return null;
    const rows = pw.stdout.split('\n').filter(Boolean).map((l) => l.split(':'));
    if (!rows.some((f) => f[0] === user)) return null;   // a listing without this user is not the full list
    return rows.some((f) => f[3] === String(gid) && f[0] !== user) ? null : gid;
  } catch { return null; }
}

export function publish(doc, out, home = HOME) {
  const dir = dirname(out);
  if (!dir.startsWith(home + sep)) throw Object.assign(new Error('outside home'), { code: 'EPATH' });
  const chain = [];
  for (let p = dir; p.length >= home.length; p = dirname(p)) { chain.push(p); if (p === home) break; }
  const uid = process.getuid();
  const solo = privateGroup();
  const ids = chain.map((p) => {
    const st = lstatSync(p);
    // group write is allowed only for this user's own private group (no other members): Ubuntu's
    // user-private-group umask makes ~/srv 775, and nobody else is in that group (r2.5 kept for others)
    const groupOk = !(st.mode & 0o020) || (solo !== null && st.gid === solo);
    if (st.isSymbolicLink() || !st.isDirectory() || st.uid !== uid || (st.mode & 0o002) || !groupOk) throw Object.assign(new Error('unsafe path'), { code: 'EPATH' });
    return `${st.dev}:${st.ino}`;
  });
  const tmp = join(dir, `.direct.${process.pid}.tmp`);
  writeFileSync(tmp, JSON.stringify(doc, null, 1) + '\n', { mode: 0o640, flag: 'wx' });
  const st = lstatSync(dir);
  if (`${st.dev}:${st.ino}` !== ids[0] || st.isSymbolicLink()) { rmSync(tmp, { force: true }); throw Object.assign(new Error('dir changed'), { code: 'EPATH' }); }
  renameSync(tmp, out);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const now = Number(process.env.CHECK_FM_NOW_MS) || Date.now();
  let inp;
  try { inp = process.env.CHECK_FM_INPUTS ? JSON.parse(readFileSync(process.env.CHECK_FM_INPUTS, 'utf8')) : await collect(); }
  catch (e) { process.stdout.write(`fail\tcheck crashed reading its sources (${e instanceof SyntaxError ? 'SyntaxError' : 'error'})\n`); process.exit(0); }
  const v = judge(CFG, inp, now);
  const out = process.env.CHECK_FM_OUT || join(PLAN, 'direct.json');
  let fact = v.fact;
  let state = v.state;
  // the page goes stale without this file: at least a warn, never ok (r3.3)
  try { publish(v.direct, out); } catch (e) { fact += `; direct.json not written (${['EPATH', 'ENOENT', 'EACCES', 'EEXIST'].includes(e?.code) ? e.code : 'error'})`; if (state === 'ok') state = 'warn'; }
  process.stdout.write(`${state}\t${fact.replace(/[\t\n\r]/g, ' ')}\n`);
}
