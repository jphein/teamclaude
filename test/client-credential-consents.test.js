// Upstream-sync W2a (upstream 8703af7, e487303; xreview PR 177 r1): /v1/privacy-consents and /v1/pages are the client
// login's own plane. These pin the cases around the happy path: every spelling a client can send is classified the same
// way the request is dispatched; a client with no credential of its own is never given a fleet one, not even after an
// upstream 401 or 429; and the proxy's own key gate still runs first, its key never travelling upstream.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { AccountManager } from '../src/account-manager.js';
import { createProxyRequestListener, createProxyServer } from '../src/server.js';

async function listen(handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, port: server.address().port };
}

/** An upstream that records each request and answers with `status`. */
async function recordingUpstream(status = 200) {
  const seen = [];
  const r = await listen((req, res) => {
    req.resume();
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, authorization: req.headers.authorization ?? null, xApiKey: req.headers['x-api-key'] ?? null });
      res.writeHead(status, { 'content-type': 'application/json', 'retry-after': '1' });
      res.end('{}');
    });
  });
  return { ...r, seen };
}

const refusingManager = {
  accounts: [],
  getActiveAccount() { throw new Error('must not rotate a client-plane request'); },
};

function raw(port, method, path, headers = {}, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers, agent: false }, (res) => {
      res.resume(); res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end(body);
  });
}

// A pinned request (/tc-acct/a/...) needs account `a` to exist: there a real pool serves, and the fleet token it would
// inject is the tell.
const pool = () => new AccountManager([{ name: 'a', type: 'oauth', accessToken: 'fleet-token', refreshToken: 'r', expiresAt: Date.now() + 3600_000 }], 0.98);

async function viaListener(upstream, fn, accountManager = refusingManager) {
  const listener = createProxyRequestListener({ accountManager, upstream: `http://127.0.0.1:${upstream.port}` });
  const { server: proxy, port } = await listen(listener);
  try { await fn(port); } finally { proxy.closeAllConnections?.(); proxy.close(); upstream.server.close(); }
}

// The spellings below are classified as the client plane, as they are dispatched: the query is dropped whole for
// classification but kept on the wire; percent-encoding is decoded once for classification and left as sent on the
// wire (a malformed escape falls back to decoding segment by segment); a backslash is a separator to both. On the wire
// a backslash arrives as '/' because the relay builds its target with `new URL()`, whose WHATWG parser folds it for
// http(s) in this process (the same fold oauth-client-credential.test.js pins for /api\oauth\profile), so the
// classification and the request that leaves agree.
for (const [method, path, onWire] of [
  ['PUT', '/v1/privacy-consents?foo=bar', '/v1/privacy-consents?foo=bar'],
  ['PUT', '/v1/privacy-consents?beta=true&foo=bar', '/v1/privacy-consents?beta=true&foo=bar'],
  ['PUT', '/v1/privacy-consents?foo=bar&beta=true', '/v1/privacy-consents?foo=bar&beta=true'],
  ['PUT', '/v1/privacy%2dconsents', '/v1/privacy%2dconsents'],
  ['GET', '/v1/%70rivacy-consents/checkup', '/v1/%70rivacy-consents/checkup'],
  ['GET', '/v1/%70ages/abc', '/v1/%70ages/abc'],
  ['GET', '/v1/pages?cursor=x', '/v1/pages?cursor=x'],
  ['GET', '/v1/%70ages/%ZZ', '/v1/%70ages/%ZZ'],
  ['PUT', '/v1/privacy%2dconsents/%E0%A4', '/v1/privacy%2dconsents/%E0%A4'],
  ['GET', '/v1\\pages\\abc', '/v1/pages/abc'],
  ['GET', '/tc-acct/a/v1\\privacy-consents\\checkup', '/v1/privacy-consents/checkup'],
  ['GET', '/tc-acct/a/v1/%70ages/abc', '/v1/%70ages/abc'],
]) {
  test(`${method} ${path} is the client plane, never rotated`, async () => {
    const up = await recordingUpstream();
    await viaListener(up, async (port) => {
      assert.equal(await raw(port, method, path, { authorization: 'Bearer client-own-token' }, method === 'GET' ? undefined : '{}'), 200);
      assert.deepEqual(up.seen.map(s => [s.url, s.authorization]), [[onWire, 'Bearer client-own-token']]);
    }, path.startsWith('/tc-acct/') ? pool() : refusingManager);
  });
}

test('a client with no credential of its own is given none: upstream sees no Authorization, rotation is never consulted', async () => {
  const up = await recordingUpstream();
  await viaListener(up, async (port) => {
    assert.equal(await raw(port, 'PUT', '/v1/privacy-consents', {}, '{}'), 200);
    assert.equal(await raw(port, 'GET', '/v1/pages/abc'), 200);
    assert.deepEqual(up.seen.map(s => [s.url, s.authorization, s.xApiKey]), [['/v1/privacy-consents', null, null], ['/v1/pages/abc', null, null]]);
  });
});

for (const status of [401, 429]) {
  test(`an upstream ${status} on the client plane goes back to the client: one attempt, no fleet retry`, async () => {
    const up = await recordingUpstream(status);
    await viaListener(up, async (port) => {
      assert.equal(await raw(port, 'PUT', '/v1/privacy-consents', { authorization: 'Bearer client-own-token' }, '{}'), status);
      assert.equal(await raw(port, 'GET', '/v1/privacy-consents/checkup', {}), status);
      assert.deepEqual(up.seen.map(s => s.authorization), ['Bearer client-own-token', null]);
    });
  });
}

test('with a proxy key configured, the gate runs first and the proxy key never travels upstream', async () => {
  const up = await recordingUpstream();
  const am = new AccountManager([{ name: 'a', type: 'oauth', accessToken: 'fleet-token', refreshToken: 'r', expiresAt: Date.now() + 3600_000 }], 0.98);
  const server = createProxyServer(am, { proxy: { host: '127.0.0.1', apiKey: 'k-gate', trustLoopback: false }, upstream: `http://127.0.0.1:${up.port}` }, {});
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = server.address().port;
  try {
    const host = `127.0.0.1:${port}`;
    assert.equal(await raw(port, 'PUT', '/v1/privacy-consents', { host, authorization: 'Bearer client-own-token' }, '{}'), 401, 'no proxy key');
    assert.equal(await raw(port, 'GET', '/v1/pages/abc', { host, 'x-api-key': 'wrong' }), 401, 'a wrong proxy key');
    assert.equal(up.seen.length, 0, 'upstream reached without the proxy key');
    assert.equal(await raw(port, 'PUT', '/v1/privacy-consents', { host, 'x-api-key': 'k-gate', authorization: 'Bearer client-own-token' }, '{}'), 200);
    assert.deepEqual(up.seen.map(s => [s.url, s.authorization]), [['/v1/privacy-consents', 'Bearer client-own-token']]);
    assert.equal(up.seen[0].xApiKey, null, 'the proxy key was sent upstream');
    // admitted by the proxy key alone, with no credential of its own: upstream gets neither header, and no fleet token
    assert.equal(await raw(port, 'GET', '/v1/privacy-consents/checkup', { host, 'x-api-key': 'k-gate' }), 200);
    assert.deepEqual(up.seen[1], { method: 'GET', url: '/v1/privacy-consents/checkup', authorization: null, xApiKey: null });
  } finally {
    server.closeAllConnections?.(); server.close(); up.server.close();
  }
});
