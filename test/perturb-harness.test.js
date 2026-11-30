// The perturbation harness's verdict (scripts/perturb-mitm-chain.sh --judge). A guard counts as covered only when its
// mutation's run is RED, so a run that did not COMPLETE must never read as green: round 9's F2 reported 61 of the
// baseline's 73 tests with "# fail 0" and was called green by a harness that counted only failures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const harness = new URL('../scripts/perturb-mitm-chain.sh', import.meta.url).pathname;
/** @param {string} tap @param {number} rc @param {number} base */
function judge(tap, rc, base) {
  const dir = mkdtempSync(join(tmpdir(), 'tc-judge-'));
  try {
    writeFileSync(join(dir, 'out.tap'), tap);
    const r = spawnSync('sh', [harness, '--judge', join(dir, 'out.tap'), String(rc), String(base)], { encoding: 'utf8' });
    return { green: r.status === 0, line: r.stdout.trim() };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const summary = (/** @type {Record<string, number>} */ c) => Object.entries(c).map(([k, v]) => `# ${k} ${v}`).join('\n') + '\n';

test('a complete clean run is green', () => {
  const r = judge(`ok 1 - a\n${summary({ tests: 73, pass: 73, fail: 0, cancelled: 0 })}`, 0, 73);
  assert.equal(r.green, true, r.line);
});

for (const [what, tap, rc] of /** @type {Array<[string, string, number]>} */ ([
  ['a failed test', summary({ tests: 73, pass: 72, fail: 1, cancelled: 0 }), 1],
  ['round 9\'s F2: fewer tests than the baseline, none failed', summary({ tests: 61, pass: 61, fail: 0, cancelled: 0 }), 0],
  ['a cancelled test (a file that timed out)', summary({ tests: 73, pass: 72, fail: 0, cancelled: 1 }), 0],
  ['a non-zero exit with a clean summary', summary({ tests: 73, pass: 73, fail: 0, cancelled: 0 }), 1],
  ['no summary at all (the runner was killed)', 'ok 1 - a\nok 2 - b\n', 137],
])) {
  test(`a run with ${what} is RED`, () => {
    const r = judge(tap, rc, 73);
    assert.equal(r.green, false, `judged green: ${r.line}`);
    assert.match(r.line, /^RED /);
  });
}

// The harness restores each mutation with `git checkout -- <file>`, which would also discard uncommitted work: it never
// starts on a dirty tree, and leaves the uncommitted change exactly as it was.
test('the harness refuses to start on a tree with uncommitted changes, touching nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tc-perturb-dirty-'));
  try {
    const g = (...a) => spawnSync('git', a, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
    g('init', '-q');
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'src', 'mitm.js'), 'committed\n');
    g('add', 'src/mitm.js'); g('commit', '-q', '-m', 'x');
    writeFileSync(join(dir, 'src', 'mitm.js'), 'uncommitted work\n');
    const r = spawnSync('sh', [harness], { cwd: dir, encoding: 'utf8', timeout: 30_000 });
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /uncommitted changes.*commit first/);
    assert.equal(readFileSync(join(dir, 'src', 'mitm.js'), 'utf8'), 'uncommitted work\n', 'the uncommitted change was discarded');
    assert.doesNotMatch(r.stdout, /baseline/, 'a run started');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
