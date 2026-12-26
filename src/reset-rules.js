// The automatic banked-reset rules beyond the pool-dry spend (JP 2026-11-16 08:26: "come up with our
// automatic reset strategy"; Sen's strategy, items 3 and 3a). A pure decision over what the proxy
// already knows: the seat's quota, the last reset probe's id-free reading, the pool's 5-hour headroom.
// It never spends. The redeemer (claude-resets.js redeemByRule) re-reads the seat live and re-checks
// before any claim, so a stale reading here costs at most one zero-spend status read.
//
//  - 'expiry': a reset that clears the weekly and EXPIRES before the seat's own week resets would be
//    lost unspent, so spend it while it still buys something: at a work-block start (the first request
//    after >= 30 min idle) once the seat's weekly use is >= 60 %.
//  - 'five-hour': only when the fleet is actually waiting on 5-hour walls: this seat is at its 5-hour
//    wall (its 5h use at the proxy's own 5h switch threshold, at most 98 %: a seat the proxy has stopped
//    routing to never climbs to 100 %), its week still has room (< 70 % used) and the pool's SERVABLE
//    5-hour remaining (seats whose week is not spent) is under 20 %; spends a
//    reset that clears the 5-hour window but NOT the weekly (a weekly-clearing reset is never burnt on
//    a 5-hour wall).
//  - 'expiring': a seat that is OUT OF ROTATION (parked at a switch threshold, or rejected upstream)
//    while the rest of the pool serves gets no request, so neither rule above ever sees it and the pool
//    walk waits for a dry pool: its next grant would expire unspent. Within NEAR_EXPIRY_MS of the
//    grant's expiry, spend it. Only when neither rule above applies; a seat in rotation never takes it.
//    The probe pass (every RESETS_PROBE_EVERY_MS, idle 0) is what reaches a parked seat.
// All: only the seat's next grant (upstream spends only next_grant_id), usable now, and at most one
// rule spend per seat per 24 h (enforced by the redeemer, with the fleet hold and its cooldowns).

export const WORK_BLOCK_IDLE_MS = 30 * 60_000;
export const EXPIRY_MIN_WEEKLY = 0.6;
export const FIVE_HOUR_MAX_WEEKLY = 0.7;
export const FIVE_HOUR_POOL_BELOW = 0.2;
const AT_WALL = 0.98;
// How long before its next grant expires a parked seat spends it. Wide enough that the slowest ordinary
// path to a claim still lands inside it: ONE fleet hold after a spend elsewhere (1 h), a seat cooldown
// after a decline or an unread answer (30 min), and two probe ticks (30 min each: the one that sees it
// and one after a failed read), 2.5 h. Narrow enough that the pool walk keeps the grant for a dry pool
// until then. Pinned by test/reset-expiring.test.js against the redeemer's and the probe's own constants.
// Not covered by that bound, each written down here and shown by a test there (xreview PR 200 r1):
//  - a seat whose last live read held nothing usable sits out NOTHING_COOLDOWN_MS (6 h,
//    claude-resets.js); a grant that turns usable inside that cooldown can expire. The cooldown is kept.
//  - the 1 h fleet hold renews with every spend, on any seat: parked seats entering the window together
//    are spent one per hold, earliest expiry first (byEarliestExpiry), so of four the third to expire
//    can be lost. The bound is per seat, not per fleet.
//  - a probe pass waits on each seat for at most PROBE_SEAT_BUDGET_MS (seat-resets.js): a stalled seat
//    delays the rules by that much, never for good.
export const NEAR_EXPIRY_MS = 3 * 3600_000;
// The verdicts (AccountManager.unavailableReason) that mean "out of rotation" here: a switch threshold
// or a stored upstream rejection. Both are verdicts a reset clears (claude-resets.js RESET_CLEARS_VERDICTS),
// so the redeemer's own check agrees; a disabled, capped, errored or routed-away seat is not one.
const OUT_OF_ROTATION = new Set(['quota', 'upstream-rejected']);

/**
 * The seats in the order a rule pass should try them: the one whose next grant expires first, first
 * (xreview PR 200 r1 #2). Only one attempt runs at a time (the redeemer's lock), so the pass's first
 * pick is the one spent; list order would let a later expiry take the slot. A seat with no reading or
 * no stated expiry goes last; ties keep list order. Spend eligibility is not touched: ruleFor still
 * decides each seat.
 * @template {Record<string, any>} A
 * @param {A[]} accounts
 * @param {(account: A) => { grants?: Array<{ next?: boolean, endsAt?: number|null }> }|null|undefined} keptOf
 * @returns {A[]}
 */
export function byEarliestExpiry(accounts, keptOf) {
  const endsOf = (/** @type {A} */ a) => {
    const t = (keptOf(a)?.grants || []).find(g => g.next === true)?.endsAt;
    return typeof t === 'number' && Number.isFinite(t) ? t : Infinity;
  };
  return accounts.map((a, i) => ({ a, i, t: endsOf(a) }))
    .sort((x, y) => (x.t === y.t ? x.i - y.i : x.t - y.t))
    .map(x => x.a);
}

/**
 * Whether a seat's verdict takes it out of rotation in the sense of the 'expiring' rule.
 * @param {string|null|undefined} verdict
 */
export function outOfRotation(verdict) {
  return typeof verdict === 'string' && OUT_OF_ROTATION.has(verdict);
}

/**
 * `outOfRotation`: the seat's verdict says it is parked or rejected (outOfRotation() above); only the
 * 'expiring' rule reads it, so a seat in rotation is judged exactly as before.
 * @param {{ quota?: Record<string, any> }} account
 * @param {{ now: number, outOfRotation?: boolean, kept: { eligible?: boolean, grants?: Array<{ next?: boolean, usable?: boolean, clearsWeekly?: boolean, clears?: string[], resetsLeft?: number, endsAt?: number|null }> }|null|undefined, idleMs?: number|null, pool5hRemaining?: number|null, fiveHourWall?: number|null }} ctx
 * @returns {{ rule: 'expiry'|'five-hour'|'expiring', reason: string }|null}
 */
export function ruleFor(account, { now, kept, idleMs = null, pool5hRemaining = null, fiveHourWall = null, outOfRotation = false }) {
  if (!kept?.eligible) return null;
  const next = (kept.grants || []).find(g => g.next === true);
  if (!next || !next.usable || !(Number(next.resetsLeft) >= 1)) return null;
  if (next.endsAt != null && next.endsAt <= now) return null;
  const pick = servingRule(account, next, { now, idleMs, pool5hRemaining, fiveHourWall });
  if (pick || outOfRotation !== true) return pick;
  if (next.endsAt == null || next.endsAt - now > NEAR_EXPIRY_MS) return null;
  return { rule: 'expiring', reason: `out of rotation, and its next reset expires in ${Math.max(1, Math.round((next.endsAt - now) / 60_000))} min` };
}

/**
 * The 'expiry' and 'five-hour' rules, unchanged.
 * @param {{ quota?: Record<string, any> }} account
 * @param {{ clearsWeekly?: boolean, clears?: string[], endsAt?: number|null }} next
 * @param {{ now: number, idleMs: number|null, pool5hRemaining: number|null, fiveHourWall: number|null }} opts
 * @returns {{ rule: 'expiry'|'five-hour', reason: string }|null}
 */
function servingRule(account, next, { now, idleMs, pool5hRemaining, fiveHourWall }) {
  const q = account?.quota || {};
  const weekly = num(q.unified7d);
  const weeklyReset = num(q.unified7dReset);

  if (next.clearsWeekly) {
    if (idleMs != null && idleMs < WORK_BLOCK_IDLE_MS) return null;
    if (weekly == null || weekly < EXPIRY_MIN_WEEKLY) return null;
    if (next.endsAt == null || weeklyReset == null || weeklyReset <= now || !(next.endsAt < weeklyReset)) return null;
    return { rule: 'expiry', reason: `its weekly reset expires before the seat's week resets, weekly at ${pct(weekly)}, work block starting` };
  }

  if (!(next.clears || []).includes('five_hour')) return null;
  const five = num(q.unified5h), fiveReset = num(q.unified5hReset);
  if (five == null || five < atWall(fiveHourWall) || fiveReset == null || fiveReset <= now) return null;
  if (weekly == null || weekly >= FIVE_HOUR_MAX_WEEKLY) return null;
  if (pool5hRemaining == null || !(pool5hRemaining < FIVE_HOUR_POOL_BELOW)) return null;
  return { rule: 'five-hour', reason: `at its 5-hour wall with weekly at ${pct(weekly)}, pool 5-hour at ${pct(1 - pool5hRemaining)} used` };
}

const WALL_FLOOR = 0.9;
/**
 * The 5-hour wall: the proxy's 5h switch threshold for the seat, kept within 90–98 %. The floor stops
 * a threshold set low to hold a seat back (a reservation, not a wall) from spending a reset early.
 * @param {number|null|undefined} threshold
 */
export function atWall(threshold) {
  return typeof threshold === 'number' && Number.isFinite(threshold) ? Math.max(WALL_FLOOR, Math.min(AT_WALL, threshold)) : AT_WALL;
}

/** @param {unknown} v */
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
/** @param {number} v */
const pct = (v) => `${Math.round(v * 100)}%`;
