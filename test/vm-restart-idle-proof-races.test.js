// scripts/vm-restart-idle.sh, after the restart: the proof (part 2: late exits, phases, respawns, answers in flight). Split from vm-restart-idle-script.test.js (row 82e0cd1f).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { WIDE, restartRun } from '../test-helpers/vm-restart-proof.js';

test('the old child exits a moment after the record changes → still verified within the window', async () => {
  const r = await restartRun({ verifyWait: WIDE, restart: 'NEWCHILD(5151,200); LISTENER(5151); (sleep 1; rm -rf $D/proc/4242) &' });
  assert.equal(r.code, 0, r.err);
});

test('the same pid reused by a new child (new start time) counts as a new child', async () => {
  const r = await restartRun({ verifyWait: WIDE, restart: 'OLDGONE; NEWCHILD(4242,999); LISTENER(4242)' });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /new child 4242:999 alone on :3456/);
});

test('wait phase never idle → exit 1, no restart attempted', async () => {
  const r = await restartRun({ restart: 'touch $D/restarted', idle: 'false', phase: 'wait' });
  assert.equal(r.code, 1);
  assert.match(r.err, /never at 0 in-flight/);
  assert.equal(existsSync(join(r.dir, 'restarted')), false);
});

test('wait phase idle → exit 0 and nothing restarted (the restart is the second phase)', async () => {
  const r = await restartRun({ verifyWait: WIDE, restart: 'touch $D/restarted', phase: 'wait' });
  assert.equal(r.code, 0);
  assert.equal(existsSync(join(r.dir, 'restarted')), false);
});

test('restart phase busy → exit 10 at once, no waiting, nothing restarted', async () => {
  const t0 = Date.now();
  const r = await restartRun({ restart: 'touch $D/restarted', idle: 'false' });
  assert.equal(r.code, 10);
  assert.match(r.err, /busy again at the restart moment/);
  assert.ok(Date.now() - t0 < 1500, 'did not wait for idle');
  assert.equal(existsSync(join(r.dir, 'restarted')), false);
});

test('the new child plus an orphan both on :3456 (different addresses) → exit 3, both named', async () => {
  const r = await restartRun({ restart: 'OLDGONE; NEWCHILD(5151,200); LISTENER(5151 9999)' });
  assert.equal(r.code, 3);
  assert.match(r.err, /:3456 listeners are \[5151 9999\], not only the new child 5151/);
});

test('an unreadable child record before the restart → refuse to restart (exit 3, nothing restarted)', async () => {
  const r = await restartRun({ before: 'echo garbage > $D/child_pid', restart: 'echo RESTARTED >&2' });
  assert.equal(r.code, 3);
  assert.match(r.err, /cannot identify the current child/);
  assert.doesNotMatch(r.err, /RESTARTED/);
});

test('a record whose pid is already gone before the restart counts as "none on record"', async () => {
  const r = await restartRun({ verifyWait: WIDE, before: 'mkdir -p $D/proc; echo 4242 > $D/child_pid', restart: 'NEWCHILD(5151,200); LISTENER(5151)' });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /old child none on record gone, new child 5151:200/);
});

test('a respawn while the quota answer is in flight: the answer is not credited to the new record → exit 3', async () => {
  const r = await restartRun({ restart: 'OLDGONE; NEWCHILD(5151,200); LISTENER(5151)', onRequest: 'NEWCHILD(6161,300)', delayMs: 300 });
  assert.equal(r.code, 3);
  assert.match(r.err, /:3456 listeners are \[5151\], not only the new child 6161/);
});

test('the respawn fixture is complete before the answer, however slow the edit (a loaded suite)', async () => {
  const r = await restartRun({ restart: 'OLDGONE; NEWCHILD(5151,200); LISTENER(5151)', onRequest: 'sleep 0.6; NEWCHILD(6161,300)', delayMs: 0 });
  assert.equal(r.code, 3);
  assert.match(r.err, /not only the new child 6161/);
});

test("the live VM's answer, the proxy's own 401 authentication_error (trustLoopback false), counts as serving", async () => {
  const r = await restartRun({ verifyWait: WIDE, restart: 'OLDGONE; NEWCHILD(5151,200); LISTENER(5151)', quota: 401, body: '{"type":"error","error":{"type":"authentication_error","message":"Invalid proxy API key"}}' });
  assert.equal(r.code, 0, r.err);
});

test('a bare 401 from something else does not count as serving → exit 3', async () => {
  const r = await restartRun({ restart: 'OLDGONE; NEWCHILD(5151,200); LISTENER(5151)', quota: 401, body: 'nope' });
  assert.equal(r.code, 3);
  assert.match(r.err, /did not answer 200 in time/);
});

test('an orphan opens :3456 while the answer is in flight: listener set re-checked after it → exit 3', async () => {
  const r = await restartRun({ restart: 'OLDGONE; NEWCHILD(5151,200); LISTENER(5151)', onRequest: 'LISTENER(5151 9999)', delayMs: 300 });
  assert.equal(r.code, 3);
  assert.match(r.err, /:3456 listeners are \[5151 9999\]/);
});

test('the old child still present but its stat unreadable is "could not be checked", never "gone" → exit 3', async () => {
  const r = await restartRun({ restart: 'NEWCHILD(5151,200); LISTENER(5151); rm -f $D/proc/4242/stat' });
  assert.equal(r.code, 3);
  assert.match(r.err, /old child 4242:100 could not be checked/);
});

test('a child record in a directory that cannot be searched → refuse to restart (unknown, not none)', async () => {
  const r = await restartRun({ before: 'mkdir -p $D/rec; echo 4242 > $D/rec/child_pid; chmod 000 $D/rec', restart: 'echo RESTARTED >&2', childFile: 'rec/child_pid' });
  assert.equal(r.code, 3);
  assert.match(r.err, /cannot identify the current child/);
});

test('a listener lookup that fails after printing the new pid is not a listener set → exit 3', async () => {
  const r = await restartRun({ restart: 'OLDGONE; NEWCHILD(5151,200); LISTENER(5151); echo "cat $D/listener; exit 1" > $D/lcmd' , listenerCmd: 'sh $D/lcmd' });
  assert.equal(r.code, 3);
  assert.match(r.err, /listener lookup failed or timed out/);
});
