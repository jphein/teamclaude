import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// `teamclaude env` as a subprocess against a throwaway config: the mode it
// emits is decided by `defaultClientMode` unless a flag says otherwise. The
// harness is adapted from #384.

const cliPath = fileURLToPath(new URL('../src/index.js', import.meta.url));

/**
 * @param {string[]} [args]
 * @param {{ config?: object, env?: Record<string, string>, setup?: (dir: string) => Promise<void>, inspect?: (dir: string) => Promise<void> }} [o]
 *   setup runs in the config dir before the command, inspect after it (before the dir is removed).
 */
async function runEnv(args = [], { config = {}, env = {}, setup = null, inspect = null } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-env-'));
  const configPath = join(dir, 'config.json');
  await writeFile(configPath, JSON.stringify({
    proxy: { port: 3456, apiKey: 'test' },
    upstream: 'https://api.anthropic.com',
    accounts: [{ name: 'a', type: 'apikey', apiKey: 'secret' }],
    ...config,
  }));
  try {
    if (setup) await setup(dir);
    const child = spawn(process.execPath, [cliPath, 'env', ...args], {
      env: { ...process.env, ...env, TEAMCLAUDE_CONFIG: configPath, TEAMCLAUDE_DISABLE_AUTOUPDATE: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('env command did not exit')); }, 15_000);
      child.on('error', reject);
      child.on('exit', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
    });
    if (inspect) await inspect(dir);
    return result;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('env defaults to MITM and exports the forward proxy', async () => {
  const result = await runEnv();
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^export HTTPS_PROXY=http:\/\/127\.0\.0\.1:3456$/m);
  assert.match(result.stderr, /default mode is MITM/);
});

test('defaultClientMode: base-url makes env emit the base URL only', async () => {
  const result = await runEnv([], { config: { defaultClientMode: 'base-url' } });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^export ANTHROPIC_BASE_URL=http:\/\/127\.0\.0\.1:3456$/m);
  assert.doesNotMatch(result.stdout, /^export (?:HTTP|HTTPS|ALL)_PROXY|NODE_EXTRA_CA_CERTS/m);
  assert.match(result.stderr, /default mode is base-URL/);
});

test('in base-URL mode a stale MITM export pointing at this proxy is unset, a foreign proxy is kept', async () => {
  const result = await runEnv([], {
    config: { defaultClientMode: 'base-url' },
    env: { HTTPS_PROXY: 'http://127.0.0.1:3456', https_proxy: 'http://127.0.0.1:3456', HTTP_PROXY: 'http://proxy.corp.example:8080' },
  });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^unset HTTPS_PROXY$/m);
  assert.match(result.stdout, /^unset https_proxy$/m);
  assert.doesNotMatch(result.stdout, /unset HTTP_PROXY/);
});

test('--mitm overrides a base-url default, and the hint names the flag', async () => {
  const result = await runEnv(['--mitm'], { config: { defaultClientMode: 'base-url' } });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^export HTTPS_PROXY=http:\/\/127\.0\.0\.1:3456$/m);
  assert.match(result.stderr, /teamclaude env --mitm/);
});

test('env rejects contradictory mode flags without writing to stdout', async () => {
  const result = await runEnv(['--mitm', '--no-mitm']);
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /either --mitm or --no-mitm/);
});

// Row be9d3488 (2026-11-20 12:01 familiar): a client host holds only the CA copied from the proxy's host. `env --mitm`
// there minted a new chain over it, and every claude started afterwards failed TLS against the real proxy.
test('env --mitm on a client host (a CA here, no leaf): the CA is exported as it is and never replaced', async () => {
  const net = await import('node:net');
  const { readFile, readdir } = await import('node:fs/promises');
  const { generateCertChain } = await import('../src/x509.js');
  const { caCertPem } = generateCertChain(['api.anthropic.com']);
  // the client's forwarder: env only needs the port to accept a connection
  const fwd = net.createServer((s) => s.destroy());
  await new Promise((r) => fwd.listen(0, '127.0.0.1', r));
  const port = /** @type {any} */ (fwd.address()).port;
  const seed = (/** @type {string} */ dir) => writeFile(join(dir, 'teamclaude-ca.pem'), caCertPem);
  /** @type {string[]} */ let files = [];
  let after = '';
  const look = async (/** @type {string} */ dir) => { files = (await readdir(dir)).sort(); after = await readFile(join(dir, 'teamclaude-ca.pem'), 'utf8'); };
  try {
    const up = await runEnv(['--mitm'], { config: { proxy: { port, apiKey: 'test' } }, setup: seed, inspect: look });
    assert.equal(up.code, 0, up.stderr);
    assert.match(up.stdout, /^export NODE_EXTRA_CA_CERTS='?[^'\n]*teamclaude-ca\.pem'?$/m);
    assert.equal(after, caCertPem, 'env replaced the CA a client host holds');
    assert.deepEqual(files.filter((f) => f.startsWith('teamclaude-leaf')), [], 'env minted a leaf on a client host');
  } finally {
    await new Promise((r) => fwd.close(r));
  }
  // the forwarder down (the port closed now): env is read-only whatever the port says, so the same CA, untouched
  const down = await runEnv(['--mitm'], { config: { proxy: { port, apiKey: 'test' } }, setup: seed, inspect: look });
  assert.match(down.stdout, /^export NODE_EXTRA_CA_CERTS='?[^'\n]*teamclaude-ca\.pem'?$/m);
  assert.equal(after, caCertPem, 'env replaced the CA a client host holds');
  assert.deepEqual(files.filter((f) => f.startsWith('teamclaude-leaf')), [], 'env minted a leaf on a client host');
});

test('env --mitm with no CA yet writes nothing: the path is exported and the proxy writes the CA at its start', async () => {
  const { readdir } = await import('node:fs/promises');
  /** @type {string[]} */ let files = [];
  const r = await runEnv(['--mitm'], { inspect: async (dir) => { files = (await readdir(dir)).sort(); } });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^export NODE_EXTRA_CA_CERTS='?[^'\n]*teamclaude-ca\.pem'?$/m);
  assert.match(r.stderr, /no MITM CA at .* yet/);
  assert.deepEqual(files, ['config.json'], 'env wrote into the config dir');
});
