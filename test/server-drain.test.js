import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';

// POST /teamclaude/drain and /teamclaude/undrain (upstream 96e1255, adapted): the operator drain.
// While draining, a NEW request through the forwarding listener gets a 503 that never reaches an
// account; a request already admitted runs to its end; status carries drain: { draining, since,
// inFlight }; a client key cannot drain. The restart drain (SIGTERM, drainSeconds) is drain.test.js.

const PROXY_KEY = 'tc-test';
const CLIENT_KEY = 'tc-client';

function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

// An upstream that counts hits and, for a request whose body names "hold", keeps the response open
// until the test releases it, so a request can be in flight while the drain starts.
async function makeUpstream() {
  const state = { hits: 0, held: [], arrived: null };
  let onArrive = () => {};
  state.arrived = () => new Promise(r => { onArrive = r; });
  const server = http.createServer((req, res) => {
    state.hits++;
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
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

async function withProxy(fn) {
  const up = await makeUpstream();
  const am = new AccountManager([{ name: 'acct', type: 'apikey', apiKey: 'sk-fake' }], 0.98);
  const config = {
    proxy: { apiKey: PROXY_KEY, clientKeys: [{ name: 'ci', key: CLIENT_KEY }] },
    upstream: `http://127.0.0.1:${up.port}`,
  };
  const proxy = createProxyServer(am, config, {});
  const port = await listen(proxy);
  try {
    await fn({ port, up: up.state });
  } finally {
    for (const release of up.state.held) release();
    proxy.closeAllConnections?.();
    proxy.close();
    up.server.closeAllConnections();
    up.server.close();
  }
}

// A raw request with an explicit key (the F15 keyless-loopback path is not under test here).
function send(port, { method = 'POST', path, key = PROXY_KEY, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? '' : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1', port, method, path, agent: false,
      headers: { 'content-type': 'application/json', 'x-api-key': key, 'content-length': Buffer.byteLength(payload) },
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

const message = (text = 'hi') => ({ model: 'claude-sonnet-4-5', max_tokens: 8, messages: [{ role: 'user', content: text }] });
const drainStatus = async (port) => JSON.parse((await send(port, { method: 'GET', path: '/teamclaude/status' })).text).drain;

test('a drained proxy refuses a new request with the draining 503, and undrain lets the next one through', async () => {
  await withProxy(async ({ port, up }) => {
    assert.deepEqual(await drainStatus(port), { draining: false, since: null, inFlight: 0 });

    const drained = await send(port, { path: '/teamclaude/drain' });
    assert.equal(drained.status, 200);
    const d = JSON.parse(drained.text);
    assert.equal(d.ok, true);
    assert.equal(d.draining, true);
    assert.ok(!Number.isNaN(Date.parse(d.since)), 'since is a timestamp');

    const refused = await send(port, { path: '/v1/messages', body: message() });
    assert.equal(refused.status, 503);
    assert.equal(refused.headers['retry-after'], '5');
    assert.equal(refused.headers.connection, 'close');
    const body = JSON.parse(refused.text);
    assert.equal(body.error.type, 'overloaded_error');
    assert.equal(body.error.details.error_code, 'draining');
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

test('a request in flight when the drain starts runs to its end and is counted until then', async () => {
  await withProxy(async ({ port, up }) => {
    const arrived = up.arrived();
    const inflight = send(port, { path: '/v1/messages', body: message('hold') });
    await arrived;
    assert.equal((await drainStatus(port)).inFlight, 1, 'the admitted request is counted');

    await send(port, { path: '/teamclaude/drain' });
    const refused = await send(port, { path: '/v1/messages', body: message() });
    assert.equal(refused.status, 503, 'a new request is refused while one is still in flight');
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

test('a client key cannot drain or undrain the proxy', async () => {
  await withProxy(async ({ port, up }) => {
    for (const path of ['/teamclaude/drain', '/teamclaude/undrain']) {
      const res = await send(port, { path, key: CLIENT_KEY });
      assert.equal(res.status, 403, path);
    }
    assert.equal((await drainStatus(port)).draining, false, 'the refused drain changed nothing');
    const served = await send(port, { path: '/v1/messages', key: CLIENT_KEY, body: message() });
    assert.equal(served.status, 200, 'the client key still reaches the data plane');
    assert.equal(up.hits, 1);
  });
});
