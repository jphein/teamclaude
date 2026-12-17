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
function rig({ status = () => block(), claim = () => ({ result: 'reset', resetsLeft: 0, cleared: WEEKLY, cooldownUntil: null }), quota = { unified7d: 0.99 }, usage = {} } = {}) {
  const u = { week: 0.99, five: 0.2, weekReset: Date.now() + 3 * DAY, ...usage };
  const am = new AccountManager([oauth('a@x.org'), oauth('b@x.org')], 0.98);
  for (const a of am.accounts) Object.assign(a.quota, { unified7d: 0.5, unified7dReset: Date.now() + 3 * DAY });
  Object.assign(am.accounts[0].quota, quota);
  am.ensureTokenFresh = async () => {};
  const calls = { status: 0, claim: [], logs: [], persisted: 0 };
  const redeemer = new ClaudeResetRedeemer(am, {
    config: { autoRedeemResets: true }, log: (l) => calls.logs.push(l),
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
  assert.match(src, /resetRulesAfterProbe = \(\) => \{ for \(const a of accountManager\.accounts\) tryResetRule\(a, 0\); \};/);
});
