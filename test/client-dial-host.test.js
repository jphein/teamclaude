// Security scan 12-11 F13, client side: the commands that reach the proxy from another process on this machine
// (env, run, status, switch, seat, resets, reload, attach, dashboard) send the proxy key, or Claude Code's own login,
// to where the configured proxy binds. Never a bare 127.0.0.1 the proxy may not hold, and never `localhost`, which can
// resolve to a loopback family the proxy does not hold: a local user squatting the port there would get the key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, readFile, stat, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { clientDialHost, resolveClientDialHost, listenRecordPath, writeListenRecord, readListenRecord } from '../src/bind-host.js';
import { buildClaudeEnvLines, clearSelfProxyEnvLines, otherProxyInEnv } from '../src/claude-env.js';
import { RemoteControl } from '../src/tui-remote.js';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';

const cliPath = fileURLToPath(new URL('../src/index.js', import.meta.url));

test('F13 client: clientDialHost maps the configured bind to the address to dial', () => {
  for (const [bound, want] of [
    [undefined, '127.0.0.1'], ['', '127.0.0.1'], ['0.0.0.0', '127.0.0.1'], [' 0.0.0.0 ', '127.0.0.1'],
    ['::', '::1'], ['[::]', '::1'], ['localhost', 'localhost'],
    ['127.0.0.1', '127.0.0.1'], ['10.0.6.145', '10.0.6.145'], ['::1', '::1'], ['[::1]', '::1'],
    ['fd7a:115c:a1e0::1', 'fd7a:115c:a1e0::1'], ['proxy.lan', 'proxy.lan'],
  ]) {
    assert.equal(clientDialHost(bound), want, String(bound));
  }
});

test('F13 client: a name is dialled by number: the server\'s record first, else its first address; unresolvable is refused', async () => {
  const asked = [];
  const lookup = (answer) => async (h) => { asked.push(h); if (answer instanceof Error) throw answer; return { address: answer }; };
  assert.equal(await resolveClientDialHost('localhost', { lookup: lookup('::1') }), '::1');
  assert.equal(await resolveClientDialHost('proxy.lan', { lookup: lookup('10.0.6.145') }), '10.0.6.145');
  assert.equal(await resolveClientDialHost('weird.lan', { lookup: lookup('0.0.0.0') }), '127.0.0.1');
  await assert.rejects(resolveClientDialHost('gone.lan', { lookup: lookup(new Error('ENOTFOUND')) }), /does not resolve/);
  // The running server's record of its socket wins over whatever the name answers now.
  asked.length = 0;
  assert.equal(await resolveClientDialHost('proxy.lan', { lookup: lookup('10.0.6.99'), record: { address: '10.0.6.145' } }), '10.0.6.145');
  assert.equal(await resolveClientDialHost('localhost', { lookup: lookup('127.0.0.1'), record: { address: '::' } }), '::1');
  assert.deepEqual(asked, [], 'a recorded name is not looked up');
  for (const bound of ['10.0.6.145', '::', '0.0.0.0', undefined]) {
    await resolveClientDialHost(bound, { lookup: lookup('192.0.2.1'), record: { address: '192.0.2.2' } });
  }
  assert.deepEqual(asked, [], 'an address is never looked up');
  assert.equal(await resolveClientDialHost('10.0.6.145', { record: { address: '192.0.2.2' } }), '10.0.6.145', 'an address bind ignores the record');
});

test('F13 client: the listen record is read only for its port and while its process lives', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-f13-rec-'));
  const file = listenRecordPath(join(dir, 'config.json'));
  assert.equal(file, join(dir, 'teamclaude-listen.json'));
  assert.equal(readListenRecord(file, 3456), null, 'no record');
  writeListenRecord(file, { port: 3456, address: '127.0.0.2' });
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(readListenRecord(file, 3456), { address: '127.0.0.2' });
  assert.deepEqual(readListenRecord(file, '3456'), { address: '127.0.0.2' });
  assert.equal(readListenRecord(file, 3457), null, 'another port');
  for (const rec of [{ pid: 2 ** 22 + 12345, port: 3456, address: '127.0.0.2' }, { pid: process.pid, port: 3456, address: 'localhost' }, { pid: 'x', port: 3456, address: '127.0.0.2' }]) {
    await writeFile(file, JSON.stringify(rec));
    assert.equal(readListenRecord(file, 3456), null, JSON.stringify(rec));
  }
  await writeFile(file, '{not json');
  assert.equal(readListenRecord(file, 3456), null);
});

test('F13 client: env lines put the key and the pin on the dialled host, IPv6 in brackets', () => {
  const mitm = (host) => buildClaudeEnvLines({ port: 8080, account: 'work', proxyApiKey: 'k', host });
  assert.ok(mitm('127.0.0.2').includes('export HTTPS_PROXY=http://work:k@127.0.0.2:8080'));
  assert.ok(mitm('::1').includes('export HTTPS_PROXY=http://work:k@[::1]:8080'));
  assert.ok(mitm(undefined).includes('export HTTPS_PROXY=http://work:k@127.0.0.1:8080'));
  assert.deepEqual(buildClaudeEnvLines({ port: 8080, useMitm: false, host: '10.0.6.145', account: 'work' }),
    ['export ANTHROPIC_BASE_URL=http://10.0.6.145:8080/tc-acct/work', 'unset TC_ACCT']);
  assert.deepEqual(buildClaudeEnvLines({ port: 8080, useMitm: false, host: '::1' }), ['export ANTHROPIC_BASE_URL=http://[::1]:8080']);
  // Never localhost: it can resolve to the family the proxy does not hold.
  for (const host of [undefined, '127.0.0.1']) {
    assert.doesNotMatch(buildClaudeEnvLines({ port: 8080, useMitm: false, host }).join('\n'), /localhost/);
  }
});

test('F13 client: base-URL mode clears a MITM eval aimed at the dialled host too', () => {
  const env = { HTTPS_PROXY: 'http://a:b@127.0.0.2:8080', https_proxy: 'http://corp.example:3128' };
  assert.deepEqual(clearSelfProxyEnvLines(8080, env, '127.0.0.2'), ['unset HTTPS_PROXY']);
  assert.deepEqual(clearSelfProxyEnvLines(8080, env), []);
});

test('F13 client: attach addresses an IPv6 proxy in brackets', async () => {
  const urls = [];
  const fetchImpl = async (url) => { urls.push(url); return new globalThis.Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } }); };
  const rc = new RemoteControl({ port: 8080, apiKey: 'k', host: '::1', fetchImpl });
  await rc.reload().catch(() => {});
  assert.equal(urls[0], 'http://[::1]:8080/teamclaude/reload');
});

/** `a` on a free port of `aHost`, then `b` on the same port of `bHost`; a port taken on `bHost` is tried again. */
async function listenPair(a, aHost, b, bHost) {
  for (let i = 0; ; i++) {
    const port = await listenOn(a, 0, aHost);
    try { await listenOn(b, port, bHost); return port; } catch (err) {
      await new Promise(r => a.close(r));
      if (i >= 9) throw err;
    }
  }
}

function listenOn(server, port, host, ipv6Only = false) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ port, host, ipv6Only }, () => { server.off('error', reject); resolve(server.address().port); });
  });
}

function runCli(configPath, cliArgs, extraEnv = {}) {
  const env = { ...process.env, TEAMCLAUDE_CONFIG: configPath, ...extraEnv };
  delete env.TEAMCLAUDE_HOST;
  if (extraEnv.TEAMCLAUDE_HOST) env.TEAMCLAUDE_HOST = extraEnv.TEAMCLAUDE_HOST;
  const child = spawn(process.execPath, [cliPath, ...cliArgs], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', c => { stdout += c; });
  child.stderr.on('data', c => { stderr += c; });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('CLI did not exit')); }, 15_000);
    child.on('error', err => { clearTimeout(timer); reject(err); });
    child.on('exit', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

test('F13 client: with the proxy bound to one address, a squatter on 127.0.0.1 of its port never sees the key', async () => {
  const seen = { proxy: [], squatter: [] };
  const answer = (into) => (req, res) => {
    into.push(`${req.method} ${req.url.split('?')[0]} ${req.headers['x-api-key'] ?? '-'}`);
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ accounts: [], seats: [], ok: true }));
  };
  const proxy = http.createServer(answer(seen.proxy));
  const squatter = http.createServer(answer(seen.squatter));
  const port = await listenPair(proxy, '127.0.0.2', squatter, '127.0.0.1');
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-f13-client-'));
  const configPath = join(dir, 'config.json');
  await writeFile(configPath, JSON.stringify({
    proxy: { port, host: '127.0.0.2', apiKey: 'tc-test' }, upstream: 'https://api.anthropic.com',
    upstreamProxy: false, switchThreshold: 0.98, accounts: [{ name: 'alice@example.com', type: 'apikey', apiKey: 'k1' }],
  }));
  try {
    for (const cliArgs of [['status'], ['switch'], ['resets'], ['seat', 'clear'], ['switch', 'alice@example.com', '--session', 'abcdef12']]) {
      await runCli(configPath, cliArgs);
    }
    // TEAMCLAUDE_HOST names the bind as well as proxy.host does.
    await runCli(configPath, ['status'], { TEAMCLAUDE_HOST: '127.0.0.2' });
    const env = await runCli(configPath, ['env'], { TC_ACCT: 'alice@example.com' });
    assert.deepEqual(seen.squatter, [], 'the squatter on 127.0.0.1 saw a request');
    assert.ok(seen.proxy.length >= 6, seen.proxy.join('\n'));
    assert.ok(seen.proxy.every(line => line.endsWith(' tc-test')), seen.proxy.join('\n'));
    assert.match(env.stdout, new RegExp(`^export HTTPS_PROXY=http://alice%40example\\.com:tc-test@127\\.0\\.0\\.2:${port}$`, 'm'), env.stdout);
    assert.doesNotMatch(env.stdout, new RegExp(`127\\.0\\.0\\.1:${port}|localhost:${port}`));
  } finally {
    proxy.close(); squatter.close();
  }
});

test('F13 client: a proxy bound by name is reached at the address it took; a squatter on the other family sees nothing', async (t) => {
  const seen = { proxy: [], squatter: [] };
  const answer = (into) => (req, res) => {
    into.push(req.headers['x-api-key'] ?? '-');
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ accounts: [], ok: true }));
  };
  const proxy = http.createServer(answer(seen.proxy));
  const squatter = http.createServer(answer(seen.squatter));
  const port = await listenOn(proxy, 0, 'localhost');
  const other = proxy.address().family === 'IPv6' ? '127.0.0.1' : '::1';
  try {
    try { await listenOn(squatter, port, other); } catch { t.skip('cannot bind both loopback families here'); return; }
    const dir = await mkdtemp(join(tmpdir(), 'teamclaude-f13-client-'));
    const configPath = join(dir, 'config.json');
    await writeFile(configPath, JSON.stringify({
      proxy: { port, host: 'localhost', apiKey: 'tc-test' }, upstream: 'https://api.anthropic.com',
      upstreamProxy: false, switchThreshold: 0.98, accounts: [{ name: 'alice@example.com', type: 'apikey', apiKey: 'k1' }],
    }));
    await runCli(configPath, ['status']);
    await runCli(configPath, ['switch']);
    assert.deepEqual(seen.squatter, [], `the squatter on ${other} saw a request`);
    assert.deepEqual(seen.proxy, ['tc-test', 'tc-test']);
  } finally {
    proxy.close(); squatter.close();
  }
});

test('F13 client: run builds its proxy and base URLs from the dialled host (src/index.js wiring)', async () => {
  const src = await readFile(cliPath, 'utf8');
  assert.match(src, /const proxyUrl = `http:\/\/\$\{userinfo\}\$\{urlHost\(selfHost\)\}:\$\{port\}`;/);
  assert.match(src, /env\.ANTHROPIC_BASE_URL = `http:\/\/\$\{urlHost\(selfHost\)\}:\$\{port\}\/tc-acct\//);
  assert.match(src, /env\.ANTHROPIC_BASE_URL = `http:\/\/\$\{urlHost\(selfHost\)\}:\$\{port\}`;/);
  assert.doesNotMatch(src, /http:\/\/localhost:\$\{(port|config\.proxy\.port)\}/);
  assert.doesNotMatch(src, /\$\{userinfo\}127\.0\.0\.1/);
  // The server records its socket's address once it listens, where selfDialHost reads it.
  const listen = src.indexOf('server.listen(port, bindHost, () => {');
  assert.ok(listen > 0);
  assert.match(src.slice(listen, listen + 1200),
    /const a = server\.address\(\);\n\s+if \(a && typeof a === 'object'\) writeListenRecord\(listenRecordPath\(getConfigPath\(\)\), \{ port, address: a\.address \}\);/);
  assert.match(src, /readListenRecord\(listenRecordPath\(getConfigPath\(\)\), config\?\.proxy\?\.port\)/);
});

/** A config in its own directory; returns its path. */
async function writeTestConfig(proxy) {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-f13-client-'));
  const configPath = join(dir, 'config.json');
  await writeFile(configPath, JSON.stringify({
    proxy: { apiKey: 'tc-test', ...proxy }, upstream: 'https://api.anthropic.com',
    upstreamProxy: false, switchThreshold: 0.98, accounts: [{ name: 'alice@example.com', type: 'apikey', apiKey: 'k1' }],
  }));
  return configPath;
}

const recorder = (into) => (req, res) => {
  into.push(`${req.headers.host} ${req.headers['x-api-key'] ?? '-'}`);
  req.resume();
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ accounts: [], ok: true }));
};

test('F13 client: a name bind follows the server\'s listen record; a name with no record and no answer gets nothing', async () => {
  const seen = { proxy: [], squatter: [] };
  const proxy = http.createServer(recorder(seen.proxy));
  const squatter = http.createServer(recorder(seen.squatter));
  try {
    const port = await listenPair(proxy, '127.0.0.2', squatter, '127.0.0.1');
    // The name no longer resolves (or resolves elsewhere): the record of the live socket is what is dialled.
    const configPath = await writeTestConfig({ port, host: 'tc-f13.invalid' });
    writeListenRecord(listenRecordPath(configPath), { port, address: '127.0.0.2' });
    await runCli(configPath, ['status']);
    assert.deepEqual(seen.squatter, []);
    assert.deepEqual(seen.proxy, [`127.0.0.2:${port} tc-test`]);
    // No record: the unresolvable name is refused before anything is sent.
    const bare = await writeTestConfig({ port, host: 'tc-f13.invalid' });
    const res = await runCli(bare, ['status']);
    assert.equal(res.code, 1);
    assert.match(res.stderr, /tc-f13\.invalid does not resolve/);
    assert.equal(seen.proxy.length, 1);
    assert.deepEqual(seen.squatter, []);
  } finally {
    proxy.close(); squatter.close();
  }
});

test('F13 client: run rebuilds a legacy pinned base URL on the dialled host and keeps an inherited proxy off it', async () => {
  const seen = { proxy: [] };
  const proxy = http.createServer(recorder(seen.proxy));
  const port = await listenOn(proxy, 0, '127.0.0.2');
  const bin = await mkdtemp(join(tmpdir(), 'teamclaude-f13-bin-'));
  const out = join(bin, 'claude-env.txt');
  await writeFile(join(bin, 'claude'), `#!/bin/sh\nprintf '%s\\n%s\\n' "$ANTHROPIC_BASE_URL" "$NO_PROXY" > "${out}"\n`);
  await chmod(join(bin, 'claude'), 0o755);
  try {
    const configPath = await writeTestConfig({ port, host: '127.0.0.2' });
    const res = await runCli(configPath, ['run', '--no-mitm'], {
      PATH: `${bin}:${process.env.PATH}`,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}/tc-acct/work`,
      HTTPS_PROXY: 'http://corp.example:3128', NO_PROXY: 'localhost', no_proxy: '',
      TEAMCLAUDE_DISABLE_AUTOUPDATE: '1',
    });
    const [base, noProxy] = (await readFile(out, 'utf8')).split('\n');
    assert.equal(base, `http://127.0.0.2:${port}/tc-acct/work`, res.stderr);
    assert.ok(noProxy.split(',').includes('127.0.0.2'), noProxy);
    assert.ok(noProxy.split(',').includes('localhost'), noProxy);
  } finally {
    proxy.close();
  }
});

test('F13 client: base-URL mode names the dialled host in NO_PROXY only when the shell keeps another proxy', () => {
  assert.equal(otherProxyInEnv(8080, { HTTPS_PROXY: 'http://corp.example:3128' }, '127.0.0.2'), true);
  assert.equal(otherProxyInEnv(8080, { HTTPS_PROXY: 'http://a:b@127.0.0.2:8080' }, '127.0.0.2'), false);
  assert.equal(otherProxyInEnv(8080, {}, '127.0.0.2'), false);
  const lines = buildClaudeEnvLines({ port: 8080, useMitm: false, host: '127.0.0.2', inheritedNoProxy: 'localhost', otherProxy: true });
  const np = lines.find(l => l.startsWith('export NO_PROXY='));
  assert.ok(np && np.includes('127.0.0.2') && np.includes('localhost'), lines.join('\n'));
  assert.ok(lines.some(l => l.startsWith('export no_proxy=')));
  assert.deepEqual(buildClaudeEnvLines({ port: 8080, useMitm: false, host: '127.0.0.2' }), ['export ANTHROPIC_BASE_URL=http://127.0.0.2:8080']);
});

/** A proxy-aware fetch (Node's NODE_USE_ENV_PROXY) of `url` with HTTP_PROXY at `corp` and NO_PROXY as given. */
function proxiedFetch(url, corp, noProxy) {
  const env = { ...process.env, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: corp, http_proxy: corp, NO_PROXY: noProxy, no_proxy: noProxy };
  delete env.HTTPS_PROXY; delete env.https_proxy;
  const child = spawn(process.execPath, ['-e', `fetch(${JSON.stringify(url)}).then(r => r.text()).then(() => process.exit(0), () => process.exit(3))`], { env, stdio: 'ignore' });
  const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
  return new Promise((resolve) => child.on('exit', (code) => { clearTimeout(timer); resolve(code); }));
}

test('F13 client: a proxy-aware client honours the emitted NO_PROXY and reaches the proxy, not the corporate proxy', async (t) => {
  const seen = { proxy: [], corp: [] };
  const proxy = http.createServer(recorder(seen.proxy));
  const corp = http.createServer(recorder(seen.corp));
  // Node's env proxy tunnels plain http too: the corp proxy sees a CONNECT, refused here once recorded.
  corp.on('connect', (req, sock) => { seen.corp.push(`CONNECT ${req.url}`); sock.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); });
  const port = await listenOn(proxy, 0, '127.0.0.2');
  const corpPort = await listenOn(corp, 0, '127.0.0.1');
  const corpUrl = `http://127.0.0.1:${corpPort}`;
  try {
    const url = `http://127.0.0.2:${port}/v1/models`;
    // Positive control: NO_PROXY=localhost alone, as an operator's shell might have it, sends this URL to the corp proxy.
    await proxiedFetch(url, corpUrl, 'localhost');
    if (seen.corp.length === 0) { t.skip('this Node does not honour NODE_USE_ENV_PROXY'); return; }
    seen.corp.length = 0; seen.proxy.length = 0;
    const lines = buildClaudeEnvLines({ port, useMitm: false, host: '127.0.0.2', inheritedNoProxy: 'localhost', otherProxy: true });
    const noProxy = /^export NO_PROXY='?([^']*)'?$/.exec(lines.find(l => l.startsWith('export NO_PROXY=')) || '')?.[1];
    assert.ok(noProxy, lines.join('\n'));
    await proxiedFetch(url, corpUrl, noProxy);
    assert.deepEqual(seen.corp, []);
    assert.equal(seen.proxy.length, 1);
  } finally {
    proxy.close(); corp.close();
  }
});

test('F13 client: the real server\'s Host check accepts the URL the client builds, for each bind form', async (t) => {
  const am = new AccountManager([{ name: 'a', type: 'apikey', apiKey: 'k' }], 0.98);
  const config = { proxy: { apiKey: 'tc-key' }, upstream: 'http://127.0.0.1:9' };
  for (const [bind, listenOpts] of [
    ['127.0.0.2', { host: '127.0.0.2' }],
    ['localhost', { host: 'localhost' }],
    ['::', { host: '::', ipv6Only: true }],
    ['::ffff:127.0.0.2', { host: '::ffff:127.0.0.2' }],
  ]) {
    const server = createProxyServer(am, config, {}, null, null, null, { bindHost: bind });
    try {
      try { await listenOn(server, 0, listenOpts.host, listenOpts.ipv6Only); } catch { t.diagnostic(`cannot bind ${bind} here: skipped`); continue; }
      const host = await resolveClientDialHost(bind, { record: { address: server.address().address } });
      // Key-less: the request that leans on the Host check (Claude Code's own login in base-URL mode).
      const res = await fetch(`http://${host.includes(':') ? `[${host}]` : host}:${server.address().port}/teamclaude/status`);
      await res.arrayBuffer();
      assert.equal(res.status, 200, `${bind} -> ${host}`);
    } finally {
      server.closeAllConnections?.(); server.close();
    }
  }
});
