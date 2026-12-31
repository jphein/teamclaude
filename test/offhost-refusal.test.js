import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AccountManager } from '../src/account-manager.js';
import { callbackApi, callbackCall, getCallbackAuthPath, loadCallbackToken } from '../src/callback-auth.js';
import { CredentialSync } from '../src/credential-sync.js';
import { createProxyServer } from '../src/server.js';
import { tmpDir } from '../test-helpers/tmp.js';

// Nothing this proxy handles goes to anyone but the model providers it routes
// to: no prompt, no response, no account name, no hostname. Upstream has two features that send
// some of that to callback.net: `--log-upload` (request logs, KarpelesLab
// 11d7c9cb) and the credential sync. This fork refuses both, here one test per
// spelling. Only what master already exports is imported, so every row also
// runs, and is red, on the code before the refusal.

const src = fileURLToPath(new URL('../src/', import.meta.url));
const TOKEN = { access_token: 'at-1', refresh_token: 'rt-1', client_id: 'oaap-test', obtained_at: 1 };
const REFUSED = /refus/i;

// No test may reach the network, and least of all on the code this is red on:
// `fetch` in the child is replaced before anything of ours loads.
const NO_NETWORK = `--import=data:text/javascript,${encodeURIComponent('globalThis.fetch = async (u) => { console.error("TEST-FETCH " + u); throw new TypeError("blocked by the test"); };')}`;

/** Run the CLI in a config directory of its own. A child still up after `killMs` is killed: `code` is then null. */
async function cli(t, args, { entry = 'src/index.js', env = {}, config = null, files = {}, killMs = 60_000 } = {}) {
  const dir = await tmpDir('teamclaude-offhost-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  if (config) await writeFile(join(dir, 'config.json'), JSON.stringify(config));
  for (const [name, text] of Object.entries(files)) await writeFile(join(dir, name), text);
  const childEnv = { ...process.env, TEAMCLAUDE_CONFIG: join(dir, 'config.json'), TEAMCLAUDE_DISABLE_AUTOUPDATE: '1', NODE_OPTIONS: NO_NETWORK, ...env };
  const child = spawn(process.execPath, [join(src, '..', entry), ...args], { env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  for (const s of [child.stdout, child.stderr]) s.setEncoding('utf8').on('data', (c) => { out += c; });
  const timer = setTimeout(() => child.kill('SIGKILL'), killMs);
  const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
  clearTimeout(timer);
  return { code, out, dir };
}

/** It stopped, said it refuses and what, printed no stack, and sent nothing. */
function assertRefused({ code, out }, what) {
  assert.match(out, REFUSED);
  assert.match(out, what);
  assert.equal(code, 1, out);
  assert.doesNotMatch(out, /^\s+at .*:\d+/m, 'a message, not a stack');
  assert.doesNotMatch(out, /TEST-FETCH/);
}

const emptyConfig = (extra = {}) => ({ proxy: { port: 1, apiKey: 'k' }, accounts: [], ...extra });

// ── at argument parse, whatever the command ──────────────────

for (const flag of ['--log-upload', '--log-upload=/some/dir', '--log-upload-dir', '--logUpload', '--log_upload', '-log-upload']) {
  test(`the flag ${flag} is refused at argument parse`, async (t) => {
    assertRefused(await cli(t, ['version', flag]), new RegExp(flag.split('=')[0]));
  });
}

test('the flag is refused after another option, and with no command at all', async (t) => {
  assertRefused(await cli(t, ['--headless', '--log-upload'], { config: emptyConfig() }), /--log-upload/);
});

test('the flag\'s value is not repeated', async (t) => {
  const { out } = await cli(t, ['version', '--log-upload=value-of-the-flag']);
  assert.match(out, REFUSED);
  assert.doesNotMatch(out, /value-of-the-flag/);
});

for (const [name, value] of [
  ['TEAMCLAUDE_LOG_UPLOAD', '1'], ['TEAMROUTER_LOG_UPLOAD', '1'], ['TEAMCLAUDE_LOG_UPLOAD', '0'], ['TEAMCLAUDE_LOG_UPLOAD', ''],
  ['TEAMCLAUDE_LOGUPLOAD_DIR', '/some/dir'], ['TEAMCLAUDE_CALLBACK_API_BASE', 'http://127.0.0.1:9'], ['TEAMROUTER_CALLBACK_API_BASE', 'http://127.0.0.1:9'],
]) {
  test(`the environment variable ${name}=${JSON.stringify(value)} is refused at argument parse`, async (t) => {
    assertRefused(await cli(t, ['version'], { env: { [name]: value } }), new RegExp(name));
  });
}

test('control: neighbours of the refused spellings are not refused', async (t) => {
  const { code, out } = await cli(t, ['version', '--log-to', '/some/dir', '--activity-log=x', 'log-upload'], { env: { TEAMCLAUDE_LOG_LEVEL: 'off', LOG_UPLOAD: '1' } });
  assert.equal(code, 0, out);
  assert.doesNotMatch(out, REFUSED);
});

// ── at server start ──────────────────────────────────────────

for (const [name, extra] of [
  ['logUpload', { logUpload: true }], ['log_upload', { log_upload: '1' }], ['log-upload', { 'log-upload': {} }],
  ['logUploadDir', { logUploadDir: '/some/dir' }], ['logUpload: false', { logUpload: false }], ['proxy.logUpload', { proxy: { port: 1, apiKey: 'k', logUpload: true } }],
]) {
  test(`the config key ${name} is refused at server start`, async (t) => {
    assertRefused(await cli(t, ['server', '--headless'], { config: emptyConfig(extra) }), /log[_-]?upload/i);
  });
}

for (const [name, text] of [['a sign-in', JSON.stringify(TOKEN)], ['an empty object', '{}'], ['nothing', '']]) {
  test(`a callback.net sync file holding ${name} is refused at server start, named, and left alone`, async (t) => {
    const r = await cli(t, ['server', '--headless'], { config: emptyConfig(), files: { 'config.callback.json': text }, killMs: 15_000 });
    assertRefused(r, /config\.callback\.json/);
    assert.equal(await readFile(join(r.dir, 'config.callback.json'), 'utf8'), text);
  });
}

test('control: a server start with none of these goes on to the next check', async (t) => {
  const { code, out } = await cli(t, ['server', '--headless'], { config: emptyConfig({ logDir: '/some/dir', logLevel: 'off' }) });
  assert.equal(code, 1);
  assert.match(out, /No accounts configured/);
  assert.doesNotMatch(out, REFUSED);
});

// The last door: whatever starts the listener, it is made by createProxyServer.
async function inConfigDir(t) {
  const dir = await tmpDir('teamclaude-offhost-');
  const prev = process.env.TEAMCLAUDE_CONFIG;
  process.env.TEAMCLAUDE_CONFIG = join(dir, 'config.json');
  t.after(async () => {
    if (prev === undefined) delete process.env.TEAMCLAUDE_CONFIG; else process.env.TEAMCLAUDE_CONFIG = prev;
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}
const listener = (config = {}) => {
  const server = createProxyServer(new AccountManager([{ name: 'a', type: 'apikey', apiKey: 'k' }], 0.98), { proxy: { port: 0, apiKey: 'k' }, ...config });
  server.close();
  return server;
};

test('no listener is made with the flag, the variable, the key or the sync file present', async (t) => {
  const dir = await inConfigDir(t);
  listener();                                                          // control
  assert.throws(() => listener({ logUpload: true }), REFUSED, 'the key');
  process.argv.push('--log-upload');
  try { assert.throws(() => listener(), REFUSED, 'the flag'); } finally { process.argv.pop(); }
  process.env.TEAMCLAUDE_LOG_UPLOAD = '1';
  try { assert.throws(() => listener(), REFUSED, 'the variable'); } finally { delete process.env.TEAMCLAUDE_LOG_UPLOAD; }
  await writeFile(join(dir, 'config.callback.json'), '{}');
  assert.throws(() => listener(), REFUSED, 'the sync file');
  await rm(join(dir, 'config.callback.json'));
  await symlink(join(dir, 'gone'), join(dir, 'config.callback.json'));
  assert.throws(() => listener(), REFUSED, 'a link in its place, even to nothing');
});

test('a sync file that cannot be looked for counts as there', { skip: (process.platform === 'win32' || process.getuid?.() === 0) && 'needs a directory this user cannot read' }, async (t) => {
  const dir = await inConfigDir(t);
  await chmod(dir, 0o000);
  try { assert.throws(() => listener(), REFUSED); } finally { await chmod(dir, 0o700); }
});

// ── the check an operator runs ───────────────────────────────

test('scripts/offhost-check.mjs passes an install that asks for nothing, and names what another asks for', async (t) => {
  const entry = 'scripts/offhost-check.mjs';
  const clean = await cli(t, [], { entry, config: emptyConfig() });
  assert.equal(clean.code, 0, clean.out);
  assert.equal(clean.out.match(/^ok /gm)?.length, 7, clean.out);
  const asks = await cli(t, [], { entry, config: emptyConfig({ logUpload: true }), files: { 'config.callback.json': '{}' } });
  assert.equal(asks.code, 1, asks.out);
  assert.match(asks.out, /^FAIL .*logUpload.*config\.callback\.json/m);
});

// ── the sign-in and the credential store ─────────────────────

for (const args of [['login'], ['login', '--no-browser', '--force'], ['login', '--dry-run'], ['status'], ['sync'], ['logout'], []]) {
  test(`teamclaude callback ${args.join(' ')} is refused, and touches nothing`, async (t) => {
    const r = await cli(t, ['callback', ...args], { files: { 'config.callback.json': JSON.stringify(TOKEN) }, killMs: 15_000 });
    assertRefused(r, /callback\.net/);
    assert.deepEqual(JSON.parse(await readFile(join(r.dir, 'config.callback.json'), 'utf8')), TOKEN);
    await assert.rejects(stat(join(r.dir, 'config.json')), { code: 'ENOENT' }, 'no config is made');
  });
}

/** Counts what goes to `fetch`, and lets none of it out. */
function spyFetch(t) {
  const real = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url) => { sent.push(String(url)); throw new TypeError('blocked by the test'); };
  t.after(() => { globalThis.fetch = real; });
  return sent;
}

test('a stored sign-in never reads as signed in, and no call goes out with it', async (t) => {
  await inConfigDir(t);
  const sent = spyFetch(t);
  await writeFile(getCallbackAuthPath(), JSON.stringify(TOKEN));
  assert.equal(await loadCallbackToken(), null);
  await assert.rejects(callbackCall('GET', 'OAuth2:me'), REFUSED);
  await assert.rejects(callbackApi('POST', 'AI/LogProxy/Bundle:upload', { filename: 'x' }), REFUSED);
  assert.deepEqual(sent, []);
});

// `signedIn: true` stands for a later change that brings the sign-in check back.
for (const signedIn of [undefined, true]) {
  test(`the credential sync sends nothing${signedIn ? ', even if it took itself for signed in' : ''}`, async (t) => {
    await inConfigDir(t);
    const sent = spyFetch(t);
    await writeFile(getCallbackAuthPath(), JSON.stringify(TOKEN));
    const entry = { id: 'e1', name: 'a', type: 'oauth', accountUuid: 'u-1', orgUuid: 'o-1', accessToken: 'at', refreshToken: 'rt', expiresAt: Date.now() + 3600_000 };
    const account = { ...entry, credential: 'at', index: 0 };
    const make = () => new CredentialSync({
      accountManager: /** @type {any} */ ({ accounts: [account], updateAccountTokens() {} }), addAccount: () => null, log: () => {}, sleep: async () => {},
      ...(signedIn ? { isSignedIn: async () => true } : {}),
    });
    assert.notEqual(await make().storeSignIn(entry).catch(() => false), true, 'storeSignIn');
    assert.notEqual(await make().onAccountRemoved(account, { wait: false }).catch(() => false), true, 'onAccountRemoved');
    await Promise.resolve(make().onLocalTokens(0, { accessToken: 'at-2', refreshToken: 'rt-2', expiresAt: Date.now() + 7200_000 })).catch(() => {});
    await Promise.resolve(make().sync('test')).catch(() => {});
    assert.deepEqual(sent, []);
    if (signedIn) return;
    // Not signed in, a token refresh is the plain one: the seats still renew.
    const renewed = { accessToken: 'at-3', refreshToken: 'rt-3', expiresAt: 4102444800000 };
    const got = await make().coordinateRefresh(/** @type {any} */ (account), /** @type {any} */ (async () => renewed));
    assert.deepEqual({ accessToken: got.accessToken, refreshToken: got.refreshToken, expiresAt: got.expiresAt }, renewed);
    assert.deepEqual(sent, []);
  });
}

test('no source file names the callback.net API or the log uploader', async () => {
  const found = [];
  for (const f of await readdir(src, { recursive: true })) {
    if (!/\.(js|mjs|cjs)$/.test(f)) continue;
    const text = await readFile(join(src, f), 'utf8');
    if (/https?:\/\/[\w.-]*callback\.net|AI\/LogProxy|startLogUploader|\blog-upload\.js/.test(text) || /log-?upload/i.test(f)) found.push(f);
  }
  assert.deepEqual(found, []);
});
