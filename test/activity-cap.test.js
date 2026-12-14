// Security scan 12-11 F22: /teamclaude/activity subscribers are capped, overall and per caller, and a stalled one is
// dropped and uncounted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { Readable } from 'node:stream';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';

const listen = (s) => new Promise(r => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const CONFIG = {
  proxy: { apiKey: 'op-key', trustLoopback: false, clientKeys: [{ name: 'alice', key: 'alice-key' }, { name: 'bob', key: 'bob-key' }] },
  upstream: 'http://127.0.0.1:9',
};

async function withProxy(t, hooks) {
  const am = new AccountManager([{ name: 'a', type: 'api_key', apiKey: 'sk-A' }], 0.98);
  const proxy = createProxyServer(am, CONFIG, hooks);
  const port = await listen(proxy);
  const open = [];
  t.after(() => { for (const r of open) r.destroy(); proxy.closeAllConnections?.(); proxy.close(); });
  /** Open a stream; resolves with its status and the request (kept open on 200). */
  const subscribe = (key) => new Promise((resolve, reject) => {
    const r = http.get({ host: '127.0.0.1', port, path: '/teamclaude/activity', agent: false, headers: { 'x-api-key': key } }, (res) => {
      if (res.statusCode !== 200) { res.resume(); resolve({ status: res.statusCode, retryAfter: res.headers['retry-after'] }); return; }
      open.push(r);
      resolve({ status: 200, close: () => r.destroy() });
    });
    r.on('error', reject);
  });
  return { port, subscribe, proxy };
}

const until = async (pred, ms = 3000) => {
  const end = Date.now() + ms;
  while (!(await pred())) { if (Date.now() > end) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 20)); }
};

test('F22: one key holds at most its share of activity streams; others and the operator still get theirs', async (t) => {
  const p = await withProxy(t, { activityMaxSubscribers: 5, activityMaxPerCaller: 2 });
  assert.equal((await p.subscribe('alice-key')).status, 200);
  const second = await p.subscribe('alice-key');
  assert.equal(second.status, 200);
  const third = await p.subscribe('alice-key');
  assert.equal(third.status, 503, 'alice is at her share');
  assert.equal(third.retryAfter, '30');
  assert.equal((await p.subscribe('bob-key')).status, 200, 'bob is not');
  assert.equal((await p.subscribe('op-key')).status, 200, 'nor is the operator');
  // A closed stream gives its slot back.
  second.close();
  await until(async () => (await p.subscribe('alice-key')).status === 200);
});

test('F22: no more than the overall cap, whoever asks', async (t) => {
  const p = await withProxy(t, { activityMaxSubscribers: 3, activityMaxPerCaller: 2 });
  assert.equal((await p.subscribe('alice-key')).status, 200);
  assert.equal((await p.subscribe('alice-key')).status, 200);
  const b = await p.subscribe('bob-key');
  assert.equal(b.status, 200);
  assert.equal((await p.subscribe('op-key')).status, 503, 'all three slots are taken');
  b.close();
  await until(async () => (await p.subscribe('op-key')).status === 200);
});

test('F22: a reader that stops reading is dropped once it is far enough behind, and its slot comes back', async (t) => {
  const p = await withProxy(t, { activityMaxSubscribers: 4, activityMaxPerCaller: 1, activityMaxBuffered: 4096 });
  // A raw socket that sends the request and never reads: the proxy's writes back up.
  const stalled = net.connect(p.port, '127.0.0.1');
  t.after(() => stalled.destroy());
  await new Promise((r) => stalled.once('connect', r));
  stalled.write('GET /teamclaude/activity HTTP/1.1\r\nHost: localhost\r\nX-Api-Key: alice-key\r\n\r\n');
  // This connection is the one admitted (its own 200), and only then does it stop reading.
  const head = await new Promise((r) => stalled.once('data', (d) => r(String(d))));
  assert.match(head, /^HTTP\/1\.1 200/);
  stalled.pause();
  assert.equal((await p.subscribe('alice-key')).status, 503, 'alice\'s one slot is the stalled reader\'s');
  // Each request's path rides in its activity events, so a long one makes each event several KiB. Sent until the
  // stalled reader is dropped (kernel buffers absorb the first MiBs), which frees alice's one slot.
  const pad = 'x'.repeat(6000);
  const realLog = console.log;
  const realErr = console.error;
  console.log = () => {};
  console.error = () => {};
  let freed = false;
  try {
    for (let i = 0; i < 3000 && !freed; i++) {
      await fetch(`http://127.0.0.1:${p.port}/v1/messages?${pad}`, { method: 'POST', headers: { 'x-api-key': 'op-key', 'content-type': 'application/json' }, body: '{"model":"claude-opus-5","max_tokens":1,"messages":[]}' }).then((r) => r.arrayBuffer()).catch(() => {});
      if (i % 25 === 24) freed = (await p.subscribe('alice-key')).status === 200;
    }
  } finally {
    console.log = realLog;
    console.error = realErr;
  }
  assert.ok(freed, 'the stalled reader was dropped and its slot given back');
});

test('F22 r1: the replay obeys the drop threshold too, and the slot comes back', async (t) => {
  const p = await withProxy(t, { activityMaxSubscribers: 4, activityMaxPerCaller: 1, activityMaxBuffered: 3000 });
  // Three finished requests with long paths: three replayable events of several KiB each.
  const pad = 'x'.repeat(4000);
  const realLog = console.log;
  const realErr = console.error;
  console.log = () => {};
  console.error = () => {};
  try {
    for (let i = 0; i < 3; i++) {
      await fetch(`http://127.0.0.1:${p.port}/v1/messages?${pad}`, { method: 'POST', headers: { 'x-api-key': 'op-key', 'content-type': 'application/json' }, body: '{"model":"claude-opus-5","max_tokens":1,"messages":[]}' }).then((r) => r.arrayBuffer()).catch(() => {});
    }
  } finally {
    console.log = realLog;
    console.error = realErr;
  }
  // A response that never drains: everything written stays buffered.
  const req = Readable.from([]);
  Object.assign(req, { method: 'GET', url: '/teamclaude/activity', headers: { 'x-api-key': 'alice-key' }, socket: { remoteAddress: '127.0.0.1' } });
  const closers = [];
  const res = {
    statusCode: 0, writableLength: 0, writableEnded: false, destroyed: false, writes: 0,
    setHeader() {}, writeHead(s) { this.statusCode = s; return this; }, flushHeaders() {},
    write(c) { this.writes++; this.writableLength += Buffer.byteLength(c); return false; },
    end() { this.writableEnded = true; },
    on() { return this; }, once(ev, f) { if (ev === 'close') closers.push(f); return this; },
    destroy() { if (this.destroyed) return; this.destroyed = true; for (const f of closers) f(); },
  };
  p.proxy.emit('request', req, res);
  await until(() => res.destroyed, 3000);
  assert.equal(res.statusCode, 200);
  assert.equal(res.writes, 1, 'dropped after the first replayed event put it past the threshold');
  assert.equal((await p.subscribe('alice-key')).status, 200, 'and alice\'s one slot is free again');
});

test('F22 r1: a live write that throws drops the reader and gives its slot back', async (t) => {
  const p = await withProxy(t, { activityMaxSubscribers: 4, activityMaxPerCaller: 1 });
  const req = Readable.from([]);
  Object.assign(req, { method: 'GET', url: '/teamclaude/activity', headers: { 'x-api-key': 'alice-key' }, socket: { remoteAddress: '127.0.0.1' } });
  const closers = [];
  const res = {
    statusCode: 0, writableLength: 0, writableEnded: false, destroyed: false,
    setHeader() {}, writeHead(s) { this.statusCode = s; return this; }, flushHeaders() {},
    write() { throw new Error('socket gone'); },
    end() { this.writableEnded = true; },
    on() { return this; }, once(ev, f) { if (ev === 'close') closers.push(f); return this; },
    destroy() { if (this.destroyed) return; this.destroyed = true; for (const f of closers) f(); },
  };
  p.proxy.emit('request', req, res);
  assert.equal(res.statusCode, 200);
  assert.equal((await p.subscribe('alice-key')).status, 503, 'the slot is taken');
  const realLog = console.log;
  const realErr = console.error;
  console.log = () => {};
  console.error = () => {};
  try {
    await fetch(`http://127.0.0.1:${p.port}/v1/messages`, { method: 'POST', headers: { 'x-api-key': 'op-key', 'content-type': 'application/json' }, body: '{"model":"claude-opus-5","max_tokens":1,"messages":[]}' }).then((r) => r.arrayBuffer()).catch(() => {});
  } finally {
    console.log = realLog;
    console.error = realErr;
  }
  await until(() => res.destroyed, 3000);
  assert.equal((await p.subscribe('alice-key')).status, 200, 'and comes back');
});
