import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The tests set the legacy variable names (TEAMCLAUDE_CONFIG, ...) and envVar
// prefers the renamed ones, so a developer's exported TEAMROUTER_CONFIG used to
// send `npm test`'s writes into their real config. test-helpers/isolate-env.js
// drops every TEAMROUTER_* variable before any test file runs.

const root = fileURLToPath(new URL('..', import.meta.url));
const helper = fileURLToPath(new URL('../test-helpers/isolate-env.js', import.meta.url));

// Fork: `npm test` is scripts/run-tests.mjs (a per-run TMPDIR), which passes
// the flag to `node --test`.
test('npm test loads the environment isolation before every test file', () => {
  const { scripts } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(scripts.test, 'node scripts/run-tests.mjs');
  const runner = readFileSync(new URL('../scripts/run-tests.mjs', import.meta.url), 'utf8');
  assert.match(runner, /'--import', '\.\/test-helpers\/isolate-env\.js'/);
});

test('the isolation drops every TEAMROUTER_* variable and leaves the legacy ones', () => {
  const r = spawnSync(process.execPath, ['--import', helper, '-e',
    'process.stdout.write(JSON.stringify(Object.keys(process.env).filter(k => /^TEAM(ROUTER|CLAUDE)_/.test(k)).sort()))'], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, TEAMROUTER_CONFIG: '/nonexistent/real.json', TEAMROUTER_HOST: 'h', TEAMCLAUDE_CONFIG: '/tmp/test.json' },
  });
  assert.equal(r.status, 0, r.stderr);
  const left = JSON.parse(r.stdout);
  assert.ok(!left.some((/** @type {string} */ k) => k.startsWith('TEAMROUTER_')), `no renamed variable survives: ${r.stdout}`);
  assert.ok(left.includes('TEAMCLAUDE_CONFIG'), "the test's own legacy setting is kept");
});

// Fork (W2i xreview r1): the text above proves the runner names the flag, not
// that a test file it runs gets the isolation. Run a probe file through the
// runner itself with a TEAMROUTER_* variable exported, and read what the probe
// saw from inside its own test process.
test('a test file run by npm test sees no TEAMROUTER_* variable and keeps the legacy one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'teamclaude-isolation-probe-'));
  const probe = join(dir, 'probe.test.js');
  const out = join(dir, 'seen.json');
  writeFileSync(probe, [
    "import { test } from 'node:test';",
    "import { writeFileSync } from 'node:fs';",
    "test('probe', () => {",
    '  writeFileSync(process.env.ISOLATION_PROBE_OUT, JSON.stringify(Object.keys(process.env).filter(k => /^TEAM(ROUTER|CLAUDE)_/.test(k)).sort()));',
    '});',
    '',
  ].join('\n'));
  const env = { ...process.env, TEAMROUTER_CONFIG: '/nonexistent/real.json', TEAMCLAUDE_CONFIG: '/nonexistent/test.json', ISOLATION_PROBE_OUT: out };
  // Run as a top-level `node --test`, not as a child reporting to this one.
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, ['scripts/run-tests.mjs', probe], { cwd: root, encoding: 'utf8', env });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const seen = JSON.parse(readFileSync(out, 'utf8'));
  assert.ok(!seen.some((/** @type {string} */ k) => k.startsWith('TEAMROUTER_')), `no renamed variable reaches the test file: ${JSON.stringify(seen)}`);
  assert.ok(seen.includes('TEAMCLAUDE_CONFIG'), "the test's own legacy setting is kept");
});
