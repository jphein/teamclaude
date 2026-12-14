// Security scan 12-11 F7, the opt-in global-fetch transport (TEAMROUTER_UPSTREAM_GLOBAL_FETCH): its Response is
// undici's, whose arrayBuffer() has no bound of ours, so forwardRequest must read it through readResponseBytes too.
// The flag is read when upstream-fetch.js loads, so it is set before the dynamic imports below.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

process.env.TEAMROUTER_UPSTREAM_GLOBAL_FETCH = '1';
const { AccountManager } = await import('../src/account-manager.js');
const { createProxyServer } = await import('../src/server.js');
const { MAX_RESPONSE_BYTES } = await import('../src/upstream-fetch.js');

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

test('F7 (global fetch): a non-streaming answer declared past the limit fails fast instead of being held', async () => {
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
  const proxy = createProxyServer(am, { proxy: {}, upstream: 'http://127.0.0.1:' + upPort }, {});
  const port = await listen(proxy);
  try {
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

test('F7 (global fetch): relayRaw refuses an oversized answer with 502 and drops the upstream', async () => {
  const { relayRaw } = await import('../src/server.js');
  let upstreamClosed = false;
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(MAX_RESPONSE_BYTES + 1) });
      res.write('{"access_token":');   // then hold the connection open
      res.on('close', () => { upstreamClosed = true; });
    });
  });
  const upPort = await listen(upstream);
  const front = http.createServer((req, res) => { relayRaw(req, res, 'http://127.0.0.1:' + upPort, null); });
  const port = await listen(front);
  try {
    const res = await fetch('http://127.0.0.1:' + port + '/v1/oauth/token', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(10_000),
    });
    await res.text();
    assert.equal(res.status, 502);
    for (let i = 0; i < 50 && !upstreamClosed; i++) await new Promise((f) => setTimeout(f, 20));
    assert.equal(upstreamClosed, true, 'the upstream connection was torn down');
  } finally {
    front.closeAllConnections?.(); front.close();
    upstream.closeAllConnections?.(); upstream.close();
  }
});

test('F7 r1: relayRaw decodes as fetch text() does: a leading BOM is dropped', async () => {
  const { relayRaw } = await import('../src/server.js');
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"access_token":"t"}')]));
    });
  });
  const upPort = await listen(upstream);
  const front = http.createServer((req, res) => { relayRaw(req, res, 'http://127.0.0.1:' + upPort, null); });
  const port = await listen(front);
  try {
    const res = await fetch('http://127.0.0.1:' + port + '/v1/oauth/token', { method: 'POST', body: '{}' });
    const raw = Buffer.from(await res.arrayBuffer());
    assert.equal(res.status, 200);
    assert.equal(raw.toString('utf8'), '{"access_token":"t"}', 'no BOM in what the client gets');
  } finally {
    front.closeAllConnections?.(); front.close();
    upstream.closeAllConnections?.(); upstream.close();
  }
});
