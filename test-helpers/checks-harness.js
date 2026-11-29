// The shared harness of the CHECK tests (test/checks*.test.js; docs/CHECKS.md). The tests are split by CHECK
// family so each file stays well inside the runner's per-file timeout under load (row 52cff50c); every file
// imports its own copy, so each process gets its own temporary directory, removed after its tests.
import { after } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const C = join(ROOT, 'scripts', 'checks');
export const dir = mkdtempSync(join(tmpdir(), 'tc-checks-'));
after(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
export const fresh = () => { const d = join(dir, `s${n++}`); mkdirSync(d, { recursive: true }); return d; };
export const BASE_ENV = { PATH: process.env.PATH, HOME: dir };

/**
 * Run one CHECK script with BASE_ENV, a fresh state dir unless the env names one, and a 60 s cap.
 * @param {string} script
 * @param {Record<string, string|undefined>} [env]
 * @param {string[]} [args]
 */
export function run(script, env = {}, args = []) {
  const state = env.CHECK_STATE_DIR ?? fresh();
  const r = spawnSync('bash', [join(C, script), ...args], { env: { ...BASE_ENV, CHECK_STATE_DIR: state, ...env }, encoding: 'utf8', timeout: 60_000 });
  return { ...r, state, line: r.stdout.trim() };
}
export const LINE = /^CHECK [a-z-]+ (ok|warn|fail) · .+ · .+$/;
