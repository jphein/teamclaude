import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { Warmer } from '../src/warmer.js';

// W3w (upstream c046e14, Hardening #29), as the fork takes it:
// - the entitlement cooldown is asked on the account manager's clock, not the warmer's;
// - an account removed or replaced (index -1 after #187) before the warmer's last check is not warmed;
//   a change after that check, while the proxy resolves the pin, is not caught here;
// - every delayed warm-up that ends unsent says so, once, with its reason, its name one bounded line;
// - a config reload with an unchanged schedule leaves it running (reloadSchedule).

function oauth(name, extra = {}) {
  return { name, type: 'oauth', accessToken: 't-' + name.replace(/\W/g, ''), refreshToken: 'r', expiresAt: Date.now() + 3600_000, ...extra };
}

function fakeSpawner(onSpawn = async (/** @type {any} */ _spec) => {}) {
  /** @type {any[]} */
  const calls = [];
  const fn = async (/** @type {any} */ spec) => { calls.push(spec); await onSpawn(spec); return 0; };
  fn.calls = calls;
  return fn;
}
const sentTo = (/** @type {any} */ spawn, /** @type {string} */ name) => spawn.calls.some((/** @type {any} */ c) => c.env.ANTHROPIC_BASE_URL.endsWith('/' + encodeURIComponent(name)) || c.env.ANTHROPIC_BASE_URL.endsWith('/' + name));

const ROLLING = { mode: 'rolling', resetTime: '15:30', timezone: 'Europe/Moscow', anchorResetAt: '2030-09-01T12:30:00.000Z' };

/** A warmer on a rolling slot whose first account resets within two minutes, so the slot's sweep delays it. */
async function deferredNear(names = ['near', 'idle']) {
  const am = new AccountManager(names.map((n) => oauth(n)), 0.98);
  let now = Date.parse('2030-09-01T07:29:00.000Z');
  am.accounts[0].quota.unified5hReset = Date.parse('2030-09-01T07:31:00.001Z');
  const spawn = fakeSpawner();
  /** @type {any[]} */ const timers = [];
  /** @type {any[]} */ const cleared = [];
  /** @type {string[]} */ const logs = [];
  const warmer = new Warmer(am, {
    intervalMs: 0, transport: 'claude', port: 3456, apiKey: 'tc-key', spawnFn: spawn, log: (/** @type {string} */ l) => logs.push(l),
    schedule: { ...ROLLING },
    nowFn: () => now,
    setTimeoutFn: (/** @type {any} */ fn, /** @type {number} */ delay) => { const t = { fn, delay, unref() {} }; timers.push(t); return t; },
    clearTimeoutFn: (/** @type {any} */ t) => { cleared.push(t); },
  });
  warmer.start();
  now = Date.parse('2030-09-01T07:30:00.001Z');
  await timers[0].fn();
  const deferred = timers.find((t) => t.delay === 70_000);
  assert.ok(deferred, 'the near-reset account is delayed until reset + 10s');
  return { am, warmer, spawn, timers, cleared, logs, deferred, setNow: (/** @type {number} */ v) => { now = v; } };
}
const AFTER_RESET = Date.parse('2030-09-01T07:31:10.001Z');
const dropped = (/** @type {string[]} */ logs) => logs.filter((l) => l.includes('Keep-warm dropped the delayed warm-up'));

/** Run `fn` with console.log / console.error silenced (the manager logs removals and cooldowns). */
async function quiet(/** @type {() => Promise<any>|any} */ fn) {
  const l = console.log; const e = console.error;
  console.log = () => {}; console.error = () => {};
  try { return await fn(); } finally { console.log = l; console.error = e; }
}

// ── removed accounts ────────────────────────────────────────────────────────

test('removed: a delayed warm-up of an account removed in-process sends nothing and says "account removed"', async () => {
  const t = await deferredNear();
  const near = t.am.accounts[0];
  await quiet(() => t.am.removeAccount(0));
  assert.notEqual(t.am.accounts[near.index], near, 'the removal leaves it out of the fleet');
  t.setNow(AFTER_RESET);
  await quiet(() => t.deferred.fn());
  assert.equal(sentTo(t.spawn, 'near'), false, 'no warm-up for the removed account');
  assert.deepEqual(dropped(t.logs), ['[TeamClaude] Keep-warm dropped the delayed warm-up of "near" (account removed)']);
});

test('removed: an account removed while a sweep runs is not warmed; one renumbered by an earlier removal still is', async () => {
  const am = new AccountManager([oauth('a'), oauth('b'), oauth('c')], 0.98);
  const b = am.accounts[1];
  const spawn = fakeSpawner(async (spec) => {
    // While "a" is being warmed: "b" goes (TUI delete, MCP remove_account, a sync eviction).
    if (spec.env.ANTHROPIC_BASE_URL.endsWith('/a')) await quiet(() => am.removeAccount(am.accounts.indexOf(b)));
  });
  const warmer = new Warmer(am, { intervalMs: 0, transport: 'claude', port: 3456, apiKey: 'tc-key', spawnFn: spawn, log: () => {} });
  await quiet(() => warmer.warmAll('manual'));
  assert.equal(sentTo(spawn, 'a'), true);
  assert.equal(sentTo(spawn, 'b'), false, 'the removed account is skipped at its turn');
  assert.equal(sentTo(spawn, 'c'), true, 'the account renumbered by the removal is still warmed');
});

test('removed (guard): a delayed warm-up whose account was renumbered by another removal still goes out', async () => {
  // The near-reset account second: delay it, then remove the first one so it is renumbered.
  const t2 = await (async () => {
    const am = new AccountManager([oauth('first'), oauth('near2')], 0.98);
    let now = Date.parse('2030-09-01T07:29:00.000Z');
    am.accounts[1].quota.unified5hReset = Date.parse('2030-09-01T07:31:00.001Z');
    am.accounts[0].quota.unified5hReset = Date.parse('2030-09-01T09:00:00.000Z'); // a live window: not swept
    const spawn = fakeSpawner();
    /** @type {any[]} */ const timers = [];
    /** @type {string[]} */ const logs = [];
    const warmer = new Warmer(am, {
      intervalMs: 0, transport: 'claude', port: 3456, apiKey: 'tc-key', spawnFn: spawn, log: (/** @type {string} */ l) => logs.push(l),
      schedule: { ...ROLLING }, nowFn: () => now,
      setTimeoutFn: (/** @type {any} */ fn, /** @type {number} */ delay) => { const x = { fn, delay, unref() {} }; timers.push(x); return x; },
      clearTimeoutFn: () => {},
    });
    warmer.start();
    now = Date.parse('2030-09-01T07:30:00.001Z');
    await timers[0].fn();
    const deferred = timers.find((x) => x.delay === 70_000);
    assert.ok(deferred);
    await quiet(() => am.removeAccount(0));
    assert.equal(am.accounts[0].name, 'near2', 'renumbered to index 0');
    now = AFTER_RESET;
    await quiet(() => deferred.fn());
    return { spawn, logs };
  })();
  assert.equal(sentTo(t2.spawn, 'near2'), true, 'renumbered, not removed: warmed');
  assert.deepEqual(dropped(t2.logs), []);
});

// ── the manager's clock ─────────────────────────────────────────────────────

test('clock: a warmer clock ahead of the manager\'s neither clears a cooldown rotation still holds nor warms into it', async () => {
  const am = new AccountManager([oauth('a')], 0.98);
  await quiet(() => am.markEntitlementDenied(0, { seconds: 300 })); // 5 minutes, on the manager's clock
  const until = am.accounts[0].entitlementDeniedUntil;
  assert.ok(until > Date.now());
  const spawn = fakeSpawner();
  const warmer = new Warmer(am, { intervalMs: 0, transport: 'claude', port: 3456, apiKey: 'tc-key', spawnFn: spawn, log: () => {},
    nowFn: () => Date.now() + 10 * 60_000 }); // 10 minutes ahead
  await quiet(() => warmer.warmAll('manual'));
  assert.equal(spawn.calls.length, 0, 'no warm-up into the cooldown');
  assert.equal(am.accounts[0].entitlementDeniedUntil, until, 'the cooldown is the manager\'s, still standing');
  assert.equal(warmer._warmSkipReason(am.accounts[0]), 'entitlement cooldown');
});

test('clock: a warmer clock behind the manager\'s warms an account whose cooldown is over on the manager\'s clock', async () => {
  const am = new AccountManager([oauth('a')], 0.98);
  am.accounts[0].entitlementDeniedUntil = Date.now() - 1; // over, on the manager's clock
  const spawn = fakeSpawner();
  const warmer = new Warmer(am, { intervalMs: 0, transport: 'claude', port: 3456, apiKey: 'tc-key', spawnFn: spawn, log: () => {},
    nowFn: () => Date.now() - 10 * 60_000 }); // 10 minutes behind
  await quiet(() => warmer.warmAll('manual'));
  assert.equal(spawn.calls.length, 1, 'warmed: rotation has taken it back');
});

// ── the dropped-warm-up line ────────────────────────────────────────────────

test('dropped: stop, a reconfiguration, the stagger taking over, a cooldown and a missed minute each log one line with the reason', async () => {
  const cases = [
    ['keep-warm stopped', (/** @type {any} */ t) => t.warmer.stop(), false],
    ['keep-warm reconfigured', (/** @type {any} */ t) => t.warmer.rescheduleSchedule({ ...ROLLING, resetTime: '16:30', anchorResetAt: '2030-09-01T13:30:00.000Z' }), false],
    ['the stagger took over window starts', (/** @type {any} */ t) => t.warmer.setSuspendSweeps(true), false],
    ['entitlement cooldown', (/** @type {any} */ t) => quiet(() => t.am.markEntitlementDenied(0, { seconds: 600 })), true],
    ['not sent by 2030-09-01T07:32:10.001Z', (/** @type {any} */ t) => t.setNow(Date.parse('2030-09-01T07:33:00.000Z')), 'late'],
  ];
  for (const [reason, act, fire] of cases) {
    const t = await deferredNear();
    await act(t);
    if (fire === true) t.setNow(AFTER_RESET);
    if (fire) await quiet(() => t.deferred.fn());
    assert.deepEqual(dropped(t.logs), [`[TeamClaude] Keep-warm dropped the delayed warm-up of "near" (${reason})`], String(reason));
    assert.equal(sentTo(t.spawn, 'near'), false, String(reason));
  }
});

test('dropped: the account name in the line is one bounded plain line (a synced, user-set name)', async () => {
  const hostile = 'near\nFORGED [TeamClaude] line\u001b[2J' + 'x'.repeat(200);
  const t = await deferredNear([hostile, 'idle']);
  t.warmer.stop();
  const lines = dropped(t.logs);
  assert.equal(lines.length, 1);
  assert.equal(/[\r\n\u001b]/.test(lines[0]), false, 'no line break or escape');
  const name = /warm-up of "(.*)" \(keep-warm stopped\)$/.exec(lines[0])?.[1] ?? '';
  assert.ok(name.length > 0 && name.length <= 64, `bounded name: ${name.length}`);
  assert.ok(name.startsWith('near'));
});

test('dropped (guard): a delayed warm-up that goes out logs no drop', async () => {
  const t = await deferredNear();
  t.setNow(AFTER_RESET);
  await quiet(() => t.deferred.fn());
  assert.equal(sentTo(t.spawn, 'near'), true);
  assert.deepEqual(dropped(t.logs), []);
});

// ── reloadSchedule ──────────────────────────────────────────────────────────

test('reload: the same schedule leaves it running and the delayed warm-ups alone; a changed field reschedules and drops them', async () => {
  const t = await deferredNear();
  const generation = t.warmer._scheduleGeneration;
  t.warmer.reloadSchedule({ ...ROLLING });
  assert.equal(t.warmer._scheduleGeneration, generation, 'not rescheduled');
  assert.equal(t.cleared.includes(t.deferred), false, 'the delayed warm-up stands');
  assert.deepEqual(dropped(t.logs), []);
  t.setNow(AFTER_RESET);
  await quiet(() => t.deferred.fn());
  assert.equal(sentTo(t.spawn, 'near'), true, 'and still goes out');

  // A rolling schedule changed in its mode (read as daily) or its anchor: rescheduled, the delayed warm-up dropped.
  for (const [field, next] of /** @type {const} */ ([['mode', { ...ROLLING, mode: undefined }], ['anchorResetAt', { ...ROLLING, anchorResetAt: '2030-09-02T12:30:00.000Z' }]])) {
    const u = await deferredNear();
    const g = u.warmer._scheduleGeneration;
    u.warmer.reloadSchedule(next);
    assert.equal(u.warmer._scheduleGeneration, g + 1, `${field}: rescheduled`);
    assert.equal(u.warmer.schedule, next);
    assert.deepEqual(dropped(u.logs), ['[TeamClaude] Keep-warm dropped the delayed warm-up of "near" (keep-warm reconfigured)'], field);
  }
  // A daily schedule changed in its reset time or timezone: rescheduled; the same one (mode spelled null too) is not.
  const DAILY = { resetTime: '15:30', timezone: 'Europe/Moscow' };
  for (const [field, next, moves] of /** @type {const} */ ([
    ['resetTime', { ...DAILY, resetTime: '16:30' }, true], ['timezone', { ...DAILY, timezone: 'Europe/Istanbul' }, true],
    ['nothing', { ...DAILY }, false], ['mode spelled null', { ...DAILY, mode: null }, false]])) {
    const am = new AccountManager([oauth('a')], 0.98);
    const w = new Warmer(am, { intervalMs: 0, transport: 'claude', port: 3456, apiKey: 'tc-key', spawnFn: fakeSpawner(), log: () => {},
      schedule: { ...DAILY }, setTimeoutFn: () => ({ unref() {} }), clearTimeoutFn: () => {} });
    w.start();
    const g = w._scheduleGeneration;
    w.reloadSchedule(next);
    assert.equal(w._scheduleGeneration, moves ? g + 1 : g, field);
    w.stop();
  }
});

test('reload: an invalid schedule throws and the running one stays', async () => {
  const t = await deferredNear();
  const generation = t.warmer._scheduleGeneration;
  assert.throws(() => t.warmer.reloadSchedule({ mode: 'rolling', resetTime: '99:99', timezone: 'Nowhere/Never', anchorResetAt: 'x' }));
  assert.equal(t.warmer._scheduleGeneration, generation);
  assert.deepEqual(t.warmer.schedule, ROLLING);
});

// ── xreview r1 ──────────────────────────────────────────────────────────────

const HOSTILE = 'near\nFORGED [TeamClaude] line\u001b[2J' + 'x'.repeat(200);
/** Every log line that names the hostile account is one plain line with the name bounded. @param {string[]} logs */
function assertHostileSafe(logs, /** @type {RegExp} */ shape) {
  const named = logs.filter((l) => l.includes('near'));
  assert.ok(named.length > 0, 'the account is named');
  for (const line of named) {
    assert.equal(/[\r\n\u001b]/.test(line), false, `one plain line: ${JSON.stringify(line.slice(0, 80))}`);
    assert.equal(line.includes('x'.repeat(65)), false, 'the name is bounded');
  }
  assert.ok(named.some((l) => shape.test(l)), `a line like ${shape}`);
}

test('r1 #2: the delaying line and the drop line both carry a hostile name as one bounded line', async () => {
  const t = await deferredNear([HOSTILE, 'idle']);
  assertHostileSafe(t.logs, /Keep-warm delaying "near FORGED/);
  t.warmer.stop();
  assertHostileSafe(t.logs, /Keep-warm dropped the delayed warm-up of "near FORGED/);
  assert.equal(t.logs.filter((l) => l.includes('Keep-warm delaying')).length, 1);
  assert.equal(dropped(t.logs).length, 1);
});

test('r1 #2: the sweep line names targets, the accounts it leaves and the trigger as bounded lines', async () => {
  const am = new AccountManager([oauth(HOSTILE), oauth(HOSTILE + 'busy')], 0.98);
  am.accounts[1].quota.unified5hReset = Date.now() + 3600_000; // left: window running
  /** @type {string[]} */ const logs = [];
  const warmer = new Warmer(am, { intervalMs: 0, transport: 'claude', port: 3456, apiKey: 'tc-key', spawnFn: fakeSpawner(), log: (/** @type {string} */ l) => logs.push(l) });
  await quiet(() => warmer.warmAll(`exhaustion:${HOSTILE}`));
  assertHostileSafe(logs, /Keep-warm \(exhaustion:near FORGED.*\): warming "near FORGED.*; leaving "near FORGED/);
});

test('r1 #3: a delayed warm-up whose refresh is rejected logs its drop and sends nothing', async () => {
  const t = await deferredNear();
  // A rejected refresh: ensureTokenFresh puts the account in error and returns (it never rethrows).
  t.am.ensureTokenFresh = /** @type {any} */ (async (/** @type {number} */ i) => { t.am.accounts[i].status = 'error'; });
  t.setNow(AFTER_RESET);
  await quiet(() => t.deferred.fn());
  assert.equal(sentTo(t.spawn, 'near'), false);
  assert.equal(t.warmer.accountStatus.get('near')?.status, 'error', 'the failure is recorded');
  assert.deepEqual(dropped(t.logs), ['[TeamClaude] Keep-warm dropped the delayed warm-up of "near" (no longer eligible)']);
});

test('r1 #3: a delayed warm-up whose spawn spec cannot be built logs its drop', async () => {
  const t = await deferredNear();
  t.warmer._spawnSpec = () => { throw new Error('no claude binary'); };
  t.setNow(AFTER_RESET);
  await quiet(() => t.deferred.fn());
  assert.equal(sentTo(t.spawn, 'near'), false);
  assert.deepEqual(dropped(t.logs), ['[TeamClaude] Keep-warm dropped the delayed warm-up of "near" (failed before sending; see its keep-warm status)']);
});

test('r1 #3 (guard): a delayed warm-up sent and failed (exit 1) is not a drop', async () => {
  const t = await deferredNear();
  t.warmer.spawnFn = async (/** @type {any} */ spec) => { t.spawn.calls.push(spec); return 1; };
  t.setNow(AFTER_RESET);
  await quiet(() => t.deferred.fn());
  assert.equal(sentTo(t.spawn, 'near'), true);
  assert.deepEqual(dropped(t.logs), []);
});

test('r1 #4: AccountManager.isEntitlementDenied answers on its own clock, whatever a caller passes', async () => {
  const am = new AccountManager([oauth('a')], 0.98);
  await quiet(() => am.markEntitlementDenied(0, { seconds: 300 }));
  const until = am.accounts[0].entitlementDeniedUntil;
  // A caller clock 10 minutes ahead: still denied, and the cooldown is not cleared by the read.
  assert.equal(await quiet(() => /** @type {any} */ (am).isEntitlementDenied(0, Date.now() + 10 * 60_000)), true);
  assert.equal(am.accounts[0].entitlementDeniedUntil, until);
  // Over on the manager's clock, a caller clock 10 minutes behind: not denied.
  am.accounts[0].entitlementDeniedUntil = Date.now() - 1;
  assert.equal(await quiet(() => /** @type {any} */ (am).isEntitlementDenied(0, Date.now() - 10 * 60_000)), false);
});

// #5: the account changes while its own token refresh is pending, the last await
// before the transport. The warmer's check after the refresh must stand down.
const DURING_REFRESH = /** @type {const} */ ([
  ['removed', (/** @type {any} */ am) => am.removeAccount(0)],
  ['replaced in its slot', (/** @type {any} */ am) => { am.accounts[0] = { ...am.accounts[0] }; }],
  ['disabled', (/** @type {any} */ am) => am.setDisabled(0, true)],
  ['weekly-barred', (/** @type {any} */ am) => { const a = am.accounts[0]; am.weekBarred = (/** @type {any} */ x) => x === a; }],
  ['entitlement-denied', (/** @type {any} */ am) => am.markEntitlementDenied(0, { seconds: 600 })],
  ['a 5h window started', (/** @type {any} */ am) => { am.accounts[0].quota.unified5hReset = Date.now() + 3600_000; }],
  ['nothing (guard)', () => {}],
]);
for (const [what, mutate] of DURING_REFRESH) {
  test(`r1 #5: an account ${what} while its token refresh is pending ${what.startsWith('nothing') ? 'is warmed' : 'is not warmed'}`, async () => {
    const am = new AccountManager([oauth('a')], 0.98);
    const spawn = fakeSpawner();
    /** @type {(v?: unknown) => void} */ let release = () => {};
    /** @type {(v?: unknown) => void} */ let entered = () => {};
    const inRefresh = new Promise((r) => { entered = r; });
    am.ensureTokenFresh = /** @type {any} */ (() => { entered(); return new Promise((r) => { release = r; }); });
    const warmer = new Warmer(am, { intervalMs: 0, transport: 'claude', port: 3456, apiKey: 'tc-key', spawnFn: spawn, log: () => {} });
    const sweep = quiet(() => warmer.warmAll('manual'));
    await inRefresh;
    await quiet(() => mutate(am));
    release();
    await sweep;
    assert.equal(spawn.calls.length, what.startsWith('nothing') ? 1 : 0, what);
  });
}
