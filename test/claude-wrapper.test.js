// scripts/claude-wrapper.sh is the `claude` on familiar's and wakizashi's PATH.
// When the local forwarder (127.0.0.1:3456) does not answer it must refuse to
// start rather than run on the host's own login, a seat outside the pool
// (2026-11-14). These tests run the real script against a fake claude binary.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync, chmodSync, rmSync, mkdirSync, existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpDirSync } from '../test-helpers/tmp.js';

const WRAPPER = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'claude-wrapper.sh');
const dir = tmpDirSync('tc-wrapper-');
after(() => rmSync(dir, { recursive: true, force: true }));

// The fake claude prints its args and the proxy env it was handed.
const fake = join(dir, 'fake-claude');
writeFileSync(fake, '#!/bin/sh\necho "ARGC=$#"\nfor a in "$@"; do echo "ARG=[$a]"; done\necho "HTTPS_PROXY=${HTTPS_PROXY:-unset}"\necho "ALL_PROXY=${ALL_PROXY:-unset}"\necho "CA=${NODE_EXTRA_CA_CERTS:-unset}"\necho "BASE=${ANTHROPIC_BASE_URL:-unset}"\necho "MODEL=${ANTHROPIC_MODEL-unset}"\necho "NOPROXY=${NO_PROXY-unset}"\necho "noproxy=${no_proxy-unset}"\n');
chmodSync(fake, 0o755);

const listen = () => new Promise((resolve) => {
  const srv = createServer((s) => s.destroy());
  srv.listen(0, '127.0.0.1', () => resolve(srv));
});
// A port nothing listens on: bind one, then close it.
const closedPort = async () => {
  const srv = await listen();
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
};

function run(port, extraEnv = {}) {
  const env = {
    PATH: process.env.PATH, HOME: dir,
    TEAMCLAUDE_PROXY_PORT: String(port), TEAMCLAUDE_REAL_CLAUDE: fake,
    ANTHROPIC_BASE_URL: 'http://stale.example', ...extraEnv,
  };
  return spawnSync('sh', [WRAPPER, '-p', 'hi there', ''], { env, encoding: 'utf8', timeout: 10_000 });
}

test('proxy up: claude runs through it with the CA, ANTHROPIC_BASE_URL cleared, args intact', async () => {
  const srv = await listen();
  try {
    const { port } = srv.address();
    const r = run(port);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^ARGC=3\nARG=\[-p\]\nARG=\[hi there\]\nARG=\[\]$/m);
    assert.match(r.stdout, new RegExp(`^HTTPS_PROXY=http://127\\.0\\.0\\.1:${port}$`, 'm'));
    assert.match(r.stdout, new RegExp(`^CA=${dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/\\.config/teamclaude-ca\\.pem$`, 'm'));
    assert.match(r.stdout, /^BASE=unset$/m);
    assert.equal(r.stderr, '');
  } finally { await new Promise((res) => srv.close(res)); }
});

// Row 81431e0 (2026-12-25): a LAN name under .lan (familiar.lan) went through the proxy and read a 502/404 that
// looked like the target's own. The bypass list carries the .lan suffix beside .local, in both spellings.
test('proxy up: NO_PROXY and no_proxy are the same list, with the .lan and .local suffixes and the bare LAN names', async () => {
  const srv = await listen();
  try {
    const { port } = srv.address();
    const r = run(port);
    assert.equal(r.status, 0, r.stderr);
    const upper = r.stdout.match(/^NOPROXY=(.*)$/m)?.[1];
    const lower = r.stdout.match(/^noproxy=(.*)$/m)?.[1];
    assert.ok(upper && upper !== 'unset', r.stdout);
    assert.equal(lower, upper);
    const entries = upper.split(',');
    for (const e of ['localhost', '127.0.0.1', '.local', '.lan', 'familiar']) assert.ok(entries.includes(e), `${e} missing from ${upper}`);
    assert.ok(!entries.includes('*'), upper);
  } finally { await new Promise((res) => srv.close(res)); }
});

test('proxy down: refuses to start (exit 69) with one line naming the opt-in, never runs claude', async () => {
  const port = await closedPort();
  const r = run(port);
  assert.equal(r.status, 69);
  assert.equal(r.stdout, '', 'the fake claude must not have run');
  assert.equal(r.stderr, `[claude] teamclaude proxy :${port} down; set TEAMCLAUDE_ALLOW_DIRECT=1 to run on the seat\n`);
});

test('proxy down + TEAMCLAUDE_ALLOW_DIRECT=1: runs on the own login and says so', async () => {
  const port = await closedPort();
  const r = run(port, { TEAMCLAUDE_ALLOW_DIRECT: '1' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^HTTPS_PROXY=unset$/m);
  assert.match(r.stderr, /teamclaude proxy :\d+ down; TEAMCLAUDE_ALLOW_DIRECT=1, so running on .+'s own login, outside the pool/);
});

test('only the literal value 1 opts in: TEAMCLAUDE_ALLOW_DIRECT=0 or yes still refuses', async () => {
  const port = await closedPort();
  for (const v of ['0', 'yes', '']) {
    const r = run(port, { TEAMCLAUDE_ALLOW_DIRECT: v });
    assert.equal(r.status, 69, `value ${JSON.stringify(v)}`);
    assert.equal(r.stdout, '');
  }
});

test('TEAMCLAUDE_BYPASS skips an up proxy and says so on stderr', async () => {
  const srv = await listen();
  try {
    const r = run(srv.address().port, { TEAMCLAUDE_BYPASS: '1' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^HTTPS_PROXY=unset$/m);
    assert.match(r.stderr, /TEAMCLAUDE_BYPASS set: running on .+'s own login, outside the teamclaude pool/);
  } finally { await new Promise((res) => srv.close(res)); }
});

test('the direct paths drop inherited proxy settings', async () => {
  const inherited = { HTTPS_PROXY: 'http://127.0.0.1:9', ALL_PROXY: 'http://127.0.0.1:9' };
  const srv = await listen();
  try {
    const r = run(srv.address().port, { TEAMCLAUDE_BYPASS: '1', ...inherited });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^HTTPS_PROXY=unset\nALL_PROXY=unset$/m);
  } finally { await new Promise((res) => srv.close(res)); }
  const r = run(await closedPort(), { TEAMCLAUDE_ALLOW_DIRECT: '1', ...inherited });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^HTTPS_PROXY=unset\nALL_PROXY=unset$/m);
});

test('a port that is not a number is refused before any shell sees it', () => {
  // The value would run the real claude if it reached bash -c as source text.
  const r = run('1; exec "$TEAMCLAUDE_REAL_CLAUDE" #');
  assert.equal(r.status, 64);
  assert.equal(r.stdout, '', 'the fake claude must not have run');
  assert.match(r.stderr, /TEAMCLAUDE_PROXY_PORT must be a port number/);
});

// The host's model (claude-code-switcher row 1c891223): cc writes one line to ~/.config/claude-code/model, never to the
// tracked settings.json; the wrapper exports it as ANTHROPIC_MODEL when that is unset. Only a model id passes.
const modelDir = join(dir, '.config', 'claude-code');
const modelFile = join(modelDir, 'model');
const setModel = (text) => { mkdirSync(modelDir, { recursive: true }); writeFileSync(modelFile, text); };

test('host model file: exported as ANTHROPIC_MODEL on every path (proxy, bypass, allow-direct)', async () => {
  setModel('claude-opus-5-5\n');
  try {
    const srv = await listen();
    try {
      for (const extra of [{}, { TEAMCLAUDE_BYPASS: '1' }]) {
        const r = run(srv.address().port, extra);
        assert.equal(r.status, 0, r.stderr);
        assert.match(r.stdout, /^MODEL=claude-opus-5-5$/m);      }
    } finally { await new Promise((res) => srv.close(res)); }
    const r = run(await closedPort(), { TEAMCLAUDE_ALLOW_DIRECT: '1' });
    assert.match(r.stdout, /^MODEL=claude-opus-5-5$/m);
  } finally { rmSync(modelFile, { force: true }); }
});

test('host model file: an ANTHROPIC_MODEL already set wins, even an empty one', async () => {
  setModel('claude-opus-5-5\n');
  const srv = await listen();
  try {
    let r = run(srv.address().port, { ANTHROPIC_MODEL: 'claude-haiku-5-5' });
    assert.match(r.stdout, /^MODEL=claude-haiku-5-5$/m);
    r = run(srv.address().port, { ANTHROPIC_MODEL: '' });
    assert.match(r.stdout, /^MODEL=$/m);
  } finally { await new Promise((res) => srv.close(res)); rmSync(modelFile, { force: true }); }
});

test('host model file: every provider id shape passes; no file leaves ANTHROPIC_MODEL unset', async () => {
  const srv = await listen();
  try {
    let r = run(srv.address().port);
    assert.match(r.stdout, /^MODEL=unset$/m);
    for (const id of ['us.anthropic.claude-opus-5-5', 'claude-opus-4-5@20251101', 'claude-sonnet-4-5-20250929[1m]', 'deepseek-r1:70b', 'library/qwen3',
      'claude-' + 'x'.repeat(121)]) {   // the last is exactly 128: the cap is inclusive
      setModel(id + '\n');
      r = run(srv.address().port);
      assert.equal(r.status, 0, r.stderr);
      assert.ok(r.stdout.includes('\nMODEL=' + id + '\n'), id + ': ' + r.stdout);
    }
  } finally { await new Promise((res) => srv.close(res)); rmSync(modelFile, { force: true }); }
});

test('host model file: shell text, spaces, a leading dash or an over-long line are never exported and never run', async () => {
  const pwned = join(dir, 'PWNED');
  const srv = await listen();
  try {
    const hostile = ['claude-x$(touch ' + pwned + ')', 'claude-x`touch ' + pwned + '`', 'a b', '-rf', 'claude;id',
      'claude|id', "claude'x", '$HOME', 'x'.repeat(129), '', '[1m]',
      // brackets only as one [1m] suffix, the rule cc and its dry-run plan apply (switcher PR 17 xreview r2 #2)
      'foo[2m]', 'x[1m][1m]', 'claude[1m]x', 'a]b', 'a[b', 'claude-opus-5-5[1m'];
    for (const bad of hostile) {
      setModel(bad + '\n');
      const r = run(srv.address().port);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /^MODEL=unset$/m, JSON.stringify(bad));
    }
    setModel('claude-opus-5-5\n$(touch ' + pwned + ')\n');
    const r = run(srv.address().port);
    assert.match(r.stdout, /^MODEL=claude-opus-5-5$/m, 'only the first line is read');
    assert.equal(existsSync(pwned), false, 'no injected command ran');
  } finally { await new Promise((res) => srv.close(res)); rmSync(modelFile, { force: true }); }
});
