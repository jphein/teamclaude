import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import http2 from 'node:http2';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { createTlsListener } from '../src/tls-listener.js';
import { allowLoopbackForward } from '../src/forward-target.js';
import { generateCertChain } from '../src/x509.js';
import { tmpDirSync } from '../test-helpers/tmp.js';

// POST /teamclaude/drain and /teamclaude/undrain (upstream 96e1255, adapted): the operator drain.
// While draining, a NEW request through the forwarding listener gets a 503 that takes nothing
// (no account, no activity row, no upstream hit); a request already admitted runs to its end and
// is released on every path; status carries drain: { draining, since, inFlight }; one state covers
// the plain port, the TLS port and MITM (h1 and h2) of the same server; only the operator drains.
// The restart drain (SIGTERM, drainSeconds) is drain.test.js.

const PROXY_KEY = 'tc-test';
const CLIENT_KEY = 'tc-client';
const SCOPED_KEY = 'tc-scoped';

// The MITM leaf is minted lazily beside the config file: point that at a scratch directory so
// this file never touches the operator's own CA.
let configDir;
before(() => {
  configDir = tmpDirSync('teamclaude-drain-');
  process.env.TEAMCLAUDE_CONFIG = join(configDir, 'config.json');
});
after(() => { rmSync(configDir, { recursive: true, force: true }); });

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

// An upstream that counts hits and, for a request whose body names "hold", keeps the response
// open until the test releases it, so a request can be in flight while the drain starts. A body
// naming "sse" answers as an event stream.
async function makeUpstream() {
  const state = { hits: 0, held: [], arrived: null };
  let onArrive = () => {};
  state.arrived = () => new Promise(r => { onArrive = r; });
  const server = http.createServer((req, res) => {
    state.hits++;
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      if (body.includes('sse')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('event: message_start\ndata: {"type":"message_start"}\n\n');
        state.held.push(() => res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n'));
        onArrive();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      if (body.includes('hold')) {
        res.write('{"partial":');
        state.held.push(() => res.end('true}'));
        onArrive();
      } else {
        res.end('{"ok":true}');
      }
    });
  });
  const port = await listen(server);
  return { server, port, state };
}

async function withProxy(fn, { hooks = {}, upstreamUrl = null } = {}) {
  const up = await makeUpstream();
  const am = new AccountManager([{ name: 'acct', type: 'apikey', apiKey: 'sk-fake' }], 0.98);
  const config = {
    proxy: { apiKey: PROXY_KEY, clientKeys: [{ name: 'ci', key: CLIENT_KEY }, { name: 'bot', key: SCOPED_KEY, scope: 'inference' }] },
    upstream: upstreamUrl || `http://127.0.0.1:${up.port}`,
  };
  const proxy = createProxyServer(am, config, hooks);
  allowLoopbackForward(proxy); // the MITM target in these tests is this machine
  const port = await listen(proxy);
  try {
    await fn({ port, up: up.state, upPort: up.port, am, proxy });
  } finally {
    for (const release of up.state.held) release();
    proxy.closeAllConnections?.();
    proxy.close();
    up.server.closeAllConnections();
    up.server.close();
  }
}

// A raw request with an explicit key (the F15 keyless-loopback path is not under test here).
function send(port, { method = 'POST', path, key = PROXY_KEY, body, headers = {}, onRequest } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? '' : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port, method, path, agent: false,
      headers: { 'content-type': 'application/json', 'x-api-key': key, 'content-length': Buffer.byteLength(payload), ...headers },
    }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', c => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
      res.on('error', reject);
    });
    req.on('error', reject);
    onRequest?.(req);
    req.end(payload);
  });
}

const message = (text = 'hi') => ({ model: 'claude-sonnet-4-5', max_tokens: 8, messages: [{ role: 'user', content: text }] });
const drainStatus = async (port) => JSON.parse((await send(port, { method: 'GET', path: '/teamclaude/status' })).text).drain;

// Polls status until the count settles (a client disconnect is noticed asynchronously).
async function inFlightSettles(port, want, ms = 5000) {
  const end = Date.now() + ms;
  let got;
  while (Date.now() < end) {
    got = (await drainStatus(port)).inFlight;
    if (got === want) return got;
    await new Promise(r => setTimeout(r, 20));
  }
  return got;
}

function assertDraining503(res, { h2 = false } = {}) {
  assert.equal(res.status, 503);
  assert.equal(res.headers['retry-after'], '5');
  if (h2) assert.equal(res.headers.connection, undefined, 'HTTP/2 forbids Connection');
  else assert.equal(res.headers.connection, 'close');
  const body = JSON.parse(res.text);
  // Not `overloaded_error`: Claude Code moves a conversation to its fallbackModel after a few of those,
  // and a draining or restarting proxy is no reason to change model (upstream 18b2508).
  assert.equal(body.error.type, 'api_error');
  assert.equal(body.error.details.error_code, 'draining');
}

test('a drained proxy refuses a new request with the draining 503, and undrain lets the next one through', async () => {
  await withProxy(async ({ port, up }) => {
    assert.deepEqual(await drainStatus(port), { draining: false, since: null, inFlight: 0 });

    const drained = await send(port, { path: '/teamclaude/drain' });
    assert.equal(drained.status, 200);
    const d = JSON.parse(drained.text);
    assert.equal(d.ok, true);
    assert.equal(d.draining, true);
    assert.ok(!Number.isNaN(Date.parse(d.since)), 'since is a timestamp');

    assertDraining503(await send(port, { path: '/v1/messages', body: message() }));
    assert.equal(up.hits, 0, 'the refused request never reached the upstream');

    const st = await drainStatus(port);
    assert.equal(st.draining, true, 'the control plane still answers while draining');
    assert.equal(st.inFlight, 0, 'a refused request is not counted');

    const undrained = await send(port, { path: '/teamclaude/undrain' });
    assert.equal(undrained.status, 200);
    assert.deepEqual(JSON.parse(undrained.text), { ok: true, draining: false, since: null, inFlight: 0 });

    const served = await send(port, { path: '/v1/messages', body: message() });
    assert.equal(served.status, 200);
    assert.equal(up.hits, 1);
  });
});

// The gate also sits above the egress pin in the listener; that ordering is read from the code,
// not instrumented here.
test('a refused request takes nothing: no account call, no activity row', async () => {
  const calls = [];
  const hooks = {
    onRequestStart: () => calls.push('onRequestStart'),
    onRequestEnd: () => calls.push('onRequestEnd'),
  };
  await withProxy(async ({ port, am }) => {
    await send(port, { path: '/teamclaude/drain' });
    // Every AccountManager method on this instance records its name while armed.
    let armed = false;
    for (const name of Object.getOwnPropertyNames(AccountManager.prototype)) {
      const fn = am[name];
      if (name === 'constructor' || typeof fn !== 'function') continue;
      am[name] = function (...args) { if (armed) calls.push(`am.${name}`); return fn.apply(this, args); };
    }
    armed = true;
    assertDraining503(await send(port, { path: '/v1/messages', body: message() }));
    armed = false;
    assert.deepEqual(calls, [], 'the drain gate ran before any account, activity or hold work');
  }, { hooks });
});

test('a request in flight when the drain starts runs to its end and is counted until then', async () => {
  await withProxy(async ({ port, up }) => {
    const arrived = up.arrived();
    const inflight = send(port, { path: '/v1/messages', body: message('hold') });
    await arrived;
    assert.equal((await drainStatus(port)).inFlight, 1, 'the admitted request is counted');

    await send(port, { path: '/teamclaude/drain' });
    assertDraining503(await send(port, { path: '/v1/messages', body: message() }));
    assert.equal(up.hits, 1, 'only the admitted request reached the upstream');

    up.held.shift()();
    const done = await inflight;
    assert.equal(done.status, 200);
    assert.equal(done.text, '{"partial":true}', 'the in-flight response finished whole');
    const st = await drainStatus(port);
    assert.equal(st.draining, true);
    assert.equal(st.inFlight, 0, 'released once the listener is done with it');
  });
});

test('an event stream is counted until its last event, and released after', async () => {
  await withProxy(async ({ port, up }) => {
    const arrived = up.arrived();
    const inflight = send(port, { path: '/v1/messages', body: { ...message('sse'), stream: true } });
    await arrived;
    assert.equal((await drainStatus(port)).inFlight, 1, 'an open stream is in flight');
    await send(port, { path: '/teamclaude/drain' });
    up.held.shift()();
    const done = await inflight;
    assert.equal(done.status, 200);
    assert.match(done.text, /message_stop/, 'the stream ran to its last event');
    assert.equal((await drainStatus(port)).inFlight, 0);
  });
});

test('a client that hangs up mid-stream is released', async () => {
  await withProxy(async ({ port, up }) => {
    const arrived = up.arrived();
    let clientReq;
    const inflight = send(port, { path: '/v1/messages', body: message('hold'), onRequest: (r) => { clientReq = r; } }).catch(() => 'aborted');
    await arrived;
    assert.equal((await drainStatus(port)).inFlight, 1);
    clientReq.destroy();
    await inflight;
    assert.equal(await inFlightSettles(port, 0), 0, 'the hang-up alone released it, the upstream still held');
    up.held.shift()(); // the upstream finishing afterwards must not count it twice
    await new Promise(r => setTimeout(r, 50));
    assert.equal((await drainStatus(port)).inFlight, 0, 'still 0 after the upstream finished');
  });
});

test('an early answer after admission (an unknown pin, an unreachable upstream) is released', async () => {
  await withProxy(async ({ port }) => {
    const pin = await send(port, { path: '/tc-acct/nobody/v1/messages', body: message() });
    assert.equal(pin.status, 404, pin.text);
    assert.equal((await drainStatus(port)).inFlight, 0, 'the unknown-pin 404 released its count');
  });
  const dead = net.createServer();
  const deadPort = await listen(dead);
  dead.close();
  await withProxy(async ({ port }) => {
    // The fork ends the client socket when no account's upstream answers; either way the request
    // is over, and what matters here is that the count let go of it.
    const res = await send(port, { path: '/v1/messages', body: message() }).catch((e) => ({ status: `closed (${e.code || e.message})` }));
    assert.ok(typeof res.status === 'string' || res.status >= 500, `an unreachable upstream is an error (${res.status})`);
    assert.equal((await drainStatus(port)).inFlight, 0, 'the upstream failure released its count');
  }, { upstreamUrl: `http://127.0.0.1:${deadPort}` });
});

test('a throwing activity hook still releases the request', async () => {
  const hooks = { onRequestStart: () => { throw new Error('hook boom'); } };
  await withProxy(async ({ port }) => {
    const res = await send(port, { path: '/v1/messages', body: message() });
    assert.ok(res.status === 200 || res.status >= 500, `answered (${res.status})`);
    assert.equal((await drainStatus(port)).inFlight, 0, 'released after the hook threw');
  }, { hooks });
});

// ── one state for every listener of the server ─────────────────────────────

function tlsRequest(tlsPort, path, payload) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: '127.0.0.1', port: tlsPort, method: 'POST', path, agent: false, rejectUnauthorized: false,
      headers: { 'content-type': 'application/json', 'x-api-key': PROXY_KEY, 'content-length': Buffer.byteLength(payload) },
    }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', c => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

// CONNECT through the proxy with the key, then TLS to the MITM leaf with the given ALPN.
function mitmSocket(proxyPort, target, alpn) {
  return new Promise((resolve, reject) => {
    const raw = net.connect(proxyPort, '127.0.0.1');
    raw.once('error', reject);
    const auth = Buffer.from(`${PROXY_KEY}:${PROXY_KEY}`).toString('base64');
    raw.once('connect', () => raw.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`));
    let buf = Buffer.alloc(0);
    const onData = (d) => {
      buf = Buffer.concat([buf, d]);
      if (!buf.includes('\r\n\r\n')) return;
      raw.removeListener('data', onData);
      if (!/^HTTP\/1\.[01] 200/.test(buf.toString('latin1'))) { reject(new Error(`CONNECT refused: ${buf.toString('latin1').split('\r\n')[0]}`)); return; }
      const sock = tls.connect({ socket: raw, rejectUnauthorized: false, ALPNProtocols: [alpn] }, () => resolve(sock));
      sock.once('error', reject);
    };
    raw.on('data', onData);
  });
}

function h1Over(sock, path, payload) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      createConnection: () => sock, method: 'POST', path,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
    }, r => {
      let text = '';
      r.setEncoding('utf8');
      r.on('data', c => { text += c; });
      r.on('end', () => resolve({ status: r.statusCode, headers: r.headers, text }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

function h2Over(sock, path, payload) {
  return new Promise((resolve, reject) => {
    const session = http2.connect('https://127.0.0.1', { createConnection: () => sock });
    session.on('error', reject);
    const stream = session.request({ ':method': 'POST', ':path': path, 'content-type': 'application/json' });
    let headers = {};
    let text = '';
    stream.on('response', h => { headers = h; });
    stream.setEncoding('utf8');
    stream.on('data', c => { text += c; });
    stream.on('end', () => { session.close(); resolve({ status: headers[':status'], headers, text }); });
    stream.on('error', reject);
    stream.end(payload);
  });
}

test('a drain set on the plain port covers the TLS port and MITM over h1 and h2, and undrain lifts all three', async () => {
  await withProxy(async ({ port, up, upPort, proxy }) => {
    const { leafCertPem, leafKeyPem } = generateCertChain('127.0.0.1');
    const tlsServer = createTlsListener(proxy, { key: leafKeyPem, cert: leafCertPem }, () => {});
    const tlsPort = await listen(tlsServer);
    const target = `127.0.0.1:${upPort}`;
    const payload = JSON.stringify(message());
    try {
      await send(port, { path: '/teamclaude/drain' });
      assertDraining503(await tlsRequest(tlsPort, '/v1/messages', payload));
      assertDraining503(await h1Over(await mitmSocket(port, target, 'http/1.1'), '/v1/messages', payload));
      assertDraining503(await h2Over(await mitmSocket(port, target, 'h2'), '/v1/messages', payload), { h2: true });
      assert.equal(up.hits, 0, 'no listener let a request through while draining');

      await send(port, { path: '/teamclaude/undrain' });
      assert.equal((await tlsRequest(tlsPort, '/v1/messages', payload)).status, 200);
      assert.equal((await h1Over(await mitmSocket(port, target, 'http/1.1'), '/v1/messages', payload)).status, 200);
      assert.equal((await h2Over(await mitmSocket(port, target, 'h2'), '/v1/messages', payload)).status, 200);
      assert.equal(up.hits, 3, 'all three listeners admit again after undrain');
    } finally {
      tlsServer.close();
    }
  });
});

// ── who may drain ──────────────────────────────────────────────────────────

test('a client key cannot drain or undrain the proxy, under either route name', async () => {
  await withProxy(async ({ port, up }) => {
    for (const path of ['/teamclaude/drain', '/teamclaude/undrain', '/teamrouter/drain', '/teamrouter/undrain']) {
      assert.equal((await send(port, { path, key: CLIENT_KEY })).status, 403, `client key ${path}`);
      assert.equal((await send(port, { path, key: SCOPED_KEY })).status, 403, `inference key ${path}`);
    }
    assert.equal((await drainStatus(port)).draining, false, 'the refused drains changed nothing');
    const served = await send(port, { path: '/v1/messages', key: CLIENT_KEY, body: message() });
    assert.equal(served.status, 200, 'the client key still reaches the data plane');
    assert.equal(up.hits, 1);
  });
});

test('a client key cannot lift an operator drain', async () => {
  await withProxy(async ({ port }) => {
    await send(port, { path: '/teamclaude/drain' });
    for (const path of ['/teamclaude/undrain', '/teamrouter/undrain']) {
      assert.equal((await send(port, { path, key: CLIENT_KEY })).status, 403, path);
      assert.equal((await send(port, { path, key: SCOPED_KEY })).status, 403, path);
    }
    assert.equal((await drainStatus(port)).draining, true, 'still draining');
  });
});

test('a cross-origin page cannot drain or undrain the proxy, under either route name', async () => {
  const crossSite = { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' };
  await withProxy(async ({ port }) => {
    for (const path of ['/teamclaude/drain', '/teamrouter/drain']) {
      const res = await send(port, { path, headers: crossSite });
      assert.equal(res.status, 403, `${path}: ${res.text}`);
    }
    assert.equal((await drainStatus(port)).draining, false);
    await send(port, { path: '/teamclaude/drain' });
    for (const path of ['/teamclaude/undrain', '/teamrouter/undrain']) {
      const res = await send(port, { path, headers: crossSite });
      assert.equal(res.status, 403, `${path}: ${res.text}`);
    }
    assert.equal((await drainStatus(port)).draining, true, 'the operator drain stands');
  });
});
