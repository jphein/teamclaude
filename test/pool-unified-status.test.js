import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';
import { modelFamily } from '../src/model.js';
import * as server from '../src/server.js';

const { createProxyServer, createProxyRequestListener } = server;
// read through the namespace so a missing export fails its own case, not the file
const poolUnifiedHeaders = (h) => server.poolUnifiedHeaders(h);
const dropped = () => server.POOL_DROPPED_UNIFIED_HEADERS ?? [];

// Claude Code walls a session from the SERVING seat's own
// anthropic-ratelimit-unified-* headers. A pool with other seats live is not at
// a wall, so while the request's model family has a live seat the client-bound
// copy says `anthropic-ratelimit-unified-status: allowed` and carries no
// per-seat reset, window status, utilization, claim, fallback or warning. At
// zero live seats for that family the upstream headers pass unchanged (a real
// wall). updateQuota always sees the full set. Errors (4xx/5xx) pass unchanged.

const HOUR = 3600_000;
const NOW_S = Math.floor(Date.now() / 1000);
const RESET_5H = String(NOW_S + 1800);
const RESET_7D = String(NOW_S + 3 * 86400);

// A 200 from a seat near the end of its 5h window: what made the client print
// "Usage limit reached · resets <time>" while the pool had live seats.
const SEAT = {
  'anthropic-ratelimit-unified-status': 'allowed_warning',
  'anthropic-ratelimit-unified-reset': RESET_5H,
  'anthropic-ratelimit-unified-5h-status': 'allowed_warning',
  'anthropic-ratelimit-unified-5h-utilization': '0.93',
  'anthropic-ratelimit-unified-5h-reset': RESET_5H,
  'anthropic-ratelimit-unified-5h-surpassed-threshold': '0.9',
  'anthropic-ratelimit-unified-7d-status': 'allowed',
  'anthropic-ratelimit-unified-7d-utilization': '0.4',
  'anthropic-ratelimit-unified-7d-reset': RESET_7D,
  'anthropic-ratelimit-unified-7d_oi-status': 'allowed',
  'anthropic-ratelimit-unified-7d_oi-utilization': '0.2',
  'anthropic-ratelimit-unified-7d_oi-reset': RESET_7D,
  'anthropic-ratelimit-unified-representative-claim': 'five_hour',
  'anthropic-ratelimit-unified-fallback': 'available',
  'anthropic-ratelimit-unified-fallback-percentage': '0.5',
  'anthropic-ratelimit-unified-warning': 'approaching_limit',
};
// Not the per-seat quota: left as they are (the overage family has its own switch, stripOverageHeaders).
const OTHER = {
  'anthropic-ratelimit-unified-overage-status': 'rejected',
  'anthropic-ratelimit-unified-upgrade-paths': 'extra_usage',
  'request-id': 'req_fixture',
  'x-fixture': 'kept',
};

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function upstreamWith(status, headers) {
  return http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(status < 400 ? { ok: true } : { type: 'error', error: { type: 'invalid_request_error', message: 'x' } }));
    });
  });
}

function seats(n, threshold = 0.98) {
  return new AccountManager(
    Array.from({ length: n }, (_, i) => ({ name: `s${i}`, type: 'oauth', accessToken: `t${i}`, refreshToken: `r${i}`, expiresAt: Date.now() + HOUR })),
    threshold,
  );
}

function spyUpdateQuota(am) {
  const seen = [];
  const orig = am.updateQuota.bind(am);
  am.updateQuota = (index, headers, ...rest) => { seen.push({ ...headers }); return orig(index, headers, ...rest); };
  return seen;
}

async function roundTrip(am, upstreamStatus, headers, model) {
  const upstream = upstreamWith(upstreamStatus, headers);
  const upstreamPort = await listen(upstream);
  const proxy = createProxyServer(am, { proxy: { apiKey: 'k' }, upstream: `http://127.0.0.1:${upstreamPort}` });
  const proxyPort = await listen(proxy);
  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, max_tokens: 8, messages: [] }),
    });
    await res.arrayBuffer();
    return res;
  } finally {
    proxy.close(); upstream.close();
  }
}

function assertPoolStatus(headers, label) {
  assert.equal(headers.get('anthropic-ratelimit-unified-status'), 'allowed', `${label}: the overall status is allowed`);
  for (const name of Object.keys(SEAT)) {
    if (name === 'anthropic-ratelimit-unified-status') continue;
    assert.equal(headers.get(name), null, `${label}: ${name} must not reach the client`);
  }
  for (const [name, value] of Object.entries(OTHER)) assert.equal(headers.get(name), value, `${label}: ${name} is kept`);
}

function assertUnchanged(headers, label) {
  for (const [name, value] of Object.entries({ ...SEAT, ...OTHER })) {
    assert.equal(headers.get(name), value, `${label}: ${name} passes unchanged`);
  }
}

test('POOL_DROPPED_UNIFIED_HEADERS lists every per-seat name in the fixture except the overall status', () => {
  for (const name of Object.keys(SEAT)) {
    if (name === 'anthropic-ratelimit-unified-status') continue;
    assert.ok(dropped().includes(name), `${name} is listed`);
  }
  assert.ok(!dropped().includes('anthropic-ratelimit-unified-status'));
  for (const name of Object.keys(OTHER)) assert.ok(!dropped().includes(name), `${name} is not listed`);
});

test('poolUnifiedHeaders: overall status allowed; every per-seat quota header dropped, others kept; the input untouched', () => {
  const input = { ...SEAT, ...OTHER, 'anthropic-ratelimit-unified-7d_sonnet-reset': RESET_7D };
  const copy = { ...input };
  const out = poolUnifiedHeaders(input);
  assert.deepEqual(input, copy, 'the input object is not modified');
  assert.deepEqual(out, { 'anthropic-ratelimit-unified-status': 'allowed', ...OTHER },
    'a window the list does not name yet (7d_sonnet) is dropped by its shape too');
});

test('poolUnifiedHeaders leaves a response with no unified quota headers as it is', () => {
  assert.deepEqual(poolUnifiedHeaders({ ...OTHER }), { ...OTHER });
});

test('liveSeatsForModel is live_by_model\'s count for the family; a model outside the families uses liveSeats', () => {
  const am = seats(2);
  am.markModelDenied(0, 'claude-sonnet');
  am.markModelDenied(1, 'claude-sonnet');
  const byModel = am.liveByModel().live_by_model;
  assert.equal(byModel.sonnet.live_seats, 0);
  assert.equal(byModel.opus.live_seats, 2);
  for (const [model, family] of [['claude-sonnet-4-5', 'sonnet'], ['claude-opus-4-5', 'opus'], ['claude-haiku-4-5', 'haiku'], ['claude-fable-5', 'fable']]) {
    assert.equal(am.liveSeatsForModel(model), byModel[family].live_seats, model);
  }
  assert.equal(am.liveSeatsForModel('gpt-x'), am.liveSeats().live_seats);
  assert.equal(am.liveSeatsForModel(null), am.liveSeats().live_seats);
});

test('a 200 from a seat at allowed_warning with live seats for the family: the client sees allowed, updateQuota the full set', async () => {
  const am = seats(2);
  const seen = spyUpdateQuota(am);
  const res = await roundTrip(am, 200, { ...SEAT, ...OTHER }, 'claude-opus-4-5');
  assert.equal(res.status, 200);
  assert.equal(am.liveSeatsForModel('claude-opus-4-5'), 2, 'fixture: both seats are still live');
  assertPoolStatus(res.headers, 'live 2');
  assert.ok(seen.length >= 1, 'updateQuota ran');
  const last = seen.at(-1);
  for (const [name, value] of Object.entries(SEAT)) assert.equal(last[name], value, `updateQuota saw ${name}`);
});

test('live_seats 0 for the family (a real wall): the upstream headers reach the client unchanged', async () => {
  const am = seats(2);
  am.liveSeatsForModel = () => 0;
  const res = await roundTrip(am, 200, { ...SEAT, ...OTHER }, 'claude-opus-4-5');
  assert.equal(res.status, 200);
  assertUnchanged(res.headers, 'live 0');
});

test('a seat whose own response bars it, the only seat: live 0 measured, not stubbed, so the headers pass unchanged', async () => {
  const am = seats(1, 0.9);   // the response's 5h utilization 0.93 is past this seat's threshold
  const res = await roundTrip(am, 200, { ...SEAT, ...OTHER }, 'claude-opus-4-5');
  assert.equal(res.status, 200);
  assert.equal(am.liveSeatsForModel('claude-opus-4-5'), 0, 'fixture: the seat is barred after its own response');
  assertUnchanged(res.headers, 'measured live 0');
});

test('a sonnet request when only opus has live seats is judged on sonnet\'s count', async () => {
  const asked = [];
  const stub = (am) => { am.liveSeatsForModel = (m) => { asked.push(m); return modelFamily(m) === 'opus' ? 2 : 0; }; return am; };
  const sonnet = await roundTrip(stub(seats(2)), 200, { ...SEAT, ...OTHER }, 'claude-sonnet-4-5');
  assert.equal(sonnet.status, 200);
  assert.ok(asked.includes('claude-sonnet-4-5'), `asked for the request's model: ${JSON.stringify(asked)}`);
  assertUnchanged(sonnet.headers, 'sonnet, 0 live');
  const opus = await roundTrip(stub(seats(2)), 200, { ...SEAT, ...OTHER }, 'claude-opus-4-5');
  assertPoolStatus(opus.headers, 'opus, 2 live');
});

test('an error response passes its unified headers unchanged even with live seats', async () => {
  const am = seats(2);
  const res = await roundTrip(am, 400, { ...SEAT, ...OTHER }, 'claude-opus-4-5');
  assert.equal(res.status, 400);
  assertUnchanged(res.headers, '400');
});

// A hard pin (a /tc-acct/ path, a TC_ACCT listener, an operator `switch --session` pin) is the one request rotation
// cannot move: its seat's own headers are the true state for it, so they reach the client unchanged even while
// another seat is live. Saying `allowed` there would hide the pinned seat's real limit.
async function pinnedRoundTrip(am, form, headers, model) {
  const upstream = upstreamWith(200, headers);
  const upstreamPort = await listen(upstream);
  if (form === 'session') am.sessionPins.set('sess-pin', 's0');
  const config = { proxy: { apiKey: 'k' }, upstream: `http://127.0.0.1:${upstreamPort}` };
  const proxy = form === 'TC_ACCT'
    ? http.createServer(createProxyRequestListener({ accountManager: am, upstream: config.upstream, config, forcedPin: 's0' }))
    : createProxyServer(am, config);
  const proxyPort = await listen(proxy);
  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}${form === 'path' ? '/tc-acct/s0' : ''}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(form === 'session' ? { 'x-claude-code-session-id': 'sess-pin' } : {}) },
      body: JSON.stringify({ model, max_tokens: 8, messages: [] }),
    });
    await res.arrayBuffer();
    return res;
  } finally {
    proxy.close(); upstream.close();
  }
}

for (const form of ['path', 'TC_ACCT', 'session']) {
  test(`a request pinned by ${form} to a seat near its wall gets that seat's own unified headers while another seat is live`, async () => {
    const am = seats(2);
    const res = await pinnedRoundTrip(am, form, { ...SEAT, ...OTHER }, 'claude-opus-4-5');
    assert.equal(res.status, 200);
    assert.ok(am.liveSeatsForModel('claude-opus-4-5') > 0, 'fixture: the other seat is still live');
    assertUnchanged(res.headers, `pinned by ${form}`);
  });
}
