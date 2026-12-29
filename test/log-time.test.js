import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stampConsole, wantsLogTime } from '../src/log-time.js';
import { RoutingEvents } from '../src/routing-events.js';

// A supervisor that writes the server's output to a plain file adds no time, so
// an outage could not be dated from it. The server states the time itself there.

const AT = Date.parse('2026-01-02T03:04:05.678Z');

function fakeConsole() {
  /** @type {[string, unknown[]][]} */
  const out = [];
  const target = {
    log: (/** @type {unknown[]} */ ...a) => { out.push(['log', a]); },
    error: (/** @type {unknown[]} */ ...a) => { out.push(['error', a]); },
    warn: (/** @type {unknown[]} */ ...a) => { out.push(['warn', a]); },
  };
  return { target, out };
}

test('log, error and warn lines each start with the time', () => {
  const { target, out } = fakeConsole();
  stampConsole({ target, now: () => AT });
  target.log('[TeamClaude] a');
  target.error('[TeamClaude] b');
  target.warn('[TeamClaude] c');
  assert.deepEqual(out, [
    ['log', ['2026-01-02T03:04:05.678Z [TeamClaude] a']],
    ['error', ['2026-01-02T03:04:05.678Z [TeamClaude] b']],
    ['warn', ['2026-01-02T03:04:05.678Z [TeamClaude] c']],
  ]);
});

test('a format string and a value that is no string both reach the console whole', () => {
  const { target, out } = fakeConsole();
  stampConsole({ target, now: () => AT });
  const err = new Error('x');
  target.error('failed: %s', 'why', err);
  target.error(err);
  target.log();
  assert.deepEqual(out[0][1], ['2026-01-02T03:04:05.678Z failed: %s', 'why', err]);
  assert.deepEqual(out[1][1], ['2026-01-02T03:04:05.678Z', err]);
  assert.deepEqual(out[2][1], ['2026-01-02T03:04:05.678Z']);
});

test('the undo puts the console back', () => {
  const { target, out } = fakeConsole();
  stampConsole({ target, now: () => AT })();
  target.log('plain');
  assert.deepEqual(out, [['log', ['plain']]]);
});

test('no time where the reader has one (a terminal, the journal) and none twice', () => {
  assert.equal(wantsLogTime({ isTTY: false, env: {} }), true);
  assert.equal(wantsLogTime({ isTTY: true, env: {} }), false);
  assert.equal(wantsLogTime({ isTTY: false, env: { JOURNAL_STREAM: '8:123' } }), false);
});

test('a routing event keeps its text: the time is added after it is read', () => {
  const { target, out } = fakeConsole();
  const real = console.log;
  console.log = target.log;
  try {
    const undoStamp = stampConsole({ now: () => AT, target: console });
    const events = new RoutingEvents();
    const undoTap = events.tapConsole();
    console.log('[TeamClaude] Reauthed "a" via UI');
    undoTap();
    undoStamp();
    assert.deepEqual(events.list().map(e => e.text), ['Reauthed "a" via UI']);
  } finally { console.log = real; }
  assert.deepEqual(out, [['log', ['2026-01-02T03:04:05.678Z [TeamClaude] Reauthed "a" via UI']]]);
});
