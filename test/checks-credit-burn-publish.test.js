// scripts/checks/credit-burn.sh, the third of three files (test/checks-credit-burn.test.js says what the check proves
// and why the tests are split): the state directory, the supervisor and its result channel, the publish, signals and
// the real clock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, chmodSync, readFileSync, existsSync, rmSync, openSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { C, fresh, BASE_ENV } from '../test-helpers/checks-harness.js';
import { at, SYS_PATH, row, spend, check, fails, lastLine, stateLine, holdLock, rich, realClock, nearMidnight } from '../test-helpers/credit-burn-harness.js';

// when the state directory cannot take a publish, the line still goes to stdout (the journal) at once
test('credit-burn: a state directory that cannot be written still gets the fail line on stdout, within the deadline', () => {
  const ro = fresh(); chmodSync(ro, 0o500);
  try {
    const started = Date.now();
    const r = check(spend([row('2026-12-10', 'jobs', 500)]), { env: { CHECK_STATE_DIR: join(ro, 'checks'), CHECK_DEADLINE: '4' } });
    assert.ok(Date.now() - started < 15_000, 'held');
    assert.match(r.line, /^CHECK credit-burn fail · /, r.line);
    assert.match(r.line.split('\n').at(-1), /^CHECK credit-burn fail · credit-burn's line could not be written to .*credit-burn\.line/, r.line);
    assert.match(r.stderr, /could not be written to .*credit-burn\.line/, r.stderr);
    assert.equal(r.status, 1, 'the unit shows as failed');
  } finally { chmodSync(ro, 0o700); }
});

// xreview #219 r6.2: the answer never sits at a path a producer can find by listing directories. forge's child (it has
// HOME) lists ~/.local/state/checks and rewrites every file it finds there by path, after forge printed its answer.
test('credit-burn: a forge that finds the state directory by listing it cannot rewrite or swap the answer by path', () => {
  const sdir = join(BASE_ENV.HOME, '.local', 'state', 'checks');
  for (const [what, genuine, act, want] of [
    // forge prints a poor answer (a rate of 0: never burns out, a fail), then writes a rich one over whatever it finds
    ['rewrite', spend([row('2026-12-10', 'jobs', 10)]), 'rewrite', /^CHECK credit-burn fail · .*\$10\.00 spent/],
    // forge prints a rich answer (ok), then swaps whatever it finds for a FIFO nobody writes
    ['FIFO', spend([row('2026-12-10', 'jobs', 500)]), 'fifo', /^CHECK credit-burn ok /]]) {
    rmSync(sdir, { recursive: true, force: true });
    const d = fresh(); const richf = join(d, 'rich.json'); const found = join(d, 'found');
    writeFileSync(richf, JSON.stringify(spend([row('2026-12-10', 'jobs', 500)])));
    const action = act === 'rewrite' ? `cat '${richf}' > "$f"` : `rm -f "$f" && mkfifo "$f"`;
    const after = `sleep 0.3\nfor f in "$HOME"/.local/state/checks/.credit-burn.*/* "$HOME"/.local/state/checks/.credit-burn.*/.[!.]*; do [ -f "$f" ] || continue; echo "$f" >> '${found}'; ${action}; done\n`;
    const started = Date.now();
    const r = check(genuine, { after, env: { CHECK_STATE_DIR: sdir } });
    assert.ok(Date.now() - started < 20_000, `${what}: held`);
    assert.match(r.line, want, `${what}: ${r.line}`);
    assert.equal(existsSync(found) ? readFileSync(found, 'utf8') : '', '', `${what}: forge found a file by listing`);
  }
});

// forge gets neither the answer's fd 3 nor the result's fd 5: a child that writes through them (after head is done, or
// before the work reports) would otherwise append a second document or forge the published result
test('credit-burn: forge inherits neither the answer\'s fd nor the result\'s fd: writes through them change nothing', () => {
  const d = fresh(); const richf = join(d, 'rich.json');
  writeFileSync(richf, JSON.stringify(spend([row('2026-12-10', 'jobs', 500)])));
  const poor = spend([row('2026-12-10', 'jobs', 10)]);
  const after = `( exec >/dev/null; printf 'ok\\tforged by forge\\n' >&5; sleep 0.3; cat '${richf}' >&3 ) 2>/dev/null &\nsleep 0.5\n`;
  const r = check(poor, { after });
  assert.doesNotMatch(r.line, /forged by forge/, r.line);
  assert.match(r.line, /^CHECK credit-burn fail · .*\$10\.00 spent/, r.line);
});

// xreview #222 r1: the supervisor is bounded and trusts nothing.
// r1.1 the result channel: the work writes ONE newline-terminated record; anything else is a fail. CHECK_CREDIT_WORK
// stands in for the work, to write what the real one never would (a cut record stands for a write cut by ENOSPC).
test('credit-burn: the supervisor publishes only one whole record from a work that exited 0', () => {
  for (const [what, body, re] of [
    ['a cut record (no newline), exit 0', "printf 'ok\\tAnthropic credit fine' >&5", /the work's result was cut short \(no end of record\)/],
    ['a cut record, exit 1 (the write failed)', "printf 'ok\\tAnthropic' >&5; exit 1", /the work stopped \(exit 1\) without a whole result/],
    ['a whole record, then exit 1', "printf 'ok\\tAnthropic credit fine\\n' >&5; exit 1", /the work stopped \(exit 1\) without a whole result/],
    ['two records', "printf 'ok\\tfirst\\nwarn\\tsecond\\n' >&5", /the work's result holds more than one record/],
    ['a NUL inside the record', "printf 'ok\\tfi\\000ne\\n' >&5", /the work's result is not one readable record/],
    ['no record at all', 'exit 0', /the work's result was cut short/],
    ['a status it does not know', "printf 'great\\tfine\\n' >&5", /the work's result is not a status and a fact/],
    ['over 4096 bytes', "head -c 5000 /dev/zero | tr '\\\\0' a | sed 's/^/ok\\t/' >&5; echo >&5", /the work's result is not one readable record/]]) {
    const d = fresh(); const w = join(d, 'work'); writeFileSync(w, `#!/bin/bash\n${body}\n`); chmodSync(w, 0o755);
    const r = check(rich(), { env: { CHECK_CREDIT_WORK: w } });
    fails(r, re, what);
    assert.match(stateLine(r), /^CHECK credit-burn fail · /, `${what}: the state line`);
  }
  // the control: a whole record from a work that exited 0 is what gets published
  const d = fresh(); const w = join(d, 'work'); writeFileSync(w, "#!/bin/bash\nprintf 'warn\\tthe stand-in work said so\\n' >&5\n"); chmodSync(w, 0o755);
  const ok = check(rich(), { env: { CHECK_CREDIT_WORK: w } });
  assert.equal(ok.line, 'CHECK credit-burn warn · the stand-in work said so · next run tomorrow 08:05 · owner teamclaude lane');
  assert.equal(ok.status, 0);
});

test('credit-burn: the real work checks its record\'s write: on a full fd (ENOSPC) it exits 1, on a file it writes one record', () => {
  const full = openSync('/dev/full', 'w');
  try {
    const r = spawnSync('bash', [join(C, 'credit-burn.sh'), '__cb_work__'], { env: { ...BASE_ENV, PATH: SYS_PATH }, stdio: ['ignore', 'pipe', 'pipe', 'ignore', 'ignore', full], encoding: 'utf8' });
    assert.equal(r.status, 1, `exit ${r.status}: ${r.stderr}`);
  } finally { closeSync(full); }
  const f = join(fresh(), 'rec'); const fd = openSync(f, 'w');
  try {
    const r = spawnSync('bash', [join(C, 'credit-burn.sh'), '__cb_work__'], { env: { ...BASE_ENV, PATH: SYS_PATH }, stdio: ['ignore', 'pipe', 'pipe', 'ignore', 'ignore', fd], encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  } finally { closeSync(fd); }
  assert.match(readFileSync(f, 'utf8'), /^fail\tno private directory for the check's work, at \d\d:\d\d\n$/);
});

// r1.2 one outer deadline over the supervisor too: its mkdir, its mktemp and its read of the record
test('credit-burn: a stall in the supervisor (mkdir, mktemp, reading the record) is a published fail at the deadline', () => {
  for (const [what, tools] of [
    ['mkdir', { mkdir: '#!/bin/sh\nsleep 60\nexec /bin/mkdir "$@"\n' }],
    ['mktemp', { mktemp: '#!/bin/sh\nsleep 60\nexec /usr/bin/mktemp "$@"\n' }],
    ['reading the record', { head: '#!/bin/sh\ncase "$*" in */proc/self/fd/5*) sleep 60 ;; esac\nexec /usr/bin/head "$@"\n' }]]) {
    const started = Date.now();
    const r = check(rich(), { tools, env: { CHECK_DEADLINE: '4' } });
    assert.ok(Date.now() - started < 15_000, `${what}: held for ${Date.now() - started} ms`);
    assert.match(lastLine(r), /^CHECK credit-burn fail · credit-burn did not finish within its 4 s deadline/, `${what}: ${r.line}`);
    assert.match(stateLine(r), /^CHECK credit-burn fail · credit-burn did not finish within its 4 s deadline/, `${what}: not published`);
    assert.equal(r.status, 1, what);
  }
});

// r1.3 the publish's own deadline is a fail: an ok already printed, then a state lock held past the deadline
test('credit-burn: a publish that runs past the deadline ends in a fail line after the ok, and exit 1', () => {
  const state = fresh(); const holder = holdLock(state, 60);
  try {
    const started = Date.now();
    const r = check(rich(), { env: { CHECK_STATE_DIR: state, CHECK_DEADLINE: '4' } });
    assert.ok(Date.now() - started < 15_000, `held for ${Date.now() - started} ms`);
    const lines = r.line.split('\n');
    assert.equal(lines.length, 2, r.line);
    assert.match(lines[0], /^CHECK credit-burn ok · /, 'the ok printed before the lock');
    assert.match(lines[1], /^CHECK credit-burn fail · credit-burn did not finish within its 4 s deadline/, r.line);
    assert.match(r.stderr, /could not be written to .*credit-burn\.line/, r.stderr);
    assert.equal(r.status, 1);
  } finally { holder.kill('SIGKILL'); }
});

// r1.4 a TERM, INT or HUP to the check: one bounded attempt to publish a fail (SIGKILL is outside the guarantee)
test('credit-burn: a TERM, INT or HUP during the work publishes a fail at once', () => {
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    const started = Date.now();
    const r = check(rich(), { hang: 60, kill: { signal, ms: 1500 } });
    assert.ok(Date.now() - started < 10_000, `${signal}: held for ${Date.now() - started} ms`);
    assert.match(lastLine(r), new RegExp(`^CHECK credit-burn fail · credit-burn was stopped by ${signal.slice(3)} before it published`), `${signal}: ${r.line}`);
    assert.match(stateLine(r), /^CHECK credit-burn fail · credit-burn was stopped by /, `${signal}: the state line`);
    assert.equal(r.status, 1, signal);
  }
});

test('credit-burn: a TERM during the publish (the ok printed, the lock held) ends in a fail line', () => {
  const state = fresh(); const holder = holdLock(state, 60);
  try {
    const started = Date.now();
    const r = check(rich(), { env: { CHECK_STATE_DIR: state }, kill: { signal: 'SIGTERM', ms: 3000 } });
    assert.ok(Date.now() - started < 12_000, `held for ${Date.now() - started} ms`);
    const lines = r.line.split('\n');
    assert.match(lines[0], /^CHECK credit-burn ok · /, r.line);
    assert.match(lines.at(-1), /^CHECK credit-burn fail · credit-burn was stopped by TERM before it published/, r.line);
    assert.match(r.stderr, /could not be written to .*credit-burn\.line/, r.stderr);
    assert.equal(r.status, 1);
  } finally { holder.kill('SIGKILL'); }
});

// r1.5 the clock again before the time-dependent arithmetic. CHECK_NOW_FINAL stands in for it (with CHECK_NOW).
test('credit-burn: a reading that runs past expiry after acquisition is judged at its end (CHECK_NOW_FINAL)', () => {
  const ans = spend([row('2026-12-10', 'jobs', 199.99), row('2027-01-03', 'jobs', 100), row('2027-01-04', 'jobs', 100),
    row('2027-01-05', 'jobs', 100)], { today: '2027-01-06' });
  // acquisition ends at 23:51:50Z (a warn: it burns out 9 s later); the reading then takes until 23:52:05Z, past expiry
  const env = { CHECK_NOW_AFTER: String(at('2027-01-06T23:51:50Z')) };
  assert.match(check(ans, { now: '2027-01-06T23:51:50Z', env }).line, /^CHECK credit-burn warn /, 'the control: a warn when judged at 23:51:50Z');
  const r = check(ans, { now: '2027-01-06T23:51:50Z', env: { ...env, CHECK_NOW_FINAL: String(at('2027-01-06T23:52:05Z')) } });
  fails(r, /expired 2027-01-06 15:52 PST with \$0\.01 unspent/, 'judged after the reading');
  for (const [what, now, fin, re] of [
    ['crosses midnight UTC', '2026-12-24T23:59:50Z', String(at('2026-12-25T00:00:10Z')), /the reading crossed a UTC day \(began 2026-12-24\)/],
    ['the clock went back', '2026-12-24T18:00:00Z', String(at('2026-12-24T17:59:00Z')), /the clock went back while the answer was read/],
    ['a leading zero', '2026-12-24T18:00:00Z', `0${at('2026-12-24T18:00:10Z')}`, /bad CHECK_NOW_FINAL/]]) {
    fails(check(rich(), { now, env: { CHECK_NOW_FINAL: fin } }), re, what);
  }
});

test('credit-burn: on the real clock, a ledger read slowed across expiry is judged after it, and a slow projection is not published', (t) => {
  if (nearMidnight()) { t.skip('within a minute of UTC midnight: the day would change under the test'); return; }
  assert.match(realClock(30).line, /^CHECK credit-burn ok · Test credit: \$498\.00 spent, \$0\.00 left/, 'the control: ok on the real clock');
  const slowLedger = realClock(6, { jq: '#!/bin/sh\ncase "$*" in *"--argjson aliases"*) sleep 8 ;; esac\nexec /usr/bin/jq "$@"\n' });
  assert.match(slowLedger.line, /^CHECK credit-burn fail · Test credit: .*burns out never: expired .* with \$0\.00 unspent/, slowLedger.line);
  const slowMath = realClock(6, { jq: '#!/bin/sh\ncase "$*" in *"--argjson left"*) sleep 8 ;; esac\nexec /usr/bin/jq "$@"\n' });
  assert.match(slowMath.line, /^CHECK credit-burn fail · the judgement took \d+ s or crossed a decision boundary/, slowMath.line);
});
