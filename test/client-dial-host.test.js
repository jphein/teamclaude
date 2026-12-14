// Security scan 12-11 F13, client side: the commands that reach the proxy from another process on this machine
// (env, run, status, switch, seat, resets, reload, attach, dashboard) send the proxy key, or Claude Code's own login,
// to where the configured proxy binds. Never a bare 127.0.0.1 the proxy may not hold, and never `localhost`, which can
// resolve to a loopback family the proxy does not hold: a local user squatting the port there would get the key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { clientDialHost, resolveClientDialHost } from '../src/bind-host.js';
import { buildClaudeEnvLines, clearSelfProxyEnvLines } from '../src/claude-env.js';
import { RemoteControl } from '../src/tui-remote.js';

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

test('F13 client: a name is dialled at the address it resolves to, as server.listen bound it', async () => {
  const asked = [];
  const lookup = (answer) => async (h) => { asked.push(h); if (answer instanceof Error) throw answer; return { address: answer }; };
  assert.equal(await resolveClientDialHost('localhost', lookup('::1')), '::1');
  assert.equal(await resolveClientDialHost('proxy.lan', lookup('10.0.6.145')), '10.0.6.145');
  assert.equal(await resolveClientDialHost('weird.lan', lookup('0.0.0.0')), '127.0.0.1');
  assert.equal(await resolveClientDialHost('gone.lan', lookup(new Error('ENOTFOUND'))), 'gone.lan');
  asked.length = 0;
  for (const bound of ['10.0.6.145', '::', '0.0.0.0', undefined]) await resolveClientDialHost(bound, lookup('192.0.2.1'));
  assert.deepEqual(asked, [], 'an address is never looked up');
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

function listenOn(server, port, host) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => { server.off('error', reject); resolve(server.address().port); });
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
  const port = await listenOn(proxy, 0, '127.0.0.2');
  await listenOn(squatter, port, '127.0.0.1');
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
});
