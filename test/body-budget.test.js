// Security scan 12-11 F19: every buffered request body draws on one process-wide budget, and one client on half of it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { FailoverState } from '../src/failover.js';
import { bodyBudget, createBodyBudget, holdFor, resolveBodyBudgetBytes, DEFAULT_BODY_BUDGET_CAP } from '../src/body-budget.js';

const listen = (s) => new Promise(r => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const KiB = 1024;

test('F19: the budget is the smaller of 256 MiB and a quarter of memory, or what the config says', () => {
  assert.equal(resolveBodyBudgetBytes({}, 16 * 2 ** 30), DEFAULT_BODY_BUDGET_CAP);
  assert.equal(resolveBodyBudgetBytes({}, 973 * 2 ** 20), Math.floor(973 * 2 ** 20 / 4));
  assert.equal(resolveBodyBudgetBytes({ proxy: { maxBufferedBodyBytes: 1000 } }), 1000);
  assert.equal(resolveBodyBudgetBytes({ proxy: { maxBufferedBodyBytes: '2000' } }), 2000);
  assert.equal(resolveBodyBudgetBytes({ proxy: { maxBufferedBodyBytes: 0 } }), Infinity);
  assert.equal(resolveBodyBudgetBytes({ proxy: { maxBufferedBodyBytes: -5 } }, 16 * 2 ** 30), DEFAULT_BODY_BUDGET_CAP);
});

test('F19: one client holds at most half; all of them at most the whole; what is given back can be taken again', () => {
  const b = createBodyBudget();
  assert.equal(b.take('a', 50, 100), true);
  assert.equal(b.take('a', 1, 100), false, 'a is at its half');
  assert.equal(b.take('b', 50, 100), true);
  assert.equal(b.take('c', 1, 100), false, 'the whole is spent');
  b.give('a', 50);
  assert.equal(b.take('c', 50, 100), true);
  assert.deepEqual(b.stats(), { bytes: 100, clients: 2 });
  assert.equal(b.take('d', 1e12, Infinity), true, 'no limit');
  assert.equal(b.stats().bytes, 100 + 1e12, 'counted even with no limit (xreview PR 156 r1)');
  b.give('d', 1e12);
  const h = holdFor(b, 'b', () => 100);
  b.give('b', 50);
  assert.equal(h.take(30), true);
  h.release(); h.release();
  assert.equal(h.take(1), false, 'a released hold takes nothing more');
  assert.deepEqual(b.stats(), { bytes: 50, clients: 1 }, 'released once, exactly what it held');
});

test('F19 r1: a rewritten body is charged as it stands: growth taken (or refused), shrinkage given back', () => {
  const b = createBodyBudget();
  const h = holdFor(b, 'a', () => 100);
  assert.equal(h.take(30), true);
  assert.equal(h.resize(45), true, 'grew 15');
  assert.equal(b.stats().bytes, 45);
  assert.equal(h.resize(60), false, 'past a\'s half');
  assert.equal(h.held(), 45, 'a refused growth takes nothing');
  assert.equal(h.resize(10), true);
  assert.deepEqual(b.stats(), { bytes: 10, clients: 1 });
  h.release();
  assert.deepEqual(b.stats(), { bytes: 0, clients: 0 });
});

/** A proxy with client keys and a small budget, in front of an upstream that answers at once. */
async function proxyWithBudget(budget, holdConfig = null) {
  const upstream = http.createServer(async (req, res) => {
    for await (const c of req) void c;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'message', content: [], usage: { input_tokens: 1, output_tokens: 1 } }));
  });
  const up = await listen(upstream);
  const am = new AccountManager([{ name: 'pooled', type: 'api_key', apiKey: 'sk-POOLED' }], 0.98);
  const config = {
    proxy: { apiKey: 'op-key', trustLoopback: false, maxBufferedBodyBytes: budget, clientKeys: [{ name: 'alice', key: 'alice-key' }, { name: 'bob', key: 'bob-key' }, { name: 'carol', key: 'carol-key' }] },
    upstream: `http://127.0.0.1:${up}`,
  };
  if (holdConfig) holdConfig.config = config;
  const proxy = createProxyServer(am, config);
  const port = await listen(proxy);
  return { port, close: () => { proxy.close(); upstream.close(); } };
}

/**
 * Start a POST that declares `total` bytes, sends `sent` of them and holds the rest. Resolves once the proxy has read
 * what was sent (or answered). finish() sends the rest; the answer's status is in `.status`.
 */
function heldUpload(port, key, total, sent, path = '/v1/messages') {
  const c = net.connect(port, '127.0.0.1');
  const out = { c, status: null, text: '' };
  out.answered = new Promise((resolve) => {
    c.on('data', (d) => { out.text += d; const m = /^HTTP\/1\.1 (\d{3})/.exec(out.text); if (m && out.status === null) { out.status = Number(m[1]); resolve(out.status); } });
    c.on('close', () => resolve(out.status));
    c.on('error', () => resolve(out.status));
  });
  c.write(`POST ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nx-api-key: ${key}\r\ncontent-type: application/json\r\ncontent-length: ${total}\r\n\r\n`);
  const body = Buffer.alloc(total, 0x20);
  body.write('{"model":"claude-opus-5","messages":[]', 0);
  body[total - 1] = 0x7d;
  c.write(body.subarray(0, sent));
  // write, not end: a half-closed socket is a client gone away, and the proxy cancels its request.
  out.finish = () => c.write(body.subarray(sent));
  return out;
}

const settle = () => new Promise(r => setTimeout(r, 150));

test('F19: a client past its half, and everyone past the whole, is answered 503 before its body is kept; a close gives the bytes back', async () => {
  const before = bodyBudget.stats().bytes;
  const p = await proxyWithBudget(1024 * KiB);
  const held = [];
  try {
    // alice holds 400 KiB (of her 512 KiB half), still uploading.
    held.push(heldUpload(p.port, 'alice-key', 500 * KiB, 400 * KiB));
    await settle();
    assert.equal(held[0].status, null, 'alice is still being read');
    // A second upload from alice would take her past her half.
    const alice2 = heldUpload(p.port, 'alice-key', 200 * KiB, 200 * KiB);
    assert.equal(await alice2.answered, 503);
    assert.match(alice2.text, /Retry-After: 1/i);
    assert.match(alice2.text, /overloaded_error/);
    // bob takes 400 KiB, carol 150 KiB more would pass the whole MiB.
    held.push(heldUpload(p.port, 'bob-key', 500 * KiB, 400 * KiB));
    await settle();
    const carol = heldUpload(p.port, 'carol-key', 300 * KiB, 300 * KiB);
    assert.equal(await carol.answered, 503, 'the whole budget is spent');
    // Positive control: a small body still fits.
    const small = heldUpload(p.port, 'carol-key', 10 * KiB, 10 * KiB);
    assert.equal(await small.answered, 200);
    // alice's upload goes away: her bytes come back, and carol's large body now fits.
    held[0].c.resetAndDestroy();
    await settle();
    const carol2 = heldUpload(p.port, 'carol-key', 300 * KiB, 300 * KiB);
    assert.equal(await carol2.answered, 200, 'a closed request gave its bytes back');
    // bob finishes and is served.
    held[1].finish();
    assert.equal(await held[1].answered, 200);
  } finally {
    for (const h of held) h.c.destroy();
    p.close();
  }
  await settle();
  assert.equal(bodyBudget.stats().bytes, before, 'every byte given back');
});

test('F19: the token relay draws on the same budget', async () => {
  const p = await proxyWithBudget(64 * KiB);
  try {
    const r = heldUpload(p.port, 'alice-key', 40 * KiB, 40 * KiB, '/v1/oauth/token');
    assert.equal(await r.answered, 503, 'past alice\'s 32 KiB half');
  } finally { p.close(); }
});

test('F19: with the budget off (0), a large body is read as before', async () => {
  const p = await proxyWithBudget(0);
  try {
    const r = heldUpload(p.port, 'alice-key', 2048 * KiB, 2048 * KiB);
    assert.equal(await r.answered, 200);
  } finally { p.close(); }
});

test('F19 r1: turning the budget on by a reload charges the uploads already being held', async () => {
  const before = bodyBudget.stats().bytes;
  const box = {};
  const p = await proxyWithBudget(0, box);
  const held = [];
  try {
    // With the budget off, alice and bob start uploads they hold open.
    held.push(heldUpload(p.port, 'alice-key', 500 * KiB, 400 * KiB));
    held.push(heldUpload(p.port, 'bob-key', 500 * KiB, 400 * KiB));
    await settle();
    // A reload turns it on at 1 MiB: their 800 KiB already count, so carol's 300 KiB would pass the whole.
    box.config.proxy.maxBufferedBodyBytes = 1024 * KiB;
    const carol = heldUpload(p.port, 'carol-key', 300 * KiB, 300 * KiB);
    assert.equal(await carol.answered, 503);
    const small = heldUpload(p.port, 'carol-key', 10 * KiB, 10 * KiB);
    assert.equal(await small.answered, 200, 'positive control: what fits is served');
  } finally {
    for (const h of held) h.c.destroy();
    p.close();
  }
  await settle();
  assert.equal(bodyBudget.stats().bytes, before, 'every byte given back');
});

test('F19 r1: a policy rewrite that grows a body is charged for the growth, and refused past the budget', async () => {
  const before = bodyBudget.stats().bytes;
  const upstream = http.createServer(async (req, res) => {
    for await (const c of req) void c;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'message', content: [], usage: { input_tokens: 1, output_tokens: 1 } }));
  });
  const up = await listen(upstream);
  const am = new AccountManager([{ name: 'pooled', type: 'api_key', apiKey: 'sk-POOLED' }], 0.98);
  // alice is not on mythos.allow, so her Mythos request is rewritten to mythos.model: a long one grows the body.
  const config = {
    proxy: { apiKey: 'op-key', trustLoopback: false, maxBufferedBodyBytes: 4000, clientKeys: [{ name: 'alice', key: 'alice-key' }] },
    upstream: `http://127.0.0.1:${up}`,
    mythos: { allow: [], model: 'claude-opus-5' },
  };
  const proxy = createProxyServer(am, config);
  const port = await listen(proxy);
  const post = () => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: '/v1/messages', method: 'POST', agent: false, headers: { 'content-type': 'application/json', 'x-api-key': 'alice-key' } },
      (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    r.on('error', reject);
    r.end(JSON.stringify({ model: 'claude-mythos-5', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }));
  });
  const realLog = console.log;
  console.log = () => {};
  try {
    assert.equal(await post(), 200, 'a short rewrite fits alice\'s 2000-byte half');
    config.mythos.model = 'claude-opus-5-' + 'x'.repeat(2500);
    assert.equal(await post(), 503, 'the rewritten body would pass her half');
  } finally {
    console.log = realLog;
    proxy.close(); upstream.close();
  }
  await settle();
  assert.equal(bodyBudget.stats().bytes, before, 'every byte given back');
});

test('F19 r2: a failover repair that re-serializes a body larger is charged for it, and refused past the budget', async () => {
  const before = bodyBudget.stats().bytes;
  const upstream = http.createServer(async (req, res) => {
    for await (const c of req) void c;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'message', content: [], usage: { input_tokens: 1, output_tokens: 1 } }));
  });
  const up = await listen(upstream);
  const am = new AccountManager([{ name: 'pooled', type: 'api_key', apiKey: 'sk-POOLED' }], 0.98);
  const config = {
    proxy: { apiKey: 'op-key', trustLoopback: false, maxBufferedBodyBytes: 8000, clientKeys: [{ name: 'alice', key: 'alice-key' }] },
    upstream: `http://127.0.0.1:${up}`,
    failover: { enabled: true, url: 'http://127.0.0.1:9', afterSeconds: 600 },
  };
  // The session was answered by the local model, so its next body is repaired before Claude sees it.
  const failoverState = new FailoverState();
  failoverState.noteServedSession('s-repair');
  const proxy = createProxyServer(am, config, { failoverState });
  const port = await listen(proxy);
  // An unsigned thinking block is removed (the repair), and every 1e20 is re-serialized as 21 digits.
  const raw = (n) => '{"model":"claude-opus-5","max_tokens":8,"metadata":{"n":[' + Array(n).fill('1e20').join(',') + ']},'
    + '"messages":[{"role":"user","content":"hi"},{"role":"assistant","content":[{"type":"thinking","thinking":"local"},{"type":"text","text":"ok"}]},{"role":"user","content":"again"}]}';
  const post = (text) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: '/v1/messages', method: 'POST', agent: false,
      headers: { 'content-type': 'application/json', 'x-api-key': 'alice-key', 'x-claude-code-session-id': 's-repair' } },
      (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    r.on('error', reject);
    r.end(text);
  });
  const realLog = console.log;
  console.log = () => {};
  try {
    assert.equal(await post(raw(10)), 200, 'a small repair fits');
    const big = raw(300);
    assert.ok(big.length < 4000, `sent ${big.length} bytes: under alice's half`);
    assert.ok(JSON.stringify(JSON.parse(big)).length > 4000, 'repaired, it is over her half');
    assert.equal(await post(big), 503, 'the repaired body would pass her half');
  } finally {
    console.log = realLog;
    proxy.close(); upstream.close();
  }
  await settle();
  assert.equal(bodyBudget.stats().bytes, before, 'every byte given back');
});
