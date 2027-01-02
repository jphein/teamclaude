// awaitExit: wait for a spawned child to exit, but never longer than a cap. A child still running at the cap is
// killed and the wait REJECTS, naming the child's pid, its kernel state and wait channel (read before the kill), so a
// stuck child fails its test in ms instead of holding the whole test file until the runner's per-file cap (the gate
// saw a CHECK file time out at 120 s and at 600 s, five runs in a row, with no word on what was stuck). A child that
// cannot start ('error', e.g. ENOENT) rejects with the reason instead of waiting for an 'exit' that never comes.
import { readFileSync } from 'node:fs';

/** The State line's value and the wait channel of a live pid, or '?' where /proc cannot say. @param {number} pid */
function procState(pid) {
  let state = '?', wchan = '?';
  try { state = (/^State:\s*(.+)$/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8')) || [, '?'])[1].trim(); } catch { /* gone or no /proc */ }
  try { wchan = readFileSync(`/proc/${pid}/wchan`, 'utf8').trim() || '0'; } catch { /* gone or no /proc */ }
  return { state, wchan };
}

/**
 * @param {import('node:child_process').ChildProcess} child
 * @param {{ ms?: number, label?: string }} [opts]  ms: the cap (default 90 s); label: how the messages name the child
 * @returns {Promise<number|null>} the exit code
 */
export function awaitExit(child, { ms = 90_000, label = 'child' } = {}) {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      const { state, wchan } = procState(child.pid ?? 0);
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      reject(new Error(`${label} pid ${child.pid} still running after ${ms} ms (state ${state}, wchan ${wchan}): killed`));
    }, ms);
    child.once('exit', (code) => { if (done) return; done = true; clearTimeout(timer); resolve(code); });
    child.once('error', (e) => {
      if (done) return;
      done = true; clearTimeout(timer);
      reject(new Error(`${label}: could not run (${/** @type {NodeJS.ErrnoException} */ (e).code || e.message})`));
    });
  });
}
