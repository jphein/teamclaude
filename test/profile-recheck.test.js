import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { AccountManager } from '../src/account-manager.js';
import { Prober, PROFILE_RECHECK_MS, PROFILE_ERROR_MAX } from '../src/prober.js';
import { renderStatus } from '../src/status-renderer.js';

// The probe read the OAuth profile only until the tier was known, so a Max or
// Pro plan that lapsed later went unnoticed. It is now read again on a slow
// cadence, and a plan that disappears is reported in status.

function oauth(name, extra = {}) {
  return { name, type: 'oauth', accessToken: 't-' + name, expiresAt: Date.now() + 3600_000, ...extra };
}

const MAX = { organizationType: 'claude_max', rateLimitTier: 'default_claude_max_20x', hasClaudeMax: true, hasClaudePro: false };
const PRO = { organizationType: 'claude_pro', rateLimitTier: 'default_claude_pro', hasClaudeMax: false, hasClaudePro: true };
const FREE = { organizationType: 'claude_free', rateLimitTier: 'default_claude_ai', hasClaudeMax: false, hasClaudePro: false };
const usage = async () => ({ fiveHour: { utilization: 0.1, resetAt: 1000 } });
const START = Date.parse('2026-01-01T00:00:00Z');

test('the probe reads a known plan again once per profile interval', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  let reads = 0;
  const prober = new Prober(am, { intervalMs: 0, probeFn: usage, profileFn: async () => { reads++; return MAX; }, log: () => {} });
  await prober.probeAll();
  assert.equal(reads, 1, 'read on the first cycle');
  t.mock.timers.setTime(START + PROFILE_RECHECK_MS - 1);
  await prober.probeAll();
  assert.equal(reads, 1, 'not again inside the interval');
  t.mock.timers.setTime(START + PROFILE_RECHECK_MS);
  await prober.probeAll();
  assert.equal(reads, 2, 'again once it has passed');
});

test('accounts that share a name keep their own profile schedule', async () => {
  const am = new AccountManager([oauth('same', MAX), oauth('same', { ...MAX, accessToken: 't-other' })], 0.98);
  const seen = [];
  const prober = new Prober(am, { intervalMs: 0, probeFn: usage, profileFn: async (token) => { seen.push(token); return MAX; }, log: () => {} });
  await prober.probeAll();
  assert.deepEqual(seen.sort(), ['t-other', 't-same']);
});

test('a plan that turns free is reported with when it was seen, and the account stays in rotation', async () => {
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  const prober = new Prober(am, { intervalMs: 0, probeFn: usage, profileFn: async () => FREE, log: () => {} });
  const before = Date.now();
  await prober.probeAll();
  const row = am.getStatus().accounts[0];
  assert.equal(row.subscriptionLost.plan, 'Max');
  assert.ok(row.subscriptionLost.since >= before);
  assert.equal(row.status, 'active');
  assert.equal(row.unavailable, null);
  assert.equal(am.accounts[0].hasClaudeMax, false, 'the profile fields still take the new values');
  assert.equal(am.accounts[0].rateLimitTier, 'default_claude_ai');
});

test('the loss is found even when the usage read is refused', async () => {
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  const prober = new Prober(am, { intervalMs: 0, probeFn: async () => ({ error: 'HTTP 403', status: 403 }), profileFn: async () => FREE, log: () => {} });
  await prober.probeAll();
  assert.equal(am.getStatus().accounts[0].subscriptionLost?.plan, 'Max');
});

test('the first time the loss was seen is kept, also when a reload puts the signed-in plan back', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  am.applyProfileData(0, FREE);
  t.mock.timers.setTime(START + PROFILE_RECHECK_MS);
  am.applyProfileData(0, FREE);
  // What syncAccountsFromDisk does with the config row's profile fields.
  Object.assign(am.accounts[0], { hasClaudeMax: true, hasClaudePro: false });
  t.mock.timers.setTime(START + 2 * PROFILE_RECHECK_MS);
  am.applyProfileData(0, FREE);
  assert.deepEqual(am.getStatus().accounts[0].subscriptionLost, { plan: 'Max', since: START });
});

test('the loss is restored after a restart from the saved quota state', () => {
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  am.applyProfileData(0, FREE);
  const lost = am.accounts[0].subscriptionLost;
  assert.equal(lost?.plan, 'Max');
  // The config row still carries what login saw.
  const restarted = new AccountManager([oauth('a', MAX)], 0.98);
  restarted.restoreQuotaState(JSON.parse(JSON.stringify(am.exportQuotaState())));
  assert.deepEqual(restarted.getStatus().accounts[0].subscriptionLost, lost);
});

test('new tokens drop a restored loss until a profile read says it again', () => {
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  am.applyProfileData(0, FREE);
  const restarted = new AccountManager([oauth('a', MAX)], 0.98);
  restarted.restoreQuotaState(JSON.parse(JSON.stringify(am.exportQuotaState())));
  assert.ok(restarted.accounts[0].subscriptionLost);
  // A `teamclaude login` reaches the running proxy by a reload: the plan the
  // login saw (sync-accounts copies it from the config row), then new tokens.
  Object.assign(restarted.accounts[0], MAX);
  restarted.updateAccountTokens(0, { accessToken: 't-new', refreshToken: 'r-new', expiresAt: Date.now() + 3600_000 });
  assert.equal(restarted.getStatus().accounts[0].subscriptionLost, null);
  restarted.applyProfileData(0, FREE);
  assert.equal(restarted.getStatus().accounts[0].subscriptionLost?.plan, 'Max', 'a profile still without the plan reports it again');
});

test('a profile showing a plan again clears the report', () => {
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  am.applyProfileData(0, FREE);
  assert.ok(am.accounts[0].subscriptionLost);
  am.applyProfileData(0, PRO);
  assert.equal(am.getStatus().accounts[0].subscriptionLost, null);
  assert.equal(am.accounts[0].hasClaudePro, true);
});

test('only a profile that shows a plan clears the report, not one that omits the flags', () => {
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  am.applyProfileData(0, FREE);
  Object.assign(am.accounts[0], { hasClaudeMax: true }); // a reload, as above
  am.applyProfileData(0, { organizationType: 'claude_max' });
  assert.equal(am.accounts[0].subscriptionLost?.plan, 'Max');
});

test('a failed or empty profile read changes nothing', () => {
  const am = new AccountManager([oauth('a', MAX), oauth('b', MAX)], 0.98);
  am.applyProfileData(1, FREE);
  const lost = { ...am.accounts[1].subscriptionLost };
  for (const failed of [{ error: 'HTTP 503', status: 503 }, { error: 'fetch failed', status: null }, null]) {
    am.applyProfileData(0, failed);
    am.applyProfileData(1, failed);
  }
  assert.equal(am.accounts[0].subscriptionLost, null);
  assert.equal(am.accounts[0].hasClaudeMax, true);
  assert.deepEqual(am.accounts[1].subscriptionLost, lost);
});

test('a profile that omits the plan flags is not a loss', () => {
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  am.applyProfileData(0, { organizationType: 'claude_max', rateLimitTier: 'default_claude_max_5x' });
  assert.equal(am.accounts[0].rateLimitTier, 'default_claude_max_5x');
  assert.equal(am.accounts[0].hasClaudeMax, true);
  assert.equal(am.accounts[0].subscriptionLost, null);
});

test('a plan change that keeps a plan is logged, not reported as a loss', (t) => {
  const logged = [];
  t.mock.method(console, 'log', (/** @type {string} */ line) => { logged.push(line); });
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  logged.length = 0;
  am.applyProfileData(0, PRO);
  assert.equal(am.accounts[0].subscriptionLost, null);
  assert.equal(am.accounts[0].hasClaudePro, true);
  assert.deepEqual(logged, ['[TeamClaude] Account "a": plan changed from Claude Max (default_claude_max_20x) to Claude Pro (default_claude_pro)']);
});

test('an account that never showed Max or Pro is not reported', () => {
  const am = new AccountManager([oauth('a', { organizationType: 'claude_team', seatTier: 'team_standard', hasClaudeMax: false, hasClaudePro: false })], 0.98);
  am.applyProfileData(0, { organizationType: 'claude_team', seatTier: 'team_premium', hasClaudeMax: false, hasClaudePro: false });
  assert.equal(am.accounts[0].seatTier, 'team_premium');
  assert.equal(am.accounts[0].subscriptionLost, null);
});

test('status names the lost plan, since when, and what to do', () => {
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  am.applyProfileData(0, FREE);
  const text = renderStatus(am.getStatus(), { color: false });
  assert.match(text, /Plan\s+its OAuth profile no longer shows the Claude Max plan \(since .+ ago\) — renew the plan or disable the account/);
});

// A token with nothing to refresh it, rejected upstream, stayed `active` under
// the probe: the usage read can answer such a token 429 rather than 401, and a
// 401 from the profile read was dropped as an error. The account kept its place
// in rotation until a request routed to it took the 401.
const REJECTED = { error: 'HTTP 401: OAuth access token has been revoked.', status: 401 };
const LIMITED = { error: 'HTTP 429: Rate limited. Please try again later.', status: 429 };

test('a 401 from the profile read takes a token with nothing to refresh out of rotation', async () => {
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  const prober = new Prober(am, { intervalMs: 0, probeFn: async () => LIMITED, profileFn: async () => REJECTED, log: () => {} });
  await prober.probeAll();
  const row = am.getStatus().accounts[0];
  assert.equal(row.status, 'error');
  assert.equal(row.errorReason.code, 'credential_rejected');
});

test('a 401 from the usage read does the same', async () => {
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  const prober = new Prober(am, { intervalMs: 0, probeFn: async () => REJECTED, profileFn: async () => MAX, log: () => {} });
  await prober.probeAll();
  assert.equal(am.getStatus().accounts[0].errorReason?.code, 'credential_rejected');
});

test('an account with a refresh token is left to the refresh, not marked by the probe', async () => {
  const am = new AccountManager([oauth('a', { ...MAX, refreshToken: 'r-a' })], 0.98, { refreshFn: async () => { throw Object.assign(new Error('Token refresh failed (503)'), { status: 503 }); } });
  const prober = new Prober(am, { intervalMs: 0, probeFn: async () => LIMITED, profileFn: async () => REJECTED, log: () => {} });
  await prober.probeAll();
  assert.equal(am.getStatus().accounts[0].status, 'active');
});

test('a rejected token is not sent again by the probe until it changes', async () => {
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  let reads = 0;
  const prober = new Prober(am, { intervalMs: 0, probeFn: async () => { reads++; return LIMITED; }, profileFn: async () => REJECTED, log: () => {} });
  await prober.probeAll();
  const { since } = am.getStatus().accounts[0].errorReason;
  await prober.probeAll();
  assert.equal(reads, 1);
  assert.equal(am.getStatus().accounts[0].errorReason.since, since);
  am.updateAccountTokens(0, { accessToken: 't-new', expiresAt: Date.now() + 3600_000 });
  await prober.probeAll();
  assert.equal(reads, 2, 'a new token is probed again');
});

// xreview PR 179 r1: a 401 is about the credential the read went out with. A
// sign-in that installs new tokens while the read is out must not have them
// marked rejected by the old token's answer.
test('a 401 to a read whose token was replaced while it was out does not reject the new token', async () => {
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  const prober = new Prober(am, {
    intervalMs: 0,
    probeFn: async () => LIMITED,
    profileFn: async () => { am.accounts[0].credential = 't-a-new'; return REJECTED; },
    log: () => {},
  });
  await prober.probeAll();
  const row = am.getStatus().accounts[0];
  assert.equal(row.status, 'active');
  assert.equal(row.errorReason, null);
});

test('a 401 to a read whose account was removed while it was out marks nobody', async () => {
  const am = new AccountManager([oauth('a', MAX), oauth('b', MAX)], 0.98);
  const a = am.accounts[0];
  const prober = new Prober(am, { intervalMs: 0, probeFn: async () => LIMITED, profileFn: async () => REJECTED, log: () => {} });
  // the read for "a" comes back after "a" left and "b" took its index
  am.accounts.splice(0, 1);
  am.accounts[0].index = 0;
  await prober._readProfile(a);
  assert.equal(am.accounts[0].status, 'active');
});

// xreview PR 179 r1: a loss is restored only while the account holds the
// tokens it was seen on; a sign-in while the proxy was down replaced them.
test('a loss seen on old tokens is not restored onto tokens signed in while the proxy was down', () => {
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  am.applyProfileData(0, FREE);
  assert.ok(am.accounts[0].subscriptionLost);
  const restarted = new AccountManager([oauth('a', { ...MAX, accessToken: 't-a-signed-in-again' })], 0.98);
  restarted.restoreQuotaState(JSON.parse(JSON.stringify(am.exportQuotaState())));
  assert.equal(restarted.getStatus().accounts[0].subscriptionLost, null);
});

test('the saved loss names its tokens by digest only', () => {
  const am = new AccountManager([oauth('a', { ...MAX, accessToken: 'at-secret-value-1', refreshToken: 'rt-secret-value-2' })], 0.98);
  am.applyProfileData(0, FREE);
  const saved = JSON.stringify(am.exportQuotaState());
  assert.doesNotMatch(saved, /secret-value/);
  assert.match(saved, /"subscriptionLostToken":"[0-9a-f]{32}"/);
});

// xreview PR 179 r2: the digest is taken when the loss is seen, not when the
// state is saved; tokens that changed in between do not inherit the loss.
test('a loss seen on old tokens is not saved as belonging to tokens that replaced them', () => {
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  am.applyProfileData(0, FREE);
  assert.ok(am.accounts[0].subscriptionLost);
  // tokens replaced by a path that does not clear the loss (a reload from disk)
  am.accounts[0].credential = 't-a-replaced';
  const restarted = new AccountManager([oauth('a', MAX)], 0.98);
  restarted.accounts[0].credential = 't-a-replaced';
  restarted.restoreQuotaState(JSON.parse(JSON.stringify(am.exportQuotaState())));
  assert.equal(restarted.getStatus().accounts[0].subscriptionLost, null);
});

test('a 401 to a read whose token was replaced while it was out does not force a refresh', async () => {
  let refreshes = 0;
  const am = new AccountManager([oauth('a', { ...MAX, refreshToken: 'r-a' })], 0.98, {
    refreshFn: async () => { refreshes++; return { accessToken: 't-a-2', refreshToken: 'r-a-2', expiresAt: Date.now() + 3600_000 }; },
  });
  const prober = new Prober(am, {
    intervalMs: 0,
    probeFn: async () => { am.accounts[0].credential = 't-a-new'; return REJECTED; },
    profileFn: async () => MAX,
    log: () => {},
  });
  await prober.probeAll();
  assert.equal(refreshes, 0);
});

// xreview PR 179 r3: a profile answer about a token the account no longer
// holds, or an account no longer at its index, is not applied.
test('a lapsed-plan answer to a read whose token was replaced while it was out is dropped', async () => {
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  const prober = new Prober(am, {
    intervalMs: 0,
    probeFn: async () => LIMITED,
    profileFn: async () => { am.accounts[0].credential = 't-a-new'; return FREE; },
    log: () => {},
  });
  await prober.probeAll();
  assert.equal(am.getStatus().accounts[0].subscriptionLost, null);
  assert.equal(am.accounts[0]._subscriptionLostToken, null);
});

// r4: a stale 401 must clear the read-time mark too, or the new token's
// profile waits a whole recheck interval.
test('after a stale 401 to a profile read, the next probe reads the new token\'s profile', async () => {
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  /** @type {string[]} */
  const reads = [];
  let first = true;
  const prober = new Prober(am, {
    intervalMs: 0,
    probeFn: async () => LIMITED,
    profileFn: async (/** @type {string} */ token) => {
      reads.push(token);
      if (first) { first = false; am.accounts[0].credential = 't-a-new'; return REJECTED; }
      return MAX;
    },
    log: () => {},
  });
  await prober.probeAll();
  await prober.probeAll();
  assert.deepEqual(reads, ['t-a', 't-a-new']);
  assert.equal(am.getStatus().accounts[0].status, 'active');
});

test('a lapsed-plan answer for a removed account does not land on the one that took its index', async () => {
  const am = new AccountManager([oauth('a', MAX), oauth('b', MAX)], 0.98);
  const a = am.accounts[0];
  const prober = new Prober(am, { intervalMs: 0, probeFn: async () => LIMITED, profileFn: async () => FREE, log: () => {} });
  am.accounts.splice(0, 1);
  am.accounts[0].index = 0;
  await prober._readProfile(a);
  assert.equal(am.getStatus().accounts[0].subscriptionLost, null);
});

// ── when the profile is read (upstream acadf43, #827) ─────────────────────
// An on-demand probe re-reads the profile at once; a failed read is tried again
// on the next cycle instead of an hour later; the hourly recheck is measured
// from the cycle's start; an answer about a token replaced mid-read is dropped.

/** A promise with its resolve handle, for a read the test lets finish. */
function deferred() {
  /** @type {(v?: any) => void} */
  let resolve = () => {};
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

test('a forced probe re-reads the profile inside the recheck interval', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  let reads = 0;
  const prober = new Prober(am, { intervalMs: 0, probeFn: usage, profileFn: async () => { reads++; return MAX; }, log: () => {} });
  await prober.probeAll();
  await prober.probeAll();
  assert.equal(reads, 1, 'a scheduled cycle waits for the interval');
  await prober.probeAll({ forceProfile: true });
  assert.equal(reads, 2, 'a forced one does not');
});

test('a forced probe during a running cycle runs one forced cycle after it, and its caller waits for that', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  const gate = deferred();
  const called = deferred();
  let usageReads = 0;
  let reads = 0;
  const probeFn = async () => {
    usageReads++;
    if (usageReads === 1) { called.resolve(); await gate.promise; }
    return usage();
  };
  const prober = new Prober(am, { intervalMs: 0, probeFn, profileFn: async () => { reads++; return MAX; }, log: () => {} });
  const first = prober.probeAll();
  await called.promise;
  assert.equal(prober.getStatus().running, true);
  await prober.probeAll(); // a scheduled tick: skipped, as before
  let forcedDone = 0;
  const forced = [prober.probeAll({ forceProfile: true }), prober.probeAll({ forceProfile: true })]
    .map(p => p.then(() => { forcedDone++; }));
  await new Promise(r => setImmediate(r));
  assert.equal(forcedDone, 0, 'a forced caller waits while the first cycle is still out');
  gate.resolve();
  await first;
  await Promise.all(forced);
  assert.equal(forcedDone, 2);
  assert.equal(usageReads, 2, 'the skipped tick ran nothing, the two forced asks ran one cycle');
  assert.equal(reads, 2, 'the forced cycle read the profile inside the interval');
  assert.equal(prober.getStatus().running, false);
  await prober.probeAll({ forceProfile: true });
  assert.equal(usageReads, 3, 'nothing stays queued: the next forced probe runs its own cycle');
});

test('the recheck is timed from the cycle start, not from when the usage read returned', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  let reads = 0;
  let usageReads = 0;
  // Only the first usage read is slow: the read an hour later must be due at
  // the cycle's own start, before its usage read returns.
  const slowUsage = async () => { if (usageReads++ === 0) t.mock.timers.setTime(Date.now() + 30_000); return usage(); };
  const prober = new Prober(am, { intervalMs: 0, probeFn: slowUsage, profileFn: async () => { reads++; return MAX; }, log: () => {} });
  await prober.probeAll();
  t.mock.timers.setTime(START + PROFILE_RECHECK_MS);
  await prober.probeAll();
  assert.equal(reads, 2, 'the cycle an hour after the last one reads again');
});

test('a failed profile read is tried again on the next cycle, and shows on an ok row', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  const answers = [{ error: 'HTTP 503', status: 503 }, MAX, MAX];
  let reads = 0;
  const prober = new Prober(am, { intervalMs: 0, probeFn: usage, profileFn: async () => answers[reads++], log: () => {} });
  await prober.probeAll();
  let row = prober.getStatus().accounts[0];
  assert.equal(row.status, 'ok');
  assert.equal(row.error, 'profile: HTTP 503');
  await prober.probeAll();
  assert.equal(reads, 2, 'retried on the next cycle');
  row = prober.getStatus().accounts[0];
  assert.equal(row.error, null);
  await prober.probeAll();
  assert.equal(reads, 2, 'a successful read waits for the interval again');
});

test('a timed-out profile read is tried again on the next cycle', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: START });
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  const called = deferred();
  let reads = 0;
  const profileFn = () => {
    reads++;
    if (reads === 1) { called.resolve(); return new Promise(() => {}); }
    return Promise.resolve(MAX);
  };
  const prober = new Prober(am, { intervalMs: 0, timeoutMs: 1000, probeFn: usage, profileFn, log: () => {} });
  const run = prober.probeAll();
  await called.promise;
  t.mock.timers.tick(1000);
  await run;
  assert.equal(prober.getStatus().accounts[0].error, 'profile: timed out');
  await prober.probeAll();
  assert.equal(reads, 2);
});

test('a profile answer about a token replaced mid-read is dropped', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  let reads = 0;
  const profileFn = async () => {
    reads++;
    if (reads === 1) {
      am.updateAccountTokens(0, { accessToken: 't-new', expiresAt: Date.now() + 3600_000 });
      return REJECTED;
    }
    return MAX;
  };
  const prober = new Prober(am, { intervalMs: 0, probeFn: usage, profileFn, log: () => {} });
  await prober.probeAll();
  assert.equal(am.getStatus().accounts[0].status, 'active', "the old token's 401 does not mark the new one");
  assert.equal(prober.getStatus().accounts[0].error, null);
  await prober.probeAll();
  assert.equal(reads, 2, 'the new token is read on the next cycle');
});

// ── fork pieces around the port ─────────────────────────────────────────────

test('a profile read that throws is a failed read: shown on the row, tried again next cycle', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  let reads = 0;
  const profileFn = async () => { if (reads++ === 0) throw new Error('socket hang up'); return MAX; };
  const prober = new Prober(am, { intervalMs: 0, probeFn: usage, profileFn, log: () => {} });
  await prober.probeAll();
  const row = prober.getStatus().accounts[0];
  assert.equal(row.status, 'ok', 'the usage read still counts');
  assert.equal(row.error, 'profile: socket hang up');
  await prober.probeAll();
  assert.equal(reads, 2);
  assert.equal(prober.getStatus().accounts[0].error, null);
});

test('the profile reason on the status row is sanitised, has the sent token cut, and is capped', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  const body = 'HTTP 403: \u001b[2Jbad\nforged line t-a ' + 'x '.repeat(300);
  const prober = new Prober(am, { intervalMs: 0, probeFn: usage, profileFn: async () => ({ error: body, status: 403 }), log: () => {} });
  await prober.probeAll();
  const error = String(prober.getStatus().accounts[0].error);
  assert.ok(error.startsWith('profile: HTTP 403: bad forged line [redacted] x x'), error.slice(0, 60));
  assert.equal(/[\u0000-\u001f\u007f]/.test(error), false, 'no control character or escape');
  assert.equal(error.includes('t-a'), false, 'the token the read was sent with is cut');
  assert.equal(error.length, 'profile: '.length + PROFILE_ERROR_MAX);
  // a 401 on a token with nothing to refresh it: the same reason, also bounded
  const am2 = new AccountManager([oauth('b', MAX)], 0.98);
  const rejected = { error: 'HTTP 401: t-b \u001b[31mrevoked', status: 401 };
  const p2 = new Prober(am2, { intervalMs: 0, probeFn: async () => LIMITED, profileFn: async () => rejected, log: () => {} });
  assert.equal(await p2._readProfile(am2.accounts[0]), 'HTTP 401: [redacted] revoked');
});

test('a profile answer for a removed account is dropped and left unstamped (the removal guard)', async () => {
  const am = new AccountManager([oauth('a', MAX), oauth('b', MAX)], 0.98);
  const a = am.accounts[0];
  const prober = new Prober(am, { intervalMs: 0, probeFn: usage, profileFn: async () => ({ error: 'HTTP 500', status: 500 }), log: () => {} });
  am.accounts.splice(0, 1);
  am.accounts[0].index = 0;
  assert.equal(await prober._readProfile(a, { force: true }), null, 'no reason is reported about an account no longer there');
  assert.equal(prober.profileReadAt.has(a), false);
});

test('a scheduled tick during a cycle is skipped and returns at once; status says running only while one is out', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  const gate = deferred();
  const called = deferred();
  let usageReads = 0;
  const probeFn = async () => { if (usageReads++ === 0) { called.resolve(); await gate.promise; } return usage(); };
  const prober = new Prober(am, { intervalMs: 0, probeFn, profileFn: async () => MAX, log: () => {} });
  assert.equal(prober.getStatus().running, false);
  const first = prober.probeAll();
  await called.promise;
  let tickDone = false;
  await prober.probeAll().then(() => { tickDone = true; });
  assert.equal(tickDone, true, 'the tick did not wait for the cycle');
  gate.resolve();
  await first;
  assert.equal(usageReads, 1, 'a skipped tick queues nothing');
  assert.equal(prober.getStatus().running, false);
});

test('the dashboard / MCP probe hook forces the profile read (index.js wiring)', () => {
  const src = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  assert.match(src, /hooks\.probeQuota = \(\) => prober\?\.probeAll\(\{ forceProfile: true \}\);/);
});

// ── xreview W3m r1 ──────────────────────────────────────────────────────────

/** A promise the test settles either way. */
function settleable() {
  /** @type {(v?: any) => void} */
  let resolve = () => {};
  /** @type {(e: any) => void} */
  let reject = () => {};
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('r1 #1: a stamp from an earlier successful read does not survive a forced read whose token was replaced mid-read', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  /** @type {string[]} */
  const reads = [];
  let replaceOnRead = false;
  const profileFn = async (/** @type {string} */ token) => {
    reads.push(token);
    if (replaceOnRead) {
      replaceOnRead = false;
      am.updateAccountTokens(0, { accessToken: 't-new', expiresAt: Date.now() + 3600_000 });
    }
    return MAX;
  };
  const prober = new Prober(am, { intervalMs: 0, probeFn: usage, profileFn, log: () => {} });
  await prober.probeAll();
  assert.deepEqual(reads, ['t-a'], 'a successful read, stamped at START');
  t.mock.timers.setTime(START + 60_000);
  replaceOnRead = true;
  await prober.probeAll({ forceProfile: true });
  assert.deepEqual(reads, ['t-a', 't-a'], 'the forced read went out on the old token and its answer was dropped');
  t.mock.timers.setTime(START + 120_000);
  await prober.probeAll();
  assert.deepEqual(reads, ['t-a', 't-a', 't-new'], "the next ordinary cycle reads the new token's profile inside the hour");
});

test('r1 #2: a forced ask made as the last cycle completes still gets a forced cycle', async () => {
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  const prober = new Prober(am, { intervalMs: 0, probeFn: usage, profileFn: async () => MAX, log: () => {} });
  const first = deferred();
  /** @type {boolean[]} */
  const cycles = [];
  prober._cycle = (/** @type {boolean} */ force) => { cycles.push(force); return cycles.length === 1 ? first.promise : Promise.resolve(); };
  const run = prober.probeAll();
  /** @type {Promise<void>|undefined} */
  let forced;
  // Registered after the drain's own continuation on the same promise: it runs
  // after the drain's last look at the queue.
  first.promise.then(() => { forced = prober.probeAll({ forceProfile: true }); });
  first.resolve();
  await run;
  await forced;
  assert.deepEqual(cycles, [false, true], 'the forced ask ran its own forced cycle');
  assert.equal(prober.getStatus().running, false);
});

test('r1 #3: a rejected cycle ends the drain, its queued forced caller rejects, and nothing is left queued', async () => {
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  const prober = new Prober(am, { intervalMs: 0, probeFn: usage, profileFn: async () => MAX, log: () => {} });
  const first = settleable();
  /** @type {boolean[]} */
  const cycles = [];
  prober._cycle = (/** @type {boolean} */ force) => { cycles.push(force); return cycles.length === 1 ? first.promise : Promise.resolve(); };
  const run = prober.probeAll();
  const queued = prober.probeAll({ forceProfile: true });
  first.reject(new Error('cycle failed'));
  await assert.rejects(run, /cycle failed/);
  await assert.rejects(queued, /cycle failed/, 'the queued forced caller is told, not answered as if its cycle ran');
  assert.deepEqual(cycles, [false], 'no forced cycle ran after the rejection');
  assert.equal(prober.getStatus().running, false);
  assert.equal(prober._forceQueued, false);
  await prober.probeAll();
  assert.deepEqual(cycles, [false, false], 'the next plain call runs one plain cycle, no leftover forced one');
});

test('r1 #3: an account task that rejects does not end the cycle while a sibling is still out', async () => {
  const am = new AccountManager([oauth('a', MAX), oauth('b', MAX)], 0.98);
  const prober = new Prober(am, { intervalMs: 0, probeFn: usage, profileFn: async () => MAX, log: () => {} });
  const sibling = deferred();
  let siblingDone = false;
  prober.probeAccount = async (/** @type {any} */ account) => {
    if (account.name === 'a') throw new Error('task escaped');
    await sibling.promise;
    siblingDone = true;
  };
  const run = prober.probeAll();
  let settled = false;
  run.catch(() => {}).finally(() => { settled = true; });
  await new Promise(r => setImmediate(r));
  assert.equal(settled, false, 'the cycle waits for the sibling');
  assert.equal(prober.getStatus().running, true);
  sibling.resolve();
  await assert.rejects(run, /task escaped/, 'the rejection is still passed on');
  assert.equal(siblingDone, true);
  assert.equal(prober.getStatus().running, false);
});

test('r1 #5: forced asks that keep arriving keep one drain, and its callers, pending across cycles', async () => {
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  const prober = new Prober(am, { intervalMs: 0, probeFn: usage, profileFn: async () => MAX, log: () => {} });
  /** @type {boolean[]} */
  const cycles = [];
  let firstDone = false;
  prober._cycle = async (/** @type {boolean} */ force) => {
    cycles.push(force);
    await new Promise(r => setImmediate(r));
    // A new forced ask during each of the first three cycles.
    if (cycles.length <= 3) prober.probeAll({ forceProfile: true });
    assert.equal(firstDone, false, 'the first caller is still waiting');
  };
  await prober.probeAll().then(() => { firstDone = true; });
  assert.deepEqual(cycles, [false, true, true, true]);
  assert.equal(prober.getStatus().running, false);
});

test('r1 #4: a thrown read\'s message has the sent token cut and is capped; an email in it is not removed', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const am = new AccountManager([oauth('a', MAX)], 0.98);
  const message = 'connect failed for t-a (user@example.com)\u0007 ' + 'y '.repeat(300);
  const prober = new Prober(am, { intervalMs: 0, probeFn: usage, profileFn: async () => { throw new Error(message); }, log: () => {} });
  await prober.probeAll();
  const error = String(prober.getStatus().accounts[0].error);
  assert.ok(error.startsWith('profile: connect failed for [redacted] (user@example.com) y y'), error.slice(0, 70));
  assert.equal(error.includes('t-a'), false);
  assert.equal(error.length, 'profile: '.length + PROFILE_ERROR_MAX);
});
