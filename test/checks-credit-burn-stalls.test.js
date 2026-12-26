// scripts/checks/credit-burn.sh, the second of three files (test/checks-credit-burn.test.js says what the check proves
// and why the tests are split): forge's pipe and its children, stalls in any step, and the shipped deadline.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, chmodSync, readFileSync, mkdirSync, readdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { C, fresh, BASE_ENV } from '../test-helpers/checks-harness.js';
import { conf, at, SYS_PATH, NOW, row, spend, check, fails, capped } from '../test-helpers/credit-burn-harness.js';

// xreview #219 r4.1: a child still holding forge's stdout (even one that left forge's process group with setsid) is a
// writer that outlived forge: the answer is not known to be finished, so it is killed and the reading fails, at once
// xreview #219 r5.1-3: forge's stdout is a pipe the check's own head reads; a child that left forge's group and kept
// stdout keeps the pipe from its end, so the read deadline (forge's + 3 s) ends it as a fail. Nothing is hunted.
test('credit-burn: a forge that exits 0 and leaves a detached child on its stdout is a fail at the read deadline', () => {
  const d = fresh(); const pidf = join(d, 'pid'); const state = fresh();
  const rich = spend([row('2026-12-10', 'jobs', 500)]);
  const started = Date.now();
  const r = check(rich, { after: `setsid sleep 30 &\necho $! > '${pidf}'\n`, env: { CHECK_STATE_DIR: state, CHECK_FORGE_TIMEOUT: '2' } });
  const took = Date.now() - started;
  try { process.kill(Number(readFileSync(pidf, 'utf8'))); } catch { /* gone */ }
  assert.ok(took < 15_000, `held for ${took} ms`);
  fails(r, /a writer outlived forge or forge timed out \(no end of its output within 5 s\)/, 'setsid child on stdout');
  assert.deepEqual(readdirSync(state).filter((f) => f.startsWith('.')), [], 'a temporary directory was left behind');
});

test('credit-burn: forge writes to a pipe, never a file, and an answer over 8 MiB is a fail', () => {
  const marker = join(fresh(), 'fd1');
  const r = check(spend([]), { after: `readlink /proc/$$/fd/1 > '${marker}'\nhead -c 20000000 /dev/zero 2>/dev/null\n` });
  fails(r, /forge spend answer over 8 MiB/, 'a 20 MB answer');
  assert.match(readFileSync(marker, 'utf8'), /^pipe:/, 'forge was given a path');
});

// xreview #219 r5.3: with a path, a child could swap the answer for a FIFO and stall the check's read; forge has none
test('credit-burn: a forge that tries to swap its answer for a FIFO finds only a pipe: the reading is ok and not held', () => {
  const marker = join(fresh(), 'fd1');
  const rich = spend([row('2026-12-10', 'jobs', 500)]);
  const started = Date.now();
  const r = check(rich, { after: `p=$(readlink /proc/$$/fd/1)\necho "$p" > '${marker}'\ncase $p in /*) rm -f "$p" && mkfifo "$p" ;; esac\n` });
  assert.ok(Date.now() - started < 20_000, 'held');
  assert.match(readFileSync(marker, 'utf8'), /^pipe:/, 'forge was given a path');
  assert.match(r.line, /^CHECK credit-burn ok /, r.line);
});

test('credit-burn: a conf that is a FIFO with no writer, /dev/zero, a link to a FIFO or over 64 KiB is a fresh fail within the deadline, over the last ok', () => {
  const state = fresh(); const d = fresh();
  const rich = spend([row('2026-12-10', 'jobs', 500)]);
  const fifo = join(d, 'fifo'); execFileSync('mkfifo', [fifo]);
  const link = join(d, 'link.json'); symlinkSync(fifo, link);
  // a conf in shape, padded past the size cap with JSON whitespace: only the cap refuses it
  const big = join(d, 'big.json'); writeFileSync(big, JSON.stringify(conf()) + ' '.repeat(70 * 1024));
  for (const [what, path, re] of [['a FIFO', fifo, /bad conf fifo: not a regular file, at /],
    ['/dev/zero', '/dev/zero', /bad conf zero: not a regular file, at /],
    ['a link to a FIFO', link, /bad conf link\.json: not a regular file, at /],
    ['over 64 KiB', big, /bad conf big\.json: over 64 KiB, at /]]) {
    assert.match(check(rich, { env: { CHECK_STATE_DIR: state } }).line, /^CHECK credit-burn ok /, `${what}: the ok before`);
    const r = capped({ CHECK_STATE_DIR: state, CHECK_CREDIT_CONF: path });
    assert.ok(r.took < 15_000, `${what}: took ${r.took} ms`);
    fails(r, re, what);
    assert.deepEqual(r.calls, [], `${what}: forge was asked`);
    assert.equal(readFileSync(join(state, 'credit-burn.line'), 'utf8').trim(), r.line, `${what}: the published line is not this fail`);
  }
});

// xreview #219 r3.2: a child forge leaves behind still holds the answer file open for writing, so the size, NUL and
// JSON checks must all judge ONE copy taken after forge's deadline. This child appends JSON whitespace in 16-byte
// writes, before and after forge's exit: any copy of it is a valid answer, while two reads of the live file see
// different sizes.
test('credit-burn: a detached child that keeps appending to the answer after forge exits is a writer that outlived forge: a fail', () => {
  const d = fresh(); const pidf = join(d, 'pid'); const state = fresh();
  const rich = spend([row('2026-12-10', 'jobs', 500)]);
  // forge waits until the child is mid-stream, then exits: about one 16-byte write a millisecond, for 2 s after it
  const r = check(rich, { after: `setsid bash -c 'end=$((SECONDS + 10)); while [ $SECONDS -lt $end ]; do printf "%16s" " "; sleep 0.001; done' &\necho $! > '${pidf}'\nsleep 0.3\n`, env: { CHECK_STATE_DIR: state, CHECK_FORGE_TIMEOUT: '2' } });
  try { process.kill(Number(readFileSync(pidf, 'utf8'))); } catch { /* already gone */ }
  fails(r, /a writer outlived forge or forge timed out/, 'appending child');
  assert.deepEqual(readdirSync(state).filter((f) => f.startsWith('.')), [], 'a temporary file was left behind');
});


// xreview #219 r4.1 (the reviewer's case): forge prints a complete-looking answer, leaves a child in its process group
// that appends a second document a second later, and exits 0. A snapshot at forge's exit reads the first document
// (ok); the producer's answer is malformed. Through the pipe the check reads to the end of every writer's output, so
// it reads both documents and refuses them.
test('credit-burn: a child left in forge\'s process group that appends a second document after forge exits 0 is a fail', () => {
  const rich = spend([row('2026-12-10', 'jobs', 500)]);
  const started = Date.now();
  const r = check(rich, { after: `( sleep 1; printf '{"ok":true}\\n' ) &\n` });
  assert.ok(Date.now() - started < 20_000, 'held');
  fails(r, /forge spend answer is not one JSON object/, 'second document');
});

// xreview #219 r4.2: the decision uses the clock after acquisition. CHECK_NOW_AFTER (only with CHECK_NOW) stands in
// for the clock read once forge is done, so no test really sleeps across a boundary.
test('credit-burn: an acquisition that runs past expiry is judged at its end: the reviewer\'s 23:51:50Z case fails, never warns', () => {
  // $499.99 before the expiry day, $100 on each of 01-03..01-05: at 23:51:50Z it burns out 9 s later (a warn); at
  // 23:52:10Z, after forge took 20 s, the credit has expired with $0.01 left (a fail)
  const ans = spend([row('2026-12-10', 'jobs', 199.99), row('2027-01-03', 'jobs', 100), row('2027-01-04', 'jobs', 100),
    row('2027-01-05', 'jobs', 100)], { today: '2027-01-06' });
  assert.match(check(ans, { now: '2027-01-06T23:51:50Z' }).line, /^CHECK credit-burn warn /, 'the control: judged at the start it warns');
  const r = check(ans, { now: '2027-01-06T23:51:50Z', env: { CHECK_NOW_AFTER: String(at('2027-01-06T23:52:10Z')) } });
  fails(r, /expired 2027-01-06 15:52 PST with \$0\.01 unspent/, 'judged at the end');
});

test('credit-burn: an acquisition that crosses a UTC day, a clock that went back, or a bad CHECK_NOW_AFTER is a fail', () => {
  const rich = spend([row('2026-12-10', 'jobs', 500)]);
  for (const [what, now, after, re] of [
    ['crosses midnight UTC', '2026-12-24T23:59:50Z', String(at('2026-12-25T00:00:10Z')), /acquisition crossed a UTC day \(began 2026-12-24\)/],
    ['the clock went back', '2026-12-24T18:00:00Z', String(at('2026-12-24T17:59:00Z')), /the clock went back during acquisition/],
    ['a leading zero', '2026-12-24T18:00:00Z', `0${at('2026-12-24T18:00:10Z')}`, /bad CHECK_NOW_AFTER/]]) {
    assert.match(check(rich, { now }).line, /^CHECK credit-burn ok /, `${what}: the control`);
    fails(check(rich, { now, env: { CHECK_NOW_AFTER: after } }), re, what);
  }
});

// the group half of r4.1: a child that stays in forge's group but closed forge's stdout holds no fd on the answer
// (fuser cannot see it) and could still reopen and write it by path; it is a writer that outlived forge
// a child that closed forge's stdout holds neither the pipe nor any path to the answer: it cannot change what is read
test('credit-burn: a child left in forge\'s group that closed its stdout cannot reach the answer: the reading is ok', () => {
  const d = fresh(); const pidf = join(d, 'pid');
  const rich = spend([row('2026-12-10', 'jobs', 500)]);
  const r = check(rich, { after: `( exec >/dev/null; exec sleep 30 ) &\necho $! > '${pidf}'\n` });
  try { process.kill(Number(readFileSync(pidf, 'utf8'))); } catch { /* gone */ }
  assert.match(r.line, /^CHECK credit-burn ok /, r.line);
});

// xreview #219 r5.3: every bounded step that runs out of time publishes a fail (never the service's own 120 s)
test('credit-burn: a stalled read of the answer (the NUL test, the reading) is a fail within CHECK_READ_TIMEOUT', () => {
  const rich = spend([row('2026-12-10', 'jobs', 500)]);
  for (const [tool, body] of [
    ['tr', '#!/bin/sh\n[ "$1" = -d ] && sleep 30\nexec /usr/bin/tr "$@"\n'],
    ['jq', '#!/bin/sh\nfor a; do :; done\ncase $a in /proc/self/fd/3) sleep 30 ;; esac\nexec /usr/bin/jq "$@"\n']]) {
    const started = Date.now();
    const r = check(rich, { tools: { [tool]: body }, env: { CHECK_READ_TIMEOUT: '1' } });
    assert.ok(Date.now() - started < 15_000, `${tool}: held`);
    fails(r, /forge spend answer not read within 1 s/, `${tool} stalled`);
  }
});

// xreview #219 r6.1: ONE end-to-end deadline. Every step (the conf's realpath and its jq, the window's jq, the NUL
// count's tr and wc, forge, the reading) runs under a supervisor that publishes a fail when the deadline passes, with
// time kept back for the publish itself. CHECK_DEADLINE (seconds, only shortens) stands in for the default here.
test('credit-burn: a stall in any step (realpath, the conf jq, the window jq, wc) is a published fail at the deadline', () => {
  const rich = spend([row('2026-12-10', 'jobs', 500)]);
  for (const [what, tools] of [
    ['realpath', { realpath: '#!/bin/sh\nsleep 60\n' }],
    ['the conf jq', { jq: '#!/bin/sh\nfor a; do :; done\ncase $a in */conf) sleep 60 ;; esac\nexec /usr/bin/jq "$@"\n' }],
    ['the window jq', { jq: '#!/bin/sh\ncase "$*" in *ARGS.positional*) sleep 60 ;; esac\nexec /usr/bin/jq "$@"\n' }],
    ['wc', { wc: '#!/bin/sh\nsleep 60\nexec /usr/bin/wc "$@"\n' }]]) {
    const state = fresh(); const started = Date.now();
    const r = check(rich, { tools, env: { CHECK_STATE_DIR: state, CHECK_DEADLINE: '4' } });
    const took = Date.now() - started;
    assert.ok(took < 15_000, `${what}: held for ${took} ms`);
    fails(r, /credit-burn did not finish within its 4 s deadline/, what);
    assert.match(readFileSync(join(state, 'credit-burn.line'), 'utf8'), /^CHECK credit-burn fail · credit-burn did not finish within its 4 s deadline/, `${what}: not published`);
  }
});

// the reviewer's reproduction at the shipped numbers, at the worst: a jq that sleeps on the conf and the state
// directory's lock held by another run, so the publish waits out its own bound for it. The fail line must still be out
// (stdout, the journal) before the unit's TimeoutStartSec would kill the check: the deadline, its KILL grace and the
// publish's own wait all fit under the unit's limit. The run takes an injected 4 s deadline: at the shipped 100 s one
// test took 102 s of the runner's 120 s per-file limit, and its file was cancelled at any load. What the run adds to its
// deadline (the fallback's lock wait) does not depend on the deadline, so the shipped run's time is that overhead plus
// DEADLINE_MAX, both read from what ships.
test('credit-burn: at the shipped deadline, with the state lock held, a jq that sleeps on the conf still gets its fail line out before the unit kills it', () => {
  const unit = readFileSync(join(C, 'systemd', 'teamclaude-check-credit-burn.service'), 'utf8');
  const limit = Number(unit.match(/^TimeoutStartSec=(\d+)$/m)[1]);
  const max = Number(readFileSync(join(C, 'credit-burn.sh'), 'utf8').match(/^DEADLINE_MAX=(\d+)\b/m)[1]);
  const deadline = 4;
  assert.ok(deadline < max, `the injected deadline (${deadline} s) must be one the check honours: under DEADLINE_MAX (${max} s)`);
  const d = fresh(); const bin = join(d, 'bin'); mkdirSync(bin); const state = fresh();
  writeFileSync(join(bin, 'forge'), '#!/bin/sh\nexit 9\n'); chmodSync(join(bin, 'forge'), 0o755);
  writeFileSync(join(bin, 'jq'), '#!/bin/sh\nfor a; do :; done\ncase $a in */conf) sleep 600 ;; esac\nexec /usr/bin/jq "$@"\n'); chmodSync(join(bin, 'jq'), 0o755);
  const holder = spawn('flock', [state, 'sleep', '120'], { stdio: 'ignore' });
  try {
    let held = false;
    for (let i = 0; i < 50 && !held; i++) { held = spawnSync('flock', ['-n', state, 'true']).status !== 0; if (!held) spawnSync('sleep', ['0.1']); }
    assert.ok(held, 'the state lock was not taken');
    const started = Date.now();
    const r = spawnSync('bash', [join(C, 'credit-burn.sh')], { env: { ...BASE_ENV, PATH: `${bin}:${SYS_PATH}`, CHECK_NOW: String(at(NOW)), CHECK_STATE_DIR: state, CHECK_DEADLINE: String(deadline) }, encoding: 'utf8', timeout: 60_000 });
    const took = (Date.now() - started) / 1000;
    assert.match(r.stdout.trim(), new RegExp(`^CHECK credit-burn fail · credit-burn did not finish within its ${deadline} s deadline`), r.stdout);
    assert.match(r.stderr, /could not be written to .*credit-burn\.line/, `the held lock is not named: ${r.stderr}`);
    assert.equal(r.status, 1, 'a fail that could not reach the state directory exits 1');
    // observed: the deadline plus the fallback's 2 s lock wait; at the shipped deadline that is (took - deadline) + max.
    // The worst case adds what this run did not need: the deadline's KILL grace (2 s) and the rest of the fallback's
    // bound (5 + 1 - 2 s). All of it under the unit's limit.
    const shipped = took - deadline + max;
    assert.ok(shipped + 2 + 4 < limit, `at the shipped ${max} s deadline this run takes ${shipped} s; with the worst case's 6 s more it reaches the unit's ${limit} s`);
    // the runner cancels a whole test FILE at 120 s (scripts/run-tests.mjs --test-timeout=120000): one test may take
    // only a small part of that, or the file is cancelled at any load
    assert.ok(took < 30, `took ${took} s: one test may take a small part of the runner's 120 s per-file limit, never most of it`);
  } finally { holder.kill('SIGKILL'); }
});
