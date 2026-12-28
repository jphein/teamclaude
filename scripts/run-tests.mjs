// `npm test`: the suite, run with TMPDIR (and TMP/TEMP) pointing at a
// directory made for this run, removed again when it ends.
//
// Tests make their scratch directories with os.tmpdir(), and many never remove
// them: 5,180 were left in familiar's 512 MB /tmp on 2026-10-27, where they
// helped fill it and broke every other tool on the host that needed /tmp.
// Cleaning each test up one by one would leave the next new test to leak the
// same way; one directory per run cannot.
//
// A test file in which no test was registered fails the run, named on stderr
// (`run-tests: … registers no test …`; fleet row d313214f, 2026-12-28): node
// reports such a file as one passing test, so a file that forgot to call
// test()/describe() was green. test-helpers/empty-file-reporter.js finds them;
// it runs beside the reporter node would pick by itself (spec on a terminal or
// on node 23+, else tap, which scripts/gate.sh reads).
//
// Extra arguments go to `node --test` (e.g. `npm test -- test/sso.test.js`). A
// caller that passes its own --test-reporter gets it instead of the default,
// with stdout as its destination unless it names one.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const root = mkdtempSync(join(tmpdir(), 'teamclaude-tests-'));
const env = { ...process.env, TMPDIR: root, TMP: root, TEMP: root };
const args = process.argv.slice(2);
const emptyList = join(root, 'empty-test-files.txt');

/** @param {string} flag */
const count = (flag) => args.filter((a) => a === flag || a.startsWith(`${flag}=`)).length;
const theirs = count('--test-reporter');
const major = Number(process.versions.node.split('.')[0]);
const reporters = theirs > 0 ? [] : ['--test-reporter', major >= 23 || process.stdout.isTTY ? 'spec' : 'tap', '--test-reporter-destination', 'stdout'];
// ours goes first, so the caller's reporters pair with the caller's destinations in order
reporters.unshift('--test-reporter', './test-helpers/empty-file-reporter.js', '--test-reporter-destination', emptyList);
for (let i = count('--test-reporter-destination'); i < theirs; i++) args.unshift('--test-reporter-destination', 'stdout');

// --import test-helpers/isolate-env.js before every test file: a developer's
// exported TEAMROUTER_* variable must not steer the tests into a real config
// (upstream 6b21b3c; `node --test` passes the flag to each file's child).
const run = spawnSync(process.execPath, ['--test', '--import', './test-helpers/isolate-env.js', '--test-timeout=120000', ...reporters, ...args], { stdio: 'inherit', env });
/** @type {string[] | null} */
let empty = null;
try {
  empty = readFileSync(emptyList, 'utf8').split('\n').filter(Boolean);
} catch {
  empty = null;
}
rmSync(root, { recursive: true, force: true });
if (run.error) throw run.error;
let status = run.status ?? 1;
if (empty === null && !process.env.NODE_TEST_CONTEXT && status === 0) {
  // Under another runner (NODE_TEST_CONTEXT) node reports to the parent and runs no reporter of ours.
  console.error('run-tests: the empty-file reporter wrote no list, so no file can be shown to register a test: the run fails');
  status = 1;
}
for (const file of empty ?? []) {
  console.error(`run-tests: ${file} registers no test with node:test (nothing in it called test() or describe()): the run fails`);
  status = status || 1;
}
process.exit(status);
