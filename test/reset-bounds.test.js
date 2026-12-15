// Security scan 12-11 F29: an upstream (a third-party backend included) sets the reset headers. A reset with no upper
// bound was stored, persisted, never cleared (only a passed reset is), and past the largest Date made every ISO
// rendering of it throw: /teamclaude/quota, /teamclaude/resets and the MCP quota tool answered 500 until it was
// overwritten, across restarts. A reset is now stored only when its window could end then.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager, boundedReset, isoOrNull, RESET_MAX_AHEAD_MS } from '../src/account-manager.js';

const H = 3600_000;
const D = 24 * H;
const oauth = (name) => ({ name, type: 'oauth', accessToken: `tok-${name}`, refreshToken: 'r', expiresAt: Date.now() + H });
const secs = (ms) => String(Math.floor(ms / 1000));

test('F29: a reset is kept when it is a finite, positive moment within its window\'s reach', () => {
  const now = 1_800_000_000_000;
  assert.equal(boundedReset(now + 5 * H, RESET_MAX_AHEAD_MS.fiveHour, now), now + 5 * H);
  assert.equal(boundedReset(now + 6 * H, RESET_MAX_AHEAD_MS.fiveHour, now), now + 6 * H, 'an hour of slack');
  assert.equal(boundedReset(now + 6 * H + 1, RESET_MAX_AHEAD_MS.fiveHour, now), null);
  assert.equal(boundedReset(now + 7 * D, RESET_MAX_AHEAD_MS.weekly, now), now + 7 * D);
  assert.equal(boundedReset(now + 8 * D + 1, RESET_MAX_AHEAD_MS.weekly, now), null);
  assert.equal(boundedReset(now - H, RESET_MAX_AHEAD_MS.weekly, now), now - H, 'a passed reset is kept: it is cleared as expired');
  for (const bad of [0, -1, NaN, Infinity, 1e17, '1800000000000', null, undefined]) {
    assert.equal(boundedReset(bad, RESET_MAX_AHEAD_MS.weekly, now), null, String(bad));
  }
  assert.equal(isoOrNull(1e17), null);
  assert.equal(isoOrNull(NaN), null);
  assert.equal(isoOrNull(0), '1970-01-01T00:00:00.000Z');
});

test('F29: the finding\'s headers (5h reset 99999999999999 s) are not stored, and the quota summary still answers', () => {
  const am = new AccountManager([oauth('a'), oauth('b')], 0.98);
  am.updateQuota(0, {
    'anthropic-ratelimit-unified-5h-utilization': '0.1',
    'anthropic-ratelimit-unified-5h-reset': '99999999999999',
    'anthropic-ratelimit-unified-7d-utilization': '0.2',
    'anthropic-ratelimit-unified-7d-reset': '99999999999999',
    'anthropic-ratelimit-unified-7d_oi-utilization': '0.3',
    'anthropic-ratelimit-unified-7d_oi-reset': '99999999999999',
  });
  const q = am.accounts[0].quota;
  assert.equal(q.unified5h, 0.1, 'the reading itself is kept');
  assert.equal(q.unified5hReset, null);
  assert.equal(q.unified7dReset, null);
  assert.equal(q.unified7dFableReset, null);
  assert.doesNotThrow(() => am.getQuotaSummary());
  assert.doesNotThrow(() => JSON.stringify(am.getStatus()));
});

test('F29: a reset beyond its window\'s reach is refused per window; one within it is stored as before', () => {
  const am = new AccountManager([oauth('a')], 0.98);
  const now = Date.now();
  am.updateQuota(0, {
    'anthropic-ratelimit-unified-5h-utilization': '0.1',
    'anthropic-ratelimit-unified-5h-reset': secs(now + 3 * H),
    'anthropic-ratelimit-unified-7d-utilization': '0.2',
    'anthropic-ratelimit-unified-7d-reset': secs(now + 6 * D),
  });
  const q = am.accounts[0].quota;
  assert.equal(q.unified5hReset, Number(secs(now + 3 * H)) * 1000);
  assert.equal(q.unified7dReset, Number(secs(now + 6 * D)) * 1000);
  // A 5h reset a day ahead is not one; the stored one stays.
  am.updateQuota(0, { 'anthropic-ratelimit-unified-5h-utilization': '0.2', 'anthropic-ratelimit-unified-5h-reset': secs(now + D) });
  assert.equal(q.unified5hReset, Number(secs(now + 3 * H)) * 1000);
  am.updateQuota(0, { 'anthropic-ratelimit-unified-7d-utilization': '0.3', 'anthropic-ratelimit-unified-7d-reset': secs(now + 10 * D) });
  assert.equal(q.unified7dReset, Number(secs(now + 6 * D)) * 1000);
});

test('F29: the usage probe is held to the same bounds, its family and scoped weekly buckets included', () => {
  const am = new AccountManager([oauth('a')], 0.98);
  const now = Date.now();
  am.applyUsageData(0, {
    fiveHour: { utilization: 0.1, resetAt: 1e17 },
    sevenDay: { utilization: 0.2, resetAt: now + 9 * D },
    sevenDayFable: { utilization: 0.3, resetAt: 1e17 },
    scopedWeekly: { mythos: { utilization: 0.4, resetAt: 1e17 }, fable: { utilization: 0.3, resetAt: now + 2 * D } },
  });
  const q = am.accounts[0].quota;
  assert.equal(q.unified5hReset, null);
  assert.equal(q.unified7dReset, null);
  assert.equal(q.scopedWeekly.mythos.resetAt, null);
  assert.equal(q.scopedWeekly.mythos.utilization, 0.4);
  assert.equal(q.scopedWeekly.fable.resetAt, now + 2 * D);
  assert.equal(q.unified7dFable, 0.3);
  assert.equal(q.unified7dFableReset, null);
  assert.doesNotThrow(() => am.getQuotaSummary());
});

test('F29: a state file written before the bound (or by hand) is held to it as it is read back', () => {
  const am = new AccountManager([oauth('a')], 0.98);
  const now = Date.now();
  const saved = am.exportQuotaState();
  Object.assign(saved[0].quota, {
    unified5h: 0.1, unified5hReset: 1e17,
    unified7d: 0.2, unified7dReset: now + 3 * D,
    unified7dFable: 0.3, unified7dFableReset: 8.64e15 + 1,
    scopedWeekly: { mythos: { utilization: 0.4, resetAt: 1e17 } },
  });
  const restored = new AccountManager([oauth('a')], 0.98);
  restored.restoreQuotaState(saved);
  const q = restored.accounts[0].quota;
  assert.equal(q.unified5hReset, null);
  assert.equal(q.unified7dReset, now + 3 * D, 'a valid reset is restored as before');
  assert.equal(q.unified7dFableReset, null);
  assert.equal(q.scopedWeekly.mythos.resetAt, null);
  assert.equal(q.unified5h, 0.1, 'readings are restored as before');
  assert.doesNotThrow(() => restored.getQuotaSummary());
});

test('F29: the quota summary renders no reset a Date cannot hold, even one set past the bounds', () => {
  const am = new AccountManager([oauth('a')], 0.98);
  // Written directly, as no path now can: the sinks themselves must not throw.
  am.accounts[0].quota.unified5h = 0.1;
  am.accounts[0].quota.unified5hReset = 1e17;
  assert.doesNotThrow(() => am.nextRefresh());
  assert.equal(am.nextRefresh()?.at ?? null, null);
});
