import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';

// Row 5392d858 (Sen 2026-11-28 20:58): the sweep's hold rule reads live seats
// PER MODEL, so a spent Fable bucket says "no seat for fable until <reset>"
// instead of the lane reading a wall (or "not logged in") for every model.

const H = 3_600_000;
const FAMILIES = ['opus', 'haiku', 'sonnet', 'fable', 'mythos'];
function oauth(name, extra = {}) {
  return { name, type: 'oauth', accessToken: `token-${name}`, rateLimitTier: 'default_claude_max_5x', ...extra };
}
const thresholds = { default: 0.93, unified5h: 1, unified7d: 1, unified7dFable: 1, unified7dSonnet: 1 };

test('live_by_model names every family with live_seats and next_reset', () => {
  const now = Date.now();
  const am = new AccountManager([oauth('a')], thresholds);
  Object.assign(am.accounts[0].quota, { unified5h: 0.2, unified5hReset: now + 2 * H, unified7d: 0.3, unified7dReset: now + 90 * H });
  const s = am.getQuotaSummary();
  assert.deepEqual(Object.keys(s.live_by_model).sort(), [...FAMILIES].sort());
  for (const f of FAMILIES) {
    assert.equal(s.live_by_model[f].live_seats, 1, f);
    assert.equal(s.live_by_model[f].next_reset, null, f);
    assert.deepEqual(s.live_by_model[f].barred, {}, f);
  }
  assert.equal(s.live_seats, 1, 'the top-level count is unchanged');
});

test('a spent Fable bucket bars only fable, and names when it comes back', () => {
  const now = Date.now();
  // A staleness floor past both resets, so the resets are what clear the readings (r5 covers staleness).
  const am = new AccountManager([oauth('a'), oauth('b')], thresholds, { familyStaleMs: 100 * H });
  const [a, b] = am.accounts;
  Object.assign(a.quota, { unified5h: 0.1, unified5hReset: now + 2 * H, unified7d: 0.4, unified7dReset: now + 90 * H,
    unified7dFable: 1, unified7dFableReset: now + 40 * H });
  Object.assign(b.quota, { unified5h: 0.1, unified5hReset: now + 3 * H, unified7d: 0.5, unified7dReset: now + 80 * H,
    unified7dFable: 1, unified7dFableReset: now + 30 * H });
  const s = am.getQuotaSummary();
  assert.equal(s.live_seats, 2, 'a default request still has both seats');
  assert.equal(s.live_by_model.opus.live_seats, 2);
  assert.equal(s.live_by_model.haiku.live_seats, 2);
  assert.equal(s.live_by_model.sonnet.live_seats, 2);
  assert.equal(s.live_by_model.fable.live_seats, 0);
  assert.equal(s.live_by_model.fable.next_reset, new Date(now + 30 * H).toISOString(), 'the soonest fable window');
  assert.deepEqual(s.live_by_model.fable.barred, { quota: 2 });
});

test('a spent shared week bars the families too (the gate reads the higher bucket)', () => {
  const now = Date.now();
  const am = new AccountManager([oauth('a')], thresholds);
  Object.assign(am.accounts[0].quota, { unified5h: 0.1, unified5hReset: now + 2 * H, unified7d: 1, unified7dReset: now + 50 * H,
    unified7dFable: 0.2, unified7dFableReset: now + 20 * H });
  const s = am.getQuotaSummary();
  for (const f of FAMILIES) {
    assert.equal(s.live_by_model[f].live_seats, 0, f);
    assert.equal(s.live_by_model[f].next_reset, new Date(now + 50 * H).toISOString(), `${f} is back when the shared week resets`);
  }
});

test('a disabled seat keeps its reason and names no return time', () => {
  const am = new AccountManager([oauth('a'), oauth('off', { disabled: true })], thresholds);
  const s = am.getQuotaSummary();
  assert.equal(s.live_by_model.haiku.live_seats, 1);
  assert.deepEqual(s.live_by_model.haiku.barred, { disabled: 1 }, 'the reason travels, so a lane can tell a wall from a logout');
  assert.equal(s.live_by_model.haiku.next_reset, null, 'a disabled seat comes back on no clock');
});

test("the shared week's own cap bars a family too, and its reset is the one named", () => {
  const now = Date.now();
  // A 50% cap on the shared week: capExceeded applies it to every request, Fable included.
  const am = new AccountManager([oauth('a', { maxUsage: { unified7d: 0.5 } })], thresholds);
  Object.assign(am.accounts[0].quota, { unified5h: 0.1, unified5hReset: now + 2 * H, unified7d: 0.6, unified7dReset: now + 60 * H,
    unified7dFable: 0.2, unified7dFableReset: now + 20 * H });
  const s = am.getQuotaSummary();
  assert.equal(s.live_by_model.fable.live_seats, 0);
  assert.deepEqual(s.live_by_model.fable.barred, { capped: 1 });
  assert.equal(s.live_by_model.fable.next_reset, new Date(now + 60 * H).toISOString());
});

// ---- xreview r1 at 3cf2f2c (gpt-6.1-sol): each counterexample below is its finding.

test('a family whose threshold is looser than the default one is live where the default request is not (r1 #1)', () => {
  const now = Date.now();
  const am = new AccountManager([oauth('a')], { default: 0.93, unified5h: 1, unified7d: 0.5, unified7dFable: 1 });
  Object.assign(am.accounts[0].quota, { unified5h: 0.1, unified5hReset: now + 2 * H, unified7d: 0.6, unified7dReset: now + 60 * H,
    unified7dFable: 0.2, unified7dFableReset: now + 20 * H });
  const s = am.getQuotaSummary();
  assert.equal(s.live_seats, 0, 'the default request is barred at the shared 50%');
  assert.equal(s.live_by_model.fable.live_seats, 1, "fable's gate reads 0.6 against its own 1.0");
  assert.equal(s.live_by_model.opus.live_seats, 0);
});

test('a scoped window does not hide the shared week that outlasts it (r1 #2)', () => {
  const now = Date.now();
  const am = new AccountManager([oauth('a')], { default: 0.93, unified5h: 1, unified7d: 0.9 });
  Object.assign(am.accounts[0].quota, { unified5h: 0.1, unified5hReset: now + 2 * H, unified7d: 0.95, unified7dReset: now + 20 * H,
    scopedWeekly: { opus: { utilization: 1, resetAt: now + 2 * H } } });
  const s = am.getQuotaSummary();
  assert.equal(s.live_by_model.opus.live_seats, 0);
  assert.equal(s.live_by_model.opus.next_reset, new Date(now + 20 * H).toISOString(), 'back when the LAST bar ends');
});

test("the shared week's cap is read on the shared value, not on a scoped one (r1 #3)", () => {
  const now = Date.now();
  const am = new AccountManager([oauth('a', { maxUsage: { unified7d: 0.5 } })], thresholds);
  Object.assign(am.accounts[0].quota, { unified5h: 0.1, unified5hReset: now + 2 * H, unified7d: 0.6, unified7dReset: now + 20 * H,
    scopedWeekly: { opus: { utilization: 0.8, resetAt: now + 2 * H } } });
  const s = am.getQuotaSummary();
  assert.equal(s.live_by_model.opus.live_seats, 0);
  assert.equal(s.live_by_model.opus.next_reset, new Date(now + 20 * H).toISOString());
});

test('a model refusal is seen through the id lanes actually send, and its bench end is named (r1 #4)', () => {
  const now = Date.now();
  const am = new AccountManager([oauth('a'), oauth('b')], thresholds);
  const [a, b] = am.accounts;
  for (const acct of [a, b]) Object.assign(acct.quota, { unified5h: 0.1, unified5hReset: now + 2 * H, unified7d: 0.3, unified7dReset: now + 90 * H });
  a.usage.recentModels = { 'claude-fable-5-2': now - 1000 };
  a.modelDenied = { 'claude-fable-5-2': now + 3 * H };
  const s = am.getQuotaSummary();
  assert.equal(s.live_by_model.fable.model, 'claude-fable-5-2', 'the family is asked with the id the pool last served');
  assert.equal(s.live_by_model.fable.live_seats, 1);
  assert.deepEqual(s.live_by_model.fable.barred, { 'model-denied': 1 });
  assert.equal(s.live_by_model.fable.next_reset, new Date(now + 3 * H).toISOString());
  assert.equal(s.live_by_model.opus.model, 'claude-opus', 'no id seen for opus: the family name stands in');
});

test('a seat a route excludes from a family promises no return for it (r1 #4)', () => {
  const now = Date.now();
  const am = new AccountManager([oauth('a'), oauth('b')], thresholds, { routes: [{ name: 'fable', match: ['claude-fable-*'], accounts: ['b'] }] });
  const [a, b] = am.accounts;
  Object.assign(a.quota, { unified5h: 1, unified5hReset: now + 2 * H, unified7d: 0.3, unified7dReset: now + 90 * H });
  Object.assign(b.quota, { unified5h: 1, unified5hReset: now + 4 * H, unified7d: 0.3, unified7dReset: now + 90 * H });
  b.usage.recentModels = { 'claude-fable-5-2': now - 1000 };
  const s = am.getQuotaSummary();
  assert.equal(s.live_by_model.fable.live_seats, 0);
  assert.equal(s.live_by_model.fable.next_reset, new Date(now + 4 * H).toISOString(), "a's 5h reset cannot bring fable back on a");
});

// ---- xreview r2 at be2f5c1 (gpt-6.1-sol).

test('a bar with no known end is not hidden behind a dated one (r2 #1)', () => {
  const now = Date.now();
  const am = new AccountManager([oauth('a')], thresholds);
  Object.assign(am.accounts[0].quota, { unified5h: 0.1, unified5hReset: now + 2 * H, unified7d: 1, unified7dReset: null,
    unified7dFable: 1, unified7dFableReset: now + 24 * H });
  const s = am.getQuotaSummary();
  assert.equal(s.live_by_model.fable.live_seats, 0);
  assert.equal(s.live_by_model.fable.next_reset, null, 'the shared week still bars it after the fable reset, until a time nobody knows');
  assert.equal(s.next_reset, null);
});

test('a timed hold names its end, alone or with a spent window (r2 #2)', () => {
  const now = Date.now();
  const am = new AccountManager([oauth('held'), oauth('both')], thresholds);
  const [held, both] = am.accounts;
  Object.assign(held.quota, { unified5h: 0.1, unified5hReset: now + 2 * H, unified7d: 0.3, unified7dReset: now + 90 * H });
  held.entitlementDeniedUntil = now + 0.1 * H;
  Object.assign(both.quota, { unified5h: 0.1, unified5hReset: now + 2 * H, unified7d: 1, unified7dReset: now + 50 * H });
  both.routingFailedUntil = now + 0.2 * H;
  const s = am.getQuotaSummary();
  assert.equal(s.live_seats, 0);
  assert.equal(s.next_reset, new Date(now + 0.1 * H).toISOString(), 'the entitlement hold ends first');
  assert.equal(s.live_by_model.haiku.next_reset, new Date(now + 0.1 * H).toISOString());
  assert.deepEqual(s.live_by_model.haiku.barred, { entitlement: 1, routing: 1 });
  both.routingFailedUntil = now + 60 * H; held.entitlementDeniedUntil = now + 70 * H;
  assert.equal(am.getQuotaSummary().live_by_model.opus.next_reset, new Date(now + 60 * H).toISOString(), 'the hold outlasting the week wins');
});

test('a spent token or request limit names its reset (r2 #3)', () => {
  const now = Date.now();
  const am = new AccountManager([oauth('a')], thresholds);
  Object.assign(am.accounts[0].quota, { tokensLimit: 100, tokensRemaining: 0, resetsAt: new Date(now + H).toISOString() });
  const s = am.getQuotaSummary();
  assert.equal(s.live_by_model.sonnet.live_seats, 0);
  assert.equal(s.live_by_model.sonnet.next_reset, new Date(now + H).toISOString());
});

test('a throttle hidden behind a cap does not flip between the default ask and the family asks (r2 #5)', () => {
  const realNow = Date.now;
  let t = realNow();
  Date.now = () => t;
  try {
    const am = new AccountManager([oauth('c', { maxUsage: { unified7d: 0.5 } })], thresholds);
    const c = am.accounts[0];
    Object.assign(c.quota, { unified5h: 0.1, unified5hReset: t + 2 * H, unified7d: 0.6, unified7dReset: t + 1000 });
    c.status = 'throttled'; c.rateLimitedUntil = t + 500; c.throttledAt = t;
    const real = am.unavailableReason.bind(am);
    // The clock passes the cap's reset and the throttle's end right after the default verdict is taken.
    am.unavailableReason = (acct, model, ...rest) => { const r = real(acct, model, ...rest); if (model == null) t += 2000; return r; };
    const s = am.getQuotaSummary();
    assert.equal(s.live_seats, 0);
    for (const f of FAMILIES) assert.equal(s.live_by_model[f].live_seats, 0, `${f} keeps the verdict taken with the throttle`);
    assert.equal(c.status, 'throttled', 'no family ask flipped it');
  } finally {
    Date.now = realNow;
  }
});

// ---- xreview r3 at f81a80a (gpt-6.1-sol).

test('a bench end never stands in for a bar with no known end (r3 #1)', () => {
  const now = Date.now();
  const usd = (usedMinor) => ({ enabled: true, usedMinor, limitMinor: 1_000_000, currency: 'USD', exponent: 2 });
  const am = new AccountManager([oauth('week'), oauth('money', { maxSpend: 10 })], thresholds);
  const [week, money] = am.accounts;
  // The shared week is spent with no known reset; a fable bench ends in 1 h.
  Object.assign(week.quota, { unified5h: 0.1, unified5hReset: now + 2 * H, unified7d: 1, unified7dReset: null });
  // Past its money cap with the 5h reading spent: its reset (30 min) clears the reading to unknown before the
  // bench ends, and an unknown reading binds the cap, so the bench end brings nothing back (r6, r7).
  Object.assign(money.quota, { unified5h: 1, unified5hReset: now + 0.5 * H, unified7d: 0.3, unified7dReset: now + 90 * H,
    spend: usd(2000) });
  for (const a of [week, money]) {
    a.usage.recentModels = { 'claude-fable-5-2': now - 1000 };
    a.modelDenied = { 'claude-fable-5-2': now + H };
  }
  const s = am.getQuotaSummary();
  assert.equal(s.live_by_model.fable.live_seats, 0);
  assert.equal(s.live_by_model.fable.next_reset, null, 'no seat can promise the bench end while another bar has no end');
});

// ---- xreview r4 at cc9b839 (gpt-6.1-sol).

test('an upstream rejection is a bar until it goes stale or its window resets (r4)', () => {
  const now = Date.now();
  const am = new AccountManager([oauth('a')], thresholds);
  const a = am.accounts[0];
  Object.assign(a.quota, { unified5h: 0.1, unified5hReset: now + 3 * H, unified7d: 0.3, unified7dReset: now + 90 * H,
    unifiedStatus: 'rejected', unifiedStatusSeenAt: now });
  a.status = 'throttled'; a.rateLimitedUntil = now + 60_000; a.throttledAt = now;
  a.usage.recentModels = { 'claude-fable-5-2': now - 1000 };
  a.modelDenied = { 'claude-fable-5-2': now + 30_000 };
  const until = Math.min(now + am.statusStaleMs, now + 3 * H);
  const s = am.getQuotaSummary();
  assert.equal(s.live_seats, 0);
  assert.equal(s.next_reset, new Date(Math.max(until, now + 60_000)).toISOString(), 'not the throttle end: the rejection outlasts it');
  assert.equal(s.live_by_model.fable.next_reset, new Date(Math.max(until, now + 60_000)).toISOString(), 'nor the bench end');
});

// ---- xreview r5 at e625d8c (gpt-6.1-sol): a spent family reading also clears when it goes stale.

test('a spent family reading names its staleness deadline, with no reset or a distant one (r5 #1)', () => {
  const now = Date.now();
  const am = new AccountManager([oauth('none'), oauth('far')], thresholds);
  const [none, far] = am.accounts;
  const base = { unified5h: 0.1, unified5hReset: now + 2 * H, unified7d: 0.3, unified7dReset: now + 400 * H };
  Object.assign(none.quota, base, { unified7dFable: 1, unified7dFableReset: null, unified7dFableSeenAt: now });
  Object.assign(far.quota, base, { unified7dFable: 1, unified7dFableReset: now + am.familyStaleMs + 50 * H, unified7dFableSeenAt: now });
  const s = am.getQuotaSummary();
  assert.equal(s.live_by_model.fable.live_seats, 0);
  assert.equal(s.live_by_model.fable.next_reset, new Date(now + am.familyStaleMs).toISOString());
  // A bench outlasting the staleness deadline is the later bar.
  for (const a of [none, far]) { a.usage.recentModels = { 'claude-fable-5-2': now - 1000 }; a.modelDenied = { 'claude-fable-5-2': now + am.familyStaleMs + H }; }
  assert.equal(am.getQuotaSummary().live_by_model.fable.next_reset, new Date(now + am.familyStaleMs + H).toISOString());
});

test('a capped family reading with no reset names the end of its hold, and the seat serves then (r5 #2)', () => {
  const realNow = Date.now;
  let t = realNow();
  Date.now = () => t;
  try {
    const am = new AccountManager([oauth('a', { maxUsage: { unified7dFable: 0.5 } })], thresholds);
    const a = am.accounts[0];
    Object.assign(a.quota, { unified5h: 0.1, unified5hReset: t + 2 * H, unified7d: 0.3, unified7dReset: t + 40 * 24 * H,
      unified7dFable: 1, unified7dFableReset: null, unified7dFableSeenAt: t });
    const s = am.getQuotaSummary();
    assert.equal(s.live_by_model.fable.live_seats, 0);
    const named = Date.parse(s.live_by_model.fable.next_reset);
    assert.ok(Number.isFinite(named), 'a known release, not null');
    t = named;
    assert.equal(am.unavailableReason(a, s.live_by_model.fable.model), null, 'it serves fable at the time named');
  } finally {
    Date.now = realNow;
  }
});

// ---- xreview r6 at bb33aef (gpt-6.1-sol).

test('a seat past its money cap names no reset: the reset clears the reading the cap needs (r6)', () => {
  const realNow = Date.now;
  let t = realNow();
  Date.now = () => t;
  try {
    const usd = (usedMinor) => ({ enabled: true, usedMinor, limitMinor: 1_000_000, currency: 'USD', exponent: 2 });
    const am = new AccountManager([oauth('a', { maxSpend: 10 })], { default: 0.93, unified5h: 0.93, unified7d: 1 });
    const a = am.accounts[0];
    Object.assign(a.quota, { unified5h: 0.95, unified5hReset: t + H, unified7d: 0.2, unified7dReset: t + 90 * H, spend: usd(2000) });
    const s = am.getQuotaSummary();
    assert.equal(s.live_seats, 0, 'barred on the 5h threshold, the money cap not binding yet');
    assert.equal(s.next_reset, null);
    assert.equal(s.live_by_model.opus.next_reset, null);
    t += H;
    assert.equal(am.unavailableReason(a, 'claude-opus'), 'spend-capped', 'the reset left it barred: no clock brings it back');
  } finally {
    Date.now = realNow;
  }
});

// ---- xreview r7 at d6f290c (gpt-6.1-sol).

test('past its money cap, a seat whose readings outlast a bench or hold names that end, and serves then (r7)', () => {
  const realNow = Date.now;
  let t = realNow();
  Date.now = () => t;
  try {
    const usd = (usedMinor) => ({ enabled: true, usedMinor, limitMinor: 1_000_000, currency: 'USD', exponent: 2 });
    const am = new AccountManager([oauth('a', { maxSpend: 10 })], thresholds);
    const a = am.accounts[0];
    Object.assign(a.quota, { unified5h: 0.1, unified5hReset: t + 2 * H, unified7d: 0.3, unified7dReset: t + 90 * H, spend: usd(2000) });
    a.usage.recentModels = { 'claude-opus-5-5': t - 1000 };
    a.modelDenied = { 'claude-opus-5-5': t + H };
    a.entitlementDeniedUntil = t + 0.5 * H;
    const s = am.getQuotaSummary();
    assert.equal(s.next_reset, new Date(t + 0.5 * H).toISOString(), 'the hold ends inside both windows');
    assert.equal(s.live_by_model.opus.next_reset, new Date(t + H).toISOString(), 'the bench ends inside both windows');
    t += H;
    assert.equal(am.unavailableReason(a, 'claude-opus-5-5'), null, 'it serves at the time named');
  } finally {
    Date.now = realNow;
  }
});

// ---- xreview r8 at a1e9132 (gpt-6.1-sol).

test('past its money cap, a spent scoped window of a dedicated family is a bar until its reset (r8)', () => {
  const realNow = Date.now;
  let t = realNow();
  Date.now = () => t;
  try {
    const usd = (usedMinor) => ({ enabled: true, usedMinor, limitMinor: 1_000_000, currency: 'USD', exponent: 2 });
    const am = new AccountManager([oauth('a', { maxSpend: 10 })], thresholds);
    const a = am.accounts[0];
    Object.assign(a.quota, { unified5h: 0.1, unified5hReset: t + 10 * H, unified7d: 0.3, unified7dReset: t + 90 * H,
      unified7dFable: 0.2, unified7dFableReset: t + 80 * H, spend: usd(2000),
      scopedWeekly: { fable: { utilization: 1, resetAt: t + 3 * H } } });
    a.usage.recentModels = { 'claude-fable-5-2': t - 1000 };
    let s = am.getQuotaSummary();
    assert.deepEqual(s.live_by_model.fable.barred, { 'spend-capped': 1 });
    assert.equal(s.live_by_model.fable.next_reset, new Date(t + 3 * H).toISOString(), 'without a bench: the scoped reset');
    a.modelDenied = { 'claude-fable-5-2': t + H };
    s = am.getQuotaSummary();
    assert.equal(s.live_by_model.fable.next_reset, new Date(t + 3 * H).toISOString(), 'with a shorter bench: still the scoped reset');
    t += 3 * H;
    assert.equal(am.unavailableReason(a, 'claude-fable-5-2'), null, 'it serves at the time named');
  } finally {
    Date.now = realNow;
  }
});

// ---- xreview r9 at ad9c72c (gpt-6.1-sol).

test('a seat marked throttled with no end is asked per family, as the gate reads it (r9 #1)', () => {
  const now = Date.now();
  const am = new AccountManager([oauth('a')], { default: 0.93, unified5h: 1, unified7d: 0.5, unified7dFable: 1 });
  const a = am.accounts[0];
  Object.assign(a.quota, { unified5h: 0.1, unified5hReset: now + 2 * H, unified7d: 0.6, unified7dReset: now + 60 * H,
    unified7dFable: 0.2, unified7dFableReset: now + 20 * H });
  a.status = 'throttled'; a.rateLimitedUntil = null;
  const s = am.getQuotaSummary();
  assert.equal(s.live_seats, 0);
  assert.equal(s.live_by_model.fable.live_seats, 1, 'the gate reads no throttle without an end, and fable is under its own threshold');
});

test('a zero/zero standard quota is no bar, as the gate compares it (r9 #2)', () => {
  const now = Date.now();
  const am = new AccountManager([oauth('a')], thresholds);
  const a = am.accounts[0];
  Object.assign(a.quota, { unified5h: 0.1, unified5hReset: now + 2 * H, unified7d: 0.3, unified7dReset: now + 90 * H,
    tokensLimit: 0, tokensRemaining: 0, resetsAt: new Date(now + 10 * H).toISOString() });
  a.usage.recentModels = { 'claude-fable-5-2': now - 1000 };
  a.modelDenied = { 'claude-fable-5-2': now + H };
  const s = am.getQuotaSummary();
  assert.equal(s.live_by_model.fable.next_reset, new Date(now + H).toISOString(), 'the bench end, not the token reset');
});

// ---- xreview r10 at 2aac3fa (gpt-6.1-sol).

test('past its money cap, a reading that resets to stated-absent proves the seat free (r10)', () => {
  const realNow = Date.now;
  let t = realNow();
  Date.now = () => t;
  try {
    const usd = (usedMinor) => ({ enabled: true, usedMinor, limitMinor: 1_000_000, currency: 'USD', exponent: 2 });
    const am = new AccountManager([oauth('a', { maxSpend: 10 })], { default: 0.93, unified5h: 1, unified7d: 0.93 });
    const a = am.accounts[0];
    Object.assign(a.quota, { unified5h: 0.1, unified5hReset: t + 10 * H, unified7d: 0.95, unified7dReset: t + H,
      weeklyWindowStated: false, spend: usd(2000) });
    const s = am.getQuotaSummary();
    assert.equal(s.live_seats, 0);
    assert.equal(s.next_reset, new Date(t + H).toISOString());
    assert.equal(s.live_by_model.opus.next_reset, new Date(t + H).toISOString());
    t += H;
    assert.equal(am.unavailableReason(a, 'claude-opus'), null, 'it serves at the time named');
  } finally {
    Date.now = realNow;
  }
});
