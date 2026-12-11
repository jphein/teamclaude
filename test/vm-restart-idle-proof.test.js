// scripts/vm-restart-idle.sh, after the restart: the proof (part 1: verified, orphans, lookups, no new child). Split from vm-restart-idle-script.test.js (row 82e0cd1f).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BUSYBOX, WIDE, restartRun, ONCE_THEN_FAIL } from '../test-helpers/vm-restart-proof.js';

test('the remote body runs under BusyBox sh in these tests (the VM shell)', () => {
  assert.ok(BUSYBOX, 'busybox must be installed for the restart-proof tests');
});

test('restart verified: old child gone, new child recorded, owns :3456 and serves → exit 0, says which', async () => {
  const r = await restartRun({ verifyWait: WIDE, restart: 'OLDGONE; NEWCHILD(5151,200); LISTENER(5151)' });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /old child 4242:100 gone, new child 5151:200 alone on :3456 and serving/);
});

test('the 11-15 orphan: a new child recorded but the old one still alive and on :3456 → exit 3, named', async () => {
  const r = await restartRun({ restart: 'NEWCHILD(5151,200)' });
  assert.equal(r.code, 3);
  assert.doesNotMatch(r.out, /restarted/);
  assert.match(r.err, /old child 4242:100 is STILL ALIVE.*:3456 listeners are \[4242\], not only the new child 5151/);
});


test('a lookup that fails on a later pass keeps the listener set it saw: the orphan is still named', async () => {
  const r = await restartRun({ restart: `NEWCHILD(5151,200); echo '${ONCE_THEN_FAIL}' > $D/lcmd`, listenerCmd: 'sh $D/lcmd' });
  assert.equal(r.code, 3);
  assert.match(r.err, /old child 4242:100 is STILL ALIVE.*:3456 listeners are \[4242\], not only the new child 5151/);
});

test('an earlier listener set never stands in for a fresh one: no success, and it never opens the success branch', async () => {
  const r = await restartRun({ restart: `OLDGONE; NEWCHILD(5151,200); LISTENER(5151); echo '${ONCE_THEN_FAIL}' > $D/lcmd`, listenerCmd: 'sh $D/lcmd' });
  assert.equal(r.code, 3, r.out);
  assert.doesNotMatch(r.out, /restarted/);
  // Only the pass whose lookup succeeded asked the proxy; the kept set on later passes did not
  // (xreview 7135725382 item 2: the branch needs a fresh lookup on this pass, then a fresh own2).
  assert.equal(r.hits, 1, `quota requests: ${r.hits}`);
});

test('a later lookup that succeeds but finds no listener (genuinely gone) fails the restart and says so', async () => {
  const onceThenEmpty = 'if [ -e $D/looked ]; then exit 0; fi; touch $D/looked; cat $D/listener';
  const r = await restartRun({ restart: `OLDGONE; NEWCHILD(5151,200); LISTENER(5151); echo '${onceThenEmpty}' > $D/lcmd`, listenerCmd: 'sh $D/lcmd' });
  assert.equal(r.code, 3, r.out);
  assert.doesNotMatch(r.out, /restarted/);
  assert.match(r.err, /:3456 listeners are \[\], not only the new child 5151/);
});

test('no child on record before, an orphan still serving :3456 → exit 3 (no success without a proof)', async () => {
  const r = await restartRun({ before: 'mkdir -p $D/proc/9999; echo "9999 (node) S 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 50 0" > $D/proc/9999/stat; echo 9999 > $D/listener', restart: 'NEWCHILD(5151,200)' });
  assert.equal(r.code, 3);
  assert.match(r.err, /:3456 listeners are \[9999\], not only the new child 5151/);
});

test('a zombie replacement does not count as a new child → exit 3', async () => {
  const r = await restartRun({ restart: 'OLDGONE; NEWCHILD(5151,200,Z); LISTENER(5151)' });
  assert.equal(r.code, 3);
  assert.match(r.err, /no live new child recorded/);
});

test('a new child that does not answer → exit 3, the quota URL named', async () => {
  const r = await restartRun({ restart: 'OLDGONE; NEWCHILD(5151,200); LISTENER(5151)', quota: 503 });
  assert.equal(r.code, 3);
  assert.match(r.err, /teamclaude\/quota did not answer 200 in time/);
});

test('an answer that only comes after the deadline is not a proof → exit 3', async () => {
  const r = await restartRun({ restart: 'OLDGONE; NEWCHILD(5151,200); LISTENER(5151)', delayMs: 6000 });
  assert.equal(r.code, 3);
});

test('the child record never changes (restart did nothing) → exit 3', async () => {
  const r = await restartRun({ restart: 'true' });
  assert.equal(r.code, 3);
  assert.match(r.err, /old child 4242:100 is STILL ALIVE.*the child did not change/);
});

// ---------- Drain mode (Sen 2026-12-10 18:34: nine live lanes leave no 0-in-flight moment in the evening).
// PHASE=drain restarts without the idle wait: the proxy's own SIGTERM drain (src/drain.js, drainSeconds 90
// under OpenRC TERM/100) lets open streams finish and turns new requests away with a retryable 503.

test('drain: a busy pool is restarted anyway, and the same proof is required → exit 0, says "after a drain"', async () => {
  const r = await restartRun({ phase: 'drain', idle: 'false', verifyWait: WIDE, restart: 'OLDGONE; NEWCHILD(5151,200); LISTENER(5151)' });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /restarted after a drain: old child 4242:100 gone, new child 5151:200 alone on :3456 and serving/);
});

test('drain: an unproved restart is still exit 3 (the orphan case)', async () => {
  const r = await restartRun({ phase: 'drain', idle: 'false', restart: 'NEWCHILD(5151,200)' });
  assert.equal(r.code, 3);
  assert.match(r.err, /old child 4242:100 is STILL ALIVE/);
});
