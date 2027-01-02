// Banked Claude usage-limit resets: reading the grant a spent account holds, and
// spending one at the pool-dry refusal when the operator has armed
// `autoRedeemResets` — the same switch, the same moment and the same
// per-account exemption as the Codex reset credits.
//
// The Codex counterpart is codex-reset-credits.js. Anthropic's version differs
// in ways that matter for a call that cannot be undone:
//
//  - The grants live in the usage payload's `cedar_ember` block, which is only
//    filled in for a caller that asks with `?cedar_ember=1` and identifies as
//    Claude Code; anything else reads `eligible: false, ineligible_reason:
//    "surface"`, a statement about the caller and not the account.
//  - Spending names a grant, and only the payload's `next_grant_id` may be
//    spent; the endpoint is organization-scoped
//    (POST /api/organizations/<orgUuid>/reset_rate_limits), and the body is
//    `{ program: "cedar_ember", grant_id, request_id }`.
//  - The verdict is in the body's `result`: `reset` (spent, windows cleared),
//    `already_used` (this request id already went through), `not_limited`,
//    `cooldown`, `ineligible`, `unavailable` (nothing spent). A non-2xx or a
//    lost connection is no verdict at all, over a POST that may have spent the
//    grant — so the request id is kept and replayed, and the fleet holds off.
//
// Shapes read from Claude Code 2.1.290's own client and confirmed against a
// live redemption on 2026-10-10 (`result: "reset"`, `cleared: [five_hour,
// seven_day, seven_day_overage_included]`, `resets_left: 0`).

import { randomUUID } from 'node:crypto';
import { atWall, NEAR_EXPIRY_MS, outOfRotation } from './reset-rules.js';

import { weeklyBucketForModel } from './model.js';
import { USAGE_URL, OAUTH_USAGE_BETA, USAGE_USER_AGENT, normalizeUsagePayload } from './oauth.js';
import { isClaudeSeat, issuedByAnthropic } from './provider.js';
import { safeLine, maskedLine, refreshFailureText } from './safe-text.js';
import { proxyFetch } from './upstream-fetch.js';

export const CLAUDE_RESET_PROGRAM = 'cedar_ember';
const RESET_HOST = 'https://api.anthropic.com';
const GRANT_ID = /^[a-z0-9_-]{1,40}$/;

// After a spend that worked: long enough that one dry pool costs one reset,
// short enough that a pool dry again tomorrow is asked again.
export const SUCCESS_HOLD_MS = 60 * 60 * 1000;
// After a verdict we never read: the grant may be spent, so nothing else is.
export const UNKNOWN_HOLD_MS = 30 * 60 * 1000;
// The longest fleet hold the redeemer arms (restore bounds a saved hold by it, upstream b3d7e93).
export const LONGEST_RESET_HOLD_MS = Math.max(SUCCESS_HOLD_MS, UNKNOWN_HOLD_MS);
// After upstream said "nothing to do here" for this account.
export const DECLINED_COOLDOWN_MS = 30 * 60 * 1000;
// The verdicts the endpoint is known to give. Anything else (no `result`, a new word) over a 2xx is no
// verdict we can read, so it is handled like a lost answer: the grant may be spent.
const KNOWN_RESULTS = new Set(['reset', 'already_used', 'not_limited', 'cooldown', 'ineligible', 'unavailable']);
// After an account turned out to hold nothing usable. Longer than the 'expiring' rule's window
// (reset-rules.js NEAR_EXPIRY_MS): a grant that turns usable inside it can expire unspent, an exception
// written down there and pinned by test/reset-expiring.test.js; kept as approved.
export const NOTHING_COOLDOWN_MS = 6 * 60 * 60 * 1000;
export const CLAUDE_REDEEM_BUDGET_MS = 15_000;
// The operator's single-seat spend is not racing a waiting request: room for a token refresh, a
// status read, the claim and the re-read.
export const CLAUDE_MANUAL_REDEEM_BUDGET_MS = 45_000;
// The automatic rules (reset-rules.js): at most one rule spend per seat per this long.
export const RULE_SPACING_MS = 24 * 60 * 60 * 1000;

/** @param {Record<string, any>} account */
function headers(account) {
  return {
    Authorization: `Bearer ${account.credential}`,
    'anthropic-beta': OAUTH_USAGE_BETA,
    'User-Agent': USAGE_USER_AGENT,
    Accept: 'application/json',
  };
}

/** @param {unknown} v */
const isoMs = v => {
  if (typeof v !== 'string') return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
};

/** @param {unknown} v */
const names = v => (Array.isArray(v) ? v.filter(x => typeof x === 'string' && x.length <= 64) : []);

/**
 * The `cedar_ember` block as the redeemer reasons about it, or null when the
 * payload says nothing usable. Unlike oauth.js's `bankedResets`, this keeps the
 * grant ids: it exists to spend one.
 *
 * @param {any} block
 */
export function parseResetStatus(block) {
  if (!block || typeof block !== 'object' || typeof block.eligible !== 'boolean') return null;
  const grants = (Array.isArray(block.grants) ? block.grants : []).flatMap((/** @type {any} */ g) => {
    if (!g || typeof g !== 'object' || typeof g.id !== 'string' || !GRANT_ID.test(g.id)) return [];
    const left = Number(g.resets_left);
    return [{
      id: g.id,
      resetsLeft: Number.isInteger(left) && left > 0 ? left : 0,
      clears: names(g.clears),
      usableNow: g.usable_now === true,
      paused: g.paused === true,
      endsAt: isoMs(g.ends_at),
    }];
  });
  const next = typeof block.next_grant_id === 'string' && grants.some((/** @type {{ id: string }} */ g) => g.id === block.next_grant_id) ? block.next_grant_id : null;
  return {
    eligible: block.eligible,
    ineligibleReason: typeof block.ineligible_reason === 'string' ? safeLine(block.ineligible_reason, 32) : null,
    atLimit: block.at_limit === true,
    exhausted: names(block.exhausted),
    nextGrantId: next,
    cooldownUntil: isoMs(block.cooldown_until),
    grants,
  };
}

/** @typedef {NonNullable<ReturnType<typeof parseResetStatus>>} ResetStatus */

/**
 * The grant a claim would spend: only `next_grant_id`, and only while it can be
 * used. Null when there is none.
 *
 * @param {ResetStatus|null} status
 * @param {number} [now]
 */
export function claimableGrant(status, now = Date.now()) {
  if (!status?.eligible || !status.nextGrantId) return null;
  const g = status.grants.find((/** @type {{ id: string }} */ x) => x.id === status.nextGrantId);
  if (!g || g.resetsLeft < 1 || !g.usableNow || g.paused) return null;
  if (g.endsAt != null && g.endsAt <= now) return null;
  return g;
}

/**
 * Read one account's reset status (and, from the same payload, its usage — so
 * the caller can re-apply quota after a reset without a second request).
 *
 * @param {Record<string, any>} account
 * @param {{ fetchImpl?: Function, timeoutMs?: number }} [opts]
 */
export async function fetchClaudeResetStatus(account, { fetchImpl = proxyFetch, timeoutMs = 10_000 } = {}) {
  // the sink refuses a non-seat itself, whatever its caller checked (scan F2, xreview PR 139 r1): a backend's
  // key (oauth + upstream) never becomes a Bearer to Anthropic
  if (!issuedByAnthropic(account)) return { error: 'not an Anthropic credential' };
  if (!account?.credential) return { error: 'no credential' };
  try {
    const res = await fetchImpl(USAGE_URL, { headers: headers(account), signal: AbortSignal.timeout(timeoutMs), routing: account.routing ?? null });
    if (!res.ok) return { error: `HTTP ${res.status}`, status: res.status };
    const data = await res.json();
    return { reset: parseResetStatus(data?.cedar_ember), usage: normalizeUsagePayload(data) };
  } catch (/** @type {any} */ err) {
    return { error: safeLine(err?.message || String(err), 120), status: null };
  }
}

/**
 * Spend one grant. The single irreversible call in this file. `requestId` must
 * be replayed after an unread answer, never re-minted.
 *
 * @param {Record<string, any>} account
 * @param {{ grantId: string, requestId: string }} claim
 * @param {{ fetchImpl?: Function, timeoutMs?: number }} [opts]
 */
export async function claimClaudeReset(account, { grantId, requestId }, { fetchImpl = proxyFetch, timeoutMs = 20_000 } = {}) {
  if (!issuedByAnthropic(account)) return { error: 'not an Anthropic credential' };   // as fetchClaudeResetStatus (scan F2)
  if (!account?.credential || !account?.orgUuid) return { error: 'missing Claude account identity' };
  if (!GRANT_ID.test(grantId) || !/^[A-Za-z0-9_-]{1,64}$/.test(requestId)) return { error: 'malformed grant or request id' };
  try {
    const res = await fetchImpl(`${RESET_HOST}/api/organizations/${encodeURIComponent(account.orgUuid)}/reset_rate_limits`, {
      method: 'POST',
      headers: { ...headers(account), 'Content-Type': 'application/json' },
      body: JSON.stringify({ program: CLAUDE_RESET_PROGRAM, grant_id: grantId, request_id: requestId }),
      signal: AbortSignal.timeout(timeoutMs),
      routing: account.routing ?? null,
    });
    if (!res.ok) return { error: `HTTP ${res.status}`, status: res.status };
    const data = await res.json();
    const result = typeof data?.result === 'string' ? safeLine(data.result, 32) : null;
    const left = Number(data?.resets_left);
    return {
      result,
      reason: typeof data?.reason === 'string' ? safeLine(data.reason, 32) : null,
      resetsLeft: Number.isInteger(left) ? left : null,
      cleared: names(data?.cleared),
      cooldownUntil: isoMs(data?.cooldown_until),
    };
  } catch (/** @type {any} */ err) {
    return { error: safeLine(err?.message || String(err), 120), status: null };
  }
}

/**
 * When this account would come back on its own: the latest reset among the
 * windows it has spent. The pool-dry walk spends on the account that would wait
 * longest, since a reset there buys the most.
 *
 * With a model, only the windows that bar that model count: the 5-hour, the
 * shared weekly and the model's own family weekly. An Opus request is not barred
 * by a spent Fable weekly, so that window must not rank the account for it
 * (upstream d230e1d). A window counts as spent at upstream's wall (0.98 or more):
 * the fork spends a reset only at a real wall, never at the proxy's own switch
 * threshold (Sen 2026-12-15 21:48, upstream a02ce29 not taken).
 *
 * `bucket` is the weekly bucket that governs the model as the account manager sees it
 * (`_weeklyBucketFor`, which honours a route's `bucket` override); without it the model's family
 * default is used. A learned scoped weekly (e.g. Mythos) has no `*Reset` field here, so it does
 * not rank; the walk still judges it before any claim (`_barsAfterReset`).
 *
 * @param {Record<string, any>} account
 * @param {number} now
 * @param {{ model?: string|null, bucket?: string|null }} [opts]
 */
export function blockedUntil(account, now = Date.now(), { model = null, bucket = null } = {}) {
  const q = account?.quota || {};
  const family = model ? (bucket || weeklyBucketForModel(model)) : null;
  let until = 0;
  for (const use of ['unified5h', 'unified7d', 'unified7dFable', 'unified7dSonnet']) {
    if (family && use !== 'unified5h' && use !== 'unified7d' && use !== family) continue;
    const reset = `${use}Reset`;
    if (q[use] != null && q[use] >= WALL && q[reset] > now) until = Math.max(until, q[reset]);
  }
  return until;
}

/** Whether two offers name the same accounts. @param {Set<any>|null} a @param {Set<any>|null} b */
function sameSet(a, b) {
  if (!a || !b || a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

/** A reading at or past this is upstream's own wall, not the proxy's switch threshold. */
const WALL = 0.98;

/**
 * The reset limit id that clears each family weekly, as a grant's `clears` names it. Fable's is
 * `seven_day_overage_included` (upstream d230e1d's docs, from the live redemption of 2026-10-10);
 * Sonnet's is `seven_day_sonnet`, the usage payload's own key for it. Matched exactly, so a grant that
 * never names it is never spent on for that wall. A learned scoped bucket has no known id: declined.
 * @type {Record<string, string>}
 */
const FAMILY_CLEAR_ID = { unified7dFable: 'seven_day_overage_included', unified7dSonnet: 'seven_day_sonnet' };

/**
 * Verdicts a fresh reading can change: the pool walk's sweep reads an account held out for one of
 * these (or one that serves already), and counts it toward "dry" only once that reading is applied.
 * `capped` (the operator's maxUsage) and `spend-capped` (`_spendCapBinds`) are judged on usage too.
 */
const SWEEP_READ_REASONS = new Set(['quota', 'exhausted', 'throttled', 'upstream-rejected', 'capped', 'spend-capped']);
/**
 * Verdicts no reading changes: such an account cannot serve whatever its usage says, so it neither
 * needs a read nor blocks a spend. `error` is a needed re-login: set by `_needsLogin` (a rejected
 * refresh or credential, or the dead-token guard in ensureTokenFresh) and `_restoreRejection`, and
 * cleared only by re-enabling (`setDisabled`) or new tokens (`updateAccountTokens`); a token refresh,
 * a status read or a usage read never clears it. A verdict in neither set is not understood here, and
 * nothing is spent.
 */
const USAGE_BLIND_REASONS = new Set(['disabled', 'entitlement', 'model-denied', 'routing', 'credential', 'route', 'error']);
/**
 * The verdicts a reset clears on the account it is spent on: the quota windows (`quota`), upstream's
 * own `rejected` verdict and the proxy's 429 hold, both of which `_reapply` drops after a claim
 * (`clearUpstreamRejected`, `clearRateLimited`). The same set as the server's CLAUDE_RESET_CLEARS.
 * Not `exhausted`: nothing a reset does clears that status. Not the operator's caps (`capped`,
 * `spend-capped`): a reset clears windows, not a budget. An automatic spend on a target with any
 * other verdict buys it nothing.
 */
const RESET_CLEARS_VERDICTS = new Set(['quota', 'throttled', 'upstream-rejected']);
/** How long a walk that spent nothing answers the same refusal (same model, same offer) without reading again. */
export const NOTHING_REUSE_MS = 60_000;

/** The all-models weekly use (0..1) a normalized usage payload measured, or null. @param {any} usage */
function weeklyOf(usage) {
  const u = usage && !usage.error ? usage.sevenDay?.utilization : null;
  return typeof u === 'number' && Number.isFinite(u) ? u : null;
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
/** Record a spend on the seat's saved quota, keeping the last 7 days. @param {Record<string, any>} account @param {number} now */
function noteSpend(account, now) {
  const kept = (Array.isArray(account.quota.claudeResetSpends) ? account.quota.claudeResetSpends : []).filter((/** @type {unknown} */ t) => typeof t === 'number' && Number.isFinite(t) && now - t < WEEK_MS);
  kept.push(now);
  account.quota.claudeResetSpends = kept.slice(-50);
}

/** The 5-hour use (0..1) a normalized usage payload measured, or null. @param {any} usage */
function fiveHourOf(usage) {
  const u = usage && !usage.error ? usage.fiveHour?.utilization : null;
  return typeof u === 'number' && Number.isFinite(u) ? u : null;
}

/** @typedef {{ redeemed: boolean, reason: string, account?: string, result?: string|null, resetsLeft?: number|null, cleared?: string[], maybeSpent?: boolean, available?: boolean }} ClaudeRedeemResult */

export class ClaudeResetRedeemer {
  /**
   * @param {any} accountManager
   * @param {{ config?: Record<string, any>|null, statusFn?: Function, claimFn?: Function, now?: () => number, log?: Function, timeoutMs?: number, persist?: () => Promise<unknown> }} [opts]
   */
  constructor(accountManager, { config = null, statusFn = fetchClaudeResetStatus, claimFn = claimClaudeReset, now = Date.now, log = console.log, timeoutMs = CLAUDE_REDEEM_BUDGET_MS, persist = async () => {} } = {}) {
    this.am = accountManager;
    // Writes the saved quota state now (a rule's 24 h reservation must be on disk before its claim).
    this.persist = persist;
    this.config = config;
    this.statusFn = statusFn;
    this.claimFn = claimFn;
    this.now = now;
    this.log = log;
    this.timeoutMs = timeoutMs;
    /** @type {WeakMap<object, { cooldownUntil: number, requestId: string|null, grantId: string|null }>} */
    this.state = new WeakMap();
    /** @type {{ promise: Promise<ClaudeRedeemResult>, model: string|null, offer: Set<any>|null }|null} the attempt running now, with the refusal it answers (null for a manual or rule attempt) */
    this.inFlight = null;
    /** @type {{ at: number, model: string, offer: Set<any>, r: ClaudeRedeemResult }|null} the last walk that found nothing to spend */
    this.lastNothing = null;
    // The latest fleet hold this process armed. An account removed while its claim was in flight takes
    // its saved stamp out of the fleet; this keeps the hold in force anyway (upstream d230e1d).
    this.heldUntil = 0;
  }

  /**
   * The fleet hold: armed by a reset that landed or may have, it stops the next
   * refusal — and the rest of this one's walk — spending a sibling's reset on
   * top of it. Kept on the saved quota (`claudeResetHoldUntil`) of EVERY Claude
   * account (upstream e49cfdc), so a restart minutes after a claim that may have
   * landed does not spend another even when the claimed account was removed; the
   * latest any account carries holds them all. The latest this process armed
   * counts as well, for when no listed account carries it.
   */
  get fleetHoldUntil() {
    let until = this.heldUntil;
    for (const account of this.am.accounts || []) {
      const held = account.quota?.claudeResetHoldUntil;
      if (Number.isFinite(held)) until = Math.max(until, held);
    }
    return until;
  }

  /**
   * Arm the fleet hold until `until` (never shortening one already longer) on every listed Claude account
   * and on `account` itself. Returns what it replaced, for `_releaseHold`.
   *
   * @param {Record<string, any>} account
   * @param {number} until
   * @returns {{ until: number, heldUntil: number, prev: Map<Record<string, any>, any> }}
   */
  _holdFleet(account, until) {
    const fleetUntil = Math.max(this.fleetHoldUntil, until);
    /** @type {Map<Record<string, any>, any>} */
    const prev = new Map();
    const stamp = (/** @type {Record<string, any>} */ a) => {
      if (prev.has(a)) return;
      a.quota ??= {};
      prev.set(a, a.quota.claudeResetHoldUntil);
      a.quota.claudeResetHoldUntil = fleetUntil;
    };
    for (const a of this.am.accounts || []) if (this._isClaude(a)) stamp(a);
    stamp(account);
    const snap = { until: fleetUntil, heldUntil: this.heldUntil, prev };
    this.heldUntil = fleetUntil;
    return snap;
  }

  /**
   * Give back a hold `_holdFleet` armed (a rule reservation nothing was spent on). Only stamps still
   * carrying that hold are restored, so a later, longer hold is never undone.
   *
   * Ownership is the hold's timestamp, which is a stated limit rather than a token: another hold that
   * landed on exactly the same millisecond would be given back with this one. Only this redeemer arms
   * holds, its attempts never overlap (`inFlight`), and an attempt starts only once `fleetHoldUntil` has
   * passed, so the hold it arms is strictly later than any before it; an equal value can only come from outside
   * (a hand-edited or restored state file), and then the release errs toward a shorter hold, which the
   * next attempt's fleet-hold check and per-seat cooldown still bound.
   *
   * @param {{ until: number, heldUntil: number, prev: Map<Record<string, any>, any> }|null} snap
   */
  _releaseHold(snap) {
    if (!snap) return;
    for (const [a, was] of snap.prev) {
      if (a.quota?.claudeResetHoldUntil === snap.until) a.quota.claudeResetHoldUntil = was;
    }
    if (this.heldUntil === snap.until) this.heldUntil = snap.heldUntil;
  }

  /** @param {object} account */
  _stateFor(account) {
    let s = this.state.get(account);
    if (!s) { s = { cooldownUntil: 0, requestId: null, grantId: null }; this.state.set(account, s); }
    return s;
  }

  /** @param {Record<string, any>} account */
  _isClaude(account) {
    return isClaudeSeat(account);
  }

  /**
   * The pool-dry entry point: every Claude account this request could use is
   * out, so maybe spend ONE reset on one of `accounts`. Armed by the same fleet
   * switch as the Codex redeemer (`autoRedeemResets`), read off the shared
   * config per refusal so a toggle applies at once.
   *
   * The fork spends a banked reset only at a real wall: no offered account can serve THIS request's
   * model on fresh data, and the account spent on can serve it once the reset lands (Sen 2026-12-15
   * 21:48). `model` is that request's model, and it is required: with no model nothing is spent
   * automatically, since a model-less availability verdict cannot see a family wall.
   *
   * Attempts never overlap. A refusal that arrives while one runs waits for it, then takes its answer
   * only when it was for the same model and the same offered accounts, or when it spent a reset (the
   * server then selects again for its own model). Otherwise it walks itself, behind the fleet hold.
   *
   * @param {Record<string, any>[]} accounts
   * @param {{ model?: string|null }} [opts]
   * @returns {Promise<ClaudeRedeemResult>}
   */
  async maybeRedeemForPool(accounts, { model = null } = {}) {
    if (this.config?.autoRedeemResets !== true) return { redeemed: false, reason: 'auto-redeem is switched off' };
    if (!accounts?.length) return { redeemed: false, reason: 'no candidate accounts' };
    if (typeof model !== 'string' || !model) return { redeemed: false, reason: 'no model named, so nothing is spent automatically' };
    const offer = new Set(accounts);
    while (this.inFlight) {
      const running = this.inFlight;
      const r = await running.promise.catch(() => null);
      if (r && (r.redeemed || (running.model === model && sameSet(running.offer, offer)))) return r;
      // Not this request's answer: loop, so a refusal that also waited does not start a second walk at once.
    }
    // A dry pool is refused once per request: a walk that just found nothing to spend for this model and
    // this offer answers again for a minute, rather than reading every account per request. Never a
    // spend, and never an "available" (that one the server must act on while it is true).
    const last = this.lastNothing;
    if (last && last.model === model && sameSet(last.offer, offer) && this.now() - last.at < NOTHING_REUSE_MS) return last.r;
    const startedAt = this.now();
    const promise = this._attempt(accounts, { model })
      .then(r => {
        // A walk that armed the fleet hold is answered by the hold itself, which says why.
        this.lastNothing = !r.redeemed && !r.available && this.now() >= this.fleetHoldUntil ? { at: startedAt, model, offer, r } : null;
        return r;
      })
      .finally(() => { if (this.inFlight?.promise === promise) this.inFlight = null; });
    this.inFlight = { promise, model, offer };
    return promise;
  }

  /**
   * @param {Record<string, any>[]} accounts
   * @param {{ model: string }} opts
   */
  async _attempt(accounts, { model }) {
    const now = this.now();
    if (now < this.fleetHoldUntil) return { redeemed: false, reason: 'holding off after a recent Claude reset attempt' };
    const deadline = now + this.timeoutMs;
    const listed = (/** @type {Record<string, any>} */ a) => (this.am.accounts || []).includes(a);
    const offered = accounts.filter(a => this._isClaude(a) && listed(a));
    // Fresh data for EVERY offered account before anything is spent, whether or not it could hold a
    // usable reset: a seat skipped for reset eligibility can still serve the request (upstream d230e1d,
    // widened to the whole offer).
    /** @type {Map<Record<string, any>, { read?: any, error?: string }>} */
    const fresh = new Map();
    const sweep = await this._sweep(offered, model, deadline, fresh);
    if (sweep) return sweep;
    const bucket = this._bucketFor(model);
    const candidates = offered
      .filter(a => listed(a) && a.orgUuid && !a.disabled && a.autoRedeemReset !== false)
      .filter(a => a.quota?.resetCredits?.available !== 0)
      .filter(a => now >= this._stateFor(a).cooldownUntil)
      .sort((a, b) => blockedUntil(b, now, { model, bucket }) - blockedUntil(a, now, { model, bucket }));
    let reason = 'no Claude account holds a usable reset';
    for (const account of candidates) {
      if (this.now() >= deadline) { reason = 'ran out of the redeem budget'; break; }
      const r = await this._redeem(account, deadline, { auto: true, model, preRead: fresh.get(account) || { error: 'no fresh read' } });
      if (r.redeemed || r.available) return r;
      reason = r.reason;
      if (this.now() < this.fleetHoldUntil) break;
    }
    return { redeemed: false, reason };
  }

  /** The weekly bucket that governs `model` as the account manager sees it (route overrides included). @param {string} model */
  _bucketFor(model) {
    return typeof this.am._weeklyBucketFor === 'function' ? this.am._weeklyBucketFor(model) : weeklyBucketForModel(model);
  }

  /**
   * One explicit availability verdict: true only when the manager answers "no reason" (null). A
   * missing method, or any other answer, is "cannot serve" for availability and "unsure" for spending.
   * @param {Record<string, any>} account @param {string} model @returns {'serves'|'barred'|'unknown'}
   */
  _verdict(account, model) {
    if (typeof this.am.unavailableReason !== 'function') return 'unknown';
    const why = this.am.unavailableReason(account, model);
    return why === null ? 'serves' : typeof why === 'string' ? 'barred' : 'unknown';
  }

  /**
   * Why spending `grant` on `account` would not let it serve `model`, or null when it would. Judged on
   * the account's (freshly applied) quota the way the manager bars a request: the 5-hour window against
   * its threshold, and the shared weekly and the governing family or scoped weekly against the governing
   * bucket's threshold (`_nearQuotaTrip`).
   *
   * - One weekly reading that bars the model must be at upstream's wall (>= WALL). A reading parked at
   *   the switch threshold below it is headroom, not a wall, and a wall that does not bar this model
   *   (a Fable weekly for an Opus request) buys this request nothing.
   * - Every reading that bars the model must be one the reset clears: the 5-hour window needs
   *   `five_hour`, the shared weekly needs `seven_day`. A family or scoped weekly parked below the wall
   *   is not in upstream's `exhausted` list, so no grant is known to clear it: declined.
   *
   * - A family weekly AT the wall must map to the limit id a grant names when it clears that family
   *   (`FAMILY_CLEAR_ID`), and the grant must name it. It is never assumed to be one of upstream's
   *   `exhausted` limits: a family with no known id (a learned scoped bucket) is declined.
   *
   * @param {Record<string, any>} account @param {string} model @param {{ clears: string[] }} grant
   * @returns {string|null}
   */
  _barsAfterReset(account, model, grant) {
    const w = this._readings(account, model);
    const label = w.bucket === 'unified7d' ? 'scoped' : w.bucket;
    if (!((w.sharedBars && w.shared >= WALL) || (w.famBars && w.fam >= WALL))) {
      return `no weekly wall bars ${safeLine(model, 64)} on it (a reading parked at the switch threshold is headroom, not a wall); nothing spent`;
    }
    if (w.fiveBars && !grant.clears.includes('five_hour')) return 'its reset would leave the 5-hour window barring the request; nothing spent';
    if (w.sharedBars && !grant.clears.includes('seven_day')) return 'its reset would leave the shared weekly barring the request; nothing spent';
    if (w.famBars && w.fam < WALL) return `its ${label} weekly is parked at the switch threshold, and no reset is known to clear that; nothing spent`;
    if (w.famBars) {
      const id = w.bucket !== 'unified7d' ? FAMILY_CLEAR_ID[w.bucket] : undefined;
      if (!id) return `its ${label} weekly is at the wall, and no reset limit id is known for it; nothing spent`;
      if (!grant.clears.includes(id)) return `its reset would leave the ${label} weekly barring the request (it does not clear ${id}); nothing spent`;
    }
    // A reset clears windows, never the operator's budget: a usage or money cap that binds still bars
    // the request afterwards, whatever reason string the manager gives first.
    const capped = typeof this.am.capExceeded === 'function' ? this.am.capExceeded(account, model) : 'unknown';
    if (capped) return `an operator cap (${safeLine(String(capped), 40)}) still bars it after a reset; nothing spent`;
    return null;
  }

  /**
   * The quota readings that bar `model` on `account`, judged as the manager judges them: the 5-hour
   * window against its threshold, the shared weekly and the governing family or scoped weekly against
   * the governing bucket's threshold.
   * @param {Record<string, any>} account @param {string} model
   */
  _readings(account, model) {
    const am = this.am;
    const q = account.quota || {};
    const bucket = this._bucketFor(model);
    const thr = (/** @type {string} */ b) => (typeof am.thresholdFor === 'function' ? am.thresholdFor(b, account) : WALL);
    const num = (/** @type {unknown} */ v) => typeof v === 'number' && Number.isFinite(v);
    const tW = thr(bucket);
    const shared = q.unified7d;
    const fam = bucket !== 'unified7d' ? q[bucket]
      : (typeof am._scopedWeekly === 'function' ? am._scopedWeekly(account, model)?.utilization : null);
    const five = q.unified5h;
    const sharedBars = num(shared) && shared >= tW;
    const famBars = num(fam) && fam >= tW;
    const fiveBars = num(five) && five >= thr('unified5h');
    return { bucket, shared, fam, five, sharedBars, famBars, fiveBars };
  }

  /**
   * Whether `account` is held out of `model` only by the proxy's own switch thresholds: every reading
   * that bars it is below upstream's wall, so it still has headroom (Sen 2026-12-15 21:48). Such a seat
   * means the pool is not at a real wall, and no reset is spent while it is offered.
   * @param {Record<string, any>} account @param {string} model
   */
  _parkedOnly(account, model) {
    const w = this._readings(account, model);
    const bars = [[w.fiveBars, w.five], [w.sharedBars, w.shared], [w.famBars, w.fam]].filter(([b]) => b);
    return bars.length > 0 && bars.every(([, v]) => /** @type {number} */ (v) < WALL);
  }

  /**
   * Refresh and read every offered account (in parallel, inside the budget), apply each fresh reading,
   * and answer before the walk: `available` when an offered account can serve `model` after all, or a
   * refusal when the pool cannot be shown dry (a read failed on an account held out on its quota, whose
   * reading could have gone stale). Null when the walk may go on. Reads land in `fresh` for the walk.
   *
   * @param {Record<string, any>[]} offered @param {string} model @param {number} deadline
   * @param {Map<Record<string, any>, { read?: any, error?: string }>} fresh
   * @returns {Promise<ClaudeRedeemResult|null>}
   */
  async _sweep(offered, model, deadline, fresh) {
    // Only an account a reading can say something about is read: one that serves already, or one held out
    // on its quota or on a verdict a reset clears. Disabled, routed-away, errored or capped accounts
    // cannot serve whatever their usage says. Every read is this attempt's own: nothing is reused, so
    // a spend never rests on an older reading (the read cost is bounded by NOTHING_REUSE_MS instead).
    const toRead = offered.filter(a => {
      const why = typeof this.am.unavailableReason === 'function' ? this.am.unavailableReason(a, model) : 'unknown';
      return why === null || SWEEP_READ_REASONS.has(why);
    });
    const results = await Promise.all(toRead.map(a => this._freshRead(a, deadline)));
    toRead.forEach((a, i) => fresh.set(a, results[i]));
    if (this.now() >= deadline) return { redeemed: false, reason: 'ran out of the redeem budget before every account was read; nothing spent' };
    for (const a of offered) {
      if (!(this.am.accounts || []).includes(a)) continue; // removed meanwhile: it serves nothing
      const got = fresh.get(a);
      // Proof needs a fresh usage reading that was APPLIED: a read with no usage, one whose usage
      // carries an error, or one the manager failed to apply leaves the quota as the proxy held it.
      /** @type {string|null} */
      let unapplied = null;
      const usage = got?.read?.usage;
      if (got?.error) unapplied = `could not read it fresh (${got.error})`;
      else if (!got?.read) unapplied = 'it was not read fresh';
      else if (!usage) unapplied = 'its fresh read carried no usage';
      else if (usage.error) unapplied = `its fresh usage read failed (${safeLine(String(usage.error), 80)})`;
      else {
        try { this.am.applyUsageData(a.index, usage); } catch (/** @type {any} */ err) {
          unapplied = `its fresh usage could not be applied (${safeLine(err?.message || String(err), 80)})`;
        }
      }
      const v = this._verdict(a, model);
      const name = safeLine(a.name, 64);
      if (v === 'serves') return { redeemed: false, available: true, account: name, reason: 'a fresh read shows it can serve the request; nothing spent' };
      if (v === 'unknown') return { redeemed: false, account: name, reason: 'its availability could not be judged; nothing spent' };
      const why = this.am.unavailableReason(a, model);
      // A verdict this redeemer does not know (a reason added later) fails closed.
      if (why === null || (!SWEEP_READ_REASONS.has(why) && !USAGE_BLIND_REASONS.has(why))) {
        return { redeemed: false, account: name, reason: `its verdict (${safeLine(String(why), 40)}) is not one the redeemer can judge, so the pool is not known to be dry; nothing spent` };
      }
      // Every verdict that counts toward "dry" (SWEEP_READ_REASONS) needs this attempt's fresh reading
      // applied, the walk's own target included: without it the verdict may rest on stale readings, so
      // the pool is not known to be dry. A usage-blind verdict needs none.
      if (unapplied && SWEEP_READ_REASONS.has(why)) {
        return { redeemed: false, account: name, reason: `${unapplied}, so the pool is not known to be dry; nothing spent` };
      }
      // Held out only by the proxy's own threshold: it has headroom, so this is no real wall.
      if (why === 'quota' && this._parkedOnly(a, model)) {
        return { redeemed: false, account: name, reason: 'it is parked at its switch threshold with headroom left, so the pool is not at a real wall; nothing spent' };
      }
    }
    return null;
  }

  /**
   * Refresh the token and read the reset block and usage, both inside the budget. A refresh or a read
   * that finishes at or after the deadline is not acted on.
   * @param {Record<string, any>} account @param {number} deadline
   * @returns {Promise<{ read?: any, error?: string }>}
   */
  async _freshRead(account, deadline) {
    if (this.now() >= deadline) return { error: 'out of budget' };
    /** @type {ReturnType<typeof setTimeout>|undefined} */
    let timer;
    let refreshed;
    try {
      refreshed = await Promise.race([
        Promise.resolve().then(() => this.am.ensureTokenFresh(account.index)).then(() => true),
        new Promise(resolve => { timer = setTimeout(() => resolve(false), Math.max(0, deadline - this.now())); }),
      ]);
    } catch (/** @type {any} */ err) {
      // This account's tokens cut from a refresh's kept raw body BEFORE the 80-character
      // cap, never after it (Flow 81ec0088), and the cap masked again after (maskedLine:
      // a known host it cuts short is masked, xreview r4 #6). ensureTokenFresh does not throw its own
      // failures today; this holds if it ever does.
      // Every token on the account object: the credential, and an accessToken
      // that differs from it (xreview r1 #3).
      const failed = refreshFailureText(err, [account.refreshToken, account.credential, /** @type {any} */ (account).accessToken]);
      return { error: `token refresh failed (${maskedLine(failed, 80)})` };
    } finally { clearTimeout(timer); }
    if (!refreshed || this.now() >= deadline) return { error: 'token refresh did not finish within the redeem budget' };
    const read = await this.statusFn(account, { timeoutMs: Math.max(1, deadline - this.now()) });
    if (this.now() >= deadline) return { error: 'the status read finished after the redeem budget' };
    if (read?.error) return { error: `could not read reset status (${read.error})` };
    return { read };
  }

  /**
   * A seat's 5-hour wall for the five-hour rule: the proxy's own 5h switch threshold (at most 98 %). A
   * seat the proxy has stopped routing to at that threshold never reaches upstream's 100 %, so upstream's
   * `exhausted` alone would never call it walled (2026-11-16 13:08–14:30: every seat stopped at 97 %).
   * @param {Record<string, any>} account
   */
  _fiveHourWall(account) {
    return atWall(this.am.thresholdFor?.('unified5h', account));
  }

  /**
   * The one account `seat` names: its full name, or the part before the `@` when exactly one account
   * has it. Null when nothing (or more than one account) matches, so a typo never lands on a sibling.
   *
   * @param {string} seat
   */
  _seatNamed(seat) {
    const all = this.am.accounts || [];
    const exact = all.filter((/** @type {any} */ a) => a.name === seat);
    if (exact.length) return exact.length === 1 ? exact[0] : null;
    const local = all.filter((/** @type {any} */ a) => typeof a.name === 'string' && a.name.split('@')[0] === seat);
    return local.length === 1 ? local[0] : null;
  }

  /**
   * The operator's single-seat spend (`teamclaude resets redeem <seat>`): exactly the named seat, never
   * a sibling. Not gated by `autoRedeemResets` or the per-account exemption, which govern the
   * AUTOMATIC spend; the operator's command is the decision here. Everything else holds: a Claude OAuth
   * seat with an org id, not disabled, the fleet hold after a recent attempt, one attempt in flight at a
   * time, and every check of the pool-dry path (at a weekly limit that its reset clears, no upstream
   * cooldown, only `next_grant_id`, the request id replayed after an unread answer). `dryRun` runs every
   * check, reads the seat's status (zero spend) and stops before the claim, leaving no cooldown behind.
   *
   * `fiveHour`: spend a reset that clears the seat's 5-hour wall (never one that clears the weekly)
   * instead of a weekly wall: the five-hour rule's checks, without its pool trigger (the operator decided).
   * @param {unknown} seat
   * `breakHold`: the operator's explicit word (the CLI's --break-hold) to spend inside the fleet hold a
   * recent spend set (Sen 2026-11-16: the hold blocked a 5-hour spend while a live sitting had no seat).
   * Every other check stays; the result carries `holdBroken: true` so the log says so.
   * @param {{ dryRun?: boolean, fiveHour?: boolean, breakHold?: boolean }} [opts]
   * @returns {Promise<ClaudeRedeemResult & { wouldRedeem?: boolean, weeklyBefore?: number|null, weeklyAfter?: number|null, fiveHourBefore?: number|null, fiveHourAfter?: number|null, grantId?: string|null, holdBroken?: boolean }>}
   */
  async redeemNamed(seat, { dryRun = false, fiveHour = false, breakHold = false } = {}) {
    if (typeof seat !== 'string' || !seat || seat.length > 128) return { redeemed: false, reason: 'no seat named' };
    const account = this._seatNamed(seat);
    if (!account) return { redeemed: false, reason: 'no single seat by that name' };
    const name = safeLine(account.name, 64);
    if (!this._isClaude(account) || !account.orgUuid) return { redeemed: false, account: name, reason: 'not a Claude subscription seat' };
    if (account.disabled) return { redeemed: false, account: name, reason: 'the seat is disabled' };
    if (this.inFlight) return { redeemed: false, account: name, reason: 'another reset attempt is in flight' };
    const now = this.now();
    const held = now < this.fleetHoldUntil;
    if (held && breakHold !== true) return { redeemed: false, account: name, reason: 'holding off after a recent Claude reset attempt' };
    const holdBroken = held;
    const state = this._stateFor(account);
    const savedCooldown = state.cooldownUntil;
    // Measured, never cached: before = the status read just ahead of the claim, after = the re-read once
    // it landed. Either stays null when that read did not happen or failed.
    const observe = { weeklyBefore: /** @type {number|null} */ (null), weeklyAfter: /** @type {number|null} */ (null), fiveHourBefore: /** @type {number|null} */ (null), fiveHourAfter: /** @type {number|null} */ (null), grantId: /** @type {string|null} */ (null) };
    const attempt = this._redeem(account, now + CLAUDE_MANUAL_REDEEM_BUDGET_MS, { why: `the operator asked for this seat${fiveHour ? ' (5-hour wall)' : ''}`, dryRun, observe, ...(fiveHour ? { rule: /** @type {'five-hour'} */ ('five-hour'), pool5h: () => 0 } : {}) })
      .then(r => {
        if (dryRun) state.cooldownUntil = savedCooldown;
        return { ...r, ...observe, ...(holdBroken ? { holdBroken: true } : {}) };
      })
      .finally(() => { if (this.inFlight?.promise === attempt) this.inFlight = null; });
    // A pool refusal that waits on this takes its answer only if it spent a reset (model null matches none).
    this.inFlight = { promise: attempt, model: null, offer: null };
    return attempt;
  }

  /**
   * One of the automatic rules (reset-rules.js) chose this seat: spend its next grant if a LIVE read
   * still agrees. Armed by the same fleet switch as the pool-dry spend; at most one rule spend per seat
   * per RULE_SPACING_MS (kept on the seat's saved quota, `claudeResetRuleAt`, so a restart does not
   * lift it); the fleet hold, the in-flight lock and the per-seat cooldown all apply, so a stale
   * reading costs at most one status read per cooldown.
   *
   * @param {Record<string, any>} account
   * @param {'expiry'|'five-hour'|'expiring'} rule
   * @param {string} [why]
   * @param {{ pool5h?: () => number|null }} [opts] the pool's 5-hour remaining, re-read just before a
   *   'five-hour' claim (the fleet may have recovered during the live status read)
   * @returns {Promise<ClaudeRedeemResult & { rule?: string, grantId?: string|null, weeklyBefore?: number|null, weeklyAfter?: number|null, fiveHourBefore?: number|null, fiveHourAfter?: number|null }>}
   */
  async redeemByRule(account, rule, why = '', { pool5h = () => null } = {}) {
    const name = safeLine(account?.name, 64);
    if (this.config?.autoRedeemResets !== true) return { redeemed: false, account: name, reason: 'auto-redeem is switched off' };
    if (rule !== 'expiry' && rule !== 'five-hour' && rule !== 'expiring') return { redeemed: false, account: name, reason: 'unknown rule' };
    if (!this._isClaude(account) || !account.orgUuid || account.disabled || account.autoRedeemReset === false) return { redeemed: false, account: name, reason: 'not a seat the rules may spend on' };
    if (this.inFlight) return { redeemed: false, account: name, reason: 'another reset attempt is in flight' };
    const now = this.now();
    if (now < this.fleetHoldUntil) return { redeemed: false, account: name, reason: 'holding off after a recent Claude reset attempt' };
    const last = account.quota?.claudeResetRuleAt;
    if (Number.isFinite(last) && now - last < RULE_SPACING_MS) return { redeemed: false, account: name, reason: 'a rule already spent on this seat in the last 24 h' };
    const state = this._stateFor(account);
    if (now < state.cooldownUntil) return { redeemed: false, account: name, reason: 'cooling down after a recent check' };
    const observe = { weeklyBefore: /** @type {number|null} */ (null), weeklyAfter: /** @type {number|null} */ (null), fiveHourBefore: /** @type {number|null} */ (null), fiveHourAfter: /** @type {number|null} */ (null), grantId: /** @type {string|null} */ (null) };
    const attempt = this._redeem(account, now + CLAUDE_MANUAL_REDEEM_BUDGET_MS, { why: `rule ${rule}${why ? `: ${why}` : ''}`, rule, observe, auto: true, pool5h })
      .then(r => ({ ...r, rule, ...observe }))
      .finally(() => { if (this.inFlight?.promise === attempt) this.inFlight = null; });
    this.inFlight = { promise: attempt, model: null, offer: null };
    return attempt;
  }

  /**
   * @param {Record<string, any>} account
   * @param {number} deadline
   * @param {{ why?: string, dryRun?: boolean, rule?: 'expiry'|'five-hour'|'expiring'|null, auto?: boolean, model?: string|null, preRead?: { read?: any, error?: string }|null, pool5h?: () => number|null, observe?: { weeklyBefore: number|null, weeklyAfter: number|null, fiveHourBefore?: number|null, fiveHourAfter?: number|null, grantId?: string|null }|null }} [opts]
   *   `preRead`: the pool walk's fresh read of this account (`_sweep`), already applied; no second read.
   * @returns {Promise<ClaudeRedeemResult & { wouldRedeem?: boolean }>}
   */
  async _redeem(account, deadline, { why = 'no Claude account can serve the request', dryRun = false, rule = null, auto = false, model = null, preRead = null, pool5h = () => null, observe = null } = {}) {
    const name = safeLine(account.name, 64);
    const state = this._stateFor(account);
    const now = this.now();
    // Never hands out time past the deadline: every network step checks `expired()` after it lands,
    // and the claim right before it starts, with only the time that is left (never a floor).
    const left = () => Math.max(0, deadline - this.now());
    const expired = () => this.now() >= deadline;
    const poolWalk = auto && !rule;
    if (poolWalk && (typeof model !== 'string' || !model)) return { redeemed: false, account: name, reason: 'no model named, so nothing is spent automatically' };
    // ensureTokenFresh takes no timeout and joins any refresh already running: `_freshRead` races it
    // against the budget, and a refresh or read that lands at or after the deadline is not acted on.
    const got = preRead || await this._freshRead(account, deadline);
    if (got.error || !got.read) {
      state.cooldownUntil = now + DECLINED_COOLDOWN_MS; // never a refresh per response
      return { redeemed: false, account: name, reason: got.error || 'no reading' };
    }
    const read = got.read;
    if (observe) { observe.weeklyBefore = weeklyOf(read.usage); observe.fiveHourBefore = fiveHourOf(read.usage); }
    if (poolWalk) {
      // The pool walk's sweep read and applied this account inside this attempt (`preRead`); a caller
      // with no such read has it applied here. Should it show the account can serve the refused model,
      // the pool is not dry: spend nothing, the server selects again (upstream d230e1d).
      if (!preRead && read.usage && !read.usage.error && (this.am.accounts || []).includes(account)) {
        try { this.am.applyUsageData(account.index, read.usage); } catch {
          return { redeemed: false, account: name, reason: 'its fresh usage could not be applied; nothing spent' };
        }
      }
      const v = this._verdict(account, /** @type {string} */ (model));
      if (v === 'serves') return { redeemed: false, available: true, account: name, reason: 'a fresh read shows it can serve the request; nothing spent' };
      if (v === 'unknown') return { redeemed: false, account: name, reason: 'its availability could not be judged; nothing spent' };
    }
    const status = read.reset;
    if (!status || !status.eligible) {
      state.cooldownUntil = now + NOTHING_COOLDOWN_MS;
      return { redeemed: false, account: name, reason: `not eligible for resets${status?.ineligibleReason ? ` (${status.ineligibleReason})` : ''}` };
    }
    // An earlier claim on this seat got no readable answer: replay THAT grant with THAT request id while
    // upstream still lists it, rather than letting a fresh `next_grant_id` mint a second spend. Upstream
    // answers `already_used` if it landed, spends it now if it did not, or declines (nothing spent).
    const pending = state.requestId && state.grantId ? status.grants.find((/** @type {{ id: string }} */ g) => g.id === state.grantId) : null;
    if (state.requestId && state.grantId && !pending) {
      state.cooldownUntil = now + UNKNOWN_HOLD_MS; // fail closed without a status read per request
      // Its grant is gone from the list: most likely that claim spent it. Fail closed: never mint a
      // second spend on top of an unresolved one. Kept in memory, so a restart clears it.
      return { redeemed: false, maybeSpent: true, account: name, reason: 'an earlier reset on this seat got no verdict and its grant is no longer listed, so it most likely went through; nothing more is spent until the proxy restarts' };
    }
    const grant = pending || claimableGrant(status, now);
    if (!grant) {
      state.cooldownUntil = now + NOTHING_COOLDOWN_MS;
      return { redeemed: false, account: name, reason: 'holds no usable reset' };
    }
    const liveWeekly = weeklyOf(read.usage);
    const liveFive = fiveHourOf(read.usage);
    if (rule === 'expiry') {
      // A weekly-clearing reset that would expire before the seat's own week resets: spend it at >= 60 %
      // weekly (live), never on a seat whose week resets first.
      // the LIVE week reset, never the cached one: a stale cache could spend a grant the week outlives
      const liveReset = read.usage?.sevenDay?.resetAt;
      const weekReset = typeof liveReset === 'number' && Number.isFinite(liveReset) ? liveReset : null;
      const no = !grant.clears.includes('seven_day') ? 'its next reset does not clear the weekly'
        : grant.endsAt == null || weekReset == null || !(grant.endsAt < weekReset) ? 'its reset does not expire before the seat\'s week resets'
          : liveWeekly == null || liveWeekly < 0.6 ? 'weekly use is under 60%' : null;
      if (no) { state.cooldownUntil = now + DECLINED_COOLDOWN_MS; return { redeemed: false, account: name, reason: no }; }
    } else if (rule === 'five-hour') {
      // Only at a live 5-hour wall with weekly room, and never with a reset that would clear the weekly.
      const no = grant.clears.includes('seven_day') ? 'its next reset clears the weekly; kept for a weekly wall'
        : !grant.clears.includes('five_hour') ? 'its next reset does not clear the 5-hour window'
          : !(status.exhausted.includes('five_hour') || (liveFive != null && liveFive >= this._fiveHourWall(account))) ? 'not at its 5-hour wall'
            : status.exhausted.some((/** @type {string} */ l) => l.startsWith('seven_day')) || liveWeekly == null || liveWeekly >= 0.7 ? 'its week has no room'
              : null;
      if (no) { state.cooldownUntil = now + DECLINED_COOLDOWN_MS; return { redeemed: false, account: name, reason: no }; }
    } else if (rule === 'expiring') {
      // The rule's own trigger, re-checked live (reset-rules.js): the NEXT grant expires within
      // NEAR_EXPIRY_MS, and it clears a window the seat is held on, by upstream (`exhausted`) or by the
      // proxy's own switch thresholds on the live reading. No 60 % floor and no work-block start: the seat
      // is out of rotation and the grant is lost otherwise. That it is still out of rotation is checked
      // with the other automatic checks, after the reservation is saved.
      const thr = (/** @type {string} */ b) => (typeof this.am.thresholdFor === 'function' ? this.am.thresholdFor(b, account) : WALL);
      const held = new Set(status.exhausted);
      if (liveFive != null && liveFive >= thr('unified5h')) held.add('five_hour');
      if (liveWeekly != null && liveWeekly >= thr('unified7d')) held.add('seven_day');
      const no = grant.endsAt == null || !(grant.endsAt - now <= NEAR_EXPIRY_MS) ? `its next reset does not expire within ${NEAR_EXPIRY_MS / 3_600_000} h`
        : !grant.clears.some((/** @type {string} */ c) => held.has(c)) ? 'its next reset clears nothing it is held on'
          : null;
      if (no) { state.cooldownUntil = now + DECLINED_COOLDOWN_MS; return { redeemed: false, account: name, reason: no }; }
    } else {
      if (!status.atLimit || !status.exhausted.length) {
        state.cooldownUntil = now + DECLINED_COOLDOWN_MS;
        return { redeemed: false, account: name, reason: 'not at a usage limit' };
      }
      // A grant is scarce and a 5-hour wall lifts on its own within hours: spend
      // one only where a weekly limit (the all-models week or a family's,
      // `seven_day*`) is what turns the account away.
      if (!status.exhausted.some((/** @type {string} */ limit) => limit.startsWith('seven_day'))) {
        state.cooldownUntil = now + DECLINED_COOLDOWN_MS;
        return { redeemed: false, account: name, reason: 'no weekly limit is exhausted' };
      }
      // Spent on an account it would not return to service, a reset buys this
      // request nothing — and the grant is gone.
      const uncovered = status.exhausted.filter((/** @type {string} */ limit) => !grant.clears.includes(limit));
      if (uncovered.length) {
        state.cooldownUntil = now + DECLINED_COOLDOWN_MS;
        return { redeemed: false, account: name, reason: `its reset does not clear ${uncovered.join(', ')}` };
      }
      // Upstream's wall must be one that bars THIS model, and once the reset lands the account must be
      // able to serve it: a reading the proxy parks at its switch threshold is headroom, not a wall, and
      // one the reset is not known to clear still bars the request (Sen 2026-12-15 21:48). The verdict
      // depends on the model, so it sets no account-wide cooldown: another model's refusal is judged anew.
      if (poolWalk) {
        const no = this._barsAfterReset(account, /** @type {string} */ (model), grant);
        if (no) return { redeemed: false, account: name, reason: no };
      }
    }
    // Upstream already says a claim now would answer `cooldown`: save the POST.
    if (status.cooldownUntil != null && status.cooldownUntil > now) {
      state.cooldownUntil = status.cooldownUntil;
      return { redeemed: false, account: name, reason: 'upstream reports a reset cooldown' };
    }
    if (dryRun) {
      return { redeemed: false, wouldRedeem: true, account: name, reason: `would redeem: at ${status.exhausted.length ? status.exhausted.join(', ') : `its 5-hour threshold (5h ${liveFive == null ? '?' : `${Math.round(liveFive * 100)}%`}; upstream reports no limit yet)`}, its reset clears ${grant.clears.join(', ')}`, resetsLeft: grant.resetsLeft, cleared: grant.clears };
    }
    if (state.grantId !== grant.id) { state.grantId = grant.id; state.requestId = null; }
    if (observe) observe.grantId = grant.id;
    // A rule's 24 h reservation goes on disk BEFORE the irreversible claim: a restart between the claim
    // and its answer must not allow a second rule spend on this seat within the day. It records the
    // attempt's deadline, which is never earlier than the claim, so two spends are >= 24 h apart.
    // The fleet hold goes on disk with it (a crash after the claim must not free a sibling to spend on
    // top of it); a definite refusal or decline gives both back.
    const prevRuleAt = account.quota.claudeResetRuleAt;
    /** @type {ReturnType<ClaudeResetRedeemer['_holdFleet']>|null} */
    let ruleHold = null;
    if (rule) {
      account.quota.claudeResetRuleAt = deadline;
      ruleHold = this._holdFleet(account, now + UNKNOWN_HOLD_MS);
      try { await this.persist(); } catch {
        account.quota.claudeResetRuleAt = prevRuleAt;
        this._releaseHold(ruleHold);
        state.cooldownUntil = now + DECLINED_COOLDOWN_MS;
        return { redeemed: false, account: name, reason: 'could not save the rule reservation; nothing spent' };
      }
    }
    // Automatic paths re-check, right before the claim, what may have changed while refreshing, reading
    // and saving; a refusal here gives the reservation back.
    // The released reservation is written too: a restart must not bring back a day nothing was spent on.
    const release = async () => {
      if (!rule) return;
      account.quota.claudeResetRuleAt = prevRuleAt;
      this._releaseHold(ruleHold);
      try { await this.persist(); } catch { /* the next periodic save writes it */ }
    };
    const refuse = async (/** @type {string} */ reason) => {
      await release();
      state.cooldownUntil = now + DECLINED_COOLDOWN_MS;
      return { redeemed: false, account: name, reason };
    };
    if (auto && this.config?.autoRedeemResets !== true) return refuse('auto-redeem is switched off');
    if (auto && (account.disabled || account.autoRedeemReset === false)) return refuse('the seat was disabled or exempted');
    if (rule === 'five-hour') {
      const pool = pool5h();
      if (pool == null || !(pool < 0.2)) return refuse('the pool\'s 5-hour headroom recovered');
    }
    // Automatic paths: the target's verdict right now must be one a reset clears, or it would stay out
    // of service after the spend. A rule may also spend on a seat still serving (an expiring grant, the
    // 5-hour wall coming). A manual redeem is the operator's explicit call and is not judged here.
    if (auto) {
      const verdict = typeof this.am.unavailableReason === 'function' ? this.am.unavailableReason(account, poolWalk ? model : null) : 'unknown';
      const clears = verdict === null ? !poolWalk : typeof verdict === 'string' && RESET_CLEARS_VERDICTS.has(verdict);
      if (!clears) return refuse(`a reset would not return it to service (${safeLine(String(verdict), 40)}); nothing spent`);
      // The 'expiring' rule is only for a seat out of rotation: one back in service is judged by the others.
      if (rule === 'expiring' && !outOfRotation(verdict)) return refuse('it is back in service; nothing spent');
    }
    // The pool walk asks the model's route again on its own: routes can change while the status read
    // is out, and the verdict above names `quota` ahead of `route`, so it cannot see that. `_routeAllows`
    // is the manager's whole answer: an exclusive route's account list, else the account's own `models`
    // claim. No answer, no spend.
    if (poolWalk && !(typeof this.am._routeAllows === 'function' && this.am._routeAllows(account, model))) {
      return refuse(`the model's route no longer allows this seat; nothing spent`);
    }
    // Every path, not only a rule's reservation: nothing is claimed once the attempt's budget is spent.
    if (expired()) return refuse('ran out of time before the claim; nothing spent');
    // Every path asks again right before the irreversible claim: an account removed during the refresh,
    // the read or the save (CLI, management tools, a sync, a reload) is declined (upstream d230e1d).
    if (!(this.am.accounts || []).includes(account)) return refuse('the account was removed during the attempt; nothing spent');
    state.requestId ||= randomUUID();
    this.log(`[TeamClaude] Redeeming a banked Claude usage-limit reset on "${name}" (grant ${grant.id}) — ${why}`);
    const r = await this.claimFn(account, { grantId: grant.id, requestId: state.requestId }, { timeoutMs: left() });

    if (r?.error || !KNOWN_RESULTS.has(r?.result)) {
      // No verdict, over a POST that may have spent the grant: keep the key for
      // a replay, and stop anything else spending in the meantime.
      const why = r?.error || `unreadable answer (${r?.result ?? 'no result'})`;
      state.cooldownUntil = now + UNKNOWN_HOLD_MS;
      this._holdFleet(account, now + UNKNOWN_HOLD_MS);
      this.log(`[TeamClaude] Claude reset on "${name}" (grant ${grant.id}) got no verdict (${why}); it may have been spent, so the fleet holds off`);
      return { redeemed: false, maybeSpent: true, account: name, reason: `reset request got no verdict (${why}); it may still have gone through` };
    }
    state.requestId = null;
    state.grantId = null;
    if (r.result === 'reset' || r.result === 'already_used') {
      state.cooldownUntil = now + SUCCESS_HOLD_MS;
      this._holdFleet(account, now + SUCCESS_HOLD_MS);
      noteSpend(account, now); // 'already_used' for our own request id is our earlier claim landing
      this.log(`[TeamClaude] Redeemed a Claude usage-limit reset on "${name}" (grant ${grant.id}) — cleared ${(r.cleared || []).join(', ') || 'its limits'}, ${r.resetsLeft ?? '?'} left`);
      const after = await this._reapply(account, deadline);
      if (observe) { observe.weeklyAfter = after.weekly; observe.fiveHourAfter = after.fiveHour; }
      return { redeemed: true, account: name, reason: why, result: r.result, resetsLeft: r.resetsLeft, cleared: r.cleared };
    }
    state.cooldownUntil = r.result === 'cooldown' && r.cooldownUntil ? r.cooldownUntil : now + DECLINED_COOLDOWN_MS;
    await release(); // upstream declined: nothing spent, the day is not used
    this.log(`[TeamClaude] Claude reset on "${name}" declined upstream (${r.result || 'no result'}${r.reason ? `: ${r.reason}` : ''}); nothing was spent`);
    return { redeemed: false, account: name, reason: `upstream declined (${r.result || 'no result'}${r.reason ? `: ${r.reason}` : ''})`, result: r.result };
  }

  /**
   * Put the account back in service: drop any hold and any stored upstream
   * `rejected` verdict (a quota re-read does not touch it, so the account would
   * otherwise read `upstream-rejected` until it went stale), then re-read its
   * quota. Never fabricates a reading; if the read fails, traffic re-learns it.
   *
   * @param {Record<string, any>} account
   * @param {number} deadline
   * @returns {Promise<{ weekly: number|null, fiveHour: number|null }>} what the re-read measured; null when it failed
   */
  async _reapply(account, deadline) {
    try { this.am.clearRateLimited(account.index); } catch { /* not held */ }
    try { this.am.clearUpstreamRejected(account.index); } catch { /* not rejected */ }
    const read = await this.statusFn(account, { timeoutMs: Math.max(1, deadline - this.now()) });
    if (!read?.usage || read.usage.error) return { weekly: null, fiveHour: null };
    this.am.applyUsageData(account.index, read.usage);
    return { weekly: weeklyOf(read.usage), fiveHour: fiveHourOf(read.usage) };
  }
}
