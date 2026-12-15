import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createDrainState } from '../src/drain.js';

// The operator drain state in isolation (upstream 96e1255): the flag and the in-flight count the
// listener keeps. The server-level behaviour is in server-drain.test.js and mitm-drain.test.js.
// Upstream's waitForIdle and resolveDrainTimeoutSeconds tests are not taken: the fork does not
// take proxy.drainTimeoutSeconds (its drainSeconds restart drain covers SIGTERM, drain.test.js).

test('a new drain state admits everything and has nothing in flight', () => {
  assert.deepEqual(createDrainState().status(), { draining: false, since: null, inFlight: 0 });
});

test('start and stop flip the flag, and since is the moment the drain began', () => {
  // A controlled clock: two starts in the same millisecond would give the same `since` either way.
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-15T12:00:00.000Z') });
  try {
    const drain = createDrainState();
    drain.start();
    const { since } = drain.status();
    assert.equal(drain.status().draining, true);
    assert.equal(since, '2026-12-15T12:00:00.000Z');
    mock.timers.tick(60_000);
    drain.start();
    assert.equal(drain.status().since, since, 'a second start keeps the original time');
    drain.stop();
    assert.deepEqual(drain.status(), { draining: false, since: null, inFlight: 0 });
  } finally {
    mock.timers.reset();
  }
});

test('enter counts a request, and its release uncounts it exactly once', () => {
  const drain = createDrainState();
  const a = drain.enter();
  const b = drain.enter();
  assert.equal(drain.status().inFlight, 2);
  a();
  a();
  assert.equal(drain.status().inFlight, 1, 'a second release of the same request is a no-op');
  b();
  assert.equal(drain.status().inFlight, 0);
});
