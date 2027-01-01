import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager, parseCancelAt } from '../src/account-manager.js';
import { ACCOUNT_FIELDS } from '../src/settings.js';

// Rank by effective expiry: min(the governing weekly reset, the seat's
// cancellation date), soonest first. Equal effective expiry goes to the seat
// with more of its weekly window left, and a seat with a cancellation date
// burns first. With no seat carrying a date, the order is exactly today's.

const H = 3600_000;
const OPUS = 'claude-opus-5-5';

/** @param {string} name @param {Record<string, any>} [extra] */
function oauth(name, extra = {}) {
  return { name, type: 'oauth', accessToken: 't-' + name, refreshToken: 'r', expiresAt: Date.now() + 24 * H, ...extra };
}

/**
 * @param {Array<Record<string, any>>} accts
 * @param {Record<string, any>} [er]
 */
function mgr(accts, er = {}) {
  return new AccountManager(accts, { default: 0.93, unified5h: 0.95, unified7d: 0.9 },
    { expiryRouting: { enabled: true, tolerance: 1.2, rebalance: true, rank: 'soonest', ...er } });
}
/** @param {any} a @param {number} used @param {number} hours */
const week = (a, used, hours) => Object.assign(a.quota, { unified7d: used, unified7dReset: Date.now() + hours * H });
const iso = (/** @type {number} */ hours) => new Date(Date.now() + hours * H).toISOString();

test('parseCancelAt: an ISO instant with a zone, else null', () => {
  const at = '2027-01-15T08:00:00-08:00';
  assert.equal(parseCancelAt(at), Date.parse(at));
  assert.equal(parseCancelAt('2027-01-15T16:00Z'), Date.parse('2027-01-15T16:00Z'));
  for (const bad of [undefined, null, '', '2027-01-15', '2027-01-15T08:00', 'next tuesday', 1736900000000, '2027-13-40T99:00Z']) {
    assert.equal(parseCancelAt(bad), null, String(bad));
  }
});

test('no cancelAt anywhere: the band and both pickers choose exactly as with the field absent', () => {
  /** @param {boolean} withNull */
  const run = (withNull) => {
    const am = mgr(['a', 'b', 'c', 'd'].map((n) => oauth(n, withNull ? { cancelAt: null } : {})));
    const [a, b, c, d] = am.accounts;
    week(a, 0.3, 80); week(b, 0.6, 40); week(c, 0.95, 20); week(d, 0.1, 40);
    const picks = [];
    picks.push(am._pickBestAvailable(null, OPUS).name, am._pickLeastLoadedEven(null, OPUS).name);
    picks.push(am._bandedCandidates(null, OPUS).map((x) => x.name).join(','));
    b.inFlight = 2;
    picks.push(am._pickLeastLoadedEven(null, OPUS).name);
    return picks;
  };
  assert.deepEqual(run(true), run(false));
});

test('a seat cancelled before every weekly reset enters the band and is picked first', () => {
  const am = mgr([oauth('soon-week'), oauth('late-week'), oauth('cancelled', { cancelAt: iso(10) })]);
  const [soon, late, cancelled] = am.accounts;
  week(soon, 0.2, 30); week(late, 0.1, 90); week(cancelled, 0.4, 120);
  assert.equal(typeof cancelled.cancelAt, 'number');
  assert.equal(am._pickBestAvailable(null, OPUS).name, 'cancelled');
  assert.equal(am._pickLeastLoadedEven(null, OPUS).name, 'cancelled');
  assert.deepEqual(am._bandedCandidates(null, OPUS).map((x) => x.name), ['cancelled']);
  // Without the date the 30 h week wins, so the date is what moved it.
  cancelled.cancelAt = null;
  assert.equal(am._pickBestAvailable(null, OPUS).name, 'soon-week');
});

test('a cancellation date after the weekly reset changes nothing about the order', () => {
  const am = mgr([oauth('soon-week'), oauth('cancelled-late', { cancelAt: iso(200) })]);
  const [soon, late] = am.accounts;
  week(soon, 0.2, 30); week(late, 0.1, 90);
  assert.equal(am._pickBestAvailable(null, OPUS).name, 'soon-week');
});

test('equal effective expiry: the seat with more of its weekly window left is picked', () => {
  const at = iso(10);
  for (const order of [['tight', 'roomy'], ['roomy', 'tight']]) {
    const am = mgr(order.map((n) => oauth(n, { cancelAt: at })));
    const by = Object.fromEntries(am.accounts.map((a) => [a.name, a]));
    week(by.tight, 0.7, 50); week(by.roomy, 0.2, 60);
    assert.equal(am._pickBestAvailable(null, OPUS).name, 'roomy', order.join(','));
    assert.equal(am._pickLeastLoadedEven(null, OPUS).name, 'roomy', order.join(','));
  }
});

test('a past cancellation date is a known pressure of zero, never picked over a seat with headroom', () => {
  const am = mgr([oauth('gone', { cancelAt: iso(-1) }), oauth('live')]);
  const [gone, live] = am.accounts;
  week(gone, 0.1, 30); week(live, 0.5, 90);
  assert.equal(am._expiryPressure(gone, OPUS), 0);
  assert.equal(am._pickBestAvailable(null, OPUS).name, 'live');
  assert.equal(am._pickLeastLoadedEven(null, OPUS).name, 'live');
});

test('a date on a seat whose weekly reset is unknown makes its pressure known', () => {
  const am = mgr([oauth('clockless', { cancelAt: iso(10) }), oauth('plain')]);
  const [clockless, plain] = am.accounts;
  Object.assign(clockless.quota, { unified7d: 0.3 });
  Object.assign(plain.quota, { unified7d: 0.3 });
  const p = am._expiryPressure(clockless, OPUS);
  assert.equal(typeof p, 'number');
  assert.ok(p > 0);
  assert.equal(am._expiryPressure(plain, OPUS), null, 'no date, no clock: still unknown');
});

test('refresh "nearest": a past date is no reason to sort first', () => {
  const am = mgr([oauth('gone', { cancelAt: iso(-1) })], { refresh: 'nearest' });
  assert.equal(am._refreshKey(am.accounts[0], Date.now()), Infinity);
});

test('a malformed cancelAt is ignored at load and refused by the settings row', () => {
  const am = mgr([oauth('x', { cancelAt: 'next tuesday' })]);
  assert.equal(am.accounts[0].cancelAt, null);
  const row = ACCOUNT_FIELDS.find((f) => f.key === 'cancelAt');
  assert.ok(row, 'a settings row for cancelAt');
  assert.equal(typeof row.check, 'function');
  assert.match(String(row.check?.('next tuesday')), /ISO/);
  assert.equal(row.check?.('2027-01-15T08:00:00-08:00'), null);
  assert.equal(row.check?.(null), null);
});

test('status echoes cancelAt as an ISO instant, null when unset', () => {
  const at = '2027-01-15T16:00:00.000Z';
  const am = mgr([oauth('c', { cancelAt: at }), oauth('n')]);
  const st = am.getStatus();
  const rows = st.accounts || st;
  const byName = Object.fromEntries(rows.map((/** @type {any} */ r) => [r.name, r]));
  assert.equal(byName.c.cancelAt, at);
  assert.equal(byName.n.cancelAt, null);
});

test('refresh "nearest": a cold seat with a cancellation date burns ahead of a running window', () => {
  const am = mgr([oauth('running'), oauth('cancelled', { cancelAt: iso(10) })], { refresh: 'nearest' });
  const [running, cancelled] = am.accounts;
  week(running, 0.3, 12); week(cancelled, 0.3, 80);
  Object.assign(running.quota, { unified5h: 0.4, unified5hReset: Date.now() + 0.5 * H });
  assert.equal(am._pickBestAvailable(null, OPUS).name, 'cancelled');
  assert.equal(am._pickLeastLoadedEven(null, OPUS).name, 'cancelled');
  assert.equal(am._refreshPreempts(running, OPUS), true);
  assert.equal(am._refreshPreempts(cancelled, OPUS), false);
});

test('refresh "nearest" with no cancelAt: a cold seat still sorts last (unchanged)', () => {
  const am = mgr([oauth('running'), oauth('cold')], { refresh: 'nearest' });
  const [running, cold] = am.accounts;
  week(running, 0.3, 80); week(cold, 0.3, 80);
  Object.assign(running.quota, { unified5h: 0.4, unified5hReset: Date.now() + 0.5 * H });
  assert.equal(am._pickBestAvailable(null, OPUS).name, 'running');
});

test('a cancelAt edit on disk applies on reload, and removing it clears it', async () => {
  const am = mgr([oauth('a'), oauth('b')]);
  const { syncAccountsFromDisk } = await import('../src/sync-accounts.js');
  const at = '2027-01-15T16:00:00.000Z';
  const disk = { accounts: [{ ...oauth('a'), id: am.accounts[0].id }, { ...oauth('b'), id: am.accounts[1].id, cancelAt: at }] };
  const cfg = { accounts: disk.accounts.map((a) => ({ ...a })) };
  await syncAccountsFromDisk(disk, cfg, am);
  assert.equal(am.accounts[1].cancelAt, Date.parse(at));
  const cleared = { accounts: disk.accounts.map((a) => { const rest = { ...a }; delete rest.cancelAt; return rest; }) };
  const cfg2 = { accounts: disk.accounts.map((a) => ({ ...a })) };
  await syncAccountsFromDisk(cleared, cfg2, am);
  assert.equal(am.accounts[1].cancelAt, null);
  assert.equal('cancelAt' in cfg2.accounts[1], false, 'the config entry drops the key too');
});
