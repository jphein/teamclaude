// No test makes a scratch directory that outlives it (2026-12-20). `node --test
// test/x.test.js` run directly does not get run-tests.mjs's per-run TMPDIR, and
// about 1,600 test directories were left in a 512 MB RAM-backed /tmp. Every
// test directory comes from test-helpers/tmp.js (tmpDir / tmpDirSync), which
// removes it; a direct mkdtemp or mkdtempSync call in test/ or test-helpers/ is
// refused here. A call inside a directory that is itself from tmpDir may stay,
// marked on its line with `tmp-cleanup: inside <that dir>`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { tmpDir, tmpDirSync } from '../test-helpers/tmp.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const CALL = /\bmkdtemp(Sync)?\s*\(/;

function files(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) { if (name !== 'fixtures' && name !== 'node_modules') out.push(...files(p)); }
    else if (/\.(c|m)?js$/.test(name)) out.push(p);
  }
  return out;
}

/** Every line of a test or helper file that calls mkdtemp directly without the marker. */
export function directCalls(paths) {
  const hits = [];
  for (const p of paths) {
    const rel = relative(root, p);
    // the helper itself, and this file (its control test's fixtures are the call shapes)
    if (rel === join('test-helpers', 'tmp.js') || rel === join('test', 'tmp-cleanup-guard.test.js')) continue;
    readFileSync(p, 'utf8').split('\n').forEach((line, i) => {
      if (CALL.test(line) && !/tmp-cleanup: inside \S/.test(line)) hits.push(`${rel}:${i + 1}`);
    });
  }
  return hits;
}

test('no test or helper calls mkdtemp directly: every scratch directory comes from test-helpers/tmp.js', () => {
  const hits = directCalls([...files(join(root, 'test')), ...files(join(root, 'test-helpers'))]);
  assert.deepEqual(hits, [], `direct mkdtemp calls (use tmpDir/tmpDirSync from test-helpers/tmp.js):\n${hits.join('\n')}`);
});

test('the guard sees a direct call, the sync form, a spaced call, and honours the marker (control)', () => {
  const lines = [
    "const d = await mkdtemp(join(tmpdir(), 'x-'));",
    "const d = mkdtempSync(join(tmpdir(), 'x-'));",
    "const d = fs.mkdtempSync (path.join(os.tmpdir(), 'x-'));",
    "const d = mkdtempSync(join(home, 'x-')); // tmp-cleanup: inside home",
    "import { mkdtemp } from 'node:fs/promises';",
  ];
  const hits = lines.filter((l) => CALL.test(l) && !/tmp-cleanup: inside \S/.test(l));
  assert.equal(hits.length, 3);
});

test('tmpDir(t, prefix) and tmpDirSync(t, prefix) make the directory and remove it in t.after', async () => {
  const after = [];
  const t = { after: (fn) => after.push(fn) };
  const a = await tmpDir(t, 'tc-tmp-guard-');
  const b = tmpDirSync(t, 'tc-tmp-guard-');
  assert.ok(statSync(a).isDirectory() && statSync(b).isDirectory());
  assert.equal(after.length, 2);
  for (const fn of after) await fn();
  assert.throws(() => statSync(a), { code: 'ENOENT' });
  assert.throws(() => statSync(b), { code: 'ENOENT' });
});

test('tmpDir(prefix) with no test context is removed when the process exits', async () => {
  const helper = new URL('../test-helpers/tmp.js', import.meta.url).href;
  const code = `const m = await import(${JSON.stringify(helper)}); const a = await m.tmpDir('tc-tmp-guard-'); const b = m.tmpDirSync('tc-tmp-guard-'); console.log(a); console.log(b);`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const made = r.stdout.trim().split('\n');
  assert.equal(made.length, 2);
  for (const d of made) assert.throws(() => statSync(d), { code: 'ENOENT' }, `${d} outlived its process`);
});

test('tmpDir refuses a missing prefix and a t without after', async () => {
  await assert.rejects(() => tmpDir({ after() {} }), TypeError);
  assert.throws(() => tmpDirSync({}, 'x-'), TypeError);
});

test('an absolute prefix is taken as it is, not joined to TMPDIR, and still removed', async () => {
  const after = [];
  const t = { after: (fn) => after.push(fn) };
  const a = await tmpDir(t, '/tmp/tc-tmp-abs-');
  const b = tmpDirSync(t, '/tmp/tc-tmp-abs-');
  for (const d of [a, b]) assert.ok(d.startsWith('/tmp/tc-tmp-abs-') && statSync(d).isDirectory(), d);
  for (const fn of after) await fn();
  for (const d of [a, b]) assert.throws(() => statSync(d), { code: 'ENOENT' });
});
