import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { getStatePath } from '../src/config.js';
import { buildQuotaSummary } from '../src/quota-summary.js';
import { scopedWeeklyRows } from '../src/dashboard.js';
import { ClaudeResetRedeemer } from '../src/claude-resets.js';

function oauth(name, extra = {}) {
  return { name, type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3600_000, ...extra };
}

test('exportQuotaState carries only persistable fields and identity, no credentials', () => {
  const am = new AccountManager([oauth('a', { accountUuid: 'p1', orgUuid: 'o1', orgName: 'Acme' })], 0.98);
  am.accounts[0].quota.unified7d = 0.42;
  const [entry] = am.exportQuotaState();

  // `provider` and `accountId` are identity, not credentials: they are what
  // identifies an account that has no Anthropic uuid to be matched by.
  assert.deepEqual(
    Object.keys(entry).sort(),
    // `outsideSpend` is learned state like `adaptive` (#475): per-window sums,
    // never a token or an activity stamp.
    ['accountUuid', 'accountId', 'userId', 'provider', 'name', 'orgName', 'orgUuid', 'profile', 'quota', 'adaptive', 'outsideSpend'].sort(),
  );
  assert.equal(entry.accountUuid, 'p1');
  assert.equal(entry.provider, 'anthropic');
  assert.equal(entry.quota.unified7d, 0.42);
  // Transient/credential fields must not leak.
  assert.ok(!('probing' in entry.quota));
  assert.ok(!('rateLimitedUntil' in entry.quota));
  assert.ok(!('credential' in entry));
  assert.ok(!('accessToken' in entry));
});

test('adaptive burn and concurrency learning survive an identity-matched restart', () => {
  const am1 = new AccountManager([oauth('a', { accountUuid: 'p1' })], 0.98);
  const t0 = Date.now();
  am1.burnRateLearner.observeUtilization(0, 'unified7d', 0.10, t0);
  am1.burnRateLearner.observeUtilization(0, 'unified7d', 0.20, t0 + 5 * 60_000);
  am1.concurrencyLearner.caps.set(0, 3.5);
  const reserve = am1.burnRateLearner.reserve(0, 'unified7d');

  const am2 = new AccountManager([oauth('a', { accountUuid: 'p1' })], 0.98);
  am2.restoreQuotaState(am1.exportQuotaState());

  assert.equal(am2.burnRateLearner.reserve(0, 'unified7d'), reserve);
  assert.equal(am2.concurrencyLearner.cap(0), 3.5);
});

test('quota survives an export → restore round-trip', () => {
  const am1 = new AccountManager([oauth('a', { accountUuid: 'p1', orgUuid: 'o1' })], 0.98);
  const future = Date.now() + 3600_000;
  Object.assign(am1.accounts[0].quota, { unified5h: 0.3, unified7d: 0.6, unified7dReset: future, sessionWindowStated: true, weeklyWindowStated: false });

  const am2 = new AccountManager([oauth('a', { accountUuid: 'p1', orgUuid: 'o1' })], 0.98);
  am2.restoreQuotaState(am1.exportQuotaState());

  assert.equal(am2.accounts[0].quota.unified5h, 0.3);
  assert.equal(am2.accounts[0].quota.unified7d, 0.6);
  assert.equal(am2.accounts[0].quota.unified7dReset, future);
  assert.equal(am2.accounts[0].quota.sessionWindowStated, true);
  assert.equal(am2.accounts[0].quota.weeklyWindowStated, false);
  assert.equal(am2.accounts[0].probing, false); // weekly window known → not probing
});

test('quota tier metadata survives an export → restore round-trip', () => {
  const am1 = new AccountManager([oauth('a', {
    accountUuid: 'p1', organizationType: 'claude_team',
    rateLimitTier: 'default_raven', seatTier: 'team_standard',
  })], 0.98);
  const saved = am1.exportQuotaState();
  const am2 = new AccountManager([oauth('a', { accountUuid: 'p1' })], 0.98);

  am2.restoreQuotaState(saved);

  assert.equal(am2.accounts[0].organizationType, 'claude_team');
  assert.equal(am2.accounts[0].rateLimitTier, 'default_raven');
  assert.equal(am2.accounts[0].seatTier, 'team_standard');
});

test('restore matches by identity, not array position', () => {
  const am1 = new AccountManager([
    oauth('a@x.com (Acme)', { accountUuid: 'p1', orgUuid: 'o1' }),
    oauth('a@x.com (Personal)', { accountUuid: 'p1', orgUuid: 'o2' }),
  ], 0.98);
  am1.accounts[0].quota.unified7d = 0.1; // Acme
  am1.accounts[1].quota.unified7d = 0.9; // Personal
  const saved = am1.exportQuotaState();

  // Reverse the order in the new manager — restore must still match by org.
  const am2 = new AccountManager([
    oauth('a@x.com (Personal)', { accountUuid: 'p1', orgUuid: 'o2' }),
    oauth('a@x.com (Acme)', { accountUuid: 'p1', orgUuid: 'o1' }),
  ], 0.98);
  am2.restoreQuotaState(saved);

  assert.equal(am2.accounts[0].quota.unified7d, 0.9); // Personal
  assert.equal(am2.accounts[1].quota.unified7d, 0.1); // Acme
});

test('a restored window whose reset already passed is cleared on first use', () => {
  const am = new AccountManager([oauth('a', { accountUuid: 'p1' })], 0.98);
  am.restoreQuotaState([
    { accountUuid: 'p1', quota: { unified7d: 0.5, unified7dReset: 1000 } }, // reset far in the past
  ]);
  assert.equal(am.accounts[0].quota.unified7d, 0.5); // restored...
  am.refreshExpiredQuotas();
  assert.equal(am.accounts[0].quota.unified7d, null); // ...then cleared as stale
});

// Fork: upstream defines these earlier in its file, in tests the fork does not carry.
const H = 3600_000;
const OPUS = 'claude-opus-5';
const roundTrip = value => JSON.parse(JSON.stringify(value));
const SONNET = 'claude-sonnet-4-5';
const FABLE = 'claude-fable-5';

// One account restored from `quota`, as a state file would restore it.
function restoredWith(quota, extra = {}) {
  const am = new AccountManager([oauth('a', { id: 'id-a', accountUuid: 'p1', ...extra })], 0.98);
  am.restoreQuotaState([{ accountUuid: 'p1', quota }]);
  return am;
}

test('a non-number saved 5-hour reading restores as none, and the probe still picks the least used account', () => {
  const now = Date.now();
  const row = (id, extra = {}) => oauth(id, { id, accountUuid: `uuid-${id}`, allowExtraUsage: true, ...extra });
  const fleet = fiveA => {
    const am = new AccountManager([row('a'), row('b')], 0.9);
    const weekly = { unified7dReset: now + 48 * H };
    am.restoreQuotaState(roundTrip([
      { id: 'a', accountUuid: 'uuid-a', quota: { ...weekly, unified7d: 0.95, unified5h: fiveA, unified5hReset: now + 2 * H } },
      { id: 'b', accountUuid: 'uuid-b', quota: { ...weekly, unified7d: 0.97, unified5h: 0.1, unified5hReset: now + 2 * H } },
    ]));
    return am;
  };
  const damaged = fleet('n/a');
  const twin = fleet(null);
  assert.equal(damaged.accounts[0].quota.unified5h, null);
  // Fork: upstream also checks its paid-fallback tiering here (fallbackTier), which the fork
  // does not carry; the restore itself is what this test proves.
  assert.equal(twin.accounts[0].quota.unified5h, null);

  // The probe goes to the least used account wherever the damaged one sits.
  for (const order of [['a', 'b', 'c'], ['b', 'c', 'a']]) {
    const quotas = {
      a: { unified5h: 'n/a', unified5hReset: now + 2 * H, unified7d: 0.8, unified7dReset: now + 48 * H },
      b: { unified5h: 0.1, unified5hReset: now + 2 * H, unified7d: 0.2, unified7dReset: now + 48 * H },
      c: { unified5h: 0.5, unified5hReset: now + 2 * H, unified7d: 0.5, unified7dReset: now + 48 * H },
    };
    const am = new AccountManager(order.map(id => row(id, { allowExtraUsage: false })), 0.9);
    am.restoreQuotaState(roundTrip(order.map(id => ({ id, accountUuid: `uuid-${id}`, quota: quotas[id] }))));
    for (const a of am.accounts) { am.markRateLimited(a.index, 600); a.throttledAt = 0; }
    am._nextProbeAt = 0;
    assert.equal(am._selectProbe(null, OPUS)?.id, 'b', `pool order ${order.join('')}`);
  }
});

// Each saved value that readers mishandle restores as if it were absent: at
// the readers that went wrong on the bad value, which `observe` reads, the
// account behaves exactly as its twin saved with that field null.
const now = Date.now();
const capHold = 7 * 24 * H + 60_000;
const quotaRows = [
  { field: 'unified5h', quota: { unified5hReset: now + 2 * H, unified5hSeenAt: now - 60_000, unified7d: 0.95, unified7dReset: now + 48 * H },
    extra: { allowExtraUsage: true }, observe: (am, a) => [am._maxUtilization(a, OPUS)] },
  { field: 'unified7d', quota: { unified7dReset: now + 48 * H }, extra: { allowExtraUsage: true },
    observe: (am, a) => [am._maxUtilization(a, OPUS)] },
  { field: 'unified7dSonnet', quota: { unified7d: 0.3 }, observe: (am, a) => [am._maxUtilization(a, SONNET)] },
  { field: 'unified7dFable', quota: { unified7d: 0.3 }, observe: (am, a) => [am._maxUtilization(a, FABLE)] },
  // A session reading on a plan with no session window clears unless a reset is pending.
  { field: 'unified5hReset', quota: { unified5h: 0.3, sessionWindowStated: false },
    observe: (am, a) => { am.sweepExpiredQuotas(); return [a.quota.unified5h]; } },
  { field: 'unified7dReset', quota: { unified7d: 0.3 },
    observe: (am, a) => [a.probing, am._governingWeeklyReset(a, OPUS)] },
  // A capped family reading with no reset is released one weekly window after it was seen.
  ...[['unified7dSonnet', SONNET], ['unified7dFable', FABLE]].map(([key, model]) => ({
    field: `${key}Reset`, extra: { maxUsage: 0.9 },
    quota: { [key]: 0.99, [`${key}SeenAt`]: now - capHold, unified7d: 0.3, unified7dReset: now + 48 * H },
    observe: (am, a) => { const reset = am._governingWeeklyReset(a, model); am.sweepExpiredQuotas(); return [reset, a.quota[key]]; },
  })),
  // A spent family reading of unknown age starts its staleness clock now.
  ...['unified7dSonnet', 'unified7dFable'].map(key => ({
    field: `${key}SeenAt`, quota: { [key]: 0.99, [`${key}Reset`]: now + 48 * H },
    observe: (am, a) => { am.sweepExpiredQuotas(); return [a.quota[key]]; },
  })),
  // A forecast runs from when the reading was taken: its stamp, else the learner's last reading.
  // An account with no stamp is left out of the quota series.
  { field: 'unified5hSeenAt', quota: { unified5h: 0.3, unified5hReset: now + 2 * H, unified7d: 0.3, unified7dReset: now + 48 * H },
    // Fork: no quota-series forecast (upstream's sampleQuotaSeries); the field itself is compared.
    observe: () => [] },
  { field: 'unified7dSeenAt', quota: { unified7d: 0.2, unified7dReset: now + 48 * H },
    observe: (am, a) => {
      am.burnRateLearner.observeUtilization(a.index, 'unified7d', 0.1, now - 15 * 60_000);
      am.burnRateLearner.observeUtilization(a.index, 'unified7d', 0.2, now - 10 * 60_000);
      return [am.forecastStatus(a, now)];
    } },
  { field: 'unifiedStatusSeenAt', quota: { unifiedStatus: 'rejected' },
    observe: (am, a) => { am.statusStaleMs = 0; am.sweepExpiredQuotas(); am.sweepExpiredQuotas(); return [a.quota.unifiedStatus]; } },
  ...['tokens', 'requests'].map(dim => ({
    field: `${dim}Remaining`, quota: { [`${dim}Limit`]: 1000 },
    observe: (am, a) => [am._maxUtilization(a), a.quota[`${dim}Limit`]],
  })),
  { field: 'resetsAt', bad: 1e12, quota: { tokensLimit: 1000, tokensRemaining: 100 },
    observe: (am, a) => [buildQuotaSummary([a]).accounts[0].buckets.tokens?.resetAt] },
  // Fork: no cliproxy-api.js (upstream's CLIProxy usage endpoint); the quota summary reads
  // these flags here, so it is the reader observed.
  { field: 'sessionWindowStated', bad: 'yes', quota: { unified5h: 0.3 },
    observe: (am, a) => [buildQuotaSummary([a]).accounts[0]] },
  { field: 'weeklyWindowStated', bad: 'yes', quota: {},
    observe: (am, a) => [buildQuotaSummary([a]).accounts[0]] },
  { field: 'scopedWeekly', bad: 'fable', quota: {},
    observe: (am, a) => [scopedWeeklyRows(a.quota)] },
  // The usage probe can store this reset, but a Date cannot hold it, so
  // rendering it throws.
  { field: 'unified5hReset', label: 'past the Date range', bad: 8.64e15 + 1, quota: { unified5h: 0.2, unified7d: 0.3 },
    observe: (am, a) => {
      try {
        return [buildQuotaSummary([a]).accounts[0]];
      } catch (err) { return [String(err)]; }
    } },
  // A hold past the Date range also throws when rendered.
  ...[['that is not of its type', 'soon'], ['past the Date range', 8.64e15 + 1]].map(([label, bad]) => ({
    field: 'claudeResetHoldUntil', label, bad, quota: {},
    observe: am => [new ClaudeResetRedeemer(am, { now: () => now }).fleetHoldUntil],
  })),
];

for (const { field, quota, extra, observe, bad = 'n/a', label = 'that is not of its type' } of quotaRows) {
  test(`a saved ${field} ${label} restores as absent`, () => {
    const damaged = restoredWith({ ...quota, [field]: bad }, extra);
    const twin = restoredWith({ ...quota, [field]: null }, extra);
    assert.deepEqual(damaged.accounts[0].quota[field], twin.accounts[0].quota[field]);
    assert.deepEqual(observe(damaged, damaged.accounts[0]), observe(twin, twin.accounts[0]));
  });
}

test('a scopedWeekly bucket that is not an object is dropped, and a bad value in one alone', () => {
  const resetAt = now + 48 * H;
  const restore = scoped => restoredWith({ scopedWeekly: scoped });
  const damaged = restore({ fable: 'x', opus: { utilization: 'n/a', resetAt }, haiku: { utilization: 0.4, resetAt: 'soon' } });
  const twin = restore({ opus: { utilization: null, resetAt }, haiku: { utilization: 0.4, resetAt: null } });
  assert.deepEqual(damaged.accounts[0].quota.scopedWeekly, twin.accounts[0].quota.scopedWeekly);
  const observe = am => {
    const a = am.accounts[0];
    return [scopedWeeklyRows(a.quota), am._scopedWeekly(a, FABLE), am._maxUtilization(a, OPUS), am._governingWeeklyReset(a, 'claude-haiku-4-5')];
  };
  assert.deepEqual(observe(damaged), observe(twin));
});

test('a scopedWeekly reset past the Date range restores as none', () => {
  const restore = resetAt => restoredWith({ scopedWeekly: { opus: { utilization: 0.3, resetAt } } });
  const observe = am => {
    try { return scopedWeeklyRows(am.accounts[0].quota); } catch (err) { return String(err); }
  };
  assert.deepEqual(observe(restore(8.64e15 + 1)), observe(restore(null)));
});

test('a scopedWeekly family named __proto__ restores as absent', () => {
  // JSON.parse makes `__proto__` an own key, which no reading can produce.
  for (const bucket of ['{"opus": {"utilization": 1, "resetAt": 9e15}}', '{"opus": {"utilization": "n/a"}}']) {
    const damaged = restoredWith(JSON.parse(`{"unified7d": 0.3, "scopedWeekly": {"__proto__": ${bucket}}}`));
    const twin = restoredWith({ unified7d: 0.3, scopedWeekly: {} });
    assert.deepEqual(damaged.accounts[0].quota.scopedWeekly, twin.accounts[0].quota.scopedWeekly);
    const observe = am => {
      const a = am.accounts[0];
      return [am._scopedWeekly(a, OPUS), am._maxUtilization(a, OPUS), am._isAvailable(a, OPUS), am._governingWeeklyReset(a, OPUS),
        roundTrip(am.exportQuotaState())[0].quota.scopedWeekly];
    };
    assert.deepEqual(observe(damaged), observe(twin));
  }
});

// Fork: upstream's tests that a reset of 0 or below, or one before the Date range, restores
// unchanged, and that resetsAt text cut from a long or double-spaced header restores verbatim, are
// not carried: the fork's F29 bound (PR 162, boundedReset / _boundedResetsAt) drops such resets on
// purpose and has its own tests for it.

test('a valid saved reading restores unchanged, 0 and readings over 1 included', () => {
  const quota = {
    unified5h: 0, unified7d: 1.2, unified7dSonnet: 0.5, unified7dFable: 1,
    unified5hReset: now + H, unified7dReset: now + 48 * H, unified7dSonnetReset: now + 48 * H, unified7dFableReset: now + 48 * H,
    unified5hSeenAt: now - 1, unified7dSeenAt: now - 2, unified7dSonnetSeenAt: now - 3, unified7dFableSeenAt: now - 4,
    unifiedStatus: 'allowed', unifiedStatusSeenAt: now - 5,
    tokensLimit: 1000, tokensRemaining: 0, requestsLimit: 50, requestsRemaining: 50, resetsAt: new Date(now + H).toISOString(),
    scopedWeekly: { opus: { utilization: 0.3, resetAt: now + 48 * H }, haiku: { utilization: null, resetAt: null } },
    sessionWindowStated: true, weeklyWindowStated: false,
  };
  const am = restoredWith(roundTrip(quota));
  for (const [field, value] of Object.entries(quota)) assert.deepEqual(am.accounts[0].quota[field], value, field);
});

test('a dropped field keeps its reset and stamp, and the next save writes it as null', () => {
  const am = restoredWith({ unified5h: 'n/a', unified5hReset: now + H, unified5hSeenAt: now - 60_000, unified7d: 0.4 });
  const q = am.accounts[0].quota;
  assert.equal(q.unified5hReset, now + H);
  assert.equal(q.unified5hSeenAt, now - 60_000);
  const [entry] = roundTrip(am.exportQuotaState());
  assert.equal(entry.quota.unified5h, null);
  assert.equal(entry.quota.unified7d, 0.4);
});

test('a limit of 0 in a state file is not restored, nor its remaining; a positive pair is', () => {
  // Written by a version that stored any limit upstream sent: restored as-is, it
  // handed 1 - 0/0 = NaN back to every standard-quota reader.
  const am = new AccountManager([oauth('a', { accountUuid: 'p1' }), oauth('b', { accountUuid: 'p2' }), oauth('c', { accountUuid: 'p3' })], 0.98);
  const resetsAt = new Date(Date.now() + 3600_000).toISOString();
  am.restoreQuotaState([
    { accountUuid: 'p1', quota: { tokensLimit: 0, tokensRemaining: 0, requestsLimit: 0, requestsRemaining: 0, resetsAt } },
    { accountUuid: 'p2', quota: { tokensLimit: 1000, tokensRemaining: 100, requestsLimit: 50, requestsRemaining: 5, resetsAt } },
    { accountUuid: 'p3', quota: { tokensRemaining: 7, requestsRemaining: 3, resetsAt } },
  ]);
  const [a, b, c] = am.accounts;
  assert.equal(am._maxUtilization(a), 0);
  assert.equal(a.quota.tokensLimit, null);
  assert.equal(a.quota.requestsLimit, null);
  assert.equal(a.quota.tokensRemaining, null, 'a refused pair is dropped whole');
  assert.equal(a.quota.requestsRemaining, null, 'a refused pair is dropped whole');
  assert.equal(a.quota.resetsAt, resetsAt, 'the rest of the entry is restored as before');
  assert.equal(b.quota.tokensLimit, 1000);
  assert.equal(b.quota.requestsLimit, 50);
  assert.equal(b.quota.tokensRemaining, 100);
  assert.equal(b.quota.requestsRemaining, 5);
  assert.equal(am._maxUtilization(b), 0.9);
  assert.equal(c.quota.tokensRemaining, 7, 'a remaining saved without a limit is restored as before');
  assert.equal(c.quota.requestsRemaining, 3, 'a remaining saved without a limit is restored as before');
});

test('restoreQuotaState ignores a non-array / missing payload', () => {
  const am = new AccountManager([oauth('a', { accountUuid: 'p1' })], 0.98);
  am.restoreQuotaState(undefined);
  am.restoreQuotaState(null);
  assert.equal(am.accounts[0].quota.unified7d, null); // unchanged, no throw
});

test('getStatePath sits beside the config as a .state.json sibling', () => {
  const prev = process.env.TEAMCLAUDE_CONFIG;
  process.env.TEAMCLAUDE_CONFIG = '/tmp/teamclaude-xyz.json';
  try {
    assert.equal(getStatePath(), '/tmp/teamclaude-xyz.state.json');
  } finally {
    if (prev === undefined) delete process.env.TEAMCLAUDE_CONFIG;
    else process.env.TEAMCLAUDE_CONFIG = prev;
  }
});

// The synthetic retry-after (upstream #866) reads the account's own switch
// threshold and its usage cap, as the gate does. Upstream's copies of these
// tests sit among quota-table helpers this fork has not taken, so the few they
// use are here.
const RW_DAY = 24 * H;
const RW_NOW = Date.UTC(2026, 10, 2, 12);
const rwSecs = (/** @type {number} */ ms) => String(Math.floor(ms / 1000));
const RW_MONTH_STALE = { familyStaleMs: 30 * RW_DAY, statusStaleMs: 30 * RW_DAY };

test('the synthetic retry-after names the 5-hour reset an account threshold holds it to', async t => {
  const { retryWait } = await import('../src/server.js');
  t.mock.timers.enable({ apis: ['Date'], now: RW_NOW });
  const am = new AccountManager([oauth('a', { id: 'id-a', accountUuid: 'p1', expiresAt: RW_NOW + 30 * RW_DAY, switchThreshold: { unified5h: 0.85 } })], 0.98, RW_MONTH_STALE);
  const session = RW_NOW + 3 * H;
  Object.assign(am.accounts[0].quota, { unified5h: 0.9, unified5hReset: session, unified5hSeenAt: RW_NOW });
  am.updateQuota(0, { 'anthropic-ratelimit-unified-7d-reset': rwSecs(RW_NOW + 30_000) }, null, 200);
  t.mock.timers.tick(60_000);
  am._nextProbeAt = Date.now() + 60_000;
  assert.equal(am.getActiveAccount()?.name, undefined);
  assert.deepEqual(retryWait(am, am.accounts), { seconds: (session - Date.now()) / 1000, resetAt: session, window: 'five_hour' });
});

// 0.95 sits past the cap and under both the fleet and the account thresholds,
// so only the cap can name the reset here.
for (const [field, reset] of [['unified5h', RW_NOW + 3 * H], ['unified7d', RW_NOW + 72 * H]]) {
  test(`the synthetic retry-after names the ${field} reset of a usage cap under both switch thresholds`, async t => {
    const { retryWait } = await import('../src/server.js');
    t.mock.timers.enable({ apis: ['Date'], now: RW_NOW });
    const am = new AccountManager([oauth('a', {
      id: 'id-a', accountUuid: 'p1', expiresAt: RW_NOW + 30 * RW_DAY, maxUsage: 0.9, switchThreshold: { unified5h: 1, unified7d: 1 },
    })], 0.98, RW_MONTH_STALE);
    Object.assign(am.accounts[0].quota, { [field]: 0.95, [`${field}Reset`]: reset, [`${field}SeenAt`]: RW_NOW });
    am._nextProbeAt = RW_NOW + 60_000;
    const picked = am.getActiveAccount()?.name;
    assert.deepEqual({ picked, wait: retryWait(am, am.accounts) }, { picked: undefined, wait: { seconds: (reset - RW_NOW) / 1000, resetAt: reset, window: field === 'unified5h' ? 'five_hour' : 'seven_day' } });
  });
}

// W3y xreview r1 #3 (fork): a cap of 0 never lifts, so an account it holds
// names no reset: not its own, and not one a threshold would have named.
test('the synthetic retry-after names no reset for an account a zero cap holds', async t => {
  const { retryWait } = await import('../src/server.js');
  t.mock.timers.enable({ apis: ['Date'], now: RW_NOW });
  const am = new AccountManager([oauth('a', { id: 'id-a', accountUuid: 'p1', expiresAt: RW_NOW + 30 * RW_DAY, maxUsage: 0 })], 0.98, RW_MONTH_STALE);
  Object.assign(am.accounts[0].quota, { unified5h: 0.99, unified5hReset: RW_NOW + 3 * H, unified5hSeenAt: RW_NOW });
  am._nextProbeAt = RW_NOW + 60_000;
  assert.equal(am.getActiveAccount()?.name, undefined, 'the account is held');
  assert.equal(retryWait(am, am.accounts).resetAt, null, 'no reset is named for a cap that never lifts');
  assert.equal(retryWait(am, am.accounts).window, null, 'nor a usage window (e6a4fdf)');
});

test('a zero-capped account does not shorten the retry-after that another account names', async t => {
  const { retryWait } = await import('../src/server.js');
  t.mock.timers.enable({ apis: ['Date'], now: RW_NOW });
  const am = new AccountManager([
    oauth('a', { id: 'id-a', accountUuid: 'p1', expiresAt: RW_NOW + 30 * RW_DAY, maxUsage: 0 }),
    oauth('b', { id: 'id-b', accountUuid: 'p2', expiresAt: RW_NOW + 30 * RW_DAY }),
  ], 0.98, RW_MONTH_STALE);
  const reset = RW_NOW + 4 * H;
  Object.assign(am.accounts[1].quota, { unified5h: 0.99, unified5hReset: reset, unified5hSeenAt: RW_NOW });
  am._nextProbeAt = RW_NOW + 60_000;
  assert.equal(am.getActiveAccount()?.name, undefined, 'both accounts are held');
  assert.deepEqual(retryWait(am, am.accounts), { seconds: (reset - RW_NOW) / 1000, resetAt: reset, window: 'five_hour' });
});
