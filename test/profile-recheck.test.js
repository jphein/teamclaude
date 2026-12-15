import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { Prober, PROFILE_RECHECK_MS } from '../src/prober.js';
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
