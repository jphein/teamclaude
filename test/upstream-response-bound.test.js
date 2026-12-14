// Security scan 12-11 F7: a non-streaming upstream body is read whole only up to MAX_RESPONSE_BYTES. Before, an
// upstream answering 200 with a body that never ends (a hostile third-party backend) grew the proxy's memory until
// the host killed it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { ReadableStream } from 'node:stream/web';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { MAX_RESPONSE_BYTES, readResponseBytes, upstreamFetch } from '../src/upstream-fetch.js';

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

/** A web stream of `n` chunks of `size` bytes, recording whether it was cancelled. */
function chunked(n, size) {
  const seen = { cancelled: false, pulled: 0 };
  const body = new ReadableStream({
    pull(c) { if (seen.pulled++ < n) c.enqueue(new Uint8Array(size).fill(0x61)); else c.close(); },
    cancel() { seen.cancelled = true; },
  });
  return { body, seen };
}

test('F7: within the limit the whole body comes back, byte for byte', async () => {
  const { body } = chunked(4, 1000);
  const buf = await readResponseBytes({ body }, 4000);
  assert.equal(buf.length, 4000);
  assert.equal(buf.toString(), 'a'.repeat(4000));
  assert.equal((await readResponseBytes({ body: null })).length, 0);
});

test('F7: one byte past the limit is refused and the stream cancelled', async () => {
  const { body, seen } = chunked(1_000_000, 1000);   // a body that would be ~1 GB
  await assert.rejects(readResponseBytes({ body }, 4000), (e) => e.code === 'TEAMCLAUDE_RESPONSE_TOO_LARGE');
  assert.equal(seen.cancelled, true);
  assert.ok(seen.pulled < 10, 'it stopped reading at the limit: ' + seen.pulled);
});

test('F7: a declared Content-Length past the limit is refused before a byte is read', async () => {
  const { body, seen } = chunked(10, 1000);
  const headers = { get: (n) => (n === 'content-length' ? String(MAX_RESPONSE_BYTES + 1) : null) };
  await assert.rejects(readResponseBytes({ body, headers }), (e) => e.code === 'TEAMCLAUDE_RESPONSE_TOO_LARGE');
  assert.equal(seen.cancelled, true);
});

test('F7: a real upstream that never ends is cut at the limit and its socket closed', async () => {
  let closed = false;
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    const tick = setInterval(() => res.write('x'.repeat(64 * 1024)), 1);
    res.on('close', () => { closed = true; clearInterval(tick); });
  });
  const port = await listen(upstream);
  try {
    const r = await upstreamFetch(`http://127.0.0.1:${port}/v1/messages`, { method: 'POST', body: '{}' });
    await assert.rejects(readResponseBytes(r, 1024 * 1024), (e) => e.code === 'TEAMCLAUDE_RESPONSE_TOO_LARGE');
    for (let i = 0; i < 50 && !closed; i++) await new Promise((f) => setTimeout(f, 20));
    assert.equal(closed, true, 'the upstream connection was torn down');
  } finally {
    upstream.closeAllConnections?.();
    upstream.close();
  }
});

test('F7: text() and json() on an upstream response share the bound (declared length past it)', async () => {
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(MAX_RESPONSE_BYTES + 1) });
    res.write('{');   // and then nothing: the declared length is the tell
  });
  const port = await listen(upstream);
  try {
    const r1 = await upstreamFetch(`http://127.0.0.1:${port}/`, {});
    await assert.rejects(r1.text(), (e) => e.code === 'TEAMCLAUDE_RESPONSE_TOO_LARGE');
    const r2 = await upstreamFetch(`http://127.0.0.1:${port}/`, {});
    await assert.rejects(r2.json(), (e) => e.code === 'TEAMCLAUDE_RESPONSE_TOO_LARGE');
  } finally {
    upstream.closeAllConnections?.();
    upstream.close();
  }
});

test('F7: through the proxy, a non-streaming answer declared past the limit fails fast instead of being held', async () => {
  let upstreamClosed = false;
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(MAX_RESPONSE_BYTES + 1) });
      res.write('{"id":"msg_1"');   // then hold the connection open
      res.on('close', () => { upstreamClosed = true; });
    });
  });
  const upPort = await listen(upstream);
  const am = new AccountManager([{ name: 'alice@example.com', type: 'apikey', apiKey: 'k1' }], 0.98);
  const proxy = createProxyServer(am, { proxy: {}, upstream: `http://127.0.0.1:${upPort}` }, {});
  const port = await listen(proxy);
  try {
    // Headers are already relayed when the body is read, so the refusal reaches the client as a cut connection
    // (as any upstream body that dies mid-read does), or as an error status: never a complete 200, never a hang.
    const t0 = Date.now();
    let outcome;
    try {
      const res = await fetch('http://127.0.0.1:' + port + '/v1/messages', {
        method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(10_000),
        body: JSON.stringify({ model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'hi' }] }),
      });
      await res.text();
      outcome = 'status ' + res.status;
      assert.notEqual(res.status, 200, 'an oversized answer is not relayed whole as a success');
    } catch (e) {
      if (e?.code === 'ERR_ASSERTION') throw e;
      assert.notEqual(e?.name, 'TimeoutError', 'the proxy held the request instead of refusing the body');
      outcome = 'cut';
    }
    assert.ok(Date.now() - t0 < 10_000, outcome);
    for (let i = 0; i < 50 && !upstreamClosed; i++) await new Promise((f) => setTimeout(f, 20));
    assert.equal(upstreamClosed, true, 'the upstream connection was torn down');
  } finally {
    proxy.closeAllConnections?.(); proxy.close();
    upstream.closeAllConnections?.(); upstream.close();
  }
});

// ---------- xreview PR 144 r1
test('F7 r1: HEAD and 304 answers declaring a representation past the limit are bodyless, not refused', async () => {
  const upstream = http.createServer((req, res) => {
    const status = req.url === '/304' ? 304 : 200;
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(MAX_RESPONSE_BYTES + 1) });
    res.end();
  });
  const port = await listen(upstream);
  try {
    const head = await upstreamFetch('http://127.0.0.1:' + port + '/', { method: 'HEAD' });
    assert.equal((await head.text()), '');
    const nm = await upstreamFetch('http://127.0.0.1:' + port + '/304', {});
    assert.equal((await readResponseBytes(nm)).length, 0);
    const native = await fetch('http://127.0.0.1:' + port + '/', { method: 'HEAD' });
    assert.equal((await readResponseBytes(native, undefined, { method: 'HEAD' })).length, 0);
  } finally {
    upstream.closeAllConnections?.();
    upstream.close();
  }
});

test('F7 r1: a native fetch body of unknown length is cancelled past the limit and its upstream closed', async () => {
  let closed = false;
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });   // chunked: no declared length
    const tick = setInterval(() => res.write('x'.repeat(64 * 1024)), 1);
    res.on('close', () => { closed = true; clearInterval(tick); });
  });
  const port = await listen(upstream);
  try {
    const r = await fetch('http://127.0.0.1:' + port + '/');
    await assert.rejects(readResponseBytes(r, 1024 * 1024), (e) => e.code === 'TEAMCLAUDE_RESPONSE_TOO_LARGE');
    for (let i = 0; i < 100 && !closed; i++) await new Promise((f) => setTimeout(f, 20));
    assert.equal(closed, true, 'the upstream connection was torn down');
  } finally {
    upstream.closeAllConnections?.();
    upstream.close();
  }
});

test('F7 r1: arbitrary binary bytes come back unchanged, exactly at the limit', async () => {
  const bytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
  const body = new ReadableStream({ start(c) { c.enqueue(new Uint8Array(bytes)); c.close(); } });
  const out = await readResponseBytes({ body }, 256);
  assert.ok(out.equals(bytes));
});
