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
import { inspectBody } from '../src/upstream-fetch.js';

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
 * (a credits body on a rejected 5h window), a [status, body, headers] triple,
 * or a function given the raw response.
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
      if (typeof verdict === 'function') {
        verdict(res);   // a raw answer: a held-open or broken body, a dropped socket
      } else if (verdict === 'ok') {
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

// ── xreview W3x r1 ──────────────────────────────────────────────────────────

/** Run `fn` with env vars set, restoring them after. */
async function withEnv(vars, fn) {
  /** @type {Record<string, string|undefined>} */
  const saved = {};
  for (const [k, v] of Object.entries(vars)) { saved[k] = process.env[k]; process.env[k] = String(v); }
  try { return await fn(); } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

/** Settles with 'hung' when `p` has not settled within `ms`. */
function within(p, ms) {
  /** @type {ReturnType<typeof setTimeout>|undefined} */
  let timer;
  const hung = new Promise(resolve => { timer = setTimeout(() => resolve('hung'), ms); });
  return Promise.race([p.then(v => ({ value: v }), e => ({ error: e })), hung]).finally(() => clearTimeout(timer));
}

test('r1 #1: a 429 body held open after its head is cancelled at the body-idle deadline, not waited on', async () => {
  await quiet(async () => {
    /** @type {Promise<boolean>|null} */
    let closed = null;
    await withEnv({ TEAMCLAUDE_UPSTREAM_BODY_TIMEOUT_MS: 200 }, () => withProxy(['a'], () => (res) => {
      res.writeHead(429, { 'content-type': 'application/json', 'x-should-retry': 'false' });
      res.write(creditsBody().slice(0, 20));   // part of a body, then nothing
      closed = new Promise(resolve => res.once('close', () => resolve(!res.writableEnded)));
    }, async ({ am, post }) => {
      const outcome = await within(post(FABLE).then(r => r.text()), 5000);
      assert.notEqual(outcome, 'hung', 'the request was not held on the open body');
      assert.equal(await closed, true, 'the proxy cancelled the upstream body');
      assert.equal(am.familyHold(am.accounts[0], FABLE), null, 'an unread body arms no hold');
    }));
  });
});

test('r1 #2: an oversized non-credits 429 body reaches the client whole', async () => {
  await quiet(async () => {
    const big = JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'x'.repeat(100 * 1024) } });
    await withProxy(['a', 'b'], () => [429, big, { 'x-should-retry': 'false' }], async ({ seen, post }) => {
      const r = await post(OPUS);
      assert.equal(r.status, 429);
      const text = await r.text();
      assert.equal(text.length, big.length, 'every byte past the inspection limit is relayed');
      assert.equal(text, big);
      assert.equal(seen.length, 1);
    });
  });
});

test('r1 #2: a 429 body that breaks off mid-read is not relayed as an empty answer', async () => {
  await quiet(async () => {
    await withProxy(['a'], () => (res) => {
      res.writeHead(429, { 'content-type': 'application/json', 'x-should-retry': 'false' });
      res.write('{"type":"error","error":{"message":"so');
      setTimeout(() => res.socket?.destroy(), 20);
    }, async ({ post }) => {
      const outcome = await within(post(OPUS).then(async r => ({ status: r.status, text: await r.text() })), 5000);
      assert.notEqual(outcome, 'hung');
      if ('value' in outcome) {
        assert.ok(!(outcome.value.status === 429 && outcome.value.text === ''), 'not the upstream status with an empty body');
      }
    });
  });
});

for (const [label, headers] of /** @type {Array<[string, Record<string, string>]>} */ ([
  ['no retry or rate-limit headers', {}],
  ['rate-limit headers that reject nothing', {
    'anthropic-ratelimit-unified-status': 'allowed',
    'anthropic-ratelimit-unified-5h-status': 'allowed', 'anthropic-ratelimit-unified-5h-utilization': '0.1',
  }],
  ['a bare unified rejection', { 'anthropic-ratelimit-unified-status': 'rejected' }],
])) {
  test(`r1 #3: a credits 429 with ${label} fails over and holds the family`, async () => {
    await quiet(async () => {
      await withProxy(['a', 'b'], (token) => (token === 't-a' ? [429, creditsBody(), headers] : 'ok'), async ({ am, seen, post }) => {
        const r = await post(FABLE);
        assert.equal(r.status, 200);
        assert.deepEqual(seen.map(s => s.token), ['t-a', 't-b']);
        assert.equal(am.familyHold(am.accounts[0], FABLE)?.reason, 'not-in-plan');
        assert.equal(am.isPaused(0), false, 'a plan refusal does not pause the account');
      });
    });
  });
}

test('r1 #3: a credits body on a rejected window still keeps the quota path without the no-retry header', async () => {
  await quiet(async () => {
    const headers = {
      'retry-after': '30', 'anthropic-ratelimit-unified-5h-status': 'rejected',
      'anthropic-ratelimit-unified-5h-reset': String(Math.floor(Date.now() / 1000) + 3600),
    };
    await withProxy(['a', 'b'], (token) => (token === 't-a' ? [429, creditsBody(), headers] : 'ok'), async ({ am, post }) => {
      assert.equal((await post(FABLE)).status, 200);
      assert.equal(am.familyHold(am.accounts[0], FABLE), null);
    });
  });
});

/** Hold both seats for Fable: a for an hour (re-checked first), b for a day. */
function holdBoth(am) {
  am.markFamilyRefused(0, FABLE, { reason: 'allowance-spent' });
  am.markFamilyRefused(1, FABLE, { reason: 'not-in-plan' });
}

/** The pool's answer after a failed re-check: a 429 naming the hour hold. */
async function assertPoolAnswer(r) {
  assert.equal(r.status, 429);
  const retryAfter = Number(r.headers.get('retry-after'));
  assert.ok(retryAfter > 3000 && retryAfter <= 3600, `the hour hold's retry-after, got ${retryAfter}`);
}

for (const [label, verdict] of /** @type {Array<[string, any]>} */ ([
  ['a retryable 429', [429, JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'Rate limited.' } }),
    { 'x-should-retry': 'true', 'retry-after': '4', 'anthropic-ratelimit-unified-5h-status': 'allowed' }]],
  ['a 503', [503, JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'Service unavailable.' } })]],
  ['a transport failure', (res) => { res.socket?.destroy(); }],
])) {
  test(`r1 #4: a re-check answered with ${label} sends nothing more and answers with the pool's hold`, async () => {
    await quiet(async () => {
      await withProxy(['a', 'b'], (token) => (token === 't-a' ? verdict : 'ok'), async ({ am, seen, post }) => {
        holdBoth(am);
        const t0 = Date.now();
        const r = await post(FABLE);
        assert.ok(Date.now() - t0 < 3000, 'no inline wait on a re-check (a throttle\'s 4 s retry-after is not absorbed)');
        await assertPoolAnswer(r);
        assert.deepEqual(seen.map(s => s.token), ['t-a'], 'one upstream send for the re-check');
      });
    });
  });
}

test('r1 #4: a 401 on a re-check refreshes the token and sends nothing more', async () => {
  await quiet(async () => {
    await withProxy(['a', 'b'], (token) => (token === 't-a' ? [401, '{}'] : 'ok'), async ({ am, seen, post }) => {
      am._refreshFn = async () => ({ accessToken: 't-a-fresh', refreshToken: 'r2', expiresAt: Date.now() + 3600_000 });
      holdBoth(am);
      const r = await post(FABLE);
      await assertPoolAnswer(r);
      assert.equal(am.accounts[0].credential, 't-a-fresh', 'refreshed for the next request');
      assert.deepEqual(seen.map(s => s.token), ['t-a']);
    });
  });
});

test('r1 #4: a seat that recovers while the re-check is out is not walked to: the re-check is terminal', async () => {
  await quiet(async () => {
    /** @type {AccountManager|null} */
    let manager = null;
    const behave = (/** @type {string} */ token) => {
      if (token !== 't-a') return 'ok';
      // b's hold ends while a's re-check is out (a plan change, an expiry)
      delete manager?.accounts[1].familyHolds?.fable;
      return [503, JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'Service unavailable.' } })];
    };
    await withProxy(['a', 'b'], behave, async ({ am, seen, post }) => {
      manager = am;
      holdBoth(am);
      const r = await post(FABLE);
      assert.equal(r.status, 429);
      assert.deepEqual(seen.map(s => s.token), ['t-a'], 'b is left for the next request');
      seen.length = 0;
      assert.equal((await post(FABLE)).status, 200);
      assert.deepEqual(seen.map(s => s.token), ['t-b']);
    });
  });
});

test('r1 #4: a re-check target that turns unhealthy before it is sent is not sent', async () => {
  await quiet(async () => {
    await withProxy(['a', 'b'], () => 'ok', async ({ am, seen, post }) => {
      holdBoth(am);
      const fresh = am.ensureTokenFresh.bind(am);
      am.ensureTokenFresh = async (/** @type {number} */ i, /** @type {any[]} */ ...rest) => {
        if (i === 0) quietSync(() => am.markRateLimited(0, 600));   // another request's 429 lands meanwhile
        return fresh(i, ...rest);
      };
      const r = await post(FABLE);
      assert.equal(r.status, 429);
      assert.deepEqual(seen, [], 'health is checked again after admission, not only capBars');
    });
  });
});

test('r1 #5: two unknown ids sharing their first 64 characters are held apart; an overlong or odd id is not held', () => {
  const am = new AccountManager([account('a')], 0.98);
  const stem = 'z'.repeat(64);
  quietSync(() => {
    assert.ok(am.markFamilyRefused(0, `${stem}-one`) > Date.now());
    assert.equal(am.unavailableReason(am.accounts[0], `${stem}-one`), 'credits-required');
    assert.equal(am.unavailableReason(am.accounts[0], `${stem}-two`), null, 'a shared 64-character prefix is not the same model');
    assert.equal(am.unavailableReason(am.accounts[0], stem), null);
    assert.equal(am.markFamilyRefused(0, 'q'.repeat(129)), null, 'an overlong id holds nothing');
    assert.equal(am.markFamilyRefused(0, 'bad id\nwith spaces'), null, 'an id outside the model-id characters holds nothing');
    assert.equal(am.unavailableReason(am.accounts[0], 'q'.repeat(129)), null);
  });
});

test('r1 #6: a canary in upstream\'s refusal text or in a seat\'s token is in no hold and no log line', async () => {
  // Token-shaped at run time only: no key-like literal in the source.
  const CANARY = ['sk', 'ant', 'oat01', 'CANARY'.repeat(3)].join('-');
  const SEAT_MARK = 'seat-canary-marker';
  await quiet(async (lines) => {
    const body = creditsBody({ message: `Usage credits are required for this model. ${CANARY}` });
    await withProxy(['a', 'b'], (token) => (token === 't-a' ? [429, body] : 'ok'), async ({ am, post }) => {
      am.accounts[1].accessToken = SEAT_MARK;
      am.accounts[1].credential = SEAT_MARK;
      assert.equal((await post(FABLE)).status, 200);
      assert.ok(am.familyHold(am.accounts[0], FABLE));
      const held = JSON.stringify(am.accounts[0].familyHolds);
      assert.equal(held.includes('CANARY'), false, 'the hold keeps no upstream text');
      const logged = lines.join('\n');
      assert.ok(logged.includes('needs usage credits'), 'the hold line was logged');
      assert.equal(logged.includes(CANARY), false);
      assert.equal(logged.includes(SEAT_MARK), false);
    });
  });
});

// ── xreview r2 ──────────────────────────────────────────────────────────────

const BARE_REJECTION = { 'anthropic-ratelimit-unified-status': 'rejected' };

test('r2 #1: a family credits refusal with a bare unified rejection leaves no account-wide rejection: the seat still serves Opus', async () => {
  await quiet(async () => {
    const behave = (/** @type {string} */ token, /** @type {string} */ model) => (model === FABLE ? [429, creditsBody(), BARE_REJECTION] : 'ok');
    await withProxy(['a'], behave, async ({ am, seen, post }) => {
      const r = await post(FABLE);
      assert.equal(r.status, 429, 'the one seat\'s refusal is relayed');
      assert.equal(am.familyHold(am.accounts[0], FABLE)?.reason, 'not-in-plan');
      assert.notEqual(am.accounts[0].quota.unifiedStatus, 'rejected', 'no account-wide rejection stored');
      assert.equal(am.unavailableReason(am.accounts[0], OPUS), null, 'Opus is still served by this seat');
      seen.length = 0;
      assert.equal((await post(OPUS)).status, 200);
      assert.deepEqual(seen.map(s => s.token), ['t-a']);
    });
  });
});

test('r2 #1: a request credits refusal with a bare unified rejection is relayed and leaves no account-wide rejection', async () => {
  await quiet(async () => {
    const fast = creditsBody({ message: 'Usage credits are required for fast mode.' });
    const behave = (/** @type {string} */ token, /** @type {string} */ model) => (model === FABLE ? [429, fast, BARE_REJECTION] : 'ok');
    await withProxy(['a'], behave, async ({ am, seen, post }) => {
      const r = await post(FABLE);
      assert.equal(r.status, 429);
      assert.match(await r.text(), /fast mode/);
      assert.equal(am.familyHold(am.accounts[0], FABLE), null, 'a request refusal holds no family');
      assert.notEqual(am.accounts[0].quota.unifiedStatus, 'rejected');
      seen.length = 0;
      assert.equal((await post(OPUS)).status, 200);
      assert.deepEqual(seen.map(s => s.token), ['t-a']);
    });
  });
});

test('r2 #1 (pin): a 429 whose body times out before a verdict is read still stores its rejection, as before', async () => {
  await quiet(async () => {
    await withEnv({ TEAMCLAUDE_UPSTREAM_BODY_TIMEOUT_MS: 200 }, () => withProxy(['a'], () => (res) => {
      res.writeHead(429, { 'content-type': 'application/json', ...BARE_REJECTION });
      res.write('{"type":"error"');   // part of a body, then nothing
    }, async ({ am, post }) => {
      const outcome = await within(post(OPUS).then(r => r.text()), 5000);
      assert.notEqual(outcome, 'hung');
      assert.equal(am.accounts[0].quota.unifiedStatus, 'rejected', 'no verdict was read: the headers stand');
    }));
  });
});

test('r2 #1 (pin): a bare unified rejection with no credits body still lands on the account as before', async () => {
  await quiet(async () => {
    const throttle = JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'out' } });
    await withProxy(['a'], () => [429, throttle, { ...BARE_REJECTION, 'retry-after': '3600' }], async ({ am, post }) => {
      assert.equal((await post(OPUS)).status, 429);
      assert.equal(am.accounts[0].quota.unifiedStatus, 'rejected', 'not a credits verdict: the quota update still runs');
    });
  });
});

/** A local stand-in model on loopback; `hits` counts the requests it answered. */
async function withStandIn(fn, extra = {}) {
  const hits = [];
  const local = http.createServer((req, res) => {
    req.resume();   // the body is drained, not asserted on: `hits` records only that the stand-in was asked
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/tokenize') { res.end(JSON.stringify({ tokens: [1, 2, 3] })); return; }
      hits.push(req.url);
      res.end(JSON.stringify({ id: 'l1', type: 'message', role: 'assistant', model: 'local', content: [{ type: 'text', text: 'stand-in' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  const port = await listen(local);
  try {
    await fn({ hits, failover: { enabled: true, url: `http://127.0.0.1:${port}`, afterSeconds: 20, standInClients: ['(shared key)'], ...extra } });
  } finally { local.closeAllConnections(); local.close(); }
}

test('r2 #2: with failover.standInClients set, a failed terminal re-check answers with the pool\'s 429, never the stand-in', async () => {
  await quiet(async () => {
    await withStandIn(async ({ hits, failover }) => {
      const down = [503, JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'Service unavailable.' } })];
      await withProxy(['a', 'b'], (token) => (token === 't-a' ? down : 'ok'), async ({ am, seen, post }) => {
        holdBoth(am);
        const r = await post(FABLE);
        await assertPoolAnswer(r);
        assert.deepEqual(seen.map(s => s.token), ['t-a'], 'the one re-check');
        assert.deepEqual(hits, [], 'no stand-in answer, no stand-in request');
      }, { failover });
    }, { afterSeconds: 0 });   // eligible at once: only the terminal guard keeps the stand-in out
  });
});

test('r2 #2: with failover.standInClients set, a terminal re-check is still terminal when the wall breaks meanwhile: no stand-in', async () => {
  await quiet(async () => {
    await withStandIn(async ({ hits, failover }) => {
      /** @type {AccountManager|null} */
      let manager = null;
      const behave = (/** @type {string} */ token) => {
        if (token !== 't-a') return 'ok';
        // b's hold ends while a's re-check is out, but b is out of quota: no wall, still nothing to serve
        if (manager) { delete manager.accounts[1].familyHolds?.fable; manager.accounts[1].quota.unifiedStatus = 'rejected'; }
        return [503, JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'Service unavailable.' } })];
      };
      await withProxy(['a', 'b'], behave, async ({ am, seen, post }) => {
        manager = am;
        holdBoth(am);
        const r = await post(FABLE);
        assert.equal(r.status, 429);
        assert.deepEqual(seen.map(s => s.token), ['t-a']);
        assert.deepEqual(hits, [], 'no stand-in answer after the terminal re-check');
      }, { failover });
    }, { afterSeconds: 0 });
  });
});

test('r2 #2: with failover.standInClients set, a family wall with no seat to re-check answers 429 at once, never the stand-in', async () => {
  await quiet(async () => {
    await withStandIn(async ({ hits, failover }) => {
      await withProxy(['a'], () => 'ok', async ({ am, seen, post }) => {
        am.markFamilyRefused(0, FABLE, { reason: 'not-in-plan' });
        am.accounts[0].credentialRejectedUntil = Date.now() + 600_000;   // held AND not re-checkable
        const r = await post(FABLE);
        assert.equal(r.status, 429);
        assert.deepEqual(seen, []);
        assert.deepEqual(hits, [], 'no stand-in answer, no stand-in request');
      }, { failover });
    });
  });
});

test('r2 #2 (control): the same stand-in config still answers a dry pool that is not a family wall', async () => {
  await quiet(async () => {
    await withStandIn(async ({ hits, failover }) => {
      await withProxy(['a'], () => 'ok', async ({ am, seen, post }) => {
        am.accounts[0].credentialRejectedUntil = Date.now() + 600_000;   // no hold: an ordinary dry pool
        am.accounts[0].quota.unifiedStatus = 'rejected';
        const r = await post(OPUS);
        assert.equal(r.status, 200, 'the stand-in answered');
        assert.equal(hits.length, 1);
        assert.deepEqual(seen, []);
      }, { failover });
    });
  });
});

test('r2 #3: inspectBody rejects at the idle deadline even when the stream\'s cancel never settles', async () => {
  let cancelled = 0;
  // A body whose reader never yields a byte and whose cancel never settles (a
  // stand-in or adapter body: server.js inspects anything with a getReader).
  const stuck = /** @type {any} */ ({
    getReader: () => ({
      read: () => new Promise(() => {}),
      cancel: () => { cancelled += 1; return new Promise(() => {}); },
      releaseLock() {},
    }),
  });
  const t0 = Date.now();
  const outcome = await Promise.race([
    inspectBody(stuck, 1024, 150).then(() => 'resolved', (/** @type {any} */ e) => e),
    new Promise(resolve => setTimeout(() => resolve('hung'), 3000)),
  ]);
  assert.notEqual(outcome, 'hung', 'the rejection reached the caller');
  assert.notEqual(outcome, 'resolved');
  assert.equal(/** @type {any} */ (outcome).code, 'TEAMCLAUDE_BODY_TIMEOUT');
  assert.ok(Date.now() - t0 < 1500, `within the idle deadline, took ${Date.now() - t0} ms`);
  assert.ok(cancelled >= 1, 'the stream was told to cancel');
});

// ── r3 #1: a deferred quota store never overwrites a verdict from a response observed LATER on the account ──────
// A JSON 429 (bare unified rejection, not a credits body) is inspected before its quota is stored. While its body
// is still out, a 200 that says `allowed` comes back on the same seat and stores at once. A's store, when its body
// ends (or its read times out), must not put the older rejection over the newer allowed verdict. The moment A's
// headers came back is am.release's first call (forwardRequest's finally, right after the fetch), so the order is
// exact, not timed.
const ALLOWED = { 'anthropic-ratelimit-unified-status': 'allowed' };
const THROTTLE = JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'out' } });

/** Upstream: the first request (A) is a held-open 429; every later one answers `later`. `finishA()` ends A's body. */
function heldThenLater(/** @type {any} */ later) {
  /** @type {import('node:http').ServerResponse|null} */
  let a = null;
  let n = 0;
  return {
    behave: () => (n++ === 0
      ? (/** @type {import('node:http').ServerResponse} */ res) => {
        a = res;
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '3600', ...BARE_REJECTION });   // relayed at once, not waited out
        res.write(THROTTLE.slice(0, 15));
      }
      : later),
    finishA: () => { a?.end(THROTTLE.slice(15)); },
  };
}

/** Resolves when am.release has been called `count` times (a response's headers are back). */
function releases(/** @type {any} */ am, count) {
  const orig = am.release.bind(am);
  let calls = 0;
  /** @type {() => void} */
  let done = () => {};
  const reached = new Promise(resolve => { done = () => resolve(undefined); });
  am.release = (/** @type {any[]} */ ...args) => { const r = orig(...args); if (++calls === count) done(); return r; };
  return reached;
}

test('r3 #1: an inspected 429 whose body ends after a later 200 stored `allowed` does not overwrite it', async () => {
  await quiet(async () => {
    const up = heldThenLater([200, '{}', ALLOWED]);
    await withProxy(['a'], up.behave, async ({ am, post }) => {
      const headersBack = releases(am, 1);
      const aDone = post(OPUS).then(r => r.text());
      await headersBack;                                   // A's headers observed; its body is held open
      assert.equal((await post(OPUS)).status, 200);        // B: observed later, stores `allowed` at once
      assert.equal(am.accounts[0].quota.unifiedStatus, 'allowed');
      up.finishA();
      assert.notEqual(await within(aDone, 5000), 'hung');
      assert.equal(am.accounts[0].quota.unifiedStatus, 'allowed', 'the older rejection did not overwrite the newer verdict');
    });
  });
});

test('r3 #1: an inspected 429 whose read times out after a later 200 stored `allowed` does not overwrite it', async () => {
  await quiet(async () => {
    const up = heldThenLater([200, '{}', ALLOWED]);
    await withEnv({ TEAMCLAUDE_UPSTREAM_BODY_TIMEOUT_MS: 1500 }, () => withProxy(['a'], up.behave, async ({ am, post }) => {
      const headersBack = releases(am, 1);
      const aDone = post(OPUS).then(r => r.text(), e => e);
      await headersBack;
      assert.equal((await post(OPUS)).status, 200);
      assert.notEqual(await within(aDone, 6000), 'hung', 'A ended at its read deadline');
      assert.equal(am.accounts[0].quota.unifiedStatus, 'allowed', 'the timed-out read stored nothing over the newer verdict');
    }));
  });
});

test('r3 #1 (control): a 200 observed BEFORE the inspected 429 does not stop the 429 storing its rejection', async () => {
  await quiet(async () => {
    let n = 0;
    await withProxy(['a'], () => (n++ === 0 ? [200, '{}', ALLOWED] : [429, THROTTLE, { ...BARE_REJECTION }]), async ({ am, post }) => {
      assert.equal((await post(OPUS)).status, 200);
      assert.equal(am.accounts[0].quota.unifiedStatus, 'allowed');
      await post(OPUS).then(r => r.text());
      assert.equal(am.accounts[0].quota.unifiedStatus, 'rejected', 'the newer 429 stores its verdict, as before');
    });
  });
});

// ── r4 #1: a later response with NO rate-limit headers states no verdict, so it never outranks an inspected 429's ──
// The seat says `allowed` first. Then a JSON 429 (bare unified rejection) is inspected, its body held open; while it
// is out a 503 with no rate-limit headers comes back on the same seat. When A's body ends (or its read times out),
// its rejection is the newest verdict there is and must be stored.
const NO_QUOTA_503 = [503, JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'busy' } }), {}];

/** Upstream: a 200 `allowed` first, then a held-open 429 (A, finishA ends it), then `later` for every request. */
function allowedHeldThenLater(/** @type {any} */ later) {
  const inner = heldThenLater(later);
  let m = 0;
  return { behave: () => (m++ === 0 ? [200, '{}', ALLOWED] : inner.behave()), finishA: inner.finishA };
}

test('r4 #1: an inspected 429 whose body ends after a later headerless 503 still stores its rejection', async () => {
  await quiet(async () => {
    const up = allowedHeldThenLater(NO_QUOTA_503);
    await withProxy(['a'], up.behave, async ({ am, post }) => {
      assert.equal((await post(OPUS)).status, 200);
      assert.equal(am.accounts[0].quota.unifiedStatus, 'allowed');
      const headersBack = releases(am, 1);
      const aDone = post(OPUS).then(r => r.text());
      await headersBack;                                   // A's headers observed; its body is held open
      assert.notEqual(await within(post(OPUS).then(r => r.status), 5000), 'hung');   // B: a 503 with no quota headers
      assert.equal(am.accounts[0].quota.unifiedStatus, 'allowed', 'the headerless 503 changed no verdict');
      up.finishA();
      assert.notEqual(await within(aDone, 5000), 'hung');
      assert.equal(am.accounts[0].quota.unifiedStatus, 'rejected', 'the 429 is the newest verdict and is stored');
    });
  });
});

test('r4 #1: an inspected 429 whose read times out after a later headerless 503 still stores its rejection', async () => {
  await quiet(async () => {
    const up = allowedHeldThenLater(NO_QUOTA_503);
    await withEnv({ TEAMCLAUDE_UPSTREAM_BODY_TIMEOUT_MS: 1500 }, () => withProxy(['a'], up.behave, async ({ am, post }) => {
      assert.equal((await post(OPUS)).status, 200);
      const headersBack = releases(am, 1);
      const aDone = post(OPUS).then(r => r.text(), e => e);
      await headersBack;
      assert.notEqual(await within(post(OPUS).then(r => r.status), 5000), 'hung');
      assert.notEqual(await within(aDone, 6000), 'hung', 'A ended at its read deadline');
      assert.equal(am.accounts[0].quota.unifiedStatus, 'rejected', 'the timed-out read stores the rejection');
    }));
  });
});

// ── r4 #2: the order belongs to the account, not to its index ──────────────────────────────────────────────────
// a stores twice at index 0; then b's JSON 429 is inspected at index 1, its body held open; a is removed, so b slides
// to index 0 while its body is out. b's store must be judged against b's own order, not against what a stored at the
// index b now holds. account.disabled steers which seat serves.
test('r4 #2: a removal that renumbers the seat whose inspected 429 is in flight does not skip its store', async () => {
  await quiet(async () => {
    const held = heldThenLater(null);
    await withProxy(['a', 'b'], (token) => (token === 't-a' ? [200, '{}', ALLOWED] : held.behave()), async ({ am, post }) => {
      am.accounts[1].disabled = true;                      // a serves twice: two stores at index 0
      assert.equal((await post(OPUS)).status, 200);
      assert.equal((await post(OPUS)).status, 200);
      am.accounts[1].disabled = false;
      am.accounts[0].disabled = true;                      // b serves: its 429 is observed at index 1
      const b = am.accounts[1];
      const headersBack = releases(am, 1);
      const bDone = post(OPUS).then(r => r.text());
      await headersBack;
      am.removeAccount(0);                                 // b slides to index 0 while its body is out
      assert.equal(b.index, 0);
      held.finishA();
      assert.notEqual(await within(bDone, 5000), 'hung');
      assert.equal(b.quota.unifiedStatus, 'rejected', "b's rejection is stored, not skipped against a's order");
    });
  });
});

// ── W4c (upstream e6a4fdf), fork: a usage-credits hold is no usage window ───
//
// The all-exhausted 429 states a usage limit only when a usage window holds the
// pool. A family hold (credits required) is not one: when it outlasts a spent
// 5-hour window it is the reason, and the refusal names no window. When the
// window outlasts the hold, the window is the reason again.
test('a usage-credits family hold outlasting a spent 5-hour window names no usage window; a shorter one leaves the window', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  quietSync(() => {
    const am = new AccountManager([account('a')], 0.98);
    Object.assign(am.accounts[0].quota, { unified5h: 1, unified5hReset: Date.now() + 2 * 3600_000 });
    am.markFamilyRefused(0, FABLE, { reason: 'not-in-plan' });
    const held = retryWait(am, am.accounts, FABLE);
    assert.equal(held.resetAt, am.familyHold(am.accounts[0], FABLE)?.until, 'the account frees when the 24 h hold lifts');
    assert.equal(held.window, null, 'and that is not a usage limit');

    const am2 = new AccountManager([account('b')], 0.98);
    const session = Date.now() + 3 * 3600_000;
    Object.assign(am2.accounts[0].quota, { unified5h: 1, unified5hReset: session });
    am2.markFamilyRefused(0, FABLE, { reason: 'allowance-spent' });
    assert.deepEqual(retryWait(am2, am2.accounts, FABLE), { seconds: 3 * 3600, resetAt: session, window: 'five_hour' });
  });
});
