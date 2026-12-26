// Flow d74d1873: a measured refresh-token expiry warning. Most seats state no expiry (the token endpoint does not say),
// so the stated-date warner is blind to them. Record each seat's full sign-in time; when a refresh token is seen to
// have expired, keep the sign-in-to-expiry lifetime as a sample; warn at 80% of the SHORTEST sample, labelled
// "estimated from N". Pure functions here; wiring (config, the expiry event) is a separate step.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MEASURED_WARN_FRACTION, MAX_LIFETIME_SAMPLES, knownSignedInAt, recordSignIn, observedLifetimeMs,
  addLifetimeSample, shortestLifetime, measuredWarnAt, measuredExpiryWarning,
} from '../src/measured-token-lifetime.js';

const DAY = 24 * 3_600_000;
const T0 = 1_700_000_000_000;

test('the fraction is 80%', () => assert.equal(MEASURED_WARN_FRACTION, 0.8));

test('recordSignIn sets signedInAt on a copy-safe record and ignores a bad time', () => {
  const row = { name: 'claude3' };
  assert.equal(recordSignIn(row, T0), row, 'returns the record it was given');
  assert.equal(row.signedInAt, T0);
  const bad = recordSignIn({ name: 'x', signedInAt: T0 }, 'yesterday');
  assert.equal(bad.signedInAt, T0, 'an unusable time leaves the held one standing');
  assert.equal(knownSignedInAt(5), null, 'epoch seconds or a count is no sign-in time');
  assert.equal(knownSignedInAt(T0), T0);
});

test('observedLifetimeMs is expiry minus sign-in, and null without both or when not positive', () => {
  assert.equal(observedLifetimeMs({ signedInAt: T0 }, T0 + 30 * DAY), 30 * DAY);
  assert.equal(observedLifetimeMs({}, T0 + DAY), null, 'no sign-in time recorded: nothing to measure (claude3 on 12-16)');
  assert.equal(observedLifetimeMs({ signedInAt: T0 }, T0), null);
  assert.equal(observedLifetimeMs({ signedInAt: T0 }, T0 - DAY), null);
  assert.equal(observedLifetimeMs({ signedInAt: T0 }, NaN), null);
});

test('addLifetimeSample keeps believable samples, sorted, capped, without mutating', () => {
  const held = [30 * DAY];
  const next = addLifetimeSample(held, 28 * DAY);
  assert.deepEqual(held, [30 * DAY], 'the held list is not changed');
  assert.deepEqual(next, [28 * DAY, 30 * DAY]);
  for (const bad of [0, -1, NaN, Infinity, '28', null, undefined, 11 * 365 * DAY, 0.5 * 3_600_000]) {
    assert.deepEqual(addLifetimeSample(held, bad), held, `ignores ${String(bad)}`);
  }
  let many = [];
  for (let i = 1; i <= MAX_LIFETIME_SAMPLES + 5; i++) many = addLifetimeSample(many, (10 + i) * DAY);
  assert.equal(many.length, MAX_LIFETIME_SAMPLES);
  assert.equal(many[0], 11 * DAY, 'the cap drops the longest, never the shortest');
  assert.deepEqual(addLifetimeSample('junk', 20 * DAY), [20 * DAY], 'a non-array store reads as empty');
});

test('shortestLifetime reports the shortest and how many samples it is from', () => {
  assert.equal(shortestLifetime([]), null);
  assert.equal(shortestLifetime(undefined), null);
  assert.deepEqual(shortestLifetime([30 * DAY, 28 * DAY, 29 * DAY]), { ms: 28 * DAY, n: 3 });
});

test('measuredWarnAt is sign-in plus 80% of the shortest sample; null without both', () => {
  const acct = { signedInAt: T0 };
  assert.equal(measuredWarnAt(acct, [30 * DAY, 28 * DAY]), T0 + 0.8 * 28 * DAY);
  assert.equal(measuredWarnAt({}, [28 * DAY]), null, 'no sign-in time');
  assert.equal(measuredWarnAt(acct, []), null, 'no measured lifetime: nothing is invented (no 30-day guess here)');
});

test('measuredExpiryWarning: quiet before the 80% mark, labelled "estimated from N" after it', () => {
  const acct = { name: 'claude3', type: 'oauth', signedInAt: T0 };
  const samples = [28 * DAY, 30 * DAY];
  const warnAt = T0 + 0.8 * 28 * DAY;
  assert.equal(measuredExpiryWarning(acct, samples, warnAt - 1), null);
  const w = measuredExpiryWarning(acct, samples, warnAt);
  assert.ok(w, 'warns at the mark');
  assert.equal(w.n, 2);
  assert.match(w.text, /estimated from 2/);
  assert.match(w.text, /refresh token/);
  assert.equal(w.estimatedExpiresAt, T0 + 28 * DAY, 'the estimate is the shortest lifetime from the sign-in');
  assert.equal(measuredExpiryWarning(acct, [28 * DAY], warnAt).text.match(/estimated from (\d+)/)[1], '1');
});

test('a STATED refresh-token date wins: the measured warning stays silent for that seat', () => {
  const acct = { name: 'jp', type: 'oauth', signedInAt: T0, refreshTokenExpiresAt: T0 + 40 * DAY };
  assert.equal(measuredExpiryWarning(acct, [10 * DAY], T0 + 9 * DAY), null);
});

test('no warning for a disabled, errored or non-oauth seat, or one with no sign-in time', () => {
  const base = { name: 'a', type: 'oauth', signedInAt: T0 };
  const late = T0 + 100 * DAY;
  assert.ok(measuredExpiryWarning(base, [28 * DAY], late));
  assert.equal(measuredExpiryWarning({ ...base, disabled: true }, [28 * DAY], late), null);
  assert.equal(measuredExpiryWarning({ ...base, status: 'error' }, [28 * DAY], late), null);
  assert.equal(measuredExpiryWarning({ ...base, type: 'apikey' }, [28 * DAY], late), null);
  assert.equal(measuredExpiryWarning({ name: 'a', type: 'oauth' }, [28 * DAY], late), null);
});

test('the account name in the text is a safe line (no control characters)', () => {
  const w = measuredExpiryWarning({ name: 'x\n[TeamClaude] forged', type: 'oauth', signedInAt: T0 }, [28 * DAY], T0 + 100 * DAY);
  assert.ok(w);
  assert.doesNotMatch(w.text, /\n/);
});
