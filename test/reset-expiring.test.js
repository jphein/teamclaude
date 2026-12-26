// A banked reset held by a seat that is out of rotation (parked at a threshold, or rejected) while the
// rest of the pool still serves: the 'expiring' rule spends its next grant before the grant expires.
// Before it, such a seat got no request (so no work-block start), the probe pass passes idle 0, the
// five-hour rule never spends a weekly-clearing grant, and the pool walk waits for a dry pool, so the
// grant could expire unspent. Nothing reaches the network: every fetch is injected.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as rules from '../src/reset-rules.js';
import * as resets from '../src/claude-resets.js';
import * as seatResets from '../src/seat-resets.js';
import { AccountManager } from '../src/account-manager.js';

const { ruleFor, WORK_BLOCK_IDLE_MS } = rules;
const { parseResetStatus, ClaudeResetRedeemer } = resets;
const H = 3600_000, DAY = 24 * H, MIN = 60_000;
const NOW = Date.parse('2026-12-04T17:00:00Z');
const WEEKLY = ['five_hour', 'seven_day', 'seven_day_overage_included'];
const FIVE = ['five_hour', 'seven_day_overage_included'];
const g = (over = {}) => ({ next: true, usable: true, clearsWeekly: false, clears: FIVE, resetsLeft: 1, endsAt: NOW + 90 * DAY, ...over });
const wk = (over = {}) => g({ clearsWeekly: true, clears: WEEKLY, endsAt: NOW + 2 * H, ...over });
const kept = (...grants) => ({ eligible: true, grants });
const seat = (q) => ({ quota: { unified5h: 0.2, unified5hReset: NOW + 2 * H, unified7d: 0.99, unified7dReset: NOW + 3 * DAY, ...q } });
// What the probe pass passes for a parked seat: idle 0 (index.js), out of rotation.
const probePass = (over = {}) => ({ now: NOW, idleMs: 0, pool5hRemaining: 0.6, fiveHourWall: 0.98, outOfRotation: true, ...over });

// ---------- the rule (pure)
test('parked seat: a next grant expiring within the window is picked on the probe pass (idle 0), weekly under 60% too', () => {
  assert.equal(ruleFor(seat({}), { ...probePass(), kept: kept(wk()) })?.rule, 'expiring', 'weekly parked at its threshold');
  assert.equal(ruleFor(seat({ unified7d: 0.4 }), { ...probePass(), kept: kept(wk({ endsAt: NOW + 30 * MIN })) })?.rule, 'expiring', 'rejected seat, weekly at 40%');
  // the five-hour rule's case it does not cover: a 5h-only grant at the 5-hour wall while the pool has 5-hour room
  assert.equal(ruleFor(seat({ unified5h: 1, unified7d: 0.3 }), { ...probePass(), kept: kept(g({ endsAt: NOW + H })) })?.rule, 'expiring');
});

test('parked seat: the window bounds, and nothing without a stated expiry', () => {
  const W = rules.NEAR_EXPIRY_MS;
  assert.equal(typeof W, 'number');
  assert.equal(ruleFor(seat({}), { ...probePass(), kept: kept(wk({ endsAt: NOW + W })) })?.rule, 'expiring', 'exactly at the window');
  assert.equal(ruleFor(seat({}), { ...probePass(), kept: kept(wk({ endsAt: NOW + W + 1 })) }), null, 'just outside it');
  assert.equal(ruleFor(seat({}), { ...probePass(), kept: kept(wk({ endsAt: null })) }), null, 'no expiry stated');
  assert.equal(ruleFor(seat({}), { ...probePass(), kept: kept(wk({ endsAt: NOW })) }), null, 'already expired');
  assert.equal(ruleFor(seat({}), { ...probePass(), kept: kept(wk({ next: false }), g()) }), null, 'the expiring grant is not the next one');
  assert.equal(ruleFor(seat({}), { ...probePass(), kept: kept(wk({ usable: false })) }), null, 'not usable now');
  assert.equal(ruleFor(seat({}), { ...probePass(), kept: kept(wk({ resetsLeft: 0 })) }), null, 'none left');
  assert.equal(ruleFor(seat({}), { ...probePass(), kept: { ...kept(wk()), eligible: false } }), null, 'ineligible');
});

test('a seat in rotation behaves exactly as before: no expiring rule, the existing rules unchanged', () => {
  const serving = probePass({ outOfRotation: false });
  assert.equal(ruleFor(seat({}), { ...serving, kept: kept(wk()) }), null, 'serving, idle 0: nothing');
  assert.equal(ruleFor(seat({ unified7d: 0.65, unified7dReset: NOW + 7 * DAY }), { ...serving, idleMs: WORK_BLOCK_IDLE_MS, kept: kept(wk()) })?.rule, 'expiry');
  assert.equal(ruleFor(seat({ unified7d: 0.65 }), { now: NOW, idleMs: 0, kept: kept(wk()) }), null, 'no outOfRotation given: off');
  // an existing rule that applies still wins on a parked seat
  assert.equal(ruleFor(seat({ unified7d: 0.65, unified7dReset: NOW + 7 * DAY }), { ...probePass(), idleMs: WORK_BLOCK_IDLE_MS, kept: kept(wk()) })?.rule, 'expiry');
  assert.equal(ruleFor(seat({ unified5h: 1, unified7d: 0.3 }), { ...probePass(), pool5hRemaining: 0.1, kept: kept(g({ endsAt: NOW + H })) })?.rule, 'five-hour');
});

test('out of rotation means a threshold or an upstream rejection, the verdicts a reset clears', () => {
  assert.equal(typeof rules.outOfRotation, 'function');
  assert.equal(rules.outOfRotation('quota'), true);
  assert.equal(rules.outOfRotation('upstream-rejected'), true);
  for (const v of [null, undefined, 'disabled', 'capped', 'spend-capped', 'credential', 'routing', 'exhausted', 'error', 'throttled']) {
    assert.equal(rules.outOfRotation(v), false, String(v));
  }
});

test('near expiry is wide enough that one probe interval, a fleet hold and a seat cooldown cannot skip past it', () => {
  const W = rules.NEAR_EXPIRY_MS;
  const every = seatResets.RESETS_PROBE_EVERY_MS;
  assert.equal(typeof every, 'number');
  // the worst wait on this path: the fleet hold after a spend elsewhere, then a seat cooldown after a
  // decline, then two probe ticks (the probe that sees it and the one after a missed read)
  const wait = resets.SUCCESS_HOLD_MS + Math.max(resets.DECLINED_COOLDOWN_MS, resets.UNKNOWN_HOLD_MS) + 2 * every;
  assert.ok(W >= wait, `NEAR_EXPIRY_MS ${W} must cover ${wait}`);
  assert.ok(W <= 6 * H, 'and stays a last-hours window, not a standing spend');
});

// ---------- the spend (redeemByRule 'expiring')
const oauth = (name, extra = {}) => ({ name, type: 'oauth', accessToken: 't-' + name, refreshToken: 'r', expiresAt: Date.now() + H, orgUuid: 'org-' + name, ...extra });
const grantAt = (id, clears, endsIn) => ({ id, resets_left: 1, clears, usable_now: true, paused: false, ends_at: new Date(Date.now() + endsIn).toISOString() });
const block = (over = {}, grants) => ({
  eligible: true, ineligible_reason: null, at_limit: false, exhausted: [], cooldown_until: null, next_grant_id: 'gr-week',
  grants: grants ?? [grantAt('gr-week', WEEKLY, 2 * H)],
  ...over,
});
function rig({ status = () => block(), claim = () => ({ result: 'reset', resetsLeft: 0, cleared: WEEKLY, cooldownUntil: null }), quota = { unified7d: 0.99 }, usage = {}, threshold = 0.98, now = undefined } = {}) {
  const u = { week: 0.99, five: 0.2, weekReset: Date.now() + 3 * DAY, ...usage };
  const am = new AccountManager([oauth('a@x.org'), oauth('b@x.org')], threshold);
  for (const a of am.accounts) Object.assign(a.quota, { unified7d: 0.5, unified7dReset: Date.now() + 3 * DAY });
  Object.assign(am.accounts[0].quota, quota);
  am.ensureTokenFresh = async () => {};
  const calls = { status: 0, claim: [], logs: [], persisted: 0 };
  const redeemer = new ClaudeResetRedeemer(am, {
    config: { autoRedeemResets: true }, log: (l) => calls.logs.push(l), ...(now ? { now } : {}),
    persist: async () => { calls.persisted++; calls.ruleAtOnDisk = am.accounts[0].quota.claudeResetRuleAt; },
    statusFn: async () => { calls.status++; return { reset: parseResetStatus(status(calls)), usage: { fiveHour: { utilization: u.five }, sevenDay: { utilization: calls.claim.length ? 0 : u.week, resetAt: u.weekReset } } }; },
    claimFn: async (acct, c) => { calls.claim.push([acct.name, c.grantId, c.requestId]); calls.ruleAtAtClaim = acct.quota.claudeResetRuleAt; return claim(); },
  });
  return { am, redeemer, calls };
}

// Clears the 24 h spacing, the fleet hold and the seat cooldown, to reach the replay logic behind them.
function liftLocalGuards(h, acct) {
  acct.quota.claudeResetRuleAt = undefined;
  h.redeemer.heldUntil = 0;
  for (const a of h.am.accounts) a.quota.claudeResetHoldUntil = undefined;
  h.redeemer._stateFor(acct).cooldownUntil = 0;
}

test('the parked seat case end to end: probe pass picks it, the live recheck agrees, the next grant is spent with the reservation on disk first', async () => {
  const { am, redeemer, calls } = rig();
  const acct = am.accounts[0];
  assert.equal(am.unavailableReason(acct, null), 'quota', 'parked at its weekly threshold while b serves');
  assert.equal(am.unavailableReason(am.accounts[1], null), null);
  const pick = ruleFor(acct, { now: Date.now(), kept: seatResets.keepStatus(parseResetStatus(block())), idleMs: 0, pool5hRemaining: 0.6, fiveHourWall: 0.98, outOfRotation: rules.outOfRotation?.(am.unavailableReason(acct, null)) });
  assert.equal(pick?.rule, 'expiring');
  const r = await redeemer.redeemByRule(acct, pick.rule, pick.reason);
  assert.equal(r.redeemed, true, r.reason);
  assert.deepEqual(calls.claim.map(c => c.slice(0, 2)), [['a@x.org', 'gr-week']]);
  assert.equal(calls.persisted >= 1, true);
  assert.ok(Number.isFinite(calls.ruleAtOnDisk), 'the 24 h reservation was written before the claim');
  assert.ok(Number.isFinite(calls.ruleAtAtClaim));
  assert.ok(redeemer.fleetHoldUntil > Date.now(), 'the fleet hold is armed');
  assert.ok(calls.logs.some(l => /rule expiring/.test(l)), 'the log names the rule');
});

test('a rejected seat under 60% weekly: spent (the expiry rule would have declined it)', async () => {
  const h = rig({ quota: { unified7d: 0.4, unifiedStatus: 'rejected', unifiedStatusSeenAt: Date.now() }, usage: { week: 0.4, five: 1 },
    status: () => block({ at_limit: true, exhausted: ['five_hour'], grants: [grantAt('gr-week', WEEKLY, 40 * MIN)] }) });
  assert.equal(h.am.unavailableReason(h.am.accounts[0], null), 'upstream-rejected');
  const r = await h.redeemer.redeemByRule(h.am.accounts[0], 'expiring');
  assert.equal(r.redeemed, true, r.reason);
  const e = rig({ quota: { unified7d: 0.4, unifiedStatus: 'rejected', unifiedStatusSeenAt: Date.now() }, usage: { week: 0.4, five: 1 },
    status: () => block({ at_limit: true, exhausted: ['five_hour'], grants: [grantAt('gr-week', WEEKLY, 40 * MIN)] }) });
  assert.equal((await e.redeemer.redeemByRule(e.am.accounts[0], 'expiry')).reason, 'weekly use is under 60%', 'the existing rule is unchanged');
});

test('expiring: the live read decides, and declines spend nothing', async () => {
  const far = rig({ status: () => block({ grants: [grantAt('gr-week', WEEKLY, rules.NEAR_EXPIRY_MS + 10 * MIN)] }) });
  assert.match((await far.redeemer.redeemByRule(far.am.accounts[0], 'expiring')).reason, /does not expire within/);
  // the expiring grant is not upstream's next one: only next_grant_id may be spent
  const notNext = rig({ status: () => block({ next_grant_id: 'gr-5h', grants: [grantAt('gr-5h', FIVE, 90 * DAY), grantAt('gr-week', WEEKLY, H)] }) });
  assert.match((await notNext.redeemer.redeemByRule(notNext.am.accounts[0], 'expiring')).reason, /does not expire within/);
  // a grant that clears nothing the seat is held on buys nothing: weekly-parked, 5h-only grant, 5h at 20%
  const useless = rig({ status: () => block({ next_grant_id: 'gr-5h', grants: [grantAt('gr-5h', FIVE, H)] }) });
  assert.match((await useless.redeemer.redeemByRule(useless.am.accounts[0], 'expiring')).reason, /clears nothing it is held on/);
  // back in service by the time of the claim (the live week reset, or a reading that came in)
  const back = rig({ quota: { unified7d: 0.5 } });
  assert.match((await back.redeemer.redeemByRule(back.am.accounts[0], 'expiring')).reason, /back in service/);
  assert.equal(back.am.accounts[0].quota.claudeResetRuleAt, undefined, 'the day is given back');
  for (const h of [far, notNext, useless, back]) assert.equal(h.calls.claim.length, 0);
});

test('expiring keeps every guard: switch, 24 h spacing, fleet hold, in-flight lock, cooldown', async () => {
  const off = rig();
  off.redeemer.config = { autoRedeemResets: false };
  assert.match((await off.redeemer.redeemByRule(off.am.accounts[0], 'expiring')).reason, /switched off/);
  const spaced = rig({ quota: { unified7d: 0.99, claudeResetRuleAt: Date.now() - H } });
  assert.match((await spaced.redeemer.redeemByRule(spaced.am.accounts[0], 'expiring')).reason, /in the last 24 h/);
  const held = rig();
  held.redeemer._holdFleet(held.am.accounts[1], Date.now() + H);
  assert.match((await held.redeemer.redeemByRule(held.am.accounts[0], 'expiring')).reason, /holding off/);
  const busy = rig();
  busy.redeemer.inFlight = { promise: new Promise(() => {}), model: null, offer: null };
  assert.match((await busy.redeemer.redeemByRule(busy.am.accounts[0], 'expiring')).reason, /in flight/);
  const cool = rig({ status: () => block({ grants: [grantAt('gr-week', WEEKLY, 10 * H)] }) });
  await cool.redeemer.redeemByRule(cool.am.accounts[0], 'expiring');
  assert.match((await cool.redeemer.redeemByRule(cool.am.accounts[0], 'expiring')).reason, /cooling down/);
  for (const h of [off, spaced, held, busy]) assert.equal(h.calls.status + h.calls.claim.length, 0);
  assert.equal(cool.calls.status, 1);
});

test('expiring: a claim with no verdict replays its own request id, and never mints a second claim once its grant is gone', async () => {
  let answer = { error: 'socket hang up' };
  const h = rig({ claim: () => answer });
  const acct = h.am.accounts[0];
  const first = await h.redeemer.redeemByRule(acct, 'expiring');
  assert.equal(first.maybeSpent, true);
  assert.ok(Number.isFinite(acct.quota.claudeResetRuleAt), 'the day stays reserved');
  // lift the local guards only, to reach the replay logic; the grant is still listed upstream
  const reqId = h.calls.claim[0][2];
  liftLocalGuards(h, acct);
  // the live read still shows the seat parked (the rig's usage reads 0 once any claim was made)
  h.redeemer.statusFn = async () => ({ reset: parseResetStatus(block()), usage: { fiveHour: { utilization: 0.2 }, sevenDay: { utilization: 0.99, resetAt: Date.now() + 3 * DAY } } });
  answer = { result: 'already_used', resetsLeft: 0, cleared: WEEKLY };
  const second = await h.redeemer.redeemByRule(acct, 'expiring');
  assert.equal(second.redeemed, true);
  assert.equal(h.calls.claim[1][2], reqId, 'the same request id, so upstream answers for the first claim');
  // gone from the list after a no-verdict claim: fail closed, no claim
  const gone = rig({ claim: () => ({ error: 'socket hang up' }) });
  const ga = gone.am.accounts[0];
  await gone.redeemer.redeemByRule(ga, 'expiring');
  liftLocalGuards(gone, ga);
  gone.redeemer.statusFn = async () => ({ reset: parseResetStatus(block({ next_grant_id: 'gr-2', grants: [grantAt('gr-2', WEEKLY, H)] })), usage: { fiveHour: { utilization: 0.2 }, sevenDay: { utilization: 0.99, resetAt: Date.now() + 3 * DAY } } });
  const r = await gone.redeemer.redeemByRule(ga, 'expiring');
  assert.equal(r.maybeSpent, true);
  assert.equal(gone.calls.claim.length, 1);
});

// ---------- the wiring (serverCommand cannot be started by a unit test: read it, so a revert is red here)
test('index.js hands each seat its rotation state and probes on the exported interval', () => {
  const src = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  assert.match(src, /outOfRotation: outOfRotation\(accountManager\.unavailableReason\(account, null\)\)/);
  assert.match(src, /setInterval\(probeResetsQuietly, RESETS_PROBE_EVERY_MS\)/);
  assert.match(src, /resetRulesAfterProbe = \(\) => \{ for \(const a of byEarliestExpiry\(accountManager\.accounts, \(a\) => resetsProbe\.byName\.get\(a\.name\)\?\.kept\)\) tryResetRule\(a, 0\); \};/);
});

// ---------- xreview r1 (PR 200)
const grantUntil = (id, clears, endsAt) => ({ id, resets_left: 1, clears, usable_now: true, paused: false, ends_at: new Date(endsAt).toISOString() });

test('r1 #1: a seat whose live read found nothing usable sits out NOTHING_COOLDOWN_MS (6 h), longer than the window: a documented exception, the cooldown is kept', async () => {
  let T = Date.parse('2026-12-04T12:00:00Z');
  let grants = [];
  const h = rig({ now: () => T, status: () => block({ next_grant_id: grants.length ? 'gr-week' : null, grants }) });
  const acct = h.am.accounts[0];
  assert.equal((await h.redeemer.redeemByRule(acct, 'expiring')).reason, 'holds no usable reset');
  assert.equal(typeof resets.NOTHING_COOLDOWN_MS, 'number', 'the cooldown is exported, so the window test can name it');
  assert.ok(resets.NOTHING_COOLDOWN_MS > rules.NEAR_EXPIRY_MS, 'it outlasts the window: the exception the note writes down');
  // a grant turns usable with 1 h left: the cooldown refuses it, with no status read, until it ends
  grants = [grantUntil('gr-week', WEEKLY, T + 2 * H)];
  T += H;
  assert.match((await h.redeemer.redeemByRule(acct, 'expiring')).reason, /cooling down/);
  assert.equal(h.calls.status, 1, 'no live read while cooling down');
  // the grant expires inside the cooldown: lost, as the note says
  T += H;
  assert.match((await h.redeemer.redeemByRule(acct, 'expiring')).reason, /cooling down/);
  assert.equal(h.calls.claim.length, 0);
  // once the cooldown is over, a usable grant inside the window is spent
  T = Date.parse('2026-12-04T12:00:00Z') + resets.NOTHING_COOLDOWN_MS;
  grants = [grantUntil('gr-week', WEEKLY, T + H)];
  assert.equal((await h.redeemer.redeemByRule(acct, 'expiring')).redeemed, true);
});

// Four parked seats, listed in the order that expires LAST first. The probe pass, as index.js runs it:
// every seat in byEarliestExpiry order, each attempt started without waiting for the one before.
function fourParked() {
  const T0 = Date.parse('2026-12-04T12:00:00Z');
  const clock = { T: T0 };
  const ends = { d: T0 + 2.5 * H, c: T0 + 2 * H, b: T0 + 1.5 * H, a: T0 + H };
  const names = ['d', 'c', 'b', 'a'];
  const am = new AccountManager(names.map(n => oauth(`${n}@x.org`)), 0.98);
  for (const a of am.accounts) Object.assign(a.quota, { unified7d: 0.99, unified7dReset: Date.now() + 3 * DAY });
  am.ensureTokenFresh = async () => {};
  const claims = [];
  const blockOf = (n) => block({ next_grant_id: `gr-${n}`, grants: [grantUntil(`gr-${n}`, WEEKLY, ends[n])] });
  const redeemer = new ClaudeResetRedeemer(am, {
    config: { autoRedeemResets: true }, log: () => {}, persist: async () => {}, now: () => clock.T,
    statusFn: async (acct) => ({ reset: parseResetStatus(blockOf(acct.name[0])), usage: { fiveHour: { utilization: 0.2 }, sevenDay: { utilization: 0.99, resetAt: Date.now() + 3 * DAY } } }),
    claimFn: async (acct, c) => { claims.push(c.grantId); return { result: 'reset', resetsLeft: 0, cleared: WEEKLY, cooldownUntil: null }; },
  });
  const kept = new Map(names.map(n => [`${n}@x.org`, seatResets.keepStatus(parseResetStatus(blockOf(n)))]));
  const pass = async () => {
    const order = rules.byEarliestExpiry(am.accounts, (a) => kept.get(a.name));
    const runs = [];
    for (const a of order) {
      const pick = ruleFor(a, { now: clock.T, kept: kept.get(a.name), idleMs: 0, pool5hRemaining: null, fiveHourWall: 0.98, outOfRotation: rules.outOfRotation(am.unavailableReason(a, null)) });
      if (pick) runs.push(redeemer.redeemByRule(a, pick.rule, pick.reason));
    }
    return Promise.all(runs);
  };
  return { clock, T0, am, claims, pass, kept };
}

test('r1 #2: four parked seats: the pass spends the EARLIEST expiry first, not the first in the list', async () => {
  assert.equal(typeof rules.byEarliestExpiry, 'function');
  const f = fourParked();
  assert.deepEqual(rules.byEarliestExpiry(f.am.accounts, (a) => f.kept.get(a.name)).map(a => a.name[0]), ['a', 'b', 'c', 'd']);
  // a seat with no stated expiry (or no reading) goes last, in list order
  const none = [{ name: 'x' }, { name: 'y' }, f.am.accounts[3]];
  assert.deepEqual(rules.byEarliestExpiry(none, (a) => (a.name.length > 1 ? f.kept.get(a.name) : null)).map(a => a.name), ['a@x.org', 'x', 'y']);
  const r = await f.pass();
  assert.deepEqual(f.claims, ['gr-a'], 'one spend per pass (the lock), the seat whose grant expires first');
  assert.equal(r.filter(x => /in flight/.test(x.reason || '')).length, 3, 'the other three are refused by the lock, not spent');
});

test('r1 #2 + r1 #4: repeated passes every 30 min: one spend per fleet hold, earliest first, never a seat twice; the hold renews per spend, so the third seat to expire is lost', async () => {
  const f = fourParked();
  for (let t = 0; t <= 3 * H; t += seatResets.RESETS_PROBE_EVERY_MS) {
    f.clock.T = f.T0 + t;
    await f.pass();
  }
  // T0: a (expires +1 h). T0+1 h, after the hold: b (+1.5 h). T0+2 h: c has just expired; d (+2.5 h).
  assert.deepEqual(f.claims, ['gr-a', 'gr-b', 'gr-d'],
    'four seats entering the window together need three holds (3 h) after the first spend: the claim is per seat, not per fleet');
});

test('r1 #3: a seat whose read stalls cannot hold the probe pass: it times out at the seat budget, the others are read', async () => {
  assert.equal(typeof seatResets.PROBE_SEAT_BUDGET_MS, 'number');
  assert.ok(seatResets.PROBE_SEAT_BUDGET_MS * 10 <= seatResets.RESETS_PROBE_EVERY_MS, 'ten stalled seats still end inside one probe interval');
  for (const stall of ['fetchStatus', 'refresh', 'fetchProfile']) {
    const never = () => new Promise(() => {});
    const seats = [oauth('stuck@x.org'), oauth('fine@x.org')];
    const ok = async () => ({ reset: parseResetStatus(block()), usage: null });
    const probe = new seatResets.ResetsProbe({
      accounts: () => seats,
      seatBudgetMs: 100,
      fetchStatus: (a) => (stall === 'fetchStatus' && a.name === 'stuck@x.org' ? never() : ok()),
      refresh: (a) => (stall === 'refresh' && a.name === 'stuck@x.org' ? never() : Promise.resolve()),
      fetchProfile: (a) => (stall === 'fetchProfile' && a.name === 'stuck@x.org' ? never() : Promise.resolve(null)),
    });
    const first = await within(probe.probe({ force: true }), 5000);
    assert.notEqual(first, 'hung', `${stall}: the pass ended`);
    assert.ok(Number.isFinite(probe.byName.get('fine@x.org')?.okAt), `${stall}: the other seat was read`);
    if (stall !== 'fetchProfile') assert.equal(probe.byName.get('stuck@x.org')?.error, 'timeout', `${stall}: the stalled seat is a timed-out read`);
    else assert.ok(Number.isFinite(probe.byName.get('stuck@x.org')?.okAt), 'a stalled profile read leaves the reset reading standing');
    assert.equal(probe.inFlight, null, `${stall}: nothing is left in flight`);
    assert.notEqual(await within(probe.probe({ force: true }), 5000), 'hung', `${stall}: the next pass is not joined to a stuck one`);
  }
});

/** Settles with 'hung' when `p` has not settled within `ms`. */
function within(p, ms) {
  let timer;
  const hung = new Promise(resolve => { timer = setTimeout(() => resolve('hung'), ms); });
  return Promise.race([p.then(v => ({ value: v }), e => ({ error: e })), hung]).finally(() => clearTimeout(timer));
}

test('r1 #4: a parked seat at a work-block start (idle >= 30 min) still takes expiring when the existing rules do not apply', () => {
  for (const idleMs of [WORK_BLOCK_IDLE_MS, 2 * WORK_BLOCK_IDLE_MS]) {
    assert.equal(ruleFor(seat({ unified7d: 0.4 }), { ...probePass({ idleMs }), kept: kept(wk()) })?.rule, 'expiring', `idle ${idleMs}`);
  }
  assert.equal(ruleFor(seat({ unified7d: 0.4 }), { ...probePass({ idleMs: null }), kept: kept(wk()) })?.rule, 'expiring', 'no idle figure');
});

test('r1 #4: the live check reads the seat\'s own switch threshold, not a fixed 98%', async () => {
  // fleet threshold 90%: a live weekly of 92% holds the seat, though it is under 98%
  const h = rig({ threshold: 0.9, quota: { unified7d: 0.92 }, usage: { week: 0.92 } });
  assert.equal(h.am.unavailableReason(h.am.accounts[0], null), 'quota');
  const r = await h.redeemer.redeemByRule(h.am.accounts[0], 'expiring');
  assert.equal(r.redeemed, true, r.reason);
  // control: the same reading under that threshold clears nothing it is held on (5h at 20%, nothing exhausted)
  const c = rig({ threshold: 0.95, quota: { unified7d: 0.96 }, usage: { week: 0.92 } });
  assert.match((await c.redeemer.redeemByRule(c.am.accounts[0], 'expiring')).reason, /clears nothing it is held on/);
});

test('r1 #4: the live window edge is inclusive: a grant ending exactly NEAR_EXPIRY_MS away is spent, 1 ms later is not', async () => {
  const T = Date.parse('2026-12-04T12:00:00Z');
  const at = rig({ now: () => T, status: () => block({ grants: [grantUntil('gr-week', WEEKLY, T + rules.NEAR_EXPIRY_MS)] }) });
  assert.equal((await at.redeemer.redeemByRule(at.am.accounts[0], 'expiring')).redeemed, true, 'exactly at the edge');
  const past = rig({ now: () => T, status: () => block({ grants: [grantUntil('gr-week', WEEKLY, T + rules.NEAR_EXPIRY_MS + 1)] }) });
  assert.match((await past.redeemer.redeemByRule(past.am.accounts[0], 'expiring')).reason, /does not expire within/);
});

test('r1 #4: a probe-pass attempt and a request-path attempt racing: one live read, one claim, the other refused by the lock', async () => {
  for (const first of ['expiring', 'expiry']) {
    let release = () => {};
    const gate = new Promise(resolve => { release = resolve; });
    const h = rig({ quota: { unified7d: 0.99 } });
    const statusFn = h.redeemer.statusFn;
    const readFor = [];
    h.redeemer.statusFn = async (...a) => { readFor.push(a[0].name); await gate; return statusFn(...a); };
    // b serves at 65% with a week reset past the grant's expiry: the request path's expiry rule fits it
    Object.assign(h.am.accounts[1].quota, { unified7d: 0.65, unified7dReset: Date.now() + 7 * DAY });
    const [x, y] = first === 'expiring'
      ? [h.redeemer.redeemByRule(h.am.accounts[0], 'expiring'), h.redeemer.redeemByRule(h.am.accounts[1], 'expiry')]
      : [h.redeemer.redeemByRule(h.am.accounts[1], 'expiry'), h.redeemer.redeemByRule(h.am.accounts[0], 'expiring')];
    release();
    const [rx, ry] = await Promise.all([x, y]);
    assert.match(ry.reason || '', /in flight/, `${first} first: the second is refused by the lock`);
    assert.deepEqual([...new Set(readFor)], [first === 'expiring' ? 'a@x.org' : 'b@x.org'],
      `${first} first: only the first attempt read live (its read and its re-read after the claim)`);
    assert.ok(h.calls.claim.length <= 1, `${first} first: at most one claim`);
    assert.notEqual(rx.reason, 'another reset attempt is in flight');
  }
});

test('r1 #4: a seat parked at its threshold AND rejected upstream is out of rotation and spent', async () => {
  const h = rig({ quota: { unified7d: 0.99, unifiedStatus: 'rejected', unifiedStatusSeenAt: Date.now() } });
  const verdict = h.am.unavailableReason(h.am.accounts[0], null);
  assert.ok(rules.outOfRotation(verdict), String(verdict));
  const pick = ruleFor(h.am.accounts[0], { now: Date.now(), kept: seatResets.keepStatus(parseResetStatus(block())), idleMs: 0, pool5hRemaining: null, fiveHourWall: 0.98, outOfRotation: rules.outOfRotation(verdict) });
  assert.equal(pick?.rule, 'expiring');
  assert.equal((await h.redeemer.redeemByRule(h.am.accounts[0], pick.rule, pick.reason)).redeemed, true);
});
