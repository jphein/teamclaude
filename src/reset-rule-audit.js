// The audit trail of the automatic banked-reset rules (Flow c72cd862; Sen 2026-12-16).
//
// index.js's tryResetRule decides with src/reset-rules.js and spends through claude-resets.js redeemByRule;
// this module only REPORTS an attempt, it never decides or spends. The rules' behaviour is untouched.
//
// Why: the five-hour and expiry spends since 11-16 could not be audited. The VM's journal lines carry no
// timestamp, and nothing recorded the pool's live_seats when a rule spent, so "did the five-hour rule fire on a
// real wall?" had no answer. Each reported attempt now carries both:
//
//   - the journal line, as before, with ` at <ISO time>, live_seats <n>` after the grant:
//       [TeamClaude] Reset rule five-hour on "claude3" (grant g-1) at 2026-12-16T14:02:11.123Z, live_seats 0:
//         REDEEMED (ok, 2 left) — <reason>; weekly 41% → 41%, 5h 100% → 0%
//   - one request-ledger row (src/request-ledger.js recordResetRule), kind "reset_rule".
//
// `at` and live_seats are taken when the attempt BEGINS (before the live read and any spend), from
// AccountManager.liveSeats, the same function /teamclaude/quota's live_seats comes from.
//
// Which attempts are reported is unchanged: a verdict from a live read, a spend, or a no-verdict always; the
// cheap local refusals (hold, cooldown, 24 h spacing, the in-flight lock, switched off) never, since they fire on
// every response and neither read nor spend anything upstream. A thrown attempt is reported as `failed`.
//
// The quiet refusals are COUNTED instead (Sen 2026-12-16 06:34, follow-up 1): one counter per reason since the
// process started, in GET /teamclaude/resets `ruleQuietRefusals` ({ since, hold, cooldown, spacing, lock, off }).
// Not persisted: they say how often the rules were turned away locally in this run, nothing more.

import { safeLine } from './safe-text.js';

// The cheap refusals named above, by the reason redeemByRule gives them (claude-resets.js), and the counter
// each one adds to.
/** @type {ReadonlyArray<readonly [RegExp, QuietReason]>} */
const QUIET = [
  [/^holding off/, 'hold'],
  [/^cooling down/, 'cooldown'],
  [/^a rule already spent/, 'spacing'],
  [/^another reset attempt/, 'lock'],
  [/^auto-redeem is switched off/, 'off'],
];

/** @typedef {'hold'|'cooldown'|'spacing'|'lock'|'off'} QuietReason */
/** @typedef {{ since: string, hold: number, cooldown: number, spacing: number, lock: number, off: number }} QuietRefusalCounts */

/**
 * Fresh counters, all zero, stamped with when counting began.
 * @param {Date} [now]
 * @returns {QuietRefusalCounts}
 */
export function quietRefusalCounts(now = new Date()) {
  return { since: now.toISOString(), hold: 0, cooldown: 0, spacing: 0, lock: 0, off: 0 };
}

/**
 * The `teamclaude resets` text line for the counters GET /teamclaude/resets returns, or null when the
 * response carries none (a proxy older than the counters). `when` formats the `since` time.
 * @param {Partial<QuietRefusalCounts>|null|undefined} q
 * @param {(iso: string) => string} [when]
 * @returns {string|null}
 */
export function quietRefusalsLine(q, when = (iso) => iso) {
  if (!q || typeof q !== 'object') return null;
  const n = (/** @type {unknown} */ v) => (Number.isFinite(v) ? Number(v) : 0);
  const since = typeof q.since === 'string' ? when(q.since) : '?';
  return `  rule refusals since ${since}: hold ${n(q.hold)} · cooldown ${n(q.cooldown)} · spacing ${n(q.spacing)} · lock ${n(q.lock)} · off ${n(q.off)}`;
}

/**
 * Which quiet refusal a result is, or null for one that is reported (a spend, a no-verdict, any other reason).
 * @param {{ redeemed?: boolean, maybeSpent?: boolean, reason?: string }} r
 * @returns {QuietReason|null}
 */
export function quietReason(r) {
  if (r.redeemed || r.maybeSpent) return null;
  const reason = r.reason || '';
  for (const [re, key] of QUIET) if (re.test(reason)) return key;
  return null;
}

/** @param {number|null|undefined} v */
const pct = (v) => (v == null ? '?' : `${Math.round(v * 100)}%`);

/**
 * The verdict word a ledger row carries for a redeemByRule result.
 * @param {{ redeemed?: boolean, maybeSpent?: boolean }} r
 * @returns {'redeemed'|'no_verdict'|'not_redeemed'}
 */
export function ruleVerdict(r) {
  return r.redeemed ? 'redeemed' : r.maybeSpent ? 'no_verdict' : 'not_redeemed';
}

/**
 * Whether an attempt's result is reported (journal line + ledger row). Unchanged from the line's own rule.
 * @param {{ redeemed?: boolean, maybeSpent?: boolean, reason?: string }} r
 */
export function isReported(r) {
  return quietReason(r) === null;
}

/**
 * The journal line for one attempt.
 * @param {{ rule: string, seat: string, at: string, liveSeats: number|null, r: Record<string, any> }} a
 */
export function resetRuleLine({ rule, seat, at, liveSeats, r }) {
  const verdict = r.redeemed ? `REDEEMED (${r.result}, ${r.resetsLeft ?? '?'} left)` : r.maybeSpent ? 'NO VERDICT (may be spent)' : 'not redeemed';
  return `[TeamClaude] Reset rule ${rule} on "${safeLine(seat, 64)}" (grant ${r.grantId ?? '?'}) at ${at}, live_seats ${liveSeats ?? '?'}: ${verdict} — ${r.reason}; weekly ${pct(r.weeklyBefore)} → ${pct(r.weeklyAfter)}, 5h ${pct(r.fiveHourBefore)} → ${pct(r.fiveHourAfter)}`;
}

/**
 * @typedef {{ recordResetRule: (rec: { at?: unknown, seat?: unknown, rule?: unknown, grant?: unknown, verdict?: unknown, liveSeats?: unknown }) => void }} RuleLedger
 */

/**
 * Report a finished attempt: the journal line and the ledger row; a quiet refusal only adds one to its counter.
 * @param {{ rule: string, seat: string, at: string, liveSeats: number|null, r: Record<string, any>,
 *   log?: (line: string) => void, ledger?: RuleLedger|null, quiet?: QuietRefusalCounts|null }} a
 * @returns {boolean} whether it was reported
 */
export function reportResetRuleAttempt({ rule, seat, at, liveSeats, r, log = (l) => console.log(l), ledger = null, quiet = null }) {
  const q = quietReason(r);
  if (q) {
    if (quiet) quiet[q] += 1;
    return false;
  }
  log(resetRuleLine({ rule, seat, at, liveSeats, r }));
  ledger?.recordResetRule({ at, seat, rule, grant: r.grantId ?? null, verdict: ruleVerdict(r), liveSeats });
  return true;
}

/**
 * Report an attempt that threw: the journal line keeps its `Reset rule failed` prefix.
 * @param {{ rule: string, seat: string, at: string, liveSeats: number|null, error: any,
 *   log?: (line: string) => void, ledger?: RuleLedger|null }} a
 */
export function reportResetRuleFailure({ rule, seat, at, liveSeats, error, log = (l) => console.error(l), ledger = null }) {
  log(`[TeamClaude] Reset rule failed (${rule} on "${safeLine(seat, 64)}") at ${at}, live_seats ${liveSeats ?? '?'}: ${error?.message || error}`);
  ledger?.recordResetRule({ at, seat, rule, grant: null, verdict: 'failed', liveSeats });
}
