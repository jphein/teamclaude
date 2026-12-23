// Scratch directories for tests that are removed again (2026-12-20).
//
// `npm test` runs the suite with TMPDIR pointing at a directory made for the
// run (scripts/run-tests.mjs), but lanes also run `node --test test/x.test.js`
// directly. Then each mkdtemp under os.tmpdir() with no cleanup stays behind:
// about 1,600 of this repo's test directories sat in a 512 MB RAM-backed /tmp
// when it reached 79% and failed a backup. Every test directory comes from
// here instead; test/tmp-cleanup-guard.test.js refuses a direct mkdtemp.
//
//   await tmpDir(t, 'prefix-')   tmpDirSync(t, 'prefix-')   removed by t.after()
//   await tmpDir('prefix-')      tmpDirSync('prefix-')      removed when the process exits
//
// An absolute prefix ('/tmp/tcs-') is taken as it is, not joined to
// os.tmpdir(): for a case that needs a short path whatever TMPDIR is (a long
// TMPDIR leaves a 300-character Flow row no room for a path).
//
// `t` is the test context (anything with an after(fn)). Without one the
// directory is removed by a process 'exit' hook: `node --test` runs each test
// file in its own process, so that is the end of the file. A process killed by
// a signal (a test timeout) runs neither.
import { mkdtempSync, rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, isAbsolute } from 'node:path';

const atExit = new Set();
let hooked = false;
function removeAtExit(dir) {
  atExit.add(dir);
  if (hooked) return;
  hooked = true;
  process.on('exit', () => {
    for (const d of atExit) {
      try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort at exit */ }
    }
  });
}

function args(a, b) {
  if (typeof a === 'string' && b === undefined) return { t: null, prefix: a };
  if (typeof b !== 'string' || b === '') throw new TypeError('tmpDir: a prefix string is required');
  if (a != null && typeof a.after !== 'function') throw new TypeError('tmpDir: t must be a test context (with after) or omitted');
  return { t: a ?? null, prefix: b };
}

const under = (prefix) => (isAbsolute(prefix) ? prefix : join(tmpdir(), prefix));

function register(t, dir, sync) {
  if (t) t.after(() => (sync ? rmSync(dir, { recursive: true, force: true }) : rm(dir, { recursive: true, force: true })));
  else removeAtExit(dir);
  return dir;
}

/** A new directory under os.tmpdir() (or at an absolute prefix), removed by t.after() or at process exit. */
export async function tmpDir(a, b) {
  const { t, prefix } = args(a, b);
  return register(t, await mkdtemp(under(prefix)), false);
}

/** The synchronous form of tmpDir. */
export function tmpDirSync(a, b) {
  const { t, prefix } = args(a, b);
  return register(t, mkdtempSync(under(prefix)), true);
}
