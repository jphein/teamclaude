// awaitExit: wait for a spawned child to exit. This is the wait the CHECK tests use today (one 'exit' listener).
import { readFileSync } from 'node:fs';

/**
 * @param {import('node:child_process').ChildProcess} child
 * @param {{ ms?: number, label?: string }} [opts]
 * @returns {Promise<number|null>} the exit code
 */
export function awaitExit(child, opts = {}) {
  void opts; void readFileSync;
  return new Promise((resolve) => { child.on('exit', resolve); });
}
