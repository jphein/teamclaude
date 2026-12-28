// Flow d74d1873, the wiring: a full sign-in stamps `signedInAt` on the account's row, the
// running account carries it, a refresh refused because the refresh token EXPIRED (not
// revoked) yields one lifetime sample, the samples are kept, and a once-a-day log line
// warns at 80% of the shortest one, labelled "estimated from N".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { syncAccountsFromDisk } from '../src/sync-accounts.js';
import { refusalSaysExpired } from '../src/oauth.js';
import {
  signInTimeFor, setSignedInAt, createLifetimeRecorder, createMeasuredExpiryWarner, MAX_LIFETIME_SAMPLES,
} from '../src/measured-token-lifetime.js';

const DAY = 24 * 3_600_000;
const T0 = 1_700_000_000_000;

test('refusalSaysExpired: invalid_grant that says the refresh token expired, in either shape; nothing else', () => {
  assert.equal(refusalSaysExpired(JSON.stringify({ error: 'invalid_grant', error_description: 'Refresh token expired' })), true);
  assert.equal(refusalSaysExpired(JSON.stringify({ type: 'error', error: { type: 'invalid_grant', message: 'Refresh token expired' } })), true);
  assert.equal(refusalSaysExpired(JSON.stringify({ error: 'invalid_grant', error_description: 'Refresh token not found or invalid' })), false, 'revoked or rotated: not a lifetime');
  assert.equal(refusalSaysExpired(JSON.stringify({ error: 'invalid_client', error_description: 'Refresh token expired' })), false, 'only the grant refusal counts');
  assert.equal(refusalSaysExpired(JSON.stringify({ error: 'invalid_grant' })), false, 'no reason given: not known to be an expiry');
  assert.equal(refusalSaysExpired('Refresh token expired'), false, 'not an OAuth body');
  assert.equal(refusalSaysExpired(undefined), false);
});

test('signInTimeFor: a login stamps now; any other source keeps the time only for the same refresh token', () => {
  const prev = { refreshToken: 'rt-1', signedInAt: T0 };
  assert.equal(signInTimeFor('login', prev, { refreshToken: 'rt-2' }, T0 + DAY), T0 + DAY);
  assert.equal(signInTimeFor('login', null, { refreshToken: 'rt-2' }, T0 + DAY), T0 + DAY, 'a new account too');
  assert.equal(signInTimeFor('import', prev, { refreshToken: 'rt-1' }, T0 + DAY), T0, 'same token: the sign-in it came from');
  assert.equal(signInTimeFor('import', prev, { refreshToken: 'rt-2' }, T0 + DAY), null, 'another family: its sign-in time is unknown');
  assert.equal(signInTimeFor('import', null, { refreshToken: 'rt-2' }, T0 + DAY), null);
  assert.equal(signInTimeFor('login', prev, { refreshToken: 'rt-2' }, 'now'), null, 'an unusable clock stamps nothing');
});

test('a running account carries signedInAt from its row, but not for a row whose tokens come from a file', () => {
  const am = new AccountManager([
    { name: 'a', type: 'oauth', accessToken: 'at', refreshToken: 'rt', expiresAt: T0, signedInAt: T0 },
    { name: 'b', type: 'oauth', accessToken: 'at', refreshToken: 'rt', expiresAt: T0, signedInAt: T0, importFrom: '/x/.credentials.json' },
    { name: 'c', type: 'oauth', accessToken: 'at', refreshToken: 'rt', expiresAt: T0, signedInAt: 'yesterday' },
  ], 0.98);
  assert.equal(am.accounts[0].signedInAt, T0);
  assert.equal(am.accounts[1].signedInAt, null, 'the file holds another sign-in, of unknown time');
  assert.equal(am.accounts[2].signedInAt, null);
});

test('a reload takes a new sign-in time from disk', async () => {
  const row = () => ({ name: 'a@example.com', type: 'oauth', accessToken: 'at-1', refreshToken: 'rt-1', expiresAt: T0 + DAY });
  const mem = [row()];
  const am = new AccountManager(mem.map((a) => ({ ...a })), 0.98);
  assert.equal(am.accounts[0].signedInAt, null);
  await syncAccountsFromDisk({ accounts: [{ ...row(), accessToken: 'at-2', refreshToken: 'rt-2', signedInAt: T0 }] }, { accounts: mem }, am);
  assert.equal(am.accounts[0].signedInAt, T0);
  assert.equal(mem[0].signedInAt, T0, 'and the in-memory row mirrors it, so a later save does not write back an older time');
});

test('a reload drops an in-memory sign-in time the disk row no longer has', async () => {
  const mem = [{ name: 'a@example.com', type: 'oauth', accessToken: 'at-1', refreshToken: 'rt-1', expiresAt: T0 + DAY, signedInAt: T0 }];
  const am = new AccountManager(mem.map((a) => ({ ...a })), 0.98);
  await syncAccountsFromDisk({ accounts: [{ name: 'a@example.com', type: 'oauth', accessToken: 'at-2', refreshToken: 'rt-2', expiresAt: T0 + 2 * DAY }] }, { accounts: mem }, am);
  assert.equal('signedInAt' in mem[0], false);
  assert.equal(am.accounts[0].signedInAt, null);
});

function expiringMgr(body, extra = {}) {
  const m = new AccountManager([{
    name: 'a', type: 'oauth', accessToken: 'at-old', refreshToken: 'rt-a', expiresAt: Date.now() - 1000, signedInAt: T0, ...extra,
  }], 0.98, {
    refreshFn: async () => {
      const e = /** @type {any} */ (new Error(`Token refresh failed (400): ${body}`));
      e.status = 400;
      throw e;
    },
  });
  /** @type {Array<[string, number]>} */
  const seen = [];
  m.onRefreshTokenExpired((account, at) => seen.push([account.name, at]));
  return { m, seen };
}

test('a refresh refused as EXPIRED tells the listener once, with the account and the time it was seen', async () => {
  const { m, seen } = expiringMgr(JSON.stringify({ error: 'invalid_grant', error_description: 'Refresh token expired' }));
  const before = Date.now();
  await m.ensureTokenFresh(0);
  await m.ensureTokenFresh(0);
  assert.equal(m.accounts[0].status, 'error', 'still needs a login, as before');
  assert.equal(seen.length, 1, 'the dead token is not sent again, so it is seen once');
  assert.equal(seen[0][0], 'a');
  assert.ok(seen[0][1] >= before && seen[0][1] <= Date.now());
});

test('a refresh refused as revoked, or failing for any other reason, tells the listener nothing', async () => {
  for (const body of [
    JSON.stringify({ error: 'invalid_grant', error_description: 'Refresh token not found or invalid' }),
    JSON.stringify({ error: 'invalid_client', error_description: 'Refresh token expired' }),
    '<html>blocked</html>',
  ]) {
    const { m, seen } = expiringMgr(body);
    await m.ensureTokenFresh(0);
    assert.equal(seen.length, 0, body);
  }
});

test('createLifetimeRecorder: one sample per expiry with a known sign-in, kept and reported', () => {
  /** @type {number[][]} */
  const changes = [];
  /** @type {string[]} */
  const lines = [];
  const rec = createLifetimeRecorder({ initial: [30 * DAY, 'junk', -1], onChange: (s) => changes.push(s), log: (l) => lines.push(l) });
  assert.deepEqual(rec.samples(), [30 * DAY], 'a held list is read through the same filter');
  assert.equal(rec.record({ name: 'claude3', signedInAt: T0 }, T0 + 28 * DAY), 28 * DAY);
  assert.deepEqual(rec.samples(), [28 * DAY, 30 * DAY]);
  assert.deepEqual(changes, [[28 * DAY, 30 * DAY]], 'the store is told, to persist it');
  assert.equal(lines.length, 1);
  assert.match(lines[0], /claude3/);
  assert.match(lines[0], /28\.0 days/);
  assert.equal(rec.record({ name: 'x' }, T0 + DAY), null, 'no sign-in time: nothing measured');
  assert.equal(rec.record({ name: 'x', signedInAt: T0 }, T0 + 3_600_000), null, 'an hour is no lifetime');
  assert.equal(changes.length, 1, 'nothing kept, nothing to persist');
  const copy = rec.samples();
  copy.push(1);
  assert.equal(rec.samples().length, 2, 'the samples handed out are a copy');
});

test('the recorder keeps at most MAX_LIFETIME_SAMPLES', () => {
  const rec = createLifetimeRecorder({ log: () => {} });
  for (let i = 1; i <= MAX_LIFETIME_SAMPLES + 3; i++) rec.record({ name: 'a', signedInAt: T0 }, T0 + (10 + i) * DAY);
  assert.equal(rec.samples().length, MAX_LIFETIME_SAMPLES);
  assert.equal(rec.samples()[0], 11 * DAY);
});

test('createMeasuredExpiryWarner: one [TeamClaude] line per seat per day past the 80% mark, none without samples', () => {
  let now = T0 + 25 * DAY;
  let samples = [28 * DAY];
  /** @type {string[]} */
  const logged = [];
  const warn = createMeasuredExpiryWarner({ log: (l) => logged.push(l), now: () => now, samples: () => samples });
  const accounts = [
    { id: 'e1', name: 'claude3', type: 'oauth', signedInAt: T0 },
    { id: 'e2', name: 'fresh', type: 'oauth', signedInAt: T0 + 20 * DAY },
    { id: 'e3', name: 'stated', type: 'oauth', signedInAt: T0, refreshTokenExpiresAt: T0 + 60 * DAY },
  ];
  const first = warn(accounts);
  assert.equal(first.length, 1);
  assert.match(first[0], /^\[TeamClaude\] /);
  assert.match(first[0], /claude3/);
  assert.match(first[0], /estimated from 1/);
  assert.deepEqual(logged, first);
  now += 3_600_000;
  assert.deepEqual(warn(accounts), [], 'not again within the day');
  now += DAY;
  assert.equal(warn(accounts).length, 1, 'again the next day');
  samples = [];
  now += 2 * DAY;
  assert.deepEqual(warn(accounts), [], 'no samples: no estimate, no line');
});

test('a removed seat leaves the warner, so a re-added one is warned at once', () => {
  let now = T0 + 25 * DAY;
  const warn = createMeasuredExpiryWarner({ log: () => {}, now: () => now, samples: () => [28 * DAY] });
  const a = { id: 'e1', name: 'claude3', type: 'oauth', signedInAt: T0 };
  assert.equal(warn([a]).length, 1);
  assert.equal(warn([]).length, 0);
  now += 1000;
  assert.equal(warn([a]).length, 1);
});

test('setSignedInAt writes a usable time and removes the field otherwise, as setRefreshTokenExpiry does', () => {
  const row = { name: 'a', signedInAt: T0 };
  assert.equal(setSignedInAt(row, T0 + DAY), row);
  assert.equal(row.signedInAt, T0 + DAY);
  setSignedInAt(row, null);
  assert.equal('signedInAt' in row, false, 'unknown: no field, so no stale time is read later');
  setSignedInAt(row, 5);
  assert.equal('signedInAt' in row, false);
});
