// Security scan 12-11 F28: a MITM tunnel was judged only at its CONNECT, so a client key removed by a reload kept
// spending the fleet over a tunnel already open. Each request and upgrade in a tunnel is now judged again, on the grant
// the CONNECT was admitted on, against the live config.proxy; one that lapsed closes the tunnel unanswered.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http2 from 'node:http2';
import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import { generateCertChain } from '../src/x509.js';
import { createConnectHandler, connectGrant, grantHolds } from '../src/mitm.js';
import { allowLoopbackForward } from '../src/forward-target.js';
import { AccountManager } from '../src/account-manager.js';

const T = { timeout: 30_000 };
const basic = (user, pass) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
const ALICE = { name: 'alice', key: 'alice-key' };
const BOB = { name: 'bob', key: 'bob-key' };
// RFC 6455 sample nonce, built at run time as loopback-peer.test.js does (a literal reads as a key to gitleaks).
const WS_NONCE = Buffer.from('the sample nonce').toString('base64');

test('F28: the grant names what the CONNECT was admitted on', () => {
  const cfg = { apiKey: 'shared', clientKeys: [ALICE] };
  assert.deepEqual(connectGrant({ headers: {} }, {}), { kind: 'open' });
  assert.deepEqual(connectGrant({ headers: { 'proxy-authorization': basic('x', 'alice-key') } }, {}), { kind: 'open' });
  assert.deepEqual(connectGrant({ headers: { 'proxy-authorization': basic('x', 'alice-key') } }, cfg), { kind: 'key', header: basic('x', 'alice-key') });
  assert.deepEqual(connectGrant({ headers: { 'proxy-authorization': 'Bearer shared' } }, cfg), { kind: 'key', header: 'Bearer shared' });
  // Admitted with no valid key: only the loopback exemption admits that (resolveConnectAuth ran first).
  assert.deepEqual(connectGrant({ headers: { 'proxy-authorization': basic('x', 'wrong') } }, cfg), { kind: 'loopback' });
  assert.deepEqual(connectGrant({ headers: {} }, cfg), { kind: 'loopback' });
});

test('F28: a key grant holds while the same header names the same client; removal, rotation or renaming ends it', () => {
  const g = { kind: 'key', header: basic('x', 'alice-key') };
  assert.equal(grantHolds(g, 'alice', { clientKeys: [ALICE] }), true);
  assert.equal(grantHolds(g, 'alice', { clientKeys: [ALICE, BOB], trustLoopback: false }), true, 'an unrelated edit');
  assert.equal(grantHolds(g, 'alice', { clientKeys: [BOB] }), false, 'removed');
  assert.equal(grantHolds(g, 'alice', { clientKeys: [{ name: 'alice', key: 'alice-key-2' }] }), false, 'rotated');
  assert.equal(grantHolds(g, 'alice', { clientKeys: [{ name: 'mallory', key: 'alice-key' }] }), false, 'renamed: not the client its usage is booked to');
  assert.equal(grantHolds(g, 'alice', {}), false, 'every key removed: the gate is open now, but not on this grant');
  const shared = { kind: 'key', header: 'Bearer shared' };
  assert.equal(grantHolds(shared, null, { apiKey: 'shared' }), true);
  assert.equal(grantHolds(shared, null, { apiKey: 'shared-2' }), false, 'shared key rotated');
});

test('F28: an open grant ends when a key is configured; a loopback grant when trustLoopback is turned off', () => {
  assert.equal(grantHolds({ kind: 'open' }, null, {}), true);
  assert.equal(grantHolds({ kind: 'open' }, null, { apiKey: 'k' }), false);
  assert.equal(grantHolds({ kind: 'loopback' }, null, { apiKey: 'k' }), true);
  assert.equal(grantHolds({ kind: 'loopback' }, null, { apiKey: 'k', trustLoopback: true }), true);
  assert.equal(grantHolds({ kind: 'loopback' }, null, { apiKey: 'k', trustLoopback: false }), false);
  assert.equal(grantHolds({ kind: 'loopback' }, null, { trustLoopback: false }), true, 'no key: the gate is open anyway');
});

function listen(server) { return new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port))); }

/** A fake upstream that counts the requests it serves. */
function makeUpstream() {
  const seen = [];
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      seen.push(`${req.method} ${req.url}`);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  return { server, seen };
}

/** The proxy, with a config whose `proxy` a test replaces the way a reload does. */
function makeProxy(upPort, { leafCertPem, leafKeyPem }, proxyConfig) {
  const config = { upstream: `http://127.0.0.1:${upPort}`, proxy: proxyConfig };
  const logs = [];
  const am = new AccountManager([{ name: 'a', type: 'oauth', accessToken: 'tok-a', refreshToken: 'r', expiresAt: Date.now() + 3600_000 }], 0.98);
  const proxy = http.createServer();
  allowLoopbackForward(proxy);
  proxy.on('connect', createConnectHandler({
    config, accountManager: am,
    ensureLeaf: async () => ({ key: leafKeyPem, cert: leafCertPem }),
    log: (m) => logs.push(m),
  }));
  return { proxy, config, logs };
}

/** Every client socket and h2 session a test opened: closed in its finally, so a failed assertion never hangs the file. */
const opened = new Set();
function closeOpened() { for (const s of opened) { try { s.destroy(); } catch { /* gone */ } } opened.clear(); }

/** CONNECT with `auth`; resolves { status, sock } where sock is TLS over the tunnel when the CONNECT got 200. */
function connect(proxyPort, target, caCertPem, auth, alpn) {
  return new Promise((resolve, reject) => {
    const raw = net.connect(proxyPort, '127.0.0.1');
    opened.add(raw);
    raw.once('error', reject);
    raw.once('connect', () => raw.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth ? `Proxy-Authorization: ${auth}\r\n` : ''}\r\n`));
    let buf = Buffer.alloc(0);
    const onData = (d) => {
      buf = Buffer.concat([buf, d]);
      if (!buf.includes('\r\n\r\n')) return;
      raw.removeListener('data', onData);
      const status = Number(/^HTTP\/1\.1 (\d+)/.exec(buf.toString('latin1'))?.[1]);
      if (status !== 200) { raw.destroy(); resolve({ status, sock: null }); return; }
      const sock = tls.connect({ socket: raw, servername: 'localhost', ca: [caCertPem], ALPNProtocols: alpn }, () => resolve({ status, sock }));
      sock.once('error', reject);
    };
    raw.on('data', onData);
  });
}

/** One HTTP/1.1 keep-alive request over `sock`; resolves the status, or 'closed' when the connection ends unanswered. */
function h1Request(sock, path) {
  return new Promise((resolve) => {
    let buf = '';
    const onData = (d) => {
      buf += d.toString('latin1');
      const end = buf.indexOf('\r\n\r\n');
      if (end === -1) return;
      const len = Number(/content-length: (\d+)/i.exec(buf)?.[1] || 0);
      if (buf.length < end + 4 + len) return;
      cleanup(); resolve(Number(/^HTTP\/1\.1 (\d+)/.exec(buf)?.[1]));
    };
    const onClose = () => { cleanup(); resolve('closed'); };
    const cleanup = () => { sock.removeListener('data', onData); sock.removeListener('close', onClose); };
    sock.on('data', onData);
    sock.once('close', onClose);
    const body = '{"model":"claude-opus-5","max_tokens":8,"messages":[{"role":"user","content":"hi"}]}';
    sock.write(`POST ${path} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: keep-alive\r\n\r\n${body}`);
  });
}

for (const alpn of [['http/1.1'], ['h2']]) {
  const mode = alpn[0] === 'h2' ? 'h2' : 'HTTP/1.1';
  test(`F28 ${mode}: a client key removed by a reload ends its open tunnel at the next request; its next CONNECT gets 407`, T, async () => {
    const { caCertPem, leafCertPem, leafKeyPem } = generateCertChain('localhost');
    const up = makeUpstream();
    const upPort = await listen(up.server);
    // trustLoopback off: the test's 127.0.0.1 caller is admitted on its key alone, as a remote tenant is.
    const { proxy, config, logs } = makeProxy(upPort, { leafCertPem, leafKeyPem }, { apiKey: 'shared', clientKeys: [ALICE, BOB], trustLoopback: false });
    const port = await listen(proxy);
    const target = `127.0.0.1:${upPort}`;
    try {
      const { status, sock } = await connect(port, target, caCertPem, basic('alice-key', ''), alpn);
      assert.equal(status, 200);
      let send;
      /** @type {any} */
      let session = null;
      if (mode === 'h2') {
        session = http2.connect(`https://localhost:${upPort}`, { createConnection: () => sock });
        opened.add(session);
        session.on('error', () => {});
        send = () => new Promise((resolve) => {
          const s = session.request({ ':method': 'POST', ':path': '/v1/messages', 'content-type': 'application/json' });
          s.on('response', (h) => { s.resume(); s.on('end', () => resolve(h[':status'])); });
          s.on('error', () => resolve('closed'));
          s.on('close', () => resolve('closed'));
          s.end('{"model":"claude-opus-5","max_tokens":8,"messages":[{"role":"user","content":"hi"}]}');
        });
      } else {
        send = () => h1Request(sock, '/v1/messages');
      }
      assert.equal(await send(), 200, 'served while the key is configured');
      // An unrelated reload (bob removed) leaves alice's tunnel alone.
      config.proxy = { apiKey: 'shared', clientKeys: [ALICE], trustLoopback: false };
      assert.equal(await send(), 200, 'an unrelated edit keeps the tunnel');
      assert.equal(up.seen.length, 2);
      // The reload that removes alice.
      config.proxy = { apiKey: 'shared', clientKeys: [BOB], trustLoopback: false };
      assert.equal(await send(), 'closed', 'the tunnel is closed, unanswered');
      assert.equal(up.seen.length, 2, 'nothing more reached the upstream on the pooled credential');
      assert.ok(logs.some(l => /closing a tunnel of client "alice"/.test(l)), logs.join('\n'));
      if (session) session.destroy();
      const again = await connect(port, target, caCertPem, basic('alice-key', ''), alpn);
      assert.equal(again.status, 407, 'a fresh CONNECT with the removed key');
      // Bob, admitted now, is served.
      const bob = await connect(port, target, caCertPem, basic('bob-key', ''), ['http/1.1']);
      assert.equal(bob.status, 200);
      assert.equal(await h1Request(bob.sock, '/v1/messages'), 200);
      bob.sock.destroy();
    } finally {
      closeOpened();
      proxy.closeAllConnections?.(); proxy.close();
      up.server.closeAllConnections?.(); up.server.close();
    }
  });
}

test('F28: a rotated shared key ends the tunnels opened with the old one; one opened with the new key is served', T, async () => {
  const { caCertPem, leafCertPem, leafKeyPem } = generateCertChain('localhost');
  const up = makeUpstream();
  const upPort = await listen(up.server);
  const { proxy, config } = makeProxy(upPort, { leafCertPem, leafKeyPem }, { apiKey: 'shared-1', trustLoopback: false });
  const port = await listen(proxy);
  const target = `127.0.0.1:${upPort}`;
  try {
    const old = await connect(port, target, caCertPem, 'Bearer shared-1', ['http/1.1']);
    assert.equal(await h1Request(old.sock, '/v1/messages'), 200);
    config.proxy = { apiKey: 'shared-2', trustLoopback: false };
    // The new key's first CONNECT comes while the old tunnel's server is still kept (no request has met it since the
    // reload): same pin, same (unnamed) client, so only the grant tells the two apart.
    const fresh = await connect(port, target, caCertPem, 'Bearer shared-2', ['http/1.1']);
    assert.equal(fresh.status, 200);
    assert.equal(await h1Request(fresh.sock, '/v1/messages'), 200, 'the new key is served on a server of its own');
    assert.equal(await h1Request(old.sock, '/v1/messages'), 'closed');
    assert.equal(up.seen.length, 2);
  } finally {
    closeOpened();
    proxy.closeAllConnections?.(); proxy.close();
    up.server.closeAllConnections?.(); up.server.close();
  }
});

test('F28: a WebSocket upgrade in a tunnel whose key was removed is closed, never relayed', T, async () => {
  const { caCertPem, leafCertPem, leafKeyPem } = generateCertChain('localhost');
  const up = makeUpstream();
  let upgrades = 0;
  up.server.on('upgrade', (_req, socket) => { upgrades++; socket.destroy(); });
  const upPort = await listen(up.server);
  const { proxy, config } = makeProxy(upPort, { leafCertPem, leafKeyPem }, { clientKeys: [ALICE], trustLoopback: false });
  const port = await listen(proxy);
  const target = `127.0.0.1:${upPort}`;
  const upgrade = async () => {
    const { sock } = await connect(port, target, caCertPem, basic('alice-key', ''), ['http/1.1']);
    await new Promise((resolve) => {
      sock.once('close', resolve);
      sock.on('data', () => {});
      sock.write(`GET /v1/sessions/ws HTTP/1.1\r\nHost: ${target}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${WS_NONCE}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    });
  };
  try {
    // Positive control: with the key configured, the upgrade reaches the upstream (which then hangs up).
    await upgrade();
    assert.equal(upgrades, 1, 'the upgrade is relayed while the key holds');
    // Open the tunnel, then the reload, then the upgrade.
    const { sock } = await connect(port, target, caCertPem, basic('alice-key', ''), ['http/1.1']);
    config.proxy = { clientKeys: [BOB], trustLoopback: false };
    await new Promise((resolve) => {
      sock.once('close', resolve);
      sock.on('data', () => {});
      sock.write(`GET /v1/sessions/ws HTTP/1.1\r\nHost: ${target}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${WS_NONCE}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    });
    assert.equal(upgrades, 1, 'not relayed after the key was removed');
  } finally {
    closeOpened();
    proxy.closeAllConnections?.(); proxy.close();
    up.server.closeAllConnections?.(); up.server.close();
  }
});
