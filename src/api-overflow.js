// API-key overflow: when no Claude seat can serve a request, send it to the
// Anthropic API with an API key instead of holding it or answering 429. The
// subscription pool always goes first; the key only takes what the pool cannot.
//
// Ordering at the dry-pool point (server.js): seats, then a banked reset, then
// THIS overflow, then the local stand-in (failover.js) only when the API itself
// could not answer (no key, a network failure, 401/403/429/5xx from the API),
// then the usual hold or 429.
//
// The wall instrument is the seat verdict `live_seats` counts
// (AccountManager.unavailableReason == null), taken per request for the seats
// that could take THIS request (the Claude provider, this request's model), so
// a seat that comes back is used by the very next request. Never the aggregate
// five-hour remainder, which counts the empty windows of seats whose week is
// spent.
//
// The key:
//   * read from overflow.keyFile on every use (an absolute path, a regular file,
//     no group or other permission bits, at most 4 KiB, one token of printable
//     ASCII), so it can be placed or rotated without a restart;
//   * a missing or unusable file refuses the overflow with one log line naming
//     the path and the reason, never the key, and the request takes today's path;
//   * sent as x-api-key to the API origin only (a constant; the test seam is a
//     code hook, not configuration, so no config can point the key elsewhere),
//     with no redirect followed, the client's Authorization, cookies and proxy
//     headers dropped, and the OAuth beta flag taken out of anthropic-beta;
//   * never logged and never placed in argv.
// Bedrock and Foundry are never a destination here: they bill as Marketplace.

import fs from 'node:fs';
import path from 'node:path';
import { getConfigPath } from './config.js';
import { usdFor } from './api-prices.js';
import { modelGlobMatches, modelFamily } from './model.js';

export const API_ORIGIN = 'https://api.anthropic.com';
export const OVERFLOW_HEADER = 'x-teamclaude-overflow';
const MAX_KEY_FILE_BYTES = 4096;

/** The key file's name when overflow.keyFile is unset: beside the config, as the other key files are. */
export const OVERFLOW_KEY_NAME = 'teamclaude-api-overflow.key';

/** The default overflow.keyFile: OVERFLOW_KEY_NAME in the config file's directory. */
export function defaultOverflowKeyFile() {
  return path.join(path.dirname(getConfigPath()), OVERFLOW_KEY_NAME);
}

/**
 * @param {any} config
 * @param {string} [defaultKeyFile] the key file when overflow.keyFile is unset (defaultOverflowKeyFile())
 */
export function overflowPolicy(config, defaultKeyFile) {
  const o = config?.overflow;
  const asked = !!(o && typeof o === 'object' && o.enabled === true);
  const base = asked ? parseBaseUrl(o.baseUrl) : { url: null, error: null };
  // An unusable baseUrl turns the overflow off: the key never goes to a guessed place.
  const enabled = asked && !base.error;
  const named = typeof o?.keyFile === 'string' && o.keyFile.trim() ? o.keyFile.trim() : null;
  const keyFile = enabled ? (named || defaultKeyFile || defaultOverflowKeyFile()) : null;
  const names = (/** @type {unknown} */ v) => Array.isArray(v) ? v.filter((c) => typeof c === 'string' && c) : null;
  return {
    enabled,
    keyFile,
    // null = every client (the default once enabled); a list names the only clients
    // ("(shared key)" for the shared proxy key) the overflow may serve.
    clients: names(o?.clients),
    excludeClients: names(o?.excludeClients) || [],
    // Client-key names sent to the API whatever the pool holds; a refusal there falls back to the seats. Every other
    // limit (clients, excludeClients, models, modelMap, dailyUsdCap) still applies to them.
    directClients: names(o?.directClients) || [],
    // USD at list price (api-prices.js) the key may spend in a local day; null = no
    // ceiling (the proxy warns at start). Reached, the overflow stops until midnight.
    dailyUsdCap: typeof o?.dailyUsdCap === 'number' && Number.isFinite(o.dailyUsdCap) && o.dailyUsdCap > 0 ? o.dailyUsdCap : null,
    // A seat stopped only by the operator's own cap (maxUsage, maxSpend) is not a
    // wall unless this is strictly true: the cap is a decision not to spend there.
    includeCapped: o?.includeCapped === true,
    // null = every model; a list names the only model ids the key may serve.
    models: names(o?.models),
    // The upstream base (an Anthropic-compatible gateway, e.g. LiteLLM's /v1/messages); null = the API origin,
    // reached with x-api-key. A base set here is reached with the key as a Bearer token.
    baseUrl: base.url,
    disabledReason: base.error ? `overflow.baseUrl ${base.error}` : null,
    // null = every model goes as asked; else [requested-model glob, model to send] pairs, exact ids first, and a
    // model no pair maps (and every Fable or Mythos model) has no overflow.
    modelMap: modelPairs(o?.modelMap),
  };
}

/**
 * overflow.baseUrl as an origin plus an optional path, with no trailing slash; null when unset.
 * @param {unknown} v @returns {{ url: string|null, error: string|null }}
 */
function parseBaseUrl(v) {
  if (v == null || v === '') return { url: null, error: null };
  if (typeof v !== 'string') return { url: null, error: 'is not a string' };
  let u;
  try { u = new URL(v); } catch { return { url: null, error: 'is not a URL' }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { url: null, error: 'must be http or https' };
  if (u.username || u.password) return { url: null, error: 'must not carry credentials (the key comes from keyFile)' };
  if (u.search || u.hash || v.includes('?') || v.includes('#')) return { url: null, error: 'must have no query or fragment' };
  return { url: (u.origin + u.pathname).replace(/\/+$/, ''), error: null };
}

/** @param {unknown} v @returns {Array<[string, string]>|null} */
function modelPairs(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const pairs = /** @type {Array<[string, string]>} */ (Object.entries(v).filter(([k, a]) => k && typeof a === 'string' && a.trim()).map(([k, a]) => [k, a.trim()]));
  if (!pairs.length) return null;
  return [...pairs.filter(([k]) => !k.includes('*')), ...pairs.filter(([k]) => k.includes('*'))];
}

/**
 * The model the overflow sends for a requested `model`: the model itself when no modelMap is set, else the first
 * pair that matches (exact ids before globs, compared without a trailing "[1m]"-style tag), else null (no overflow).
 * A Fable or Mythos model is never mapped: under a modelMap they stay on the pool.
 * @param {ReturnType<typeof overflowPolicy>} policy @param {string|null|undefined} model @returns {string|null}
 */
export function overflowModelFor(policy, model) {
  if (policy.modelMap == null) return typeof model === 'string' ? model : null;
  if (typeof model !== 'string' || !model) return null;
  const id = model.replace(/\[[^\]]*\]$/, '').trim();
  const fam = modelFamily(id);
  if (fam === 'fable' || fam === 'mythos') return null;
  for (const [glob, alias] of policy.modelMap) if (modelGlobMatches(glob, id)) return alias;
  return null;
}

/**
 * Whether the key may serve `model`: every model unless overflow.models names
 * the ids it may, compared without a trailing "[1m]"-style context tag.
 * @param {ReturnType<typeof overflowPolicy>} policy @param {string|null|undefined} model
 */
export function overflowAllowsModel(policy, model) {
  if (policy.models == null) return true;
  if (typeof model !== 'string' || !model) return false;
  return policy.models.includes(model.replace(/\[[^\]]*\]$/, '').trim());
}

/**
 * Whether this client may be served by the overflow.
 * @param {ReturnType<typeof overflowPolicy>} policy @param {string|null|undefined} client
 */
export function overflowAllowsClient(policy, client) {
  const who = client || '(shared key)';
  if (policy.excludeClients.includes(who)) return false;
  return policy.clients == null || policy.clients.includes(who);
}

/**
 * The API key from the key file, or why it cannot be used. The reason names the
 * path and the problem only; the key never appears in it.
 * @param {string|null} file
 * @returns {{ ok: true, key: string } | { ok: false, why: string }}
 */
export function readOverflowKey(file) {
  if (!file) return { ok: false, why: 'no overflow.keyFile configured' };
  if (!path.isAbsolute(file)) return { ok: false, why: `overflow.keyFile ${file} is not an absolute path` };
  // One descriptor for every check and the read: opened with O_NOFOLLOW, so a
  // symlink is refused at the open and nothing can be swapped in between a check
  // and the read.
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); } catch (/** @type {any} */ err) {
    if (err?.code === 'ELOOP') return { ok: false, why: `overflow.keyFile ${file} is a symlink, not a regular file` };
    return { ok: false, why: `overflow.keyFile ${file} cannot be read (${err?.code || 'error'})` };
  }
  let text;
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, why: `overflow.keyFile ${file} is not a regular file` };
    if ((st.mode & 0o077) !== 0) return { ok: false, why: `overflow.keyFile ${file} is readable by others (mode ${(st.mode & 0o777).toString(8)}; it must be 0600 or tighter)` };
    if (st.size > MAX_KEY_FILE_BYTES) return { ok: false, why: `overflow.keyFile ${file} is larger than ${MAX_KEY_FILE_BYTES} bytes` };
    const buf = Buffer.alloc(MAX_KEY_FILE_BYTES + 1);
    const got = fs.readSync(fd, buf, 0, buf.length, 0);
    if (got > MAX_KEY_FILE_BYTES) return { ok: false, why: `overflow.keyFile ${file} is larger than ${MAX_KEY_FILE_BYTES} bytes` };
    text = buf.subarray(0, got).toString('utf8');
  } catch (/** @type {any} */ err) {
    return { ok: false, why: `overflow.keyFile ${file} cannot be read (${err?.code || 'error'})` };
  } finally {
    fs.closeSync(fd);
  }
  const key = text.trim();
  if (!key) return { ok: false, why: `overflow.keyFile ${file} is empty` };
  if (!/^[\x21-\x7e]+$/.test(key)) return { ok: false, why: `overflow.keyFile ${file} does not hold one key (whitespace or non-ASCII inside it)` };
  return { ok: true, key };
}

/** Whether a request may go to the API on the key: Messages and its token count, POST only. @param {string} method @param {string} url */
export function isOverflowPath(method, url) {
  return method === 'POST' && /^\/v1\/messages(\/count_tokens)?(\?|$)/.test(String(url || ''));
}

// The request headers the API needs; everything else (Authorization, cookies,
// x-api-key, proxy and hop headers, the client's own identifiers) stays here.
const FORWARD = ['content-type', 'content-encoding', 'accept', 'anthropic-version', 'anthropic-beta', 'user-agent'];

/**
 * Headers for the API request: the allow-listed client headers, the OAuth beta
 * flag removed from anthropic-beta (an API key is not an OAuth token), and the key.
 * When the proxy decoded the body (the family pass), content-encoding no longer
 * describes it and is not sent.
 * @param {Record<string, string|string[]|undefined>} reqHeaders @param {string} key
 * @param {{ decoded?: boolean, bearer?: boolean }} [opts]
 */
export function overflowHeaders(reqHeaders, key, { decoded = false, bearer = false } = {}) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const name of FORWARD) {
    const v = reqHeaders[name];
    if (v == null) continue;
    out[name] = Array.isArray(v) ? v.join(', ') : String(v);
  }
  if (out['anthropic-beta'] != null) {
    const kept = out['anthropic-beta'].split(',').map((s) => s.trim()).filter((s) => s && !/^oauth-/i.test(s));
    if (kept.length) out['anthropic-beta'] = kept.join(','); else delete out['anthropic-beta'];
  }
  if (decoded) delete out['content-encoding'];
  if (!out['anthropic-version']) out['anthropic-version'] = '2023-06-01';
  // A gateway (overflow.baseUrl) takes the key as a Bearer token: LiteLLM's edge forwards Authorization and clears
  // X-Api-Key. The API origin takes x-api-key.
  if (bearer) out.authorization = `Bearer ${key}`; else out['x-api-key'] = key;
  return out;
}

/**
 * The API statuses that mean the overflow could not answer (the key or the API's
 * own state), so the request falls back to the stand-in or the pool's 429. Any
 * other status is the API's answer to THIS request (a model the key cannot use,
 * a bad request) and is relayed as it came.
 * @param {number} status
 */
export function overflowFailed(status) {
  return status === 401 || status === 402 || status === 403 || status === 429 || status >= 500;
}

/** A 400 body that says the key's credit is spent (or a billing problem). Read, never logged. @param {string} text */
function namesCredit(text) {
  let err;
  try { err = JSON.parse(text)?.error; } catch { return false; }
  if (!err || typeof err !== 'object') return false;
  if (err.type === 'billing_error') return true;
  return typeof err.message === 'string' && /credit balance|billing/i.test(err.message);
}

/**
 * LiteLLM's budget refusal for the key (a gateway at overflow.baseUrl): its Anthropic error envelope carries
 * error.litellm_error_type "budget_exceeded" (litellm/proxy/common_utils/anthropic_error_payload.py,
 * _with_litellm_error_type), at litellm.budget_exceeded_status_code: 422 by default, 429 or 400 by setting.
 * @param {string} text
 */
function namesBudget(text) {
  let err;
  try { err = JSON.parse(text)?.error; } catch { return false; }
  return !!err && typeof err === 'object' && err.litellm_error_type === 'budget_exceeded';
}

/**
 * Whether an API answer means the overflow could not serve, and why: 'credit'
 * when the key is out of credit (402, or a 400 whose error names the credit
 * balance or billing), 'failed' for the key's or the API's own state (401, 403,
 * 429, 5xx). null: the API's answer to THIS request, relayed as it came.
 * A gateway's budget refusal (namesBudget) is 'credit' too.
 * @param {number} status @param {string} bodyText the error body (400, 402, 422 and 429 need it)
 * @returns {{ kind: 'credit'|'failed' } | null}
 */
export function overflowFailure(status, bodyText) {
  if (status === 402) return { kind: 'credit' };
  if ((status === 400 || status === 422 || status === 429) && namesBudget(bodyText)) return { kind: 'credit' };
  if (status === 400 && namesCredit(bodyText)) return { kind: 'credit' };
  if (overflowFailed(status)) return { kind: 'failed' };
  return null;
}

/** Whether `body` is plain JSON text (the family pass decodes to JSON). @param {Buffer|string|null|undefined} body */
export function plainJsonBody(body) {
  if (body == null) return false;
  const b = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  for (const c of b.subarray(0, 64)) {
    if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) continue;
    return c === 0x7b || c === 0x5b;
  }
  return false;
}

/**
 * Reads usage out of an Anthropic answer as it passes: message_start's input
 * (and cache) tokens and message_delta's output tokens for a stream, the usage
 * object for a whole JSON answer.
 */
export class UsageTap {
  constructor() {
    this.input = 0; this.output = 0; this.cacheRead = 0; this.cacheCreation = 0;
    this._buf = '';
  }
  /** @param {any} u */
  _take(u, { input = true, output = true } = {}) {
    if (!u || typeof u !== 'object') return;
    const n = (/** @type {unknown} */ v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
    if (input) {
      if (n(u.input_tokens)) this.input = n(u.input_tokens);
      if (n(u.cache_read_input_tokens)) this.cacheRead = n(u.cache_read_input_tokens);
      if (n(u.cache_creation_input_tokens)) this.cacheCreation = n(u.cache_creation_input_tokens);
    }
    if (output && n(u.output_tokens)) this.output = n(u.output_tokens);
  }
  /** One chunk of an event stream. @param {string} text */
  pushSse(text) {
    this._buf += text;
    if (this._buf.length > 1024 * 1024) this._buf = this._buf.slice(-64 * 1024);
    let i;
    while ((i = this._buf.indexOf('\n')) >= 0) {
      const line = this._buf.slice(0, i).trim();
      this._buf = this._buf.slice(i + 1);
      if (!line.startsWith('data:')) continue;
      let ev;
      try { ev = JSON.parse(line.slice(5).trim()); } catch { continue; }
      if (ev?.type === 'message_start') this._take(ev.message?.usage);
      else if (ev?.type === 'message_delta') this._take(ev.usage, { input: false });
    }
  }
  /** A whole JSON answer. @param {string} text */
  takeJson(text) {
    try { this._take(JSON.parse(text)?.usage); } catch { /* not JSON: nothing to count */ }
  }
  usage() {
    return { input_tokens: this.input, output_tokens: this.output, cache_read_input_tokens: this.cacheRead, cache_creation_input_tokens: this.cacheCreation };
  }
}

/** A local calendar day, YYYY-MM-DD. @param {number} t */
function dayOf(t) {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const zero = () => ({ requests: 0, input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, usd: 0 });
const TOKEN_KEYS = /** @type {const} */ (['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']);
const LOG_REPEAT_MS = 60_000;

/** A stored counter bucket, with anything that is not a finite number above 0 read as 0. @param {any} v */
const storedBucket = (v) => {
  const b = zero();
  for (const k of /** @type {Array<keyof typeof b>} */ (Object.keys(b))) {
    if (typeof v?.[k] === 'number' && Number.isFinite(v[k]) && v[k] > 0) b[k] = v[k];
  }
  return b;
};
/** A stored name → bucket map, as entries. @param {any} v */
const storedEntries = (v) => Object.entries(v && typeof v === 'object' ? v : {}).map(([k, b]) => /** @type {const} */ ([k, storedBucket(b)]));

/** Why the API answered: no seat could ('wall'), or the client is in overflow.directClients ('direct'). */
const reasons = () => ({ wall: zero(), direct: zero() });
/** API requests by client name; no prototype, so a client named "constructor" is only a name. */
const byName = () => /** @type {Record<string, ReturnType<typeof zero>>} */ (Object.create(null));

/** Requests and tokens served by each route (pool, api), since start and today. */
export class RouteStats {
  constructor(now = () => Date.now()) {
    this._now = now;
    this.startedAt = now();
    this.day = dayOf(this.startedAt);
    /** @type {{ pool: ReturnType<typeof zero>, api: ReturnType<typeof zero> }} */
    this.since = { pool: zero(), api: zero() };
    this.today = { pool: zero(), api: zero() };
    /** API requests by model, since start and today. @type {Record<string, ReturnType<typeof zero>>} */
    this.sinceModels = {};
    /** @type {Record<string, ReturnType<typeof zero>>} */
    this.todayModels = {};
    this.sinceReasons = reasons();
    this.todayReasons = reasons();
    this.sinceClients = byName();
    this.todayClients = byName();
    /** @type {string|null} the day the cap-reached line was written */
    this.cappedLoggedDay = null;
    /** @type {string|null} */
    this._lastLogKey = null;
    this._lastLogAt = 0;
    /** @type {number|null} */
    this.lastApiAt = null;
    /** @type {string|null} */
    this.lastRefusal = null;
    this.apiFailed = 0;
  }
  _roll() {
    const d = dayOf(this._now());
    if (d !== this.day) { this.day = d; this.today = { pool: zero(), api: zero() }; this.todayModels = {}; this.todayReasons = reasons(); this.todayClients = byName(); }
  }
  /** Today's totals, for the state file, so a restart within the day does not lose them (nor reset the daily cap). */
  exportState() {
    this._roll();
    return { day: this.day, pool: this.today.pool, api: this.today.api, models: this.todayModels, reasons: this.todayReasons, clients: this.todayClients };
  }
  /**
   * The state file's totals, taken at start: only when they are today's (a local day). since_start is not restored.
   * @param {any} saved
   */
  restoreState(saved) {
    this._roll();
    if (saved?.day !== this.day) return;
    this.today = { pool: storedBucket(saved.pool), api: storedBucket(saved.api) };
    this.todayModels = Object.fromEntries(storedEntries(saved.models));
    this.todayReasons = { wall: storedBucket(saved.reasons?.wall), direct: storedBucket(saved.reasons?.direct) };
    this.todayClients = byName();
    for (const [name, b] of storedEntries(saved.clients)) this.todayClients[name] = b;
  }
  /**
   * One answered completion. An API answer is priced at list price for `model`.
   * @param {'pool'|'api'} route @param {Record<string, number>|null|undefined} usage @param {string|null} [model]
   * @param {{ client?: string|null, reason?: 'wall'|'direct' }} [by] an API answer's client and why it went there
   */
  record(route, usage, model = null, { client = null, reason = 'wall' } = {}) {
    this._roll();
    const usd = route === 'api' ? usdFor(model, usage) : 0;
    const buckets = [this.since[route], this.today[route]];
    if (route === 'api') {
      const id = typeof model === 'string' && model ? model : '(unknown)';
      buckets.push(this.sinceModels[id] ||= zero(), this.todayModels[id] ||= zero());
      const who = client || '(shared key)';
      buckets.push(this.sinceReasons[reason], this.todayReasons[reason], this.sinceClients[who] ||= zero(), this.todayClients[who] ||= zero());
    }
    for (const bucket of buckets) {
      bucket.requests++;
      bucket.usd += usd;
      for (const k of TOKEN_KEYS) {
        const v = usage?.[k];
        if (typeof v === 'number' && Number.isFinite(v) && v > 0) bucket[k] += v;
      }
    }
    if (route === 'api') this.lastApiAt = this._now();
  }
  /** Today's API spend at list price, USD. */
  todayApiUsd() {
    this._roll();
    return this.today.api.usd;
  }
  /**
   * Whether a refusal or failure line should be written now: on a change of
   * reason, else at most once a minute, so a wall does not flood the log.
   * @param {string} key
   */
  shouldLog(key) {
    const now = this._now();
    if (key === this._lastLogKey && now - this._lastLogAt < LOG_REPEAT_MS) return false;
    this._lastLogKey = key; this._lastLogAt = now;
    return true;
  }
  /** @param {ReturnType<typeof overflowPolicy>} policy */
  snapshot(policy) {
    this._roll();
    const share = (/** @type {{pool: any, api: any}} */ b) => {
      const total = b.pool.requests + b.api.requests;
      return total ? Math.round((b.api.requests / total) * 1000) / 1000 : 0;
    };
    const round = (/** @type {Record<string, any>} */ b) => ({ ...b, usd: Math.round(b.usd * 1e6) / 1e6 });
    const models = (/** @type {Record<string, any>} */ m) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, round(v)]));
    const cap = policy.dailyUsdCap ?? null;
    return {
      enabled: policy.enabled,
      key_file_ok: policy.enabled ? readOverflowKey(policy.keyFile).ok : false,
      daily_usd_cap: cap,
      capped: cap != null && this.today.api.usd >= cap,
      policy: { models: policy.models ?? null, include_capped: !!policy.includeCapped, clients: policy.clients ?? null, exclude_clients: policy.excludeClients ?? [], direct_clients: policy.directClients ?? [] },
      since: new Date(this.startedAt).toISOString(),
      day: this.day,
      since_start: { pool: round(this.since.pool), api: round(this.since.api), api_share: share(this.since), api_models: models(this.sinceModels), api_by_reason: models(this.sinceReasons), api_by_client: models(this.sinceClients) },
      today: { pool: round(this.today.pool), api: round(this.today.api), api_share: share(this.today), api_models: models(this.todayModels), api_by_reason: models(this.todayReasons), api_by_client: models(this.todayClients) },
      api_failed: this.apiFailed,
      last_api_at: this.lastApiAt == null ? null : new Date(this.lastApiAt).toISOString(),
      last_refusal: this.lastRefusal,
    };
  }
}
