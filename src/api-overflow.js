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

export const API_ORIGIN = 'https://api.anthropic.com';
export const OVERFLOW_HEADER = 'x-teamclaude-overflow';
const MAX_KEY_FILE_BYTES = 4096;

/** @param {any} config */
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
  const enabled = !!(o && typeof o === 'object' && o.enabled === true);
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
  };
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
  let st;
  try { st = fs.lstatSync(file); } catch (/** @type {any} */ err) {
    return { ok: false, why: `overflow.keyFile ${file} cannot be read (${err?.code || 'error'})` };
  }
  if (!st.isFile()) return { ok: false, why: `overflow.keyFile ${file} is not a regular file` };
  if ((st.mode & 0o077) !== 0) return { ok: false, why: `overflow.keyFile ${file} is readable by others (mode ${(st.mode & 0o777).toString(8)}; it must be 0600 or tighter)` };
  if (st.size > MAX_KEY_FILE_BYTES) return { ok: false, why: `overflow.keyFile ${file} is larger than ${MAX_KEY_FILE_BYTES} bytes` };
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (/** @type {any} */ err) {
    return { ok: false, why: `overflow.keyFile ${file} cannot be read (${err?.code || 'error'})` };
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
 * @param {Record<string, string|string[]|undefined>} reqHeaders @param {string} key
 */
export function overflowHeaders(reqHeaders, key) {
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
  if (!out['anthropic-version']) out['anthropic-version'] = '2023-06-01';
  out['x-api-key'] = key;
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
  return status === 401 || status === 403 || status === 429 || status >= 500;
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

const zero = () => ({ requests: 0, input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });

/** Requests and tokens served by each route (pool, api), since start and today. */
export class RouteStats {
  constructor(now = () => Date.now()) {
    this._now = now;
    this.startedAt = now();
    this.day = dayOf(this.startedAt);
    /** @type {{ pool: ReturnType<typeof zero>, api: ReturnType<typeof zero> }} */
    this.since = { pool: zero(), api: zero() };
    this.today = { pool: zero(), api: zero() };
    /** @type {number|null} */
    this.lastApiAt = null;
    /** @type {string|null} */
    this.lastRefusal = null;
    this.apiFailed = 0;
  }
  _roll() {
    const d = dayOf(this._now());
    if (d !== this.day) { this.day = d; this.today = { pool: zero(), api: zero() }; }
  }
  /** @param {'pool'|'api'} route @param {Record<string, number>|null|undefined} usage */
  record(route, usage) {
    this._roll();
    for (const bucket of [this.since[route], this.today[route]]) {
      bucket.requests++;
      for (const k of /** @type {const} */ (['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'])) {
        const v = usage?.[k];
        if (typeof v === 'number' && Number.isFinite(v) && v > 0) bucket[k] += v;
      }
    }
    if (route === 'api') this.lastApiAt = this._now();
  }
  /** @param {ReturnType<typeof overflowPolicy>} policy */
  snapshot(policy) {
    this._roll();
    const share = (/** @type {{pool: any, api: any}} */ b) => {
      const total = b.pool.requests + b.api.requests;
      return total ? Math.round((b.api.requests / total) * 1000) / 1000 : 0;
    };
    return {
      enabled: policy.enabled,
      key_file_ok: policy.enabled ? readOverflowKey(policy.keyFile).ok : false,
      since: new Date(this.startedAt).toISOString(),
      day: this.day,
      since_start: { pool: { ...this.since.pool }, api: { ...this.since.api }, api_share: share(this.since) },
      today: { pool: { ...this.today.pool }, api: { ...this.today.api }, api_share: share(this.today) },
      api_failed: this.apiFailed,
      last_api_at: this.lastApiAt == null ? null : new Date(this.lastApiAt).toISOString(),
      last_refusal: this.lastRefusal,
    };
  }
}
