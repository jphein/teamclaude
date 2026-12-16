// W3x: upstream a10aab7 ported by behaviour. A 429 "Usage credits are required
// for this model." (x-should-retry: false) sits the account out of that model
// family only (24 h when the plan lacks it, 1 h when the included allowance is
// spent) and fails the request over; with no account left that can serve the
// family, the client gets upstream's own refusal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountManager, FAMILY_REFUSAL_HOLD_SECONDS } from '../src/account-manager.js';
import { createProxyServer, retryWait } from '../src/server.js';
import { creditsRequiredRefusal, CREDITS_REQUIRED_MESSAGE } from '../src/credits-required.js';

const FABLE = 'claude-fable-5-2';
const OPUS = 'claude-opus-4-8';
const listen = (server) => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const account = (name) => ({ name, type: 'oauth', accessToken: `t-${name}`, refreshToken: 'r', expiresAt: Date.now() + 3600_000 });
const enc = (o) => Buffer.from(JSON.stringify(o));

/** Upstream's credits refusal body. */
function creditsBody({ model = FABLE, allowance = false, message = CREDITS_REQUIRED_MESSAGE, code = 'credits_required' } = {}) {
  /** @type {Record<string, any>} */
  const details = { error_code: code };
  if (model) details.model = model;
  if (allowance) details.exhausted_included_allowance = true;
  return JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message, details } });
}

/**
 * A proxy over `names` and an upstream whose answer per seat token and model
 * is `behave(token, model)`: 'ok', 'credits', 'allowance', 'credits-window'
 * (a credits body on a rejected 5h window), or a [status, body, headers] triple.
 */
async function withProxy(names, behave, fn, config = {}) {
  /** @type {Array<{ token: string|undefined, model: string, advisor: string|null }>} */
  const seen = [];
  const upstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}');
      const model = parsed.model;
      const token = String(req.headers.authorization || '').replace(/^Bearer /, '');
      seen.push({ token, model, advisor: null });
      const verdict = behave(token, model);
      if (verdict === 'ok') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, served: token }));
      } else if (verdict === 'credits' || verdict === 'allowance') {
        res.writeHead(429, { 'content-type': 'application/json', 'x-should-retry': 'false', 'request-id': `req_${token}` });
        res.end(creditsBody({ allowance: verdict === 'allowance', model }));
      } else if (verdict === 'credits-window') {
        res.writeHead(429, {
          'content-type': 'application/json', 'x-should-retry': 'false', 'retry-after': '30',
          'anthropic-ratelimit-unified-5h-status': 'rejected',
          'anthropic-ratelimit-unified-5h-reset': String(Math.floor(Date.now() / 1000) + 3600),
        });
        res.end(creditsBody({ model }));
      } else {
        const [status, text, headers = {}] = verdict;
        res.writeHead(status, { 'content-type': 'application/json', ...headers });
        res.end(text);
      }
    });
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager(names.map(account), 0.98, { refreshFn: async () => { throw new Error('no refresh'); } });
  const proxy = createProxyServer(am, { proxy: { apiKey: 'k' }, upstream: `http://127.0.0.1:${upstreamPort}`, ...config });
  const proxyPort = await listen(proxy);
  const post = (model, path = '/v1/messages') => fetch(`http://127.0.0.1:${proxyPort}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model, messages: [] }),
  });
  try { await fn({ am, seen, post }); } finally {
    proxy.closeAllConnections();
    upstream.closeAllConnections();
    proxy.close();
    upstream.close();
  }
}

/** Run `fn` synchronously with console.log captured; its throw is the test's. */
function quietSync(fn) {
  const log = console.log;
  console.log = () => {};
  try { return fn(); } finally { console.log = log; }
}

/** Run with console.log captured. */
async function quiet(fn) {
  const log = console.log;
  const lines = [];
  console.log = (...a) => { lines.push(a.join(' ')); };
  try { return await fn(lines); } finally { console.log = log; }
}

// ── the classifier ──────────────────────────────────────────────────────────

test('classifier: a plan refusal names the model and why; an option refusal is "request"; anything else is null', () => {
  assert.deepEqual(creditsRequiredRefusal(429, enc(JSON.parse(creditsBody()))),
    { model: FABLE, reason: 'not-in-plan', detail: CREDITS_REQUIRED_MESSAGE });
  assert.equal(creditsRequiredRefusal(429, enc(JSON.parse(creditsBody({ allowance: true })))).reason, 'allowance-spent');
  assert.equal(creditsRequiredRefusal(429, enc(JSON.parse(creditsBody({ model: null })))).model, null);
  // the exact message with no code, or the code without the wording: not a family verdict
  assert.equal(creditsRequiredRefusal(429, enc(JSON.parse(creditsBody({ code: 'other' })))), 'request');
  assert.equal(creditsRequiredRefusal(429, enc(JSON.parse(creditsBody({ message: 'Usage credits are required for fast mode.' })))), 'request');
  // unrelated
  assert.equal(creditsRequiredRefusal(429, enc({ type: 'error', error: { type: 'rate_limit_error', message: 'Usage credits are required for fast mode.' } })), null);
  assert.equal(creditsRequiredRefusal(403, enc(JSON.parse(creditsBody()))), null, 'only the 429 is classified');
  assert.equal(creditsRequiredRefusal(429, Buffer.from('not json')), null);
  assert.equal(creditsRequiredRefusal(429, null), null);
  assert.equal(creditsRequiredRefusal(429, enc({ error: 'x' })), null);
  // upstream's wording is bounded and sanitised before it is kept
  const long = creditsRequiredRefusal(429, enc({ error: { message: 'Usage credits are required for this model.\u001b[2J' + 'x'.repeat(500), details: { error_code: 'credits_required' } } }));
  assert.ok(typeof long === 'object' && long && long.detail.length === 200 && !/\u001b/.test(long.detail));
});

// ── the account manager: a family hold on the family-bucket exclusion ──────

test('a hold bars only that family, 24 h when not in plan, 1 h when the allowance is spent; extends, never shortens', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const am = new AccountManager([account('a'), account('b')], 0.98);
  quietSync(() => {
    const until = am.markFamilyRefused(0, FABLE, { reason: 'not-in-plan' });
    assert.equal(until, 1_000_000 + FAMILY_REFUSAL_HOLD_SECONDS['not-in-plan'] * 1000);
    assert.equal(FAMILY_REFUSAL_HOLD_SECONDS['not-in-plan'], 24 * 3600);
    assert.equal(FAMILY_REFUSAL_HOLD_SECONDS['allowance-spent'], 3600);
    assert.equal(am.unavailableReason(am.accounts[0], FABLE), 'credits-required');
    assert.equal(am.unavailableReason(am.accounts[0], 'claude-fable-5-1'), 'credits-required', 'the family, not the id');
    assert.equal(am.unavailableReason(am.accounts[0], OPUS), null, 'other families still served');
    assert.equal(am.unavailableReason(am.accounts[0], OPUS, FABLE), 'credits-required', 'an advisor in the family is barred too');
    assert.equal(am.unavailableReason(am.accounts[0], FABLE, null, { ignoreFamilyHold: true }), null);
    // a shorter hold does not shorten a longer one
    assert.equal(am.markFamilyRefused(0, FABLE, { reason: 'allowance-spent' }), until);
    const b = am.markFamilyRefused(1, FABLE, { reason: 'allowance-spent' });
    assert.equal(b, 1_000_000 + 3600_000);
    t.mock.timers.tick(3600_000);
    assert.equal(am.unavailableReason(am.accounts[1], FABLE), null, 'the 1 h hold has ended');
    assert.equal(am.unavailableReason(am.accounts[0], FABLE), 'credits-required', 'the 24 h one has not');
    t.mock.timers.tick(23 * 3600_000);
    assert.equal(am.unavailableReason(am.accounts[0], FABLE), null);
    assert.equal(am.accounts[0].familyHolds.fable, undefined, 'expiry is consumed');
  });
});

test('a model outside the named families is held by its exact id; holds are bounded', () => {
  const am = new AccountManager([account('a')], 0.98);
  quietSync(() => {
    am.markFamilyRefused(0, 'gizmo-1');
    assert.equal(am.unavailableReason(am.accounts[0], 'gizmo-1'), 'credits-required');
    assert.equal(am.unavailableReason(am.accounts[0], 'gizmo-2'), null, 'one unknown id never bars another');
    for (let i = 0; i < 40; i++) am.markFamilyRefused(0, `gizmo-x${i}`);
    am.markFamilyRefused(0, FABLE);
    assert.ok(Object.keys(am.accounts[0].familyHolds).length <= 16);
    assert.equal(am.unavailableReason(am.accounts[0], FABLE), 'credits-required', 'a named family always finds room');
  });
});

test('selection, the hop picker and capBars skip a held account for that family only; a pin and the re-check pass', () => {
  const am = new AccountManager([account('a'), account('b')], 0.98);
  quietSync(() => {
    am.markFamilyRefused(0, FABLE);
    assert.equal(am.getActiveAccount(null, FABLE)?.name, 'b');
    assert.equal(am.getActiveAccount(null, OPUS)?.name, 'a', 'the held account still serves other families');
    assert.equal(am.pickAlternate(new Set([1]), FABLE), null);
    assert.equal(am.pickAlternate(new Set([1]), OPUS)?.name, 'a');
    const a = am.accounts[0];
    assert.equal(am.capBars(a, FABLE), 'credits-required');
    assert.equal(am.capBars(a, OPUS), null);
    assert.equal(am.capBars(a, FABLE, null, { pinned: true }), null);
    assert.equal(am.capBars(a, FABLE, null, { ignoreFamilyHold: true }), null);
    assert.equal(am.capBars(a, OPUS, FABLE), null, 'an advisor-only hold is left to selection');
  });
});

test('a served request clears the hold only when it was sent after the hold was armed', () => {
  const am = new AccountManager([account('a')], 0.98);
  quietSync(() => {
    const a = am.accounts[0];
    const before = a.familyHoldEpoch || 0;
    am.markFamilyRefused(0, FABLE);
    am.clearFamilyRefused(a, FABLE, before);
    assert.equal(am.unavailableReason(a, FABLE), 'credits-required', 'a request sent before the refusal proves nothing');
    am.clearFamilyRefused(a, FABLE, a.familyHoldEpoch);
    assert.equal(am.unavailableReason(a, FABLE), null);
  });
});

test('retryWait names the hold\'s end for a pool that sits the family out', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 5_000_000 });
  const am = new AccountManager([account('a'), account('b')], 0.98);
  quietSync(() => {
    am.markFamilyRefused(0, FABLE, { reason: 'allowance-spent' });
    am.markFamilyRefused(1, FABLE, { reason: 'not-in-plan' });
    const wait = retryWait(am, am.accounts, FABLE);
    assert.equal(wait.seconds, 3600, 'the soonest hold');
    assert.equal(wait.resetAt, 5_000_000 + 3600_000);
    assert.equal(retryWait(am, am.accounts, OPUS, FABLE).seconds, 3600, 'an advisor hold counts too');
  });
});

// ── the request path ────────────────────────────────────────────────────────

test('a credits 429 fails over: the client gets the other seat\'s answer, never the 429, and the seat sits out the family', async () => {
  await quiet(async (lines) => {
    await withProxy(['a', 'b'], (token, model) => (token === 't-a' && model === FABLE ? 'credits' : 'ok'), async ({ am, seen, post }) => {
      const r = await post(FABLE);
      assert.equal(r.status, 200);
      assert.deepEqual(await r.json(), { ok: true, served: 't-b' });
      assert.deepEqual(seen.map(s => s.token), ['t-a', 't-b']);
      assert.equal(am.unavailableReason(am.accounts[0], FABLE), 'credits-required');
      const hold = am.familyHold(am.accounts[0], FABLE);
      assert.ok(hold && hold.until - Date.now() > 23 * 3600_000, 'not in plan: 24 h');
      // the next Fable request goes straight to b; Opus still goes to a
      seen.length = 0;
      assert.equal((await post(FABLE)).status, 200);
      assert.equal((await (await post(OPUS)).json()).served, 't-a');
      assert.deepEqual(seen.map(s => s.token), ['t-b', 't-a']);
    });
    assert.ok(lines.some(l => /429 on "a" — Fable needs usage credits \(not-in-plan\); out of rotation for Fable until/.test(l)), lines.join('\n'));
  });
});

test('allowance spent: the hold is 1 h', async () => {
  await quiet(async () => {
    await withProxy(['a', 'b'], (token) => (token === 't-a' ? 'allowance' : 'ok'), async ({ am, post }) => {
      assert.equal((await post(FABLE)).status, 200);
      const hold = am.familyHold(am.accounts[0], FABLE);
      assert.ok(hold && hold.reason === 'allowance-spent');
      assert.ok(hold.until - Date.now() <= 3600_000 && hold.until - Date.now() > 3500_000);
    });
  });
});

test('the client never sees the 429 while any seat can serve: two refuse, the third serves', async () => {
  await quiet(async () => {
    await withProxy(['a', 'b', 'c'], (token) => (token === 't-c' ? 'ok' : 'credits'), async ({ am, seen, post }) => {
      const r = await post(FABLE);
      assert.equal(r.status, 200);
      assert.equal((await r.json()).served, 't-c');
      assert.deepEqual(seen.map(s => s.token), ['t-a', 't-b', 't-c']);
      assert.equal(am.unavailableReason(am.accounts[1], FABLE), 'credits-required');
    });
  });
});

test('with no seat left that can serve the family, the client gets upstream\'s own refusal, as it came', async () => {
  await quiet(async () => {
    await withProxy(['a', 'b'], () => 'credits', async ({ am, seen, post }) => {
      const r = await post(FABLE);
      assert.equal(r.status, 429);
      assert.equal(r.headers.get('x-should-retry'), 'false');
      assert.equal(r.headers.get('request-id'), 'req_t-b', 'the last refusal, headers and all');
      const body = await r.json();
      assert.equal(body.error.details.error_code, 'credits_required');
      assert.equal(body.error.message, CREDITS_REQUIRED_MESSAGE);
      assert.deepEqual(seen.map(s => s.token), ['t-a', 't-b'], 'each seat asked once');
      assert.equal(am.unavailableReason(am.accounts[0], FABLE), 'credits-required');
      assert.equal(am.unavailableReason(am.accounts[1], FABLE), 'credits-required');
    });
  });
});

test('a pool already sitting the family out asks one seat again, the hold that ends first, and relays its answer', async () => {
  await quiet(async () => {
    await withProxy(['a', 'b'], () => 'credits', async ({ am, seen, post }) => {
      am.markFamilyRefused(0, FABLE, { reason: 'not-in-plan' });
      am.markFamilyRefused(1, FABLE, { reason: 'allowance-spent' });
      const r = await post(FABLE);
      assert.equal(r.status, 429);
      assert.equal((await r.json()).error.details.error_code, 'credits_required');
      assert.deepEqual(seen.map(s => s.token), ['t-b'], 'one re-check, to the hold that ends first');
      // a second request re-checks again, once (no loop, no wait)
      seen.length = 0;
      const t0 = Date.now();
      assert.equal((await post(FABLE)).status, 429);
      assert.ok(seen.length === 1 && Date.now() - t0 < 5000);
    });
  });
});

test('a re-check the plan now serves is answered, and ends that seat\'s hold', async () => {
  await quiet(async () => {
    await withProxy(['a', 'b'], (token) => (token === 't-b' ? 'ok' : 'credits'), async ({ am, seen, post }) => {
      am.markFamilyRefused(0, FABLE, { reason: 'not-in-plan' });
      am.markFamilyRefused(1, FABLE, { reason: 'allowance-spent' });
      const r = await post(FABLE);
      assert.equal(r.status, 200);
      assert.deepEqual(seen.map(s => s.token), ['t-b']);
      assert.equal(am.unavailableReason(am.accounts[1], FABLE), null, 'served: back in rotation for Fable');
      assert.equal(am.unavailableReason(am.accounts[0], FABLE), 'credits-required');
    });
  });
});

test('a wall with no seat healthy enough to re-check answers at once: no long hold, retry-after at the hold\'s end', async () => {
  await quiet(async () => {
    await withProxy(['a', 'b'], () => 'ok', async ({ am, seen, post }) => {
      am.markFamilyRefused(0, FABLE, { reason: 'allowance-spent' });
      am.markFamilyRefused(1, FABLE, { reason: 'allowance-spent' });
      am.pauseAccount(0, 600);
      am.pauseAccount(1, 600);
      const t0 = Date.now();
      const r = await post(FABLE);
      assert.equal(r.status, 429);
      assert.ok(Date.now() - t0 < 5000, 'holdSeconds does not hold a family wall');
      assert.ok(Number(r.headers.get('retry-after')) > 3000, 'the hold names the wait');
      assert.equal(seen.length, 0);
    }, { holdSeconds: 10 });
  });
});

test('a pool that is not all sitting the family out takes the ordinary path: a spent seat is waited for, not answered with credits', async () => {
  await quiet(async () => {
    await withProxy(['a', 'b'], (token) => (token === 't-a' ? 'credits' : 'ok'), async ({ am, seen, post }) => {
      am.markRateLimited(1, 3600);
      const r = await post(FABLE);
      assert.equal(r.status, 429);
      const body = await r.json();
      assert.notEqual(body.error?.details?.error_code, 'credits_required', 'b will serve after its window: the pool answer, not a credits verdict');
      assert.equal(body.error.type, 'rate_limit_error');
      assert.deepEqual(seen.map(s => s.token), ['t-a']);
    });
  });
});

test('one re-check per request, whatever it answers', async () => {
  await quiet(async () => {
    await withProxy(['a', 'b'], () => 'credits-window', async ({ am, seen, post }) => {
      am.markFamilyRefused(0, FABLE, { reason: 'allowance-spent' });
      am.markFamilyRefused(1, FABLE, { reason: 'not-in-plan' });
      const r = await post(FABLE);
      assert.equal(r.status, 429);
      assert.deepEqual(seen.map(s => s.token), ['t-a'], 'the spent window rotates, and the second held seat is not asked');
    });
  });
});

test('a pin never fails over: its credits refusal is relayed at once, and a pin reaches a held seat', async () => {
  await quiet(async () => {
    await withProxy(['a', 'b'], (token) => (token === 't-a' ? 'credits' : 'ok'), async ({ am, seen, post }) => {
      const r = await post(FABLE, '/tc-acct/a/v1/messages');
      assert.equal(r.status, 429);
      assert.equal((await r.json()).error.details.error_code, 'credits_required');
      assert.deepEqual(seen.map(s => s.token), ['t-a']);
      assert.equal(am.unavailableReason(am.accounts[0], FABLE), 'credits-required');
      seen.length = 0;
      await post(FABLE, '/tc-acct/a/v1/messages');
      assert.deepEqual(seen.map(s => s.token), ['t-a'], 'the hold does not stop a pin');
    });
  });
});

test('a credits body on a rejected window keeps the quota path; an option refusal is relayed untouched', async () => {
  await quiet(async () => {
    await withProxy(['a', 'b'], (token) => (token === 't-a' ? 'credits-window' : 'ok'), async ({ am, post }) => {
      const r = await post(FABLE);
      assert.equal(r.status, 200, 'rotated by the quota path');
      assert.equal(am.familyHold(am.accounts[0], FABLE), null, 'a spent window is not a family hold');
    });
    const fast = JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: CREDITS_REQUIRED_MESSAGE } });
    await withProxy(['a', 'b'], (token) => (token === 't-a' ? [429, fast, { 'x-should-retry': 'false' }] : 'ok'), async ({ am, seen, post }) => {
      const r = await post(FABLE);
      assert.equal(r.status, 429);
      assert.equal(await r.text(), fast);
      assert.deepEqual(seen.map(s => s.token), ['t-a'], 'not failed over');
      assert.equal(am.familyHold(am.accounts[0], FABLE), null);
    });
  });
});

test('a no-retry 429 that is not about credits still reaches the client with its body intact', async () => {
  await quiet(async () => {
    const other = JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'something else' } });
    await withProxy(['a', 'b'], () => [429, other, { 'x-should-retry': 'false', 'request-id': 'req_x' }], async ({ seen, post }) => {
      const r = await post(OPUS);
      assert.equal(r.status, 429);
      assert.equal(await r.text(), other);
      assert.equal(r.headers.get('request-id'), 'req_x');
      assert.equal(seen.length, 1);
    });
  });
});
