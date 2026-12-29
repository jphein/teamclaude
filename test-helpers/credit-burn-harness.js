// The shared helpers of the credit-burn CHECK tests (test/checks-credit-burn*.test.js): a fake forge on a PATH
// without the real one, the shipped conf, the line's shape. Moved here unchanged when the tests were split by theme
// to stay inside the runner's per-file limit; each test file imports its own copy, as with checks-harness.js.
import assert from 'node:assert/strict';
import { writeFileSync, chmodSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { C, fresh, run, LINE, BASE_ENV } from './checks-harness.js';

// read per test, so a missing conf fails each test by name rather than the whole file at import
export const conf = () => JSON.parse(readFileSync(join(C, 'credit-burn.json'), 'utf8'));
export const at = (iso) => Math.floor(Date.parse(iso) / 1000);
// no ~/.local/bin and no ~/.npm-global/bin: the real forge lives there, and must never answer a test
export const SYS_PATH = '/usr/local/bin:/usr/bin:/bin';
export const NOW = '2026-12-24T18:00:00Z';   // complete UTC days: 12-21, 12-22, 12-23; today 12-24

export const row = (day, alias, usd) => ({ day, key_alias: alias, provider: 'other', model: 'other', spend_usd: usd, requests: 1, tokens_in: 1, tokens_out: 1 });
// the gateway's own probe key writes a row most days; it is never Claude spend
const noise = ['2026-12-20', '2026-12-21', '2026-12-22', '2026-12-23'].map((d) => row(d, 'forge-probe', 0.0018));
export const spend = (rows, extra = {}) => ({ ok: true, schema: 'forge.spend/v1', since: '2026-12-06', today: '2026-12-24', tz: 'UTC', rows: [...noise, ...rows], ...extra });

/**
 * Run the check against a fake forge.
 * @param {object|string|null} answer the JSON answer (an object), raw bytes (a string), or null for no forge at all
 * @param {{ now?: string, exit?: number, hang?: number, env?: Record<string, string>, since?: string, after?: string }} [o]
 */
export function check(answer, o = {}) {
  const d = fresh(); const bin = join(d, 'bin'); mkdirSync(bin);
  const log = join(d, 'forge-calls');
  if (answer !== null) {
    const fx = join(d, 'answer'); writeFileSync(fx, typeof answer === 'string' ? answer : JSON.stringify(answer));
    writeFileSync(join(bin, 'forge'), `#!/bin/bash\nprintf '%s\\n' "$*" >> '${log}'\n[ "$*" = "spend --since ${o.since ?? conf().since} --json" ] || exit 9\ncat '${fx}'\n${o.hang ? `sleep ${o.hang}\n` : ''}${o.after ?? ''}exit ${o.exit ?? 0}\n`);
    chmodSync(join(bin, 'forge'), 0o755);
  }
  // o.tools: more stand-ins on PATH ahead of the system's (name -> script)
  for (const [n, body] of Object.entries(o.tools ?? {})) { writeFileSync(join(bin, n), body); chmodSync(join(bin, n), 0o755); }
  const env = { PATH: `${bin}:${SYS_PATH}`, CHECK_NOW: String(at(o.now ?? NOW)), ...o.env };
  let r;
  if (o.kill) {
    // the signal comes from a wrapper shell, so its output after the signal is still read (spawnSync's own timeout
    // stops reading); job control on, so the check does not start with SIGINT ignored as a background job would
    const state = env.CHECK_STATE_DIR ?? fresh();
    const x = spawnSync('bash', ['-c', 'set -m; bash "$1" & p=$!; sleep "$2"; kill -s "$3" "$p"; wait "$p"', '_', join(C, 'credit-burn.sh'), String(o.kill.ms / 1000), o.kill.signal.slice(3)],
      { env: { ...BASE_ENV, CHECK_STATE_DIR: state, ...env }, encoding: 'utf8', timeout: 60_000 });
    r = { ...x, state, line: x.stdout.trim() };
  } else r = run('credit-burn.sh', env);
  const calls = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];
  return { ...r, calls };
}
// every line carries the same facts, whatever its status
export function shape(line) {
  assert.match(line, LINE, line);
  for (const re of [/\$\d+\.\d\d spent, \$\d+\.\d\d left of \$500\.00 \(expires 2027-01-06 15:52 PST\)/, /; today \$\d+\.\d\d; /,
    /; rate (\$\d+\.\d\d\/day over 12-\d\d\.\.12-\d\d UTC|unknown)/, /; burns out /, /; target \$\d+\.\d\d\/day /, /, at \d\d:\d\d · next run tomorrow 08:05 · owner teamclaude lane$/]) {
    assert.match(line, re, line);
  }
}

export const fails = (r, re, what) => {
  assert.match(r.line, /^CHECK credit-burn fail · /, `${what}: ${r.line}`);
  assert.match(r.line, re, `${what}: ${r.line}`);
};
export const week = () => [row('2026-12-21', 'jobs', 10), row('2026-12-22', 'jobs', 10), row('2026-12-23', 'jobs', 10)];

// xreview #219 r3.1: the check under a 1 GiB address-space cap and a 20 s deadline, with a forge that only logs: an
// unbounded conf read is cut by the cap or the deadline (never the host), and the refusal has to name the conf
export function capped(env) {
  const d = fresh(); const bin = join(d, 'bin'); mkdirSync(bin); const log = join(d, 'forge-calls');
  writeFileSync(join(bin, 'forge'), `#!/bin/bash\nprintf '%s\\n' "$*" >> '${log}'\nexit 9\n`); chmodSync(join(bin, 'forge'), 0o755);
  const started = Date.now();
  const r = spawnSync('bash', ['-c', 'ulimit -v 1048576; exec bash "$0"', join(C, 'credit-burn.sh')],
    { env: { ...BASE_ENV, PATH: `${bin}:${SYS_PATH}`, CHECK_NOW: String(at(NOW)), ...env }, encoding: 'utf8', timeout: 20_000 });
  return { ...r, line: (r.stdout ?? '').trim(), took: Date.now() - started, calls: existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [] };
}

export const lastLine = (r) => r.line.split('\n').at(-1);
export const stateLine = (r) => (existsSync(join(r.state, 'credit-burn.line')) ? readFileSync(join(r.state, 'credit-burn.line'), 'utf8').trim() : '');
export function holdLock(state, secs) {
  const holder = spawn('flock', [state, 'sleep', String(secs)], { stdio: 'ignore' });
  let held = false;
  for (let i = 0; i < 50 && !held; i++) { held = spawnSync('flock', ['-n', state, 'true']).status !== 0; if (!held) spawnSync('sleep', ['0.1']); }
  assert.ok(held, 'the state lock was not taken');
  return holder;
}
export const rich = () => spend([row('2026-12-10', 'jobs', 500)]);

// the same on the real clock: a conf that expires a few seconds from now and a jq that is slow on purpose
export function realClock(expiresIn, tools = {}) {
  const d = fresh(); const bin = join(d, 'bin'); mkdirSync(bin); const state = fresh();
  const start = Math.floor(Date.now() / 1000);
  const day = (k) => new Date((start - k * 86400) * 1000).toISOString().slice(0, 10);
  const since = day(10);
  const cf = join(d, 'conf.json');
  writeFileSync(cf, JSON.stringify({ schema: 'teamclaude.credit/v1', label: 'Test credit', total_usd: 498.001, since,
    expires: new Date((start + expiresIn) * 1000).toISOString().slice(0, 19) + 'Z', margin_days: 0, key_aliases: ['jobs'], display_tz: 'UTC' }));
  const fx = join(d, 'answer');
  writeFileSync(fx, JSON.stringify({ ok: true, schema: 'forge.spend/v1', since, today: day(0), tz: 'UTC',
    rows: [row(day(3), 'jobs', 166), row(day(2), 'jobs', 166), row(day(1), 'jobs', 166)] }));
  writeFileSync(join(bin, 'forge'), `#!/bin/sh\n[ "$*" = "spend --since ${since} --json" ] || exit 9\ncat '${fx}'\n`); chmodSync(join(bin, 'forge'), 0o755);
  for (const [n, body] of Object.entries(tools)) { writeFileSync(join(bin, n), body); chmodSync(join(bin, n), 0o755); }
  const r = spawnSync('bash', [join(C, 'credit-burn.sh')], { env: { ...BASE_ENV, PATH: `${bin}:${SYS_PATH}`, CHECK_STATE_DIR: state, CHECK_CREDIT_CONF: cf }, encoding: 'utf8', timeout: 60_000 });
  return { ...r, state, line: r.stdout.trim(), start };
}
export const nearMidnight = () => 86400 - (Math.floor(Date.now() / 1000) % 86400) < 60;
