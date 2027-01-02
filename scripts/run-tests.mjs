// `npm test`: the suite, run with TMPDIR (and TMP/TEMP) pointing at a
// directory made for this run, removed again when it ends.
//
// Tests make their scratch directories with os.tmpdir(), and many never remove
// them: 5,180 were left in familiar's 512 MB /tmp on 2026-10-27, where they
// helped fill it and broke every other tool on the host that needed /tmp.
// Cleaning each test up one by one would leave the next new test to leak the
// same way; one directory per run cannot.
//
// Extra arguments go to `node --test` (e.g. `npm test -- test/sso.test.js`).
//
// The per-file timeout: `node --test --test-timeout` bounds each test FILE as a
// whole, not only each subtest. On a loaded gate host (load 30-40) whole files
// ran past 120 s while every subtest passed in 4-12 s, and every gate failed on
// files its diff never touched. TEAMCLAUDE_TEST_TIMEOUT_MS sets it: a positive
// integer of milliseconds, at most 1800000 (30 min), written plainly (digits
// only, no leading zero). Unset, it is 120000. Set to anything else, the run is
// refused (exit 2) before a test starts: a typo never quietly becomes the
// default. `node scripts/run-tests.mjs --print-timeout` prints the value in use
// (scripts/gate.sh shows it in its first lines) and runs nothing.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const DEFAULT_TIMEOUT_MS = 120000;
const MAX_TIMEOUT_MS = 1800000;

/** The per-file timeout from the environment, or an error message. @param {NodeJS.ProcessEnv} env */
function testTimeout(env) {
  const v = env.TEAMCLAUDE_TEST_TIMEOUT_MS;
  if (v === undefined) return { ms: DEFAULT_TIMEOUT_MS };
  if (!/^[1-9][0-9]{0,6}$/.test(v) || Number(v) > MAX_TIMEOUT_MS) {
    return { error: `TEAMCLAUDE_TEST_TIMEOUT_MS=${JSON.stringify(v)} is not a whole number of milliseconds from 1 to ${MAX_TIMEOUT_MS}; unset it for the default ${DEFAULT_TIMEOUT_MS}` };
  }
  return { ms: Number(v) };
}

const timeout = testTimeout(process.env);
if ('error' in timeout) {
  process.stderr.write(`run-tests: ${timeout.error}\n`);
  process.exit(2);
}
if (process.argv[2] === '--print-timeout') {
  process.stdout.write(`${timeout.ms}\n`);
  process.exit(0);
}

const root = mkdtempSync(join(tmpdir(), 'teamclaude-tests-'));
const env = { ...process.env, TMPDIR: root, TMP: root, TEMP: root };
// --import test-helpers/isolate-env.js before every test file: a developer's
// exported TEAMROUTER_* variable must not steer the tests into a real config
// (upstream 6b21b3c; `node --test` passes the flag to each file's child).
const run = spawnSync(process.execPath, ['--test', '--import', './test-helpers/isolate-env.js', `--test-timeout=${timeout.ms}`, ...process.argv.slice(2)], { stdio: 'inherit', env });
rmSync(root, { recursive: true, force: true });
if (run.error) throw run.error;
process.exit(run.status ?? 1);
