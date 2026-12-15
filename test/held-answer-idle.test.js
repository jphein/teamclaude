// Upstream 607ecd2 (Hardening #14), its idle-deadline part, on the fork's held reads: an answer read whole before it
// is relayed (readResponseBytes, scan F7) had no idle deadline, so an upstream that sent its head and then nothing kept
// the request, its socket and its admission permit for as long as it kept the connection open. Adapted from upstream's
// upstream-timeout.test.js cases: the fork's tests reach a top-level loopback upstream with an OAuth seat, and set the
// environment directly (no withEnv helper on the fork).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { ReadableStream } from 'node:stream/web';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer, resolveHeldAnswerIdleTimeout, resolveBodyIdleTimeout } from '../src/server.js';
import { readResponseBytes } from '../src/upstream-fetch.js';

const BODY = 'TEAMCLAUDE_UPSTREAM_BODY_TIMEOUT_MS';
const HEAD = 'TEAMCLAUDE_UPSTREAM_HEADERS_TIMEOUT_MS';

/** Set env vars for the test, restored after it. @param {import('node:test').TestContext} t @param {Record<string, string|null>} vars */
function setEnv(t, vars) {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) { if (v == null) delete process.env[k]; else process.env[k] = v; }
  t.after(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
}

const oauth = () => [{ name: 'a', type: 'oauth', accessToken: 'a-token', refreshToken: 'r', expiresAt: Date.now() + 3600_000 }];

/** @param {import('node:test').TestContext} t @param {http.Server} upstream */
async function quietProxy(t, upstream, managerOpts = {}) {
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', () => resolve(undefined)));
  const upstreamPort = /** @type {import('node:net').AddressInfo} */ (upstream.address()).port;
  const am = new AccountManager(oauth(), 0.98, managerOpts);
  const proxy = createProxyServer(am, { proxy: { apiKey: 'k' }, upstream: `http://127.0.0.1:${upstreamPort}` });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', () => resolve(undefined)));
  /** @type {string[]} */
  const lines = [];
  const error = console.error; const log = console.log;
  console.error = (...args) => { lines.push(args.join(' ')); };
  console.log = (...args) => { lines.push(args.join(' ')); };
  t.after(() => {
    console.error = error; console.log = log;
    proxy.closeAllConnections(); upstream.closeAllConnections();
    proxy.close(); upstream.close();
  });
  return { port: /** @type {import('node:net').AddressInfo} */ (proxy.address()).port, lines };
}

/** An upstream that sends its head and a few bytes, then nothing. `onRequest` runs before the head goes out. */
function quietUpstream(onRequest = () => {}) {
  return http.createServer((req, res) => {
    req.resume();
    req.on('end', () => { onRequest(); res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"type":'); });
  });
}

/** POST through the proxy; what the client saw once its connection closed. @param {number} port @param {string} path */
function postQuiet(port, path) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path, headers: { 'x-api-key': 'k', 'content-type': 'application/json' } }, (res) => {
      let ended = false;
      res.on('data', () => {});
      res.on('end', () => { ended = true; });
      res.on('error', () => {});
      res.on('close', () => resolve({ status: res.statusCode, ended, complete: res.complete }));
    });
    req.on('error', () => resolve({ status: null, ended: false, complete: false }));
    req.end('{"model":"claude-sonnet-4-5","messages":[]}');
  });
}

test('readResponseBytes gives up on a body that goes quiet, and cancels it', async () => {
  let cancelled = false;
  const body = new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array([1, 2, 3])); },
    cancel() { cancelled = true; },
  });
  const started = Date.now();
  await assert.rejects(readResponseBytes({ body, status: 200 }, undefined, { idleMs: 100 }), (err) => /** @type {any} */ (err).code === 'TEAMCLAUDE_BODY_TIMEOUT');
  assert.ok(Date.now() - started < 5_000);
  assert.equal(cancelled, true, 'the body is cancelled, which drops the upstream connection');
  // Control: untimed, a body that ends is read whole.
  const whole = new ReadableStream({ start(c) { c.enqueue(new Uint8Array([7, 8])); c.close(); } });
  assert.deepEqual([...await readResponseBytes({ body: whole, status: 200 }, undefined, { idleMs: 100 })], [7, 8]);
});

test('a forwarded answer is held for the longer of the body-idle and the head deadline', (t) => {
  setEnv(t, { [BODY]: '300', [HEAD]: '600' });
  assert.equal(resolveHeldAnswerIdleTimeout({ type: 'oauth' }), 600);
  process.env[HEAD] = '100';
  assert.equal(resolveHeldAnswerIdleTimeout({ type: 'oauth' }), 300);
  process.env[BODY] = '99999999999';
  assert.equal(resolveBodyIdleTimeout(), 2 ** 31 - 1, 'a body-idle setting past the timer range is the longest timer');
});

// The head deadline is set only once the upstream has the request: it is read for the head wait when the request is
// sent, and for the hold when the head has arrived, so setting it in between shortens the hold alone.
test('a held answer that goes quiet is cut at its idle deadline, as a quiet stream is', async (t) => {
  setEnv(t, { [BODY]: '300', [HEAD]: null });
  const { port, lines } = await quietProxy(t, quietUpstream(() => { process.env[HEAD] = '300'; }));
  const started = Date.now();
  const got = /** @type {any} */ (await postQuiet(port, '/v1/messages'));
  assert.ok(Date.now() - started < 20_000, 'ended by the deadline, not by the test timeout');
  assert.equal(got.complete, false, `no complete answer: ${JSON.stringify(got)}`);
  assert.ok(lines.some(l => /idle for 300ms/.test(l)), `the idle deadline is what ended it: ${lines.join(' | ')}`);
});

test('the token-refresh passthrough answers 502 when its upstream goes quiet', async (t) => {
  setEnv(t, { [BODY]: '300' });
  const { port, lines } = await quietProxy(t, quietUpstream());
  const got = /** @type {any} */ (await postQuiet(port, '/v1/oauth/token'));
  assert.equal(got.status, 502);
  assert.ok(lines.some(l => /idle for 300ms/.test(l)), `the body-idle deadline is what ended it: ${lines.join(' | ')}`);
});

// The client-credential retry (a GET the pooled token was not scoped for, sent once on the client's own login) holds
// its answer too, and answers 502 when that upstream goes quiet.
test('the client-credential retry answers 502 when its upstream goes quiet', async (t) => {
  setEnv(t, { [BODY]: '300' });
  const upstream = http.createServer((req, res) => {
    const token = (req.headers.authorization || '').replace(/^Bearer /, '');
    if (token !== 'client-token') {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'permission_error', message: 'scope', details: { error_code: 'oauth_scope_insufficient' } } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"settings":');
  });
  const { port, lines } = await quietProxy(t, upstream, { refreshFn: async () => { throw new Error('must not refresh on a 403'); } });
  const res = await fetch(`http://127.0.0.1:${port}/api/profile-required`, { headers: { 'x-api-key': 'k', authorization: 'Bearer client-token' } });
  await res.text();
  assert.equal(res.status, 502);
  assert.ok(lines.some(l => /idle for 300ms/.test(l)), `the body-idle deadline is what ended it: ${lines.join(' | ')}`);
});
