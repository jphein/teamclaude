// Security scan 12-11 F34: secrets passed in argv are readable by other local users (/proc/<pid>/cmdline). import
// --json and the routing URL take `-` (stdin) or `env:NAME` instead; an inline secret still works and warns.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import {
  resolveSecretArg, fromEnvSpelling, readStdinText, urlHasCredentials, inlineSecretWarning, ArgvSecretError, MAX_STDIN_SECRET_BYTES,
} from '../src/argv-secret.js';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'index.js');
const stream = (/** @type {string} */ s) => Readable.from([Buffer.from(s)]);

test('F34: - reads stdin, env:NAME the environment; anything else is inline', async () => {
  assert.deepEqual(await resolveSecretArg('-', { stdin: stream('  {"a":1}\n') }), { value: '{"a":1}', inline: false });
  assert.deepEqual(await resolveSecretArg('env:TC_X', { env: { TC_X: 'v ' } }), { value: 'v', inline: false });
  assert.deepEqual(await resolveSecretArg('{"a":1}', { env: {} }), { value: '{"a":1}', inline: true });
  await assert.rejects(resolveSecretArg('env:TC_MISSING', { env: {} }), ArgvSecretError);
  assert.equal(fromEnvSpelling('env:not a name', {}), null, 'not the spelling: an inline value');
  assert.throws(() => fromEnvSpelling('env:toString', {}), ArgvSecretError, 'an inherited property is not a variable');
});

test('F34: stdin is bounded and never a terminal', async () => {
  await assert.rejects(readStdinText(Object.assign(stream('x'), { isTTY: true })), /terminal/);
  await assert.rejects(readStdinText(stream('x'.repeat(10)), 5), /larger than 5 bytes/);
  assert.ok(MAX_STDIN_SECRET_BYTES >= 64 * 1024);
});

test('F34: a proxy URL with a user or password is told apart from one without', () => {
  assert.equal(urlHasCredentials('socks5h://alice:s3cret@proxy:1080'), true);
  assert.equal(urlHasCredentials('alice:s3cret@proxy:1080'), true);
  assert.equal(urlHasCredentials('http://proxy:3128'), false);
  assert.equal(urlHasCredentials('proxy:3128'), false);
  assert.match(inlineSecretWarning('--json'), /readable by other users.*--json - \(stdin\) or --json env:NAME/);
});

/** Run the CLI with HOME in a temp dir (nothing real is touched; the network is never reached). */
function cli(/** @type {string[]} */ argv, /** @type {{input?: string, env?: Record<string,string>}} */ { input, env = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'tc-f34-'));
  try {
    const r = spawnSync(process.execPath, [CLI, ...argv], {
      input, encoding: 'utf8', timeout: 20_000,
      env: { PATH: process.env.PATH || '', HOME: home, XDG_CONFIG_HOME: join(home, '.config'), TEAMCLAUDE_NO_UPDATE_CHECK: '1', ...env },
    });
    // The run itself must have happened: a spawn error or a signal would make every doesNotMatch below vacuous.
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.signal, null, `killed by ${r.signal}`);
    return { ...r, home };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test('F34: import --json - parses the tokens from stdin and never warns; inline warns', () => {
  // Valid JSON with no access token: "must contain accessToken" proves the stdin text was read AND parsed (the literal
  // "-" would fail to parse instead), and stops the import before any network call (xreview PR 166 r2).
  const viaStdin = cli(['import', '--json', '-', '--no-check'], { input: '{"refreshToken":"x"}' });
  assert.match(viaStdin.stderr, /must contain "accessToken"/, 'the stdin text was the one parsed');
  assert.equal(viaStdin.status, 1);
  assert.doesNotMatch(viaStdin.stderr, /readable by other users/);
  const viaEnv = cli(['import', '--json', 'env:TC_TOKENS', '--no-check'], { env: { TC_TOKENS: '{"refreshToken":"x"}' } });
  assert.match(viaEnv.stderr, /must contain "accessToken"/, 'the environment value was the one parsed');
  assert.equal(viaEnv.status, 1);
  assert.doesNotMatch(viaEnv.stderr, /readable by other users/);
  const unset = cli(['import', '--json', 'env:TC_UNSET', '--no-check']);
  assert.match(unset.stderr, /--json: environment variable TC_UNSET is not set/);
  assert.equal(unset.status, 1);
  const inline = cli(['import', '--json', '{"refreshToken":"x"}', '--no-check']);
  assert.match(inline.stderr, /Warning: --json on the command line is readable by other users/);
  assert.match(inline.stderr, /must contain "accessToken"/, 'inline still works');
  assert.equal(inline.status, 1);
});

test('F34: --routing env:NAME reads the URL from the environment; an inline password warns, one without does not', () => {
  // --no-check skips the proxy test; the token document without an access token then stops the import before any
  // network call, which proves the run got past the routing.
  const NO_TOKEN = '{"refreshToken":"x"}';
  const viaEnv = cli(['import', '--routing', 'env:TC_ROUTE', '--no-check', '--json', '-'],
    { input: NO_TOKEN, env: { TC_ROUTE: 'socks5h://alice:s3cret@127.0.0.1:9' } });
  assert.doesNotMatch(viaEnv.stderr, /readable by other users/);
  assert.doesNotMatch(viaEnv.stderr, /Invalid --routing/);
  assert.match(viaEnv.stderr, /must contain "accessToken"/, 'got past the routing');
  assert.equal(viaEnv.status, 1);
  const unset = cli(['import', '--routing', 'env:TC_UNSET', '--no-check', '--json', '-'], { input: NO_TOKEN });
  assert.match(unset.stderr, /--routing: environment variable TC_UNSET is not set/);
  assert.doesNotMatch(unset.stderr, /must contain "accessToken"/, 'stopped at the routing');
  assert.equal(unset.status, 1);
  const inline = cli(['import', '--routing', 'socks5h://alice:s3cret@127.0.0.1:9', '--no-check', '--json', '-'], { input: NO_TOKEN });
  assert.match(inline.stderr, /Warning: --routing on the command line is readable by other users/);
  assert.match(inline.stderr, /must contain "accessToken"/, 'inline still works');
  assert.equal(inline.status, 1);
  const plain = cli(['import', '--routing', 'socks5h://127.0.0.1:9', '--no-check', '--json', '-'], { input: NO_TOKEN });
  assert.doesNotMatch(plain.stderr, /readable by other users/);
  assert.match(plain.stderr, /must contain "accessToken"/);
  assert.equal(plain.status, 1);
});

test('F34: `routing <name> env:NAME` stores the URL from the environment; an inline password warns', () => {
  const home = mkdtempSync(join(tmpdir(), 'tc-f34-'));
  try {
    const cfg = join(home, 'config.json');
    // Port 1: the reload notice after the save reaches no server (nothing listens there).
    const write = () => writeFileSync(cfg, JSON.stringify({ proxy: { port: 1 }, accounts: [{ name: 'a', type: 'apikey', apiKey: 'k-a' }] }));
    const run = (/** @type {string[]} */ argv, /** @type {Record<string,string>} */ env = {}) => spawnSync(process.execPath, [CLI, ...argv], {
      encoding: 'utf8', timeout: 20_000,
      env: { PATH: process.env.PATH || '', HOME: home, XDG_CONFIG_HOME: join(home, '.config'), TEAMCLAUDE_CONFIG: cfg, ...env },
    });
    write();
    const viaEnv = run(['routing', 'a', 'env:TC_ROUTE', '--no-check'], { TC_ROUTE: 'socks5h://alice:s3cret@127.0.0.1:9' });
    assert.doesNotMatch(viaEnv.stderr, /readable by other users/);
    assert.equal(viaEnv.error, undefined);
    assert.equal(viaEnv.signal, null);
    assert.equal(viaEnv.status, 0, viaEnv.stderr);
    const stored = JSON.stringify(JSON.parse(readFileSync(cfg, 'utf8')).accounts[0].routing);
    for (const part of ['127.0.0.1', 'alice', 's3cret']) assert.ok(stored.includes(part), `${part} stored from the environment: ${stored === undefined ? viaEnv.stderr : '(stored)'}`);
    write();
    const inline = run(['routing', 'a', 'socks5h://alice:s3cret@127.0.0.1:9', '--no-check']);
    assert.equal(inline.error, undefined);
    assert.equal(inline.signal, null);
    assert.match(inline.stderr, /Warning: the routing URL on the command line is readable by other users/);
    assert.equal(inline.status, 0, 'inline still works');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('F34: a malformed token document is never echoed back', () => {
  const SENTINEL = 'sk-ant-ort01-SENTINEL-must-not-print';
  for (const input of [`{"accessToken":"${SENTINEL}",`, `${SENTINEL} not json`]) {
    const r = cli(['import', '--json', '-', '--no-check'], { input });
    assert.match(r.stderr, /Failed to parse --json: not valid JSON/);
    assert.ok(!(r.stdout + r.stderr).includes(SENTINEL), 'the token text is not printed');
    assert.notEqual(r.status, 0);
  }
  const url = cli(['import', '--routing', 'env:TC_ROUTE', '--no-check', '--json', '-'],
    { input: 'x', env: { TC_ROUTE: `ftp://alice:${SENTINEL}@127.0.0.1:9` } });
  assert.match(url.stderr, /unsupported routing protocol|Invalid --routing/);
  assert.equal(url.status, 1);
  assert.ok(!(url.stdout + url.stderr).includes(SENTINEL), 'a refused routing URL is shown masked');
});

test('F34: help shows the stdin form and no inline token example', () => {
  const r = cli(['help']);
  assert.equal(r.status, 0);
  const text = r.stdout + r.stderr;
  assert.match(text, /--json -\s+Import the tokens as JSON from stdin/);
  assert.doesNotMatch(text, /--json '\{"accessToken"/);
  assert.match(text, /--routing env:NAME/);
});
