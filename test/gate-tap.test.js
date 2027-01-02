import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, utimesSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpDirSync } from '../test-helpers/tmp.js';

// Flow a4a2a704: on a failure the gate keeps the whole `npm test` TAP, so a file-level not-ok (a test file that exits
// non-zero with no failing subtest) can be read afterwards; it used to be a mktemp file removed on EXIT. It lives under
// the user cache dir (never /tmp, RAM on the gate hosts), is deleted on PASS, and old kept ones are pruned.
const GATE = new URL('../scripts/gate.sh', import.meta.url).pathname;

function repo(t, { testsPass }) {
  const d = tmpDirSync(t, 'gate-tap-');
  mkdirSync(join(d, 'scripts'));
  copyFileSync(GATE, join(d, 'scripts/gate.sh'));
  copyFileSync(new URL('../scripts/run-tests.mjs', import.meta.url), join(d, 'scripts/run-tests.mjs'));   // the gate asks it for the test timeout
  writeFileSync(join(d, 'scripts/typecheck-strict.mjs'), '');
  // a TAP stream whose detail lines (the file-level not-ok's stderr) the gate's own summary never prints
  writeFileSync(join(d, 't.js'), `console.log('TAP version 13');
console.log('# Subtest: test/a.test.js');
console.log(${JSON.stringify(testsPass ? 'ok 1 - test/a.test.js' : 'not ok 1 - test/a.test.js')});
console.log('  stderr: DETAIL-ONLY-IN-THE-FULL-TAP');
console.log('# pass ${testsPass ? 1 : 0}'); console.log('# fail ${testsPass ? 0 : 1}');
process.exit(${testsPass ? 0 : 1});\n`);
  writeFileSync(join(d, 'package.json'), JSON.stringify({ name: 'g', version: '0.0.0', private: true,
    scripts: { test: 'node t.js', lint: 'true', typecheck: 'true' } }));
  const git = (...a) => spawnSync('git', ['-C', d, ...a], { encoding: 'utf8' });
  git('init', '-q'); git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'x');
  return d;
}
function gate(d, cache) {
  const env = { PATH: process.env.PATH ?? '', HOME: d, XDG_CACHE_HOME: cache, TMPDIR: join(d, 'tmpdir') };
  mkdirSync(env.TMPDIR, { recursive: true });
  const r = spawnSync('bash', [join(d, 'scripts/gate.sh'), 'HEAD'], { cwd: d, env, encoding: 'utf8' });
  const tapDir = join(cache, 'teamclaude-gate');
  const kept = existsSync(tapDir) ? readdirSync(tapDir).filter((f) => f.startsWith('tap-')) : [];
  return { ...r, all: r.stdout + r.stderr, tapDir, kept, tmp: readdirSync(env.TMPDIR) };
}

test('a failing gate keeps the full npm test TAP under the user cache dir and names it before the FAILED line', (t) => {
  const d = repo(t, { testsPass: false }), cache = join(d, 'cache');
  const r = gate(d, cache);
  assert.equal(r.status, 1, r.all);
  assert.equal(r.kept.length, 1, `one TAP kept in ${r.tapDir}: ${r.all}`);
  const p = join(r.tapDir, r.kept[0]);
  assert.match(readFileSync(p, 'utf8'), /DETAIL-ONLY-IN-THE-FULL-TAP/, 'the whole stream, not the summary');
  assert.equal(statSync(p).mode & 0o777, 0o600, 'readable by its owner only');
  assert.ok(r.stderr.includes(`gate: full TAP kept at ${p}`), r.stderr);
  const last = r.stderr.trimEnd().split('\n').pop();
  assert.match(last, /^gate: FAILED at tests /, 'the FAILED line stays the last line');
  assert.deepEqual(r.tmp, [], 'nothing left in TMPDIR');
});

test('a passing gate leaves no TAP behind', (t) => {
  const d = repo(t, { testsPass: true }), cache = join(d, 'cache');
  const r = gate(d, cache);
  assert.equal(r.status, 0, r.all);
  assert.match(r.stdout.trimEnd().split('\n').pop(), /^gate: PASS on /);
  assert.deepEqual(r.kept, []);
  assert.deepEqual(r.tmp, []);
});

test('kept TAPs older than 14 days are pruned at the next run; newer ones stay', (t) => {
  const d = repo(t, { testsPass: true }), cache = join(d, 'cache'), dir = join(cache, 'teamclaude-gate');
  mkdirSync(dir, { recursive: true });
  const old = join(dir, 'tap-aaaaaaa-20261101-000000-1.log'), recent = join(dir, 'tap-bbbbbbb-20261225-000000-1.log'), other = join(dir, 'notes.txt');
  for (const f of [old, recent, other]) writeFileSync(f, 'x');
  const day = 86_400;
  utimesSync(old, Date.now() / 1000 - 15 * day, Date.now() / 1000 - 15 * day);
  utimesSync(other, Date.now() / 1000 - 15 * day, Date.now() / 1000 - 15 * day);
  utimesSync(recent, Date.now() / 1000 - 2 * day, Date.now() / 1000 - 2 * day);
  const r = gate(d, cache);
  assert.equal(r.status, 0, r.all);
  assert.equal(existsSync(old), false, 'a 15-day-old TAP is pruned');
  assert.equal(existsSync(recent), true, 'a 2-day-old TAP stays');
  assert.equal(existsSync(other), true, 'only tap-*.log files are touched');
});
