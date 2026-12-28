import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpDirSync } from '../test-helpers/tmp.js';

// Fleet row d313214f (2026-12-28): `npm test` read a test file that registers
// no test with node:test as a PASS. `node --test` reports such a file as one
// passing test named for the file itself, so a file that forgets to call
// test()/describe() was green ("# tests 1 # pass 1 # fail 0"). The runner now
// fails the run on such a file and names it.

const root = fileURLToPath(new URL('..', import.meta.url));

/** @param {string[]} files */
function runner(files) {
  const env = { ...process.env };
  // A top-level `npm test`, not a child reporting to this test process.
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, ['scripts/run-tests.mjs', ...files], { cwd: root, encoding: 'utf8', env });
  return { status: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

/** @param {import('node:test').TestContext} t */
function fixtures(t) {
  const dir = tmpDirSync(t, 'teamclaude-empty-file-');
  const empty = join(dir, 'unregistered.test.js');
  const one = join(dir, 'one.test.js');
  const suite = join(dir, 'suite.test.js');
  // the positive control of the row: a function that would fail, never registered
  writeFileSync(empty, 'export function test_control() { throw new Error("never registered"); }\n');
  writeFileSync(one, "import { test } from 'node:test';\ntest('one', () => {});\n");
  writeFileSync(suite, "import { describe, it } from 'node:test';\ndescribe('group', () => { it('inside', () => {}); });\n");
  return { empty, one, suite };
}

test('a test file that registers no test fails the run, and the run names it', (t) => {
  const { empty } = fixtures(t);
  const r = runner([empty]);
  assert.notEqual(r.status, 0, `a file with no registered test must not pass:\n${r.out}`);
  const named = r.out.split('\n').filter((l) => l.includes(empty) && /no test/.test(l));
  assert.ok(named.length > 0, `a line names ${empty} as registering no test:\n${r.out}`);
});

test('control: a file with one passing test still exits 0, and no file is named as empty', (t) => {
  const { one } = fixtures(t);
  const r = runner([one]);
  assert.equal(r.status, 0, r.out);
  assert.doesNotMatch(r.out, /registers no test/);
});

test('control: a file whose only tests are inside describe() still exits 0', (t) => {
  const { suite } = fixtures(t);
  const r = runner([suite]);
  assert.equal(r.status, 0, r.out);
  assert.doesNotMatch(r.out, /registers no test/);
});

test('a run of a good file and an empty one fails, naming only the empty one', (t) => {
  const { empty, one } = fixtures(t);
  const r = runner([one, empty]);
  assert.notEqual(r.status, 0, r.out);
  const named = r.out.split('\n').filter((l) => /registers no test/.test(l));
  assert.ok(named.some((l) => l.includes(empty)), `the empty file is named:\n${r.out}`);
  assert.ok(!named.some((l) => l.includes(one)), `the good file is not named:\n${r.out}`);
});

test('control: a file whose one real test carries the file name itself is not empty', (t) => {
  const dir = tmpDirSync(t, 'teamclaude-empty-file-');
  const named = join(dir, 'named.test.js');
  // node 22+ names the file-level result by the path relative to the working directory, node 20 by the absolute path
  writeFileSync(named, `import { test } from 'node:test';\nimport { relative } from 'node:path';\ntest(relative(process.cwd(), ${JSON.stringify(named)}), () => {});\ntest(${JSON.stringify(named)}, () => {});\ntest('named.test.js', () => {});\n`);
  const r = runner([named]);
  assert.equal(r.status, 0, r.out);
  assert.doesNotMatch(r.out, /registers no test/);
});

test('the default output is the reporter node picks by itself off a terminal (tap before node 23, which gate.sh reads)', (t) => {
  const { one } = fixtures(t);
  const r = runner([one]);
  assert.equal(r.status, 0, r.out);
  const major = Number(process.versions.node.split('.')[0]);
  if (major >= 23) assert.match(r.out, /^ℹ tests 1$/m);
  else assert.match(r.out, /^# tests 1$/m);
});
