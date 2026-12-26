import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import tls from 'node:tls';
import { once } from 'node:events';
import { renameSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { tmpDir, tmpDirSync } from '../test-helpers/tmp.js';

// Point cert storage at a temp dir before importing modules that read the path.
const TMP = tmpDirSync('tc-mitm-');
process.env.TEAMCLAUDE_CONFIG = join(TMP, 'config.json');

const { ensureCerts, clientCa, _setChainRename, _setChainFsync, _setChainTrace, _setChainLockWait, _setFlockBin, _chainLockHolderPid, _chainLockLost, _publishChain, caCertPath, TEST_HOST, leafCovers, chainShortfall, keyMatchesCert, parseConnectAuthority } = await import('../src/mitm.js');
const { AccountManager } = await import('../src/account-manager.js');
const { createProxyServer } = await import('../src/server.js');
const { allowLoopbackForward } = await import('../src/forward-target.js');
const { generateCertChain } = await import('../src/x509.js');

function listen(server) {
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
}

// CONNECT through the proxy, then TLS over the tunnel; resolve the decrypted socket.
function connectTls(proxyPort, target, caCertPem, servername) {
  return new Promise((resolve, reject) => {
    const raw = net.connect(proxyPort, '127.0.0.1');
    raw.once('error', reject);
    raw.once('connect', () => raw.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    let buf = Buffer.alloc(0);
    const onData = (d) => {
      buf = Buffer.concat([buf, d]);
      if (buf.includes('\r\n\r\n')) {
        raw.removeListener('data', onData);
        const sock = tls.connect({ socket: raw, servername, ca: [caCertPem] }, () => resolve(sock));
        sock.once('error', reject);
      }
    };
    raw.on('data', onData);
  });
}

function httpOver(sock, hostHeader, path = '/') {
  return new Promise((resolve) => {
    sock.write(`GET ${path} HTTP/1.1\r\nHost: ${hostHeader}\r\nConnection: close\r\n\r\n`);
    let buf = '';
    sock.on('data', (d) => { buf += d; });
    sock.on('end', () => resolve(buf));
    sock.on('close', () => resolve(buf));
  });
}

test('ensureCerts generates a CA + leaf covering the host and the test host, idempotently', async () => {
  const a = await ensureCerts('api.anthropic.com');
  assert.equal(a.caPath, caCertPath());
  const leaf = new X509Certificate(a.leafCertPem);
  const names = (leaf.subjectAltName || '').split(',').map((s) => s.trim());
  assert.ok(names.includes('DNS:api.anthropic.com'));
  assert.ok(names.includes(`DNS:${TEST_HOST}`));

  // Second call returns the same cert (no regeneration).
  const b = await ensureCerts('api.anthropic.com');
  assert.equal(a.leafCertPem, b.leafCertPem);
});

test('CONNECT to the test host is intercepted and answered locally (proxy + CA proof)', async () => {
  const { caCertPem } = await ensureCerts('api.anthropic.com');
  const am = new AccountManager([{ name: 'k', type: 'apikey', apiKey: 'sk' }], 0.98);
  const proxy = createProxyServer(am, { proxy: { apiKey: 'k' }, upstream: 'https://api.anthropic.com' }, {});
  const port = await listen(proxy);
  try {
    const sock = await connectTls(port, `${TEST_HOST}:443`, caCertPem, TEST_HOST);
    assert.equal(sock.authorized, true); // our leaf trusted via the CA
    const resp = await httpOver(sock, TEST_HOST, '/hello');
    assert.match(resp, /200/);
    assert.match(resp, /"teamclaude":"mitm-proxy-ok"/);
    assert.match(resp, /"path":"\/hello"/);
  } finally {
    proxy.close();
  }
});

// Send a CONNECT and resolve with the status line the proxy answers.
function connectStatus(proxyPort, target) {
  return new Promise((resolve, reject) => {
    const raw = net.connect(proxyPort, '127.0.0.1');
    raw.once('error', reject);
    raw.once('connect', () => raw.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    let buf = '';
    raw.on('data', (d) => { buf += d.toString('latin1'); if (buf.includes('\r\n\r\n')) { raw.destroy(); resolve(buf.split('\r\n')[0]); } });
    raw.on('close', () => { if (!buf.includes('\r\n\r\n')) reject(new Error(`closed with no CONNECT response: ${JSON.stringify(buf)}`)); });
  });
}

test('CONNECT to a non-intercepted host is blind-tunneled', async () => {
  // Echo server stands in for "some other host". It is on loopback, which the
  // tunnel refuses by default, so the test hook admits it for this server.
  const echo = net.createServer((s) => s.pipe(s));
  const echoPort = await listen(echo);
  const am = new AccountManager([{ name: 'k', type: 'apikey', apiKey: 'sk' }], 0.98);
  const proxy = createProxyServer(am, { proxy: { apiKey: 'k' }, upstream: 'https://api.anthropic.com' }, {});
  allowLoopbackForward(proxy);
  const port = await listen(proxy);
  try {
    const raw = net.connect(port, '127.0.0.1');
    await once(raw, 'connect');
    raw.write(`CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`);
    // Wait for the 200, then send a payload and expect it echoed back.
    let established = false;
    const got = await new Promise((resolve) => {
      let buf = Buffer.alloc(0);
      raw.on('data', (d) => {
        buf = Buffer.concat([buf, d]);
        if (!established && buf.includes('\r\n\r\n')) {
          established = true;
          buf = Buffer.alloc(0);
          raw.write('PING');
        } else if (established && buf.toString().includes('PING')) {
          resolve(buf.toString());
        }
      });
    });
    assert.match(got, /PING/);
    raw.destroy();
  } finally {
    proxy.close();
    echo.close();
  }
});

// ── Tunnel destination policy ────────────────────────────────
//
// A blind tunnel to this machine is how a remote client with only a low-trust
// key reaches our own listener as a loopback caller (no API-key gate: /switch,
// /reload, /status, /v1/messages), any loopback-only service, or cloud metadata.

test('CONNECT to a loopback target is refused with 403 and never dialled', async () => {
  const trap = net.createServer(() => { throw new Error('the proxy must not connect to a loopback target'); });
  let connections = 0;
  trap.on('connection', () => { connections++; });
  const trapPort = await listen(trap);
  const am = new AccountManager([{ name: 'k', type: 'apikey', apiKey: 'sk' }], 0.98);
  const proxy = createProxyServer(am, { proxy: { apiKey: 'k' }, upstream: 'https://api.anthropic.com' }, {});
  const port = await listen(proxy);
  try {
    for (const target of [`127.0.0.1:${trapPort}`, `127.1.2.3:${trapPort}`, `localhost:${trapPort}`, `[::1]:${trapPort}`, `0.0.0.0:${trapPort}`, `[::ffff:127.0.0.1]:${trapPort}`, '169.254.169.254:80', '[fe80::1]:80']) {
      assert.match(await connectStatus(port, target), /^HTTP\/1\.1 403 /, target);
    }
    assert.equal(connections, 0, 'no connection may reach a loopback target');
  } finally {
    proxy.close(); trap.close();
  }
});

test("CONNECT to the proxy's own port is refused even where loopback is admitted", async () => {
  const am = new AccountManager([{ name: 'k', type: 'apikey', apiKey: 'sk' }], 0.98);
  const proxy = createProxyServer(am, { proxy: { apiKey: 'k' }, upstream: 'https://api.anthropic.com' }, {});
  const port = await listen(proxy);
  try {
    assert.match(await connectStatus(port, `127.0.0.1:${port}`), /^HTTP\/1\.1 403 /);
    // With the test hook the address class passes; the own-listener rule
    // (our port, connected to ourselves) still refuses the request loop.
    allowLoopbackForward(proxy);
    assert.match(await connectStatus(port, `127.0.0.1:${port}`), /^HTTP\/1\.1 403 /);
  } finally {
    proxy.close();
  }
});

// ── CONNECT authority parsing ────────────────────────────────

test('parseConnectAuthority normalizes the host and refuses what cannot be dialled', () => {
  assert.deepEqual(parseConnectAuthority('api.anthropic.com:443'), { host: 'api.anthropic.com', port: 443 });
  // Case and a root dot must not dodge hostMode's exact match into the blind tunnel.
  assert.deepEqual(parseConnectAuthority('API.ANTHROPIC.COM:443'), { host: 'api.anthropic.com', port: 443 });
  assert.deepEqual(parseConnectAuthority('api.anthropic.com.:443'), { host: 'api.anthropic.com', port: 443 });
  assert.deepEqual(parseConnectAuthority('[::1]:8443'), { host: '::1', port: 8443 });
  assert.deepEqual(parseConnectAuthority('example.org'), { host: 'example.org', port: 443 });
  // An empty host used to be dialled as localhost.
  for (const bad of [':443', '', undefined, 'host:0', 'host:65536', 'host:abc', '[::1', 'a:b:c', 'host/path:443', 'ho st:443', '[]:443']) {
    assert.equal(parseConnectAuthority(bad), null, String(bad));
  }
});

test('an unparseable CONNECT target gets a 400, and a differently-cased test host is still intercepted', async () => {
  const { caCertPem } = await ensureCerts('api.anthropic.com');
  const am = new AccountManager([{ name: 'k', type: 'apikey', apiKey: 'sk' }], 0.98);
  const proxy = createProxyServer(am, { proxy: { apiKey: 'k' }, upstream: 'https://api.anthropic.com' }, {});
  const port = await listen(proxy);
  try {
    assert.match(await connectStatus(port, ':443'), /^HTTP\/1\.1 400 /);
    assert.match(await connectStatus(port, 'example.org:0'), /^HTTP\/1\.1 400 /);
    const sock = await connectTls(port, `${TEST_HOST.toUpperCase()}.:443`, caCertPem, TEST_HOST);
    const resp = await httpOver(sock, TEST_HOST, '/upper');
    assert.match(resp, /"teamclaude":"mitm-proxy-ok"/);
  } finally {
    proxy.close();
  }
});

// ── Stored chain validity ────────────────────────────────────
//
// leafCovers used to check signature and SANs only, so an expired leaf or CA
// was reused for ever — every handshake failed and nothing regenerated it.

test('leafCovers rejects a chain with under 30 days left, on either certificate', () => {
  const hosts = ['api.anthropic.com', TEST_HOST];
  const fresh = generateCertChain(hosts);
  assert.equal(leafCovers(fresh.caCertPem, fresh.leafCertPem, hosts), true);
  const DAY = 24 * 3600 * 1000;
  // Judged from a clock 20 days before the leaf's expiry: too close to renew.
  assert.equal(leafCovers(fresh.caCertPem, fresh.leafCertPem, hosts, Date.now() + (825 - 20) * DAY), false);
  const shortLeaf = generateCertChain(hosts, { leafDays: 10 });
  assert.equal(leafCovers(shortLeaf.caCertPem, shortLeaf.leafCertPem, hosts), false);
  const shortCa = generateCertChain(hosts, { caDays: 10 });
  assert.equal(leafCovers(shortCa.caCertPem, shortCa.leafCertPem, hosts), false);
});

test('ensureCerts regenerates a stored chain that is about to expire', async () => {
  const { writeFile } = await import('node:fs/promises');
  const dir = join(caCertPath(), '..');
  const hosts = ['api.anthropic.com', TEST_HOST];
  const short = generateCertChain(hosts, { leafDays: 5 });
  await writeFile(join(dir, 'teamclaude-ca.pem'), short.caCertPem);
  await writeFile(join(dir, 'teamclaude-leaf.pem'), short.leafCertPem);
  await writeFile(join(dir, 'teamclaude-leaf.key'), short.leafKeyPem);

  const renewed = await ensureCerts('api.anthropic.com');
  assert.notEqual(renewed.leafCertPem, short.leafCertPem);
  assert.ok(new Date(new X509Certificate(renewed.leafCertPem).validTo) - Date.now() > 300 * 24 * 3600 * 1000);
  // And the renewed chain is then kept.
  const again = await ensureCerts('api.anthropic.com');
  assert.equal(again.leafCertPem, renewed.leafCertPem);
});


async function storeChain(chain) {
  const { writeFile } = await import('node:fs/promises');
  const dir = join(caCertPath(), '..');
  await writeFile(join(dir, 'teamclaude-ca.pem'), chain.caCertPem);
  await writeFile(join(dir, 'teamclaude-leaf.pem'), chain.leafCertPem);
  await writeFile(join(dir, 'teamclaude-leaf.key'), chain.leafKeyPem);
}

test('chainShortfall names the missing host or the expiry, and nothing for a fit chain', () => {
  const hosts = ['api.anthropic.com', TEST_HOST];
  const fresh = generateCertChain(hosts);
  assert.deepEqual(chainShortfall(fresh.caCertPem, fresh.leafCertPem, hosts), { signed: true, shortfall: null });
  assert.deepEqual(chainShortfall(fresh.caCertPem, fresh.leafCertPem, [...hosts, 'chatgpt.com']),
    { signed: true, shortfall: 'does not name chatgpt.com' });
  const short = generateCertChain(hosts, { leafDays: 10 });
  assert.match(chainShortfall(short.caCertPem, short.leafCertPem, hosts).shortfall, /^expires on \d{4}-\d{2}-\d{2}$/);
  const other = generateCertChain(hosts);
  assert.equal(chainShortfall(other.caCertPem, fresh.leafCertPem, hosts).signed, false);
});


// The three chain files as stored (null when absent), to show a call left them byte-equal.
async function stored() {
  const { readFile } = await import('node:fs/promises');
  const dir = join(caCertPath(), '..');
  return Promise.all(['teamclaude-ca.pem', 'teamclaude-leaf.pem', 'teamclaude-leaf.key']
    .map((n) => readFile(join(dir, n), 'utf8').catch(() => null)));
}
// Every chain file and link: the three names, the generation link and directories, and any staged link.
async function clearChain() {
  const { rm, readdir } = await import('node:fs/promises');
  const dir = join(caCertPath(), '..');
  for (const n of await readdir(dir)) {
    if (/^(teamclaude-(ca\.pem|leaf\.pem|leaf\.key)|teamclaude-mitm\.|\.teamclaude-)/.test(n)) await rm(join(dir, n), { recursive: true, force: true });
  }
}

// `teamclaude env` and `run` hand a client the CA through clientCa, which only reads (row be9d3488).
test('clientCa reads a stored chain that falls short and says why, and writes nothing', async () => {
  const chain = generateCertChain(['api.anthropic.com', TEST_HOST]);
  await storeChain(chain);
  const before = await stored();
  const ca = await clientCa(['api.anthropic.com', 'chatgpt.com']);
  assert.deepEqual(ca, { caPath: caCertPath(), present: true, renewal: 'does not name chatgpt.com' });
  assert.equal((await clientCa('api.anthropic.com')).renewal, null);
  assert.deepEqual(await stored(), before, 'clientCa changed the stored chain');

  const short = generateCertChain(['api.anthropic.com', TEST_HOST], { leafDays: 5 });
  await storeChain(short);
  const shortBefore = await stored();
  assert.match((await clientCa('api.anthropic.com')).renewal, /^expires on /);
  assert.deepEqual(await stored(), shortBefore, 'clientCa renewed a chain that falls short');

  // The proxy's own path still renews a chain this host serves.
  const renewed = await ensureCerts('api.anthropic.com');
  assert.notEqual(renewed.caCertPem, short.caCertPem);
  assert.equal(leafCovers(renewed.caCertPem, renewed.leafCertPem, ['api.anthropic.com', TEST_HOST]), true);
});

test('an empty cert dir: clientCa writes nothing, and the proxy still mints its first chain', async () => {
  await clearChain();
  const ca = await clientCa('api.anthropic.com');
  assert.deepEqual(ca, { caPath: caCertPath(), present: false, renewal: null });
  assert.deepEqual(await stored(), [null, null, null], 'clientCa wrote a file');
  const first = await ensureCerts('api.anthropic.com');
  assert.equal(leafCovers(first.caCertPem, first.leafCertPem, ['api.anthropic.com', TEST_HOST]), true);
  assert.deepEqual(await stored(), [first.caCertPem, first.leafCertPem, first.leafKeyPem]);
});

// Row be9d3488 (2026-11-20 12:01 familiar): a client host holds the CA copied from the proxy's host. `teamclaude env
// --mitm` there minted a new chain over it, and every claude started afterwards trusted a CA the proxy does not
// present. Only a config dir with no chain file at all gets a first chain: every other shape is refused and all
// three files stay byte-equal (the lead's rulings on rounds 1 and 2).
test('every chain state but an empty dir is refused, and all three files stay byte-equal', async () => {
  const { writeFile, rm, chmod } = await import('node:fs/promises');
  const dir = join(caCertPath(), '..');
  const at = (/** @type {string} */ n) => join(dir, n);
  const hosts = ['api.anthropic.com', TEST_HOST];
  const own = generateCertChain(hosts);
  const other = generateCertChain(hosts);
  const CA = /copied from another host/;
  const STALE = /a leaf is here/;
  /** @type {Record<string, { make: () => Promise<void>, lock?: () => Promise<void>, error: RegExp }>} */
  const shapes = {
    'the CA alone (a client host)': { make: async () => { await rm(at('teamclaude-leaf.pem')); await rm(at('teamclaude-leaf.key')); }, error: CA },
    'a leaf cert with no key': { make: async () => { await rm(at('teamclaude-leaf.key')); }, error: CA },
    'a leaf key with no cert': { make: async () => { await rm(at('teamclaude-leaf.pem')); }, error: CA },
    'an empty key': { make: async () => { await writeFile(at('teamclaude-leaf.key'), ''); }, error: CA },
    'a key that is not the leaf\'s pair': { make: async () => { await writeFile(at('teamclaude-leaf.key'), other.leafKeyPem); }, error: CA },
    'a pair another CA signed': {
      make: async () => { await writeFile(at('teamclaude-leaf.pem'), other.leafCertPem); await writeFile(at('teamclaude-leaf.key'), other.leafKeyPem); },
      error: CA,
    },
    'no CA, a stale leaf cert': { make: async () => { await rm(at('teamclaude-ca.pem')); await rm(at('teamclaude-leaf.key')); }, error: STALE },
    'no CA, a stale leaf key': { make: async () => { await rm(at('teamclaude-ca.pem')); await rm(at('teamclaude-leaf.pem')); }, error: STALE },
    'no CA, a stale leaf pair': { make: async () => { await rm(at('teamclaude-ca.pem')); }, error: STALE },
  };
  // an unreadable key, and an unreadable CA, only mean something where permissions bind (not as root)
  if (process.getuid?.() !== 0) {
    shapes['an unreadable key'] = { make: async () => {}, lock: () => chmod(at('teamclaude-leaf.key'), 0o000), error: CA };
    shapes['an unreadable CA, no leaf'] = {
      make: async () => { await rm(at('teamclaude-leaf.pem')); await rm(at('teamclaude-leaf.key')); },
      lock: () => chmod(at('teamclaude-ca.pem'), 0o000), error: CA,
    };
  }
  for (const [shape, { make, lock, error }] of Object.entries(shapes)) {
    await clearChain();
    await storeChain(own);
    await make();
    const before = await stored();   // all three, read before any lock
    if (lock) await lock();
    try {
      await assert.rejects(ensureCerts('api.anthropic.com'), error, `${shape}: minted`);
    } finally {
      await Promise.all(['teamclaude-ca.pem', 'teamclaude-leaf.key'].map((n) => chmod(at(n), 0o600).catch(() => {})));
    }
    assert.deepEqual(await stored(), before, `${shape}: a chain file changed`);
  }
});

// What the proxy serves (row be9d3488, the lead's ruling A): the generation the pointer names, never the three names.
async function served() {
  const { readFile } = await import('node:fs/promises');
  const dir = join(caCertPath(), '..');
  const gen = await readFile(join(dir, 'teamclaude-mitm.current'), 'utf8').then((s) => s.trim(), () => null);
  if (!gen) return [null, null, null];
  return Promise.all(['teamclaude-ca.pem', 'teamclaude-leaf.pem', 'teamclaude-leaf.key'].map((n) => readFile(join(dir, gen, n), 'utf8').catch(() => null)));
}

test('the proxy serves the generation, whatever the three exported names hold, and rewrites them from it', async () => {
  const { writeFile, rm } = await import('node:fs/promises');
  const dir = join(caCertPath(), '..');
  const other = generateCertChain(['api.anthropic.com', TEST_HOST]);
  await clearChain();
  const first = await ensureCerts('api.anthropic.com');
  const set = [first.caCertPem, first.leafCertPem, first.leafKeyPem];
  assert.deepEqual(await served(), set);
  assert.deepEqual(await stored(), set, 'the copies are not the served set');
  const breaks = {
    'mixed: another chain\'s leaf pair': async () => {
      await writeFile(join(dir, 'teamclaude-leaf.pem'), other.leafCertPem); await writeFile(join(dir, 'teamclaude-leaf.key'), other.leafKeyPem);
    },
    'mixed: another CA': async () => { await writeFile(join(dir, 'teamclaude-ca.pem'), other.caCertPem); },
    'missing: all three': async () => { for (const n of ['teamclaude-ca.pem', 'teamclaude-leaf.pem', 'teamclaude-leaf.key']) await rm(join(dir, n)); },
    'missing: the key': async () => { await rm(join(dir, 'teamclaude-leaf.key')); },
  };
  for (const [shape, make] of Object.entries(breaks)) {
    await make();
    const r = await ensureCerts('api.anthropic.com');
    assert.deepEqual([r.caCertPem, r.leafCertPem, r.leafKeyPem], set, `${shape}: the proxy did not serve its generation`);
    assert.deepEqual(await served(), set, `${shape}: the generation changed`);
    assert.deepEqual(await stored(), set, `${shape}: the copies were not rewritten from the generation`);
  }
});

test('an older layout\'s usable chain in the three names is adopted as the first generation, as it is', async () => {
  await clearChain();
  const old = generateCertChain(['api.anthropic.com', TEST_HOST]);
  await storeChain(old);
  const r = await ensureCerts('api.anthropic.com');
  const set = [old.caCertPem, old.leafCertPem, old.leafKeyPem];
  assert.deepEqual([r.caCertPem, r.leafCertPem, r.leafKeyPem], set, 'adopting minted a new chain');
  assert.deepEqual(await served(), set);
  assert.deepEqual(await stored(), set);
});

// The lead's rulings on rounds 2 and 3: the set the proxy serves is published by ONE rename (the pointer), and the
// copies after it. The publish is cut at each of its renames in turn, from a fresh dir, from an older layout's plain
// files due for renewal, and from a published chain due for renewal. After each cut the proxy serves the old set or
// nothing, never a mix; the next load serves a whole chain and rewrites the copies to equal it.
test('a publish cut at any rename leaves the served set old or nothing, and the next load completes it', async () => {
  const { rename, readdir, writeFile } = await import('node:fs/promises');
  const dir = join(caCertPath(), '..');
  const hosts = ['api.anthropic.com', TEST_HOST];
  // The start states are built from chains made once here, not once per cut: a cut's cost is the publishes it
  // makes, and every iteration still starts from the same state on disk (timing margin, rows 7afa7dc9/f6a560e6).
  const plainShort = generateCertChain(hosts, { leafDays: 5 });
  const made = generateCertChain(hosts);
  const published = { caCertPem: made.caCertPem, leafCertPem: made.leafCertPem, leafKeyPem: String(made.leafKeyPem) };
  const short = generateCertChain(hosts, { leafDays: 5 });
  const starts = {
    'a fresh dir': async () => {},
    'plain files due for renewal': async () => { await storeChain(plainShort); },
    'a published chain due for renewal': async () => {
      await _publishChain(published);
      const gen = (await readFile(join(dir, 'teamclaude-mitm.current'), 'utf8')).trim();
      for (const [n, body] of [['teamclaude-ca.pem', short.caCertPem], ['teamclaude-leaf.pem', short.leafCertPem], ['teamclaude-leaf.key', short.leafKeyPem]]) {
        await writeFile(join(dir, gen, n), body); await writeFile(join(dir, n), body);
      }
    },
  };
  const { readFile } = await import('node:fs/promises');
  for (const [start, setup] of Object.entries(starts)) {
    let renames = 0;
    for (let k = 0; ; k++) {
      await clearChain();
      await setup();
      // the set served before: the generation, or with no pointer the names (the older layout)
      const servedBefore = (await served()).every((x) => x === null) ? await stored() : await served();
      let n = 0;
      _setChainRename((a, b) => { if (n++ === k) throw new Error('cut'); renameSync(a, b); });
      let cut = false;
      try {
        await ensureCerts('api.anthropic.com');
      } catch (/** @type {any} */ e) {
        if (e.message !== 'cut') throw e;
        cut = true;
      } finally { _setChainRename(null); }
      if (!cut) { renames = k; break; }
      const now = await served();
      const nowOrNames = now.every((x) => x === null) ? await stored() : now;
      const whole = now.every((x) => x !== null) && keyMatchesCert(/** @type {string} */ (now[1]), /** @type {string} */ (now[2])) && chainShortfall(/** @type {string} */ (now[0]), /** @type {string} */ (now[1]), hosts).signed;
      assert.ok(nowOrNames.every((x) => x === null) || JSON.stringify(nowOrNames) === JSON.stringify(servedBefore) || whole,
        `${start}, cut at rename ${k + 1}: the served set is mixed`);
      assert.deepEqual((await readdir(dir)).filter((f) => f.includes('.tmp')), [], `${start}, cut at rename ${k + 1}: a temp file left`);
      const next = await ensureCerts('api.anthropic.com');
      assert.equal(leafCovers(next.caCertPem, next.leafCertPem, hosts), true);
      const set = [next.caCertPem, next.leafCertPem, next.leafKeyPem];
      assert.deepEqual(await served(), set, `${start}, after a cut at ${k + 1}: the next load is not whole`);
      assert.deepEqual(await stored(), set, `${start}, after a cut at ${k + 1}: the copies do not equal the served set`);
    }
    assert.ok(renames >= 1, `${start}: the publish made no rename to cut`);
  }
});

// The lead's round 3 ruling (1), round 4 finding 2: each step durable before the next, asserted as the WHOLE sequence
// of a publish (every write's start, fsync and rename, and every directory fsync), not as pairwise counts. A barrier
// moved, dropped or doubled, or a write begun early, changes the sequence.
test('a publish is durable in order: the whole write, fsync and rename sequence, generation, switch, copies', async () => {
  const { rename, readFile } = await import('node:fs/promises');
  const dir = join(caCertPath(), '..');
  const ptr = join(dir, 'teamclaude-mitm.current');
  await clearChain();
  /** @type {string[]} */
  const log = [];
  _setChainTrace((op, p) => { log.push(`${op} ${p}`); });
  _setChainRename((a, b) => { log.push(`rename ${b}`); renameSync(a, b); });
  _setChainFsync(async (fh, p) => { log.push(`fsync ${p}`); return fh.sync(); });
  try { await ensureCerts('api.anthropic.com'); } finally { _setChainTrace(null); _setChainRename(null); _setChainFsync(null); }
  const gen = (await readFile(ptr, 'utf8')).trim();
  const short = log.map((l) => l.split(dir).join('.').split(gen).join('G').replace(/\.tmp\d+\.[0-9a-f]+$/, '.tmp'));
  const file = (/** @type {string} */ p) => [`write ${p}`, `fsync ${p}.tmp`, `rename ${p}`];
  assert.deepEqual(short, [
    ...file('./G/teamclaude-leaf.key'), ...file('./G/teamclaude-leaf.pem'), ...file('./G/teamclaude-ca.pem'),
    'fsync ./G', 'fsync .',                                   // the generation whole on disk before the switch
    ...file('./teamclaude-mitm.current'),                     // the switch
    'fsync .',                                                // the switch on disk before any copy is begun
    ...file('./teamclaude-leaf.key'), ...file('./teamclaude-leaf.pem'), ...file('./teamclaude-ca.pem'),
    'fsync .',
  ]);
});

const nextChain = () => {
  const c = generateCertChain(['api.anthropic.com', TEST_HOST]);
  return { caCertPem: c.caCertPem, leafCertPem: c.leafCertPem, leafKeyPem: String(c.leafKeyPem) };
};
/** The chain's files as bytes: the copies, the pointer and every generation's set. */
async function chainSnapshot() {
  const { readdir, readFile } = await import('node:fs/promises');
  const dir = join(caCertPath(), '..');
  /** @type {Record<string, string>} */
  const snap = {};
  for (const e of (await readdir(dir)).sort()) {
    if (/^teamclaude-(ca\.pem|leaf\.pem|leaf\.key)$|^teamclaude-mitm\.current$/.test(e)) snap[e] = await readFile(join(dir, e), 'utf8');
    if (e.startsWith('teamclaude-mitm.g-')) for (const f of (await readdir(join(dir, e))).sort()) snap[`${e}/${f}`] = await readFile(join(dir, e, f), 'utf8');
  }
  return snap;
}

// The lead's round 6 ruling: with no usable flock(1) the chain is never published, completed or pruned. Absent, and a
// flock that is not util-linux's (BusyBox's refuses -w and -E), each refuse a mint on an empty dir, a load that would
// complete a cut publish and prune, and a rotation step's live write; nothing on disk changes.
test('with no usable flock(1) nothing is published, completed or pruned', async () => {
  const { writeFile, chmod, rm, mkdir } = await import('node:fs/promises');
  const bin = await tmpDir('tc-noflock-');
  try {
    const busybox = join(bin, 'flock');
    await writeFile(busybox, '#!/bin/sh\necho "flock: unrecognized option: E" >&2\nexit 1\n');
    await chmod(busybox, 0o755);
    for (const [what, path] of [['absent', join(bin, 'no-such-flock')], ['not util-linux', busybox]]) {
      await clearChain();
      _setFlockBin(path);
      try { await assert.rejects(ensureCerts('api.anthropic.com'), /no usable flock/, `${what}: an empty dir was minted into`); } finally { _setFlockBin(null); }
      assert.deepEqual(await chainSnapshot(), {}, `${what}: the mint wrote files`);
      // a served chain whose copies a cut publish left stale, and a third generation: a load would complete and prune
      await ensureCerts('api.anthropic.com');
      const dir = join(caCertPath(), '..');
      await writeFile(join(dir, 'teamclaude-ca.pem'), 'stale copy');
      await mkdir(join(dir, 'teamclaude-mitm.g-0-000000000000'));
      await mkdir(join(dir, 'teamclaude-mitm.g-1-000000000000'));
      const before = await chainSnapshot();
      _setFlockBin(path);
      try {
        await assert.rejects(ensureCerts('api.anthropic.com'), /no usable flock/, `${what}: a load ran without the lock`);
        await assert.rejects(_publishChain(nextChain()), /no usable flock/, `${what}: a publish ran without the lock`);
      } finally { _setFlockBin(null); }
      assert.deepEqual(await chainSnapshot(), before, `${what}: the chain changed without the lock`);
    }
  } finally { _setFlockBin(null); await rm(bin, { recursive: true, force: true }); }
});

// flock(2) needs only a readable descriptor, so the lock file is this user's alone: a lock file left world-readable is
// narrowed to 0600 before it is used, and one that is a link is refused with the chain untouched.
test('the lock file is 0600 and never followed through a link', async () => {
  const { writeFile, chmod, stat, symlink, rm } = await import('node:fs/promises');
  await clearChain();
  const lock = join(caCertPath(), '..', 'teamclaude-mitm.lock');
  await writeFile(lock, '');
  await chmod(lock, 0o644);
  await ensureCerts('api.anthropic.com');
  assert.equal((await stat(lock)).mode & 0o777, 0o600, 'a world-readable lock file was used as it was');
  const before = await chainSnapshot();
  const elsewhere = await tmpDir('tc-lock-link-');
  try {
    await rm(lock);
    await symlink(join(elsewhere, 'target'), lock);
    await assert.rejects(_publishChain(nextChain()), /cannot be opened as a plain file/);
    assert.deepEqual(await chainSnapshot(), before, 'the chain changed under a linked lock file');
  } finally { await rm(lock, { force: true }); await rm(elsewhere, { recursive: true, force: true }); }
});

// The lead's round 7 ruling (1) and (3): the flock holder (not the publisher) SIGKILLed mid-publish, after the lock was
// won and before the switch. A second process then wins the lock and publishes its own chain while the first is still
// paused; when the first resumes it must abort before any further write: its chain is never served, the second's is
// served whole with the copies equal, and everything that existed before is byte-identical apart from the second's set.
test('a flock holder killed mid-publish aborts that publish before any further write, even after another has published', async () => {
  const { readFile, readdir } = await import('node:fs/promises');
  await clearChain();
  const first = await ensureCerts('api.anthropic.com');
  const dir = join(caCertPath(), '..');
  const gensBefore = (await readdir(dir)).filter((e) => e.startsWith('teamclaude-mitm.g-'));
  const mitm = JSON.stringify(new URL('../src/mitm.js', import.meta.url).href);
  const x509 = JSON.stringify(new URL('../src/x509.js', import.meta.url).href);
  const other = `const { _publishChain } = await import(${mitm}); const { generateCertChain } = await import(${x509});
    const c = generateCertChain(['api.anthropic.com', 'teamclaude.test']);
    await _publishChain({ caCertPem: c.caCertPem, leafCertPem: c.leafCertPem, leafKeyPem: String(c.leafKeyPem) });
    process.stdout.write(JSON.stringify(c.caCertPem));`;
  let secondCa = '';
  let killed = false;
  /** @type {string[]} */
  const writesAfterKill = [];
  _setChainTrace((op, p) => { if (killed) writesAfterKill.push(`${op} ${p}`); });
  _setChainRename((a, b) => { if (killed) writesAfterKill.push(`rename ${b}`); renameSync(a, b); });
  _setChainFsync(async (fh) => {
    if (!killed) {
      killed = true;
      const pid = _chainLockHolderPid();
      assert.ok(pid, 'no flock holder while publishing');
      process.kill(/** @type {number} */ (pid), 'SIGKILL');
      for (let i = 0; i < 200 && !_chainLockLost(); i++) await new Promise((r) => setTimeout(r, 10));
      assert.ok(_chainLockLost(), 'the holder\'s death was not seen');
      const child = spawn(process.execPath, ['--input-type=module', '-e', other], { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = ''; let err = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { err += d; });
      const [code] = await once(child, 'exit');
      assert.equal(code, 0, `the second publisher failed: ${err.slice(0, 300)}`);
      secondCa = JSON.parse(out);
    }
    return fh.sync();
  });
  const mine = nextChain();
  try {
    await assert.rejects(_publishChain(mine), /lock was lost/);
  } finally { _setChainTrace(null); _setChainRename(null); _setChainFsync(null); }
  assert.deepEqual(writesAfterKill, [], 'the publish wrote after its lock was lost');
  const s = await served();
  assert.equal(s[0], secondCa, 'the second publisher\'s chain is not the one served');
  assert.notEqual(s[0], mine.caCertPem, 'the aborted publish\'s chain is served');
  assert.equal(keyMatchesCert(s[1], s[2]), true, 'the served set is not whole');
  assert.deepEqual(await stored(), s, 'the copies are not the served set');
  assert.notEqual(s[0], first.caCertPem);
  // what existed before is untouched by the aborted publish (the second's prune may have bounded old generations)
  const ptr = (await readFile(join(dir, 'teamclaude-mitm.current'), 'utf8')).trim();
  assert.ok(!gensBefore.includes(ptr), 'the pointer names an old generation');
});

// The lead's round 8 ruling: the check reads the holder's real state, not a flag the exit handler sets later. Each
// test kills the flock holder and waits for its death SYNCHRONOUSLY (the kernel's view, /proc), so Node has not run its
// exit handler when the publish resumes (asserted: the flag is still false). The publish must abort with no further
// write: no rename, no temp written or removed, the staged generation not removed, the served chain unchanged.
/** SIGKILL the chain lock's holder and spin (never yielding to the loop) until the kernel has it dead. */
function killHolderSync() {
  const pid = _chainLockHolderPid();
  assert.ok(pid, 'no flock holder while publishing');
  process.kill(/** @type {number} */ (pid), 'SIGKILL');
  const end = Date.now() + 5000;
  for (;;) {
    let st = null;
    try { const s = readFileSync(`/proc/${pid}/stat`, 'utf8'); st = s.slice(s.lastIndexOf(')') + 2).split(' ')[0]; } catch { return; }
    if (st === 'Z' || st === 'X') return;
    if (Date.now() > end) throw new Error(`the holder ${pid} did not die (state ${st})`);
  }
}
/** The staged generations (not the one the pointer names) and their files. */
function staged() {
  const dir = join(caCertPath(), '..');
  const cur = readFileSync(join(dir, 'teamclaude-mitm.current'), 'utf8').trim();
  return readdirSync(dir).filter((e) => e.startsWith('teamclaude-mitm.g-') && e !== cur).map((g) => [g, readdirSync(join(dir, g)).sort()]);
}

for (const where of ['at the fsync await after the temp is written', 'as the temp is about to be opened', 'on the rename\'s error path']) {
  test(`a holder dead before Node notices, ${where}: the publish aborts with no further write`, async () => {
    await clearChain();
    const first = await ensureCerts('api.anthropic.com');
    const stagedBefore = staged();
    let killed = false; let flagAtKill = null;
    /** @type {string[]} */
    const after = [];
    const kill = () => { killHolderSync(); killed = true; flagAtKill = _chainLockLost(); };
    _setChainTrace((op, p) => {
      if (killed) after.push(`${op} ${p}`);
      else if (where.startsWith('as the temp')) kill();
    });
    _setChainFsync(async (fh) => {
      if (killed) { after.push('fsync'); return; }
      if (where.startsWith('at the fsync')) { kill(); return; }   // resolves at once: a microtask, no turn of the loop
      return fh.sync();
    });
    _setChainRename((a, b) => {
      if (killed) { after.push(`rename ${b}`); renameSync(a, b); return; }
      if (where.startsWith('on the rename')) { kill(); throw new Error('cut'); }
      renameSync(a, b);
    });
    try {
      await assert.rejects(_publishChain(nextChain()), where.startsWith('on the rename') ? /cut/ : /lock was lost/);
    } finally { _setChainTrace(null); _setChainFsync(null); _setChainRename(null); }
    assert.ok(killed, 'the holder was never killed');
    assert.equal(flagAtKill, false, 'Node had already seen the exit: the gap is not exercised');
    assert.deepEqual(after, [], 'the publish wrote after its lock was lost');
    assert.deepEqual(await served(), [first.caCertPem, first.leafCertPem, first.leafKeyPem], 'the served chain changed');
    assert.deepEqual(await stored(), [first.caCertPem, first.leafCertPem, first.leafKeyPem], 'the copies changed');
    // the aborted publish's staging is left exactly as the lock's loss found it: nothing removed, nothing added
    const now = staged();
    assert.equal(now.length, stagedBefore.length + 1, 'the staged generation was removed after the lock was lost');
    const [, files] = /** @type {[string, string[]]} */ (now.find(([g]) => !stagedBefore.some(([b]) => b === g)));
    const temps = files.filter((f) => /\.tmp\d+\./.test(f));
    if (where.startsWith('as the temp')) assert.deepEqual(files, [], 'a temp was created after the lock was lost');
    else assert.equal(temps.length, 1, `the temp was removed (or another made) after the lock was lost: ${files.join(', ')}`);
  });
}

// The lead's round 7 ruling (2): the handshake has its own deadline. A flock(1) that never says it holds the lock (one
// stopped before or after acquiring it) is killed after the wait plus the grace, and the publish refused unwritten.
test('a flock(1) that never answers is killed after the handshake deadline and nothing is written', async () => {
  const { writeFile, chmod, rm } = await import('node:fs/promises');
  await clearChain();
  await ensureCerts('api.anthropic.com');
  const before = await chainSnapshot();
  const bin = await tmpDir('tc-mute-flock-');
  try {
    const mute = join(bin, 'flock');
    await writeFile(mute, `#!/bin/sh\necho $$ > ${JSON.stringify(join(bin, 'pid'))}\nexec sleep 60\n`);
    await chmod(mute, 0o755);
    _setFlockBin(mute); _setChainLockWait(200);
    const t0 = Date.now();
    try { await assert.rejects(_publishChain(nextChain()), /no word from flock/); } finally { _setFlockBin(null); _setChainLockWait(null); }
    const took = Date.now() - t0;
    assert.ok(took < 9000, `the handshake deadline took ${took} ms`);
    const { readFile } = await import('node:fs/promises');
    const pid = Number((await readFile(join(bin, 'pid'), 'utf8')).trim());
    await new Promise((r) => setTimeout(r, 100));
    assert.throws(() => process.kill(pid, 0), /ESRCH/, 'the mute flock was left running');
    assert.deepEqual(await chainSnapshot(), before, 'the chain changed without a lock');
  } finally { await rm(bin, { recursive: true, force: true }); }
});

// A live holder, here a real flock(1) on the lock file in another process, is waited for and never broken: a publisher
// fails closed after the wait and the chain is untouched; once the holder lets go the publish goes through.
test('a live holder\'s lock is never taken: the publisher fails closed, then publishes once it is free', async () => {
  await clearChain();
  const first = await ensureCerts('api.anthropic.com');
  const lock = join(caCertPath(), '..', 'teamclaude-mitm.lock');
  const holder = spawn('flock', ['-x', lock, '/bin/sh', '-c', 'echo held; read _'], { stdio: ['pipe', 'pipe', 'ignore'] });
  try {
    await new Promise((r) => holder.stdout.once('data', r));
    _setChainLockWait(400);
    try { await assert.rejects(_publishChain(nextChain()), /still held/); } finally { _setChainLockWait(null); }
    assert.deepEqual(await served(), [first.caCertPem, first.leafCertPem, first.leafKeyPem], 'the chain was published under a live holder');
  } finally { holder.stdin.end(); await once(holder, 'close'); }
  const chain = nextChain();
  await _publishChain(chain);
  assert.deepEqual(await served(), [chain.caCertPem, chain.leafCertPem, chain.leafKeyPem]);
});

// The lead's round 6 ruling: a holder killed mid-publish (SIGKILL, inside its critical section, before its switch)
// takes its lock with it. The next load wins the lock at once, serves the chain the pointer still names, completes the
// copies and bounds the generations; the killed publisher's half-written generation is never served.
test('a holder killed mid-publish frees the lock; the next load serves the old chain whole', async () => {
  await clearChain();
  const first = await ensureCerts('api.anthropic.com');
  const mitm = JSON.stringify(new URL('../src/mitm.js', import.meta.url).href);
  const x509 = JSON.stringify(new URL('../src/x509.js', import.meta.url).href);
  const script = `const { _publishChain, _setChainFsync } = await import(${mitm}); const { generateCertChain } = await import(${x509});
    const c = generateCertChain(['api.anthropic.com', 'teamclaude.test']);
    _setChainFsync(async () => { process.stdout.write('mid\\n'); await new Promise(() => {}); });
    await _publishChain({ caCertPem: c.caCertPem, leafCertPem: c.leafCertPem, leafKeyPem: String(c.leafKeyPem) });`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  child.stderr.on('data', (d) => { err += d; });
  const mid = await Promise.race([
    new Promise((r) => child.stdout.once('data', () => r(true))),
    once(child, 'exit').then(() => false),
  ]);
  assert.ok(mid, `the publisher never reached its first fsync: ${err.slice(0, 300)}`);
  child.kill('SIGKILL');
  await once(child, 'exit');
  _setChainLockWait(5000);
  /** @type {any} */
  let r;
  const t0 = Date.now();
  try { r = await ensureCerts('api.anthropic.com'); } finally { _setChainLockWait(null); }
  assert.ok(Date.now() - t0 < 4000, `the dead holder's lock was waited out (${Date.now() - t0} ms), not freed with it`);
  assert.deepEqual([r.caCertPem, r.leafCertPem, r.leafKeyPem], [first.caCertPem, first.leafCertPem, first.leafKeyPem]);
  assert.deepEqual(await served(), [first.caCertPem, first.leafCertPem, first.leafKeyPem], 'the killed publisher\'s generation is served');
  assert.deepEqual(await stored(), [first.caCertPem, first.leafCertPem, first.leafKeyPem]);
  const { readdir } = await import('node:fs/promises');
  const gens = (await readdir(join(caCertPath(), '..'))).filter((e) => e.startsWith('teamclaude-mitm.g-'));
  assert.ok(gens.length <= 2, `generations after the load: ${gens.length}`);
});

// The lead's round 3 ruling (2): two processes publishing at once, as two overlapping proxy starts or a start and a
// rotation step. Under the chain lock the pointer always ends on a whole generation, the copies equal it, and at most
// two generations remain; no lock is left behind.
test('two processes publishing at once leave the pointer on a whole generation, the copies equal, two generations at most', async () => {
  const { readFile, readdir, rm } = await import('node:fs/promises');
  const home = await tmpDir('tc-mitm-two-');
  try {
    const mitm = JSON.stringify(new URL('../src/mitm.js', import.meta.url).href);
    const x509 = JSON.stringify(new URL('../src/x509.js', import.meta.url).href);
    // Each child makes its chains first, says "ready", and publishes on "go", so both publish at the same time; each
    // fsync waits a few random ms, as a slow disk does, which is what lets unlocked publishes interleave. A child
    // makes two chains and alternates them over its 12 publishes: a mix needs chains that differ between the two
    // publishers (and between one child's consecutive publishes), not 12 fresh ones each (timing margin, row 7afa7dc9).
    const script = `const { _publishChain, _setChainFsync } = await import(${mitm}); const { generateCertChain } = await import(${x509});
      const two = Array.from({ length: 2 }, () => { const c = generateCertChain(['api.anthropic.com', 'teamclaude.test']);
        return { caCertPem: c.caCertPem, leafCertPem: c.leafCertPem, leafKeyPem: String(c.leafKeyPem) }; });
      const chains = Array.from({ length: 12 }, (_, i) => two[i % 2]);
      _setChainFsync(async (fh) => { await new Promise((r) => setTimeout(r, Math.random() * 6)); return fh.sync(); });
      process.stdout.write('ready\\n');
      await new Promise((r) => process.stdin.once('data', r));
      for (const c of chains) await _publishChain(c);`;
    const children = [0, 1].map(() => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script],
        { env: { ...process.env, TEAMCLAUDE_CONFIG: join(home, 'config.json') }, stdio: ['pipe', 'pipe', 'pipe'] });
      let err = '';
      child.stderr.on('data', (d) => { err += d; });
      const ready = new Promise((r) => child.stdout.once('data', r));
      const done = new Promise((resolve, reject) => child.on('exit', (code) => (code === 0 ? resolve(null) : reject(new Error(`a publisher exited ${code}: ${err.slice(0, 400)}`)))));
      return { child, ready, done };
    });
    await Promise.all(children.map((c) => c.ready));
    for (const c of children) c.child.stdin.end('go\n');
    await Promise.all(children.map((c) => c.done));
    const gen = (await readFile(join(home, 'teamclaude-mitm.current'), 'utf8')).trim();
    const set = await Promise.all(['teamclaude-ca.pem', 'teamclaude-leaf.pem', 'teamclaude-leaf.key'].map((n) => readFile(join(home, gen, n), 'utf8')));
    assert.equal(keyMatchesCert(set[1], set[2]), true, 'the served key is not the leaf\'s pair');
    assert.equal(chainShortfall(set[0], set[1], ['api.anthropic.com']).signed, true, 'the served leaf is not signed by its CA');
    const copies = await Promise.all(['teamclaude-ca.pem', 'teamclaude-leaf.pem', 'teamclaude-leaf.key'].map((n) => readFile(join(home, n), 'utf8')));
    assert.deepEqual(copies, set, 'the copies are not the served set');
    const entries = await readdir(home);
    const gens = entries.filter((e) => e.startsWith('teamclaude-mitm.g-'));
    assert.ok(gens.includes(gen) && gens.length <= 2, `generations: ${gens.length}`);
    assert.deepEqual(entries.filter((e) => /\.steal|\.tmp/.test(e)), [], 'a temp file was left');
  } finally { await rm(home, { recursive: true, force: true }); }
});

// The lead's round 3 ruling (3): a publish cut after its switch (pointer moved, copies not synced, no prune) is
// completed at the next load: the copies equal the served set and the generations are bounded to two.
test('publishes cut after their switch are completed at the next load, and the generations bounded', async () => {
  const { rename, readdir, readFile } = await import('node:fs/promises');
  const dir = join(caCertPath(), '..');
  const ptr = join(dir, 'teamclaude-mitm.current');
  const hosts = ['api.anthropic.com', TEST_HOST];
  await clearChain();
  await ensureCerts('api.anthropic.com');
  for (let i = 0; i < 4; i++) {
    const c = generateCertChain(hosts);
    const chain = { caCertPem: c.caCertPem, leafCertPem: c.leafCertPem, leafKeyPem: String(c.leafKeyPem) };
    _setChainRename((a, b) => { if (dirname(b) === dir && b !== ptr) throw new Error('cut'); renameSync(a, b); });
    try { await assert.rejects(_publishChain(chain), /cut/); } finally { _setChainRename(null); }
    assert.deepEqual(await served(), [chain.caCertPem, chain.leafCertPem, chain.leafKeyPem], 'the switch did not happen before the cut');
    assert.notDeepEqual(await stored(), await served(), 'the copies were synced despite the cut');
  }
  const before = (await readdir(dir)).filter((e) => e.startsWith('teamclaude-mitm.g-'));
  assert.ok(before.length >= 3, `the cut publishes left ${before.length} generations`);
  const r = await ensureCerts('api.anthropic.com');
  assert.deepEqual(await stored(), [r.caCertPem, r.leafCertPem, r.leafKeyPem], 'the copies were not completed');
  assert.deepEqual(await served(), [r.caCertPem, r.leafCertPem, r.leafKeyPem]);
  const gens = (await readdir(dir)).filter((e) => e.startsWith('teamclaude-mitm.g-'));
  const cur = (await readFile(ptr, 'utf8')).trim();
  assert.ok(gens.includes(cur) && gens.length <= 2, `generations after the load: ${gens.length}`);
});

// The lead's round 3 ruling (2): prune never removes the generation the pointer names, even when a generation that
// sorts newer is on disk (a staged one a crash left, or one written by hand). It keeps the current and the newest other.
test('a load keeps the generation the pointer names, even with a newer one on disk', async () => {
  const { mkdir, writeFile, readdir, readFile } = await import('node:fs/promises');
  const dir = join(caCertPath(), '..');
  await clearChain();
  const first = await ensureCerts('api.anthropic.com');
  const cur = (await readFile(join(dir, 'teamclaude-mitm.current'), 'utf8')).trim();
  const newer = 'teamclaude-mitm.g-zzzzzzzz-000000000000';   // sorts after every real generation name
  await mkdir(join(dir, newer));
  await writeFile(join(dir, newer, 'teamclaude-ca.pem'), 'not a chain');
  const r = await ensureCerts('api.anthropic.com');
  assert.deepEqual([r.caCertPem, r.leafCertPem, r.leafKeyPem], [first.caCertPem, first.leafCertPem, first.leafKeyPem]);
  const gens = (await readdir(dir)).filter((e) => e.startsWith('teamclaude-mitm.g-')).sort();
  assert.deepEqual(gens, [cur, newer].sort(), 'prune removed the generation the pointer names, or kept more than two');
  assert.deepEqual(await served(), [first.caCertPem, first.leafCertPem, first.leafKeyPem]);
});
