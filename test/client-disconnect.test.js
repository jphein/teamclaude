import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';

// A client that goes away while forwardRequest is waiting on something — a
// quota-hold timer, an upstream that has not answered yet — must not keep that
// wait alive: the timer is cleared, the upstream request is torn down, and the
// activity row closes promptly as a 499 (not as a starvation, and not as the
// account's failure).

async function until(fn) {
  for (let i = 0; i < 200; i++) { if (fn()) return; await delay(5); }
  assert.fail('condition did not settle within 1s');
}

async function fixture(t) {
  let forwarded = 0, upstreamClosed = 0;
  const upstream = http.createServer(async (req, res) => {
    for await (const c of req) void c;
    forwarded++;
    if (req.headers['x-test-stall']) {
      // Never answer; the proxy's cancellation is what closes this socket.
      req.socket.once('close', () => upstreamClosed++);
      return;
    }
    res.end('{}');
  });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  const started = [], ended = [];
  const am = new AccountManager([{ name: 'test', type: 'apikey', apiKey: 'fake' }], .98);
  const proxy = createProxyServer(am,
    { proxy: {}, holdSeconds: 120, upstream: `http://127.0.0.1:${upstream.address().port}` },
    { onRequestStart: id => started.push(id), onRequestEnd: (id, info) => ended.push({ id, ...info }) });
  await new Promise(r => proxy.listen(0, '127.0.0.1', r));
  t.after(() => { proxy.closeAllConnections(); proxy.close(); upstream.closeAllConnections(); upstream.close(); });
  const url = `http://127.0.0.1:${proxy.address().port}`;
  function upload(headers = {}) {
    const req = http.request(`${url}/v1/messages`, { method: 'POST', headers });
    const outcome = new Promise(resolve => {
      req.once('response', res => { res.resume(); res.once('end', () => resolve(res.statusCode)); res.once('error', () => resolve('truncated')); });
      req.once('error', () => resolve('closed'));
    });
    t.after(() => req.destroy());
    req.flushHeaders();
    return { req, outcome };
  }
  return { am, url, upload, started, ended, forwarded: () => forwarded, upstreamClosed: () => upstreamClosed };
}

// No per-test timeout on either: what must not happen is a wait for the
// 60 s retry timer (or the 2-minute idle watchdog), and the runner's own
// timeout is what catches that; a shorter bound here only measures the machine.
test('disconnect during a quota hold clears activity without waiting for the retry timer', async t => {
  const f = await fixture(t);
  // No account can serve: with holdSeconds set the proxy holds the connection
  // and sleeps (60s here) before polling again. The sleep must end with the client.
  f.am.getActiveAccount = () => null;
  const client = f.upload(); client.req.end('{}');
  await until(() => f.started.length === 1);
  await delay(20);
  client.req.destroy();
  await until(() => f.ended.length === 1);
  assert.equal(f.ended[0].status, 499);
  assert.equal(f.forwarded(), 0);
});

test('disconnect before upstream headers cancels upstream and closes activity promptly', async t => {
  const f = await fixture(t);
  const client = f.upload({ 'x-test-stall': '1' }); client.req.end('{}');
  await until(() => f.forwarded() === 1);
  client.req.destroy();
  await until(() => f.upstreamClosed() === 1);
  await until(() => f.ended.length === 1);
  assert.equal(f.ended[0].status, 499);
  // The account was not blamed: nothing was tried and failed on it.
  assert.equal(f.ended[0].account, 'test');
  assert.ok(!f.am.accounts[0].error);
});

// ── the log lines of a failed request name the client ─────────
// An outage report names a host, not a seat; its client key is what ties the two.

async function keyedProxy(t, upstreamUrl, name = 'lane-a', hooks = {}) {
  const lines = /** @type {string[]} */ ([]);
  const real = { log: console.log, error: console.error };
  console.log = console.error = (...a) => { lines.push(a.join(' ')); };
  t.after(() => { console.log = real.log; console.error = real.error; });
  const am = new AccountManager([{ name: 'test', type: 'apikey', apiKey: 'fake' }], .98);
  const proxy = createProxyServer(am, { proxy: { apiKey: 'shared-k', clientKeys: [{ name, key: 'lane-k' }] }, upstream: upstreamUrl }, hooks);
  await new Promise(r => proxy.listen(0, '127.0.0.1', r));
  t.after(() => { proxy.closeAllConnections(); proxy.close(); });
  const send = (key) => {
    const req = http.request(`http://127.0.0.1:${proxy.address().port}/v1/messages`, { method: 'POST', headers: { 'x-api-key': key, 'content-length': '2' } });
    const done = new Promise(resolve => { req.once('response', res => { res.resume(); res.once('end', () => resolve(res.statusCode)); }); req.once('error', () => resolve('closed')); });
    t.after(() => req.destroy());
    return { req, done };
  };
  return { lines, send, url: () => `http://127.0.0.1:${proxy.address().port}` };
}

test('a client that leaves while waiting is named on its line, and a shared-key caller is told apart', async t => {
  let seen = 0;
  const upstream = http.createServer(() => { seen++; });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const { lines, send } = await keyedProxy(t, `http://127.0.0.1:${upstream.address().port}`);
  const left = () => lines.filter(l => l.includes('Client disconnected while waiting on "test"'));
  const a = send('lane-k'); a.req.end('{}');
  await until(() => seen === 1); a.req.destroy();
  await until(() => left().length === 1);
  assert.match(left()[0], / · client "lane-a"$/);
  const b = send('shared-k'); b.req.end('{}');
  await until(() => seen === 2); b.req.destroy();
  await until(() => left().length === 2);
  assert.match(left()[1], / · client \(shared key\)$/);
});

test('a client that leaves during its upload is named on its line', async t => {
  const { lines, send } = await keyedProxy(t, 'http://127.0.0.1:9');
  const a = send('lane-k'); a.req.write('{');
  await delay(50); a.req.destroy();
  await until(() => lines.some(l => l.includes('Client disconnected before sending its whole request')));
  assert.match(lines.find(l => l.includes('before sending its whole request')) ?? '', / · client "lane-a"$/);
});

test('an upstream error names the client whose request failed', async t => {
  const dead = http.createServer(); await new Promise(r => dead.listen(0, '127.0.0.1', r));
  const { port } = dead.address(); await new Promise(r => dead.close(r));
  const { lines, send } = await keyedProxy(t, `http://127.0.0.1:${port}`);
  const a = send('lane-k'); a.req.end('{}');
  await a.done;
  const failed = lines.filter(l => l.startsWith('[TeamClaude] Upstream error (account "test")'));
  assert.ok(failed.length > 0, lines.join(' | '));
  for (const l of failed) assert.match(l, / · client "lane-a"$/);
});

test('a line break in a client key\'s name cannot start a log line of its own', async t => {
  const starts = /** @type {any[]} */ ([]);
  const hooks = { reauth: { start: async (_name, opts) => { starts.push(opts); return { authUrl: 'https://claude.ai/x' }; }, status: () => ({}) } };
  const { lines, send, url } = await keyedProxy(t, 'http://127.0.0.1:9', 'lane\n[TeamClaude] forged', hooks);
  const a = send('lane-k'); a.req.write('{');
  await delay(50); a.req.destroy();
  await until(() => lines.some(l => l.includes('Client disconnected before sending its whole request')));
  const r = await fetch(`${url()}/teamclaude/reauth`, { method: 'POST', headers: { 'x-api-key': 'lane-k', 'content-type': 'application/json' }, body: '{"name":"test"}' });
  assert.equal(r.status, 200);
  const named = lines.filter(l => / · client "| via client key "/.test(l));
  assert.ok(named.some(l => l.includes('before sending its whole request')) && named.some(l => l.includes('Reauth started')), lines.join(' | '));
  for (const l of [...named, starts[0].via]) assert.doesNotMatch(l, /\n/);
  assert.match(starts[0].via, /^via client key "lane.*forged"$/);
});
