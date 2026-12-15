// Security scan 12-11 F9: a CONNECT pin keys the per-pin MITM server map in its normalised form, so spelling variants
// of one account share one terminating h2/TLS server, the map stays bounded, and the pin still names exactly the
// account the raw token named (xreview PR 146 r1: a "canonical" account spelling could name a different account).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import http2 from 'node:http2';
import net from 'node:net';
import tls from 'node:tls';
import { once } from 'node:events';
import { generateCertChain } from '../src/x509.js';
import { createConnectHandler, resolveConnectPin, MAX_MITM_SERVERS } from '../src/mitm.js';
import { resolveAccountPin } from '../src/server.js';
import { allowLoopbackForward } from '../src/forward-target.js';
import { AccountManager } from '../src/account-manager.js';

const basic = (userpass) => 'Basic ' + Buffer.from(userpass).toString('base64');
const req = (user) => ({ headers: { 'proxy-authorization': basic(user + ':') } });
const T = { timeout: 60000 };

// Account lists where a "canonical" spelling of the account would name another one.
const FIXTURES = [
  [{ name: 'shared', accountUuid: 'u1' }, { name: 'shared', accountUuid: 'u2' }],            // duplicate names
  [{ name: 'target', accountUuid: 'u1' }, { name: 'other', accountUuid: 'target' }],         // name = another's uuid
  [{ name: 'Alice (Acme)' }, { name: 'bob', accountUuid: 'AAAA-1111', orgUuid: 'OOOO-2222' }],
  [{ accountUuid: 'only-uuid' }, { orgUuid: 'only-org' }, { name: '' }],                      // one uuid, no name
];

function variants(t) {
  return [t, t.toUpperCase(), t.toLowerCase(), ' ' + t, t + '  ', '\t' + t.toUpperCase() + ' '.repeat(12_000)];
}

test('F9: the pin names exactly the account the raw token named, for every accepted spelling', () => {
  for (const accounts of FIXTURES) {
    const am = { accounts };
    const tokens = accounts.flatMap((a) => [a.name, a.accountUuid, a.orgUuid,
      a.accountUuid && a.orgUuid ? `${a.accountUuid}/${a.orgUuid}` : null, (a.name || '').split(' (')[0]]).filter(Boolean);
    for (const t of tokens) for (const v of variants(t)) {
      const raw = resolveAccountPin(am, v);
      const { pin, error } = resolveConnectPin(req(v), am, null);
      if (raw == null) { assert.equal(pin, null); assert.match(error, /Unknown account pin/); continue; }
      assert.equal(error, null);
      assert.equal(resolveAccountPin(am, pin), raw, JSON.stringify(v.slice(0, 24)));
    }
  }
});

test('F9: every spelling of one token is one pin, short whatever the padding', () => {
  const am = { accounts: FIXTURES[2] };
  for (const t of ['Alice (Acme)', 'alice', 'bob', 'AAAA-1111', 'aaaa-1111/oooo-2222']) {
    const pins = new Set(variants(t).map((v) => resolveConnectPin(req(v), am, null).pin));
    assert.equal(pins.size, 1, t);
    assert.ok([...pins][0].length <= t.length);
  }
  assert.deepEqual(resolveConnectPin(req('the-key'), am, 'the-key'), { pin: null, pins: [], error: null });
});

// ── through the CONNECT handler ─────────────────────────────────────────────

function listen(server) { return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port))); }
function closeHard(server) { server.closeAllConnections?.(); try { server.close(); } catch { /* closing */ } }

function makeProxy(am, upPort, chain) {
  const proxy = http.createServer();
  allowLoopbackForward(proxy);
  const handler = createConnectHandler({
    config: { upstream: `http://127.0.0.1:${upPort}` },
    accountManager: am,
    ensureLeaf: async () => ({ key: chain.leafKeyPem, cert: chain.leafCertPem }),
    log: () => {},
  });
  proxy.on('connect', handler);
  return { proxy, handler };
}

// CONNECT and resolve the raw socket once the proxy answers 200 (rejects with the status line otherwise).
function connect(proxyPort, target, auth) {
  return new Promise((resolve, reject) => {
    const raw = net.connect(proxyPort, '127.0.0.1');
    raw.once('error', reject);
    raw.once('connect', () => raw.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Authorization: ${auth}\r\n\r\n`));
    let buf = Buffer.alloc(0);
    const onData = (d) => {
      buf = Buffer.concat([buf, d]);
      if (!buf.includes('\r\n\r\n')) return;
      raw.removeListener('data', onData);
      const status = buf.toString('utf8').split('\r\n')[0];
      if (!/ 200 /.test(status)) { raw.destroy(); reject(new Error(status)); return; }
      resolve(raw);
    };
    raw.on('data', onData);
  });
}

async function postOver(raw, caCertPem) {
  const sock = await new Promise((resolve, reject) => {
    const s = tls.connect({ socket: raw, servername: 'localhost', ca: [caCertPem], ALPNProtocols: ['h2'] }, () => resolve(s));
    s.once('error', reject);
  });
  const client = http2.connect('https://localhost', { createConnection: () => sock });
  const r = client.request({ ':method': 'POST', ':path': '/v1/messages', 'content-type': 'application/json' });
  let resp; r.on('response', (h) => { resp = h; });
  r.resume(); r.end('{"model":"x"}');
  await once(r, 'close');
  client.close(); sock.destroy();
  return resp;
}

const oauth = (name, token) => ({ name, type: 'oauth', accessToken: token, refreshToken: 'r', expiresAt: Date.now() + 3600_000 });

test('F9: spelling variants share one terminating server and are served by the pinned account', T, async () => {
  const chain = generateCertChain('localhost');
  const upstream = http.createServer((q, res) => { q.resume(); q.on('end', () => { res.writeHead(200, { 'x-saw-auth': q.headers.authorization || 'none' }); res.end(); }); });
  const upPort = await listen(upstream);
  const am = new AccountManager([oauth('first', 'TOKEN-A'), oauth('second', 'TOKEN-B')], 0.98);
  const { proxy, handler } = makeProxy(am, upPort, chain);
  const port = await listen(proxy);
  try {
    for (const v of ['second', 'SECOND', ' second', 'Second' + ' '.repeat(8000)]) {
      const raw = await connect(port, `127.0.0.1:${upPort}`, basic(v + ':'));
      const resp = await postOver(raw, chain.caCertPem);
      assert.equal(resp['x-saw-auth'], 'Bearer TOKEN-B', JSON.stringify(v.slice(0, 10)));
    }
    assert.equal(handler.mitmServerCount(), 1);
  } finally { closeHard(proxy); closeHard(upstream); }
});

test('F9: the server map never holds more than MAX_MITM_SERVERS', T, async () => {
  const chain = generateCertChain('localhost');
  const upstream = http.createServer((q, res) => res.end());
  const upPort = await listen(upstream);
  const n = MAX_MITM_SERVERS + 8;
  const am = new AccountManager(Array.from({ length: n }, (_, i) => oauth('acct' + i, 'T' + i)), 0.98);
  const { proxy, handler } = makeProxy(am, upPort, chain);
  const port = await listen(proxy);
  try {
    for (let i = 0; i < n; i++) (await connect(port, `127.0.0.1:${upPort}`, basic('acct' + i + ':'))).destroy();
    assert.equal(handler.mitmServerCount(), MAX_MITM_SERVERS);
    // An evicted pin still works: the next CONNECT mints a fresh server.
    (await connect(port, `127.0.0.1:${upPort}`, basic('acct0:'))).destroy();
    assert.equal(handler.mitmServerCount(), MAX_MITM_SERVERS);
  } finally { closeHard(proxy); closeHard(upstream); }
});
