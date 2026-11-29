import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import tls from 'node:tls';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { X509Certificate } from 'node:crypto';

// Point cert storage at a temp dir before importing modules that read the path.
const TMP = mkdtempSync(join(tmpdir(), 'tc-mitm-'));
process.env.TEAMCLAUDE_CONFIG = join(TMP, 'config.json');

const { ensureCerts, clientCa, _setChainRename, _setChainFsync, _setChainTrace, _setChainLockWait, _processIdentity, _chainLock, _publishChain, caCertPath, TEST_HOST, leafCovers, chainShortfall, keyMatchesCert, parseConnectAuthority } = await import('../src/mitm.js');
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
  const starts = {
    'a fresh dir': async () => {},
    'plain files due for renewal': async () => { await storeChain(generateCertChain(hosts, { leafDays: 5 })); },
    'a published chain due for renewal': async () => {
      await ensureCerts('api.anthropic.com');
      const short = generateCertChain(hosts, { leafDays: 5 });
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
      _setChainRename(async (a, b) => { if (n++ === k) throw new Error('cut'); return rename(a, b); });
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
  _setChainRename(async (a, b) => { log.push(`rename ${b}`); return rename(a, b); });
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

// The chain lock's entries (teamclaude-mitm.lock.d/1, 2, …): the highest is the lock's state.
async function lockState() {
  const { readdir, readFile } = await import('node:fs/promises');
  const d = _chainLock.dir();
  const names = await readdir(d).catch(() => /** @type {string[]} */ ([]));
  const nums = names.filter((e) => /^[1-9]\d*$/.test(e)).map(Number).sort((a, b) => b - a);
  const top = nums[0] ?? 0;
  const body = top ? JSON.parse(await readFile(join(d, String(top)), 'utf8')) : null;
  return { d, nums, top, body, temps: names.filter((e) => e.startsWith('tmp.')) };
}
/** Plant entry n as `body`, its file age `ageMs` old. @param {number} n @param {object} body @param {number} [ageMs] */
async function plantEntry(n, body, ageMs = 0) {
  const { mkdir, writeFile, utimes } = await import('node:fs/promises');
  const d = _chainLock.dir();
  await mkdir(d, { recursive: true });
  await writeFile(join(d, String(n)), JSON.stringify(body));
  if (ageMs) { const t = (Date.now() - ageMs) / 1000; await utimes(join(d, String(n)), t, t); }
}
const nextChain = () => {
  const c = generateCertChain(['api.anthropic.com', TEST_HOST]);
  return { caCertPem: c.caCertPem, leafCertPem: c.leafCertPem, leafKeyPem: String(c.leafKeyPem) };
};

// The lead's round 4 condition: the stale rule never takes a LIVE holder's lock. A real other process holds it (its
// pid and identity recorded, as a claim writes them) with its time and file age ten minutes old, past the age rule.
// A publisher must wait and fail closed, leaving the lock and the chain untouched.
test('a live holder\'s lock is never taken, however old: the publisher fails closed', async () => {
  await clearChain();
  const first = await ensureCerts('api.anthropic.com');
  const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  try {
    const pid = /** @type {number} */ (holder.pid);
    const id = await _processIdentity(pid);
    assert.ok(id, 'this host cannot read a process identity (no /proc); the live-holder rule is unverifiable here');
    const before = await lockState();
    const n = before.top + 1;
    const body = { kind: 'held', pid, id, at: Date.now() - 10 * 60_000, tok: 'live-holder' };
    await plantEntry(n, body, 10 * 60_000);
    _setChainLockWait(400);
    try { await assert.rejects(_publishChain(nextChain()), /still held/); } finally { _setChainLockWait(null); }
    const after = await lockState();
    assert.equal(after.top, n, 'an entry was claimed past the live holder');
    assert.deepEqual(after.body, body, 'the live holder\'s entry was changed');
    assert.deepEqual(await served(), [first.caCertPem, first.leafCertPem, first.leafKeyPem], 'the chain was published under a live holder');
  } finally { holder.kill(); }
});

// An entry whose pid is alive but is another process (the pid was reused: the identity differs) is stale and taken at
// once, as is one whose pid is dead; after the publish the lock is free and no temp is left.
test('a lock held by a reused pid or a dead pid is taken at once', async () => {
  await clearChain();
  await ensureCerts('api.anthropic.com');
  const live = await _processIdentity(process.pid);
  assert.ok(live, 'this host cannot read a process identity (no /proc)');
  const dead = spawn(process.execPath, ['-e', '0'], { stdio: 'ignore' });
  await once(dead, 'exit');
  for (const [what, held] of /** @type {Array<[string, object]>} */ ([
    ['reused pid', { kind: 'held', pid: process.pid, id: `${live.split(':')[0]}:1`, at: Date.now(), tok: 'reused' }],
    ['dead pid', { kind: 'held', pid: dead.pid, id: null, at: Date.now(), tok: 'dead' }],
  ])) {
    const n = (await lockState()).top + 1;
    await plantEntry(n, held);
    const chain = nextChain();
    _setChainLockWait(2000);
    try { await _publishChain(chain); } finally { _setChainLockWait(null); }
    assert.deepEqual(await served(), [chain.caCertPem, chain.leafCertPem, chain.leafKeyPem], `${what}: not published`);
    const s = await lockState();
    assert.equal(s.top, n + 2, `${what}: the claim and release are not the next two entries`);
    assert.equal(s.body.kind, 'free', `${what}: the lock was left held`);
    assert.deepEqual(s.temps, [], `${what}: a temp was left`);
  }
});

// The lead's round 5 ruling: two breakers, and a breaker racing a successor. Eight takers judge the same stale entry at
// once: exactly one creates the next entry. A taker that judged the stale entry before the successor won (a stale view)
// then fails to claim, and the successor's entry is untouched; so does one whose view is older than a cleanup.
test('of eight takers breaking one stale entry exactly one wins; a breaker with a stale view takes nothing', async () => {
  await clearChain();
  await ensureCerts('api.anthropic.com');
  const dead = spawn(process.execPath, ['-e', '0'], { stdio: 'ignore' });
  await once(dead, 'exit');
  const n = (await lockState()).top + 1;
  await plantEntry(n, { kind: 'held', pid: dead.pid, id: null, at: Date.now(), tok: 'dead' });
  const d = _chainLock.dir();
  const got = await Promise.all(Array.from({ length: 8 }, () => _chainLock.tryOnce(d)));
  const winners = got.filter(Boolean);
  assert.equal(winners.length, 1, `${winners.length} takers won one stale entry`);
  const won = /** @type {{ n: number, tok: string }} */ (winners[0]);
  let s = await lockState();
  assert.equal(s.top, n + 1);
  assert.equal(s.body.tok, won.tok, 'the highest entry is not the winner\'s');
  const successor = s.body;
  // a breaker that judged entry n stale before the successor won now claims after it: nothing
  assert.equal(await _chainLock.claimAfter(d, n), null, 'a breaker with a stale view took the lock');
  // and one whose view predates the successor's cleanup (entry n is gone, so n can be recreated): nothing either
  assert.equal(await _chainLock.claimAfter(d, n - 1), null, 'a breaker with a view older than a cleanup took the lock');
  s = await lockState();
  assert.equal(s.top, n + 1);
  assert.deepEqual(s.body, successor, 'the successor\'s entry was changed');
  assert.ok(!s.nums.includes(n), 'the stale-view breaker left its losing entry');
  await _chainLock.release(d, won.n);
  assert.equal((await lockState()).body.kind, 'free');
});

// The lead's round 5 ruling: a late release after a break. A holder whose identity cannot be read (as on macOS) and
// whose entry aged past the rule is broken and its lock taken; its late release must not free or touch the successor's.
test('a late release by a broken holder leaves its successor holding the lock', async () => {
  await clearChain();
  await ensureCerts('api.anthropic.com');
  const n = (await lockState()).top + 1;
  await plantEntry(n, { kind: 'held', pid: process.pid, id: null, at: Date.now() - 10 * 60_000, tok: 'old' }, 10 * 60_000);
  const d = _chainLock.dir();
  const b = await _chainLock.tryOnce(d);
  assert.ok(b && b.n === n + 1, 'the aged unverifiable entry was not broken');
  const successor = (await lockState()).body;
  await _chainLock.release(d, n);                       // the broken holder finishes late
  const s = await lockState();
  assert.equal(s.top, n + 1, 'the late release freed the lock over its successor');
  assert.deepEqual(s.body, successor, 'the late release changed the successor\'s entry');
  _setChainLockWait(300);
  try { await assert.rejects(_publishChain(nextChain()), /still held/, 'a publisher took the successor\'s lock'); } finally { _setChainLockWait(null); }
  await _chainLock.release(d, b.n);
  assert.equal((await lockState()).body.kind, 'free');
});

// The lead's round 3 ruling (2): two processes publishing at once, as two overlapping proxy starts or a start and a
// rotation step. Under the chain lock the pointer always ends on a whole generation, the copies equal it, and at most
// two generations remain; no lock is left behind.
test('two processes publishing at once leave the pointer on a whole generation, the copies equal, two generations at most', async () => {
  const { mkdtemp, readFile, readdir, rm } = await import('node:fs/promises');
  const home = await mkdtemp(join(tmpdir(), 'tc-mitm-two-'));
  try {
    const mitm = JSON.stringify(new URL('../src/mitm.js', import.meta.url).href);
    const x509 = JSON.stringify(new URL('../src/x509.js', import.meta.url).href);
    // Each child makes its chains first, says "ready", and publishes them all on "go", so both publish at the same
    // time; each fsync waits a few random ms, as a slow disk does, which is what lets unlocked publishes interleave.
    const script = `const { _publishChain, _setChainFsync } = await import(${mitm}); const { generateCertChain } = await import(${x509});
      const chains = Array.from({ length: 12 }, () => { const c = generateCertChain(['api.anthropic.com', 'teamclaude.test']);
        return { caCertPem: c.caCertPem, leafCertPem: c.leafCertPem, leafKeyPem: String(c.leafKeyPem) }; });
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
    // both start against a stale lock, a dead holder's entry: both break it at once, and one must win
    const { mkdir, writeFile } = await import('node:fs/promises');
    const dead = spawn(process.execPath, ['-e', '0'], { stdio: 'ignore' });
    await once(dead, 'exit');
    await mkdir(join(home, 'teamclaude-mitm.lock.d'), { recursive: true });
    await writeFile(join(home, 'teamclaude-mitm.lock.d', '5'), JSON.stringify({ kind: 'held', pid: dead.pid, id: null, at: Date.now(), tok: 'dead' }));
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
    const lockNames = await readdir(join(home, 'teamclaude-mitm.lock.d'));
    const top = Math.max(...lockNames.filter((e) => /^\d+$/.test(e)).map(Number));
    assert.equal(top, 5 + 2 * 24, 'the 24 publishes did not each claim and release exactly one entry after the stale one');
    assert.equal(JSON.parse(await readFile(join(home, 'teamclaude-mitm.lock.d', String(top)), 'utf8')).kind, 'free', 'the lock was left held');
    assert.deepEqual(lockNames.filter((e) => e.startsWith('tmp.')), [], 'a lock temp was left');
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
    _setChainRename(async (a, b) => { if (dirname(b) === dir && b !== ptr) throw new Error('cut'); return rename(a, b); });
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
