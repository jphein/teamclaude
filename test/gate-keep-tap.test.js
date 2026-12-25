import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpDir } from '../test-helpers/tmp.js';

// scripts/gate.sh wrote npm test's whole TAP to a temp file and removed it on exit, so a failed gate kept only the
// "# fail" count and the bare "not ok" lines: a file-level "not ok 46 - test/…" could not be read afterwards (no
// failureType, duration_ms or error). A failing run now keeps the TAP and names it; a passing run leaves nothing.
// Where: $GATE_LOG_DIR (an absolute path to an existing directory) or, unset, <checkout>.gate-logs/ BESIDE the
// checkout, which outlives both callers' cleanup (a job's `rm -rf` of its clone, the remote gate's `git clean -x`).
const GATE = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'gate.sh');

const STUB_NPM = `#!/bin/bash
echo "$*" >> "$STUB_DIR/npm.calls"
if [ "$1" = test ]; then
  printf '%s\\n' 'TAP version 13' '# Subtest: fixture.test.js' 'not ok 1 - fixture.test.js' '  ---' \\
    '  duration_ms: 1234.5' "  failureType: 'testCodeFailure'" "  error: 'FIXTURE-BOOM'" '  ...' '1..1' '# pass 0' '# fail 1' '# skipped 0'
  [ "\${STUB_TEST_RC:-1}" = 0 ] && { printf '%s\\n' 'TAP version 13' 'ok 1 - fixture.test.js' '# pass 1' '# fail 0' '# skipped 0'; }
  exit "\${STUB_TEST_RC:-1}"
fi
exit 0
`;

async function fixture(t) {
  const root = await tmpDir(t, 'tc-gate-tap-');
  const repo = join(root, 'repo');
  const bin = join(root, 'bin');
  mkdirSync(join(repo, 'scripts'), { recursive: true });
  mkdirSync(bin);
  mkdirSync(join(root, 'home'));
  copyFileSync(GATE, join(repo, 'scripts', 'gate.sh'));
  writeFileSync(join(repo, 'scripts', 'typecheck-strict.mjs'), 'process.exit(0)\n');
  writeFileSync(join(bin, 'npm'), STUB_NPM);
  chmodSync(join(bin, 'npm'), 0o755);
  const git = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: repo, encoding: 'utf8' });
  git('init', '-q');
  git('add', 'scripts');
  git('commit', '-qm', 'fixture');
  return { root, repo, bin, git };
}

function gate(fx, env = {}) {
  const r = spawnSync('bash', ['scripts/gate.sh', 'HEAD'], {
    cwd: fx.repo,
    encoding: 'utf8',
    env: { PATH: `${fx.bin}:${process.env.PATH ?? ''}`, HOME: join(fx.root, 'home'), STUB_DIR: fx.root, ...env }
  });
  const out = `${r.stdout}${r.stderr}`;
  const kept = /^gate: TAP kept: (\S+)/m.exec(out)?.[1] ?? null;
  return { status: r.status, out, kept };
}

test('a failing gate keeps the whole TAP beside the checkout and prints its path', async (t) => {
  const fx = await fixture(t);
  const r = gate(fx);
  assert.equal(r.status, 1, r.out);
  assert.ok(r.kept, `no "gate: TAP kept: <path>" line:\n${r.out}`);
  assert.ok(isAbsolute(r.kept), r.kept);
  assert.equal(dirname(r.kept), join(fx.root, 'repo.gate-logs'), 'beside the checkout, outside it');
  const tap = readFileSync(r.kept, 'utf8');
  assert.match(tap, /failureType: 'testCodeFailure'/);
  assert.match(tap, /duration_ms: 1234\.5/);
  assert.match(tap, /error: 'FIXTURE-BOOM'/);
  assert.equal(fx.git('status', '--porcelain').stdout, '', 'the checkout stays clean');
  assert.match(r.out.trim().split('\n').at(-1), /^gate: FAILED at tests \(exit 1\)/, 'the FAILED line stays the last line');
});

test('GATE_LOG_DIR (absolute, existing) takes the kept TAP instead', async (t) => {
  const fx = await fixture(t);
  const logs = join(fx.root, 'logs');
  mkdirSync(logs);
  const r = gate(fx, { GATE_LOG_DIR: logs });
  assert.equal(r.status, 1, r.out);
  assert.equal(dirname(r.kept ?? ''), logs, r.out);
  assert.match(readFileSync(r.kept, 'utf8'), /FIXTURE-BOOM/);
  assert.equal(existsSync(join(fx.root, 'repo.gate-logs')), false, 'nothing beside the checkout when GATE_LOG_DIR is set');
});

test('a passing gate leaves no TAP behind', async (t) => {
  const fx = await fixture(t);
  const logs = join(fx.root, 'logs');
  mkdirSync(logs);
  const a = gate(fx, { STUB_TEST_RC: '0' });
  assert.equal(a.status, 0, a.out);
  assert.match(a.out, /^gate: PASS on /m);
  assert.equal(a.kept, null, a.out);
  assert.equal(existsSync(join(fx.root, 'repo.gate-logs')) && readdirSync(join(fx.root, 'repo.gate-logs')).length > 0, false, 'no file beside the checkout');
  const b = gate(fx, { STUB_TEST_RC: '0', GATE_LOG_DIR: logs });
  assert.equal(b.status, 0, b.out);
  assert.deepEqual(readdirSync(logs), [], 'no file in GATE_LOG_DIR');
});

test('a relative or missing GATE_LOG_DIR is refused (exit 2) before any step runs', async (t) => {
  const fx = await fixture(t);
  mkdirSync(join(fx.repo, 'rel'));
  for (const bad of ['rel', join(fx.root, 'missing')]) {
    const r = gate(fx, { GATE_LOG_DIR: bad });
    assert.equal(r.status, 2, `${bad}: ${r.out}`);
    assert.match(r.out, /GATE_LOG_DIR/, r.out);
    assert.equal(existsSync(join(fx.root, 'npm.calls')), false, `${bad}: a step ran`);
  }
});
