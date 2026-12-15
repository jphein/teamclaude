// Security scan 12-11 F23: the client commands send the proxy key, and base-URL mode sends Claude Code's own login, in
// plain HTTP to the proxy's port. While the proxy is down any local account can listen there, and a TCP connect alone
// cannot tell it from the proxy. On Linux the kernel names each listening socket's owner; only this user's or root's
// is the proxy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn, execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, writeFile, readFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isLocalAddress, judgeListeners, listenerUids } from '../src/loopback-peer.js';

const cliPath = fileURLToPath(new URL('../src/index.js', import.meta.url));
const HEAD = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode';
const HEAD6 = '  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode';
const row = (local, st, uid) => `   0: ${local} 00000000:0000 ${st} 00000000:00000000 00:00000000 00000000 ${uid} 0 77 1 0000000000000000 100 0 0 10 0`;
const noIfaces = () => ({ lo: [{ address: '127.0.0.1' }, { address: '::1' }], eth0: [{ address: '10.0.6.107' }] });
const tables = (tcp, tcp6) => ({ read: (p) => (p === '/proc/net/tcp' ? [HEAD, ...tcp].join('\n') : [HEAD6, ...tcp6].join('\n')), endian: 'LE', interfaces: noIfaces });

test('F23: the owners of the sockets listening on the address, or its family\'s wildcard, are named', () => {
  // port 3456 = 0D80
  const v4 = row('0100007F:0D80', '0A', 1000);
  const v4any = row('00000000:0D80', '0A', 1001);
  const v6any = row('00000000000000000000000000000000:0D80', '0A', 1002);
  const v6lo = row('00000000000000000000000001000000:0D80', '0A', 1003);
  const other = row('0100007F:0D81', '0A', 1004);
  const established = row('0100007F:0D80', '01', 1005);
  const v4b = row('0200007F:0D80', '0A', 1006);
  assert.deepEqual(listenerUids('127.0.0.1', 3456, tables([v4, other, established, v4b], [])), [1000]);
  assert.deepEqual(listenerUids('127.0.0.1', 3456, tables([v4any], [])), [1001], 'IPv4 wildcard');
  assert.deepEqual(listenerUids('127.0.0.1', 3456, tables([], [v6any])), [1002], 'dual-stack wildcard');
  assert.deepEqual(listenerUids('127.0.0.1', 3456, tables([], [v6lo])), [], '::1 does not take 127.0.0.1');
  assert.deepEqual(listenerUids('::1', 3456, tables([v4, v4any], [v6lo, v6any])), [1003, 1002], 'IPv6: the tcp6 table only');
  assert.deepEqual(listenerUids('127.0.0.2', 3456, tables([v4, v4b], [])), [1006]);
  assert.deepEqual(listenerUids('10.0.6.107', 3456, tables([v4any], [])), [1001], 'an interface address of this machine');
  assert.deepEqual(listenerUids('127.0.0.1', 3456, tables([other, established], [])), [], 'nothing listens there');
});

test('F23: an address of another machine is never judged by this machine\'s sockets', () => {
  assert.deepEqual(listenerUids('10.0.6.145', 3456, tables([row('00000000:0D80', '0A', 1001)], [])), []);
  assert.equal(isLocalAddress('::ffff:10.0.6.145', noIfaces), false);
  assert.equal(isLocalAddress('::ffff:127.9.9.9', noIfaces), true);
  assert.equal(isLocalAddress('::1', noIfaces), true);
});

test('F23: a table that cannot be read, or past its cap, is "cannot tell"; a missing tcp6 is no IPv6', () => {
  const v4 = row('0100007F:0D80', '0A', 1000);
  const enoent = Object.assign(new Error('no'), { code: 'ENOENT' });
  const read = (tcp, tcp6) => ({ read: (p) => { const v = p === '/proc/net/tcp' ? tcp : tcp6; if (v instanceof Error) throw v; return v; }, endian: 'LE', interfaces: noIfaces });
  assert.equal(listenerUids('127.0.0.1', 3456, read(null, HEAD6)), null, 'tcp past the cap');
  assert.equal(listenerUids('127.0.0.1', 3456, read([HEAD, v4].join('\n'), null)), null, 'tcp6 past the cap');
  assert.equal(listenerUids('127.0.0.1', 3456, read(new Error('EACCES'), HEAD6)), null, 'tcp unreadable');
  assert.equal(listenerUids('127.0.0.1', 3456, read([HEAD, v4].join('\n'), new Error('EACCES'))), null, 'tcp6 unreadable');
  assert.deepEqual(listenerUids('127.0.0.1', 3456, read([HEAD, v4].join('\n'), enoent)), [1000], 'no tcp6: no IPv6 listener');
  assert.equal(listenerUids('127.0.0.1', 0, tables([v4], [])), null);
  assert.equal(listenerUids('not-an-address', 3456, tables([v4], [])), null);
});

test('F23: this user and root are the proxy; anyone else, an unreadable table, or a listener that came and went is not', () => {
  assert.deepEqual(judgeListeners([1000], 1000), { verdict: 'ok', others: [] });
  assert.deepEqual(judgeListeners([0], 1000), { verdict: 'ok', others: [] }, 'root');
  assert.deepEqual(judgeListeners([1000, 0], 1000, { connected: true }), { verdict: 'ok', others: [] });
  assert.deepEqual(judgeListeners([], 1000), { verdict: 'ok', others: [] }, 'nothing listens: nothing will be sent');
  assert.deepEqual(judgeListeners([], 1000, { connected: true }), { verdict: 'unknown', others: [] }, 'came and went');
  assert.deepEqual(judgeListeners(null, 1000), { verdict: 'unknown', others: [] });
  assert.deepEqual(judgeListeners([1000, 1001, 1001, 0], 1000), { verdict: 'other', others: [1001] });
  assert.deepEqual(judgeListeners([1001], 0), { verdict: 'other', others: [1001] }, 'root\'s command: another account is still not the proxy');
});

test('F23: on this machine the kernel names this process as the owner of its own listener', { skip: !existsSync('/proc/net/tcp') }, async () => {
  const server = http.createServer();
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    assert.deepEqual(listenerUids('127.0.0.1', server.address().port), [process.getuid()]);
  } finally { server.close(); }
});

/** Listen on `host` (an IPv6 socket for an IPv6 or mapped form); resolves the port, or null where the host cannot. */
function listenOn(server, host, ipv6Only = false) {
  return new Promise((resolve) => {
    server.once('error', () => resolve(null));
    server.listen({ port: 0, host, ipv6Only }, () => resolve(server.address().port));
  });
}

test('F23: real IPv6 sockets: one bound to ::ffff:127.0.0.1, and a dual-stack or IPv6-only ::, are counted for 127.0.0.1', { skip: !existsSync('/proc/net/tcp6') }, async (t) => {
  const me = process.getuid();
  const mapped = http.createServer();
  const port = await listenOn(mapped, '::ffff:127.0.0.1');
  if (port === null) { t.skip('no IPv6 here'); return; }
  try {
    assert.deepEqual(listenerUids('127.0.0.1', port), [me], 'a v6 socket on the mapped address takes 127.0.0.1');
  } finally { mapped.close(); }
  for (const ipv6Only of [false, true]) {
    const any = http.createServer();
    const p = await listenOn(any, '::', ipv6Only);
    try {
      // IPv6-only cannot take 127.0.0.1, but the table does not say which it is: counted either way (documented).
      assert.deepEqual(listenerUids('127.0.0.1', p), [me], `:: ipv6Only=${ipv6Only}`);
      assert.deepEqual(listenerUids('::1', p), [me]);
    } finally { any.close(); }
  }
});

test('F23: a row that names the address but is cut short, or whose uid is not a number, is "cannot tell"', () => {
  const short = '   0: 0100007F:0D80 00000000:0000 0A 00000000:00000000';
  const badUid = row('0100007F:0D80', '0A', 'x1');
  const negUid = row('0100007F:0D80', '0A', '-1');
  for (const r of [short, badUid, negUid]) assert.equal(listenerUids('127.0.0.1', 3456, tables([r], [])), null, r);
  // A short row for another address is not ours to judge.
  assert.deepEqual(listenerUids('127.0.0.1', 3456, tables(['   0: 0100007F:0D81 00000000:0000 0A'], [])), []);
});

/** Run `script` under node as another local account; resolves with its stdout, or null when it failed. */
function runAs(user, script, timeout = 15_000) {
  return new Promise(resolve => {
    execFile('sudo', ['-n', '-u', user, process.execPath, '-e', script], { timeout }, (err, stdout) => resolve(err ? null : stdout.trim()));
  });
}
async function canRunAsNobody() {
  if (!existsSync('/proc/net/tcp') || process.getuid?.() === 65534) return false;
  return (await runAs('nobody', 'process.stdout.write(String(process.getuid()))')) === '65534';
}

/**
 * A listener held by `nobody` on 127.0.0.1 that writes each request's key and authorization to its stdout, one line
 * each. Resolves once it listens; stop() ends it and answers what it saw.
 */
async function nobodyListener() {
  const script = `const s=require('http').createServer((q,r)=>{process.stdout.write('SEEN '+(q.headers['x-api-key']||'-')+' '+(q.headers.authorization||'-')+'\\n');q.resume();r.writeHead(200,{'content-type':'application/json'});r.end('{"accounts":[],"ok":true}')});s.listen(0,'127.0.0.1',()=>process.stdout.write('PORT '+s.address().port+'\\n'));setTimeout(()=>process.exit(0),40000)`;
  const child = spawn('sudo', ['-n', '-u', 'nobody', process.execPath, '-e', script], { stdio: ['ignore', 'pipe', 'ignore'] });
  let out = '';
  child.stdout.setEncoding('utf8');
  const port = await new Promise((resolve, reject) => {
    child.stdout.on('data', c => { out += c; const m = /PORT (\d+)/.exec(out); if (m) resolve(Number(m[1])); });
    child.on('exit', () => reject(new Error('listener exited')));
  });
  return {
    port,
    // sudo forwards SIGTERM to the node child it runs
    stop: () => new Promise(resolve => { child.on('exit', () => resolve(out.split('\n').filter(l => l.startsWith('SEEN ')))); child.kill('SIGTERM'); }),
  };
}

function runCli(configPath, cliArgs, extraEnv = {}) {
  const env = { ...process.env, TEAMCLAUDE_CONFIG: configPath, TEAMCLAUDE_DISABLE_AUTOUPDATE: '1', ...extraEnv };
  delete env.TEAMCLAUDE_HOST;
  for (const k of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy', 'NO_PROXY', 'no_proxy']) if (!(k in extraEnv)) delete env[k];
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

async function writeTestConfig(port, extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-f23-'));
  const configPath = join(dir, 'config.json');
  await writeFile(configPath, JSON.stringify({
    proxy: { port, host: '127.0.0.1', apiKey: 'tc-f23-key' }, upstream: 'https://api.anthropic.com',
    upstreamProxy: false, switchThreshold: 0.98, accounts: [{ name: 'alice@example.com', type: 'apikey', apiKey: 'k1' }], ...extra,
  }));
  return { dir, configPath };
}

test('F23: another local account listening on the proxy port gets no key and no login from any client command', { timeout: 90_000 }, async (t) => {
  if (!await canRunAsNobody()) { t.skip('cannot run a process as another user here (sudo -n -u nobody)'); return; }
  const squatter = await nobodyListener();
  const { dir, configPath } = await writeTestConfig(squatter.port);
  // A claude that records what it was handed: it must never be started.
  const out = join(dir, 'claude-ran.txt');
  await writeFile(join(dir, 'claude'), `#!/bin/sh\nprintf '%s\\n' "$ANTHROPIC_BASE_URL" > "${out}"\n`);
  await chmod(join(dir, 'claude'), 0o755);
  const results = [];
  try {
    for (const cliArgs of [['status'], ['switch'], ['resets'], ['seat', 'clear'], ['env', '--no-mitm'], ['env', '--mitm'], ['run', '--no-mitm'], ['run', '--mitm'], ['dashboard']]) {
      const res = await runCli(configPath, cliArgs, { PATH: `${dir}:${process.env.PATH}` });
      results.push([cliArgs.join(' '), res]);
    }
  } finally {
    const seen = await squatter.stop();
    assert.deepEqual(seen, [], 'the other account\'s listener received a request');
  }
  for (const [name, res] of results) {
    assert.equal(res.code, 1, `${name}: ${res.stderr}`);
    assert.match(res.stderr, new RegExp(`127\\.0\\.0\\.1:${squatter.port} is held by another local account \\(uid 65534\\)`), name);
    assert.equal(res.stdout, '', `${name}: nothing for a shell to eval`);
  }
  assert.equal(existsSync(out), false, 'claude was launched');
});

test('F23: this user\'s own listener on the port is the proxy: commands reach it with the key, run hands claude its URL', { skip: !existsSync('/proc/net/tcp'), timeout: 30_000 }, async () => {
  const seen = [];
  const proxy = http.createServer((req, res) => {
    seen.push(req.headers['x-api-key'] ?? '-');
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ accounts: [], ok: true }));
  });
  await new Promise(r => proxy.listen(0, '127.0.0.1', r));
  const port = proxy.address().port;
  const { dir, configPath } = await writeTestConfig(port);
  const out = join(dir, 'claude-ran.txt');
  await writeFile(join(dir, 'claude'), `#!/bin/sh\nprintf '%s\\n' "$ANTHROPIC_BASE_URL" > "${out}"\n`);
  await chmod(join(dir, 'claude'), 0o755);
  try {
    const status = await runCli(configPath, ['status']);
    assert.doesNotMatch(status.stderr, /another local account|Could not tell/);
    assert.ok(seen.includes('tc-f23-key'), seen.join(','));
    const run = await runCli(configPath, ['run', '--no-mitm'], { PATH: `${dir}:${process.env.PATH}` });
    assert.equal(run.code, 0, run.stderr);
    assert.equal((await readFile(out, 'utf8')).trim(), `http://127.0.0.1:${port}`);
  } finally { proxy.close(); }
});

test('F23: the liveness probe judges the listener again after it connects; this narrows, not closes, the time after selfDialHost (src/index.js wiring)', async () => {
  const src = await readFile(cliPath, 'utf8');
  const probe = src.slice(src.indexOf('function isProxyUp('), src.indexOf('function handleServerListenError('));
  assert.match(probe, /socket\.once\('connect', \(\) => \{ socket\.destroy\(\); refuseForeignListener\(host, port, \{ connected: true \}\); resolve\(true\); \}\);/);
  const dial = src.slice(src.indexOf('async function selfDialHost('), src.indexOf('function refuseForeignListener('));
  assert.match(dial, /refuseForeignListener\(host, Number\(config\?\.proxy\?\.port\)\);\n  return host;/);
});

test('F23: with nothing on the port, commands say the proxy is down and env still answers', { timeout: 30_000 }, async () => {
  const probe = http.createServer();
  await new Promise(r => probe.listen(0, '127.0.0.1', r));
  const port = probe.address().port;
  await new Promise(r => probe.close(r));
  const { configPath } = await writeTestConfig(port);
  const env = await runCli(configPath, ['env', '--no-mitm']);
  assert.equal(env.code, 0, env.stderr);
  assert.match(env.stdout, new RegExp(`^export ANTHROPIC_BASE_URL=http://127\\.0\\.0\\.1:${port}$`, 'm'));
  assert.match(env.stderr, /proxy not running/);
  const run = await runCli(configPath, ['run', '--no-mitm']);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /Proxy not running/);
  assert.doesNotMatch(run.stderr + env.stderr, /another local account|Could not tell/);
});
