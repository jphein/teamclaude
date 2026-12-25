import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { AccountManager } from '../src/account-manager.js';
import { createProxyRequestListener } from '../src/server.js';

// Since Claude Code 2.1.287 `claude remote-control` honours HTTPS_PROXY
// (anthropics/claude-code#97352), so the bridge's control plane reaches the
// proxy: it registers the machine as an environment, polls that environment for
// work, and creates and drives the sessions it serves. None of it is inference,
// and all of it is bound to the client's own login. Under a rotated fleet token
// the environment landed in a different account's org on each restart, creating
// its session answered 404, and the work poll, whose bearer is the environment
// secret rather than an OAuth token, drew a 401 from every account in turn.
//
// The account manager here throws from getActiveAccount, so any test that passes
// proves the relay never even consulted the fleet for that path.

async function listen(handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, port: server.address().port };
}

// Records what reached upstream, the body included: registration and session
// creation are POSTs, and relayStream pipes their body rather than buffering it.
// The case's tag (x-test-case, sent by through()) is recorded too: see the stray case at the end.
const TAG = 'x-test-case';
function recordingUpstream() {
  const seen = [];
  return listen(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    seen.push({
      method: req.method,
      url: req.url,
      authorization: req.headers.authorization || null,
      tag: req.headers[TAG] || null,
      userAgent: req.headers['user-agent'] || null,
      body: Buffer.concat(chunks).toString('utf8'),
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  }).then(r => ({ ...r, seen }));
}

// `seen` holds only the requests that carry this case's tag, i.e. that came through this case's proxy; anything else
// that reached the stub is in `strays` and is printed, so a stray names its sender (method, path, user agent) in the
// run's log. `stray: true` sends one such outside request first (the stray case).
async function through(accountManager, method, path, body, { stray = false, ...options } = {}) {
  const { server: upstream, port, seen: all } = await recordingUpstream();
  const listener = createProxyRequestListener({ ...options, accountManager, upstream: `http://127.0.0.1:${port}` });
  const { server: proxy, port: proxyPort } = await listen(listener);
  const tag = randomUUID();
  try {
    if (stray) await (await fetch(`http://127.0.0.1:${port}/stray-from-another-process`, { method: 'POST', body: '{}' })).text();
    const res = await fetch(`http://127.0.0.1:${proxyPort}${path}`, {
      method,
      headers: { authorization: 'Bearer client-own-token', [TAG]: tag, ...(body && { 'content-type': 'application/json' }) },
      body,
    });
    const text = await res.text();
    const seen = all.filter(r => r.tag === tag);
    const strays = all.filter(r => r.tag !== tag);
    for (const s of strays) console.log(`stray request at the stub for ${method} ${path}: ${s.method} ${s.url} ua=${s.userAgent}`);
    return { status: res.status, text, seen, strays };
  } finally {
    proxy.closeAllConnections?.(); proxy.close();
    upstream.close();
  }
}

const refusingManager = {
  accounts: [],
  getActiveAccount() { throw new Error('must not rotate a Remote Control bridge request'); },
};

// The calls the 2.1.287 bridge makes, in the shapes its bundle builds (the ids
// are placeholders). A query string goes out on the wire but is not part of the
// classified path, so the bare collection still matches when it carries one.
for (const [method, path] of [
  ['POST', '/v1/environments/bridge'],
  ['GET', '/v1/environments/env_01/work/poll'],
  ['GET', '/v1/environments/env_01/work/poll?reclaim_older_than_ms=5000'],
  ['POST', '/v1/environments/env_01/work/work_01/ack'],
  ['POST', '/v1/environments/env_01/work/work_01/heartbeat'],
  ['POST', '/v1/environments/env_01/bridge/reconnect'],
  ['POST', '/v1/environments/bridge/env_01/offline'],
  ['POST', '/v1/sessions'],
  ['GET', '/v1/sessions?beta=true'],
  ['GET', '/v1/sessions/session_01'],
  ['POST', '/v1/sessions/session_01/events'],
  ['POST', '/v2/session_ingress/shttp/mcp/session_01'],
  ['POST', '/v2/ccr-sessions/-/meta/mcp'],
]) {
  test(`${method} ${path} keeps the client's own credential`, async () => {
    const body = method === 'POST' ? JSON.stringify({ environment_id: 'env_01' }) : undefined;
    const { status, seen } = await through(refusingManager, method, path, body);
    assert.equal(status, 200);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].authorization, 'Bearer client-own-token',
      'a fleet token was attached to the Remote Control bridge');
    assert.equal(seen[0].url, path, 'the path must be forwarded exactly as sent');
    if (body) assert.equal(seen[0].body, body, 'the body must reach upstream unchanged');
  });
}

// Claude Code 2.1.322 enrolls a trusted device before opening Remote Control.
// Enrollment must belong to the same client login as the bridge, even when
// inference is pinned or the optional control plane uses the account pool.
for (const path of [
  '/api/auth/trusted_devices',
  '/api/auth/trusted_devices?beta=true',
  '/api/auth/trusted_devices/device_01',
]) {
  test(`POST ${path} enrolls under the client login despite pool mode and a pin`, async () => {
    const body = JSON.stringify({ display_name: 'Claude Code test device' });
    const { status, seen } = await through(refusingManager, 'POST', path, body, {
      config: { proxy: { controlPlane: 'pool' } },
      forcedPin: 'must-not-be-consulted',
    });
    assert.equal(status, 200);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].authorization, 'Bearer client-own-token');
    assert.equal(seen[0].url, path);
    assert.equal(seen[0].body, body);
  });
}

// The other side of the segment boundary. Each entry ends in '/', and only the
// collection itself matches without it, so a path that merely shares the
// letters is not the bridge and is served by the rotated fleet account like any
// other. A bare '/v1/sessions' prefix would pass every test above and still
// take '/v1/sessionsX'.
function fleetManager() {
  return new AccountManager([
    { name: 'a', type: 'oauth', accessToken: 'fleet-token', refreshToken: 'r', expiresAt: Date.now() + 3600_000 },
  ], 0.98);
}

for (const path of ['/v1/sessionsX', '/v1/environmentsX/bridge', '/api/auth/trusted_devicesX']) {
  test(`${path} is not the bridge and still rotates`, async () => {
    const { status, seen } = await through(fleetManager(), 'GET', path);
    assert.equal(status, 200);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].authorization, 'Bearer fleet-token',
      'a path outside the bridge namespaces must be served by the rotated fleet account');
  });
}

// Flow f25b6d38: in a full run the first case above once saw two requests at its stub (5539/5540), though alone it
// never does. Each stub listens on port 0, and the suite runs several test files at once, each in its own process:
// a port one process closes is soon handed to another's listen(0), so a late request from another file (a retry or
// a timer aimed at its own, closed, server) can land on this file's stub. A request counts only when it carries the
// case's own tag, which the bridge relays with the client's headers; anything else is a stray, reported, not counted.
test('a request that reaches the stub from outside the proxy is a stray, not counted as the relay\'s', async () => {
  const body = JSON.stringify({ environment_id: 'env_01' });
  const { status, seen, strays } = await through(refusingManager, 'POST', '/v1/environments/bridge', body, { stray: true });
  assert.equal(status, 200);
  assert.equal(seen.length, 1, 'the relayed request, once');
  assert.equal(strays?.length, 1, 'the outside request is kept apart as a stray');
  assert.equal(strays[0].url, '/stray-from-another-process');
});
