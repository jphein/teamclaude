// Security scan 12-11 F29: an upstream (a third-party backend included) sets the reset headers. A reset with no upper
// bound was stored, persisted, never cleared (only a passed reset is), and past the largest Date made every ISO
// rendering of it throw: /teamclaude/quota, /teamclaude/resets and the MCP quota tool answered 500 until it was
// overwritten, across restarts. A reset is now stored only when its window could end then.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager, boundedReset, isoOrNull, RESET_MAX_AHEAD_MS } from '../src/account-manager.js';
import { exhaustedDetails } from '../src/server.js';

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

test('F29: the sinks render a reset a Date cannot hold as null, even one written past the bounds', () => {
  const am = new AccountManager([oauth('a'), oauth('b')], 0.98);
  const now = Date.now();
  // Written directly, as no path now can. Seat a has a running window (selected by nextRefresh); positive control
  // first: a real reset renders.
  Object.assign(am.accounts[0].quota, { unified5h: 0.1, unified5hReset: now + H, unified7d: 0.1, unified7dReset: now + D });
  assert.equal(am.nextRefresh().next_refresh.at, new Date(now + H).toISOString());
  am.accounts[0].quota.unified5hReset = 1e17;
  assert.doesNotThrow(() => am.nextRefresh());
  assert.equal(am.nextRefresh().next_refresh.seat, 'a', 'the poisoned seat is the one selected');
  assert.equal(am.nextRefresh().next_refresh.at, null);
  // liveSeats and liveByModel render the soonest reset of a barred seat. Positive control: both barred on a real
  // weekly reset render it; then the same with the reset poisoned.
  Object.assign(am.accounts[0].quota, { unified5h: 0.1, unified5hReset: now + H, unified7d: 1, unified7dReset: now + D });
  Object.assign(am.accounts[1].quota, { unified5h: 0.1, unified5hReset: now + H, unified7d: 1, unified7dReset: now + D });
  assert.equal(am.liveSeats().next_reset, new Date(now + D).toISOString());
  assert.equal(am.liveByModel().live_by_model.opus.next_reset, new Date(now + D).toISOString());
  am.accounts[0].quota.unified7dReset = 1e17;
  am.accounts[1].quota.unified7dReset = 1e17;
  assert.doesNotThrow(() => am.liveSeats());
  assert.equal(am.liveSeats().next_reset, null);
  assert.doesNotThrow(() => am.liveByModel());
  assert.equal(am.liveByModel().live_by_model.opus.next_reset, null);
  assert.doesNotThrow(() => am.getQuotaSummary());
});

test('F29: the exhausted reply renders a reset a Date cannot hold as null', () => {
  const live = [{ disabled: false }];
  const at = Date.now() + H;
  assert.equal(exhaustedDetails(live, 60, at).resets_at, new Date(at).toISOString());
  assert.doesNotThrow(() => exhaustedDetails(live, 60, 1e17));
  assert.equal(exhaustedDetails(live, 60, 1e17).resets_at, null);
});

test('F29: the API-key reset (resetsAt) is held to the weekly bound, on write and on restore', () => {
  const am = new AccountManager([{ name: 'k', type: 'apikey', apiKey: 'k1' }], 0.98);
  const q = am.accounts[0].quota;
  const soon = new Date(Date.now() + 60_000).toISOString();
  am.updateQuota(0, { 'anthropic-ratelimit-tokens-limit': '100', 'anthropic-ratelimit-tokens-remaining': '0', 'anthropic-ratelimit-tokens-reset': soon });
  assert.equal(q.resetsAt, soon, 'positive control: a reset a minute out is stored');
  am.updateQuota(0, { 'anthropic-ratelimit-tokens-limit': '100', 'anthropic-ratelimit-tokens-remaining': '0', 'anthropic-ratelimit-tokens-reset': '+275760-09-13T00:00:00.000Z' });
  assert.equal(q.resetsAt, soon, 'the far one is not stored');
  assert.equal(q.tokensRemaining, 0, 'the reading is');
  // Each reset is judged on its own: a far tokens reset falls back to an in-reach requests reset (xreview PR 162 r3).
  const later = new Date(Date.now() + 120_000).toISOString();
  am.updateQuota(0, {
    'anthropic-ratelimit-tokens-limit': '100', 'anthropic-ratelimit-tokens-remaining': '0',
    'anthropic-ratelimit-tokens-reset': '+275760-09-13T00:00:00.000Z', 'anthropic-ratelimit-requests-reset': later,
  });
  assert.equal(q.resetsAt, later);
  const fresh = new AccountManager([{ name: 'k', type: 'apikey', apiKey: 'k1' }], 0.98);
  const saved = am.exportQuotaState();
  saved[0].quota.resetsAt = '+275760-09-13T00:00:00.000Z';
  fresh.restoreQuotaState(saved);
  assert.equal(fresh.accounts[0].quota.resetsAt ?? null, null);
  saved[0].quota.resetsAt = 'not a date';
  fresh.restoreQuotaState(saved);
  assert.equal(fresh.accounts[0].quota.resetsAt ?? null, null);
  saved[0].quota.resetsAt = soon;
  fresh.restoreQuotaState(saved);
  assert.equal(fresh.accounts[0].quota.resetsAt, soon);
});

const codex = (name) => ({ name, type: 'oauth', provider: 'codex', accessToken: `tok-${name}`, refreshToken: 'r', expiresAt: Date.now() + H });

test('F29: Codex headers, their model buckets and the Codex usage probe are held to the same bounds', () => {
  const am = new AccountManager([codex('c')], 0.98);
  const now = Date.now();
  const soon = Math.floor((now + 2 * H) / 1000);
  am.updateQuota(0, {
    'x-codex-primary-used-percent': '10', 'x-codex-primary-window-minutes': '300', 'x-codex-primary-reset-at': '99999999999999',
    'x-codex-secondary-used-percent': '20', 'x-codex-secondary-window-minutes': '10080', 'x-codex-secondary-reset-at': '99999999999999',
    'x-codex-bengalfox-primary-used-percent': '30', 'x-codex-bengalfox-primary-window-minutes': '10080', 'x-codex-bengalfox-primary-reset-at': '99999999999999',
    'x-codex-bengalfox-limit-name': 'GPT-5-Codex-Max',
  });
  const q = /** @type {any} */ (am.accounts[0].quota);
  assert.equal(q.unified5h, 0.1, 'the reading is kept');
  assert.equal(q.unified5hReset, null);
  assert.equal(q.unified7dReset, null);
  assert.ok(q.codexModelBuckets?.bengalfox, `the header bucket was written: ${JSON.stringify(q.codexModelBuckets)}`);
  assert.equal(q.codexModelBuckets.bengalfox.utilization, 0.3);
  assert.equal(q.codexModelBuckets.bengalfox.resetAt, null);
  // A reset within reach is stored as before, on the scalar and on the bucket.
  am.updateQuota(0, {
    'x-codex-primary-used-percent': '11', 'x-codex-primary-window-minutes': '300', 'x-codex-primary-reset-at': String(soon),
    'x-codex-bengalfox-primary-used-percent': '31', 'x-codex-bengalfox-primary-window-minutes': '10080', 'x-codex-bengalfox-primary-reset-at': String(soon),
    'x-codex-bengalfox-limit-name': 'GPT-5-Codex-Max',
  });
  assert.equal(q.unified5hReset, soon * 1000);
  assert.equal(q.codexModelBuckets.bengalfox.resetAt, soon * 1000);
  am.applyCodexUsageData(0, {
    fiveHour: { utilization: 0.1, resetAt: 1e17 },
    sevenDay: { utilization: 0.2, resetAt: now + 9 * D },
    modelBuckets: [{ slug: 'max', name: 'Max', utilization: 0.3, resetAt: 1e17 }, { slug: 'ok', name: 'Ok', utilization: 0.1, resetAt: now + D }],
  });
  assert.equal(q.unified5hReset, null);
  assert.equal(q.unified7dReset, null);
  assert.equal(q.codexModelBuckets.max.resetAt, null);
  assert.equal(q.codexModelBuckets.ok.resetAt, now + D);
  assert.doesNotThrow(() => am.getQuotaSummary());
});

test('F29: a passed reset is still stored, and cleared as expired', () => {
  const am = new AccountManager([oauth('a')], 0.98);
  const past = Math.floor((Date.now() - 60_000) / 1000);
  am.updateQuota(0, { 'anthropic-ratelimit-unified-5h-utilization': '0.99', 'anthropic-ratelimit-unified-5h-reset': String(past) });
  const q = am.accounts[0].quota;
  // Stored, then cleared by the sweep the read path runs: the reading goes with it.
  am.sweepExpiredQuotas();
  assert.equal(q.unified5hReset, null);
  assert.equal(q.unified5h, null);
});

test('F29: an out-of-reach reset keeps the stored one; when that passes, the reading is cleared and learned again', () => {
  const am = new AccountManager([oauth('a')], 0.98);
  let clock = Date.now();
  /** @type {any} */ (am).resetClock = () => clock;
  const first = Math.floor((clock + H) / 1000);
  am.updateQuota(0, { 'anthropic-ratelimit-unified-5h-utilization': '0.5', 'anthropic-ratelimit-unified-5h-reset': String(first) });
  const q = am.accounts[0].quota;
  // A spent reading arrives with a reset no 5-hour window can have: the reading is kept, the old reset stays.
  am.updateQuota(0, { 'anthropic-ratelimit-unified-5h-utilization': '0.99', 'anthropic-ratelimit-unified-5h-reset': '99999999999999' });
  assert.equal(q.unified5h, 0.99);
  assert.equal(q.unified5hReset, first * 1000);
  // Deliberate: the seat counts as spent until that reset; then the reading goes and the next response sets it again
  // (fails open to one request, as a malformed header always has).
  // The sweep reads the real clock: stand the stored reset a second in its past, as an hour on would.
  q.unified5hReset = Date.now() - 1000;
  am.sweepExpiredQuotas();
  assert.equal(q.unified5h, null, 'the reading is cleared at the reset it was kept with');
  assert.equal(q.unified5hReset, null);
  clock = Date.now();
  const next = Math.floor((clock + 4 * H) / 1000);
  am.updateQuota(0, { 'anthropic-ratelimit-unified-5h-utilization': '0.99', 'anthropic-ratelimit-unified-5h-reset': String(next) });
  assert.equal(q.unified5h, 0.99, 'and learned again from the next response');
  assert.equal(q.unified5hReset, next * 1000);
});

test('F29: the clock seam answers the real clock unless a finite one is set', () => {
  const am = /** @type {any} */ (new AccountManager([oauth('a')], 0.98));
  const before = Date.now();
  assert.ok(am._resetNow() >= before);
  for (const bad of [() => Infinity, () => NaN, () => 'soon', () => undefined, 'not a function']) {
    am.resetClock = bad;
    const t = am._resetNow();
    assert.ok(Number.isFinite(t) && t >= before && t <= Date.now(), String(bad));
  }
  am.resetClock = () => 12345;
  assert.equal(am._resetNow(), 12345);
  // With a hostile clock the 1e17 reset is still refused.
  am.resetClock = () => Infinity;
  am.updateQuota(0, { 'anthropic-ratelimit-unified-5h-utilization': '0.1', 'anthropic-ratelimit-unified-5h-reset': '99999999999999' });
  assert.equal(am.accounts[0].quota.unified5hReset, null);
});
