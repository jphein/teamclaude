// Security scan 12-11 F32: Node replaces an interval past 2^31-1 ms with 1 ms, so an unbounded warmupSeconds ran a
// keep-warm sweep and a log line every millisecond, and the setting persisted across restarts. Every setter now has a
// 7-day ceiling and the warmer clamps whatever still reaches it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { setWarmupSeconds, MAX_WARMUP_SECONDS, ConfigOpError } from '../src/config-ops.js';
import { applySettingsChanges, SettingsError } from '../src/settings.js';
import { Warmer, MAX_WARMUP_INTERVAL_MS, MIN_WARMUP_INTERVAL_MS, clampWarmupInterval } from '../src/warmer.js';

const NODE_MAX_TIMER_MS = 2 ** 31 - 1;

test('F32: the ceiling is under the largest delay Node keeps', () => {
  assert.equal(MAX_WARMUP_INTERVAL_MS, MAX_WARMUP_SECONDS * 1000);
  assert.ok(MAX_WARMUP_INTERVAL_MS <= NODE_MAX_TIMER_MS);
});

test('F32: setWarmupSeconds (CLI and MCP) refuses an interval past 7 days, and keeps 7 days', () => {
  const config = /** @type {any} */ ({});
  assert.throws(() => setWarmupSeconds(config, 3_000_000), ConfigOpError);
  assert.equal(config.warmupSeconds, undefined, 'nothing written');
  setWarmupSeconds(config, MAX_WARMUP_SECONDS);
  assert.equal(config.warmupSeconds, MAX_WARMUP_SECONDS);
  assert.throws(() => setWarmupSeconds(config, MAX_WARMUP_SECONDS + 1), ConfigOpError);
});

test('F32: the settings endpoint (operator and SSO) refuses it too', () => {
  const config = /** @type {any} */ ({ warmupSeconds: 0 });
  assert.throws(() => applySettingsChanges(config, { set: { warmupSeconds: 3_000_000 } }),
    (/** @type {any} */ e) => e instanceof SettingsError && /warmupSeconds: must be at most/.test(String(e.problems ?? e.message)));
  assert.equal(config.warmupSeconds, 0);
  applySettingsChanges(config, { set: { warmupSeconds: 3600 } });
  assert.equal(config.warmupSeconds, 3600);
  applySettingsChanges(config, { set: { warmupSeconds: MAX_WARMUP_SECONDS } });
  assert.equal(config.warmupSeconds, MAX_WARMUP_SECONDS, 'exactly 7 days is kept');
  assert.throws(() => applySettingsChanges(config, { set: { warmupSeconds: MAX_WARMUP_SECONDS + 1 } }), SettingsError);
});

test('F32: the warmer clamps an interval that still reaches it, and arms no timer past Node\'s limit', () => {
  for (const [given, want] of /** @type {[unknown, number][]} */ ([
    [3_000_000_000, MAX_WARMUP_INTERVAL_MS], [Infinity, 0], [NaN, 0], [-5, 0], [0, 0], ['60000', 0], [60_000, 60_000],
    [1, MIN_WARMUP_INTERVAL_MS], [0.5, MIN_WARMUP_INTERVAL_MS], [59_999, MIN_WARMUP_INTERVAL_MS],
  ])) assert.equal(clampWarmupInterval(given), want, String(given));
  const am = new AccountManager([], 0.98);
  const w = new Warmer(am, { intervalMs: 3_000_000_000, transport: 'claude', port: 3456, apiKey: 'k', log: () => {} });
  assert.equal(w.intervalMs, MAX_WARMUP_INTERVAL_MS, 'constructor');
  try {
    w.reschedule(3_000_000_000);
    assert.equal(w.intervalMs, MAX_WARMUP_INTERVAL_MS, 'reschedule');
    const timer = /** @type {any} */ (w.timer);
    assert.ok(timer, 'an interval is armed');
    assert.equal(timer._idleTimeout, MAX_WARMUP_INTERVAL_MS, 'the armed delay is the ceiling, not 1 ms');
  } finally {
    w.stop();
  }
});

test('F32: start() arms the clamped interval; rescheduling to a bad value removes the timer', () => {
  const am = new AccountManager([], 0.98);
  for (const [given, armed] of /** @type {[number, number][]} */ ([[3_000_000_000, MAX_WARMUP_INTERVAL_MS], [1, MIN_WARMUP_INTERVAL_MS]])) {
    const w = new Warmer(am, { intervalMs: given, transport: 'claude', port: 3456, apiKey: 'k', log: () => {} });
    try {
      w.start();
      assert.equal(/** @type {any} */ (w.timer)?._idleTimeout, armed, `start() with ${given}`);
      for (const bad of [Infinity, NaN, 0]) {
        w.reschedule(armed);
        const old = /** @type {any} */ (w.timer);
        w.reschedule(bad);
        assert.equal(w.timer, null, `reschedule(${bad}) leaves no timer`);
        assert.equal(w.intervalMs, 0);
        assert.equal(old._destroyed || old._idleTimeout === -1, true, 'the old timer was cleared');
      }
    } finally {
      w.stop();
    }
  }
});
