import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { ReadableStream } from 'node:stream/web';
import { TextEncoder } from 'node:util';
import fs, { readdirSync, readFileSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer, resolveLogLevel, resolveLogMaxBodyBytes, streamResponse } from '../src/server.js';
import { tmpDirSync } from '../test-helpers/tmp.js';

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function makeAccounts() {
  return new AccountManager(
    [{ name: 'a', type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3600_000 }],
    0.98,
  );
}

// Read the single log file the proxy wrote for one request.
// The request log is finished asynchronously after the client has its
// response (a streamed body is closed when the relay ends), so a fixed sleep
// races a slow runner — CI node 20 read an empty file once (PR #22). Poll
// until the response section is there and the file has stopped growing.
// strict: past the deadline, fail naming what was missing, instead of handing back whatever is there.
async function settledLog(dir, timeoutMs = 5000, { strict = false } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = -1;
  for (;;) {
    const file = readdirSync(dir).find(f => f.endsWith('.log'));
    const content = file ? readFileSync(join(dir, file), 'utf8') : '';
    if (content.includes('=== RESPONSE') && content.length === last) return content;
    last = content.length;
    if (Date.now() > deadline) {
      if (strict) {
        assert.fail(`the request log did not settle within ${timeoutMs} ms: ${file
          ? `${content.length} bytes, ${content.includes('=== RESPONSE') ? 'still growing' : 'no RESPONSE section yet'}`
          : 'no log file yet'}`);
      }
      return readOnlyLog(dir);
    }
    await new Promise(r => setTimeout(r, 25));
  }
}

function readOnlyLog(dir) {
  const file = readdirSync(dir).find(f => f.endsWith('.log'));
  assert.ok(file, 'a log file was written');
  return readFileSync(join(dir, file), 'utf8');
}

// A loaded runner, made exact (Flow 26aca015: a fixed 150 ms wait read the request log before it was written, 1 run in
// 5,379 under the full suite). Every request log opened while this is on holds its first write for delayMs; the
// writes after it queue behind it as they would on a slow disk. Test-only: fs.createWriteStream is wrapped and
// syncBuiltinESMExports() carries the wrapper to server.js's named import. Returns the restore.
function slowRequestLogs(delayMs) {
  const orig = fs.createWriteStream;
  fs.createWriteStream = function (path, opts) {
    const ws = orig.call(this, path, opts);
    if (!String(path).endsWith('.log')) return ws;
    let first = true;
    const hold = (fn) => (...a) => {
      if (!first) return fn.apply(ws, a);
      first = false; setTimeout(() => fn.apply(ws, a), delayMs);
    };
    ws._write = hold(ws._write);
    if (ws._writev) ws._writev = hold(ws._writev);
    return ws;
  };
  syncBuiltinESMExports();
  return () => { fs.createWriteStream = orig; syncBuiltinESMExports(); };
}

const REQ_MARKER = 'QQQREQUESTBODYQQQ';
const RES_MARKER = 'ZZZRESPONSEBODYZZZ';

test('logLevel "headers" logs both heads and neither body', { timeout: 20000 }, async () => {
  const dir = tmpDirSync('tc-loglevel-');
  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ marker: RES_MARKER }));
  });
  const upPort = await listen(upstream);
  const proxy = createProxyServer(makeAccounts(), {
    proxy: { apiKey: 'k' }, upstream: `http://127.0.0.1:${upPort}`, logDir: dir, logLevel: 'headers',
  });
  const proxyPort = await listen(proxy);
  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ marker: REQ_MARKER }),
    });
    assert.match(await res.text(), new RegExp(RES_MARKER));
    const content = await settledLog(dir);
    assert.match(content, /=== REQUEST \(account: a/);
    assert.match(content, /=== RESPONSE 200 ===/);
    assert.doesNotMatch(content, /=== REQUEST BODY ===/);
    assert.doesNotMatch(content, /=== RESPONSE BODY ===/);
    assert.ok(!content.includes(REQ_MARKER), 'request body must not reach the log');
    assert.ok(!content.includes(RES_MARKER), 'response body must not reach the log');
  } finally {
    proxy.close(); upstream.close(); rmSync(dir, { recursive: true, force: true });
  }
});

// A complete (non-streamed) body is already held whole in memory, so keeping the
// tail costs nothing — and the tail is where the newest message and the latest
// tool result live.
test('logMaxBodyBytes keeps the head and the tail of a complete body, drops the middle', { timeout: 20000 }, async () => {
  const dir = tmpDirSync('tc-logcap-');
  const HEAD = 'HHHHEADHHH';
  const MID = 'MMMMIDMMM';
  const TAIL = 'TTTTAILTTT';
  const filler = 'a'.repeat(100_000);
  const payload = JSON.stringify({ head: HEAD, a: filler, mid: MID, b: filler, tail: TAIL });
  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(payload);
  });
  const upPort = await listen(upstream);
  const proxy = createProxyServer(makeAccounts(), {
    proxy: { apiKey: 'k' }, upstream: `http://127.0.0.1:${upPort}`, logDir: dir, logMaxBodyBytes: 4096,
  });
  const proxyPort = await listen(proxy);
  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    const relayed = await res.text();
    assert.equal(relayed, payload, 'the client still receives the whole body');
    const content = await settledLog(dir);
    assert.ok(content.includes(HEAD), 'head of the body is kept');
    assert.ok(content.includes(TAIL), 'tail of the body is kept');
    assert.ok(!content.includes(MID), 'middle of the body is dropped');
    assert.match(content, /truncated/);
    assert.ok(content.length < 40_000, `log stayed bounded, got ${content.length} bytes`);
  } finally {
    proxy.close(); upstream.close(); rmSync(dir, { recursive: true, force: true });
  }
});

// The streamed path cannot keep a tail: buffering one would break the property
// that a request blocking mid-stream leaves its partial body readable on disk.
test('logMaxBodyBytes truncates a streamed body from the head only', { timeout: 20000 }, async () => {
  const dir = tmpDirSync('tc-logcap-sse-');
  const TAIL = 'TTTTAILTTT';
  const upstream = http.createServer(async (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('event: message_start\ndata: {"type":"message_start"}\n\n');
    for (let i = 0; i < 20; i++) res.write(`event: chunk\ndata: ${'x'.repeat(1000)}\n\n`);
    res.write(`event: message_stop\ndata: ${TAIL}\n\n`);
    res.end();
  });
  const upPort = await listen(upstream);
  const proxy = createProxyServer(makeAccounts(), {
    proxy: { apiKey: 'k' }, upstream: `http://127.0.0.1:${upPort}`, logDir: dir, logMaxBodyBytes: 2048,
  });
  const proxyPort = await listen(proxy);
  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"stream":true}',
    });
    assert.match(await res.text(), new RegExp(TAIL), 'the client still receives the whole stream');
    const content = await settledLog(dir);
    assert.match(content, /=== RESPONSE BODY \(streamed\) ===/);
    assert.match(content, /event: message_start/, 'head of the stream is kept');
    assert.ok(!content.includes(TAIL), 'tail of a streamed body is not buffered to be kept');
    assert.match(content, /truncated/);
    assert.ok(content.length < 20_000, `log stayed bounded, got ${content.length} bytes`);
  } finally {
    proxy.close(); upstream.close(); rmSync(dir, { recursive: true, force: true });
  }
});

// Regression pin, not a red test: a config that sets only logDir keeps the
// fidelity it has today.
test('a config with only logDir still logs both bodies in full', { timeout: 20000 }, async () => {
  const dir = tmpDirSync('tc-logdefault-');
  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ marker: RES_MARKER }));
  });
  const upPort = await listen(upstream);
  const proxy = createProxyServer(makeAccounts(), {
    proxy: { apiKey: 'k' }, upstream: `http://127.0.0.1:${upPort}`, logDir: dir,
  });
  const proxyPort = await listen(proxy);
  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ marker: REQ_MARKER }),
    });
    await res.text();
    const content = await settledLog(dir);
    assert.match(content, /=== REQUEST BODY ===/);
    assert.match(content, /=== RESPONSE BODY ===/);
    assert.ok(content.includes(REQ_MARKER));
    assert.ok(content.includes(RES_MARKER));
    assert.ok(!content.includes('truncated'), 'a body under the cap is written whole');
  } finally {
    proxy.close(); upstream.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test('logLevel "off" leaves the directory empty', { timeout: 20000 }, async () => {
  const dir = tmpDirSync('tc-logoff-');
  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ marker: RES_MARKER }));
  });
  const upPort = await listen(upstream);
  const proxy = createProxyServer(makeAccounts(), {
    proxy: { apiKey: 'k' }, upstream: `http://127.0.0.1:${upPort}`, logDir: dir, logLevel: 'off',
  });
  const proxyPort = await listen(proxy);
  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    assert.match(await res.text(), new RegExp(RES_MARKER), 'the request is still served');
    await new Promise(r => setTimeout(r, 150));
    assert.deepEqual(readdirSync(dir), [], 'no log file is opened');
  } finally {
    proxy.close(); upstream.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveLogLevel accepts the three modes and falls back to body', () => {
  for (const level of ['off', 'headers', 'body']) {
    assert.equal(resolveLogLevel({ logLevel: level }), level);
  }
  assert.equal(resolveLogLevel({}), 'body');
  assert.equal(resolveLogLevel(null), 'body');
  assert.equal(resolveLogLevel({ logLevel: 'verbose' }), 'body');
  assert.equal(resolveLogLevel({ logLevel: 2 }), 'body');
});

test('logLevel "headers" writes no section for a streamed body', { timeout: 20000 }, async () => {
  const dir = tmpDirSync('tc-loghdr-sse-');
  const upstream = http.createServer(async (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`event: message_start\ndata: {"marker":"${RES_MARKER}"}\n\n`);
    await new Promise(r => setTimeout(r, 20));
    res.write('event: message_stop\ndata: {}\n\n');
    res.end();
  });
  const upPort = await listen(upstream);
  const proxy = createProxyServer(makeAccounts(), {
    proxy: { apiKey: 'k' }, upstream: `http://127.0.0.1:${upPort}`, logDir: dir, logLevel: 'headers',
  });
  const proxyPort = await listen(proxy);
  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"stream":true}',
    });
    assert.match(await res.text(), new RegExp(RES_MARKER), 'the client still receives the stream');
    const content = await settledLog(dir);
    assert.match(content, /=== RESPONSE 200 ===/);
    // The state this level introduces: the log file is open while the body
    // writer is null, a pairing that previously meant no log file at all.
    assert.doesNotMatch(content, /=== RESPONSE BODY \(streamed\) ===/);
    assert.ok(!content.includes(RES_MARKER), 'streamed body must not reach the log');
  } finally {
    proxy.close(); upstream.close(); rmSync(dir, { recursive: true, force: true });
  }
});

// Every shape an operator can put in this key, so the effect of each is read
// off the table rather than inferred. A quoted number is a common JSON slip.
test('resolveLogMaxBodyBytes reads each input shape', () => {
  const at = (logMaxBodyBytes) => resolveLogMaxBodyBytes({ logMaxBodyBytes });
  assert.equal(at(0), 0);
  assert.equal(at('0'), 0);
  assert.equal(at(''), 262_144);
  assert.equal(at('   '), 262_144);
  assert.equal(at(65_536), 65_536);
  assert.equal(at('65536'), 65_536);
  assert.equal(at(-1), 262_144);
  assert.equal(at('week'), 262_144);
  assert.equal(at(null), 262_144);
  assert.equal(at(true), 262_144);
  assert.equal(resolveLogMaxBodyBytes({}), 262_144);
  assert.equal(resolveLogMaxBodyBytes(null), 262_144);
});

// streamResponse rethrows a mid-stream read error, so without the finally the
// note describing what the cap dropped would be lost on exactly the path where
// a reader most needs to tell a capped body from a severed one.
test('the truncation note survives a stream that dies mid-body', { timeout: 20000 }, async () => {
  const dir = tmpDirSync('tc-logcap-abort-');
  const upstream = http.createServer(async (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (let i = 0; i < 8; i++) res.write(`event: chunk\ndata: ${'x'.repeat(500)}\n\n`);
    await new Promise(r => setTimeout(r, 20));
    res.socket.destroy();
  });
  const upPort = await listen(upstream);
  const proxy = createProxyServer(makeAccounts(), {
    proxy: { apiKey: 'k' }, upstream: `http://127.0.0.1:${upPort}`, logDir: dir, logMaxBodyBytes: 512,
  });
  const proxyPort = await listen(proxy);
  try {
    try {
      const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"stream":true}',
      });
      await res.text();
    } catch { /* the severed upstream reaches the client as a broken response */ }
    await new Promise(r => setTimeout(r, 300));

    const content = readOnlyLog(dir);
    assert.match(content, /=== RESPONSE BODY \(streamed\) ===/);
    assert.match(content, /truncated/, 'the note is written from the finally, not the success path');
  } finally {
    proxy.close(); upstream.close(); rmSync(dir, { recursive: true, force: true });
  }
});

// The cap applies to the request direction too, which is the headline case:
// Claude Code re-sends the whole context on every turn.
test('logMaxBodyBytes truncates the request body and still forwards it whole', { timeout: 20000 }, async () => {
  const dir = tmpDirSync('tc-logcap-req-');
  const HEAD = 'HHHHEADHHH';
  const MID = 'MMMMIDMMM';
  const TAIL = 'TTTTAILTTT';
  const filler = 'a'.repeat(100_000);
  const payload = JSON.stringify({ head: HEAD, a: filler, mid: MID, b: filler, tail: TAIL });
  let received = '';
  const upstream = http.createServer((req, res) => {
    req.on('data', (c) => { received += c; });
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  const upPort = await listen(upstream);
  const proxy = createProxyServer(makeAccounts(), {
    proxy: { apiKey: 'k' }, upstream: `http://127.0.0.1:${upPort}`, logDir: dir, logMaxBodyBytes: 4096,
  });
  const proxyPort = await listen(proxy);
  const restore = slowRequestLogs(1000);   // the log's first write waits a second; the request does not
  try {
    const res = await fetch(`http://127.0.0.1:${proxyPort}/v1/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: payload,
    });
    await res.text();
    // poll until the log has settled (bounded: a log that never settles fails, named), never a fixed wait
    const content = await settledLog(dir, 5000, { strict: true });

    assert.equal(received, payload, 'upstream still receives the whole request body');
    assert.match(content, /=== REQUEST BODY ===/);
    assert.ok(content.includes(HEAD), 'head of the request body is kept');
    assert.ok(content.includes(TAIL), 'tail of the request body is kept');
    assert.ok(!content.includes(MID), 'middle of the request body is dropped');
    assert.match(content, /truncated/);
  } finally {
    restore();
    proxy.close(); upstream.close(); rmSync(dir, { recursive: true, force: true });
  }
});

// security scan 12-11 F3: the body cap counted input bytes only; a pretty-printed section now has an output budget too
test('BodyWriter: a pretty-printed section writes at most PRETTY_OUTPUT_FACTOR x the cap, then the rest raw with a note', async () => {
  const { BodyWriter, PRETTY_OUTPUT_FACTOR, prettyStopNote } = await import('../src/request-log.js');
  let written = '';
  const cap = 4096;
  const w = new BodyWriter((t) => { written += t; }, 'request body', 'application/json', cap);
  // a comma flood at depth 16: each byte expands to about 35 characters
  const body = Buffer.from('[' + '['.repeat(15) + ','.repeat(cap));
  for (let i = 0; i < body.length; i += 512) w.chunk(body.subarray(i, i + 512));
  w.end();
  assert.ok(written.length <= PRETTY_OUTPUT_FACTOR * cap + cap + 512, `wrote ${written.length} for a ${cap}-byte cap`);
  assert.ok(written.includes(prettyStopNote), 'says where pretty-printing stopped');
  // control: a small JSON body is pretty-printed whole, no note
  let small = '';
  const w2 = new BodyWriter((t) => { small += t; }, 'request body', 'application/json', cap);
  w2.chunk(Buffer.from('{"a":[1,2]}')); w2.end();
  assert.ok(small.includes('"a": [\n') && !small.includes(prettyStopNote));
});

// Upstream 607ecd2. A relay waits on the client's socket and on the log's file
// in turn, and 'drain' fires once. With the client's wait armed only after the
// log's, a drain that fired while the relay waited on the log was lost, and
// nothing woke the relay again: with a log on it stopped for good at the first
// chunk that filled the client's socket. The client here reads as fast as it
// can. A relay that stops leaves the request open, which the runner's timeout
// reports; the servers are closed in an after hook, which a timed-out test
// still runs, so that such a run ends instead of keeping the test process alive.
/**
 * @param {import('node:test').TestContext} t
 * @param {string} contentType
 * @param {number} total
 */
async function relayWithLog(t, contentType, total) {
  const dir = tmpDirSync('tc-logdrain-');
  const CHUNK = 64 * 1024;
  const chunk = Buffer.alloc(CHUNK, 0x61);
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', async () => {
      res.writeHead(200, { 'content-type': contentType });
      for (let sent = 0; sent < total - CHUNK; sent += CHUNK) {
        if (!res.write(chunk)) await new Promise(r => res.once('drain', r));
      }
      res.end(chunk);
    });
  });
  const upPort = await listen(upstream);
  const proxy = createProxyServer(makeAccounts(), { proxy: { apiKey: 'k' }, upstream: `http://127.0.0.1:${upPort}`, logDir: dir });
  const proxyPort = await listen(proxy);
  t.after(() => {
    proxy.closeAllConnections(); upstream.closeAllConnections();
    proxy.close(); upstream.close(); rmSync(dir, { recursive: true, force: true });
  });
  const log = console.log;
  console.log = () => {};
  try {
    return await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: proxyPort, method: 'POST', path: '/v1/messages', headers: { 'content-type': 'application/json', 'x-api-key': 'k' } }, (res) => {
        let received = 0;
        res.on('data', (c) => { received += c.length; });
        res.on('end', () => resolve({ received }));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.end('{"model":"m","messages":[],"stream":true}');
    });
  } finally {
    console.log = log;
  }
}

// Each drain wait listens for 'drain' and for 'close', and removes both when
// either fires: the 'close' one left behind would add one listener per
// backpressure cycle for as long as a stream runs to a slow client. Here every
// write is queued and drains a tick later, for 50 cycles.
test('a relay through many backpressure cycles keeps its close listeners bounded', async () => {
  const res = new class extends EventEmitter {
    destroyed = false; writableEnded = false; headersSent = true; maxClose = 0;
    write() { this.maxClose = Math.max(this.maxClose, this.listenerCount('close')); setImmediate(() => this.emit('drain')); return false; }
    end() { this.writableEnded = true; }
  }();
  let n = 0;
  const stream = new ReadableStream({
    pull(controller) { if (n < 50) controller.enqueue(new TextEncoder().encode(`event: ping\ndata: {"n":${n++}}\n\n`)); else controller.close(); },
  });
  await streamResponse(stream, res, { index: 0 }, { recordTokenUsage() {} }, null);
  assert.equal(n, 50);
  assert.equal(res.writableEnded, true);
  assert.ok(res.maxClose <= 2, `at most the relay's own close listener and one drain wait's, saw ${res.maxClose}`);
});

test('an event stream relayed with a request log on reaches the client whole', { timeout: 30_000 }, async (t) => {
  const total = 2 * 1024 * 1024;
  const got = await relayWithLog(t, 'text/event-stream', total);
  assert.equal(got.received, total, 'every byte reached the client');
});
