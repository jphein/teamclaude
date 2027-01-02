import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { ClaudeResetRedeemer, parseResetStatus } from '../src/claude-resets.js';

// W4b (upstream sync 12-15): upstream cdf4a00 (#856) wrote these rows as todo repros, and b3d7e93 (#875)
// turned them green by dropping, at restore, a saved stamp more than two hours ahead of the clock and a
// Claude reset hold past that bound plus the longest hold. Upstream keeps them in quota-persistence among
// quota-table helpers this fork has not taken, so the few they use are here; the rows are verbatim.

const HOUR = 3600_000;
const H = HOUR;
const DAY = 24 * HOUR;
const MIN = 60_000;
const NOW = Date.UTC(2026, 10, 2, 12);
const STALE_MS = 30 * 60_000;
const SONNET = 'claude-sonnet-4-5';
const FABLE = 'claude-fable-5';
const iso = (/** @type {number} */ ms) => new Date(ms).toISOString();
const roundTrip = (/** @type {any} */ value) => JSON.parse(JSON.stringify(value));

function oauth(name, extra = {}) {
  return { name, type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3600_000, ...extra };
}

// Preferred account a and a backup b, both restored from `rows` at the
// current mocked time, with staleness periods the environment cannot move,
// then the startup selection that follows a restore.
function restoredPair(rows, extraA = {}) {
  const am = new AccountManager([
    oauth('a', { id: 'id-a', accountUuid: 'p1', priority: 0, expiresAt: NOW + 30 * DAY, ...extraA }),
    oauth('b', { id: 'id-b', accountUuid: 'p2', priority: 1, expiresAt: NOW + 30 * DAY }),
  ], 0.98, { familyStaleMs: STALE_MS, statusStaleMs: STALE_MS });
  am.restoreQuotaState(roundTrip([
    { id: 'id-a', accountUuid: 'p1', quota: rows.a },
    { id: 'id-b', accountUuid: 'p2', quota: rows.b ?? { unified7d: 0.1, unified7dReset: NOW + 6 * DAY } },
  ]));
  am.selectActiveAccount();
  return am;
}

// The live path stamps a reading or rejection with the time it saw it, and arms
// a Claude reset hold for at most an hour. A saved stamp or hold far in the
// future cannot have come from it, and must not hold anything for good. A day
// past restore is far longer than any hold the live path arms.
const FAR = [['1e15', 1e15], ['1e300', 1e300]];

test('a saved rejection stamped far in the future expires once restored', t => {
  const got = {}, want = {};
  for (const [label, seenAt] of [['null', null], ...FAR]) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    // No weekly reset: one would bound the lockout, so a fix could lean on it.
    const am = restoredPair({ a: { unifiedStatus: 'rejected', unifiedStatusSeenAt: seenAt, unified7d: 0.2 } });
    am.getActiveAccount();
    t.mock.timers.tick(DAY);
    got[label] = am.getActiveAccount()?.name;
    want[label] = 'a';
  }
  assert.deepEqual(got, want);
});

test('a saved spent family reading stamped far in the future is revalidated once restored', t => {
  const got = {}, want = {};
  for (const [key, model] of [['unified7dSonnet', SONNET], ['unified7dFable', FABLE]]) {
    for (const [label, seenAt] of [['null', null], ...FAR]) {
      t.mock.timers.reset();
      t.mock.timers.enable({ apis: ['Date'], now: NOW });
      const am = restoredPair({ a: { [key]: 1, [`${key}SeenAt`]: seenAt, unified7d: 0.2, unified7dReset: NOW + 6 * DAY } });
      am.getActiveAccount(null, model);
      t.mock.timers.tick(DAY);
      got[`${key} ${label}`] = am.getActiveAccount(null, model)?.name;
      want[`${key} ${label}`] = 'a';
    }
  }
  assert.deepEqual(got, want);
});

// Account a is spent for the week, holds a usable weekly reset and is the
// whole pool. The redeemer is built at restore, as startup builds it, and the
// claim is declined so a claim arms no hold of its own. `claimed` says whether
// a redemption reached the claim.
const WEEKLY_RESET = {
  eligible: true, at_limit: true, exhausted: ['seven_day'], next_grant_id: 'weekly', cooldown_until: null,
  grants: [{ id: 'weekly', resets_total: 1, resets_left: 1, clears: ['five_hour', 'seven_day'], usable_now: true, paused: false,
    use_requires_limit: false, ends_at: iso(NOW + 30 * DAY) }],
};
function restoredRedeemer(hold) {
  const am = restoredPair({ a: { claudeResetHoldUntil: hold, unified7d: 1, unified7dReset: NOW + 6 * DAY } }, { orgUuid: 'org-a' });
  am.ensureTokenFresh = async () => {};
  let claims = 0;
  const redeemer = new ClaudeResetRedeemer(am, {
    config: { autoRedeemResets: true }, now: () => Date.now(), log: () => {},
    // Fork: a redemption needs the fresh read's usage to show the pool dry; it is the account's own held reading.
    statusFn: async (/** @type {any} */ acc) => ({ reset: parseResetStatus(WEEKLY_RESET), usage: {
      fiveHour: { utilization: acc.quota.unified5h ?? 0, resetAt: acc.quota.unified5hReset },
      sevenDay: { utilization: acc.quota.unified7d ?? 0, resetAt: acc.quota.unified7dReset },
    } }),
    claimFn: async () => { claims++; return { result: 'declined' }; },
  });
  // Fork: an automatic redemption needs a named model ("no model named, so nothing is spent automatically").
  const claimed = async () => { const before = claims; await redeemer.maybeRedeemForPool([am.accounts[0]], { model: 'claude-opus-5' }); return claims > before; };
  return { am, claimed };
}

test('a saved Claude reset hold far in the future ends once restored', async t => {
  const got = {}, want = {};
  for (const [label, hold] of [['null', null], ...FAR, ['8.64e15', 8.64e15], ['a year out', NOW + 365 * DAY]]) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const { claimed } = restoredRedeemer(hold);
    t.mock.timers.tick(DAY);
    got[label] = await claimed();
    want[label] = true;
  }
  assert.deepEqual(got, want);
});

// A restart under a clock that runs behind sees saved stamps and holds in the
// future. These rows tolerate a boot clock up to two hours slow: a stamp up to
// two hours ahead, or a hold up to three (two plus the longest the live path
// arms), still counts for the time left of it as saved. Each row sits inside
// that bound, not on it.
test('a reset hold restored under a slow clock still holds once the clock is corrected', async t => {
  const claimedAt = NOW, until = claimedAt + 30 * MIN;
  t.mock.timers.enable({ apis: ['Date'], now: claimedAt - 2 * H });
  const { am, claimed } = restoredRedeemer(until);
  am.getActiveAccount();
  const seen = { atBoot: await claimed() };
  t.mock.timers.setTime(until - 1);
  seen.beforeExpiry = await claimed();
  t.mock.timers.setTime(until);
  seen.atExpiry = await claimed();
  assert.deepEqual(seen, { atBoot: false, beforeExpiry: false, atExpiry: true });
});

test('a rejection restored under a slow clock still bars the account once the clock is corrected', t => {
  const rejectedAt = NOW;
  t.mock.timers.enable({ apis: ['Date'], now: rejectedAt - 90 * MIN });
  const am = restoredPair({ a: { unifiedStatus: 'rejected', unifiedStatusSeenAt: rejectedAt, unified7d: 0.2, unified7dReset: NOW + 6 * DAY } });
  const atBoot = am.getActiveAccount()?.name;
  t.mock.timers.setTime(rejectedAt + 5 * MIN);
  assert.deepEqual({ atBoot, corrected: am.getActiveAccount()?.name }, { atBoot: 'b', corrected: 'b' });
});
