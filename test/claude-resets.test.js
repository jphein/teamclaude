import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { createDefaultConfig } from '../src/config.js';
import { parseResetStatus, claimableGrant, claimClaudeReset, fetchClaudeResetStatus, blockedUntil, ClaudeResetRedeemer, NOTHING_REUSE_MS } from '../src/claude-resets.js';

// Banked Claude usage-limit resets. Nothing here reaches the network: the claim
// spends a real reset on a real account, so every test injects its own fetch.

const H = 3600_000, DAY = 24 * H;
const oauth = (name, extra = {}) => ({ name, type: 'oauth', accessToken: 't-' + name, refreshToken: 'r', expiresAt: Date.now() + H, orgUuid: 'org-' + name, ...extra });
const ARMED = { autoRedeemResets: true };
// The pool walk needs the refused request's model (no model, no automatic spend). The fixtures hold
// every account at its Fable limit, so a Fable request is what they refuse.
const FABLE = { model: 'claude-fable-5-1' };

/** The cedar_ember block of an account at its Fable limit holding one reset. */
function block(extra = {}, grant = {}) {
  return {
    eligible: true, ineligible_reason: null, at_limit: true, exhausted: ['seven_day_overage_included'],
    next_grant_id: 'opus55-launch-promax-20260921', cooldown_until: null,
    grants: [{ id: 'opus55-launch-promax-20260921', label: 'x', resets_total: 1, resets_left: 1,
      clears: ['five_hour', 'seven_day', 'seven_day_overage_included'], usable_now: true, paused: false,
      use_requires_limit: false, ends_at: new Date(Date.now() + 12 * DAY).toISOString(), ...grant }],
    ...extra,
  };
}

function fableSpent(account, resetIn) {
  Object.assign(account.quota, { unified5h: 0.1, unified7d: 0.5, unified7dFable: 1, unified7dFableReset: Date.now() + resetIn });
  return account;
}

function harness({ accounts = [oauth('a')], status = () => block(), claim = () => ({ result: 'reset', reason: null, resetsLeft: 0, cleared: ['five_hour', 'seven_day', 'seven_day_overage_included'], cooldownUntil: null }), config = { ...ARMED } } = {}) {
  const am = new AccountManager(accounts, 0.98);
  am.accounts.forEach((a, i) => fableSpent(a, (i + 1) * DAY));
  const calls = { status: 0, claim: [], keys: [], landed: [] };
  const redeemer = new ClaudeResetRedeemer(am, {
    config, log: () => {},
    // A fresh read says what the proxy holds (heldUsage), and 0 everywhere once a reset was claimed on it.
    statusFn: async (account) => { calls.status++; const b = status(account, calls); return { reset: parseResetStatus(b), usage: calls.landed.includes(account.name) ? { fiveHour: { utilization: 0 }, sevenDay: { utilization: 0 }, sevenDayFable: { utilization: 0 } } : heldUsage(account) }; },
    claimFn: async (account, c) => { calls.claim.push(account.name); calls.keys.push(c.requestId); const out = claim(calls.claim.length, c); if (out?.result === 'reset' || out?.result === 'already_used') calls.landed.push(account.name); return out; },
  });
  am.ensureTokenFresh = async () => {};
  return { am, redeemer, calls };
}

// ── parsing ─────────────────────────────────────────────────────────────────

test('the block parses, and only next_grant_id is claimable', () => {
  const s = parseResetStatus(block());
  assert.equal(s.eligible, true); assert.equal(s.atLimit, true);
  assert.deepEqual(s.exhausted, ['seven_day_overage_included']);
  assert.equal(claimableGrant(s).id, 'opus55-launch-promax-20260921');
  assert.equal(claimableGrant(parseResetStatus(block({ next_grant_id: null }))), null);
  assert.equal(claimableGrant(parseResetStatus(block({ next_grant_id: 'someone-else' }))), null, 'a next id naming no listed grant is not trusted');
  for (const g of [{ resets_left: 0 }, { usable_now: false }, { paused: true }, { ends_at: new Date(Date.now() - 1000).toISOString() }]) {
    assert.equal(claimableGrant(parseResetStatus(block({}, g))), null, JSON.stringify(g));
  }
  assert.equal(parseResetStatus(null), null);
  assert.equal(parseResetStatus({ eligible: 'yes' }), null);
});

test('the claim posts the org-scoped body Claude Code sends, and reads the verdict from the body', async () => {
  let seen;
  const r = await claimClaudeReset({ credential: 'tok', orgUuid: 'org-1' }, { grantId: 'g_1', requestId: 'req-1' }, {
    fetchImpl: async (url, opts) => { seen = { url, opts }; return { ok: true, json: async () => ({ result: 'reset', resets_left: 0, cleared: ['five_hour'], cooldown_until: '2026-10-10T09:08:22+00:00' }) }; },
  });
  assert.equal(seen.url, 'https://api.anthropic.com/api/organizations/org-1/reset_rate_limits');
  assert.equal(seen.opts.method, 'POST');
  assert.deepEqual(JSON.parse(seen.opts.body), { program: 'cedar_ember', grant_id: 'g_1', request_id: 'req-1' });
  assert.equal(seen.opts.headers.Authorization, 'Bearer tok');
  assert.equal(r.result, 'reset'); assert.deepEqual(r.cleared, ['five_hour']);
  const bad = await claimClaudeReset({ credential: 'tok', orgUuid: 'org-1' }, { grantId: 'g_1', requestId: 'r' }, { fetchImpl: async () => ({ ok: false, status: 502 }) });
  assert.deepEqual(bad, { error: 'HTTP 502', status: 502 });
  assert.match((await claimClaudeReset({ credential: 'tok' }, { grantId: 'g', requestId: 'r' })).error, /identity/);
  assert.match((await claimClaudeReset({ credential: 'tok', orgUuid: 'o' }, { grantId: 'BAD ID', requestId: 'r' })).error, /malformed/);
});

// ── the pool-dry policy ─────────────────────────────────────────────────────

test('off by default: a config that never mentions the switch spends nothing', async () => {
  assert.equal(createDefaultConfig().autoRedeemResets, false);
  const { am, redeemer, calls } = harness({ config: createDefaultConfig() });
  const r = await redeemer.maybeRedeemForPool(am.accounts, FABLE);
  assert.equal(r.redeemed, false); assert.match(r.reason, /switched off/);
  assert.equal(calls.status + calls.claim.length, 0);
});

test('the switch is read live off the shared config: switching it off stops the next refusal', async () => {
  const config = { autoRedeemResets: true };
  const { am, redeemer, calls } = harness({ config, accounts: [oauth('a'), oauth('b')] });
  config.autoRedeemResets = false;
  assert.equal((await redeemer.maybeRedeemForPool(am.accounts, FABLE)).redeemed, false);
  assert.equal(calls.claim.length, 0);
});

test('armed: one reset is spent on the account that would otherwise wait longest, and the account is re-read', async () => {
  const { am, redeemer, calls } = harness({ accounts: [oauth('soon'), oauth('late'), oauth('mid')] });
  // fableSpent gives index 0 a 1-day wait, index 1 two days, index 2 three days.
  const r = await redeemer.maybeRedeemForPool(am.accounts, FABLE);
  assert.equal(r.redeemed, true);
  assert.deepEqual(calls.claim, ['mid']);
  assert.equal(am.accounts[2].quota.unified7dFable, 0, 'the quota was re-applied from the fresh read');
  assert.ok(blockedUntil(am.accounts[0]) > 0);
});

test('one dry pool costs one reset: a second refusal right after holds off', async () => {
  const { am, redeemer, calls } = harness({ accounts: [oauth('a'), oauth('b')] });
  assert.equal((await redeemer.maybeRedeemForPool(am.accounts, FABLE)).redeemed, true);
  const again = await redeemer.maybeRedeemForPool(am.accounts, FABLE);
  assert.equal(again.redeemed, false); assert.match(again.reason, /holding off/);
  assert.equal(calls.claim.length, 1);
});

test('concurrent refusals share one attempt', async () => {
  const { am, redeemer, calls } = harness({ accounts: [oauth('a'), oauth('b')] });
  const [x, y] = await Promise.all([redeemer.maybeRedeemForPool(am.accounts, FABLE), redeemer.maybeRedeemForPool(am.accounts, FABLE)]);
  assert.equal(x.redeemed && y.redeemed, true);
  assert.equal(calls.claim.length, 1);
});

test('nothing is spent where the reset would not return the account to service', async () => {
  const { am, redeemer, calls } = harness({ status: () => block({ exhausted: ['seven_day_overage_included', 'seven_day_sonnet'] }) });
  const r = await redeemer.maybeRedeemForPool(am.accounts, FABLE);
  assert.equal(r.redeemed, false); assert.match(r.reason, /does not clear seven_day_sonnet/);
  assert.equal(calls.claim.length, 0);
});

test('an account not actually at a limit, or holding nothing, or ineligible, is passed over', async () => {
  for (const b of [block({ at_limit: false, exhausted: [] }), block({}, { resets_left: 0 }), block({ eligible: false, ineligible_reason: 'tier' })]) {
    const { am, redeemer, calls } = harness({ status: () => b });
    assert.equal((await redeemer.maybeRedeemForPool(am.accounts, FABLE)).redeemed, false, JSON.stringify(b).slice(0, 80));
    assert.equal(calls.claim.length, 0);
  }
});

test('an account exempted, disabled, without an org id, or reading zero held resets is never asked', async () => {
  const { am, redeemer, calls } = harness({ accounts: [oauth('ex', { autoRedeemReset: false }), oauth('off', { disabled: true }), oauth('noorg', { orgUuid: null }), oauth('zero')] });
  am.accounts[3].quota.resetCredits = { available: 0, applicable: 0, seenAt: Date.now() };
  assert.equal((await redeemer.maybeRedeemForPool(am.accounts, FABLE)).redeemed, false);
  assert.equal(calls.claim.length, 0);
  // W3r: none is walked for a reset, but the three that could still serve a request are read once, to
  // show the pool is dry before anything is spent; the disabled one cannot serve, so it is not read.
  assert.equal(calls.status, 3);
});

test('upstream declining spends nothing and moves on to the next account', async () => {
  const { am, redeemer, calls } = harness({ accounts: [oauth('a'), oauth('b')], claim: n => (n === 1 ? { result: 'not_limited', reason: null, resetsLeft: 1, cleared: [] } : { result: 'reset', resetsLeft: 0, cleared: ['seven_day_overage_included'] }) });
  const r = await redeemer.maybeRedeemForPool(am.accounts, FABLE);
  assert.equal(r.redeemed, true);
  assert.equal(calls.claim.length, 2);
});

test('no verdict: the fleet holds, and the next attempt replays the SAME request id', async () => {
  let fail = true;
  let clock = Date.now();
  const { am, redeemer, calls } = harness({ claim: () => (fail ? { error: 'socket hang up' } : { result: 'already_used', resetsLeft: 0, cleared: ['seven_day_overage_included'] }) });
  redeemer.now = () => clock;
  const first = await redeemer.maybeRedeemForPool(am.accounts, FABLE);
  assert.equal(first.redeemed, false); assert.match(first.reason, /may still have gone through/);
  assert.match((await redeemer.maybeRedeemForPool(am.accounts, FABLE)).reason, /holding off/);
  fail = false;
  clock += 31 * 60 * 1000;
  const later = await redeemer.maybeRedeemForPool(am.accounts, FABLE);
  assert.equal(later.redeemed, true, 'already_used for our own key means it went through');
  assert.equal(calls.keys.length, 2);
  assert.equal(calls.keys[0], calls.keys[1]);
});

test('no verdict on one account: no sibling is spent in the same refusal', async () => {
  const { am, redeemer, calls } = harness({ accounts: [oauth('a'), oauth('b')], claim: () => ({ error: 'socket hang up' }) });
  await redeemer.maybeRedeemForPool(am.accounts, FABLE);
  assert.equal(calls.claim.length, 1);
});

test('a 5-hour wall alone is never worth a grant', async () => {
  const { am, redeemer, calls } = harness({ status: () => block({ exhausted: ['five_hour'] }) });
  const r = await redeemer.maybeRedeemForPool(am.accounts, FABLE);
  assert.equal(r.redeemed, false); assert.match(r.reason, /no weekly limit/);
  assert.equal(calls.claim.length, 0);
});

test('a cooldown upstream already reports is honoured without a claim', async () => {
  const until = Date.now() + H;
  const { am, redeemer, calls } = harness({ status: () => block({ cooldown_until: new Date(until).toISOString() }) });
  const r = await redeemer.maybeRedeemForPool(am.accounts, FABLE);
  assert.equal(r.redeemed, false); assert.match(r.reason, /cooldown/);
  assert.equal(calls.claim.length, 0);
});

test('a reset that landed also lifts a stored upstream rejection', async () => {
  const { am, redeemer } = harness();
  Object.assign(am.accounts[0].quota, { unifiedStatus: 'rejected', unifiedStatusSeenAt: Date.now() });
  assert.equal((await redeemer.maybeRedeemForPool(am.accounts, FABLE)).redeemed, true);
  assert.equal(am.accounts[0].quota.unifiedStatus, null);
});

test('the fleet hold is saved with the quota state, so a restart does not lift it', async () => {
  const { am, redeemer } = harness({ accounts: [oauth('a'), oauth('b')], claim: () => ({ error: 'socket hang up' }) });
  await redeemer.maybeRedeemForPool(am.accounts, FABLE);
  const saved = am.exportQuotaState();
  // A fresh process: new manager, new redeemer, nothing held in memory.
  const { am: am2, redeemer: r2, calls } = harness({ accounts: [oauth('a'), oauth('b')] });
  am2.restoreQuotaState(saved);
  const r = await r2.maybeRedeemForPool(am2.accounts, FABLE);
  assert.equal(r.redeemed, false); assert.match(r.reason, /holding off/);
  assert.equal(calls.claim.length, 0);
});

test('a Codex row or a third-party backend is never a Claude candidate', async () => {
  const { am, redeemer, calls } = harness({ accounts: [oauth('cx', { provider: 'codex', accountId: 'x' }), oauth('nano', { upstream: 'https://api.nano-gpt.com/api' })] });
  assert.equal((await redeemer.maybeRedeemForPool(am.accounts, FABLE)).redeemed, false);
  assert.equal(calls.status + calls.claim.length, 0);
});

// ── through the proxy ───────────────────────────────────────────────────────

async function oneRefusedClaudeRequest({ onRedeem }) {
  let hits = 0;
  const upstream = http.createServer((_req, res) => { hits++; res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); });
  const port = await new Promise(r => upstream.listen(0, '127.0.0.1', () => r(upstream.address().port)));
  const am = new AccountManager([oauth('a'), oauth('b')], 0.98);
  for (const a of am.accounts) fableSpent(a, 3 * DAY);
  am._nextProbeAt = Date.now() + H;
  const asked = [];
  const hooks = onRedeem ? { redeemClaudeResetForPool: async (cands) => {
    asked.push(cands.map(a => a.name));
    const redeemed = await onRedeem();
    if (redeemed) Object.assign(cands[0].quota, { unified7dFable: 0, unified7d: 0 });
    return { redeemed, reason: 'test' };
  } } : {};
  const proxy = createProxyServer(am, { proxy: { apiKey: 'k' }, upstream: `http://127.0.0.1:${port}` }, hooks);
  const pport = await new Promise(r => proxy.listen(0, '127.0.0.1', () => r(proxy.address().port)));
  try {
    const res = await fetch(`http://127.0.0.1:${pport}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'claude-fable-5-1', max_tokens: 1, messages: [] }) });
    await res.text();
    return { status: res.status, hits, asked };
  } finally { proxy.close(); upstream.close(); }
}

test('a dry Claude pool asks the Claude redeemer, and serves the request when one was redeemed', async () => {
  const r = await oneRefusedClaudeRequest({ onRedeem: async () => true });
  assert.deepEqual(r.asked, [['a', 'b']]);
  assert.equal(r.status, 200);
  assert.equal(r.hits, 1);
});

test('a declined redemption leaves the refusal exactly as it was', async () => {
  const r = await oneRefusedClaudeRequest({ onRedeem: async () => false });
  assert.equal(r.asked.length, 1);
  assert.notEqual(r.status, 200);
  assert.equal(r.hits, 0);
});

test('without the hook nothing changes', async () => {
  const r = await oneRefusedClaudeRequest({});
  assert.notEqual(r.status, 200);
  assert.equal(r.hits, 0);
});

// ── the operator's single-seat spend (`teamclaude resets redeem <seat>`) ─────

test('redeemNamed spends exactly the named seat, with the auto switch OFF, and reports weekly before/after', async () => {
  const { am, redeemer, calls } = harness({ accounts: [oauth('a@x.org'), oauth('b@x.org'), oauth('c@x.org')], config: {} });
  // The fresh reads, not the cached quota (0.5): 100% just before the claim, 0% on the re-read after it.
  const reads = [1, 0];
  const inner = redeemer.statusFn;
  redeemer.statusFn = async (/** @type {any} */ a, /** @type {any} */ o) => { const r = await inner(a, o); return { ...r, usage: { ...r.usage, sevenDay: { utilization: reads.shift() } } }; };
  const r = await redeemer.redeemNamed('b');
  assert.equal(r.redeemed, true);
  assert.deepEqual(calls.claim, ['b@x.org'], 'only the named seat; never the one that would wait longest (c)');
  assert.equal(r.reason, 'the operator asked for this seat');
  assert.equal(r.weeklyBefore, 1, 'measured by the status read just ahead of the claim');
  assert.equal(r.weeklyAfter, 0, 'measured by the re-read after the spend');
  assert.equal(am.accounts[1].quota.unified7dFable, 0);
});

test('redeemNamed: a failed re-read after the spend reports the after value as unknown, never the cached one', async () => {
  const { redeemer } = harness({ accounts: [oauth('a@x.org')], config: {} });
  let n = 0;
  const inner = redeemer.statusFn;
  redeemer.statusFn = async (/** @type {any} */ a, /** @type {any} */ o) => (++n === 1 ? inner(a, o) : { error: 'HTTP 503' });
  const r = await redeemer.redeemNamed('a');
  assert.equal(r.redeemed, true);
  assert.equal(r.weeklyAfter, null);
});

test('an unread claim whose grant is no longer listed fails closed: no second spend on a fresh grant', async () => {
  let fail = true;
  let clock = Date.now();
  let listA = true;
  const one = block().grants[0];
  const grants = [];
  const { redeemer } = harness({ accounts: [oauth('a@x.org')], config: {},
    status: () => (listA ? block({ next_grant_id: 'grant-a' }, { id: 'grant-a' }) : { ...block({ next_grant_id: 'grant-b' }), grants: [{ ...one, id: 'grant-b' }] }),
    claim: (_n, c) => { grants.push(c.grantId); return fail ? { error: 'socket hang up' } : { result: 'reset', resetsLeft: 0, cleared: ['seven_day'] }; } });
  redeemer.now = () => clock;
  assert.equal((await redeemer.redeemNamed('a')).maybeSpent, true);
  fail = false; listA = false;
  clock += 31 * 60 * 1000;
  for (const dryRun of [true, false]) {
    const r = await redeemer.redeemNamed('a', { dryRun });
    assert.equal(r.redeemed, false);
    assert.equal(r.maybeSpent, true);
    assert.match(r.reason, /no longer listed/);
  }
  assert.deepEqual(grants, ['grant-a'], 'grant-b was never claimed');
});

test('redeemNamed: an unknown, ambiguous, empty or non-string seat spends nothing', async () => {
  const { redeemer, calls } = harness({ accounts: [oauth('a@x.org'), oauth('a@y.org'), oauth('b@x.org')], config: {} });
  for (const seat of ['a', 'zz', '', undefined, 7, 'x'.repeat(200)]) {
    const r = await redeemer.redeemNamed(seat);
    assert.equal(r.redeemed, false, String(seat));
  }
  assert.equal((await redeemer.redeemNamed('a')).reason, 'no single seat by that name');
  assert.equal(calls.claim.length, 0);
  assert.equal(calls.status, 0, 'not even a status read');
  assert.equal((await redeemer.redeemNamed('a@y.org')).redeemed, true, 'the full name picks one of the two');
  assert.deepEqual(calls.claim, ['a@y.org']);
});

test('redeemNamed dry run: every check, a status read, no claim, and no cooldown left behind', async () => {
  let atLimit = false;
  const { am, redeemer, calls } = harness({ accounts: [oauth('a@x.org')], config: {}, status: () => block({ at_limit: atLimit }) });
  const no = await redeemer.redeemNamed('a', { dryRun: true });
  assert.equal(no.redeemed, false);
  assert.equal(no.wouldRedeem, undefined);
  assert.equal(no.reason, 'not at a usage limit');
  assert.equal(redeemer._stateFor(am.accounts[0]).cooldownUntil, 0, 'a dry run never cools the seat down');
  atLimit = true;
  const yes = await redeemer.redeemNamed('a', { dryRun: true });
  assert.equal(yes.wouldRedeem, true);
  assert.equal(yes.redeemed, false);
  assert.match(yes.reason, /^would redeem: at seven_day_overage_included, its reset clears five_hour, seven_day, seven_day_overage_included$/);
  assert.equal(calls.claim.length, 0);
  assert.equal(calls.status, 2);
  assert.equal(redeemer.fleetHoldUntil, 0, 'no fleet hold from a dry run');
  assert.equal((await redeemer.redeemNamed('a')).redeemed, true, 'and the real spend right after is not held off');
});

test('redeemNamed honours the fleet hold, the in-flight lock, and every pool-path refusal', async () => {
  const { am, redeemer, calls } = harness({ accounts: [oauth('a@x.org'), oauth('b@x.org')], config: {} });
  assert.equal((await redeemer.redeemNamed('a')).redeemed, true);
  const held = await redeemer.redeemNamed('b');
  assert.equal(held.redeemed, false);
  assert.equal(held.reason, 'holding off after a recent Claude reset attempt');
  assert.deepEqual(calls.claim, ['a@x.org']);

  const two = harness({ accounts: [oauth('a@x.org'), oauth('b@x.org')], config: {} });
  const [first, second] = await Promise.all([two.redeemer.redeemNamed('a'), two.redeemer.redeemNamed('b')]);
  assert.equal(first.redeemed, true);
  assert.equal(second.reason, 'another reset attempt is in flight');
  assert.deepEqual(two.calls.claim, ['a@x.org']);

  const weekly = harness({ accounts: [oauth('a@x.org')], config: {}, status: () => block({ exhausted: ['seven_day'] }, { clears: ['five_hour', 'seven_day_overage_included'] }) });
  assert.equal((await weekly.redeemer.redeemNamed('a')).reason, 'its reset does not clear seven_day');
  const fiveHour = harness({ accounts: [oauth('a@x.org')], config: {}, status: () => block({ exhausted: ['five_hour'] }) });
  assert.equal((await fiveHour.redeemer.redeemNamed('a')).reason, 'no weekly limit is exhausted');
  assert.equal(weekly.calls.claim.length + fiveHour.calls.claim.length, 0);

  const off = harness({ accounts: [oauth('a@x.org', { disabled: true }), oauth('b@x.org', { orgUuid: undefined }), { name: 'k@x.org', type: 'apikey', apiKey: 'sk-test' }], config: {} });
  assert.equal((await off.redeemer.redeemNamed('a')).reason, 'the seat is disabled');
  assert.equal((await off.redeemer.redeemNamed('b')).reason, 'not a Claude subscription seat');
  assert.equal((await off.redeemer.redeemNamed('k')).reason, 'not a Claude subscription seat');
  assert.equal(off.calls.claim.length, 0);
  void am;
});

test('POST /teamclaude/resets/redeem: shared key only, one named seat, dryRun passed through; client keys refused', async () => {
  const am = new AccountManager([{ name: 'a', type: 'oauth', accessToken: 'token' }], 0.98);
  const seen = [];
  // trustLoopback off, as on the VM: the test's loopback caller is then just a caller with a key.
  const proxy = createProxyServer(am, { proxy: { apiKey: 'tc-test', trustLoopback: false, clientKeys: [{ name: 'lane', key: 'lane-key' }] }, upstream: 'http://127.0.0.1:9' }, {
    redeemSeatReset: async (/** @type {any} */ o) => { seen.push({ seat: o.seat, dryRun: o.dryRun }); return { redeemed: false, wouldRedeem: true, account: o.seat, reason: 'would redeem' }; },
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  const port = proxy.address().port;
  const post = (body, key = 'tc-test', raw) => fetch(`http://127.0.0.1:${port}/teamclaude/resets/redeem`, {
    method: 'POST', headers: { 'x-api-key': key, 'content-type': 'application/json' }, body: raw ?? JSON.stringify(body),
  });
  try {
    const ok = await post({ seat: 'claude2', dryRun: true });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).wouldRedeem, true);
    assert.equal((await post({ seat: 'claude2' })).status, 200);
    assert.deepEqual(seen, [{ seat: 'claude2', dryRun: true }, { seat: 'claude2', dryRun: false }]);
    assert.equal((await post({ seat: 'claude2' }, 'lane-key')).status, 403, 'a client key never spends');
    assert.equal((await post({ seat: 'claude2' }, 'wrong')).status, 401);
    for (const bad of [{}, { seat: '' }, { seat: 7 }, { seat: ['a'] }, { seat: 'a', dryRun: 'yes' }, { seat: 'x'.repeat(129) }]) {
      assert.equal((await post(bad)).status, 400, JSON.stringify(bad));
    }
    assert.equal((await post(null, 'tc-test', '{not json')).status, 400);
    const page = await fetch(`http://127.0.0.1:${port}/teamclaude/resets/redeem`, { method: 'POST', headers: { 'x-api-key': 'tc-test', origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' }, body: '{"seat":"claude2"}' });
    assert.equal(page.status, 403, 'never from a web page');
    assert.equal(seen.length, 2, 'only the two shared-key calls reached the hook');
  } finally { proxy.close(); }
});

// ── xreview round 1 (redeem verb) ───────────────────────────────────────────

test('a 2xx with no known verdict is no verdict: maybeSpent, the fleet holds, the key is kept for a replay', async () => {
  let answer = { result: null };
  let clock = Date.now();
  const { am, redeemer, calls } = harness({ accounts: [oauth('a@x.org'), oauth('b@x.org')], config: {}, claim: () => answer });
  redeemer.now = () => clock;
  for (const odd of [{ result: null }, { result: 'spent_maybe' }, {}]) {
    answer = odd;
    clock += 31 * 60 * 1000;
    const r = await redeemer.redeemNamed('a');
    assert.equal(r.redeemed, false);
    assert.equal(r.maybeSpent, true, JSON.stringify(odd));
    assert.match(r.reason, /may still have gone through/);
    assert.ok(redeemer.fleetHoldUntil > clock, 'the fleet holds off');
    assert.match((await redeemer.redeemNamed('b')).reason, /holding off/, 'no sibling is spent meanwhile');
  }
  assert.equal(new Set(calls.keys).size, 1, 'every retry replayed the same request id');
  void am;
});

test('an unread claim is replayed on ITS grant even when upstream now names another next grant', async () => {
  let fail = true;
  let clock = Date.now();
  const grants = [];
  const one = block().grants[0];
  const both = (/** @type {string} */ next) => ({ ...block({ next_grant_id: next }), grants: [{ ...one, id: 'grant-a' }, { ...one, id: 'grant-b' }] });
  let next = 'grant-a';
  const { redeemer, calls } = harness({ accounts: [oauth('a@x.org')], config: {}, status: () => both(next),
    claim: (_n, c) => { grants.push(c.grantId); return fail ? { error: 'socket hang up' } : { result: 'already_used', resetsLeft: 0, cleared: ['seven_day'] }; } });
  redeemer.now = () => clock;
  assert.equal((await redeemer.redeemNamed('a')).maybeSpent, true);
  fail = false;
  next = 'grant-b';
  clock += 31 * 60 * 1000;
  const later = await redeemer.redeemNamed('a');
  assert.equal(later.redeemed, true);
  assert.deepEqual(grants, ['grant-a', 'grant-a'], 'the pending grant, not the new next one');
  assert.equal(calls.keys[0], calls.keys[1]);
});

test('POST /teamclaude/resets/redeem: a present dryRun that is not a boolean (null included) is refused, never a spend', async () => {
  const am = new AccountManager([{ name: 'a', type: 'oauth', accessToken: 'token' }], 0.98);
  let calls = 0;
  const proxy = createProxyServer(am, { proxy: { apiKey: 'tc-test', trustLoopback: false }, upstream: 'http://127.0.0.1:9' }, {
    redeemSeatReset: async () => { calls++; return { redeemed: true, account: 'a', reason: 'x' }; },
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  const port = proxy.address().port;
  try {
    for (const raw of ['{"seat":"a","dryRun":null}', '{"seat":"a","dryRun":0}', '{"seat":"a","dryRun":"false"}', '["a"]', 'null', '"a"']) {
      const r = await fetch(`http://127.0.0.1:${port}/teamclaude/resets/redeem`, { method: 'POST', headers: { 'x-api-key': 'tc-test', 'content-type': 'application/json' }, body: raw });
      assert.equal(r.status, 400, raw);
    }
    assert.equal(calls, 0);
  } finally { proxy.close(); }
});

test('a vanished pending grant fails closed WITHOUT a status read per request after the hold', async () => {
  let fail = true, listA = true, clock = Date.now();
  const one = block().grants[0];
  const { am, redeemer, calls } = harness({ status: () => (listA ? block({ next_grant_id: 'grant-a' }, { id: 'grant-a' }) : { ...block({ next_grant_id: 'grant-b' }), grants: [{ ...one, id: 'grant-b' }] }),
    claim: () => (fail ? { error: 'socket hang up' } : { result: 'reset', resetsLeft: 0, cleared: ['seven_day'] }) });
  redeemer.now = () => clock;
  await redeemer.maybeRedeemForPool(am.accounts, FABLE);
  fail = false; listA = false;
  clock += 31 * 60 * 1000;
  const reads = calls.status;
  await redeemer.maybeRedeemForPool(am.accounts, FABLE);
  await redeemer.maybeRedeemForPool(am.accounts, FABLE);
  await redeemer.maybeRedeemForPool(am.accounts, FABLE);
  assert.equal(calls.status - reads, 1, 'one read, then the seat cools down');
  assert.equal(calls.claim.length, 1);
});

test('POST /teamclaude/resets/redeem passes fiveHour through and refuses a non-boolean one', async () => {
  const am = new AccountManager([{ name: 'a', type: 'oauth', accessToken: 'token' }], 0.98);
  const seen = [];
  const proxy = createProxyServer(am, { proxy: { apiKey: 'tc-test', trustLoopback: false }, upstream: 'http://127.0.0.1:9' }, {
    redeemSeatReset: async (o) => { seen.push({ seat: o.seat, fiveHour: o.fiveHour }); return { redeemed: false, account: o.seat, reason: 'x' }; },
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  const port = proxy.address().port;
  const post = (raw) => fetch(`http://127.0.0.1:${port}/teamclaude/resets/redeem`, { method: 'POST', headers: { 'x-api-key': 'tc-test', 'content-type': 'application/json' }, body: raw });
  try {
    assert.equal((await post('{"seat":"claude","fiveHour":true,"dryRun":true}')).status, 200);
    assert.equal((await post('{"seat":"claude","fiveHour":"yes"}')).status, 400);
    assert.equal((await post('{"seat":"claude","fiveHour":null}')).status, 400);
    assert.deepEqual(seen, [{ seat: 'claude', fiveHour: true }]);
  } finally { proxy.close(); }
});

// ---------- scoped keys (the plan's Seats tile Reset button, Sen 2026-11-16)
test('a scoped key opens only the routes it lists (from the fixed set), never settings, the model API or other routes', async () => {
  const PLAN = 'p'.repeat(32);
  const am = new AccountManager([{ name: 'a', type: 'oauth', accessToken: 'token' }], 0.98);
  const seen = [];
  const logs = [];
  const orig = console.log; console.log = (...a) => { logs.push(a.join(' ')); };
  const proxy = createProxyServer(am, { proxy: { apiKey: 'tc-test', trustLoopback: false,
    scopedKeys: [{ name: 'plan', key: PLAN, allow: ['GET /teamclaude/quota', 'GET /teamclaude/resets', 'POST /teamclaude/resets/redeem', 'POST /teamclaude/threshold'] }] }, upstream: 'http://127.0.0.1:9' }, {
    getQuotaExtra: () => ({}),
    getSeatResets: async () => ({ armed: false, probedAt: null, seats: [] }),
    redeemSeatReset: async (o) => { seen.push({ seat: o.seat, dryRun: o.dryRun, via: o.via }); return { redeemed: !o.dryRun, account: o.seat, reason: 'x' }; },
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  const port = proxy.address().port;
  const call = (method, path, body, extra = {}) => fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'x-api-key': PLAN, 'content-type': 'application/json', ...extra }, body: body == null ? undefined : JSON.stringify(body) });
  try {
    assert.equal((await call('GET', '/teamclaude/quota')).status, 200);
    assert.equal((await call('GET', '/teamclaude/resets?probe=1')).status, 200, 'a query string does not change the route');
    assert.equal((await call('POST', '/teamclaude/resets/redeem', { seat: 'claude2', dryRun: true })).status, 200, 'a dry run needs no confirm');
    assert.equal((await call('POST', '/teamclaude/resets/redeem', { seat: 'claude2' })).status, 400, 'a spend must repeat the seat');
    assert.equal((await call('POST', '/teamclaude/resets/redeem', { seat: 'claude2', confirm: 'claude3' })).status, 400);
    const ok = await call('POST', '/teamclaude/resets/redeem', { seat: 'claude2', confirm: 'claude2' }, { 'x-teamclaude-device': 'jp-phone' });
    assert.equal(ok.status, 200);
    assert.deepEqual(seen.map(s => [s.seat, s.dryRun]), [['claude2', true], ['claude2', false]]);
    assert.equal(seen[1].via, 'via key "plan" (device "jp-phone")');
    for (const [m, p] of [['POST', '/teamclaude/threshold'], ['GET', '/teamclaude/settings'], ['POST', '/teamclaude/settings'], ['POST', '/v1/messages'], ['GET', '/teamclaude/status'], ['POST', '/teamclaude/reload'], ['POST', '/teamclaude/account'], ['GET', '/teamclaude/quota/'], ['GET', '//teamclaude/quota'], ['HEAD', '/teamclaude/quota'], ['GET', '/teamclaude/%71uota']]) {
      assert.equal((await call(m, p, m === 'POST' ? {} : null)).status, 403, `${m} ${p}`);
    }
    // the same value configured as a client key too is still only a scoped key, everywhere
    const { resolveClientAuth } = await import('../src/server.js');
    assert.equal(resolveClientAuth({ apiKey: 'tc-test', scopedKeys: [{ name: 'plan', key: PLAN, allow: [] }], clientKeys: [{ name: 'lane', key: PLAN }] }, PLAN).ok, false);
    assert.equal(resolveClientAuth({ apiKey: PLAN, scopedKeys: [{ name: 'plan', key: PLAN, allow: [] }] }, PLAN).ok, false, 'nor as the shared key');
    assert.equal(resolveClientAuth({ apiKey: 'tc-test', scopedKeys: [{ name: 'plan', key: PLAN, allow: [] }] }, 'tc-test').ok, true, 'the shared key still works');
    const short = createProxyServer(am, { proxy: { apiKey: 'tc-test', trustLoopback: false, scopedKeys: [{ name: 'weak', key: 'short', allow: ['GET /teamclaude/quota'] }] }, upstream: 'http://127.0.0.1:9' }, {});
    await new Promise(resolve => short.listen(0, '127.0.0.1', resolve));
    const r = await fetch(`http://127.0.0.1:${short.address().port}/teamclaude/quota`, { headers: { 'x-api-key': 'short' } });
    assert.equal(r.status, 401, 'a key under 24 characters is never a scoped key');
    short.close();
  } finally { console.log = orig; proxy.close(); }
});

test('Settings keep a scoped key write-only, carry its allow list, and validate it', async () => {
  const { publicSettings, applySettingsChanges, MASK } = await import('../src/settings.js');
  const cfg = { proxy: { apiKey: 'shared-key', scopedKeys: [{ name: 'plan', key: 'p'.repeat(32), allow: ['GET /teamclaude/quota'] }] } };
  const shown = publicSettings(cfg).fields.find((f) => f.key === 'proxy.scopedKeys').value;
  assert.deepEqual(shown, [{ name: 'plan', key: MASK, allow: ['GET /teamclaude/quota'] }]);
  assert.doesNotMatch(JSON.stringify(publicSettings(cfg)), /pppppppp/);
  const bad = (() => { try { applySettingsChanges(JSON.parse(JSON.stringify(cfg)), { set: { 'proxy.scopedKeys': [{ name: 'plan', key: 'x'.repeat(30), allow: 'GET /' }] } }); return null; } catch (e) { return e; } })();
  assert.ok(bad?.problems?.some((p) => /allow must be a list/.test(p)));
  const clash = (() => { try { applySettingsChanges(JSON.parse(JSON.stringify({ proxy: { apiKey: 'shared-key', clientKeys: [{ name: 'lane', key: 'q'.repeat(30) }] } })), { set: { 'proxy.scopedKeys': [{ name: 'plan', key: 'q'.repeat(30), allow: [] }] } }); return null; } catch (e) { return e; } })();
  assert.ok(clash?.problems?.some((p) => /scoped key and a client key cannot be the same/.test(p)));
});

// ── --break-hold (Sen 2026-11-16 12:3x: the fleet hold blocked a 5-hour spend while a live sitting had no seat)
test('redeemNamed: breakHold spends inside the fleet hold and says so; without it the hold stands', async () => {
  const { redeemer, calls } = harness({ accounts: [oauth('a@x.org'), oauth('b@x.org')], config: {} });
  const first = await redeemer.redeemNamed('a');
  assert.equal(first.redeemed, true);
  assert.equal(first.holdBroken, undefined, 'no hold to break on the first spend');
  assert.equal((await redeemer.redeemNamed('b')).reason, 'holding off after a recent Claude reset attempt');
  const broken = await redeemer.redeemNamed('b', { breakHold: true });
  assert.equal(broken.redeemed, true);
  assert.equal(broken.holdBroken, true);
  assert.deepEqual(calls.claim, ['a@x.org', 'b@x.org']);
});

test('redeemNamed: breakHold breaks only the hold, never the in-flight lock', async () => {
  const { redeemer, calls } = harness({ accounts: [oauth('a@x.org'), oauth('b@x.org')], config: {} });
  const [one, two] = await Promise.all([redeemer.redeemNamed('a'), redeemer.redeemNamed('b', { breakHold: true })]);
  assert.equal(one.redeemed, true);
  assert.equal(two.reason, 'another reset attempt is in flight');
  assert.deepEqual(calls.claim, ['a@x.org']);
});

test('the redeem route: the shared key may break the hold (passed through); a scoped key never; a non-boolean is refused', async () => {
  const PLAN = 'q'.repeat(32);
  const am = new AccountManager([{ name: 'a', type: 'oauth', accessToken: 'token' }], 0.98);
  const seen = [];
  const proxy = createProxyServer(am, { proxy: { apiKey: 'tc-test', trustLoopback: false,
    scopedKeys: [{ name: 'plan', key: PLAN, allow: ['POST /teamclaude/resets/redeem'] }] }, upstream: 'http://127.0.0.1:9' }, {
    redeemSeatReset: async (o) => { seen.push(o.breakHold); return { redeemed: true, account: o.seat, reason: 'x', holdBroken: o.breakHold }; },
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  const call = (key, body) => fetch(`http://127.0.0.1:${proxy.address().port}/teamclaude/resets/redeem`, { method: 'POST', headers: { 'x-api-key': key, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const orig = console.log; console.log = () => {};
  try {
    const ok = await call('tc-test', { seat: 'claude2', fiveHour: true, breakHold: true });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).holdBroken, true);
    assert.equal((await call(PLAN, { seat: 'claude2', confirm: 'claude2', breakHold: true })).status, 403, 'a scoped key cannot break the hold');
    assert.equal((await call(PLAN, { seat: 'claude2', dryRun: true, breakHold: true })).status, 403, 'not even on a dry run');
    assert.equal((await call('tc-test', { seat: 'claude2', breakHold: 'yes' })).status, 400);
    assert.equal((await call(PLAN, { seat: 'claude2', confirm: 'claude2' })).status, 200, 'the scoped key still spends without it');
    assert.deepEqual(seen, [true, false]);
  } finally { console.log = orig; proxy.close(); }
});

test('the CLI sends breakHold only on --break-hold, and documents it in the usage line', () => {
  const src = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  assert.match(src, /const breakHold = args\.includes\('--break-hold'\);/);
  assert.match(src, /body: JSON\.stringify\(\{ seat, dryRun, fiveHour, \.\.\.\(breakHold \? \{ breakHold: true \} : \{\}\) \}\)/);
  assert.match(src, /Usage: teamclaude resets redeem <seat> \[--five-hour\] \[--break-hold\]/);
  assert.match(src, /hold broken by operator/);
});

// ── security scan 12-11 F2: the sinks refuse a credential Anthropic did not issue (xreview PR 139 r1) ──────────
test('fetchClaudeResetStatus and claimClaudeReset build no request for a third-party backend key (oauth + upstream)', async () => {
  /** @type {any[]} */ const sent = [];
  const fetchImpl = async (/** @type {any} */ url, /** @type {any} */ opts) => { sent.push({ url, auth: opts?.headers?.Authorization }); return { ok: true, json: async () => ({ result: 'reset' }) }; };
  for (const acc of [
    { type: 'oauth', credential: 'zai-key', orgUuid: 'o', upstream: 'https://api.z.ai/api/anthropic' },
    { type: 'oauth', provider: 'anthropic', credential: 'nano-key', orgUuid: 'o', upstream: 'https://nano-gpt.com/api' },
    { type: 'oauth', provider: 'codex', credential: 'codex-tok', orgUuid: 'o' },
  ]) {
    assert.match((await fetchClaudeResetStatus(acc, { fetchImpl })).error, /not an Anthropic credential/);
    assert.match((await claimClaudeReset(acc, { grantId: 'g_1', requestId: 'r1' }, { fetchImpl })).error, /not an Anthropic credential/);
  }
  assert.deepEqual(sent, [], 'no request was built, so no key left the process');
  // control: a Claude seat still reaches both sinks
  await fetchClaudeResetStatus({ type: 'oauth', credential: 'tok' }, { fetchImpl });
  await claimClaudeReset({ type: 'oauth', credential: 'tok', orgUuid: 'o' }, { grantId: 'g_1', requestId: 'r1' }, { fetchImpl });
  assert.deepEqual(sent.map(s => s.auth), ['Bearer tok', 'Bearer tok']);
});

test('the redeemer classifies with isClaudeSeat: a backend is never a redeem candidate', () => {
  const r = new ClaudeResetRedeemer({});
  assert.equal(r._isClaude({ type: 'oauth', credential: 't' }), true);
  assert.equal(r._isClaude({ type: 'oauth', credential: 't', upstream: 'https://api.deepseek.com/anthropic' }), false);
  assert.equal(r._isClaude({ type: 'oauth', provider: 'codex', credential: 't' }), false);
  assert.equal(r._isClaude({ type: 'oauth', credential: 't', disabled: true }), true, 'unchanged: disabled is filtered by the caller, not here');
});

// Upstream 51eeb84. An account this request already tried stays excluded from
// the re-selection after a redemption, so it is not worth a reset for this
// request either: here a is sent the request and turned away at its 5-hour
// limit, and only b, whose Fable window was spent before the request came, is
// offered.
test('an account the request already tried is not offered for a reset', async () => {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    req.resume();
    seen.push(String(req.headers.authorization || '').replace(/^Bearer /, ''));
    res.writeHead(429, {
      'content-type': 'application/json', 'retry-after': '3600',
      'anthropic-ratelimit-unified-5h-status': 'rejected',
      'anthropic-ratelimit-unified-5h-reset': String(Math.floor((Date.now() + H) / 1000)),
      'anthropic-ratelimit-unified-5h-utilization': '1',
    });
    res.end('{"type":"error","error":{"type":"rate_limit_error"}}');
  });
  const port = await new Promise(r => upstream.listen(0, '127.0.0.1', () => r(upstream.address().port)));
  const am = new AccountManager([oauth('a'), oauth('b')], 0.98);
  fableSpent(am.accounts[1], 3 * DAY);
  am._nextProbeAt = Date.now() + H;
  const asked = [];
  const hooks = { redeemClaudeResetForPool: async (cands) => { asked.push(cands.map(a => a.name)); return { redeemed: false, reason: 'test' }; } };
  const proxy = createProxyServer(am, { proxy: { apiKey: 'k' }, upstream: `http://127.0.0.1:${port}` }, hooks);
  const pport = await new Promise(r => proxy.listen(0, '127.0.0.1', () => r(proxy.address().port)));
  try {
    const res = await fetch(`http://127.0.0.1:${pport}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'claude-fable-5-1', max_tokens: 1, messages: [] }) });
    await res.text();
    assert.deepEqual(seen, ['t-a'], 'the fixture must send the request to a alone');
    assert.deepEqual(asked, [['b']]);
  } finally { proxy.close(); upstream.close(); }
});

// ── W3r: a banked reset is spent only where it serves (upstream d230e1d, e49cfdc, fitted) ──────────
// The fork spends only at a real upstream wall (Sen 2026-12-15 21:48: upstream a02ce29's "parked at the
// switch threshold counts as walled" is not taken), so these cases keep that and add the parts of
// d230e1d and e49cfdc that only narrow where a reset is spent.

/** A fresh read that says what the proxy already holds, so the walk judges the account as held. */
function heldUsage(account) {
  const q = account.quota;
  return { fiveHour: { utilization: q.unified5h ?? 0, resetAt: q.unified5hReset }, sevenDay: { utilization: q.unified7d ?? 0, resetAt: q.unified7dReset }, sevenDayFable: { utilization: q.unified7dFable ?? 0, resetAt: q.unified7dFableReset }, ...(q.unified7dSonnet != null ? { sevenDaySonnet: { utilization: q.unified7dSonnet, resetAt: q.unified7dSonnetReset } } : {}) };
}

function heldHarness({ accounts, claim = () => ({ result: 'reset', reason: null, resetsLeft: 0, cleared: ['five_hour', 'seven_day', 'seven_day_overage_included'], cooldownUntil: null }), timeoutMs, onStatus = () => {}, threshold = 0.98, status = () => block(), usage = heldUsage, persist } = {}) {
  const am = new AccountManager(accounts, threshold);
  const calls = { status: 0, claim: [], read: [] };
  const redeemer = new ClaudeResetRedeemer(am, {
    config: { ...ARMED }, log: () => {}, ...(timeoutMs ? { timeoutMs } : {}), ...(persist ? { persist } : {}),
    statusFn: async (account) => {
      calls.status++; calls.read.push(account.name);
      const out = await onStatus(account, am);
      if (out) return out;
      return { reset: parseResetStatus(status(account)), usage: usage(account) };
    },
    claimFn: async (account, c) => { calls.claim.push(account.name); return claim(calls.claim.length, c, am); },
  });
  am.ensureTokenFresh = async () => {};
  return { am, redeemer, calls };
}

test('W3r: the walk ranks on the windows that bar the refused model, not on another family\'s weekly', async () => {
  const now = Date.now();
  const { am, redeemer, calls } = heldHarness({ accounts: [oauth('x'), oauth('y')] });
  // x: its 5-hour window is spent (back in 2 h) and its Fable weekly too (back in 6 days).
  Object.assign(am.accounts[0].quota, { unified5h: 1, unified5hReset: now + 2 * H, unified7d: 0.5, unified7dFable: 1, unified7dFableReset: now + 6 * DAY });
  // y: the shared weekly is spent, back in 2 days.
  Object.assign(am.accounts[1].quota, { unified5h: 0.2, unified7d: 1, unified7dReset: now + 2 * DAY, unified7dFable: 0.3 });
  assert.equal(blockedUntil(am.accounts[0], now), now + 6 * DAY, 'with no model every window counts');
  assert.equal(blockedUntil(am.accounts[0], now, { model: 'claude-fable-5-1' }), now + 6 * DAY);
  assert.equal(blockedUntil(am.accounts[0], now, { model: 'claude-opus-5-5' }), now + 2 * H, 'a Fable weekly does not bar Opus');
  const r = await redeemer.maybeRedeemForPool(am.accounts, { model: 'claude-opus-5-5' });
  assert.equal(r.redeemed, true);
  assert.deepEqual(calls.claim, ['y'], 'for Opus, y waits 2 days and x only 2 hours');
});

test('W3r: a fresh read that shows the refused model can be served ends the walk with nothing spent', async () => {
  const zero = { fiveHour: { utilization: 0 }, sevenDay: { utilization: 0 }, sevenDayFable: { utilization: 0 } };
  const { am, redeemer, calls } = heldHarness({ accounts: [oauth('a'), oauth('b')], usage: () => zero });
  for (const [i, a] of am.accounts.entries()) fableSpent(a, (i + 1) * DAY);
  const r = await redeemer.maybeRedeemForPool(am.accounts, FABLE);
  assert.equal(r.redeemed, false);
  assert.equal(r.available, true);
  assert.deepEqual(calls.claim, []);
});

test('W3r r1: the walled seat ranks first, a stale-but-serviceable seat later in the offer stops the spend', async () => {
  // a: walled on Fable for 6 days, holds a reset: the walk would spend on it first.
  // b: the proxy still holds it at its Fable wall, and it holds no reset (skipped by the walk), but a
  // fresh read shows its Fable week has rolled over: the pool is not dry, so nothing is spent.
  const { am, redeemer, calls } = heldHarness({
    accounts: [oauth('a'), oauth('b')],
    usage: (acc) => (acc.name === 'b' ? { fiveHour: { utilization: 0.1 }, sevenDay: { utilization: 0.3 }, sevenDayFable: { utilization: 0.1 } } : heldUsage(acc)),
  });
  fableSpent(am.accounts[0], 6 * DAY);
  fableSpent(am.accounts[1], DAY);
  am.accounts[1].quota.resetCredits = { available: 0, applicable: 0, seenAt: Date.now() };
  const r = await redeemer.maybeRedeemForPool(am.accounts, FABLE);
  assert.equal(r.redeemed, false);
  assert.equal(r.available, true);
  assert.equal(r.account, 'b');
  assert.deepEqual(calls.claim, [], 'a was never claimed on');
  assert.ok(calls.read.includes('b'), 'the seat skipped for reset eligibility was still read');
});

test('W3r r1: a seat held on its quota whose fresh read fails leaves the pool unproven: nothing spent', async () => {
  const { am, redeemer, calls } = heldHarness({
    accounts: [oauth('a'), oauth('b')],
    onStatus: (acc) => (acc.name === 'b' ? { error: 'HTTP 503' } : null),
  });
  fableSpent(am.accounts[0], 6 * DAY);
  fableSpent(am.accounts[1], DAY);
  am.accounts[1].quota.resetCredits = { available: 0, applicable: 0, seenAt: Date.now() };
  const r = await redeemer.maybeRedeemForPool(am.accounts, FABLE);
  assert.equal(r.redeemed, false);
  assert.match(r.reason, /not known to be dry/);
  assert.deepEqual(calls.claim, []);
});

test('W3r: an account removed during the read is never claimed on', async () => {
  const { am, redeemer, calls } = heldHarness({
    accounts: [oauth('a')],
    onStatus: (account, mgr) => { mgr.removeAccount(mgr.accounts.indexOf(account)); },
  });
  Object.assign(am.accounts[0].quota, { unified7d: 1, unified7dReset: Date.now() + DAY });
  const r = await redeemer.maybeRedeemForPool(am.accounts, { model: 'claude-opus-5-5' });
  assert.equal(r.redeemed, false);
  assert.deepEqual(calls.claim, []);
});

test('W3r r1: a manual redeem whose seat is removed during the read is never claimed on', async () => {
  const { am, redeemer, calls } = heldHarness({
    accounts: [oauth('a')],
    onStatus: (account, mgr) => { mgr.removeAccount(mgr.accounts.indexOf(account)); },
  });
  Object.assign(am.accounts[0].quota, { unified7d: 1, unified7dReset: Date.now() + DAY });
  const r = await redeemer.redeemNamed('a');
  assert.equal(r.redeemed, false);
  assert.match(r.reason, /removed/);
  assert.deepEqual(calls.claim, []);
});

test('W3r r1: a rule spend whose seat is removed while its reservation is saved is never claimed on', async () => {
  let am;
  const h = heldHarness({
    accounts: [oauth('a')],
    status: () => block({ at_limit: false, exhausted: [] }, { clears: ['seven_day'], ends_at: new Date(Date.now() + 2 * DAY).toISOString() }),
    usage: () => ({ fiveHour: { utilization: 0.1 }, sevenDay: { utilization: 0.7, resetAt: Date.now() + 5 * DAY } }),
    persist: async () => { am.removeAccount(0); },
  });
  am = h.am;
  const r = await h.redeemer.redeemByRule(am.accounts[0], 'expiry');
  assert.equal(r.redeemed, false);
  assert.match(r.reason, /removed/);
  assert.deepEqual(h.calls.claim, []);
});

test('W3r r1: a rule reservation given back keeps an unrelated, later hold on a sibling', async () => {
  let am;
  const later = Date.now() + 9 * H;
  let saves = 0;
  const h = heldHarness({
    accounts: [oauth('a'), oauth('b')],
    status: () => block({ at_limit: false, exhausted: [] }, { clears: ['five_hour'] }),
    usage: () => ({ fiveHour: { utilization: 1 }, sevenDay: { utilization: 0.2 } }),
    // While the reservation is saved, something else holds b for longer.
    persist: async () => { if (++saves === 1) am.accounts[1].quota.claudeResetHoldUntil = later; },
  });
  am = h.am;
  const r = await h.redeemer.redeemByRule(am.accounts[0], 'five-hour', '', { pool5h: () => 0.9 });
  assert.equal(r.redeemed, false);
  assert.match(r.reason, /recovered/);
  assert.deepEqual(h.calls.claim, []);
  assert.equal(am.accounts[1].quota.claudeResetHoldUntil, later, 'the sibling keeps the later hold');
  assert.ok(!(am.accounts[0].quota.claudeResetHoldUntil > Date.now()), 'the reservation on a was given back');
});

test('W3r: a hold armed on a claim whose account was removed mid-claim still holds the fleet', async () => {
  const { am, redeemer, calls } = heldHarness({
    accounts: [oauth('a')],
    claim: (_n, _c, mgr) => { mgr.removeAccount(0); return { error: 'socket hang up' }; },
  });
  Object.assign(am.accounts[0].quota, { unified7d: 1, unified7dReset: Date.now() + DAY });
  const r = await redeemer.maybeRedeemForPool(am.accounts, { model: 'claude-opus-5-5' });
  assert.match(r.reason, /no verdict/);
  assert.deepEqual(calls.claim, ['a']);
  assert.equal(am.accounts.length, 0);
  assert.ok(redeemer.fleetHoldUntil > Date.now(), 'the hold outlives the account it was armed on');
});

test('W3r: the fleet hold is saved on every Claude account, so removing the claimed one and restarting does not lift it', async () => {
  const { am, redeemer, calls } = heldHarness({ accounts: [oauth('a'), oauth('b')] });
  for (const a of am.accounts) Object.assign(a.quota, { unified7d: 1, unified7dReset: Date.now() + DAY });
  am.accounts[1].quota.unified7dReset = Date.now() + 3 * DAY; // b waits longest, so b is spent on
  assert.equal((await redeemer.maybeRedeemForPool(am.accounts, { model: 'claude-opus-5-5' })).redeemed, true);
  assert.deepEqual(calls.claim, ['b']);
  const held = am.accounts[1].quota.claudeResetHoldUntil;
  assert.ok(held > Date.now());
  assert.equal(am.accounts[0].quota.claudeResetHoldUntil, held, 'the sibling carries the same hold');
  // Restart with b removed, through the real save and restore: only a's saved quota is left.
  const saved = JSON.parse(JSON.stringify(am.exportQuotaState()));
  const am2 = new AccountManager([oauth('a')], 0.98);
  am2.restoreQuotaState(saved);
  assert.equal(am2.accounts[0].quota.claudeResetHoldUntil, held, 'the hold survived export and restore');
  const r2 = new ClaudeResetRedeemer(am2, { config: { ...ARMED }, log: () => {}, statusFn: async () => { throw new Error('must not read'); }, claimFn: async () => { throw new Error('must not claim'); } });
  const again = await r2.maybeRedeemForPool(am2.accounts, { model: 'claude-opus-5-5' });
  assert.equal(again.redeemed, false);
  assert.match(again.reason, /holding off/);
});

test('W3r: a token refresh that outlasts the redeem budget is not acted on', { timeout: 5000 }, async () => {
  const { am, redeemer, calls } = heldHarness({ accounts: [oauth('a')], timeoutMs: 50 });
  Object.assign(am.accounts[0].quota, { unified7d: 1, unified7dReset: Date.now() + DAY });
  am.ensureTokenFresh = () => new Promise(() => {});
  const r = await redeemer.maybeRedeemForPool(am.accounts, { model: 'claude-opus-5-5' });
  assert.equal(r.redeemed, false);
  assert.equal(calls.status, 0);
  assert.deepEqual(calls.claim, []);
});

async function refusedFableThroughProxy({ accounts, hook }) {
  let hits = 0;
  const upstream = http.createServer((_req, res) => { hits++; res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); });
  const port = await new Promise(r => upstream.listen(0, '127.0.0.1', () => r(upstream.address().port)));
  const am = new AccountManager(accounts, 0.98);
  for (const a of am.accounts) fableSpent(a, 3 * DAY);
  am._nextProbeAt = Date.now() + H;
  const asked = [];
  const hooks = { redeemClaudeResetForPool: async (cands, opts) => { asked.push({ names: cands.map(a => a.name), model: opts?.model ?? null }); return hook(cands, am); } };
  const proxy = createProxyServer(am, { proxy: { apiKey: 'k' }, upstream: `http://127.0.0.1:${port}` }, hooks);
  const pport = await new Promise(r => proxy.listen(0, '127.0.0.1', () => r(proxy.address().port)));
  try {
    const res = await fetch(`http://127.0.0.1:${pport}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'claude-fable-5-1', max_tokens: 1, messages: [] }) });
    await res.text();
    return { status: res.status, hits, asked };
  } finally { proxy.close(); upstream.close(); }
}

test('W3r: a dry pool is offered only the accounts the model\'s route allows, with the model', async () => {
  const r = await refusedFableThroughProxy({
    accounts: [oauth('a', { models: ['claude-fable-5-1'] }), oauth('b')],
    hook: async () => ({ redeemed: false, reason: 'test' }),
  });
  assert.deepEqual(r.asked, [{ names: ['a'], model: 'claude-fable-5-1' }], 'b does not own Fable: its reset would buy this request nothing');
  assert.equal(r.hits, 0);
});

test('W3r: an "available" answer selects again once and serves, with nothing spent', async () => {
  const r = await refusedFableThroughProxy({
    accounts: [oauth('a'), oauth('b')],
    hook: async (cands) => { Object.assign(cands[0].quota, { unified7dFable: 0.2, unified7d: 0.2 }); return { redeemed: false, available: true, reason: 'a fresh read shows it can serve the request; nothing spent' }; },
  });
  assert.equal(r.asked.length, 1);
  assert.equal(r.status, 200);
  assert.equal(r.hits, 1);
});

// ── W3r xreview round 1 ──────────────────────────────────────────────────────────────────────────
const OPUS = { model: 'claude-opus-5-5' };

test('W3r r1: with no model named nothing is spent automatically, and nothing is read', async () => {
  const { am, redeemer, calls } = heldHarness({ accounts: [oauth('a')] });
  fableSpent(am.accounts[0], 6 * DAY);
  const r = await redeemer.maybeRedeemForPool(am.accounts);
  assert.equal(r.redeemed, false);
  assert.match(r.reason, /no model/);
  assert.equal(calls.status, 0);
  assert.deepEqual(calls.claim, []);
});

test('W3r r1: an Opus request parked at a 0.90 threshold is not spent on through a Fable wall', async () => {
  const { am, redeemer, calls } = heldHarness({ accounts: [oauth('a')], threshold: 0.90 });
  // Only parked for Opus: the sweep stops before the walk.
  Object.assign(am.accounts[0].quota, { unified5h: 0.1, unified7d: 0.92, unified7dReset: Date.now() + 3 * DAY, unified7dFable: 1, unified7dFableReset: Date.now() + 6 * DAY });
  const parked = await redeemer.maybeRedeemForPool(am.accounts, OPUS);
  assert.equal(parked.redeemed, false);
  assert.match(parked.reason, /parked at its switch threshold/);
  // At its 5-hour wall as well, it reaches the walk, which still finds no weekly wall that bars Opus.
  const h = heldHarness({ accounts: [oauth('a')], threshold: 0.90 });
  Object.assign(h.am.accounts[0].quota, { unified5h: 1, unified5hReset: Date.now() + 2 * H, unified7d: 0.92, unified7dReset: Date.now() + 3 * DAY, unified7dFable: 1, unified7dFableReset: Date.now() + 6 * DAY });
  const r = await h.redeemer.maybeRedeemForPool(h.am.accounts, OPUS);
  assert.equal(r.redeemed, false);
  assert.match(r.reason, /no weekly wall bars claude-opus-5-5/);
  assert.deepEqual([...calls.claim, ...h.calls.claim], []);
});

test('W3r r1: a sibling parked at its 0.90 threshold means no real wall: nothing is spent on the walled seat', async () => {
  const { am, redeemer, calls } = heldHarness({ accounts: [oauth('a'), oauth('b')], threshold: 0.90 });
  fableSpent(am.accounts[0], 6 * DAY);
  Object.assign(am.accounts[1].quota, { unified5h: 0.1, unified7d: 0.5, unified7dFable: 0.93, unified7dFableReset: Date.now() + 2 * DAY });
  const r = await redeemer.maybeRedeemForPool(am.accounts, FABLE);
  assert.equal(r.redeemed, false);
  assert.equal(r.account, 'b');
  assert.match(r.reason, /parked at its switch threshold/);
  assert.deepEqual(calls.claim, []);
});

test('W3r r1: a Fable wall with the shared weekly parked at 0.90 is spent on when the reset clears both', async () => {
  const { am, redeemer, calls } = heldHarness({ accounts: [oauth('a')], threshold: 0.90 });
  Object.assign(am.accounts[0].quota, { unified5h: 0.1, unified7d: 0.92, unified7dReset: Date.now() + 3 * DAY, unified7dFable: 1, unified7dFableReset: Date.now() + 6 * DAY });
  const r = await redeemer.maybeRedeemForPool(am.accounts, FABLE);
  assert.equal(r.redeemed, true);
  assert.deepEqual(calls.claim, ['a']);
});

test('W3r r1: a Fable wall with the shared weekly parked at 0.90 is declined when the reset leaves the shared weekly', async () => {
  const { am, redeemer, calls } = heldHarness({ accounts: [oauth('a')], threshold: 0.90, status: () => block({}, { clears: ['five_hour', 'seven_day_overage_included'] }) });
  Object.assign(am.accounts[0].quota, { unified5h: 0.1, unified7d: 0.92, unified7dReset: Date.now() + 3 * DAY, unified7dFable: 1, unified7dFableReset: Date.now() + 6 * DAY });
  const r = await redeemer.maybeRedeemForPool(am.accounts, FABLE);
  assert.equal(r.redeemed, false);
  assert.match(r.reason, /shared weekly barring/);
  assert.deepEqual(calls.claim, []);
});

test('W3r r1: a shared wall with the Fable weekly parked at 0.90 is declined: no reset is known to clear the park', async () => {
  const { am, redeemer, calls } = heldHarness({ accounts: [oauth('a')], threshold: 0.90, status: () => block({ exhausted: ['seven_day'] }) });
  Object.assign(am.accounts[0].quota, { unified5h: 0.1, unified7d: 1, unified7dReset: Date.now() + 3 * DAY, unified7dFable: 0.93, unified7dFableReset: Date.now() + 6 * DAY });
  const r = await redeemer.maybeRedeemForPool(am.accounts, FABLE);
  assert.equal(r.redeemed, false);
  assert.match(r.reason, /parked at the switch threshold/);
  assert.deepEqual(calls.claim, []);
});

test('W3r r1: a route that moves Opus onto the Sonnet weekly ranks and judges by that bucket', async () => {
  const now = Date.now();
  // W3r r2: the grant names the Sonnet wall it must lift; without it, see the next test.
  const { am, redeemer, calls } = heldHarness({ accounts: [oauth('x'), oauth('y')], status: () => block({}, { clears: CLEARS_SONNET }) });
  am.setRoutes([{ name: 'opus-on-sonnet', match: ['claude-opus-*'], bucket: 'unified7dSonnet' }]);
  // x: its Sonnet weekly is spent for 5 days (which, by the route, governs Opus); y: shared, 2 days.
  Object.assign(am.accounts[0].quota, { unified5h: 0.1, unified7d: 0.5, unified7dSonnet: 1, unified7dSonnetReset: now + 5 * DAY });
  Object.assign(am.accounts[1].quota, { unified5h: 0.1, unified7d: 1, unified7dReset: now + 2 * DAY });
  assert.equal(blockedUntil(am.accounts[0], now, { model: 'claude-opus-5-5' }), 0, 'by family alone, a Sonnet weekly does not bar Opus');
  assert.equal(blockedUntil(am.accounts[0], now, { model: 'claude-opus-5-5', bucket: am._weeklyBucketFor('claude-opus-5-5') }), now + 5 * DAY);
  assert.notEqual(am.unavailableReason(am.accounts[0], 'claude-opus-5-5'), null, 'the manager bars x for Opus by the route');
  const r = await redeemer.maybeRedeemForPool(am.accounts, OPUS);
  assert.equal(r.redeemed, true);
  assert.deepEqual(calls.claim, ['x'], 'x waits 5 days under the route, y only 2');
});

test('W3r r2: under that route, a grant that does not clear the Sonnet wall makes no claim', async () => {
  const { am, redeemer, calls } = heldHarness({ accounts: [oauth('x')] });
  am.setRoutes([{ name: 'opus-on-sonnet', match: ['claude-opus-*'], bucket: 'unified7dSonnet' }]);
  sonnetWalled(am.accounts[0]);
  const r = await redeemer.maybeRedeemForPool(am.accounts, OPUS);
  assert.equal(r.redeemed, false);
  assert.match(r.reason, /does not clear seven_day_sonnet/);
  assert.deepEqual(calls.claim, []);
});

test('W3r r1: a token refresh that lands after the deadline is not acted on: no read, no claim', async () => {
  let clock = Date.now();
  const { am, redeemer, calls } = heldHarness({ accounts: [oauth('a')] });
  redeemer.now = () => clock;
  fableSpent(am.accounts[0], 6 * DAY);
  am.ensureTokenFresh = async () => { clock += redeemer.timeoutMs + 1; };
  const r = await redeemer.maybeRedeemForPool(am.accounts, FABLE);
  assert.equal(r.redeemed, false);
  assert.equal(calls.status, 0);
  assert.deepEqual(calls.claim, []);
});

test('W3r r1: a status read that overruns the deadline gets no claim, on the pool walk and on a manual redeem', async () => {
  let clock = Date.now();
  const { am, redeemer, calls } = heldHarness({ accounts: [oauth('a')], onStatus: () => { clock += 50 * 60_000; return null; } });
  redeemer.now = () => clock;
  fableSpent(am.accounts[0], 6 * DAY);
  const r = await redeemer.maybeRedeemForPool(am.accounts, FABLE);
  assert.equal(r.redeemed, false);
  assert.match(r.reason, /budget/);
  const m = await redeemer.redeemNamed('a');
  assert.equal(m.redeemed, false);
  assert.match(m.reason, /budget/);
  assert.equal(calls.status, 2);
  assert.deepEqual(calls.claim, []);
});

test('W3r r1: a refusal for another model waits for the running walk and then walks itself', async () => {
  // a is walled on Fable only: it serves Opus, so the Opus walk answers "available" (nothing spent).
  // A Fable refusal arriving meanwhile must not take that answer; it walks and spends on a.
  const { am, redeemer, calls } = heldHarness({ accounts: [oauth('a')] });
  fableSpent(am.accounts[0], 6 * DAY);
  const [opus, fable] = await Promise.all([redeemer.maybeRedeemForPool(am.accounts, OPUS), redeemer.maybeRedeemForPool(am.accounts, FABLE)]);
  assert.equal(opus.available, true);
  assert.equal(opus.redeemed, false);
  assert.equal(fable.redeemed, true);
  assert.deepEqual(calls.claim, ['a']);
});

test('W3r r1: a refusal with a disjoint offer does not take the running walk\'s answer', async () => {
  const { am, redeemer, calls } = heldHarness({ accounts: [oauth('a'), oauth('b')] });
  fableSpent(am.accounts[0], 6 * DAY);
  fableSpent(am.accounts[1], 3 * DAY);
  am.accounts[0].quota.resetCredits = { available: 0, applicable: 0, seenAt: Date.now() };
  const [first, second] = await Promise.all([redeemer.maybeRedeemForPool([am.accounts[0]], FABLE), redeemer.maybeRedeemForPool([am.accounts[1]], FABLE)]);
  assert.equal(first.redeemed, false, 'a holds no reset');
  assert.equal(second.redeemed, true, 'b was walked for its own refusal');
  assert.deepEqual(calls.claim, ['b']);
});

test('W3r r1: the same refusal arriving twice shares one walk', async () => {
  const { am, redeemer, calls } = heldHarness({ accounts: [oauth('a')] });
  fableSpent(am.accounts[0], 6 * DAY);
  const [x, y] = await Promise.all([redeemer.maybeRedeemForPool(am.accounts, FABLE), redeemer.maybeRedeemForPool(am.accounts, FABLE)]);
  assert.equal(x, y);
  assert.equal(calls.status, 2, 'one fresh read before the claim, one re-read after it; none for the second refusal');
  assert.deepEqual(calls.claim, ['a']);
});

test('W3r r1: a walk that found nothing answers the same refusal for a minute without reading again; another model reads', async () => {
  let clock = Date.now();
  const { am, redeemer, calls } = heldHarness({ accounts: [oauth('a')] });
  redeemer.now = () => clock;
  fableSpent(am.accounts[0], 6 * DAY);
  am.accounts[0].quota.resetCredits = { available: 0, applicable: 0, seenAt: Date.now() };
  const first = await redeemer.maybeRedeemForPool(am.accounts, FABLE);
  assert.equal(first.redeemed, false);
  assert.equal(calls.status, 1);
  assert.equal(await redeemer.maybeRedeemForPool(am.accounts, FABLE), first);
  assert.equal(calls.status, 1, 'the same refusal within a minute reads nothing');
  // W3r r2: another model's refusal within the minute is not answered from it: it reads afresh.
  const other = await redeemer.maybeRedeemForPool(am.accounts, OPUS);
  assert.notEqual(other, first);
  assert.equal(calls.status, 2, 'another model within the minute reads again');
  assert.equal(other.available, true, 'a is walled on Fable only, so it serves Opus');
  clock += NOTHING_REUSE_MS;
  await redeemer.maybeRedeemForPool(am.accounts, FABLE);
  assert.equal(calls.status, 3, 'after a minute it reads again');
  assert.deepEqual(calls.claim, []);
});

// ── W3r xreview round 2 ──────────────────────────────────────────────────────────────────────────
const SONNET = { model: 'claude-sonnet-5-5' };
const CLEARS_SONNET = ['five_hour', 'seven_day', 'seven_day_sonnet', 'seven_day_overage_included'];

// The review's counterexample: a is walled on Fable and ranks first; b holds no reset and the proxy
// still holds it walled, but it has headroom now. Without b's fresh usage APPLIED the pool is not
// proven dry, so nothing is spent on a.
async function unprovenSibling(bRead, { applyThrows = false } = {}) {
  const h = heldHarness({ accounts: [oauth('a'), oauth('b')], onStatus: (acc) => (acc.name === 'b' ? bRead : null) });
  fableSpent(h.am.accounts[0], 6 * DAY);
  fableSpent(h.am.accounts[1], DAY);
  h.am.accounts[1].quota.resetCredits = { available: 0, applicable: 0, seenAt: Date.now() };
  if (applyThrows) {
    const real = h.am.applyUsageData.bind(h.am);
    h.am.applyUsageData = (index, usage) => { if (h.am.accounts[index]?.name === 'b') throw new Error('bad payload'); return real(index, usage); };
  }
  const r = await h.redeemer.maybeRedeemForPool(h.am.accounts, FABLE);
  return { r, calls: h.calls };
}
const headroom = { fiveHour: { utilization: 0.1 }, sevenDay: { utilization: 0.3 }, sevenDayFable: { utilization: 0.1 } };

test('W3r r2: a quota-held sibling whose status read carries no usage leaves the pool unproven', async () => {
  const { r, calls } = await unprovenSibling({ reset: parseResetStatus(block()) });
  assert.equal(r.redeemed, false);
  assert.match(r.reason, /carried no usage.*not known to be dry/);
  assert.deepEqual(calls.claim, []);
});

test('W3r r2: a quota-held sibling whose usage read failed leaves the pool unproven', async () => {
  const { r, calls } = await unprovenSibling({ reset: parseResetStatus(block()), usage: { error: 'HTTP 500' } });
  assert.equal(r.redeemed, false);
  assert.match(r.reason, /usage read failed.*not known to be dry/);
  assert.deepEqual(calls.claim, []);
});

test('W3r r2: a quota-held sibling whose fresh usage cannot be applied leaves the pool unproven', async () => {
  const { r, calls } = await unprovenSibling({ reset: parseResetStatus(block()), usage: headroom }, { applyThrows: true });
  assert.equal(r.redeemed, false);
  assert.match(r.reason, /could not be applied.*not known to be dry/);
  assert.deepEqual(calls.claim, []);
});

test('W3r r2: the same sibling, its fresh usage applied, shows headroom: available, nothing spent', async () => {
  const { r, calls } = await unprovenSibling({ reset: parseResetStatus(block()), usage: headroom });
  assert.equal(r.available, true);
  assert.equal(r.account, 'b');
  assert.deepEqual(calls.claim, []);
});

function sonnetWalled(account) {
  Object.assign(account.quota, { unified5h: 0.1, unified7d: 0.5, unified7dSonnet: 1, unified7dSonnetReset: Date.now() + 5 * DAY });
}

test('W3r r2: a Sonnet wall is not spent on with a grant that clears only Fable and the shared weekly', async () => {
  const { am, redeemer, calls } = heldHarness({ accounts: [oauth('a')] });
  sonnetWalled(am.accounts[0]);
  const r = await redeemer.maybeRedeemForPool(am.accounts, SONNET);
  assert.equal(r.redeemed, false);
  assert.match(r.reason, /does not clear seven_day_sonnet/);
  assert.deepEqual(calls.claim, []);
});

test('W3r r2: a Sonnet wall is spent on with a grant that names seven_day_sonnet', async () => {
  const { am, redeemer, calls } = heldHarness({ accounts: [oauth('a')], status: () => block({}, { clears: CLEARS_SONNET }) });
  sonnetWalled(am.accounts[0]);
  const r = await redeemer.maybeRedeemForPool(am.accounts, SONNET);
  assert.equal(r.redeemed, true);
  assert.deepEqual(calls.claim, ['a']);
});

test('W3r r2: a learned scoped weekly at the wall has no known reset id: declined', async () => {
  const { am, redeemer, calls } = heldHarness({ accounts: [oauth('a')], status: () => block({}, { clears: [...CLEARS_SONNET, 'seven_day_opus'] }) });
  Object.assign(am.accounts[0].quota, { unified5h: 0.1, unified7d: 0.5, scopedWeekly: { opus: { utilization: 1, resetAt: Date.now() + 4 * DAY } } });
  assert.notEqual(am.unavailableReason(am.accounts[0], 'claude-opus-5-5'), null, 'the scoped weekly bars Opus');
  const r = await redeemer.maybeRedeemForPool(am.accounts, OPUS);
  assert.equal(r.redeemed, false);
  assert.match(r.reason, /no reset limit id is known/);
  assert.deepEqual(calls.claim, []);
});

// ── W3r xreview round 3 ──────────────────────────────────────────────────────────────────────────
// The review's counterexample under the other verdicts that count toward "dry": a is walled and holds
// a reset; b holds none and is held as `exhausted` or `upstream-rejected` on cached readings. Without
// b's fresh usage applied, nothing is spent on a.
async function unprovenHeld(verdict, bRead, { applyThrows = false } = {}) {
  const h = heldHarness({ accounts: [oauth('a'), oauth('b')], onStatus: (acc) => (acc.name === 'b' ? bRead : null) });
  const [a, b] = h.am.accounts;
  fableSpent(a, 6 * DAY);
  b.quota.resetCredits = { available: 0, applicable: 0, seenAt: Date.now() };
  if (verdict === 'exhausted') {
    fableSpent(b, DAY);
    b.status = 'exhausted';
  } else {
    Object.assign(b.quota, { unified5h: 0.5, unified5hReset: Date.now() + 2 * H, unified7d: 0.5, unified7dFable: 0.5, unifiedStatus: 'rejected', unifiedStatusSeenAt: Date.now() });
  }
  assert.equal(h.am.unavailableReason(b, FABLE.model), verdict, `b is held as ${verdict}`);
  if (applyThrows) {
    const real = h.am.applyUsageData.bind(h.am);
    h.am.applyUsageData = (index, usage) => { if (h.am.accounts[index]?.name === 'b') throw new Error('bad payload'); return real(index, usage); };
  }
  const r = await h.redeemer.maybeRedeemForPool(h.am.accounts, FABLE);
  return { r, calls: h.calls };
}

for (const verdict of ['exhausted', 'upstream-rejected']) {
  test(`W3r r3: a sibling held as ${verdict} whose status read carries no usage leaves the pool unproven`, async () => {
    const { r, calls } = await unprovenHeld(verdict, { reset: parseResetStatus(block()) });
    assert.equal(r.redeemed, false);
    assert.equal(r.account, 'b');
    assert.match(r.reason, /carried no usage.*not known to be dry/);
    assert.deepEqual(calls.claim, []);
  });
  test(`W3r r3: a sibling held as ${verdict} whose fresh usage cannot be applied leaves the pool unproven`, async () => {
    const { r, calls } = await unprovenHeld(verdict, { reset: parseResetStatus(block()), usage: headroom }, { applyThrows: true });
    assert.equal(r.redeemed, false);
    assert.equal(r.account, 'b');
    assert.match(r.reason, /could not be applied.*not known to be dry/);
    assert.deepEqual(calls.claim, []);
  });
}

test('W3r r3: the walk\'s own target, its fresh usage not applied, is not spent on', async () => {
  const { am, redeemer, calls } = heldHarness({ accounts: [oauth('a')], onStatus: () => ({ reset: parseResetStatus(block()) }) });
  fableSpent(am.accounts[0], 6 * DAY);
  const r = await redeemer.maybeRedeemForPool(am.accounts, FABLE);
  assert.equal(r.redeemed, false);
  assert.equal(r.account, 'a');
  assert.match(r.reason, /carried no usage.*not known to be dry/);
  assert.deepEqual(calls.claim, []);
});

test('W3r r3: a same-model answer stays cached for the minute and is read again after it, with no other call between', async () => {
  let clock = Date.now();
  const { am, redeemer, calls } = heldHarness({ accounts: [oauth('a')] });
  redeemer.now = () => clock;
  fableSpent(am.accounts[0], 6 * DAY);
  am.accounts[0].quota.resetCredits = { available: 0, applicable: 0, seenAt: Date.now() };
  const first = await redeemer.maybeRedeemForPool(am.accounts, FABLE);
  assert.equal(first.redeemed, false);
  assert.equal(calls.status, 1);
  clock += NOTHING_REUSE_MS - 1;
  assert.equal(await redeemer.maybeRedeemForPool(am.accounts, FABLE), first, 'still inside the minute: the same answer');
  assert.equal(calls.status, 1, 'and no read');
  clock += 1;
  const later = await redeemer.maybeRedeemForPool(am.accounts, FABLE);
  assert.notEqual(later, first, 'a minute on: a new answer');
  assert.equal(calls.status, 2, 'from a fresh read');
  assert.deepEqual(calls.claim, []);
});

// ── W3r xreview round 4 ──────────────────────────────────────────────────────────────────────────
// a is walled on Fable and holds a reset whose grant clears it; b is the sibling under test.
function capSiblings({ b = {}, bRead = null, setup = () => {} } = {}) {
  const h = heldHarness({ accounts: [oauth('a'), oauth('b', b)], onStatus: (acc) => (acc.name === 'b' ? bRead : null) });
  fableSpent(h.am.accounts[0], 6 * DAY);
  h.am.accounts[1].quota.resetCredits = { available: 0, applicable: 0, seenAt: Date.now() };
  setup(h.am.accounts[1], h.am);
  return h;
}
const usageCapped = (b) => Object.assign(b.quota, { unified5h: 0.6, unified5hReset: Date.now() + 2 * H, unified7d: 0.3, unified7dFable: 0.1 });
const spendCapped = (b) => { b.quota.spend = { enabled: true, usedMinor: 1200, limitMinor: 5000, currency: 'USD', exponent: 2 }; };

for (const [verdict, b, setup] of [['capped', { maxUsage: 0.5 }, usageCapped], ['spend-capped', { maxSpend: 10 }, spendCapped]]) {
  test(`W3r r4: a sibling held as ${verdict} whose fresh usage is not applied leaves the pool unproven`, async () => {
    const h = capSiblings({ b, bRead: { reset: parseResetStatus(block()) }, setup });
    assert.equal(h.am.unavailableReason(h.am.accounts[1], FABLE.model), verdict, `b is ${verdict}`);
    const r = await h.redeemer.maybeRedeemForPool(h.am.accounts, FABLE);
    assert.equal(r.redeemed, false);
    assert.equal(r.account, 'b');
    assert.match(r.reason, /carried no usage.*not known to be dry/);
    assert.ok(h.calls.read.includes('b'), 'the capped sibling is read');
    assert.deepEqual(h.calls.claim, []);
  });
}

test('W3r r4: a capped sibling whose fresh reading puts it under its cap answers available, nothing spent', async () => {
  const h = capSiblings({ b: { maxUsage: 0.5 }, bRead: { reset: parseResetStatus(block()), usage: headroom }, setup: usageCapped });
  assert.equal(h.am.unavailableReason(h.am.accounts[1], FABLE.model), 'capped');
  const r = await h.redeemer.maybeRedeemForPool(h.am.accounts, FABLE);
  assert.equal(r.redeemed, false);
  assert.equal(r.available, true);
  assert.equal(r.account, 'b');
  assert.deepEqual(h.calls.claim, []);
});

// Declined from the review (coordinator, #189 round 4): a usage-blind verdict does not block the spend.
// A disabled (or re-login) seat cannot serve whatever its usage says; were it to block, one disabled
// seat in the pool would switch automatic resets off for good.
for (const [label, setup] of [['disabled', (b) => { b.disabled = true; }], ['in error (needs a re-login)', (b) => { b.status = 'error'; }]]) {
  test(`W3r r4: a sibling that is ${label} neither is read nor blocks the spend on the walled seat`, async () => {
    const h = capSiblings({ setup });
    const r = await h.redeemer.maybeRedeemForPool(h.am.accounts, FABLE);
    assert.equal(r.redeemed, true);
    assert.deepEqual(h.calls.claim, ['a']);
    assert.ok(!h.calls.read.includes('b'), 'a usage-blind sibling is not read');
  });
}

test('W3r r4: a verdict the redeemer does not know fails closed: no claim', async () => {
  const h = capSiblings({
    setup: (b, am) => {
      const real = am.unavailableReason.bind(am);
      am.unavailableReason = (acc, ...rest) => (acc === b ? 'some-future-reason' : real(acc, ...rest));
    },
  });
  const r = await h.redeemer.maybeRedeemForPool(h.am.accounts, FABLE);
  assert.equal(r.redeemed, false);
  assert.equal(r.account, 'b');
  assert.match(r.reason, /some-future-reason.*not one the redeemer can judge/);
  assert.deepEqual(h.calls.claim, []);
});

// ── W3r xreview round 5 ──────────────────────────────────────────────────────────────────────────
// The claimed target itself: walled on Fable (at 1) with a grant that clears every window, and an
// operator cap that a reset does not lift. A reset would leave it out of service: no claim.
const targetCaps = [
  ['spend-capped', { maxSpend: 10 }, (a) => { a.quota.spend = { enabled: true, usedMinor: 1200, limitMinor: 5000, currency: 'USD', exponent: 2 }; }],
  ['capped', { maxUsage: 0.5 }, () => {}], // fableSpent leaves the shared weekly at 0.5, its cap
];
for (const [verdict, extra, setup] of targetCaps) {
  test(`W3r r5: a walled target that is also ${verdict} is not spent on`, async () => {
    const { am, redeemer, calls } = heldHarness({ accounts: [oauth('a', extra)] });
    fableSpent(am.accounts[0], 6 * DAY);
    setup(am.accounts[0]);
    assert.equal(am.unavailableReason(am.accounts[0], FABLE.model), verdict);
    const r = await redeemer.maybeRedeemForPool(am.accounts, FABLE);
    assert.equal(r.redeemed, false);
    assert.match(r.reason, /would not return it to service|operator cap/);
    assert.deepEqual(calls.claim, []);
  });
}

test('W3r r5: control: the same walled target with no cap is spent on', async () => {
  const { am, redeemer, calls } = heldHarness({ accounts: [oauth('a')] });
  fableSpent(am.accounts[0], 6 * DAY);
  assert.equal(am.unavailableReason(am.accounts[0], FABLE.model), 'quota');
  const r = await redeemer.maybeRedeemForPool(am.accounts, FABLE);
  assert.equal(r.redeemed, true);
  assert.deepEqual(calls.claim, ['a']);
});

test('W3r r5: a binding cap is refused even when the verdict names a window', async () => {
  const { am, redeemer, calls } = heldHarness({ accounts: [oauth('a', { maxSpend: 10 })] });
  const a = am.accounts[0];
  fableSpent(a, 6 * DAY);
  a.quota.spend = { enabled: true, usedMinor: 1200, limitMinor: 5000, currency: 'USD', exponent: 2 };
  const real = am.unavailableReason.bind(am);
  am.unavailableReason = (acc, ...rest) => (acc === a ? 'quota' : real(acc, ...rest)); // a manager naming the window first
  assert.equal(am.capExceeded(a, FABLE.model), 'spend');
  const r = await redeemer.maybeRedeemForPool(am.accounts, FABLE);
  assert.equal(r.redeemed, false);
  assert.match(r.reason, /operator cap \(spend\) still bars it after a reset/);
  assert.deepEqual(calls.claim, []);
});

test('W3r r5: a rule does not spend on a capped seat; the same seat uncapped is spent on', async () => {
  const ruleSeat = (extra) => {
    const h = heldHarness({
      accounts: [oauth('a', extra)],
      status: () => block({ at_limit: false, exhausted: [] }, { clears: ['seven_day'], ends_at: new Date(Date.now() + 2 * DAY).toISOString() }),
      usage: () => ({ fiveHour: { utilization: 0.1 }, sevenDay: { utilization: 0.7, resetAt: Date.now() + 5 * DAY } }),
    });
    Object.assign(h.am.accounts[0].quota, { unified5h: 0.1, unified7d: 0.7, unified7dReset: Date.now() + 5 * DAY });
    return h;
  };
  const capped = ruleSeat({ maxUsage: 0.5 });
  assert.equal(capped.am.unavailableReason(capped.am.accounts[0]), 'capped');
  const no = await capped.redeemer.redeemByRule(capped.am.accounts[0], 'expiry');
  assert.equal(no.redeemed, false);
  assert.match(no.reason, /would not return it to service \(capped\)/);
  assert.deepEqual(capped.calls.claim, []);
  assert.equal(capped.am.accounts[0].quota.claudeResetRuleAt, undefined, 'the reservation was given back');
  const free = ruleSeat({});
  const yes = await free.redeemer.redeemByRule(free.am.accounts[0], 'expiry');
  assert.equal(yes.redeemed, true, yes.reason);
  assert.deepEqual(free.calls.claim, ['a']);
});

test('W3r r5: a walled target held as exhausted is not spent on: nothing a reset does clears that status', async () => {
  const { am, redeemer, calls } = heldHarness({ accounts: [oauth('a')] });
  fableSpent(am.accounts[0], 6 * DAY);
  am.accounts[0].status = 'exhausted';
  assert.equal(am.unavailableReason(am.accounts[0], FABLE.model), 'exhausted');
  assert.equal(am.capExceeded(am.accounts[0], FABLE.model), null, 'no cap binds: only the verdict check stops it');
  const r = await redeemer.maybeRedeemForPool(am.accounts, FABLE);
  assert.equal(r.redeemed, false);
  assert.match(r.reason, /would not return it to service \(exhausted\)/);
  assert.deepEqual(calls.claim, []);
});

// ── W3r xreview round 6: the server offers the whole request-eligible offer ──────────────────────
// Through the proxy, with the real redeemer: a is walled on Fable and holds a usable reset; b holds
// none and the proxy holds it spend-capped on a stale reading (no 5-hour reading known). b's fresh
// read decides: under its cap, it can serve (no spend, the request is selected again and served);
// still capped (its Fable week spent), the pool is dry and a is claimed on.
async function dryPoolRealRedeemer({ bUsage }) {
  let hits = 0;
  const upstream = http.createServer((_req, res) => { hits++; res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); });
  const port = await new Promise(r => upstream.listen(0, '127.0.0.1', () => r(upstream.address().port)));
  const am = new AccountManager([oauth('a'), oauth('b', { maxSpend: 10 })], 0.98);
  const [a, b] = am.accounts;
  fableSpent(a, 6 * DAY);
  b.quota.resetCredits = { available: 0, applicable: 0, seenAt: Date.now() };
  b.quota.spend = { enabled: true, usedMinor: 1200, limitMinor: 5000, currency: 'USD', exponent: 2 };
  am._nextProbeAt = Date.now() + H;
  am.ensureTokenFresh = async () => {};
  const zero = { fiveHour: { utilization: 0 }, sevenDay: { utilization: 0.1 }, sevenDayFable: { utilization: 0 } };
  const calls = { claim: [], read: [], offered: [] };
  const landed = new Set();
  const redeemer = new ClaudeResetRedeemer(am, {
    config: { ...ARMED }, log: () => {},
    statusFn: async (acc) => { calls.read.push(acc.name); return { reset: parseResetStatus(block()), usage: acc === b ? bUsage : landed.has(acc) ? zero : heldUsage(acc) }; },
    claimFn: async (acc) => { calls.claim.push(acc.name); landed.add(acc); return { result: 'reset', reason: null, resetsLeft: 0, cleared: ['five_hour', 'seven_day', 'seven_day_overage_included'], cooldownUntil: null }; },
  });
  const hooks = { redeemClaudeResetForPool: (cands, opts) => { calls.offered.push(cands.map(x => x.name)); return redeemer.maybeRedeemForPool(cands, opts); } };
  const proxy = createProxyServer(am, { proxy: { apiKey: 'k' }, upstream: `http://127.0.0.1:${port}` }, hooks);
  const pport = await new Promise(r => proxy.listen(0, '127.0.0.1', () => r(proxy.address().port)));
  try {
    assert.equal(am.unavailableReason(a, 'claude-fable-5-1'), 'quota', 'a is walled');
    assert.equal(am.unavailableReason(b, 'claude-fable-5-1'), 'spend-capped', 'b is held spend-capped on its stale reading');
    const res = await fetch(`http://127.0.0.1:${pport}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'claude-fable-5-1', max_tokens: 1, messages: [] }) });
    await res.text();
    return { status: res.status, hits, calls };
  } finally { proxy.close(); upstream.close(); }
}

test('W3r r6: through the proxy, a spend-capped sibling that a fresh read shows can serve stops the spend; the request is served', async () => {
  const r = await dryPoolRealRedeemer({ bUsage: { fiveHour: { utilization: 0.1 }, sevenDay: { utilization: 0.3 }, sevenDayFable: { utilization: 0.1 } } });
  assert.deepEqual(r.calls.offered, [['a', 'b']], 'the hook gets the whole offer, the capped sibling included');
  assert.ok(r.calls.read.includes('b'), 'b is read fresh');
  assert.deepEqual(r.calls.claim, [], 'nothing is spent');
  assert.equal(r.status, 200, 'selected again and served, not a 429');
  assert.equal(r.hits, 1);
});

test('W3r r6: control: through the proxy, a sibling still spend-capped after its fresh read leaves the pool dry: a is claimed on', async () => {
  const r = await dryPoolRealRedeemer({ bUsage: { fiveHour: { utilization: 0.1 }, sevenDay: { utilization: 0.3 }, sevenDayFable: { utilization: 1 } } });
  assert.deepEqual(r.calls.offered, [['a', 'b']]);
  assert.deepEqual(r.calls.claim, ['a']);
  assert.equal(r.status, 200, 'selected again against a, cleared, and served');
  assert.equal(r.hits, 1);
});

// ── W3r xreview round 7: the route is asked again right before the claim ─────────────────────────
// a is walled on Fable and holds a usable reset; b is walled too and holds none. While the status
// reads are out, the routing changes so that Fable may no longer go to a. (A `models` claim bars a
// seat only while another seat claims the model, hence b owning Fable in the second case.)
const OWNS_FABLE = { models: ['claude-fable-5-1'] };
for (const [label, aExtra, bExtra, change] of [
  ['an exclusive route moves Fable to another seat', {}, {}, (am) => am.setRoutes([{ name: 'fable-elsewhere', match: ['claude-fable-*'], accounts: ['b'] }])],
  ['its own models claim drops Fable while another seat still claims it', OWNS_FABLE, OWNS_FABLE, (am) => { am.accounts[0].models = ['claude-opus-5-5']; }],
]) {
  test(`W3r r7: ${label} during the status read: no claim`, async () => {
    const { am, redeemer, calls } = heldHarness({ accounts: [oauth('a', aExtra), oauth('b', bExtra)], onStatus: (_acc, mgr) => { change(mgr); return null; } });
    fableSpent(am.accounts[0], 6 * DAY);
    fableSpent(am.accounts[1], DAY);
    am.accounts[1].quota.resetCredits = { available: 0, applicable: 0, seenAt: Date.now() };
    assert.equal(am._routeAllows(am.accounts[0], FABLE.model), true, 'allowed when the walk starts');
    const r = await redeemer.maybeRedeemForPool(am.accounts, FABLE);
    assert.equal(am.unavailableReason(am.accounts[0], FABLE.model), 'quota', 'the verdict still names the window, not the route');
    assert.equal(r.redeemed, false);
    assert.match(r.reason, /route no longer allows this seat/);
    assert.deepEqual(calls.claim, []);
  });
}

test('W3r r7: control: the route unchanged during the status read, a is claimed on', async () => {
  const { am, redeemer, calls } = heldHarness({ accounts: [oauth('a')], onStatus: () => null });
  fableSpent(am.accounts[0], 6 * DAY);
  const r = await redeemer.maybeRedeemForPool(am.accounts, FABLE);
  assert.equal(r.redeemed, true);
  assert.deepEqual(calls.claim, ['a']);
});
