// Local-model failover (JP, 2026-10-12): "automatically fail over when we run
// out of all Claude tokens". When no account can serve a request, it is served
// by a local model (llama-server's native Anthropic /v1/messages, or anything
// speaking it — LiteLLM included) instead of a 429, so agents degrade to slower
// and weaker instead of stopping. Fail-back is automatic: every request tries
// the Claude accounts first, and failover only answers what they cannot.
//
// Guards, each for a way the switch could hurt:
//   * hysteresis — only after the fleet has been unservable for afterSeconds,
//     or at once when every account is out of quota (nothing to wait for), so a
//     momentary 429 burst never drops a session onto the weak model;
//   * capacity — at most maxConcurrent failover requests (the local server has
//     few slots and other users); the rest get today's 429 and back off;
//   * context — a request that cannot fit the local window is not sent there;
//   * thinking — the local model is asked not to think (its thinking blocks
//     carry no signature, which Claude rejects after fail-back), and
//     prepareForClaude() repairs a conversation that came back from failover.
// Visibility: x-teamclaude-failover response header, the local model's own
// name in the response, a log line per request, and `failover` in status.

import { parseRequestJson } from './request-json.js';
/** @param {any} config */
export function failoverPolicy(config) {
  const f = config?.failover;
  const on = !!(f && typeof f === 'object' && f.enabled === true && typeof f.url === 'string' && f.url.trim());
  return {
    enabled: on,
    url: on ? String(f.url).trim().replace(/\/+$/, '') : null,
    model: typeof f?.model === 'string' && f.model.trim() ? f.model.trim() : 'qwen36-coder',
    apiKey: typeof f?.apiKey === 'string' && f.apiKey ? f.apiKey : null,
    afterSeconds: Number.isFinite(f?.afterSeconds) && f.afterSeconds >= 0 ? f.afterSeconds : 20,
    maxConcurrent: Number.isInteger(f?.maxConcurrent) && f.maxConcurrent >= 1 ? f.maxConcurrent : 1,
    contextTokens: Number.isInteger(f?.contextTokens) && f.contextTokens > 0 ? f.contextTokens : 131072,
    timeoutSeconds: Number.isFinite(f?.timeoutSeconds) && f.timeoutSeconds > 0 ? f.timeoutSeconds : 600,
    templateTokens: Number.isInteger(f?.templateTokens) && f.templateTokens >= 0 ? f.templateTokens : 2048,
    // Largest prompt failover will serve. A cold prefill of a long prompt holds
    // the local GPU's single slot for minutes and stalls its other users (HA
    // voice). Stays 64000; raise to 120000 only when BOTH hold: HA enforces an
    // entity allow-list, and a gpu1 HA config passes the safety gate ×10.
    maxPromptTokens: Number.isInteger(f?.maxPromptTokens) && f.maxPromptTokens > 0 ? f.maxPromptTokens : 64000,
    // Client-key names that never get a stand-in: they get the honest "no
    // capacity until <reset>" answer instead. 2026-10-25: the local model,
    // answering the lead's scheduled prompts as the lead, asked JP for
    // credentials and reported actions nobody took.
    excludeClients: Array.isArray(f?.excludeClients) ? f.excludeClients.filter((/** @type {unknown} */ c) => typeof c === 'string' && c) : [],
    // Client-key names that must only ever be served by Claude (2026-11-16: the stand-in answered
    // Squire, a browser-driving session, with JP at the keys). Never a stand-in, and when no Claude
    // seat can serve they get a retryable 503 overloaded_error (Claude Code retries it) instead of
    // the 429 that reads as a usage limit.
    claudeOnly: Array.isArray(f?.claudeOnly) ? f.claudeOnly.filter((/** @type {unknown} */ c) => typeof c === 'string' && c) : [],
    // The ONLY client-key names (or "(shared key)") a stand-in may answer (Sen 2026-11-24 round 1,
    // row bce0ab3d). Default none: a client is a stand-in consumer only when named here, never
    // because it does not look like an agent. 11-18..11-24 the stand-in answered 19 turns, every one
    // to serialhub's lanes, where a tool-less turn is a no-op the lane cannot tell from work.
    standInClients: Array.isArray(f?.standInClients) ? f.standInClients.filter((/** @type {unknown} */ c) => typeof c === 'string' && c) : [],
  };
}

/** The least room an answer needs in the local window. */
export const MIN_ANSWER_TOKENS = 1024;

/**
 * Rough input size of a request body in tokens. JSON with tool schemas and
 * prose runs ~4 bytes per token; digit-heavy text is denser, so this is an
 * estimate the local server's own refusal backs up, not a guarantee.
 * @param {number} bytes
 */
export function estimateInputTokens(bytes) { return Math.ceil(bytes / 4); }

/** Shared failover state for one proxy (plain, MITM and h2 listeners alike). */
export class FailoverState {
  constructor(now = () => Date.now()) {
    this._now = now;
    /** @type {number|null} when the fleet was first seen unable to serve */
    this.unavailableSince = null;
    /** @type {number|null} */
    this.lastUnservableAt = null;
    this.inFlight = 0;
    this.served = 0;
    this.refused = 0;
    /** @type {number|null} */
    this.lastAt = null;
    /** @type {string|null} */
    this.lastClient = null;
    /** Sessions a local model answered, with when: the only conversations
     * prepareForClaude may repair (provenance, not a guess from the body).
     * @type {Map<string, number>} */
    this.sessions = new Map();
    /** tool_use ids the local model emitted: per-turn evidence for the repair.
     * @type {Set<string>} */
    this.localToolIds = new Set();
  }
  /**
   * Record the tool_use ids in a local response, read structurally (any key
   * order): a JSON message's content blocks, or each SSE event's content block.
   * @param {string} text
   */
  noteLocalToolIds(text) {
    /** @param {any} block */
    const take = (block) => { if (block && block.type === 'tool_use' && typeof block.id === 'string') this.localToolIds.add(block.id); };
    /** @param {any} obj */
    const fromObj = (obj) => {
      if (!obj || typeof obj !== 'object') return;
      take(obj.content_block);
      if (Array.isArray(obj.content)) for (const b of obj.content) take(b);
      if (obj.message && Array.isArray(obj.message.content)) for (const b of obj.message.content) take(b);
    };
    const trimmed = text.trimStart();
    if (trimmed.startsWith('{')) {
      try { fromObj(JSON.parse(trimmed)); } catch { /* not one JSON document: read it as SSE below */ }
    }
    // SSE: an event's data may span several data: lines, joined with "\n" and
    // ended by a blank line — parse per event, not per line.
    /** @type {string[]} */
    let data = [];
    const flush = () => { if (data.length) { try { fromObj(JSON.parse(data.join('\n'))); } catch { /* not JSON */ } data = []; } };
    for (const line of text.split(/\r?\n/)) {
      if (line === '') { flush(); continue; }
      if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
    flush();
    // Bounded: drop the oldest beyond 20000 (Set keeps insertion order).
    for (const id of this.localToolIds) { if (this.localToolIds.size <= 20000) break; this.localToolIds.delete(id); }
  }
  /** @param {string|null|undefined} sessionId */
  noteServedSession(sessionId) {
    // In memory: after a restart a returning conversation is not repaired (a
    // turn mid tool-loop may then get one 400 from Claude before it moves on).
    if (!sessionId) return;
    const now = this._now();
    this.sessions.delete(sessionId);   // re-insert: an active session is the newest, never the first evicted
    this.sessions.set(sessionId, now);
    // Bounded: forget sessions older than a day, and keep at most 5000.
    if (this.sessions.size > 5000) for (const [k, t] of this.sessions) { if (now - t > 86_400_000 || this.sessions.size > 5000) this.sessions.delete(k); else break; }
  }
  /** @param {string|null|undefined} sessionId */
  servedLocally(sessionId) {
    const t = sessionId ? this.sessions.get(sessionId) : undefined;
    return t != null && this._now() - t < 86_400_000;
  }
  /** An account answered a request successfully: the fleet is back. */
  noteServable() { this.unavailableSince = null; }
  /**
   * No account could serve this request. A clock left running by an old blip
   * (nothing succeeded afterwards to reset it) restarts after a quiet gap, so a
   * momentary throttle hours later is not mistaken for a long outage.
   * @param {number} [quietGapMs] @returns {number} ms the fleet has been unservable
   */
  noteUnservable(quietGapMs = 60_000) {
    const now = this._now();
    if (this.lastUnservableAt != null && now - this.lastUnservableAt > quietGapMs) this.unavailableSince = null;
    this.lastUnservableAt = now;
    this.unavailableSince ??= now;
    return now - this.unavailableSince;
  }
  /** @param {ReturnType<typeof failoverPolicy>} policy */
  snapshot(policy) {
    const now = this._now();
    return {
      enabled: policy.enabled,
      model: policy.model,
      active: policy.enabled && this.lastAt != null && this.unavailableSince != null && now - this.lastAt < 120_000,
      since: this.unavailableSince != null ? new Date(this.unavailableSince).toISOString() : null,
      served: this.served,
      refused: this.refused,
      inFlight: this.inFlight,
      lastAt: this.lastAt != null ? new Date(this.lastAt).toISOString() : null,
      lastClient: this.lastClient,
    };
  }
}

/**
 * Whether this request may fail over now, and if not, why (for the log).
 * @param {{ policy: ReturnType<typeof failoverPolicy>, state: FailoverState, method?: string, url?: string,
 *   provider?: string, pinned?: boolean, allQuota: boolean, unservableMs: number, bodyBytes: number,
 *   maxTokens?: number, contentEncoding?: string|null, client?: string|null, userAgent?: string|null, claudeCodeSession?: string|string[]|null }} a
 * @returns {{ ok: true } | { ok: false, why: string }}
 */
export function failoverEligibility(a) {
  const { policy } = a;
  if (!policy.enabled) return { ok: false, why: 'off' };
  if (a.method !== 'POST' || !/^\/v1\/messages(\?|$)/.test(a.url || '')) return { ok: false, why: 'not a messages request' };
  if (a.provider && a.provider !== 'anthropic') return { ok: false, why: 'not an Anthropic request' };
  if (a.pinned) return { ok: false, why: 'pinned to one account' };
  // Named as everywhere else (fable.allow): a client-key name, or "(shared key)"
  // for the shared proxy key and key-less loopback.
  const who = a.client || '(shared key)';
  if (policy.excludeClients?.includes(who)) return { ok: false, why: `client "${who}" is excluded from failover` };
  if (policy.claudeOnly?.includes(who)) return { ok: false, why: `client "${who}" is Claude-only` };
  // An agent must never get a stand-in turn (Sen 2026-11-23 18:46, row bce0ab3d): it is tool-less,
  // so the lane ends its turn on a no-op, not knowing. Eligibility is positive: the client's key is
  // named in failover.standInClients. Everyone else gets the honest no-capacity answer, which
  // quota_resume reads and resumes at the reset.
  if (!policy.standInClients?.includes(who)) return { ok: false, why: `client "${who}" is not a stand-in consumer (failover.standInClients)` };
  // Belt and braces for a named key: a request carrying a marker only Claude Code sends is refused.
  if (isClaudeCode(a.userAgent, a.claudeCodeSession)) return { ok: false, why: 'a Claude Code agent (the tool-less stand-in would answer it with a no-op turn)' };
  if (a.contentEncoding && a.contentEncoding !== 'identity') return { ok: false, why: 'compressed body' };
  if (!a.allQuota && a.unservableMs < policy.afterSeconds * 1000) return { ok: false, why: `fleet unservable for ${Math.round(a.unservableMs / 1000)}s < ${policy.afterSeconds}s` };
  // Best effort, not a guarantee (see estimateInputTokens). A request that
  // still overflows is rejected by the local server, which serveFromFailover
  // turns into a 429.
  // Fit is decided by the local tokenizer in serveFromFailover (the byte
  // estimate only when it cannot be asked), not here.
  if (a.state.inFlight >= policy.maxConcurrent) return { ok: false, why: `local model busy (${a.state.inFlight}/${policy.maxConcurrent})` };
  return { ok: true };
}

/**
 * Whether a request carries a marker reserved to Claude Code (any entrypoint: cli, sdk-ts, ...):
 * a user-agent `claude-cli/<version> (...)`, or an `x-claude-code-session-id` header PRESENT, with
 * any value, empty included (xreview round 2). Either is enough. Not `x-app: cli`: that name is
 * generic, and a non-Claude client may send it. This is the second line only; the first is
 * failover.standInClients.
 * @param {string|null|undefined} userAgent @param {string|string[]|null|undefined} claudeCodeSession
 */
export function isClaudeCode(userAgent, claudeCodeSession) {
  return /^claude-cli\//i.test(String(userAgent || '')) || claudeCodeSession != null;
}

/**
 * The request body as the local model gets it: its model name, no thinking
 * (its blocks would be unsigned), and no unsigned thinking from earlier turns.
 * max_tokens is clamped to the room the input leaves in the local window.
 * @param {Buffer} body @param {string} model @param {number} [contextTokens]
 * @param {number|null} [inputTokens]  the local tokenizer's count, when known
 * @returns {Buffer|null} null when the body is not a JSON object
 */
export function bodyForFailover(body, model, contextTokens = 131072, inputTokens = null) {
  let obj;
  try { obj = parseRequestJson(body); } catch { return null; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  obj.model = model;
  const room = contextTokens - (inputTokens ?? estimateInputTokens(body.length));
  if (Number.isFinite(obj.max_tokens) && obj.max_tokens > room) obj.max_tokens = Math.max(MIN_ANSWER_TOKENS, room);
  delete obj.thinking;
  obj.chat_template_kwargs = { ...(obj.chat_template_kwargs || {}), enable_thinking: false };
  stripUnsignedThinking(obj);
  // No tools, ever: a stand-in that can call tools (or describe calling them)
  // reads as the real session acting. Earlier tool traffic stays in the
  // conversation as plain text, so the local server never sees tool blocks
  // without a schema for them.
  delete obj.tools;
  delete obj.tool_choice;
  delete obj.mcp_servers;
  delete obj.container;
  flattenToolBlocks(obj);
  obj.system = withStandInNote(obj.system, model);
  return Buffer.from(JSON.stringify(obj), 'utf8');
}

/** The system note every stand-in turn carries. @param {string} model */
export function standInNote(model) {
  return `You are ${model}, a local stand-in model answering only because every Claude account is out of quota. `
    + 'You have NO tools: you cannot read files, run commands, browse, send messages, post anywhere or change anything, '
    + 'and nothing you write is acted on. Never claim or imply that you did any of those things, and never ask for '
    + 'credentials or secrets. Answer briefly from the conversation alone, and say plainly what you could not do.';
}

/** @param {unknown} system @param {string} model */
function withStandInNote(system, model) {
  const note = standInNote(model);
  if (typeof system === 'string' && system) return `${system}\n\n${note}`;
  if (Array.isArray(system)) return [...system, { type: 'text', text: note }];
  return note;
}

/** @param {string} s @param {number} n */
const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}… [${s.length - n} more characters]` : s);

/** A tool result's content as text. @param {unknown} content */
function toolResultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((/** @type {any} */ b) => (b?.type === 'text' ? String(b.text ?? '') : `[${b?.type || 'block'} omitted]`)).join('\n');
}

/** Rewrite every tool block in the conversation as a text block. @param {any} obj */
function flattenToolBlocks(obj) {
  for (const m of Array.isArray(obj?.messages) ? obj.messages : []) {
    if (!Array.isArray(m?.content)) continue;
    m.content = m.content.map((/** @type {any} */ b) => {
      const t = b?.type;
      if (typeof t === 'string' && t.endsWith('tool_use')) {
        return { type: 'text', text: `[earlier tool call ${String(b.name ?? '')}: ${clip(JSON.stringify(b.input ?? {}), 2000)}]` };
      }
      if (t === 'tool_result' || (typeof t === 'string' && t.endsWith('_tool_result'))) {
        return { type: 'text', text: `[earlier tool result${b.is_error ? ' (error)' : ''}]\n${clip(toolResultText(b.content), 8000)}` };
      }
      return b;
    });
  }
}

// ── Answer rewriting: the stand-in says what it is, first ──────────────

/** The model name a stand-in answer reports. */
export const FAILOVER_LABEL = 'qwen (failover)';

/** The fixed first line of every stand-in answer. @param {string} model */
export function failoverWarning(model) {
  return `⚠ FAILOVER: local ${model} served this turn; no tools ran; treat as unavailable`;
}

/** Largest single SSE event, and largest JSON answer, the rewriter will hold. */
export const FAILOVER_EVENT_LIMIT = 1024 * 1024;
export const FAILOVER_JSON_LIMIT = 8 * 1024 * 1024;

/** A tool call the stand-in tried to make, as text: shown, never run. @param {any} block */
const triedTool = (block) => `[the stand-in tried to call ${clip(String(block?.name ?? 'a tool'), 200)}; nothing ran]`;

// ── Allow-lists (Claude Security F41, 2026-12-11) ───────────────────────
// Everything the local server sends is untrusted: it may be the operator's llama-server, or whatever answers on a
// plain-HTTP link to it. So nothing it sends is re-serialised as it came: every event, message and block the client
// sees is BUILT here from the fields below, and anything else (another block or delta type, a field the SDK would
// act on, a second message_start, an index that is not a small whole number) is dropped.

/** Stop reasons a stand-in answer may end with; tool_use and anything unknown become end_turn. */
const STOP_REASONS = new Set(['end_turn', 'max_tokens', 'stop_sequence']);
/** @param {any} r */
const stopReason = (r) => (r === null || r === undefined ? null : STOP_REASONS.has(r) ? r : 'end_turn');
/** Only the top-level whole-number counters of a usage object. @param {any} u */
function usageOf(u) {
  /** @type {Record<string, number>} */
  const out = {};
  if (!u || typeof u !== 'object' || Array.isArray(u)) return out;
  for (const k of ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']) {
    if (Number.isSafeInteger(u[k]) && u[k] >= 0) out[k] = u[k];
  }
  return out;
}
/** @param {any} v @param {number} n */
const str = (v, n) => (typeof v === 'string' ? clip(v, n) : '');
/** A content-block index the rewriter accepts from the local server. @param {any} i */
const okIndex = (i) => Number.isInteger(i) && i >= 0 && i < 4096;
/**
 * One content block of the local model's answer, rebuilt: text and thinking keep only their own fields, a tool call
 * of any kind becomes text saying it did not run, and every other block is dropped (null).
 * The limit only guards the string helper: the caller has already bounded the whole event or answer.
 * @param {any} b @param {number} limit @returns {{ kind: 'text'|'thinking'|'redacted', block: object }|null}
 */
function blockOf(b, limit) {
  const t = b?.type;
  if (t === 'text') return { kind: 'text', block: { type: 'text', text: str(b.text, limit) } };
  if (t === 'thinking') {
    return { kind: 'thinking', block: { type: 'thinking', thinking: str(b.thinking, limit), ...(typeof b.signature === 'string' ? { signature: b.signature } : {}) } };
  }
  if (t === 'redacted_thinking' && typeof b.data === 'string') return { kind: 'redacted', block: { type: 'redacted_thinking', data: b.data } };
  if (typeof t === 'string' && t.endsWith('tool_use')) return { kind: 'text', block: { type: 'text', text: triedTool(b) } };
  return null;
}

/**
 * The local model's whole JSON answer, rewritten: its `model` is
 * FAILOVER_LABEL, the warning is its first block, and any tool call it made is
 * text. Null when the body is not a successful message — the caller then
 * answers as if failover had not run, so nothing unlabelled ever reaches the
 * client (it is called before any header is sent).
 * @param {string} model @param {string} text @returns {string|null}
 */
export function rewriteFailoverJson(model, text) {
  let obj;
  try { obj = JSON.parse(text); } catch { return null; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) || obj.type !== 'message' || !Array.isArray(obj.content)) return null;
  // rebuilt from the allow-lists, never re-serialised as it came (F41)
  return JSON.stringify({
    id: str(obj.id, 200),
    type: 'message',
    role: 'assistant',
    model: FAILOVER_LABEL,
    content: [
      { type: 'text', text: `${failoverWarning(model)}\n\n` },
      ...obj.content.map((/** @type {any} */ b) => blockOf(b, FAILOVER_JSON_LIMIT)).filter(Boolean).map((/** @type {any} */ b) => b.block),
    ],
    stop_reason: stopReason(obj.stop_reason),
    stop_sequence: typeof obj.stop_sequence === 'string' ? obj.stop_sequence : null,
    usage: usageOf(obj.usage),
  });
}

/**
 * Rewrites the local model's SSE answer on its way to the client. Every event the client gets is BUILT here from the
 * allow-lists above (F41); nothing the local server sends is passed on as it came.
 *   * The client always sees one labelled message_start (model FAILOVER_LABEL, empty content) and then the warning as
 *     text block 0, before any other content or end of message. If the server's first event is not message_start, a
 *     message_start is made up for it, and a later one from the server is dropped. A message_start never carries
 *     content here: blocks arrive only through content_block_start, where they are checked.
 *   * Blocks are numbered here, 1, 2, … in the order they start, so they line up with an accumulator that appends.
 *     An index that is not a whole number 0..4095 is dropped. A second start on an index closes the first block and
 *     drops the index from then on: which block a later delta belongs to cannot be known.
 *   * A tool call of any kind becomes a text block saying it did not run; its input is dropped; stop_reason tool_use,
 *     and any stop reason not on the list, becomes end_turn. The client still knows its tools and would run a call
 *     it was handed.
 *   * After message_stop or error nothing more is sent, and the rest of the body is discarded unread (so an oversized
 *     event after the end cannot cost the client what came before it). An error is passed on with the failover label
 *     in its message, so a failure is never mistaken for an answer from Claude; an error that comes first is the one
 *     case with no envelope or warning, as it is not an answer. A ping is sent only once the envelope has been.
 *   * An event whose data is not JSON, of an unknown type, or over FAILOVER_EVENT_LIMIT is not sent; the oversized one
 *     throws, and the caller cuts the stream rather than hold it.
 * Usage keeps only its four whole-number counters, and a message_start's own content is not kept: intended
 * restrictions, since the local model's answer is only ever shown as text.
 * Line endings are normalised on the held text, so a CRLF split across chunks still ends an event.
 * @param {string} model
 * @returns {{ push: (text: string) => string, end: () => string }}
 */
export function createFailoverRewriter(model) {
  const warning = `${failoverWarning(model)}\n\n`;
  let pending = '';
  let started = false;   // the labelled message_start and the warning block have been sent
  let ended = false;     // message_stop or error has been sent: nothing follows
  /**
   * Upstream index → the block as the client sees it: its own index and kind; 'tool' and 'gone' take no deltas.
   * @type {Map<number, { out: number, kind: 'text'|'thinking'|'redacted'|'tool'|'gone', open: boolean }>}
   */
  const blocks = new Map();
  let next = 1;
  /** @param {string} type @param {any} data */
  const sse = (type, data) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  /** The labelled envelope and the warning, once: before anything else the client is sent. @param {any} [m] */
  const open = (m = {}) => {
    if (started) return '';
    started = true;
    return sse('message_start', { type: 'message_start', message: { id: str(m.id, 200), type: 'message', role: 'assistant',
      model: FAILOVER_LABEL, content: [], stop_reason: null, stop_sequence: null, usage: usageOf(m.usage) } })
      + sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
      + sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: warning } })
      + sse('content_block_stop', { type: 'content_block_stop', index: 0 });
  };
  /** The client-side delta for a block of this kind, or null (dropped). @param {string} kind @param {any} d */
  function deltaOf(kind, d) {
    if (kind === 'text' && d?.type === 'text_delta' && typeof d.text === 'string') return { type: 'text_delta', text: d.text };
    if (kind === 'thinking' && d?.type === 'thinking_delta' && typeof d.thinking === 'string') return { type: 'thinking_delta', thinking: d.thinking };
    if (kind === 'thinking' && d?.type === 'signature_delta' && typeof d.signature === 'string') return { type: 'signature_delta', signature: d.signature };
    return null;   // a tool call's input, a citation, or anything not shaped for its block
  }
  /** @param {string} ev */
  function rewrite(ev) {
    // (never called after the end: push() and end() stop reading there)
    if (ev.length > FAILOVER_EVENT_LIMIT) throw new Error('an event from the local model exceeded the size limit');
    const lines = ev.split('\n');
    const dataLines = lines.filter(l => l.startsWith('data:'));
    if (!dataLines.length) return '';   // comments and bare event names carry nothing to show
    let obj;
    try { obj = JSON.parse(dataLines.map(l => l.replace(/^data: ?/, '')).join('\n')); } catch { return ''; }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return '';
    const type = obj.type;
    if (type === 'message_start') return open(obj.message && typeof obj.message === 'object' ? obj.message : {});
    if (type === 'content_block_start' || type === 'content_block_delta' || type === 'content_block_stop') {
      if (!okIndex(obj.index)) return '';
      const upstream = obj.index;
      const known = blocks.get(upstream);
      if (type === 'content_block_start') {
        if (known) {   // a second start on this index: close the first block, and take nothing more on the index
          const was = known.open && known.out >= 0;
          known.open = false; known.kind = 'gone';
          return was ? sse('content_block_stop', { type: 'content_block_stop', index: known.out }) : '';
        }
        const b = blockOf(obj.content_block, FAILOVER_EVENT_LIMIT);
        if (!b) { blocks.set(upstream, { out: -1, kind: 'gone', open: false }); return ''; }
        const pre = open();
        const isTool = typeof obj.content_block?.type === 'string' && obj.content_block.type.endsWith('tool_use');
        const out = next++;
        blocks.set(upstream, { out, kind: isTool ? 'tool' : b.kind, open: true });
        if (isTool) {   // an empty text block, then the note as its one delta
          return pre + sse('content_block_start', { type: 'content_block_start', index: out, content_block: { type: 'text', text: '' } })
            + sse('content_block_delta', { type: 'content_block_delta', index: out, delta: { type: 'text_delta', text: /** @type {any} */ (b.block).text } });
        }
        return pre + sse('content_block_start', { type: 'content_block_start', index: out, content_block: b.block });
      }
      if (!known || !known.open) return '';   // never started here, dropped, or already stopped
      if (type === 'content_block_stop') {
        known.open = false;
        return sse('content_block_stop', { type: 'content_block_stop', index: known.out });
      }
      const delta = deltaOf(known.kind, obj.delta);
      return delta ? sse('content_block_delta', { type: 'content_block_delta', index: known.out, delta }) : '';
    }
    if (type === 'message_delta') {
      const d = obj.delta && typeof obj.delta === 'object' ? obj.delta : {};
      return open() + sse('message_delta', { type: 'message_delta', delta: { stop_reason: stopReason(d.stop_reason),
        stop_sequence: typeof d.stop_sequence === 'string' ? d.stop_sequence : null }, usage: usageOf(obj.usage) });
    }
    if (type === 'message_stop') {
      const pre = open();
      ended = true;
      return pre + sse('message_stop', { type: 'message_stop' });
    }
    if (type === 'ping') return started ? sse('ping', { type: 'ping' }) : '';   // never ahead of the envelope
    if (type === 'error') {
      ended = true;
      const e = obj.error && typeof obj.error === 'object' ? obj.error : {};
      return sse('error', { type: 'error', error: { type: str(e.type, 100) || 'api_error', message: `${FAILOVER_LABEL}: ${str(e.message, 2000)}` } });
    }
    return '';   // any other event type
  }
  return {
    push(text) {
      if (ended) return '';   // after message_stop or error the rest of the body is discarded unread
      pending = (pending + text).replace(/\r\n/g, '\n');
      let out = '';
      let i;
      while (!ended && (i = pending.indexOf('\n\n')) >= 0) {
        const ev = pending.slice(0, i);
        pending = pending.slice(i + 2);
        if (ev.trim()) out += rewrite(ev);   // rewrite() refuses an event over the limit before parsing it
      }
      if (ended) { pending = ''; return out; }
      if (pending.length > FAILOVER_EVENT_LIMIT) throw new Error('an event from the local model exceeded the size limit');
      return out;
    },
    end() {
      const rest = pending.replace(/\r$/, '');
      pending = '';
      return rest.trim() && !ended ? rewrite(rest) : '';
    },
  };
}

/** Remove thinking blocks with no signature from every message. @param {any} obj @returns {boolean} changed */
function stripUnsignedThinking(obj) {
  let changed = false;
  for (const m of Array.isArray(obj?.messages) ? obj.messages : []) {
    if (!Array.isArray(m?.content)) continue;
    const kept = m.content.filter((/** @type {any} */ b) => !(b && b.type === 'thinking' && !b.signature));
    if (kept.length !== m.content.length) {
      // A message that held only unsigned thinking must not become empty: the
      // API rejects empty content.
      m.content = kept.length ? kept : [{ type: 'text', text: '(no content)' }];
      changed = true;
    }
  }
  return changed;
}

/**
 * A conversation that comes back to Claude after failover turns, repaired so
 * Claude accepts it:
 *   * unsigned thinking blocks (from a local model) are removed — Claude
 *     rejects a thinking block whose signature it cannot verify;
 *   * with thinking enabled, the last assistant turn must open with a thinking
 *     block when it carries tool_use; a local turn never does, so when that
 *     turn is provably local (its tool_use id is one the local model was
 *     recorded emitting) thinking is switched off for that one request instead
 *     of answering 400.
 * Called only for sessions FailoverState.servedLocally() knows a local model
 * answered (provenance); every other conversation is never touched. Within
 * such a session, anything that needs no repair is left byte-for-byte.
 * @param {Buffer} body @param {(id: string) => boolean} [isLocalToolId]
 * @returns {{ body: Buffer, changed: boolean, droppedThinking: boolean }}
 */
export function prepareForClaude(body, isLocalToolId = () => false) {
  const same = { body, changed: false, droppedThinking: false };
  const text = body.toString('utf8');
  if (!text.includes('"thinking"') && !text.includes('"tool_use"')) return same;
  let obj;
  try { obj = JSON.parse(text); } catch { return same; }
  if (!obj || typeof obj !== 'object' || !Array.isArray(obj.messages)) return same;
  let changed = stripUnsignedThinking(obj);
  let droppedThinking = false;
  const thinkingOn = obj.thinking && typeof obj.thinking === 'object' && obj.thinking.type && obj.thinking.type !== 'disabled';
  if (thinkingOn) {
    const lastAssistant = [...obj.messages].reverse().find((/** @type {any} */ m) => m?.role === 'assistant');
    const blocks = Array.isArray(lastAssistant?.content) ? lastAssistant.content : null;
    // Only on evidence the turn is the local model's: a tool_use id the local
    // model was recorded emitting (FailoverState.noteLocalToolIds). Never
    // because thinking is merely absent — under adaptive thinking Claude may
    // skip it on a turn — and never from an id's naming convention.
    const localToolUse = blocks && blocks.some((/** @type {any} */ b) => b?.type === 'tool_use' && typeof b.id === 'string' && isLocalToolId(b.id));
    if (localToolUse && !(blocks[0]?.type === 'thinking' || blocks[0]?.type === 'redacted_thinking')) {
      delete obj.thinking;
      droppedThinking = true;
      changed = true;
    }
  }
  return changed ? { body: Buffer.from(JSON.stringify(obj), 'utf8'), changed, droppedThinking } : same;
}

/**
 * The input size for the local window: the local server's own count of the
 * request JSON (llama-server /tokenize) plus 5%, plus a fixed allowance for
 * its chat template's framing (failover.templateTokens). The JSON carries the
 * tool schemas and content the template renders, so this bounds the prompt
 * for the supported templates. null when it cannot be asked — the caller then
 * uses the byte estimate plus the same allowance.
 * @param {ReturnType<typeof failoverPolicy>} policy @param {string} text @param {AbortSignal} [signal]
 * @returns {Promise<number|null>}
 */
export async function countLocalTokens(policy, text, signal) {
  try {
    /** @type {Record<string, string>} */
    const headers = { 'content-type': 'application/json' };
    if (policy.apiKey) { headers['x-api-key'] = policy.apiKey; headers.authorization = `Bearer ${policy.apiKey}`; }
    const sigs = [AbortSignal.timeout(15_000)];
    if (signal) sigs.push(signal);
    const r = await fetch(`${policy.url}/tokenize`, { method: 'POST', headers, body: JSON.stringify({ content: text }), signal: AbortSignal.any(sigs), redirect: 'error' });
    if (!r.ok) { await r.body?.cancel().catch(() => {}); return null; }
    const j = /** @type {any} */ (await r.json());
    return Array.isArray(j?.tokens) ? Math.ceil(j.tokens.length * 1.05) + policy.templateTokens : null;
  } catch { return null; }
}
