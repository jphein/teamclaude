// A node:test reporter that lists the test files in which no test was
// registered (fleet row d313214f, 2026-12-28). scripts/run-tests.mjs adds it
// beside the normal reporter, reads its destination file after `node --test`
// ends, and fails the run when it names a file.
//
// `node --test` runs each file in its own process. A file whose code never
// calls test()/it()/describe() still finishes, and the runner reports it as ONE
// top-level test named for the file itself: its absolute path on node 20, its
// path relative to the working directory on node 22 and 24. A passing event of
// that shape, for a file that reported no other test, is a file with no
// registered test. A failing one is a file that did not load, which already
// fails the run. The file-level result is placed at line 1, column 1, where no
// real test of an ES module can start (its import comes first), so a real test
// that carries its file's name is still counted as a test. (A CommonJS file
// whose only test starts at line 1, column 1 and is named like the file would
// be misread; node 20.0's events carry no line, and then the name decides.)
//
// Output: one absolute path per line, written once the run has ended.
import { basename, relative } from 'node:path';

/** @param {AsyncIterable<{type: string, data: any}>} source */
export default async function* emptyFiles(source) {
  /** @type {Set<string>} */
  const fileNamed = new Set();
  /** @type {Set<string>} */
  const registered = new Set();
  for await (const event of source) {
    if (event.type !== 'test:pass' && event.type !== 'test:fail') continue;
    const { file, name, nesting, line, column } = event.data ?? {};
    if (typeof file !== 'string' || !file) continue;
    const self = nesting === 0 && (line ?? 1) === 1 && (column ?? 1) === 1
      && (name === file || name === relative(process.cwd(), file) || name === basename(file));
    if (!self) registered.add(file);
    else if (event.type === 'test:pass') fileNamed.add(file);
  }
  for (const file of fileNamed) {
    if (!registered.has(file)) yield `${file}\n`;
  }
}
