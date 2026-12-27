// A stuck child must fail a CHECK test fast, naming itself, never hold the test file until the runner's per-file cap.
// The gate saw two CHECK test files time out at the file cap (120 s, then 600 s), each at a test whose children never
// finished: "lib: overlapping check_emit ..." awaits 20 bash children on 'exit' alone, and the security-scan tests run
// their check through run(), a spawnSync whose cap ends the bash child but not a grandchild that keeps its pipe open.
// These tests use tiny caps; the real defaults are 90 s (awaitExit) and 60 s (run).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFileSync, readFileSync, chmodSync, existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { awaitExit } from '../test-helpers/await-exit.js';
import { run, fresh, C } from '../test-helpers/checks-harness.js';

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const gone = async (pid, ms = 3000) => {
  for (let t = 0; t < ms; t += 50) { if (!alive(pid)) return true; await new Promise((r) => setTimeout(r, 50)); }
  return !alive(pid);
};
// a script in a fresh dir, named relative to scripts/checks (run() joins its argument to that directory); body(pidfile)
// gives its text, and the script records its background grandchild's pid in pidfile
const script = (body) => {
  const d = fresh(); const p = join(d, 'stuck-check.sh'); const pidfile = join(d, 'grandchild.pid');
  writeFileSync(p, `#!/bin/bash\n${body(pidfile)}\n`); chmodSync(p, 0o755);
  return { pidfile, rel: relative(C, p) };
};

test('awaitExit: a child that never exits is killed after the cap, and the rejection names its pid and state', { timeout: 15_000 }, async () => {
  const c = spawn('sleep', ['600'], { stdio: 'ignore' });
  try {
    const t0 = Date.now();
    await assert.rejects(awaitExit(c, { ms: 1500, label: 'stuck sleep' }),
      (e) => { assert.match(e.message, new RegExp(`stuck sleep pid ${c.pid} still running after 1500 ms \\(state [A-Z]`)); return true; });
    assert.ok(Date.now() - t0 < 6000, `took ${Date.now() - t0} ms`);
    assert.ok(await gone(c.pid), `pid ${c.pid} is still alive after the rejection`);
  } finally { if (alive(c.pid)) c.kill('SIGKILL'); }
});

test('awaitExit: a child that cannot start rejects with the reason, never waits for an exit that will not come', { timeout: 15_000 }, async () => {
  const c = spawn(join(fresh(), 'no-such-program'), [], { stdio: 'ignore' });
  await assert.rejects(awaitExit(c, { ms: 5000, label: 'missing' }), /missing: could not run \(ENOENT\)/);
});

test('awaitExit: a child that exits resolves with its code', { timeout: 15_000 }, async () => {
  assert.equal(await awaitExit(spawn('sh', ['-c', 'exit 3'], { stdio: 'ignore' }), { ms: 5000 }), 3);
});

test('run: a grandchild that keeps the output open does not hold the test, and is killed with its process group', { timeout: 15_000 }, async () => {
  const { pidfile, rel } = script((pf) => `sleep 600 &\necho $! > '${pf}'\necho "CHECK stuck ok · a fact · next"`);
  const t0 = Date.now();
  const r = run(rel, {}, [], { cap: 5000 });
  assert.ok(Date.now() - t0 < 4000, `run took ${Date.now() - t0} ms`);
  assert.equal(r.line, 'CHECK stuck ok · a fact · next');
  const pid = Number(readFileSync(pidfile, 'utf8'));
  try { assert.ok(await gone(pid), `the grandchild ${pid} outlived run()`); } finally { if (alive(pid)) process.kill(pid, 'SIGKILL'); }
});

test('run: a check that passes its cap fails at once, naming the script, its pid and the cap, and nothing of it survives', { timeout: 15_000 }, async () => {
  const { pidfile, rel } = script((pf) => `sleep 600 &\necho $! > '${pf}'\nsleep 600`);
  const t0 = Date.now();
  assert.throws(() => run(rel, {}, [], { cap: 1500 }), /stuck-check\.sh passed its 1500 ms cap \(pid \d+\)/);
  assert.ok(Date.now() - t0 < 6000, `took ${Date.now() - t0} ms`);
  assert.ok(existsSync(pidfile));
  const pid = Number(readFileSync(pidfile, 'utf8'));
  try { assert.ok(await gone(pid), `the grandchild ${pid} outlived the cap`); } finally { if (alive(pid)) process.kill(pid, 'SIGKILL'); }
});
