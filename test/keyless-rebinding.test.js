// Security scan 12-11 F16: with no proxy key configured the key gate admits every caller, and the DNS-rebinding Host
// check sat inside `if (!auth.ok)`, so it never ran: a page at attacker.example rebound to 127.0.0.1 could read status
// and drive the control routes (remove accounts, add a seat, restart). Now a key-less caller of a key-less proxy is
// held to the same browser checks as one the loopback exemption admits.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer, resolveUpgradeAuth, isDirectHostHeader } from '../src/server.js';
import { allowLoopbackForward } from '../src/forward-target.js';

const listen = (s, host = '127.0.0.1') => new Promise(r => s.listen(0, host, () => r(s.address().port)));

async function withOpenProxy(fn, { proxy = {}, bind = '127.0.0.1' } = {}) {
  const seen = [];
  const upstream = http.createServer(async (req, res) => {
    for await (const c of req) void c;
    seen.push(req.url);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'message', content: [], usage: { input_tokens: 1, output_tokens: 1 } }));
  });
  const up = await listen(upstream);
  const am = new AccountManager([{ name: 'pooled', type: 'api_key', apiKey: 'sk-POOLED' }], 0.98);
  const restarts = [];
  const hooks = { restart: async () => { restarts.push(1); return { ok: true }; } };
  const server = createProxyServer(am, { proxy: { host: bind, ...proxy }, upstream: `http://127.0.0.1:${up}` }, hooks);
  const port = await listen(server, bind);
  try { await fn({ port, seen, restarts, server }); } finally { server.close(); upstream.close(); }
}

/** A request with the Host (and Origin) a browser would send for the page's own URL. */
function send(port, { method = 'GET', path = '/teamclaude/status', host, origin, site, key, body, to = '127.0.0.1' } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { host: host ?? `127.0.0.1:${port}`, 'content-type': 'application/json' };
    if (origin) headers.origin = origin;
    if (site) headers['sec-fetch-site'] = site;
    if (key) headers['x-api-key'] = key;
    const r = http.request({ host: to, port, path, method, headers, agent: false }, (res) => {
      let text = ''; res.on('data', d => { text += d; }); res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    r.on('error', reject);
    r.end(body);
  });
}

const MSG = JSON.stringify({ model: 'claude-opus-5', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] });

test('F16: with no key configured, a rebound page (Host names it, not this proxy) reaches nothing', async () => {
  await withOpenProxy(async ({ port, seen, restarts }) => {
    const rebound = `attacker.example:${port}`;
    for (const [method, path, body] of [['GET', '/teamclaude/status'], ['GET', '/teamclaude/logs'], ['POST', '/teamclaude/restart', '{}'],
      ['POST', '/teamclaude/account', JSON.stringify({ name: 'pooled', remove: true, confirm: 'pooled' })], ['POST', '/v1/messages', MSG]]) {
      const r = await send(port, { method, path, host: rebound, body });
      assert.equal(r.status, 403, `${method} ${path}: ${r.text}`);
      assert.match(r.text, /Host header does not name this proxy/);
    }
    assert.deepEqual(seen, [], 'no message went upstream for the page');
    assert.deepEqual(restarts, [], 'no restart');
    // The same calls naming this machine, as curl and the CLI do, are served.
    assert.equal((await send(port, {})).status, 200);
    assert.equal((await send(port, { host: `localhost:${port}` })).status, 200);
    assert.equal((await send(port, { method: 'POST', path: '/v1/messages', body: MSG })).status, 200);
    assert.deepEqual(seen, ['/v1/messages']);
  });
});

test('F16: with no key configured, a cross-origin page cannot use the proxy either', async () => {
  await withOpenProxy(async ({ port, seen }) => {
    const r = await send(port, { method: 'POST', path: '/v1/messages', origin: 'http://attacker.example', body: MSG });
    assert.equal(r.status, 403);
    assert.match(r.text, /cross-origin/);
    assert.deepEqual(seen, []);
    // The proxy's own dashboard page: a browser marks its fetches same-origin (loopback origins get Sec-Fetch-*).
    assert.equal((await send(port, { method: 'POST', path: '/v1/messages', origin: `http://127.0.0.1:${port}`, site: 'same-origin', body: MSG })).status, 200);
  });
});

test('F16: a key, when one is configured, still decides on its own (no change)', async () => {
  await withOpenProxy(async ({ port }) => {
    assert.equal((await send(port, { host: `attacker.example:${port}`, key: 'k' })).status, 200, 'a valid key has proven itself');
    assert.equal((await send(port, { host: `attacker.example:${port}` })).status, 403, 'key-less loopback, as before');
  }, { proxy: { apiKey: 'k' } });
});

function lanAddress() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) return a.address;
  }
  return null;
}

test('F16: on a LAN bind with no key, a LAN caller naming the machine by its address is still served', async (t) => {
  const lan = lanAddress();
  if (!lan) { t.skip('no LAN address here'); return; }
  await withOpenProxy(async ({ port }) => {
    const r = await send(port, { to: lan, host: `${lan}:${port}` });
    assert.equal(r.status, 200, r.text);
  }, { bind: '0.0.0.0' });
});

// Row 502d9a2f (xreview PR 154 r2): the LAN is trusted, not every page its users' browsers open. A page whose name
// is rebound to the LAN address reaches the proxy as a LAN caller, with its own name in Host and no Origin on a
// same-origin GET; before this, a LAN caller of a key-less LAN bind skipped the Host check altogether.
test('502d9a2f: on a key-less LAN bind, a LAN caller whose Host is a rebound name reaches nothing', async (t) => {
  const lan = lanAddress();
  if (!lan) { t.skip('no LAN address here'); return; }
  await withOpenProxy(async ({ port, seen, restarts }) => {
    const status = await send(port, { to: lan, host: `attacker.example:${port}` });
    assert.equal(status.status, 403, status.text);
    assert.match(status.text, /does not name this proxy/);
    const msg = await send(port, { to: lan, host: `attacker.example:${port}`, method: 'POST', path: '/v1/messages', body: MSG });
    assert.equal(msg.status, 403, msg.text);
    const restart = await send(port, { to: lan, host: `attacker.example:${port}`, method: 'POST', path: '/teamclaude/restart', body: '{}' });
    assert.equal(restart.status, 403, restart.text);
    assert.deepEqual(seen, [], 'no fleet credential spent');
    assert.deepEqual(restarts, [], 'no restart');
    // nor does its own hostname, which says nothing about who answers for that name (xreview PR 175 r1)
    const own = await send(port, { to: lan, host: `${os.hostname()}:${port}` });
    assert.equal(own.status, 403, own.text);
    // the machine named by its address is still served (and the F16 test above)
    const served = await send(port, { to: lan, host: `${lan}:${port}`, method: 'POST', path: '/v1/messages', body: MSG });
    assert.equal(served.status, 200, served.text);
    assert.equal(seen.length, 1);
  }, { bind: '0.0.0.0' });
});

test('502d9a2f: a key on a LAN bind still decides on its own; a rebound name with the key is served', async (t) => {
  const lan = lanAddress();
  if (!lan) { t.skip('no LAN address here'); return; }
  await withOpenProxy(async ({ port }) => {
    const r = await send(port, { to: lan, host: `tc.example:${port}`, key: 'k-LAN' });
    assert.equal(r.status, 200, r.text);
    const none = await send(port, { to: lan, host: `${lan}:${port}` });
    assert.equal(none.status, 401, none.text);
  }, { bind: '0.0.0.0', proxy: { apiKey: 'k-LAN' } });
});

test('502d9a2f: isDirectHostHeader accepts an address, a loopback name or the configured bind, and no other name', () => {
  const yes = ['10.0.6.145:3456', '10.0.6.145.', '10.0.6.145.:3456', '[fd7a::1]:3456', '[FD7A::0001]', 'fd7a::1', '127.1', '0x7f.1', '0xa.0.6.145', '1.2.3' /* a URL reads it as 1.2.0.3 */,
    'localhost:3456', 'LOCALHOST', 'tc.bind.example:3456', 'TC.Bind.Example', '', undefined, null];
  const no = ['attacker.example', 'attacker.example:3456', '10.0.6.145.nip.io', '10.0.6.145.attacker.example', 'familiar', 'familiar.lan', 'familiar.',
    os.hostname(), 'tc.bind.example.attacker.example', 'bind.example', 'xn--tc-bind-example', 'tс.bind.example' /* Cyrillic с */,
    '[fe80::1%25eth0]', '[fe80::1%eth0]:3456', 'a@b', '[fd7a::1', 'localhost.attacker.example'];
  for (const h of yes) assert.equal(isDirectHostHeader(h, 'tc.bind.example'), true, String(h));
  for (const h of no) assert.equal(isDirectHostHeader(h, 'tc.bind.example'), false, String(h));
  // a wildcard bind names nothing, so only addresses and loopback names remain
  assert.equal(isDirectHostHeader('tc.bind.example', '0.0.0.0'), false);
  assert.equal(isDirectHostHeader('10.0.6.145', '0.0.0.0'), true);
});

test('F16: the WebSocket upgrade gate holds a key-less proxy\'s loopback caller to the same checks', () => {
  const loop = { remoteAddress: '127.0.0.1' };
  const lan = { remoteAddress: '192.168.1.20' };
  const open = {};
  const ok = { ok: true, client: null };
  const refused = { ok: false, client: null };
  assert.deepEqual(resolveUpgradeAuth({ headers: { host: 'localhost:3456' } }, loop, open), ok);
  assert.deepEqual(resolveUpgradeAuth({ headers: { host: 'attacker.example:3456' } }, loop, open), refused);
  assert.deepEqual(resolveUpgradeAuth({ headers: { host: 'localhost:3456', origin: 'http://attacker.example' } }, loop, open), refused);
  assert.deepEqual(resolveUpgradeAuth({ headers: { host: 'localhost:3456', origin: 'not a url' } }, loop, open), refused);
  // A LAN caller of a key-less LAN bind names this machine directly, as on the request path (row 502d9a2f).
  assert.deepEqual(resolveUpgradeAuth({ headers: { host: 'attacker.example:3456' } }, lan, open), refused, 'a rebound name, even with no Origin');
  assert.deepEqual(resolveUpgradeAuth({ headers: { host: `${os.hostname()}:3456` } }, lan, open, '0.0.0.0'), refused, 'this machine\'s hostname');
  assert.deepEqual(resolveUpgradeAuth({ headers: { host: 'tc.bind.example:3456' } }, lan, open, 'tc.bind.example'), ok, 'the configured bind');
  // The LAN is trusted, not every page a LAN user's browser opens (xreview PR 154 r1).
  assert.deepEqual(resolveUpgradeAuth({ headers: { host: '192.168.1.10:3456', origin: 'https://attacker.example' } }, lan, open, '0.0.0.0'), refused, 'a foreign page on a LAN machine');
  assert.deepEqual(resolveUpgradeAuth({ headers: { host: '192.168.1.10:3456', origin: 'not a url' } }, lan, open, '0.0.0.0'), refused);
  // A name rebound to the LAN address sends a Host and an Origin that match (xreview PR 154 r2).
  assert.deepEqual(resolveUpgradeAuth({ headers: { host: 'attacker.example:3456', origin: 'http://attacker.example:3456' } }, lan, open, '0.0.0.0'), refused, 'a rebound page on the LAN');
  assert.deepEqual(resolveUpgradeAuth({ headers: { host: '192.168.1.10:3456', origin: 'http://192.168.1.10:3456' } }, lan, open, '0.0.0.0'), refused, 'any page: the proxy serves none that opens a WebSocket');
  assert.deepEqual(resolveUpgradeAuth({ headers: { host: '192.168.1.10:3456' } }, lan, open, '0.0.0.0'), ok, 'a LAN client with no Origin (the CLI, Node)');
  assert.deepEqual(resolveUpgradeAuth({ headers: { host: 'attacker.example:3456', 'x-api-key': 'k' } }, loop, { apiKey: 'k' }), ok, 'a key decides');
});

// CONNECT is outside the browser's reach: Fetch forbids the method, so no page can send one, and a page cannot make
// the browser use this proxy as its HTTP proxy. The CONNECT gate is therefore unchanged by F16; this pins that a key-less
// proxy still tunnels a CLI's CONNECT, whose Host names the tunnel's destination, not this proxy.
test('F16: a key-less proxy still tunnels a key-less CONNECT whose Host names its destination', async () => {
  const echo = net.createServer(s => s.on('data', d => s.write(d)));
  const echoPort = await listen(echo);
  try {
    await withOpenProxy(async ({ port, server }) => {
      allowLoopbackForward(server);
      const got = await new Promise((resolve, reject) => {
        const c = net.connect(port, '127.0.0.1', () => c.write(`CONNECT localhost:${echoPort} HTTP/1.1\r\nHost: localhost:${echoPort}\r\n\r\n`));
        let b = '';
        let sent = false;
        c.on('data', (d) => {
          b += d;
          if (!sent && b.includes('\r\n\r\n')) { sent = true; c.write('ping'); }
          if (b.endsWith('ping')) { c.destroy(); resolve(b); }
        });
        c.on('error', reject);
        setTimeout(() => { c.destroy(); resolve(b); }, 5000);
      });
      assert.match(got, /^HTTP\/1\.1 200 /, got);
      assert.ok(got.endsWith('ping'), 'the tunnel carries bytes');
    });
  } finally { echo.close(); }
});
