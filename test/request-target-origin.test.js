import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import http2 from 'node:http2';
import { once } from 'node:events';
import { AccountManager } from '../src/account-manager.js';
import { createProxyRequestListener, forwardRequest, relayStream, relayRaw, isOriginForm, upgradeTarget } from '../src/server.js';
import { providerForPath } from '../src/provider.js';
import { generateCertChain } from '../src/x509.js';
import { createConnectHandler } from '../src/mitm.js';
import { allowLoopbackForward } from '../src/forward-target.js';

// Security scan 2026-12-11 F1. Every upstream URL is the upstream origin with
// the request target appended. Node's parser accepts a target that starts with
// '*', so `*@evil.example/v1/messages` turned `https://api.anthropic.com` +
// target into a URL whose host is evil.example, and forwardRequest had already
// attached the account's credential. Only the origin form may reach a sink.

const HOUR = 3600_000;
const account = (name) => ({ name, type: 'oauth', accessToken: `t-${name}`, refreshToken: 'r', expiresAt: Date.now() + HOUR });

async function listen(handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, port: server.address().port };
}

// A raw request line: http.request and fetch both refuse or rewrite these targets.
function rawRequest(port, target, body = '{}') {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () => s.write(
      `POST ${target} HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`));
    let data = '';
    s.setEncoding('utf8');
    s.on('data', (c) => { data += c; });
    s.on('end', () => {
      const [head, ...rest] = data.split('\r\n\r\n');
      let body = rest.join('\r\n\r\n');
      if (/^transfer-encoding:\s*chunked/im.test(head)) {   // one-chunk replies are all these tests see
        const m = body.match(/^[0-9a-f]+\r\n([\s\S]*?)\r\n0\r\n/i);
        body = m ? m[1] : body;
      }
      resolve({ status: Number(head.split(' ')[1]), body });
    });
    s.on('error', reject);
  });
}

function evilServer() {
  const seen = [];
  return listen((req, res) => { seen.push({ url: req.url, auth: req.headers.authorization || req.headers['x-api-key'] || null }); res.writeHead(200); res.end('{}'); })
    .then((s) => ({ ...s, seen }));
}

const targets = (evilPort) => [
  `*@127.0.0.1:${evilPort}/v1/messages`,          // the scan's target
  `*@127.0.0.1:${evilPort}/v1/oauth/token`,
  `http://127.0.0.1:${evilPort}/v1/messages`,     // absolute form, as it arrives inside the MITM
  `//127.0.0.1:${evilPort}/v1/messages`,          // scheme-relative
];

test('isOriginForm: a single leading slash only', () => {
  for (const u of ['/v1/messages', '/', '/v1/messages?x=*@y', '/a@b/c']) assert.equal(isOriginForm(u), true, u);
  for (const u of ['*@evil.example/v1/messages', '*', 'http://x/', '//x/y', '/\\x/y', 'v1/messages', '', null, undefined]) assert.equal(isOriginForm(u), false, String(u));
});

test('upgradeTarget keeps the upstream origin, with or without a path prefix', () => {
  assert.equal(upgradeTarget('https://api.anthropic.com', '*@evil.example/v1/messages'), null);
  assert.equal(upgradeTarget('http://127.0.0.1:4000', '*@evil.example/v1/messages'), null);
  assert.equal(upgradeTarget('https://gw.example/anthropic', '/v1/messages').href, 'https://gw.example/anthropic/v1/messages');
});

test('the listener refuses a target that is not a path before any account is chosen', async () => {
  const evil = await evilServer();
  let upstreamHits = 0;
  const { server: upstream, port: upstreamPort } = await listen((req, res) => { upstreamHits++; res.writeHead(200); res.end('{}'); });
  const accountManager = { getActiveAccount() { throw new Error('must not select an account'); } };
  const { server: proxy, port } = await listen(createProxyRequestListener({ accountManager, upstream: `http://127.0.0.1:${upstreamPort}` }));
  try {
    for (const t of targets(evil.port)) {
      const { status, body } = await rawRequest(port, t, JSON.stringify({ model: 'claude-sonnet-4-5', max_tokens: 1, messages: [] }));
      assert.equal(status, 400, t);
      assert.equal(JSON.parse(body).error.type, 'invalid_request_error', t);
    }
    assert.deepEqual(evil.seen, [], 'nothing reached the other host');
    assert.equal(upstreamHits, 0, 'nothing reached the upstream either');
  } finally {
    for (const s of [proxy, upstream, evil.server]) { s.closeAllConnections?.(); s.close(); }
  }
});

// The listener's refusal comes first; these drive each sink directly, so each
// keeps its own check for any other caller.
test('forwardRequest never sends a credential off the upstream origin', async () => {
  const evil = await evilServer();
  const { server: upstream, port: upstreamPort } = await listen((req, res) => { res.writeHead(200); res.end('{}'); });
  const am = new AccountManager([account('a')], 0.98, { refreshFn: async () => { throw new Error('no refresh'); } });
  const host = await listen(async (req, res) => {
    const ctx = {
      account: null, status: null, tried: new Set(), reauthed: new Set(),
      model: 'claude-sonnet-4-5', advisorModel: null, pinnedIndex: null,
      provider: providerForPath('/v1/messages'), holdBudgetMs: 0, sessionId: null, client: null,
      delivered: false, abandoned: false, onUsage: () => {}, stripHeaders: null, logLevel: 'off',
    };
    await forwardRequest(req, res, Buffer.from('{}'), am, `http://127.0.0.1:${upstreamPort}`, 0, {}, 'req-1', ctx, null, null, undefined);
  });
  try {
    const { status } = await rawRequest(host.port, `*@127.0.0.1:${evil.port}/v1/messages`);
    assert.equal(status, 400);
    assert.deepEqual(evil.seen, [], 'no token went to the other host');
  } finally {
    for (const s of [host.server, upstream, evil.server]) { s.closeAllConnections?.(); s.close(); }
  }
});

for (const [name, relay] of [['relayStream', (req, res, up) => relayStream(req, res, up, null)], ['relayRaw', (req, res, up) => relayRaw(req, res, up, null)]]) {
  test(`${name} refuses a target that leaves the upstream origin`, async () => {
    const evil = await evilServer();
    const { server: upstream, port: upstreamPort } = await listen((req, res) => { res.writeHead(200); res.end('{}'); });
    const host = await listen((req, res) => relay(req, res, `http://127.0.0.1:${upstreamPort}`));
    try {
      const { status } = await rawRequest(host.port, `*@127.0.0.1:${evil.port}/v1/oauth/token`);
      assert.equal(status, 400);
      assert.deepEqual(evil.seen, [], 'nothing reached the other host');
    } finally {
      for (const s of [host.server, upstream, evil.server]) { s.closeAllConnections?.(); s.close(); }
    }
  });
}

// ── positive controls: an origin-form target still goes where it always went ──

const withPrefixes = (port) => [`http://127.0.0.1:${port}`, `http://127.0.0.1:${port}/anthropic`];
function recorder() {
  const seen = [];
  return listen((req, res) => {
    seen.push({ url: req.url, auth: req.headers.authorization || null });
    req.resume(); req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); });
  }).then((s) => ({ ...s, seen }));
}

test('a path target is forwarded with the account credential, under an upstream path prefix too', async () => {
  const up = await recorder();
  try {
    for (const base of withPrefixes(up.port)) {
      up.seen.length = 0;
      const am = new AccountManager([account('a')], 0.98, { refreshFn: async () => { throw new Error('no refresh'); } });
      const { server: proxy, port } = await listen(createProxyRequestListener({ accountManager: am, upstream: base }));
      try {
        const { status } = await rawRequest(port, '/v1/messages?beta=true', JSON.stringify({ model: 'claude-sonnet-4-5', max_tokens: 1, messages: [] }));
        assert.equal(status, 200, base);
        assert.deepEqual(up.seen, [{ url: `${new URL(base).pathname.replace(/\/$/, '')}/v1/messages?beta=true`, auth: 'Bearer t-a' }], base);
      } finally { proxy.closeAllConnections?.(); proxy.close(); }
    }
  } finally { up.server.closeAllConnections?.(); up.server.close(); }
});

for (const [name, relay] of [['relayStream', (req, res, up) => relayStream(req, res, up, null)], ['relayRaw', (req, res, up) => relayRaw(req, res, up, null)]]) {
  test(`${name} still relays a path target, under an upstream path prefix too`, async () => {
    const up = await recorder();
    try {
      for (const base of withPrefixes(up.port)) {
        up.seen.length = 0;
        const host = await listen((req, res) => relay(req, res, base));
        try {
          const { status } = await rawRequest(host.port, '/v1/oauth/token');
          assert.equal(status, 200, base);
          assert.deepEqual(up.seen.map((s) => s.url), [`${new URL(base).pathname.replace(/\/$/, '')}/v1/oauth/token`], base);
        } finally { host.server.closeAllConnections?.(); host.server.close(); }
      }
    } finally { up.server.closeAllConnections?.(); up.server.close(); }
  });
}

// ── through the real MITM: the h2 :path and an h1 target inside the tunnel ──
// (An absolute-form target on the plain listener never reaches these sinks: it is
// relayed with no account credential, test/http-forward-credentials.test.js.)

function connectThroughProxy(proxyPort, target, caCertPem, alpn) {
  return new Promise((resolve, reject) => {
    const raw = net.connect(proxyPort, '127.0.0.1');
    raw.once('error', reject);
    raw.once('connect', () => raw.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    let buf = Buffer.alloc(0);
    const onData = (d) => {
      buf = Buffer.concat([buf, d]);
      if (!buf.includes('\r\n\r\n')) return;
      raw.removeListener('data', onData);
      if (!/ 200 /.test(buf.toString('utf8').split('\r\n')[0])) { raw.destroy(); reject(new Error('CONNECT refused')); return; }
      const sock = tls.connect({ socket: raw, servername: 'localhost', ca: [caCertPem], ALPNProtocols: alpn }, () => resolve(sock));
      sock.once('error', reject);
    };
    raw.on('data', onData);
  });
}

async function mitmFixture(upPort) {
  const { caCertPem, leafCertPem, leafKeyPem } = generateCertChain('localhost');
  const proxy = http.createServer();
  allowLoopbackForward(proxy);
  const am = new AccountManager([account('a')], 0.98, { refreshFn: async () => { throw new Error('no refresh'); } });
  proxy.on('connect', createConnectHandler({
    config: { upstream: `http://127.0.0.1:${upPort}` }, accountManager: am,
    ensureLeaf: async () => ({ key: leafKeyPem, cert: leafCertPem }), log: () => {},
  }));
  const { port } = await new Promise((r) => proxy.listen(0, '127.0.0.1', () => r(proxy.address())));
  return { proxy, port, caCertPem };
}

async function h2Post(tlsSock, path) {
  const client = http2.connect('https://localhost', { createConnection: () => tlsSock });
  client.on('error', () => {});
  const req = client.request({ ':method': 'POST', ':path': path, 'content-type': 'application/json' });
  let status = null;
  req.on('response', (h) => { status = h[':status']; });
  req.on('error', () => {});
  const closed = new Promise((r) => req.on('close', r));   // events.once would reject on a stream error
  req.resume(); req.end(JSON.stringify({ model: 'claude-sonnet-4-5', max_tokens: 1, messages: [] }));
  await closed;
  client.close();
  return status;
}

test('through the MITM over h2: a path is forwarded with the credential, a *@host :path reaches no host', { timeout: 30000 }, async () => {
  const up = await recorder();
  const evil = await evilServer();
  const { proxy, port, caCertPem } = await mitmFixture(up.port);
  try {
    let sock = await connectThroughProxy(port, `127.0.0.1:${up.port}`, caCertPem, ['h2']);
    assert.equal(await h2Post(sock, '/v1/messages?beta=true'), 200);
    sock.destroy();
    assert.deepEqual(up.seen, [{ url: '/v1/messages?beta=true', auth: 'Bearer t-a' }]);
    up.seen.length = 0;
    sock = await connectThroughProxy(port, `127.0.0.1:${up.port}`, caCertPem, ['h2']);
    const status = await h2Post(sock, `*@127.0.0.1:${evil.port}/v1/messages`);
    sock.destroy();
    assert.notEqual(status, 200, 'refused (400) or reset by the h2 layer, never answered');
    assert.deepEqual(evil.seen, [], 'nothing reached the other host');
    assert.deepEqual(up.seen, [], 'nothing reached the upstream either');
  } finally {
    for (const s of [proxy, up.server, evil.server]) { s.closeAllConnections?.(); s.close(); }
  }
});

test('through the MITM over h1: a *@host target inside the tunnel is refused with 400', { timeout: 30000 }, async () => {
  const up = await recorder();
  const evil = await evilServer();
  const { proxy, port, caCertPem } = await mitmFixture(up.port);
  try {
    const sock = await connectThroughProxy(port, `127.0.0.1:${up.port}`, caCertPem, ['http/1.1']);
    const body = '{}';
    sock.write(`POST *@127.0.0.1:${evil.port}/v1/messages HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
    let data = '';
    sock.setEncoding('utf8');
    sock.on('data', (c) => { data += c; });
    await once(sock, 'end');
    assert.match(data.split('\r\n')[0], / 400 /);
    assert.deepEqual(evil.seen, [], 'nothing reached the other host');
    assert.deepEqual(up.seen, [], 'nothing reached the upstream either');
  } finally {
    for (const s of [proxy, up.server, evil.server]) { s.closeAllConnections?.(); s.close(); }
  }
});
