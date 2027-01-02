// The per-file test timeout is TEAMCLAUDE_TEST_TIMEOUT_MS when set (a positive integer up to 1800000), else 120000.
// `node --test --test-timeout` bounds each test FILE as a whole, not only each subtest: on a gate host at load 30-40 the
// check files and mitm.test.js ran past 120 s in total while every subtest passed in 4-12 s, and every teamclaude gate
// failed on files its diff never touched (gates of PRs 205, 206, 226). A bad value is refused (exit 2) before any test
// runs, never quietly replaced by the default; the gate prints the timeout it used in its first lines.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { tmpDirSync } from '../test-helpers/tmp.js';

const root = fileURLToPath(new URL('..', import.meta.url));

/** A test file of three 700 ms parts: each part is short, the file takes ~2.1 s. It writes `ran` when it starts. */
function slowFile(t) {
  const dir = tmpDirSync(t, 'teamclaude-timeout-probe-');
  const file = join(dir, 'slow.test.js'), ran = join(dir, 'ran');
  writeFileSync(file, [
    "import { test } from 'node:test';",
    "import { writeFileSync } from 'node:fs';",
    `writeFileSync(${JSON.stringify(ran)}, 'x');`,
    'const nap = (ms) => new Promise((r) => setTimeout(r, ms));',
    "for (const i of [1, 2, 3]) test(`part ${i}`, async () => { await nap(700); });",
    '',
  ].join('\n'));
  return { file, ran };
}

/** @param {string[]} args @param {Record<string, string | undefined>} set */
function runner(args, set) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;                        // a top-level `node --test`, not a child reporting to this one
  delete env.TEAMCLAUDE_TEST_TIMEOUT_MS;
  for (const [k, v] of Object.entries(set)) if (v !== undefined) env[k] = v;
  const r = spawnSync(process.execPath, ['scripts/run-tests.mjs', ...args], { cwd: root, encoding: 'utf8', env });
  return { ...r, all: r.stdout + r.stderr };
}

test('a test file that runs past a small TEAMCLAUDE_TEST_TIMEOUT_MS fails, though every part of it passes', (t) => {
  const { file } = slowFile(t);
  const r = runner([file], { TEAMCLAUDE_TEST_TIMEOUT_MS: '1200' });
  assert.notEqual(r.status, 0, r.all);
  assert.match(r.all, /timed out after 1200ms/, 'the file-level timeout is the one set');
});

test('the same file passes with a larger TEAMCLAUDE_TEST_TIMEOUT_MS', (t) => {
  const { file } = slowFile(t);
  const r = runner([file], { TEAMCLAUDE_TEST_TIMEOUT_MS: '30000' });
  assert.equal(r.status, 0, r.all);
});

for (const bad of ['', 'abc', '0', '-5', '1.5', '1e5', ' 3000', '3000ms', '1800001', '0120000']) {
  test(`TEAMCLAUDE_TEST_TIMEOUT_MS=${JSON.stringify(bad)} is refused before any test runs`, (t) => {
    const { file, ran } = slowFile(t);
    const r = runner([file], { TEAMCLAUDE_TEST_TIMEOUT_MS: bad });
    assert.equal(r.status, 2, r.all);
    assert.match(r.stderr, /TEAMCLAUDE_TEST_TIMEOUT_MS/, 'the refusal names the variable');
    assert.equal(existsSync(ran), false, 'no test file ran');
  });
}

test('--print-timeout prints the timeout in use: 120000 when unset, the value when set, up to 1800000', () => {
  for (const [set, want] of [[undefined, '120000'], ['5000', '5000'], ['1800000', '1800000']]) {
    const r = runner(['--print-timeout'], { TEAMCLAUDE_TEST_TIMEOUT_MS: set });
    assert.equal(r.status, 0, `${set}: ${r.all}`);
    assert.equal(r.stdout, `${want}\n`, `${set}`);
  }
  const r = runner(['--print-timeout'], { TEAMCLAUDE_TEST_TIMEOUT_MS: 'x' });
  assert.equal(r.status, 2, r.all);
});

/** A repo holding gate.sh and run-tests.mjs; `npm test` is a stub that passes. */
function gateRepo(t) {
  const d = tmpDirSync(t, 'gate-timeout-');
  mkdirSync(join(d, 'scripts'));
  for (const f of ['gate.sh', 'run-tests.mjs']) copyFileSync(join(root, 'scripts', f), join(d, 'scripts', f));
  writeFileSync(join(d, 'scripts/typecheck-strict.mjs'), '');
  writeFileSync(join(d, 't.js'), "console.log('# pass 1'); console.log('# fail 0');\n");
  writeFileSync(join(d, 'package.json'), JSON.stringify({ name: 'g', version: '0.0.0', private: true,
    scripts: { test: 'node t.js', lint: 'true', typecheck: 'true' } }));
  const git = (/** @type {string[]} */ ...a) => spawnSync('git', ['-C', d, ...a], { encoding: 'utf8' });
  git('init', '-q'); git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'x');
  return d;
}
/** @param {string} d @param {string | undefined} timeout */
function gate(d, timeout) {
  /** @type {Record<string, string>} */
  const env = { PATH: process.env.PATH ?? '', HOME: d, XDG_CACHE_HOME: join(d, 'cache'), TMPDIR: join(d, 'tmpdir') };
  if (timeout !== undefined) env.TEAMCLAUDE_TEST_TIMEOUT_MS = timeout;
  mkdirSync(env.TMPDIR, { recursive: true });
  const r = spawnSync('bash', [join(d, 'scripts/gate.sh'), 'HEAD'], { cwd: d, env, encoding: 'utf8' });
  return { ...r, all: r.stdout + r.stderr };
}

test('the gate prints the per-file test timeout it used before its first step', (t) => {
  const d = gateRepo(t);
  for (const [set, want] of [[undefined, '120000'], ['600000', '600000']]) {
    const r = gate(d, set);
    assert.equal(r.status, 0, r.all);
    const lines = r.stdout.split('\n');
    const at = lines.findIndex((l) => l === `gate: per-file test timeout ${want} ms`);
    assert.ok(at >= 0, `${set}: ${r.stdout}`);
    assert.ok(at < lines.findIndex((l) => l.startsWith('── gate: tests')), 'before the tests step');
  }
});

test('the gate refuses a bad TEAMCLAUDE_TEST_TIMEOUT_MS before running anything', (t) => {
  const d = gateRepo(t);
  const r = gate(d, 'soon');
  assert.equal(r.status, 2, r.all);
  assert.match(r.stderr, /TEAMCLAUDE_TEST_TIMEOUT_MS/);
  assert.doesNotMatch(r.stdout, /── gate: tests/);
});
