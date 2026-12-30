// API overflow (Flow 5ae86d30, rework row 53815589; the operator, 2026-12-26 07:34: "seats first, then the API as overflow,
// before any seat cancellation"; the 2026-12-30 15:20 ruling: through the forge gateway's federated Claude route, never
// api.anthropic.com and never with a Console key, Cyber Verification 2b.i). When no seat can serve a request's model, a
// client named in overflow.apiClients is sent to the forge gateway with its teamclaude-overflow virtual key instead of
// getting the 429 (or the local stand-in). Every other client, and Claude Code on any key, keeps today's answer.
//
// Guards, each for a way the route could cost or leak:
//   * named clients only — overflow.apiClients, a positive list like failover.standInClients; default none;
//   * seats first — only when no seat can serve this request's model AND none is back within minWaitSeconds (a short
//     throttle is waited out, not paid for);
//   * the forge gateway only — overflow.url must be the gateway's edge, http://10.0.6.11:4000 (the default), or a
//     loopback URL (a test upstream); never the Anthropic API (no static Console key after 12/15, Cyber Verification
//     2b.i), never Bedrock, never Foundry (their Claude bills as Marketplace), never any other host;
//   * the key — the gateway's teamclaude-overflow virtual key (a gateway client credential, not a Console key), from
//     overflow.gatewayKeyFile (a regular file, mode 0600 or tighter, not inside a Syncthing folder) or the
//     TEAMCLAUDE_OVERFLOW_GATEWAY_KEY environment variable; never in the config itself; sent as Authorization: Bearer,
//     never as x-api-key. No key, no route, and the answer says why (x-teamclaude-overflow: off: <why>, and the 429's
//     message). The retired Console-key settings: a leftover overflow.apiKeyFile keeps the route off and says so, and
//     TEAMCLAUDE_OVERFLOW_API_KEY is never read;
//   * capacity — at most maxConcurrent overflow requests at once;
//   * the client's own credentials never travel: only an allow-list of request headers is sent (no anthropic-beta: a
//     beta can change what is billed).
//   * the gateway's own rules — the model goes as its palace alias by family (overflowModel), the body in the palace
//     gate's shape (overflowBody), Claude Code never (isClaudeCodeClient);
// Visibility: x-teamclaude-overflow: forge-gateway on every answer the gateway gave, a log line per request, and the
// api_overflow counters (requests and tokens, in total and per client) on /teamclaude/quota.

import { lstatSync, readFileSync, existsSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';

export const OVERFLOW_ROUTE = 'forge-gateway';
export const OVERFLOW_KEY_ENV = 'TEAMCLAUDE_OVERFLOW_GATEWAY_KEY';
// The forge gateway's API edge (its federated Claude route; Cyber Verification 2b.i: no static Console key after 12/15).
export const GATEWAY_URL = 'http://10.0.6.11:4000';

/** @param {unknown} v @returns {string[]} */
const names = (v) => (Array.isArray(v) ? v.filter((c) => typeof c === 'string' && c) : []);

/**
 * Whether a configured overflow.url may receive the key: the forge gateway's edge exactly (http, its port, no path),
 * or loopback (a test upstream). Never the Anthropic API, Bedrock, Foundry or any other host.
 * @param {string} raw @returns {string|null} the URL without a trailing slash, or null
 */
export function overflowUrlOk(raw) {
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (u.username || u.password || u.search || u.hash || /[?#]/.test(raw)) return null;
  const path = u.pathname.replace(/\/+$/, '');
  if (`${u.protocol}//${u.host}` === GATEWAY_URL && path === '') return GATEWAY_URL;
  const loop = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]';
  if (loop && (u.protocol === 'http:' || u.protocol === 'https:')) return `${u.protocol}//${u.host}${path}`;
  return null;
}

/** @param {any} config */
export function overflowPolicy(config) {
  const o = config?.overflow && typeof config.overflow === 'object' ? config.overflow : {};
  const rawUrl = typeof o.url === 'string' && o.url.trim() ? o.url.trim() : GATEWAY_URL;
  const url = overflowUrlOk(rawUrl);
  return {
    apiClients: names(o.apiClients),
    url,
    urlProblem: url ? null : `overflow.url is not the forge gateway (${GATEWAY_URL}) or loopback (never the Anthropic API, Bedrock or Foundry)`,
    gatewayKeyFile: typeof o.gatewayKeyFile === 'string' && o.gatewayKeyFile.trim() ? o.gatewayKeyFile.trim() : null,
    // the retired Console-key file (no static Console key after 12/15): named at all, the route stays off
    retiredKeyFile: o.apiKeyFile != null && o.apiKeyFile !== '',
    minWaitSeconds: Number.isFinite(o.minWaitSeconds) && o.minWaitSeconds >= 0 ? o.minWaitSeconds : 60,
    maxConcurrent: Number.isInteger(o.maxConcurrent) && o.maxConcurrent >= 1 ? o.maxConcurrent : 4,
    timeoutSeconds: Number.isFinite(o.timeoutSeconds) && o.timeoutSeconds > 0 ? o.timeoutSeconds : 600,
  };
}

/** The gateway's federated Claude aliases (forge-gateway rules.go claudeAliases), by model family. */
export const GATEWAY_ALIASES = Object.freeze({ haiku: 'claude-palace-haiku', sonnet: 'claude-palace-sonnet', opus: 'claude-palace-opus' });

/**
 * The gateway alias for a requested model, by family: a claude-* name with exactly one of haiku, sonnet or opus as a
 * word, and neither fable nor mythos. Anything else (Fable, Mythos, an unknown or ambiguous name) has no route: null.
 * @param {unknown} model @returns {string|null}
 */
export function overflowModel(model) {
  if (typeof model !== 'string') return null;
  const m = model.toLowerCase();
  if (!m.startsWith('claude-')) return null;
  const words = m.split(/[^a-z0-9]+/);
  if (words.includes('fable') || words.includes('mythos')) return null;
  const fams = Object.keys(GATEWAY_ALIASES).filter((f) => words.includes(f));
  return fams.length === 1 ? GATEWAY_ALIASES[/** @type {keyof typeof GATEWAY_ALIASES} */ (fams[0])] : null;
}

// The gateway's palace gate (forge-gateway internal/forge/palace_gate.py shape_refusal): max_tokens a positive integer
// and no other cap field, no extra_body, no cache_control anywhere (a cache write bills above what the budget hold
// prices). Here also: only the Messages fields below travel (a LiteLLM routing or test field such as fallbacks,
// model_group, mock_response or api_base would steer the gateway), metadata stays behind, and a body nested past the
// gate's depth (it fails closed past 64 levels) is not sent.
const OTHER_CAP_FIELDS = ['max_completion_tokens', 'max_output_tokens', 'maxTokens', 'inferenceConfig', 'generationConfig'];
const BODY_FIELDS = new Set(['model', 'messages', 'system', 'max_tokens', 'stream', 'temperature', 'top_p', 'top_k', 'stop_sequences', 'tools', 'tool_choice', 'thinking']);
const DROPPED_FIELDS = new Set(['metadata']);
const MAX_DEPTH = 60;

/** A copy of `v` with every cache_control key removed, at any depth; throws past MAX_DEPTH. @param {unknown} v @param {number} depth @returns {unknown} */
function withoutCacheControl(v, depth) {
  if (v === null || typeof v !== 'object') return v;
  if (depth > MAX_DEPTH) throw new RangeError('too deep');
  if (Array.isArray(v)) return v.map((x) => withoutCacheControl(x, depth + 1));
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [k, x] of Object.entries(v)) if (k !== 'cache_control') out[k] = withoutCacheControl(x, depth + 1);
  return out;
}

/**
 * The body as the gateway's palace gate takes it, or why it cannot be made to fit. Never echoes a client string into
 * the reason except a plain field name.
 * @param {any} msg @returns {{ body: Record<string, unknown>, why: null } | { body: null, why: string }}
 */
export function overflowBody(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return { body: null, why: 'the body is not a JSON object' };
  if (OTHER_CAP_FIELDS.some((f) => Object.hasOwn(msg, f))) return { body: null, why: 'an output cap other than max_tokens (the gateway prices max_tokens alone)' };
  if (!Number.isSafeInteger(msg.max_tokens) || msg.max_tokens <= 0) return { body: null, why: 'max_tokens must be a positive integer (the gateway prices exactly that output)' };
  if (Object.hasOwn(msg, 'extra_body')) return { body: null, why: 'extra_body (the gateway refuses it)' };
  const odd = Object.keys(msg).filter((k) => !BODY_FIELDS.has(k) && !DROPPED_FIELDS.has(k));
  if (odd.length) {
    const named = odd.filter((k) => /^[A-Za-z0-9_]{1,40}$/.test(k)).slice(0, 3);
    return { body: null, why: `a body field the gateway route does not take (${named.length ? named.join(', ') : 'unnamed'})` };
  }
  /** @type {Record<string, unknown>} */
  const body = {};
  try {
    for (const [k, v] of Object.entries(msg)) if (BODY_FIELDS.has(k)) body[k] = withoutCacheControl(v, 1);
  } catch {
    return { body: null, why: 'the body is nested too deep for the gateway (it fails closed past 64 levels)' };
  }
  return { body, why: null };
}

/**
 * Whether a request comes from Claude Code, which never overflows, listed or not: a user-agent claude-cli/..., an
 * x-claude-code-session-id header present (empty included), x-app: cli, or an anthropic-beta naming a claude-code-* or
 * oauth-* beta. Wider than failover.js isClaudeCode on purpose: here a false positive costs a 429, a false negative
 * spends the overflow credit on an agent lane. Header names as node gives them (lowercase).
 * @param {Record<string, any>} h
 */
export function isClaudeCodeClient(h) {
  const one = (/** @type {unknown} */ v) => (Array.isArray(v) ? v.join(',') : v == null ? '' : String(v));
  if (/^claude-cli\//i.test(one(h['user-agent']).trim())) return true;
  if (h['x-claude-code-session-id'] != null) return true;
  if (one(h['x-app']).trim().toLowerCase() === 'cli') return true;
  return one(h['anthropic-beta']).split(',').some((b) => /^(claude-code-|oauth-)/i.test(b.trim()));
}

/** Whether `client` (a client-key name, or null for the shared key) is on overflow.apiClients. */
export function overflowListed(/** @type {ReturnType<typeof overflowPolicy>} */ policy, /** @type {string|null|undefined} */ client) {
  return policy.apiClients.includes(client || '(shared key)');
}

/** Whether a directory, or one above it, is a Syncthing folder (it holds .stfolder). @param {string} dir */
function inSyncedTree(dir) {
  let d = resolve(dir);
  for (;;) {
    if (existsSync(join(d, '.stfolder'))) return true;
    const up = dirname(d);
    if (up === d) return false;
    d = up;
  }
}

/**
 * The gateway's overflow virtual key, or why there is none. Read on each use, so a rotated file applies without a
 * restart; the value is never logged or returned in a message. A named overflow.apiKeyFile (the retired Console key)
 * refuses whatever else is set; TEAMCLAUDE_OVERFLOW_API_KEY is never read.
 * @param {ReturnType<typeof overflowPolicy>} policy @param {Record<string, string|undefined>} [env]
 * @returns {{ key: string, why: null } | { key: null, why: string }}
 */
export function overflowKey(policy, env = process.env) {
  if (policy.retiredKeyFile) return { key: null, why: 'overflow.apiKeyFile is retired (no static Console key after 12/15): remove it and name overflow.gatewayKeyFile' };
  if (policy.gatewayKeyFile) {
    const f = policy.gatewayKeyFile;
    let st;
    try { st = lstatSync(f); } catch { return { key: null, why: 'overflow.gatewayKeyFile cannot be read' }; }
    if (!st.isFile()) return { key: null, why: 'overflow.gatewayKeyFile is not a regular file' };
    if ((st.mode & 0o077) !== 0) return { key: null, why: 'overflow.gatewayKeyFile must be mode 0600 or tighter' };
    if (inSyncedTree(dirname(f))) return { key: null, why: 'overflow.gatewayKeyFile sits in a synced folder' };
    let text;
    try { text = readFileSync(f, 'utf8'); } catch { return { key: null, why: 'overflow.gatewayKeyFile cannot be read' }; }
    const key = text.trim();
    if (!key || /\s/.test(key)) return { key: null, why: 'overflow.gatewayKeyFile does not hold one key' };
    return { key, why: null };
  }
  const v = typeof env[OVERFLOW_KEY_ENV] === 'string' ? String(env[OVERFLOW_KEY_ENV]).trim() : '';
  if (v && !/\s/.test(v)) return { key: v, why: null };
  return { key: null, why: `no gateway key configured (overflow.gatewayKeyFile or ${OVERFLOW_KEY_ENV})` };
}

/**
 * Whether this request may overflow now (the seats are already known out), and if not, why.
 * @param {{ policy: ReturnType<typeof overflowPolicy>, state: OverflowState, method?: string, url?: string,
 *   provider?: string, pinned?: boolean, contentEncoding?: string|null }} a
 * @returns {{ ok: true } | { ok: false, why: string }}
 */
export function overflowEligibility(a) {
  const { policy } = a;
  if (a.method !== 'POST' || !/^\/v1\/messages(\?|$)/.test(a.url || '')) return { ok: false, why: 'not a messages request' };
  if (a.provider && a.provider !== 'anthropic') return { ok: false, why: 'not an Anthropic request' };
  if (a.pinned) return { ok: false, why: 'pinned to one account' };
  if (!policy.url) return { ok: false, why: /** @type {string} */ (policy.urlProblem) };
  if (a.contentEncoding && a.contentEncoding !== 'identity') return { ok: false, why: 'compressed body' };
  if (a.state.inFlight >= policy.maxConcurrent) return { ok: false, why: `busy (${a.state.inFlight}/${policy.maxConcurrent})` };
  return { ok: true };
}

/** Request headers the gateway gets (the client's own credentials, its betas and every proxy header stay behind). */
const PASS_HEADERS = ['content-type', 'accept', 'anthropic-version'];

/**
 * The headers sent to the gateway: the allow-list and the gateway key as a Bearer token (never x-api-key, the Anthropic
 * API's Console-key header).
 * @param {Record<string, any>} reqHeaders @param {string} key
 */
export function overflowHeaders(reqHeaders, key) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const h of PASS_HEADERS) {
    const v = reqHeaders[h];
    if (v == null) continue;
    out[h] = Array.isArray(v) ? v.join(',') : String(v);
  }
  out['content-type'] ??= 'application/json';
  out['anthropic-version'] ??= '2023-06-01';
  out.authorization = `Bearer ${key}`;
  return out;
}

/** Whole-number token counts from a usage object. @param {any} u */
function tokensOf(u) {
  const n = (/** @type {unknown} */ v) => (Number.isSafeInteger(v) && /** @type {number} */ (v) >= 0 ? /** @type {number} */ (v) : 0);
  if (!u || typeof u !== 'object') return { input: 0, output: 0, cacheCreation: 0, cacheRead: 0 };
  return { input: n(u.input_tokens), output: n(u.output_tokens), cacheCreation: n(u.cache_creation_input_tokens), cacheRead: n(u.cache_read_input_tokens) };
}

/**
 * Reads usage from an API answer as it passes, JSON or SSE, without holding more than one event (or, for JSON, the
 * bounded whole). message_start carries the input side, message_delta the output total so far: the last one wins.
 * @param {boolean} streamed
 */
export function createUsageTap(streamed, limit = 8 * 1024 * 1024) {
  let pending = '';
  let over = false;
  let usage = { input: 0, output: 0, cacheCreation: 0, cacheRead: 0 };
  /** @param {any} obj */
  const take = (obj) => {
    if (!obj || typeof obj !== 'object') return;
    if (obj.type === 'message_start') usage = tokensOf(obj.message?.usage);
    else if (obj.type === 'message_delta' && obj.usage) {
      const d = tokensOf(obj.usage);
      usage = { input: d.input || usage.input, output: d.output, cacheCreation: d.cacheCreation || usage.cacheCreation, cacheRead: d.cacheRead || usage.cacheRead };
    }
  };
  /** @param {string} ev */
  const event = (ev) => {
    const data = ev.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
    if (!data) return;
    try { take(JSON.parse(data)); } catch { /* not JSON */ }
  };
  return {
    /** @param {string} text */
    push(text) {
      if (over) return;
      pending = (pending + text).replace(/\r\n/g, '\n');
      if (streamed) {
        let i;
        while ((i = pending.indexOf('\n\n')) >= 0) { event(pending.slice(0, i)); pending = pending.slice(i + 2); }
      }
      if (pending.length > limit) { over = true; pending = ''; }
    },
    end() {
      if (!over && pending.trim()) {
        if (streamed) event(pending);
        else { try { usage = tokensOf(JSON.parse(pending)?.usage); } catch { /* not JSON */ } }
      }
      pending = '';
      return usage;
    },
  };
}

/** Counters for one proxy. */
export class OverflowState {
  constructor(now = () => Date.now()) {
    this._now = now;
    this.since = now();
    this.inFlight = 0;
    this.requests = 0;
    this.refused = 0;
    this.inputTokens = 0;
    this.outputTokens = 0;
    this.cacheCreationTokens = 0;
    this.cacheReadTokens = 0;
    /** @type {number|null} */
    this.lastAt = null;
    /** @type {Map<string, { requests: number, input_tokens: number, output_tokens: number }>} */
    this.byClient = new Map();
    this.lastSkipLogAt = 0;
  }
  /** One answer the API gave, with its usage. @param {string|null} client @param {ReturnType<typeof tokensOf>} u */
  note(client, u) {
    this.requests++;
    this.lastAt = this._now();
    this.inputTokens += u.input;
    this.outputTokens += u.output;
    this.cacheCreationTokens += u.cacheCreation;
    this.cacheReadTokens += u.cacheRead;
    const who = client || '(shared key)';
    const c = this.byClient.get(who) ?? { requests: 0, input_tokens: 0, output_tokens: 0 };
    c.requests++; c.input_tokens += u.input; c.output_tokens += u.output;
    // Bounded: names come from the configured client keys, but keep the map small whatever happens.
    if (this.byClient.has(who) || this.byClient.size < 200) this.byClient.set(who, c);
  }
  /** For /teamclaude/quota (snake case, like the rest of it). @param {ReturnType<typeof overflowPolicy>} policy @param {boolean} hasKey */
  snapshot(policy, hasKey) {
    return {
      enabled: policy.apiClients.length > 0 && !!policy.url && hasKey,
      clients: policy.apiClients,
      key: hasKey,
      requests: this.requests,
      refused: this.refused,
      in_flight: this.inFlight,
      input_tokens: this.inputTokens,
      output_tokens: this.outputTokens,
      cache_creation_input_tokens: this.cacheCreationTokens,
      cache_read_input_tokens: this.cacheReadTokens,
      by_client: Object.fromEntries(this.byClient),
      since: new Date(this.since).toISOString(),
      last_at: this.lastAt != null ? new Date(this.lastAt).toISOString() : null,
    };
  }
}
