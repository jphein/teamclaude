// A MEASURED refresh-token expiry warning (Flow d74d1873).
//
// Most seats state no refresh-token expiry (the token endpoint does not say), so refresh-token-expiry.js has no date
// to warn from; claude3 expired on 2026-12-16 with no warning. What can be measured is the time from a seat's full
// sign-in to the moment its refresh token was seen to have expired. This module keeps that: the sign-in time per seat
// (`signedInAt`), and the lifetimes observed so far (a short list of samples). A seat is warned at 80% of the SHORTEST
// observed lifetime counted from its own sign-in, and the warning says "estimated from N" (N samples), so it never
// reads as a stated date. With no sample there is no warning: nothing is guessed here (the 30-day figure a sign-in
// without a stated lifetime is given lives in refresh-token-expiry.js and is a different thing).
//
// Pure functions, and two small holders the server wires (createLifetimeRecorder, createMeasuredExpiryWarner): no
// config file, no clock but the arguments. index.js stamps signedInAt at sign-in, keeps the samples in the state file
// and runs the warner on its minute tick; account-manager.js reports a refresh refused as "Refresh token expired".

import { loginCommandFor } from './refresh-token-expiry.js';
import { safeLine } from './safe-text.js';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** Warn at this fraction of the shortest observed lifetime. */
export const MEASURED_WARN_FRACTION = 0.8;
/** The samples kept; when full, the LONGEST goes, so the shortest (the safe one) is never lost. */
export const MAX_LIFETIME_SAMPLES = 20;

// What a lifetime may be and still be believed: at least a day (an hour-long "lifetime" is a failed login or a
// clock fault, not a refresh token) and no more than ten years.
const MIN_LIFETIME_MS = DAY_MS;
const MAX_LIFETIME_MS = 10 * 365 * DAY_MS;

/**
 * A stored sign-in time (epoch ms) when it is one, else null. Epoch milliseconds only, as for refresh-token dates.
 * @param {unknown} value
 * @returns {number|null}
 */
export function knownSignedInAt(value) {
  return typeof value === 'number' && value >= 1e11 && value <= 8.64e15 ? value : null;
}

/**
 * Put the time of a full sign-in on a record. A time that is not usable leaves the record as it was.
 * @template {Record<string, any>} T
 * @param {T} record
 * @param {unknown} now  epoch ms
 * @returns {T}
 */
export function recordSignIn(record, now) {
  const at = knownSignedInAt(now);
  if (at != null) /** @type {Record<string, any>} */ (record).signedInAt = at;
  return record;
}

/**
 * The lifetime a seat's refresh token turned out to have: the time it was seen to have expired minus its sign-in.
 * Null when the sign-in time was never recorded or the result is not a positive number.
 * @param {Record<string, any>|null|undefined} account
 * @param {unknown} expiredAt  epoch ms when the expiry was seen
 * @returns {number|null}
 */
export function observedLifetimeMs(account, expiredAt) {
  const signedIn = knownSignedInAt(account?.signedInAt);
  const seen = typeof expiredAt === 'number' && Number.isFinite(expiredAt) ? expiredAt : null;
  if (signedIn == null || seen == null) return null;
  const ms = seen - signedIn;
  return ms > 0 ? ms : null;
}

/**
 * The samples with one more lifetime in them: sorted shortest first, capped, and a new list (the held one is not
 * changed). A lifetime that is not believable is ignored; so is a store that is not a list.
 * @param {unknown} samples
 * @param {unknown} ms
 * @returns {number[]}
 */
export function addLifetimeSample(samples, ms) {
  const held = Array.isArray(samples) ? samples.filter((x) => typeof x === 'number' && Number.isFinite(x) && x > 0) : [];
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < MIN_LIFETIME_MS || ms > MAX_LIFETIME_MS) return held.slice().sort((a, b) => a - b);
  return [...held, ms].sort((a, b) => a - b).slice(0, MAX_LIFETIME_SAMPLES);
}

/**
 * The shortest observed lifetime and how many samples it comes from, or null when there is none.
 * @param {unknown} samples
 * @returns {{ ms: number, n: number }|null}
 */
export function shortestLifetime(samples) {
  const list = Array.isArray(samples) ? samples.filter((x) => typeof x === 'number' && Number.isFinite(x) && x > 0) : [];
  if (list.length === 0) return null;
  return { ms: Math.min(...list), n: list.length };
}

/**
 * When a seat should be warned: its sign-in plus 80% of the shortest observed lifetime (epoch ms), or null when it
 * has no recorded sign-in or nothing has been measured yet.
 * @param {Record<string, any>|null|undefined} account
 * @param {unknown} samples
 * @returns {number|null}
 */
export function measuredWarnAt(account, samples) {
  const signedIn = knownSignedInAt(account?.signedInAt);
  const shortest = shortestLifetime(samples);
  if (signedIn == null || shortest == null) return null;
  return signedIn + MEASURED_WARN_FRACTION * shortest.ms;
}

/**
 * The warning for one seat at `now`, or null. Silent when the seat STATES its own expiry (that date is the fact and
 * refresh-token-expiry.js warns from it), is disabled, is already out as `error`, is not an oauth seat, or is not
 * yet at the 80% mark.
 * @param {Record<string, any>|null|undefined} account
 * @param {unknown} samples
 * @param {number} [now]
 * @returns {{ text: string, n: number, warnAt: number, estimatedExpiresAt: number }|null}
 */
export function measuredExpiryWarning(account, samples, now = Date.now()) {
  if (!account || account.type !== 'oauth' || account.disabled || account.status === 'error') return null;
  if (typeof account.refreshTokenExpiresAt === 'number') return null;
  const warnAt = measuredWarnAt(account, samples);
  const shortest = shortestLifetime(samples);
  if (warnAt == null || shortest == null || now < warnAt) return null;
  const estimatedExpiresAt = /** @type {number} */ (knownSignedInAt(account.signedInAt)) + shortest.ms;
  const left = estimatedExpiresAt - now;
  const phrase = left <= 0 ? 'is past its estimated expiry' : `may expire in about ${Math.max(1, Math.ceil(left / DAY_MS))} day${Math.ceil(left / DAY_MS) <= 1 ? '' : 's'}`;
  return {
    text: `Account "${safeLine(account.name, 64)}": its refresh token ${phrase} (estimated from ${shortest.n} observed lifetime${shortest.n === 1 ? '' : 's'}) — run: ${loginCommandFor(account)}`,
    n: shortest.n,
    warnAt,
    estimatedExpiresAt,
  };
}

/**
 * Write a sign-in time on a row when it is a usable one; otherwise remove the field, so a time
 * about an earlier token is never read as this one's (as setRefreshTokenExpiry does for a date).
 * @template {Record<string, any>} T
 * @param {T} record
 * @param {unknown} at  epoch ms, or null when unknown
 * @returns {T}
 */
export function setSignedInAt(record, at) {
  const known = knownSignedInAt(at);
  if (known != null) /** @type {Record<string, any>} */ (record).signedInAt = known;
  else delete record.signedInAt;
  return record;
}

/**
 * The sign-in time a row should hold after a sign-in or an import writes `incoming` over `prev`
 * (epoch ms), or null when it is not known. A full sign-in (`login`) is the moment: `now`. Any
 * other source keeps the time only while the refresh token is the very one that time is about;
 * a different one belongs to a sign-in made elsewhere, at a time nobody here saw, and a wrong
 * time would put a wrong lifetime among the samples.
 * @param {string} source  'login', 'import', ...
 * @param {Record<string, any>|null|undefined} prev  the row before
 * @param {{ refreshToken?: unknown }|null|undefined} incoming  the credentials written
 * @param {unknown} now  epoch ms
 * @returns {number|null}
 */
export function signInTimeFor(source, prev, incoming, now) {
  if (source === 'login') return knownSignedInAt(now);
  if (prev && incoming?.refreshToken && prev.refreshToken === incoming.refreshToken) return knownSignedInAt(prev.signedInAt);
  return null;
}

/**
 * The lifetime samples, held: read once from where they were kept, added to by each expiry seen
 * on an account with a known sign-in, and handed to `onChange` to keep again. One log line per
 * sample kept, naming the account and the lifetime in days, never a token.
 * @param {{ initial?: unknown, onChange?: (samples: number[]) => void, log?: (line: string) => void }} [opts]
 * @returns {{ samples: () => number[], record: (account: Record<string, any>|null|undefined, at: unknown) => number|null }}
 */
export function createLifetimeRecorder({ initial, onChange = () => {}, log = (line) => console.log(line) } = {}) {
  // Read through the same filter a new sample passes (believable, sorted, capped).
  let samples = (Array.isArray(initial) ? initial : []).reduce((/** @type {number[]} */ acc, x) => addLifetimeSample(acc, x), []);
  return {
    samples: () => samples.slice(),
    record(account, at) {
      const ms = observedLifetimeMs(account, at);
      // Not believable (shorter than a day, longer than ten years): addLifetimeSample would drop it.
      if (ms == null || ms < MIN_LIFETIME_MS || ms > MAX_LIFETIME_MS) return null;
      samples = addLifetimeSample(samples, ms);
      log(`[TeamClaude] Account "${safeLine(account?.name, 64)}": its refresh token lasted ${(ms / DAY_MS).toFixed(1)} days from its sign-in (${samples.length} lifetime${samples.length === 1 ? '' : 's'} measured)`);
      onChange(samples.slice());
      return ms;
    },
  };
}

/**
 * The server's measured warning: one log line per account per day, at most, once it is past 80%
 * of the shortest measured lifetime counted from its own sign-in (measuredExpiryWarning). Called
 * from the tick that already runs the stated-date warner (refresh-token-expiry.js), which it
 * mirrors; the two never speak for one account, as a stated date silences this one.
 * @param {{ log?: (line: string) => void, now?: () => number, samples?: () => unknown }} [opts]
 * @returns {(accounts: Iterable<Record<string, any>>) => string[]}
 */
export function createMeasuredExpiryWarner({ log = (line) => console.error(line), now = Date.now, samples = () => [] } = {}) {
  /** @type {Map<unknown, number>} when each account was last warned about, by entry id (or name) */
  const warnedAt = new Map();
  return (accounts) => {
    const at = now();
    const held = samples();
    /** @type {string[]} */
    const lines = [];
    const seen = new Set();
    for (const account of accounts) {
      const key = account?.id ?? account?.name;
      seen.add(key);
      const w = measuredExpiryWarning(account, held, at);
      if (!w) continue;
      const last = warnedAt.get(key);
      if (last != null && at - last < DAY_MS) continue;
      warnedAt.set(key, at);
      const line = `[TeamClaude] ${w.text}`;
      lines.push(line);
      log(line);
    }
    // A removed account takes its entry with it.
    for (const key of warnedAt.keys()) if (!seen.has(key)) warnedAt.delete(key);
    return lines;
  };
}
