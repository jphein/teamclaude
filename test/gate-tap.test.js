import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, utimesSync, existsSync, chmodSync, symlinkSync } from 'node:fs';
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

// Flow 4778a789 (#232 r1 N1, nit): the TAP dir is the user's own and closed, and the TAP is made with a name no one can
// guess (mktemp, O_EXCL, 0600), so a symlink planted at the next name cannot be followed; an empty TAP is not kept.
function failingRepo(t, script) {
  const d = repo(t, { testsPass: false });
  writeFileSync(join(d, 't.js'), script);
  writeFileSync(join(d, '.npmrc'), 'loglevel=silent\n');   // no npm banner: the TAP file stays 0 bytes
  spawnSync('git', ['-C', d, 'add', '.npmrc'], { encoding: 'utf8' });
  spawnSync('git', ['-C', d, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qam', 'y'], { encoding: 'utf8' });
  return d;
}

test('an existing TAP dir that others can write is closed to its owner (0700) before any TAP is made', (t) => {
  const d = repo(t, { testsPass: false }), cache = join(d, 'cache'), dir = join(cache, 'teamclaude-gate');
  mkdirSync(dir, { recursive: true }); chmodSync(dir, 0o777);
  const r = gate(d, cache);
  assert.equal(r.status, 1, r.all);
  assert.equal(statSync(dir).mode & 0o777, 0o700, `the dir is closed: ${r.all}`);
  assert.equal(r.kept.length, 1, r.all);
});

test('a TAP dir that is a symlink is refused (exit 2, said), and nothing is written where it points', (t) => {
  const d = repo(t, { testsPass: false }), cache = join(d, 'cache'), elsewhere = join(d, 'elsewhere');
  mkdirSync(cache, { recursive: true }); mkdirSync(elsewhere);
  symlinkSync(elsewhere, join(cache, 'teamclaude-gate'));
  const r = gate(d, cache);
  assert.equal(r.status, 2, r.all);
  assert.match(r.stderr, /gate: .*teamclaude-gate.*(symlink|not yours)/, r.stderr);
  assert.deepEqual(readdirSync(elsewhere), [], 'nothing written through the link');
  assert.doesNotMatch(r.all, /── gate: tests/, 'no step ran');
});

test('the kept TAP has an unguessable name (mktemp), not the pid', (t) => {
  const d = repo(t, { testsPass: false }), cache = join(d, 'cache');
  const r = gate(d, cache);
  assert.equal(r.kept.length, 1, r.all);
  assert.match(r.kept[0], /^tap-[0-9a-f]+-\d{8}-\d{6}-[A-Za-z0-9]{6}\.log$/, r.kept[0]);
  assert.ok(!r.kept[0].endsWith(`-${r.pid}.log`), `the name is not the gate's pid: ${r.kept[0]}`);
});

test('a failing gate whose npm test printed nothing keeps no TAP and names none', (t) => {
  const d = failingRepo(t, 'process.exit(1);\n'), cache = join(d, 'cache');
  const r = gate(d, cache);
  assert.equal(r.status, 1, r.all);
  assert.deepEqual(r.kept, [], `an empty TAP is not kept: ${r.all}`);
  assert.doesNotMatch(r.stderr, /full TAP kept/, r.stderr);
  assert.match(r.stderr.trimEnd().split('\n').pop(), /^gate: FAILED at tests /);
});
