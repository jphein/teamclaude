import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, rm, chmod } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pinNeedsKey } from '../src/claude-env.js';
import { canTellLoopbackPeer } from '../src/loopback-peer.js';
import { grantHolds } from '../src/mitm.js';

// Security scan 12-11 F27 (Flow fb71b862): a TC_ACCT pin under MITM rides in HTTPS_PROXY's userinfo, and that URL
// outlives the command (the shell after `eval "$(teamclaude env)"`, everything `run` starts). proxy.apiKey goes in it
// only where the proxy needs it: not for this user's own proxy on 127.0.0.1 or ::1 with trustLoopback on.

// A fixed, non-zero uid for the pure cases: run as root, the real uid would make root's listener this user's (r1.3).
const ME = 4242;
// Where the CLI can read socket owners, a free port's pin is key-less; elsewhere it stays keyed (pinKey).
const OWNERS = typeof process.getuid === 'function' && canTellLoopbackPeer();

test('F27 pinNeedsKey: the key stays out only for this user on 127.0.0.1 or ::1 with trustLoopback on', () => {
  for (const host of ['127.0.0.1', '::1']) {
    assert.equal(pinNeedsKey({ host, uids: [ME], me: ME }), false, `${host}, own listener`);
    assert.equal(pinNeedsKey({ host, uids: [ME, ME], me: ME }), false, `${host}, own v4+v6 listeners`);
    assert.equal(pinNeedsKey({ host, uids: [], me: ME }), false, `${host}, nothing listens yet`);
    assert.equal(pinNeedsKey({ host, trustLoopback: true, uids: [ME], me: ME }), false);
  }
  const keyed = [
    ['trustLoopback false', { host: '127.0.0.1', trustLoopback: false, uids: [ME], me: ME }],
    ['a root listener: its exemption is root\'s, not this user\'s', { host: '127.0.0.1', uids: [0], me: ME }],
    ['root beside this user', { host: '::1', uids: [ME, 0], me: ME }],
    ['the owner is unknown', { host: '127.0.0.1', uids: null, me: ME }],
    ['no uid on this platform', { host: '127.0.0.1', uids: [], me: null }],
    ['another loopback address (the proxy exempts only 127.0.0.1 and ::1 peers)', { host: '127.0.0.2', uids: [ME], me: ME }],
    ['a mapped address', { host: '::ffff:127.0.0.1', uids: [ME], me: ME }],
    ['a LAN proxy', { host: '10.0.6.145', uids: [], me: ME }],
  ];
  for (const [why, o] of keyed) assert.equal(pinNeedsKey(o), true, why);
});

/** A free loopback port, closed again. */
async function freePort() {
  const srv = createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', () => r(undefined)));
  const { port } = /** @type {import('node:net').AddressInfo} */ (srv.address());
  await new Promise((r) => srv.close(() => r(undefined)));
  return port;
}

const cliPath = fileURLToPath(new URL('../src/index.js', import.meta.url));
const KEY = 'pk-f27-proxy-key';

/**
 * Run the CLI against a throwaway config with TC_ACCT=work.
 * @param {string[]} args
 * @param {{ proxy?: object, path?: string }} o
 */
async function cli(args, { proxy = {}, path = '', pin = 'work' } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-f27-'));
  const configPath = join(dir, 'config.json');
  await writeFile(configPath, JSON.stringify({
    proxy: { apiKey: KEY, ...proxy }, upstream: 'https://api.anthropic.com',
    accounts: [{ name: 'work', type: 'apikey', apiKey: 'secret' }],
  }));
  const env = { ...process.env, TEAMCLAUDE_CONFIG: configPath, TEAMCLAUDE_DISABLE_AUTOUPDATE: '1', TC_ACCT: pin, XDG_CONFIG_HOME: dir };
  if (!pin) delete env.TC_ACCT;
  for (const k of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy', 'NO_PROXY', 'no_proxy', 'TEAMCLAUDE_HOST']) delete env[k];
  if (path) env.PATH = `${path}:${env.PATH}`;
  try {
    const child = spawn(process.execPath, [cliPath, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    const code = await new Promise((resolve, reject) => {
      const t = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('cli did not exit')); }, 15_000);
      child.on('error', reject);
      child.on('exit', (c) => { clearTimeout(t); resolve(c); });
    });
    return { code, stdout, stderr };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('F27 env: a pin to this user\'s loopback proxy carries no key, and stderr says so', { skip: !OWNERS && 'no socket owners on this platform: the key rides' }, async () => {
  const port = await freePort();
  const r = await cli(['env', '--mitm'], { proxy: { port } });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`^export HTTPS_PROXY=http://work:@127\\.0\\.0\\.1:${port}$`, 'm'));
  assert.doesNotMatch(r.stdout, new RegExp(KEY));
  assert.match(r.stderr, /the pin URL carries no proxy key/);
});

test('F27 env: trustLoopback false keeps the key in the pin, and stderr says it stays in the shell', async () => {
  const port = await freePort();
  const r = await cli(['env', '--mitm'], { proxy: { port, trustLoopback: false } });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`^export HTTPS_PROXY=http://work:${KEY}@127\\.0\\.0\\.1:${port}$`, 'm'));
  assert.match(r.stderr, /the pin URL carries proxy\.apiKey .*stays in this shell/);
});

test('F27 env: no pin, no key, as before', async () => {
  const port = await freePort();
  const r = await cli(['env', '--mitm'], { proxy: { port }, pin: '' });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`^export HTTPS_PROXY=http://127\\.0\\.0\\.1:${port}$`, 'm'));
  assert.doesNotMatch(r.stdout, new RegExp(KEY));
  assert.doesNotMatch(r.stderr, /pin URL/);
});

// `run` with the proxy up: a listener of this user holds the port, and a fake claude prints the URL it was given.
test('F27 run: claude gets a pin URL with no key when this user\'s proxy holds the loopback port', { skip: !OWNERS && 'no socket owners on this platform' }, async () => {
  const bin = await mkdtemp(join(tmpdir(), 'teamclaude-f27-bin-'));
  const srv = createServer((s) => s.destroy());
  await new Promise((r) => srv.listen(0, '127.0.0.1', () => r(undefined)));
  const { port } = /** @type {import('node:net').AddressInfo} */ (srv.address());
  try {
    await writeFile(join(bin, 'claude'), '#!/bin/sh\nprintf "HTTPS_PROXY=%s\\n" "$HTTPS_PROXY"\n');
    await chmod(join(bin, 'claude'), 0o755);
    const own = await cli(['run', '--mitm'], { proxy: { port }, path: bin });
    assert.equal(own.code, 0, own.stderr);
    assert.match(own.stdout, new RegExp(`^HTTPS_PROXY=http://work:@127\\.0\\.0\\.1:${port}$`, 'm'), own.stdout + own.stderr);
    assert.doesNotMatch(own.stdout + own.stderr, new RegExp(KEY));
    // the same with trustLoopback false: the key is needed, and rides
    const off = await cli(['run', '--mitm'], { proxy: { port, trustLoopback: false }, path: bin });
    assert.equal(off.code, 0, off.stderr);
    assert.match(off.stdout, new RegExp(`^HTTPS_PROXY=http://work:${KEY}@127\\.0\\.0\\.1:${port}$`, 'm'), off.stdout + off.stderr);
  } finally {
    await new Promise((r) => srv.close(() => r(undefined)));
    await rm(bin, { recursive: true, force: true });
  }
});

// r1.5: a key-less pin's tunnel is a loopback grant. Rotating the key does not end it; turning trustLoopback off does.
test('F27 grant: a key-less pin tunnel outlives a key rotation and ends when trustLoopback goes off', () => {
  assert.equal(grantHolds({ kind: 'loopback' }, null, { apiKey: 'rotated' }), true);
  assert.equal(grantHolds({ kind: 'loopback' }, null, { apiKey: 'rotated', trustLoopback: false }), false);
});
