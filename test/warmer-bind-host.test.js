// Security scan 12-11 F13: keep-warm dials the numeric address the listening socket holds, never a hard-coded
// 127.0.0.1:<port> or a re-resolved hostname, so a local user squatting the port elsewhere never sees the proxy key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { AccountManager } from '../src/account-manager.js';
import { Warmer } from '../src/warmer.js';
import { dialAddress, urlHost } from '../src/bind-host.js';

const oauth = (name) => ({ name, type: 'oauth', accessToken: 't-' + name, refreshToken: 'r', expiresAt: Date.now() + 3600_000 });

test('F13: dialAddress dials the socket address, wildcards as loopback of their own family', () => {
  for (const [addr, want] of [
    [{ address: '0.0.0.0', family: 'IPv4', port: 1 }, '127.0.0.1'],
    [{ address: '::', family: 'IPv6', port: 1 }, '::1'],
    [{ address: '10.0.6.145', family: 'IPv4', port: 1 }, '10.0.6.145'],
    [{ address: '::1', family: 'IPv6', port: 1 }, '::1'],
    [{ address: '::ffff:10.0.0.1', family: 'IPv6', port: 1 }, '::ffff:10.0.0.1'],
    [null, null], ['/run/tc.sock', null], [{ address: 'localhost' }, null], [{}, null],
  ]) {
    assert.equal(dialAddress(addr), want, JSON.stringify(addr));
  }
  assert.equal(urlHost('::1'), '[::1]');
  assert.equal(urlHost('::ffff:10.0.0.1'), '[::ffff:10.0.0.1]');
  assert.equal(urlHost('10.0.6.145'), '10.0.6.145');
});

const listen = (server, opts) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(opts, () => { server.off('error', reject); resolve(server.address()); });
});

const answer = (seen) => (req, res) => { seen.push(req.headers['x-api-key']); req.resume(); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); };

/**
 * Bind the proxy stand-in with `proxyOpts`, then a squatter on `squatHost` at the same port; warm once through the
 * live socket address. Returns what each saw, or null when this machine cannot make the binds (no IPv6, say).
 * `beforeSquat(port, attempt)` runs between the two binds (tests use it to occupy the port first).
 * The port is the proxy's ephemeral one, so another process may already hold it on squatHost: EADDRINUSE there
 * means "taken", not "cannot bind", and is retried on a fresh port (`tries` in all); taken every time throws.
 */
async function warmAgainstSquatter(proxyOpts, squatHost, { beforeSquat = async () => {}, tries = 5 } = {}) {
  const close = (s) => new Promise((resolve) => s.close(() => resolve()));
  for (let attempt = 0; attempt < tries; attempt++) {
    const seen = { proxy: [], squatter: [] };
    const proxy = http.createServer(answer(seen.proxy));
    const squatter = http.createServer(answer(seen.squatter));
    try {
      const addr = await listen(proxy, { port: 0, ...proxyOpts });
      await beforeSquat(addr.port, attempt);
      try {
        await listen(squatter, { port: addr.port, host: squatHost });
      } catch (e) {
        if (e?.code === 'EADDRINUSE') continue;   // taken by someone else: a fresh port (the finally closes both)
        return null;                             // the address itself cannot be bound here (no IPv6, say)
      }
      const am = new AccountManager([oauth('solo')], 0.98);
      const w = new Warmer(am, { transport: 'direct', port: addr.port, host: () => dialAddress(proxy.address()), apiKey: 'operator-key', log: () => {} });
      await w.warmAll();
      return seen;
    } catch {
      return null;
    } finally {
      await close(proxy); await close(squatter);
    }
  }
  throw new Error(`the squatter's port was taken on ${squatHost} in all ${tries} tries`);
}

test('F13: a server bound to one IPv4 address gets the key; a squatter on 127.0.0.1 gets nothing', async () => {
  const seen = await warmAgainstSquatter({ host: '127.0.0.2' }, '127.0.0.1');
  assert.ok(seen, '127.0.0.2 is bindable on Linux');
  assert.deepEqual(seen, { proxy: ['operator-key'], squatter: [] });
});

// gpu0 12-23 01:08: another process held the proxy's port on 127.0.0.1, the squatter's bind failed EADDRINUSE and
// the helper read that as "this machine cannot bind 127.0.0.2". A taken port is retried with a fresh one.
const blockOn = (host, blockers, attempts) => async (port, attempt) => {
  if (!attempts.includes(attempt)) return;
  const b = http.createServer();
  blockers.push(b);
  await listen(b, { port, host });
};

test('F13: a port someone else holds on 127.0.0.1 is retried with a fresh one, never read as "not bindable"', async () => {
  const blockers = [];
  try {
    const seen = await warmAgainstSquatter({ host: '127.0.0.2' }, '127.0.0.1', { beforeSquat: blockOn('127.0.0.1', blockers, [0]) });
    assert.equal(blockers.length, 1, 'the first port was occupied on 127.0.0.1 before the squatter bound');
    assert.ok(seen, 'EADDRINUSE on the squatter is a taken port, retried, not an unbindable address');
    assert.deepEqual(seen, { proxy: ['operator-key'], squatter: [] });
  } finally { for (const b of blockers) b.close(); }
});

test('F13: a port taken on every try fails loudly, never as null (a skip or "not bindable")', async () => {
  const blockers = [];
  try {
    await assert.rejects(
      warmAgainstSquatter({ host: '127.0.0.2' }, '127.0.0.1', { beforeSquat: blockOn('127.0.0.1', blockers, [0, 1, 2, 3, 4]) }),
      /taken on 127\.0\.0\.1 in all 5 tries/);
    assert.equal(blockers.length, 5);
  } finally { for (const b of blockers) b.close(); }
});

test('F13: an IPv6-only wildcard server gets the key; a squatter on 127.0.0.1 gets nothing', async (t) => {
  const seen = await warmAgainstSquatter({ host: '::', ipv6Only: true }, '127.0.0.1');
  if (!seen) { t.skip('no IPv6 here'); return; }
  assert.deepEqual(seen, { proxy: ['operator-key'], squatter: [] });
});

test('F13: a server bound by hostname is dialled at the address it took, not the name re-resolved', async (t) => {
  // localhost may land on 127.0.0.1 or ::1; the squatter takes the other one at the same port.
  const probe = http.createServer();
  const a = await listen(probe, { port: 0, host: 'localhost' });
  probe.close();
  const other = a.family === 'IPv6' ? '127.0.0.1' : '::1';
  const seen = await warmAgainstSquatter({ host: 'localhost' }, other);
  if (!seen) { t.skip('cannot bind both loopback families here'); return; }
  assert.deepEqual(seen, { proxy: ['operator-key'], squatter: [] });
});

test('F13: an IPv4 wildcard server is dialled on 127.0.0.1 and gets the key', async () => {
  const seen = { proxy: [] };
  const proxy = http.createServer(answer(seen.proxy));
  const addr = await listen(proxy, { port: 0, host: '0.0.0.0' });
  try {
    const am = new AccountManager([oauth('solo')], 0.98);
    const w = new Warmer(am, { transport: 'direct', port: addr.port, host: () => dialAddress(proxy.address()), apiKey: 'operator-key', log: () => {} });
    assert.equal(w._pinnedBaseUrl(am.accounts[0]), `http://127.0.0.1:${addr.port}/tc-acct/solo`);
    await w.warmAll();
    assert.deepEqual(seen.proxy, ['operator-key']);
  } finally { proxy.close(); }
});

test('F13: before the server listens, no warm-up request is made at all', async () => {
  const seen = { squatter: [] };
  const squatter = http.createServer(answer(seen.squatter));
  const addr = await listen(squatter, { port: 0, host: '127.0.0.1' });
  try {
    const am = new AccountManager([oauth('solo')], 0.98);
    const notYet = http.createServer();   // never listens: address() is null
    const w = new Warmer(am, { transport: 'direct', port: addr.port, host: () => dialAddress(notYet.address()), apiKey: 'operator-key', log: () => {} });
    await w.warmAll();
    assert.deepEqual(seen.squatter, []);
    assert.match(String(w.accountStatus.get('solo')?.error), /not listening/);
  } finally { squatter.close(); }
});

test('F13: the server hands the warmer its live socket address (src/index.js wiring)', () => {
  const src = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  const at = src.indexOf('new Warmer(accountManager, {');
  assert.ok(at > 0, 'the Warmer construction is where this test expects it');
  const block = src.slice(at, src.indexOf('});', at));
  assert.match(block, /\bhost: \(\) => dialAddress\(server\.address\(\)\),/);
});
