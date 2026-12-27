import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDirSync } from '../test-helpers/tmp.js';
import zlib from 'node:zlib';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer, liveSeatsFor } from '../src/server.js';

// API-key overflow through the real proxy: when no Claude seat can serve, the request goes to the
// Anthropic API on the overflow key (here a stub API on loopback, reached through the code hook
// apiOverflowOrigin; configuration cannot move it). The key in these tests is an obvious fake that
// matches no real key pattern.
const FAKE_KEY = 'fake-overflow-key-for-tests-only';

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function keyFile(mode = 0o600, content = `${FAKE_KEY}\n`) {
  const dir = tmpDirSync('tc-overflow-');
  const file = path.join(dir, 'api.key');
  fs.writeFileSync(file, content, { mode });
  fs.chmodSync(file, mode);
  return { dir, file };
}

async function setup({ exhausted = true, overflow = undefined, apiMode = 'json', apiStatus = 200, apiError = null, failover = null, keyMode = 0o600, keyPath = undefined, seatStatus = 200, seatRetryAfter = '3600', accounts = null, extra = {}, capped = false, seatCap = null, viaBase = null, ovExtra = {}, apiDown = false } = {}) {
  const kf = keyFile(keyMode);
  const apiSeen = []; const seatSeen = []; const localSeen = []; const elsewhereSeen = [];
  const elsewhere = http.createServer((req, res) => { elsewhereSeen.push({ url: req.url, headers: req.headers }); req.resume(); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"type":"message","content":[]}'); });
  const ep = await listen(elsewhere);
  /** @type {any[]} */
  const hung = [];
  const api = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; }); req.on('end', () => {
      apiSeen.push({ url: req.url, method: req.method, headers: req.headers, body: raw });
      if (apiMode === 'redirect') { res.writeHead(303, { location: 'http://127.0.0.1:' + ep + '/v1/messages' }); res.end(); return; }
      if (apiStatus !== 200) {
        res.writeHead(apiStatus, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: apiError ?? { type: apiStatus === 404 ? 'not_found_error' : 'invalid_request_error', message: `model: ${JSON.parse(raw).model}` } }));
        return;
      }
      if (apiMode === 'slow-json') {
        // the whole answer (a large prompt) after 400 ms: for a plain request the headers come only then (round 3 B3)
        setTimeout(() => {
          if (res.destroyed) return;
          res.writeHead(200, { 'content-type': 'application/json', 'request-id': 'req_api_1' });
          res.end(JSON.stringify({ id: 'm1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], usage: { input_tokens: 200000, output_tokens: 5000 } }));
        }, 400);
        return;
      }
      if (apiMode === 'bare-cut') {
        // a 200 and its headers, then the connection drops before any event: no usage was read.
        res.writeHead(200, { 'content-type': 'text/event-stream', 'request-id': 'req_api_1' });
        res.flushHeaders();
        setTimeout(() => res.socket?.destroy(), 30);
        return;
      }
      if (apiMode === 'hang' || apiMode === 'cut') {
        // message_start (a large prompt), then nothing: 'hang' never ends, 'cut' drops the connection.
        res.writeHead(200, { 'content-type': 'text/event-stream', 'request-id': 'req_api_1' });
        res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'm1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], usage: { input_tokens: 200000, output_tokens: 1 } } })}\n\n`);
        if (apiMode === 'cut') setTimeout(() => res.socket?.destroy(), 30);
        else hung.push(res);
        return;
      }
      if (apiMode === 'sse') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'request-id': 'req_api_1' });
        res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'm1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], usage: { input_tokens: 120, output_tokens: 1, cache_read_input_tokens: 30 } } })}\n\n`);
        res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'from the api' } })}\n\n`);
        res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 42 } })}\n\n`);
        res.end(`event: message_stop\ndata: {"type":"message_stop"}\n\n`);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', 'request-id': 'req_api_1' });
      res.end(JSON.stringify({ id: 'm1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'from the api' }], usage: { input_tokens: 100, output_tokens: 7 } }));
    });
  });
  const seat = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; }); req.on('end', () => {
      let msg; try { msg = JSON.parse(raw); } catch { msg = null; }
      if (!msg) { res.writeHead(400, { 'content-type': 'application/json' }); res.end('{}'); return; }
      seatSeen.push({ url: req.url, headers: req.headers });
      res.writeHead(seatStatus, { 'content-type': 'application/json', ...(seatStatus === 429 ? { 'retry-after': seatRetryAfter } : {}) });
      res.end(JSON.stringify({ id: 's1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'from a seat' }], usage: { input_tokens: 10, output_tokens: 3 } }));
    });
  });
  const local = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; }); req.on('end', () => {
      if (req.url === '/tokenize') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ tokens: [1, 2, 3] })); return; }
      localSeen.push(raw);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'l1', type: 'message', role: 'assistant', model: 'local', content: [{ type: 'text', text: 'local' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  const [ap, sp, lp] = [await listen(api), await listen(seat), await listen(local)];
  // apiDown: the API's port refuses connections (nothing listens there any more)
  if (apiDown) await new Promise((r) => api.close(r));
  const am = new AccountManager(accounts ?? [{ name: 'a', type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3600_000 }], 0.98);
  if (seatCap != null) am.accounts[0].maxUsage = seatCap;
  if (exhausted) { am.accounts[0].quota.unified5h = 1; am.accounts[0].quota.unified5hReset = Date.now() + 3 * 3600_000; am.accounts[0].probing = false; }
  // Stopped only by the operator's own usage cap: under its quota, over its maxUsage.
  if (capped) { am.accounts[0].maxUsage = 0.5; Object.assign(am.accounts[0].quota, { unified5h: 0.6, unified5hReset: Date.now() + 3 * 3600_000, unified7d: 0.6, unified7dReset: Date.now() + 72 * 3600_000 }); am.accounts[0].probing = false; }
  am._nextProbeAt = Date.now() + 3600_000;
  const ov = overflow === undefined ? { enabled: true, keyFile: keyPath ?? kf.file, dailyUsdCap: 100, ...ovExtra } : overflow;
  // viaBase: the API stub is reached through overflow.baseUrl (its origin plus this path), with no test seam.
  if (viaBase != null && ov) ov.baseUrl = `http://127.0.0.1:${ap}${viaBase}`;
  const config = {
    proxy: { apiKey: 'k' }, upstream: `http://127.0.0.1:${sp}`,
    ...(ov ? { overflow: ov } : {}),
    ...extra,
    ...(failover ? { failover: { enabled: true, url: `http://127.0.0.1:${lp}`, afterSeconds: 0, standInClients: ['(shared key)'], ...failover } } : {}),
  };
  const logs = []; const orig = console.log; const origErr = console.error;
  console.log = (...a) => { logs.push(a.join(' ')); };
  console.error = (...a) => { logs.push(a.join(' ')); };
  const proxy = createProxyServer(am, config, viaBase != null ? {} : { apiOverflowOrigin: `http://127.0.0.1:${ap}` });
  const port = await listen(proxy);
  return {
    am, apiSeen, seatSeen, localSeen, elsewhereSeen, logs, kf,
    post: (body = MSG, headers = {}, signal = undefined) => fetch(`http://127.0.0.1:${port}/v1/messages?beta=true`, {
      method: 'POST', signal,
      headers: { 'content-type': 'application/json', 'x-api-key': 'k', authorization: 'Bearer client-oauth-token', 'anthropic-version': '2023-06-01', 'anthropic-beta': 'oauth-2025-04-20,some-beta-flag', cookie: 'c=1', ...headers },
      body: JSON.stringify(body),
    }),
    postRaw: (bytes, headers = {}) => fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'k', 'anthropic-version': '2023-06-01', ...headers }, body: bytes,
    }),
    quota: () => fetch(`http://127.0.0.1:${port}/teamclaude/quota`, { headers: { 'x-api-key': 'k' } }).then((r) => r.json()),
    status: () => fetch(`http://127.0.0.1:${port}/teamclaude/status`, { headers: { 'x-api-key': 'k' } }).then((r) => r.json()),
    close() { console.log = orig; console.error = origErr; for (const h of hung) h.destroy(); proxy.closeAllConnections?.(); api.closeAllConnections?.(); proxy.close(); api.close(); seat.close(); local.close(); elsewhere.close(); fs.rmSync(kf.dir, { recursive: true, force: true }); },
  };
}
const MSG = { model: 'claude-opus-5-5', max_tokens: 20, messages: [{ role: 'user', content: 'hi' }] };

function noKeyInLogs(t) {
  assert.ok(!t.logs.some((l) => l.includes(FAKE_KEY)), 'the key never reaches a log line');
}

test('pool walled: the request goes to the API with x-api-key and no OAuth, and is counted as api', async () => {
  const t = await setup();
  try {
    const res = await t.post();
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-teamclaude-overflow'), 'api');
    assert.equal(body.content[0].text, 'from the api');
    assert.equal(t.seatSeen.length, 0, 'no seat was asked');
    assert.equal(t.apiSeen.length, 1);
    const h = t.apiSeen[0].headers;
    assert.equal(h['x-api-key'], FAKE_KEY, 'the overflow key, not the client\'s proxy key');
    assert.equal(h.authorization, undefined, 'no OAuth bearer on the API path');
    assert.equal(h.cookie, undefined);
    assert.equal(h['anthropic-beta'], 'some-beta-flag', 'the OAuth beta flag is taken out, the rest kept');
    assert.equal(t.apiSeen[0].url, '/v1/messages?beta=true');
    assert.equal(JSON.parse(t.apiSeen[0].body).model, 'claude-opus-5-5', 'the model name passes through');
    const q = await t.quota();
    assert.equal(q.overflow.enabled, true);
    assert.equal(q.overflow.key_file_ok, true);
    assert.equal(q.overflow.since_start.api.requests, 1);
    assert.equal(q.overflow.since_start.api.input_tokens, 100);
    assert.equal(q.overflow.since_start.api.output_tokens, 7);
    assert.equal(q.overflow.today.api.requests, 1);
    assert.equal(q.overflow.since_start.pool.requests, 0);
    assert.equal(q.overflow.since_start.api_share, 1);
    const st = await t.status();
    assert.equal(st.overflow.since_start.api.requests, 1, '/teamclaude/status carries it too (the dashboard reads status)');
    assert.ok(t.logs.some((l) => /API OVERFLOW: no Claude seat can serve/.test(l)), t.logs.join('\n'));
    noKeyInLogs(t);
  } finally { t.close(); }
});

test('a seat free: served by the pool, the API never asked, counted as pool', async () => {
  const t = await setup({ exhausted: false });
  try {
    const res = await t.post();
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.content[0].text, 'from a seat');
    assert.equal(res.headers.get('x-teamclaude-overflow'), null);
    assert.equal(t.apiSeen.length, 0);
    assert.equal(t.seatSeen.length, 1);
    const q = await t.quota();
    assert.equal(q.overflow.since_start.pool.requests, 1);
    assert.equal(q.overflow.since_start.pool.input_tokens, 10);
    assert.equal(q.overflow.since_start.api.requests, 0);
  } finally { t.close(); }
});

test('per request: walled goes to the API; the moment a seat serves, the next request goes to the pool', async () => {
  const t = await setup();
  try {
    assert.equal((await (await t.post()).json()).content[0].text, 'from the api');
    t.am.accounts[0].quota.unified5h = 0.1;
    assert.equal((await (await t.post()).json()).content[0].text, 'from a seat');
    assert.equal(t.apiSeen.length, 1);
    assert.equal(t.seatSeen.length, 1);
  } finally { t.close(); }
});

test('no key file: a clear log line, no crash, the usual 429; the API never asked', async () => {
  const t = await setup({ keyPath: '/nonexistent-dir-for-tests/api.key' });
  try {
    const res = await t.post();
    await res.text();
    assert.equal(res.status, 429);
    assert.equal(t.apiSeen.length, 0);
    assert.ok(t.logs.some((l) => /API overflow refused: overflow\.keyFile \/nonexistent-dir-for-tests\/api\.key cannot be read \(ENOENT\)/.test(l)), t.logs.join('\n'));
    const q = await t.quota();
    assert.equal(q.overflow.key_file_ok, false);
    assert.match(q.overflow.last_refusal, /ENOENT/);
  } finally { t.close(); }
});

test('a key file others can read is refused, naming the mode, never the key', async () => {
  const t = await setup({ keyMode: 0o644 });
  try {
    const res = await t.post();
    await res.text();
    assert.equal(res.status, 429);
    assert.equal(t.apiSeen.length, 0);
    assert.ok(t.logs.some((l) => /readable by others \(mode 644/.test(l)), t.logs.join('\n'));
    noKeyInLogs(t);
  } finally { t.close(); }
});

test('a 4xx about this request (a model the key cannot use) is relayed as it came, not held or turned into 429', async () => {
  for (const status of [400, 404]) {
    const t = await setup({ apiStatus: status });
    try {
      const res = await t.post({ ...MSG, model: 'claude-not-on-this-key' });
      const body = await res.json();
      assert.equal(res.status, status);
      assert.match(body.error.message, /claude-not-on-this-key/);
      assert.equal(res.headers.get('x-teamclaude-overflow'), 'api');
      const q = await t.quota();
      assert.equal(q.overflow.since_start.api.requests, 0, 'an error is not counted as served');
    } finally { t.close(); }
  }
});

test('the API failing (401, 429, 503) is not relayed: the usual 429 goes out', async () => {
  for (const status of [401, 429, 503]) {
    const t = await setup({ apiStatus: status });
    try {
      const res = await t.post();
      await res.text();
      assert.equal(res.status, 429, `API ${status}`);
      assert.equal(res.headers.get('x-teamclaude-overflow'), null);
      assert.ok(t.logs.some((l) => new RegExp(`API overflow: the API answered ${status}`).test(l)), t.logs.join('\n'));
    } finally { t.close(); }
  }
});

test('order: the API before the local stand-in; the stand-in only when the API cannot answer', async () => {
  const a = await setup({ failover: {} });
  try {
    const res = await a.post();
    assert.equal((await res.json()).content[0].text, 'from the api');
    assert.equal(a.localSeen.length, 0, 'the stand-in was not asked');
  } finally { a.close(); }
  const b = await setup({ failover: {}, apiStatus: 503 });
  try {
    const res = await b.post();
    await res.text();
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-teamclaude-failover') != null, true, 'the stand-in answered');
    assert.equal(b.apiSeen.length, 1);
    assert.equal(b.localSeen.length, 1);
  } finally { b.close(); }
});

test('streamed: the event stream is relayed and its usage counted (message_start input, message_delta output)', async () => {
  const t = await setup({ apiMode: 'sse' });
  try {
    const res = await t.post({ ...MSG, stream: true });
    const text = await res.text();
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/event-stream/);
    assert.match(text, /from the api/);
    assert.match(text, /message_stop/);
    const q = await t.quota();
    assert.equal(q.overflow.since_start.api.input_tokens, 120);
    assert.equal(q.overflow.since_start.api.cache_read_input_tokens, 30);
    assert.equal(q.overflow.since_start.api.output_tokens, 42);
  } finally { t.close(); }
});

test('off unless configured: no overflow block, the usual 429 and nothing sent to the API', async () => {
  const t = await setup({ overflow: null });
  try {
    const res = await t.post();
    await res.text();
    assert.equal(res.status, 429);
    assert.equal(t.apiSeen.length, 0);
    assert.equal((await t.quota()).overflow.enabled, false);
  } finally { t.close(); }
});

test('per-client: a client outside overflow.clients gets the usual 429', async () => {
  const kf = keyFile();
  try {
    const u = await setup({ overflow: { enabled: true, keyFile: kf.file, clients: ['some-lane'] } });
    try {
      const res = await u.post();
      await res.text();
      assert.equal(res.status, 429);
      assert.equal(u.apiSeen.length, 0);
    } finally { u.close(); }
    const x = await setup({ overflow: { enabled: true, keyFile: kf.file, excludeClients: ['(shared key)'] } });
    try {
      const res = await x.post();
      await res.text();
      assert.equal(res.status, 429);
      assert.equal(x.apiSeen.length, 0);
    } finally { x.close(); }
  } finally { fs.rmSync(kf.dir, { recursive: true, force: true }); }
});

test('a redirect from the API is not followed: the key goes nowhere else, the usual 429 goes out', async () => {
  const t = await setup({ apiMode: 'redirect' });
  try {
    const res = await t.post();
    await res.text();
    assert.equal(res.status, 429);
    assert.equal(t.elsewhereSeen.length, 0, 'nothing reached the redirect target');
    assert.ok(t.logs.some((l) => /API overflow: the API could not be reached/.test(l)), t.logs.join('\n'));
    noKeyInLogs(t);
  } finally { t.close(); }
});

test('a seat answering 429 with a long retry-after: the same request goes to the API, not back to the client as 429', async () => {
  const t = await setup({ exhausted: false, seatStatus: 429 });
  try {
    const res = await t.post();
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.content[0].text, 'from the api');
    assert.ok(t.seatSeen.length >= 1, 'the seat was asked first');
    assert.equal(t.apiSeen.length, 1);
  } finally { t.close(); }
});

test('a seat in a short burst pause (retry-after of a second) is still live: no wall, the API is never asked', async () => {
  const t = await setup({ exhausted: false, seatStatus: 429, seatRetryAfter: '1' });
  try {
    const res = await t.post();
    await res.text();
    assert.equal(t.apiSeen.length, 0, 'a seat back within seconds is no wall');
    assert.ok(t.seatSeen.length >= 1);
    assert.notEqual(res.headers.get('x-teamclaude-overflow'), 'api');
  } finally { t.close(); }
});

test('two seats, the first answering a long retry-after: the other still counts as live, so the API is not asked', async () => {
  const t = await setup({ exhausted: false, seatStatus: 429, accounts: [
    { name: 'a', type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3600_000 },
    { name: 'b', type: 'oauth', accessToken: 't2', refreshToken: 'r2', expiresAt: Date.now() + 3600_000 },
  ] });
  try {
    const res = await t.post();
    await res.text();
    assert.equal(t.apiSeen.length, 0, 'a seat this request did not try is still a live seat');
    assert.notEqual(res.headers.get('x-teamclaude-overflow'), 'api');
  } finally { t.close(); }
});

test('a 402 billing_error from the API is an overflow failure: the usual 429, one line saying the key is out of credit', async () => {
  const t = await setup({ apiStatus: 402, apiError: { type: 'billing_error', message: 'billing problem detail' } });
  try {
    const res = await t.post();
    await res.text();
    assert.equal(res.status, 429, 'not relayed as a hard 4xx');
    assert.equal(t.apiSeen.length, 1);
    assert.ok(t.logs.some((l) => /out of credit/.test(l) && /402/.test(l)), t.logs.join('\n'));
    assert.ok(!t.logs.some((l) => l.includes('billing problem detail')), 'the error body is never logged');
    noKeyInLogs(t);
  } finally { t.close(); }
});

test('a 400 "credit balance is too low" is an overflow failure too; another 400 is still relayed', async () => {
  const t = await setup({ apiStatus: 400, apiError: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } });
  try {
    const res = await t.post();
    await res.text();
    assert.equal(res.status, 429);
    assert.ok(t.logs.some((l) => /out of credit/.test(l) && /400/.test(l)), t.logs.join('\n'));
    assert.ok(!t.logs.some((l) => l.includes('Your credit balance')), 'the error body is never logged');
  } finally { t.close(); }
  const u = await setup({ apiStatus: 400 });
  try {
    const res = await u.post();
    const body = await res.json();
    assert.equal(res.status, 400, 'a 400 about the request itself is relayed');
    assert.equal(body.error.type, 'invalid_request_error');
  } finally { u.close(); }
});

test('a gzip body the family pass decoded goes to the API without content-encoding', async () => {
  const t = await setup({ extra: { fable: { allow: ['some-other-client'] } } });
  try {
    const res = await t.postRaw(zlib.gzipSync(JSON.stringify({ model: 'claude-fable-5-1', max_tokens: 20, messages: [{ role: 'user', content: 'hi' }] })), { 'content-encoding': 'gzip' });
    await res.text();
    assert.equal(res.status, 200);
    assert.equal(t.apiSeen.length, 1);
    assert.equal(t.apiSeen[0].headers['content-encoding'], undefined, 'the body is plain JSON now');
    assert.equal(JSON.parse(t.apiSeen[0].body).model, 'claude-opus-5-5', 'the rewritten body');
  } finally { t.close(); }
});

test('a gzip body nothing decoded keeps its content-encoding', async () => {
  const t = await setup();
  try {
    const res = await t.postRaw(zlib.gzipSync(JSON.stringify(MSG)), { 'content-encoding': 'gzip' });
    await res.text();
    assert.equal(t.apiSeen.length, 1);
    assert.equal(t.apiSeen[0].headers['content-encoding'], 'gzip');
  } finally { t.close(); }
});

test('overflow.dailyUsdCap: once today\'s API spend reaches it, the overflow stops for the day and /quota says capped', async () => {
  const kf = keyFile();
  const u = await setup({ overflow: { enabled: true, keyFile: kf.file, dailyUsdCap: 0.0001 } });
  try {
    const first = await u.post();
    await first.text();
    assert.equal(first.status, 200, 'under the cap: served by the API');
    const q1 = await u.quota();
    assert.ok(q1.overflow.today.api.usd > 0.0001, `spend counted at list price: ${q1.overflow.today.api.usd}`);
    const second = await u.post();
    await second.text();
    assert.equal(second.status, 429, 'at the cap: the usual path');
    assert.equal(u.apiSeen.length, 1, 'the API was not asked again');
    const q2 = await u.quota();
    assert.equal(q2.overflow.capped, true);
    assert.equal(q2.overflow.daily_usd_cap, 0.0001);
    assert.equal(u.logs.filter((l) => /dailyUsdCap/.test(l) && /reached/.test(l)).length, 1, 'one line, not one per request');
    await (await u.post()).text();
    assert.equal(u.logs.filter((l) => /dailyUsdCap/.test(l) && /reached/.test(l)).length, 1);
  } finally { u.close(); fs.rmSync(kf.dir, { recursive: true, force: true }); }
});

test('enabled with no dailyUsdCap: a warning at start; none when it is set', async () => {
  const kf = keyFile();
  const t = await setup({ overflow: { enabled: true, keyFile: kf.file } });
  try {
    assert.ok(t.logs.some((l) => /overflow\.dailyUsdCap is not set/.test(l)), t.logs.join('\n'));
    const q = await t.quota();
    assert.equal(q.overflow.daily_usd_cap, null);
    assert.equal(q.overflow.capped, false);
  } finally { t.close(); fs.rmSync(kf.dir, { recursive: true, force: true }); }
  const u = await setup();
  try { assert.ok(!u.logs.some((l) => /overflow\.dailyUsdCap is not set/.test(l))); } finally { u.close(); }
});

test('a seat stopped only by the operator\'s own cap is not a wall, unless overflow.includeCapped', async () => {
  const t = await setup({ exhausted: false, capped: true });
  try {
    const res = await t.post();
    await res.text();
    assert.notEqual(res.headers.get('x-teamclaude-overflow'), 'api');
    assert.equal(t.apiSeen.length, 0, 'the key is not spent past an operator cap');
  } finally { t.close(); }
  const kf = keyFile();
  const u = await setup({ exhausted: false, capped: true, overflow: { enabled: true, keyFile: kf.file, dailyUsdCap: 100, includeCapped: true } });
  try {
    const res = await u.post();
    await res.text();
    assert.equal(res.headers.get('x-teamclaude-overflow'), 'api');
    assert.equal(u.apiSeen.length, 1);
  } finally { u.close(); fs.rmSync(kf.dir, { recursive: true, force: true }); }
});

test('overflow.models: a model outside the list takes the usual path; per-model counts in /quota', async () => {
  const kf = keyFile();
  const t = await setup({ overflow: { enabled: true, keyFile: kf.file, dailyUsdCap: 100, models: ['claude-opus-5-5'] } });
  try {
    const no = await t.post({ ...MSG, model: 'claude-sonnet-5-5' });
    await no.text();
    assert.equal(no.status, 429);
    assert.equal(t.apiSeen.length, 0);
    const yes = await t.post();
    await yes.text();
    assert.equal(yes.headers.get('x-teamclaude-overflow'), 'api');
    const q = await t.quota();
    assert.deepEqual(q.overflow.policy.models, ['claude-opus-5-5']);
    const m = q.overflow.today.api_models['claude-opus-5-5'];
    assert.equal(m.requests, 1);
    assert.equal(m.input_tokens, 100);
    assert.ok(m.usd > 0);
    assert.equal(q.overflow.since_start.api_models['claude-opus-5-5'].requests, 1);
  } finally { t.close(); fs.rmSync(kf.dir, { recursive: true, force: true }); }
});

test('an unusable key file or a failing API is logged once per reason, not once per request', async () => {
  const t = await setup({ keyPath: '/nonexistent/dir/api.key' });
  try {
    for (let i = 0; i < 3; i++) await (await t.post()).text();
    assert.equal(t.logs.filter((l) => /API overflow refused/.test(l)).length, 1, t.logs.join('\n'));
  } finally { t.close(); }
  const u = await setup({ apiStatus: 503 });
  try {
    for (let i = 0; i < 3; i++) await (await u.post()).text();
    assert.equal(u.apiSeen.length, 3, 'every request still tries the API');
    assert.equal(u.logs.filter((l) => /API overflow: the API answered 503/.test(l)).length, 1, u.logs.join('\n'));
  } finally { u.close(); }
});

test('a spent seat that also carries an operator cap is a wall: the overflow serves (round 2 B1)', async () => {
  const t = await setup({ seatCap: 0.9 });
  try {
    const res = await t.post();
    await res.text();
    assert.equal(res.headers.get('x-teamclaude-overflow'), 'api', 'maxUsage 0.9 with the five-hour window at 1.0: walled by its own quota');
    assert.equal(t.apiSeen.length, 1);
  } finally { t.close(); }
});

test('a capped seat with quota left still holds the overflow back (the B1 control)', async () => {
  const t = await setup({ exhausted: false, capped: true });
  try {
    await (await t.post()).text();
    assert.equal(t.apiSeen.length, 0);
  } finally { t.close(); }
});

/** Post a streamed request, read until the first bytes arrive, then drop it. @param {any} t */
async function postAndDrop(t) {
  const ac = new AbortController();
  const res = await t.post({ ...MSG, stream: true }, {}, ac.signal);
  if (res.headers.get('x-teamclaude-overflow') !== 'api') { await res.text(); return res; }
  const reader = res.body.getReader();
  await reader.read();
  ac.abort();
  await reader.cancel().catch(() => {});
  return res;
}

test('streams dropped by the client are counted, so the daily cap holds (round 2 B2)', async () => {
  const kf = keyFile();
  const t = await setup({ apiMode: 'hang', overflow: { enabled: true, keyFile: kf.file, dailyUsdCap: 0.01 } });
  try {
    for (let i = 0; i < 5; i++) {
      await postAndDrop(t);
      for (let w = 0; w < 50 && (await t.quota()).overflow.today.api.requests < 1; w++) await new Promise((r) => setTimeout(r, 20));
    }
    const q = await t.quota();
    assert.ok(q.overflow.today.api.usd > 0, `today_usd=${q.overflow.today.api.usd}`);
    assert.ok(q.overflow.today.api.input_tokens >= 200000, 'the input tokens message_start reported');
    assert.equal(q.overflow.capped, true);
    assert.equal(t.apiSeen.length, 1, 'past the cap, the next four take the usual path');
  } finally { t.close(); fs.rmSync(kf.dir, { recursive: true, force: true }); }
});

test('a stream the API cuts midway is counted too', async () => {
  const t = await setup({ apiMode: 'cut' });
  try {
    const res = await t.post({ ...MSG, stream: true });
    await res.text().catch(() => {});
    let q;
    for (let w = 0; w < 50; w++) { q = await t.quota(); if (q.overflow.today.api.requests >= 1) break; await new Promise((r) => setTimeout(r, 20)); }
    assert.equal(q.overflow.today.api.requests, 1);
    assert.ok(q.overflow.today.api.usd > 0);
  } finally { t.close(); }
});

test('a 2xx cut before any usage arrives counts the request body estimate, never 0', async () => {
  const t = await setup({ apiMode: 'bare-cut' });
  try {
    // The proxy destroys the client socket on a midway failure, so the fetch itself may reject.
    const res = await t.post({ ...MSG, stream: true }).catch(() => null);
    await res?.text().catch(() => {});
    let q;
    for (let w = 0; w < 50; w++) { q = await t.quota(); if (q.overflow.today.api.requests >= 1) break; await new Promise((r) => setTimeout(r, 20)); }
    assert.equal(q.overflow.today.api.requests, 1);
    assert.ok(q.overflow.today.api.input_tokens > 0, 'the body-size estimate');
    assert.ok(q.overflow.today.api.usd > 0);
  } finally { t.close(); }
});

test('unavailableReason with ignoreCap sets the advisor family cap aside too', () => {
  const am = new AccountManager([{ name: 'a', type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3600_000 }], 0.98);
  const a = am.accounts[0];
  am._familyCapExceeded = (_acct, model) => (model === 'claude-fable-5' ? 'usage' : null);
  assert.notEqual(am.unavailableReason(a, 'claude-opus-5-5', 'claude-fable-5'), null, 'the control: the advisor cap stops it');
  assert.equal(am.unavailableReason(a, 'claude-opus-5-5', 'claude-fable-5', { ignoreCap: true }), null);
});

const PALACE = { 'claude-haiku-*': 'claude-palace-haiku', 'claude-sonnet-*': 'claude-palace-sonnet', 'claude-opus-*': 'claude-palace-opus' };

test('overflow.baseUrl sends the request to that base with the key as a Bearer token, never x-api-key', async () => {
  const t = await setup({ viaBase: '' });
  try {
    const res = await t.post();
    await res.text();
    assert.equal(res.headers.get('x-teamclaude-overflow'), 'api');
    assert.equal(t.apiSeen.length, 1);
    assert.equal(t.apiSeen[0].url, '/v1/messages?beta=true');
    assert.equal(t.apiSeen[0].headers.authorization, `Bearer ${FAKE_KEY}`);
    assert.equal(t.apiSeen[0].headers['x-api-key'], undefined);
  } finally { t.close(); }
});

test('overflow.baseUrl keeps its own path in front of the request path', async () => {
  const t = await setup({ viaBase: '/gw/' });
  try {
    await (await t.post()).text();
    assert.equal(t.apiSeen[0]?.url, '/gw/v1/messages?beta=true');
  } finally { t.close(); }
});

test('an unusable overflow.baseUrl turns the overflow off: the pool answers, the key goes nowhere', async () => {
  for (const baseUrl of ['ftp://127.0.0.1/', 'http://user:pw@127.0.0.1/', 'not a url', 'http://127.0.0.1/?q=1']) {
    const t = await setup({ ovExtra: { baseUrl } });
    try {
      const res = await t.post();
      await res.text();
      assert.notEqual(res.headers.get('x-teamclaude-overflow'), 'api', baseUrl);
      assert.equal(t.apiSeen.length, 0, baseUrl);
      assert.equal(t.elsewhereSeen.length, 0, baseUrl);
    } finally { t.close(); }
  }
});

test('overflow.modelMap sends a mapped model as its alias', async () => {
  const t = await setup({ ovExtra: { modelMap: PALACE } });
  try {
    for (const [model, alias] of [['claude-opus-5-5', 'claude-palace-opus'], ['claude-sonnet-5-6', 'claude-palace-sonnet'], ['claude-haiku-5-5', 'claude-palace-haiku'], ['claude-opus-5-6[1m]', 'claude-palace-opus']]) {
      const res = await t.post({ ...MSG, model });
      await res.text();
      assert.equal(res.headers.get('x-teamclaude-overflow'), 'api', model);
      assert.equal(JSON.parse(t.apiSeen.at(-1).body).model, alias, model);
    }
  } finally { t.close(); }
});

test('Fable and Mythos have no overflow under a modelMap, even under a catch-all glob: the pool error, api_asked 0', async () => {
  for (const modelMap of [PALACE, { 'claude-*': 'claude-palace-opus' }]) {
    const t = await setup({ ovExtra: { modelMap } });
    try {
      for (const model of ['claude-fable-5-2', 'claude-mythos-5-2', 'claude-fable-5']) {
        const res = await t.post({ ...MSG, model });
        await res.text();
        assert.equal(res.status, 429, model);
        assert.notEqual(res.headers.get('x-teamclaude-overflow'), 'api', model);
      }
      assert.equal(t.apiSeen.length, 0);
    } finally { t.close(); }
  }
});

test('an unmapped model under a modelMap gets the pool error; with no modelMap nothing is renamed', async () => {
  const t = await setup({ ovExtra: { modelMap: { 'claude-opus-*': 'claude-palace-opus' } } });
  try {
    const res = await t.post({ ...MSG, model: 'claude-sonnet-5-6' });
    await res.text();
    assert.equal(res.status, 429);
    assert.equal(t.apiSeen.length, 0);
  } finally { t.close(); }
  const u = await setup();
  try {
    await (await u.post()).text();
    assert.equal(JSON.parse(u.apiSeen[0].body).model, 'claude-opus-5-5');
  } finally { u.close(); }
});

test("LiteLLM's budget refusal (422, litellm_error_type budget_exceeded) is a failure: the usual path answers", async () => {
  const apiError = { type: 'invalid_request_error', message: 'Budget has been exceeded! Current cost: 25.01, Max budget: 25.0', litellm_error_type: 'budget_exceeded' };
  const t = await setup({ apiStatus: 422, apiError });
  try {
    const res = await t.post();
    const text = await res.text();
    assert.equal(res.status, 429, 'the pool error, not the gateway refusal');
    assert.ok(!text.includes('Budget has been exceeded'));
    const q = await t.quota();
    assert.match(String(q.overflow.last_refusal ?? q.overflow.lastRefusal ?? ''), /out of credit/);
  } finally { t.close(); }
});

test('a 422 that is not a budget refusal is the answer to this request and is relayed', async () => {
  const t = await setup({ apiStatus: 422, apiError: { type: 'invalid_request_error', message: 'max_tokens: must be positive' } });
  try {
    const res = await t.post();
    await res.text();
    assert.equal(res.status, 422);
    assert.equal(res.headers.get('x-teamclaude-overflow'), 'api');
  } finally { t.close(); }
});

test('a request the client drops before the API answers is counted, so the daily cap holds (round 3 B3)', async () => {
  const kf = keyFile();
  const t = await setup({ apiMode: 'slow-json', overflow: { enabled: true, keyFile: kf.file, dailyUsdCap: 0.01 } });
  try {
    // 40 KB of prompt: its body-size estimate alone passes the 0.01 USD cap
    const big = { ...MSG, messages: [{ role: 'user', content: 'x'.repeat(40_000) }] };
    for (let i = 0; i < 3; i++) {
      const ac = new AbortController();
      const p = t.post(big, {}, ac.signal).then((r) => r.text()).catch(() => null);
      await new Promise((r) => setTimeout(r, 150));
      ac.abort();
      await p;
      for (let w = 0; w < 50 && (await t.quota()).overflow.today.api.requests < 1; w++) await new Promise((r) => setTimeout(r, 20));
    }
    const q = await t.quota();
    assert.ok(q.overflow.today.api.requests >= 1, `today_requests=${q.overflow.today.api.requests}`);
    assert.ok(q.overflow.today.api.input_tokens >= 10_000, `the body-size estimate: ${q.overflow.today.api.input_tokens}`);
    assert.ok(q.overflow.today.api.usd > 0, `today_usd=${q.overflow.today.api.usd}`);
    assert.equal(q.overflow.capped, true, 'capped after the first');
    assert.equal(t.apiSeen.length, 1, 'past the cap, the next two take the usual path');
  } finally { t.close(); fs.rmSync(kf.dir, { recursive: true, force: true }); }
});

test('an API that refuses the connection is not counted: the usual path answers (the B3 control)', async () => {
  const t = await setup({ apiDown: true });
  try {
    const res = await t.post();
    await res.text();
    assert.equal(res.status, 429, 'the usual path');
    const q = await t.quota();
    assert.equal(q.overflow.today.api.requests, 0);
    assert.equal(q.overflow.today.api.usd, 0);
  } finally { t.close(); }
});

const ADVISED = { ...MSG, tools: [{ type: 'advisor_20260301', name: 'advisor', model: 'claude-fable-5' }] };

test('a seat stopped only by the advisor family cap is not a wall, unless overflow.includeCapped (round 3 B4)', async () => {
  for (const includeCapped of [false, true]) {
    const kf = keyFile();
    const t = await setup({ exhausted: false, overflow: { enabled: true, keyFile: kf.file, dailyUsdCap: 100, includeCapped } });
    t.am._familyCapExceeded = (_acct, model) => (model === 'claude-fable-5' ? 'usage' : null);
    try {
      assert.equal(t.am.unavailableReason(t.am.accounts[0], 'claude-opus-5-5', 'claude-fable-5'), 'advisor-capped', 'the fixture: stopped by the advisor cap alone');
      await (await t.post(ADVISED)).text();
      assert.equal(t.apiSeen.length, includeCapped ? 1 : 0, includeCapped ? 'includeCapped: the overflow serves' : 'an operator cap is a decision, not a wall: the key is not spent');
    } finally { t.close(); fs.rmSync(kf.dir, { recursive: true, force: true }); }
  }
});

test('liveSeatsFor counts an advisor-capped seat with quota left as live; a spent one stays a wall (round 3 B4)', () => {
  const am = new AccountManager([{ name: 'a', type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3600_000 }], 0.98);
  am._nextProbeAt = Date.now() + 3600_000;
  am._familyCapExceeded = (_acct, model) => (model === 'claude-fable-5' ? 'usage' : null);
  assert.equal(liveSeatsFor(am, 'claude-opus-5-5', 'claude-fable-5', null, false), 1, 'advisor-capped alone: live');
  assert.equal(liveSeatsFor(am, 'claude-opus-5-5', 'claude-fable-5', null, true), 0, 'caps are walls (includeCapped): not live');
  Object.assign(am.accounts[0].quota, { unified5h: 1, unified5hReset: Date.now() + 3 * 3600_000 });
  am.accounts[0].probing = false;
  assert.equal(liveSeatsFor(am, 'claude-opus-5-5', 'claude-fable-5', null, false), 0, 'advisor-capped and spent: a wall');
});

// overflow.directClients: a named share routed to the API whatever the pool holds.
const LANES = { proxy: { apiKey: 'k', clientKeys: [{ name: 'lane-a', key: 'ka' }, { name: 'lane-b', key: 'kb' }] } };
const asLaneA = { 'x-api-key': 'ka' };
const asLaneB = { 'x-api-key': 'kb' };

/** setup() with two client keys, a free seat, and overflow.directClients. */
function directSetup(opts = {}, directClients = ['lane-a']) {
  return setup({ exhausted: false, extra: LANES, ...opts, ovExtra: { directClients, ...opts.ovExtra } });
}

async function text(res) { return (await res.json()).content?.[0]?.text; }

test('directClients: a listed client goes to the API with a seat free; an unlisted one stays on the pool; counted by reason and client', async () => {
  const t = await directSetup();
  try {
    const a = await t.post(MSG, asLaneA);
    assert.equal(a.headers.get('x-teamclaude-overflow'), 'api');
    assert.equal(await text(a), 'from the api');
    assert.equal(t.seatSeen.length, 0, 'no seat was asked for lane-a');
    assert.equal(await text(await t.post(MSG, asLaneB)), 'from a seat');
    assert.equal(await text(await t.post()), 'from a seat', 'the shared key is not a listed client');
    assert.equal(t.apiSeen.length, 1);
    const o = (await t.quota()).overflow;
    assert.deepEqual(o.policy.direct_clients, ['lane-a']);
    assert.equal(o.today.api_by_reason.direct.requests, 1);
    assert.equal(o.today.api_by_reason.wall.requests, 0);
    assert.equal(o.today.api_by_client['lane-a'].requests, 1);
    assert.ok(o.today.api_by_client['lane-a'].usd > 0);
    assert.equal(o.today.api_by_client['lane-a'].usd, o.today.api.usd);
    assert.equal(o.today.api_by_reason.direct.usd, o.today.api.usd);
    assert.equal(o.since_start.api_by_client['lane-a'].requests, 1);
    assert.equal(o.since_start.api_by_reason.direct.requests, 1);
    assert.equal(o.today.pool.requests, 2);
    assert.ok(t.logs.some((l) => /API DIRECT: "lane-a"/.test(l)), t.logs.join('\n'));
    assert.ok(!t.logs.some((l) => /no Claude seat can serve/.test(l)), 'a direct request is not reported as a wall');
    noKeyInLogs(t);
  } finally { t.close(); }
});

test('directClients: a wall is recorded as reason wall, per client, the shared key included', async () => {
  const t = await directSetup({ exhausted: true });
  try {
    await (await t.post(MSG, asLaneB)).text();
    await (await t.post()).text();
    await (await t.post(MSG, asLaneA)).text();
    const o = (await t.quota()).overflow;
    assert.equal(o.today.api_by_reason.wall.requests, 2);
    assert.equal(o.today.api_by_reason.direct.requests, 1);
    assert.equal(o.today.api_by_client['lane-b'].requests, 1);
    assert.equal(o.today.api_by_client['(shared key)'].requests, 1);
    assert.equal(o.today.api_by_client['lane-a'].requests, 1);
  } finally { t.close(); }
});

test('directClients: absent or empty is today\'s behaviour', async () => {
  for (const ovExtra of [{}, { directClients: [] }]) {
    const t = await setup({ exhausted: false, extra: LANES, ovExtra });
    try {
      assert.equal(await text(await t.post(MSG, asLaneA)), 'from a seat');
      assert.equal(t.apiSeen.length, 0);
    } finally { t.close(); }
  }
});

test('directClients: an API that refuses (credit, budget, key, limit, or about this request) falls back to the seat', async () => {
  const cases = [
    { apiStatus: 402, apiError: { type: 'billing_error', message: 'x' } },
    { apiStatus: 400, apiError: { type: 'invalid_request_error', message: 'Your credit balance is too low' } },
    { apiStatus: 422, apiError: { type: 'x', litellm_error_type: 'budget_exceeded', message: 'x' } },
    { apiStatus: 401 }, { apiStatus: 429 }, { apiStatus: 529 }, { apiStatus: 400 }, { apiStatus: 404 },
    { apiMode: 'redirect' }, { apiDown: true }, { keyPath: '/nonexistent/dir/api.key' },
  ];
  for (const c of cases) {
    const t = await directSetup(c);
    try {
      const res = await t.post(MSG, asLaneA);
      assert.equal(res.status, 200, JSON.stringify(c));
      assert.equal(res.headers.get('x-teamclaude-overflow'), null, JSON.stringify(c));
      assert.equal(await text(res), 'from a seat', JSON.stringify(c));
      assert.equal(t.elsewhereSeen.length, 0);
      const o = (await t.quota()).overflow;
      assert.equal(o.today.api.requests, 0, JSON.stringify(c));
      assert.equal(o.today.pool.requests, 1, JSON.stringify(c));
      noKeyInLogs(t);
    } finally { t.close(); }
  }
});

test('directClients: at the daily cap the client is served by the pool', async () => {
  const t = await directSetup({ ovExtra: { dailyUsdCap: 0.0001 } });
  try {
    assert.equal(await text(await t.post(MSG, asLaneA)), 'from the api');
    assert.equal(await text(await t.post(MSG, asLaneA)), 'from a seat');
    assert.equal(t.apiSeen.length, 1);
  } finally { t.close(); }
});

test('directClients on a walled pool with the API out of credit: the usual 429, the API asked once', async () => {
  const t = await directSetup({ exhausted: true, apiStatus: 402 });
  try {
    const res = await t.post(MSG, asLaneA);
    await res.text();
    assert.equal(res.status, 429);
    assert.equal(t.apiSeen.length, 1, 'not asked a second time at the wall');
  } finally { t.close(); }
});

test('directClients: the other overflow limits still apply (excludeClients, clients, models, modelMap)', async () => {
  for (const ovExtra of [{ excludeClients: ['lane-a'] }, { clients: ['lane-b'] }, { models: ['claude-sonnet-5-5'] }, { modelMap: { 'claude-haiku-*': 'h' } }]) {
    const t = await directSetup({ ovExtra });
    try {
      assert.equal(await text(await t.post(MSG, asLaneA)), 'from a seat', JSON.stringify(ovExtra));
      assert.equal(t.apiSeen.length, 0, JSON.stringify(ovExtra));
    } finally { t.close(); }
  }
});

test('directClients: a draining proxy turns the request away as before; the API is not asked', async () => {
  const t = await directSetup();
  t.am.draining = true;
  try {
    const res = await t.post(MSG, asLaneA);
    await res.text();
    assert.equal(res.status, 503);
    assert.equal(t.apiSeen.length, 0);
  } finally { t.close(); }
});

test('directClients: unknown names are ignored with one log line', async () => {
  const t = await directSetup({}, ['lane-a', 'no-such-lane', 'typo']);
  try {
    assert.equal(await text(await t.post(MSG, asLaneA)), 'from the api');
    assert.equal(await text(await t.post(MSG, asLaneB)), 'from a seat');
    const lines = t.logs.filter((l) => /WARNING: overflow\.directClients/.test(l));
    assert.equal(lines.length, 1, t.logs.join('\n'));
    assert.match(lines[0], /no-such-lane/);
    assert.match(lines[0], /typo/);
    assert.doesNotMatch(lines[0], /lane-a/);
  } finally { t.close(); }
});

// The day's totals across a restart, through the real server process (src/index.js) and its state file.
const CLI = fileURLToPath(new URL('../src/index.js', import.meta.url));

function localDay() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** A config, a stub serving both the seat's upstream and the overflow baseUrl, and a way to (re)start the server. */
async function restartRig({ dailyUsdCap = 100 } = {}) {
  const kf = keyFile();
  const seen = { api: 0, seat: 0 };
  const stub = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const api = req.url.startsWith('/gw/');
      seen[api ? 'api' : 'seat']++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'm', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: api ? 'from the api' : 'from a seat' }], usage: { input_tokens: 100, output_tokens: 7 } }));
    });
  });
  const stubPort = await listen(stub);
  const probe = http.createServer();
  const port = await listen(probe);
  await new Promise((r) => probe.close(r));
  const config = path.join(kf.dir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({
    proxy: { port, apiKey: 'k', clientKeys: [{ name: 'lane-a', key: 'ka' }] },
    upstream: `http://127.0.0.1:${stubPort}`, switchThreshold: 0.98,
    accounts: [{ name: 'seat', type: 'apikey', apiKey: 'fake-seat-key-for-tests-only' }],
    overflow: { enabled: true, keyFile: kf.file, dailyUsdCap, baseUrl: `http://127.0.0.1:${stubPort}/gw`, directClients: ['lane-a'] },
  }), { mode: 0o600 });
  const env = { ...process.env, HOME: kf.dir, TEAMCLAUDE_CONFIG: config, TEAMCLAUDE_DISABLE_AUTOUPDATE: '1' };
  for (const n of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy']) delete env[n];
  let child = null;
  let output = '';
  const quota = () => fetch(`http://127.0.0.1:${port}/teamclaude/quota`, { headers: { 'x-api-key': 'k' } }).then((r) => r.json());
  return {
    seen, quota, stateFile: path.join(kf.dir, 'config.state.json'),
    post: () => fetch(`http://127.0.0.1:${port}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'ka', 'anthropic-version': '2023-06-01' }, body: JSON.stringify(MSG) }).then((r) => r.json()).then((b) => b.content?.[0]?.text),
    async start() {
      child = spawn(process.execPath, [CLI, 'server'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      child.stdout.on('data', (c) => { output += c; });
      child.stderr.on('data', (c) => { output += c; });
      for (let i = 0; i < 600; i++) {
        try { await quota(); return; } catch { await new Promise((r) => setTimeout(r, 50)); }
        if (child.exitCode != null) break;
      }
      throw new Error(`the server did not come up:\n${output}`);
    },
    async stop() {
      if (!child || child.exitCode != null) return;
      const gone = new Promise((r) => child.once('exit', r));
      child.kill('SIGTERM');
      await gone;
    },
    close() { child?.kill('SIGKILL'); stub.closeAllConnections?.(); stub.close(); fs.rmSync(kf.dir, { recursive: true, force: true }); },
  };
}

test('restart on the same day: the day\'s totals by reason and client are restored; since_start starts over', async () => {
  const t = await restartRig();
  try {
    await t.start();
    assert.equal(await t.post(), 'from the api');
    const before = (await t.quota()).overflow;
    assert.equal(before.today.api.requests, 1);
    await t.stop();
    assert.equal(JSON.parse(fs.readFileSync(t.stateFile, 'utf8')).overflow?.day, localDay(), 'written to the state file before exit');
    await t.start();
    const after = (await t.quota()).overflow;
    assert.deepEqual(after.today, before.today);
    assert.equal(after.today.api_by_client['lane-a'].requests, 1);
    assert.equal(after.today.api_by_reason.direct.requests, 1);
    assert.equal(after.since_start.api.requests, 0);
    assert.equal(await t.post(), 'from the api');
    const more = (await t.quota()).overflow;
    assert.equal(more.today.api_by_client['lane-a'].requests, 2, 'added to the restored totals');
  } finally { t.close(); }
});

test('restart on the same day: the daily cap still counts what was spent before it', async () => {
  const t = await restartRig({ dailyUsdCap: 0.0001 });
  try {
    await t.start();
    assert.equal(await t.post(), 'from the api');
    await t.stop();
    await t.start();
    assert.equal((await t.quota()).overflow.capped, true);
    assert.equal(await t.post(), 'from a seat');
    assert.equal(t.seen.api, 1);
  } finally { t.close(); }
});

test('restart with a stored older day: today starts at zero', async () => {
  const t = await restartRig();
  try {
    const spent = { requests: 5, input_tokens: 500, output_tokens: 35, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, usd: 3 };
    fs.writeFileSync(t.stateFile, JSON.stringify({ overflow: { day: '2020-01-01', pool: spent, api: spent, models: { m: spent }, reasons: { wall: spent, direct: spent }, clients: { 'lane-a': spent } } }), { mode: 0o600 });
    await t.start();
    const o = (await t.quota()).overflow;
    assert.equal(o.today.api.requests, 0);
    assert.equal(o.today.api.usd, 0);
    assert.equal(o.today.pool.requests, 0);
    assert.deepEqual(o.today.api_by_client, {});
    assert.equal(o.today.api_by_reason.wall.requests, 0);
  } finally { t.close(); }
});
