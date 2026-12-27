// The shared harness of the CHECK tests (test/checks*.test.js; docs/CHECKS.md). The tests are split by CHECK
// family so each file stays well inside the runner's per-file timeout under load (row 52cff50c); every file
// imports its own copy, so each process gets its own temporary directory, removed after its tests.
import { after } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, openSync, closeSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpDirSync } from './tmp.js';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const C = join(ROOT, 'scripts', 'checks');
export const dir = tmpDirSync('tc-checks-');
after(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
export const fresh = () => { const d = join(dir, `s${n++}`); mkdirSync(d, { recursive: true }); return d; };
export const BASE_ENV = { PATH: process.env.PATH, HOME: dir };

let outs = 0;
/**
 * Run one CHECK script with BASE_ENV, a fresh state dir unless the env names one, and a cap (60 s by default).
 * The script runs as the leader of its own session and process group (setsid), its output goes to files, not pipes,
 * and when it returns or passes its cap the WHOLE group is killed with SIGKILL. A spawnSync that reads pipes waits
 * for every process holding them, so a background grandchild of the check used to hold the test (and its file) past
 * the cap: the gate saw a CHECK file time out at its per-file cap five runs in a row with no test reported.
 * A check past its cap throws, naming the script, its pid and the cap.
 * @param {string} script
 * @param {Record<string, string|undefined>} [env]
 * @param {string[]} [args]
 * @param {{ cap?: number }} [opts]
 */
export function run(script, env = {}, args = [], { cap = 60_000 } = {}) {
  const state = env.CHECK_STATE_DIR ?? fresh();
  const out = join(dir, `run-${process.pid}-${outs++}`);
  const fo = openSync(`${out}.out`, 'w'), fe = openSync(`${out}.err`, 'w');
  let r;
  try {
    r = spawnSync('setsid', ['-w', 'bash', join(C, script), ...args], { env: { ...BASE_ENV, CHECK_STATE_DIR: state, ...env },
      stdio: ['ignore', fo, fe], timeout: cap, killSignal: 'SIGKILL' });
  } finally { closeSync(fo); closeSync(fe); }
  if (r.pid) { try { process.kill(-r.pid, 'SIGKILL'); } catch { /* the group is already empty */ } }
  const stdout = readFileSync(`${out}.out`, 'utf8'), stderr = readFileSync(`${out}.err`, 'utf8');
  rmSync(`${out}.out`, { force: true }); rmSync(`${out}.err`, { force: true });
  if (r.error && /** @type {NodeJS.ErrnoException} */ (r.error).code === 'ETIMEDOUT') {
    throw new Error(`run: ${script} passed its ${cap} ms cap (pid ${r.pid}); it and its process group were killed. stdout so far: ${stdout.slice(0, 300)}`);
  }
  if (r.error) throw r.error;
  return { ...r, stdout, stderr, output: [null, stdout, stderr], state, line: stdout.trim() };
}
export const LINE = /^CHECK [a-z-]+ (ok|warn|fail) · .+ · .+$/;
