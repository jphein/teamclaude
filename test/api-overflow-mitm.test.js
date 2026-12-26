import { test } from 'node:test';
import assert from 'node:assert/strict';
import http2 from 'node:http2';
import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { generateCertChain } from '../src/x509.js';
import { createConnectHandler } from '../src/mitm.js';
import { allowLoopbackForward } from '../src/forward-target.js';
import { AccountManager } from '../src/account-manager.js';

// The MITM listener (h2 and http/1.1 inside the tunnel) forwards through the same
// request listener as the plain one, so a walled pool overflows there too. The key
// is an obvious fake that matches no real key pattern.
const FAKE_KEY = 'fake-overflow-key-for-tests-only';
const T = { timeout: 30000 };

function listen(server) { return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port))); }
function closeHard(server) { server.closeAllConnections?.(); try { server.close(); } catch { /* closing */ } }

function connectThroughProxy(proxyPort, target, caCertPem, alpn) {
  return new Promise((resolve, reject) => {
    const raw = net.connect(proxyPort, '127.0.0.1');
    raw.once('error', reject);
    raw.once('connect', () => raw.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    let buf = Buffer.alloc(0);
    const onData = (d) => {
      buf = Buffer.concat([buf, d]);
      if (buf.includes('\r\n\r\n')) {
        raw.removeListener('data', onData);
        const sock = tls.connect({ socket: raw, servername: 'localhost', ca: [caCertPem], ALPNProtocols: alpn }, () => resolve(sock));
        sock.once('error', reject);
      }
    };
    raw.on('data', onData);
  });
}

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-overflow-mitm-'));
  const keyFile = path.join(dir, 'api.key');
  fs.writeFileSync(keyFile, `${FAKE_KEY}\n`, { mode: 0o600 });
  const apiSeen = []; const seatSeen = [];
  const api = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; }); req.on('end', () => {
      apiSeen.push({ headers: req.headers, body: raw });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'm1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'from the api' }], usage: { input_tokens: 10, output_tokens: 2 } }));
    });
  });
  const seat = http.createServer((req, res) => {
    seatSeen.push(req.url); req.resume();
    res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"type":"message","content":[{"type":"text","text":"from a seat"}]}');
  });
  const [ap, sp] = [await listen(api), await listen(seat)];
  const am = new AccountManager([{ name: 'a', type: 'oauth', accessToken: 'REAL', refreshToken: 'r', expiresAt: Date.now() + 3600_000 }], 0.98);
  Object.assign(am.accounts[0].quota, { unified5h: 1, unified5hReset: Date.now() + 3 * 3600_000 });
  am.accounts[0].probing = false;
  am._nextProbeAt = Date.now() + 3600_000;
  const { caCertPem, leafCertPem, leafKeyPem } = generateCertChain('localhost');
  const proxy = http.createServer();
  allowLoopbackForward(proxy);
  const logs = []; const orig = console.log; const origErr = console.error;
  console.log = (...a) => { logs.push(a.join(' ')); };
  console.error = (...a) => { logs.push(a.join(' ')); };
  proxy.on('connect', createConnectHandler({
    config: { upstream: `http://127.0.0.1:${sp}`, overflow: { enabled: true, keyFile, dailyUsdCap: 100 } },
    accountManager: am,
    ensureLeaf: async () => ({ key: leafKeyPem, cert: leafCertPem }),
    hooks: { apiOverflowOrigin: `http://127.0.0.1:${ap}` }, log: () => {},
  }));
  const pp = await listen(proxy);
  return {
    apiSeen, seatSeen, logs, caCertPem, target: `127.0.0.1:${sp}`, pp,
    close() { console.log = orig; console.error = origErr; closeHard(proxy); closeHard(api); closeHard(seat); fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

const BODY = JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 20, messages: [{ role: 'user', content: 'hi' }] });

test('MITM h2: a walled pool overflows to the API on the key', T, async () => {
  const t = await setup();
  const sock = await connectThroughProxy(t.pp, t.target, t.caCertPem, ['h2']);
  try {
    assert.equal(sock.alpnProtocol, 'h2');
    const client = http2.connect('https://localhost', { createConnection: () => sock });
    const req = client.request({ ':method': 'POST', ':path': '/v1/messages', 'content-type': 'application/json', authorization: 'Bearer client' });
    let resp; let body = '';
    req.on('response', (h) => { resp = h; });
    req.setEncoding('utf8'); req.on('data', (d) => { body += d; }); req.end(BODY);
    await once(req, 'close');
    client.close();
    assert.equal(resp[':status'], 200);
    assert.equal(resp['x-teamclaude-overflow'], 'api');
    assert.equal(JSON.parse(body).content[0].text, 'from the api');
    assert.equal(t.apiSeen.length, 1);
    assert.equal(t.apiSeen[0].headers['x-api-key'], FAKE_KEY);
    assert.equal(t.apiSeen[0].headers.authorization, undefined);
    assert.equal(t.seatSeen.length, 0);
  } finally { sock.destroy(); t.close(); }
});

test('MITM http/1.1: a walled pool overflows to the API on the key', T, async () => {
  const t = await setup();
  const sock = await connectThroughProxy(t.pp, t.target, t.caCertPem, ['http/1.1']);
  try {
    assert.equal(sock.alpnProtocol, 'http/1.1');
    const out = await new Promise((resolve, reject) => {
      const r = http.request({ createConnection: () => sock, method: 'POST', path: '/v1/messages', headers: { 'content-type': 'application/json', authorization: 'Bearer client' } }, (res) => {
        let b = ''; res.setEncoding('utf8'); res.on('data', (d) => { b += d; }); res.on('end', () => resolve({ res, b }));
      });
      r.on('error', reject); r.end(BODY);
    });
    assert.equal(out.res.statusCode, 200);
    assert.equal(out.res.headers['x-teamclaude-overflow'], 'api');
    assert.equal(t.apiSeen.length, 1);
    assert.equal(t.apiSeen[0].headers['x-api-key'], FAKE_KEY);
  } finally { sock.destroy(); t.close(); }
});
