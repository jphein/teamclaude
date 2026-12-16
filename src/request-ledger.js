// The request ledger (Flow row ea2a3877; Sen 2026-12-02 20:15, from PR 120's review).
//
// PR 120's usage ledger samples the proxy's cumulative counters every 5 minutes. A request that starts and ends
// between two samples, or one that ends just before a restart wipes the in-memory counters, cannot be told apart
// from the rest there. This writes ONE record per finished request, at completion, to a JSONL file on the proxy's
// own disk:
//
//   {"t":"…Z","seat":"claude3","client":"katana","session":"…","model":"claude-opus-5-5","method":"POST",
//    "route":"/v1/messages","status":200,"ms":1234,"in":12,"out":500,"cache_read":4000,"cache_creation":300}
//
//   A non-2xx row may add "error_type":"not_found_error": the upstream's JSON error.type, only a plain [a-z_] word
//   of at most 32 characters (W3e), never other body text; absent when there is none.
//
// - `route` is a LABEL made from the classification path, never the path's text (xreview #133 r1): a segment whose
//   decoded value is one of a fixed list of API words (ROUTE_WORDS: v1, messages, count_tokens, oauth, usage, …)
//   stays, an empty segment stays empty (`/v1//messages/` keeps its separators), and every other segment becomes
//   `:x`. Only allowlisted words and the route's shape are kept: a token, a key, an address, or a decoded `?`, CR
//   or LF inside a segment, is replaced (an encoded word, `%6dessages`, decodes to the word and stays as it).
//   Up to 12 segments, then `/…`. It tells a request that is
//   not a completion (a token count, a profile read: no model, no tokens) apart from a turn (row 6addc194).
//   `method` is one of GET POST PUT PATCH DELETE HEAD OPTIONS, else OTHER.
//
// - One file per UTC day, `requests-YYYY-MM-DD.jsonl`, in a directory of its own. Session ids and client names are
//   not for every local user, so the modes are ENFORCED, not just asked of mkdir/open: the directory must be a real
//   directory owned by this user and is set to 0700; the file is opened with O_NOFOLLOW (a dated symlink is refused,
//   never followed) and set to 0600. Files older than keepDays are pruned when a day's file is opened; nothing that
//   does not match the dated name is ever touched; a failed prune is said once.
// - A day's file stops at maxDayBytes (64 MB): further records that day are counted (stats().dropped), said once,
//   and not written, so a runaway day cannot fill the disk.
// - THE GUARANTEE, exactly: a record whose append completed is in the kernel, so it survives a restart or crash of
//   the proxy process (a power cut can lose the page cache: there is no fsync per request). The record is written
//   in the request's finally, after the response ended, so a crash in between loses that one record. A short write
//   is finished in a loop, never left as half a line. A file deleted, moved or replaced under the open descriptor is
//   noticed within recheckMs (10 s) and the ledger reopens at the dated name.
// - THE COST: one synchronous write per finished request on the event loop. That is fine on the VM's local disk; a
//   ledger dir on a slow or network filesystem would stall the proxy, so it belongs on local disk.
// - It never throws into the request path, and a logger that throws is caught too. A write that fails is counted
//   (stats().errors) and said ONCE, then once more when the ledger writes again.
// - Strings are cut at 200 characters and must be strings; token counts must be finite and non-negative (else 0).
//   JSON.stringify escapes what is left, so no field can break a line.
//
// - A banked-reset RULE attempt (src/reset-rules.js, via index.js) writes a row of its own to the same day file
//   (Flow c72cd862, Sen 2026-12-16): the five-hour and expiry spends since 11-16 could not be audited, since the
//   VM journal has no timestamps and nothing recorded the pool's live_seats when a rule spent.
//
//   {"t":"…Z","kind":"reset_rule","at":"…Z","seat":"claude3","rule":"five-hour","grant":"…",
//    "verdict":"redeemed","live_seats":0}
//
//   `t` is when the row was written (as for every row), `at` when the attempt began and `live_seats` the pool's
//   count at that moment (AccountManager.liveSeats, the /quota figure). `verdict` is redeemed, no_verdict (may be
//   spent), not_redeemed or failed (the attempt threw). A request row has no `kind`; readers tell the two apart by it.

import fs from 'node:fs';
import path from 'node:path';
import { plainErrorType } from './error-type.js';

// The words a route label keeps (the API paths the proxy serves or relays, src/*.js); every other segment is :x.
const ROUTE_WORDS = new Set(['v1', 'api', 'messages', 'count_tokens', 'batches', 'results', 'cancel', 'models',
  'complete', 'files', 'content', 'oauth', 'token', 'usage', 'profile', 'hello', 'version', 'sessions',
  'session_ingress', 'ws', 'users', 'me', 'balance', 'mcp_servers', 'environments', 'code', 'event_logging', 'batch',
  'subscription', 'monitor', 'quota', 'limit', 'frame', 'artifacts', 'organizations', 'claude_cli', 'roles',
  'metrics', 'claude_code', 'teamclaude', 'status', 'events', 'failover', 'resets', 'ui']);
const ROUTE_MAX_SEGMENTS = 12;
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

/**
 * The route label of a classification path: known API words kept, every other segment `:x` (no path text ever).
 * @param {unknown} p
 * @returns {string|null}
 */
export function ledgerRoute(p) {
  if (typeof p !== 'string') return null;
  if (!p.startsWith('/')) return ':x';
  const segs = p.slice(1).split('/');
  const out = segs.slice(0, ROUTE_MAX_SEGMENTS).map((g) => (g === '' || ROUTE_WORDS.has(g) ? g : ':x'));
  return '/' + out.join('/') + (segs.length > ROUTE_MAX_SEGMENTS ? '/…' : '');
}

/**
 * @param {unknown} m
 * @returns {string|null}
 */
export function ledgerMethod(m) {
  if (typeof m !== 'string') return null;
  return METHODS.has(m) ? m : 'OTHER';
}

const MAX_STR = 200;
const DAY_FILE = /^requests-(\d{4}-\d\d-\d\d)\.jsonl$/;

/** @param {unknown} v */
const str = (v) => (typeof v === 'string' && v ? v.slice(0, MAX_STR) : null);
/** @param {unknown} v */
const count = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
/** The verdicts a reset-rule row may carry; anything else is written as null. */
const RULE_VERDICTS = new Set(['redeemed', 'no_verdict', 'not_redeemed', 'failed']);
/** An ISO-8601 UTC time as Date#toISOString writes it, else null (never free text). @param {unknown} v */
const isoOrNull = (v) => (typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v) ? v : null);
/** @param {unknown} v */
const whole = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null);

/**
 * @typedef {{ record: (rec: { seat?: unknown, client?: unknown, session?: unknown, model?: unknown, method?: unknown, path?: unknown, status?: unknown, ms?: unknown, usage?: Record<string, unknown>|null, errorType?: unknown }) => void,
 *   recordResetRule: (rec: { at?: unknown, seat?: unknown, rule?: unknown, grant?: unknown, verdict?: unknown, liveSeats?: unknown }) => void,
 *   stats: () => { dir: string, written: number, errors: number, dropped: number, day: string|null }, close: () => void }} RequestLedger
 */

/**
 * The ledger the config asks for. `requestLedger` absent: on, in `<config path without .json>-requests/`, 30 days.
 * `false`: off (null). `{ dir?, keepDays? }`: dir must be an absolute path, keepDays a whole number 1..3650; a value
 * that is not is reported and its default used (a typo must not turn the ledger off, nor point it somewhere odd).
 * @param {unknown} setting
 * @param {string} configPath
 * @param {(msg: string) => void} [log]
 */
export function requestLedgerFrom(setting, configPath, log = (m) => console.error(m)) {
  if (setting === false) return null;
  const s = setting && typeof setting === 'object' ? /** @type {Record<string, unknown>} */ (setting) : {};
  if (setting !== undefined && setting !== null && (typeof setting !== 'object' || Array.isArray(setting))) {
    log(`[TeamClaude] requestLedger must be false or an object; using the default`);
  }
  let dir = configPath.replace(/\.json$/, '') + '-requests';
  if (s.dir !== undefined) {
    if (typeof s.dir === 'string' && path.isAbsolute(s.dir)) dir = s.dir;
    else log(`[TeamClaude] requestLedger.dir must be an absolute path; using ${dir}`);
  }
  let keepDays = 30;
  if (s.keepDays !== undefined) {
    if (Number.isInteger(s.keepDays) && /** @type {number} */ (s.keepDays) >= 1 && /** @type {number} */ (s.keepDays) <= 3650) keepDays = /** @type {number} */ (s.keepDays);
    else log(`[TeamClaude] requestLedger.keepDays must be a whole number from 1 to 3650; using 30`);
  }
  return createRequestLedger({ dir, keepDays, log });
}

/**
 * @param {{ dir: string, keepDays?: number, maxDayBytes?: number, recheckMs?: number, now?: () => Date, log?: (msg: string) => void }} opts
 */
export function createRequestLedger({ dir, keepDays = 30, maxDayBytes = 64 * 1024 * 1024, recheckMs = 10_000, now = () => new Date(), log = (m) => console.error(m) }) {
  /** @type {number|null} */ let fd = null;
  /** @type {string|null} */ let day = null;
  /** @type {string|null} */ let file = null;
  let ino = 0;
  let dayBytes = 0;
  let checkedAt = 0;
  let written = 0;
  let errors = 0;
  let dropped = 0;
  let failing = false;
  let capped = false;
  let pruneSaid = false;

  /** A logger that throws must not turn a good write into an error, nor escape record(). @param {string} m */
  const say = (m) => { try { log(m); } catch { /* best effort */ } };

  /** @param {string} today */
  function prune(today) {
    const cutoff = Date.parse(`${today}T00:00:00.000Z`) - keepDays * 86_400_000;
    for (const name of fs.readdirSync(dir)) {
      const m = DAY_FILE.exec(name);
      if (m && Date.parse(`${m[1]}T00:00:00.000Z`) < cutoff) fs.unlinkSync(path.join(dir, name));
    }
  }

  function shut() {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* already closed */ } }
    fd = null;
    day = null;
    file = null;
  }

  /** @param {string} today */
  function open(today) {
    shut();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // The directory as it IS, not as mkdir would have made it: a real directory (never a symlink), ours, 0700.
    const d = fs.lstatSync(dir);
    if (!d.isDirectory()) throw new Error(`${dir} is not a directory`);
    if (typeof process.getuid === 'function' && d.uid !== process.getuid()) throw new Error(`${dir} is not owned by this user`);
    if ((d.mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
    const name = path.join(dir, `requests-${today}.jsonl`);
    // O_NOFOLLOW: a dated name that is a symlink is refused, never followed out of the directory. O_NONBLOCK and
    // O_RDWR: a dated name that is a FIFO never blocks the event loop waiting for a peer (on Linux an O_RDWR open of a
    // FIFO succeeds at once; O_NONBLOCK covers systems where it would not), and the isFile check below refuses it
    // before any read or write (xreview r2, r3). O_RDWR also lets the tail be read below.
    const f = fs.openSync(name, fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0), 0o600);
    try {
      const st = fs.fstatSync(f);
      if (!st.isFile()) throw new Error(`${name} is not a regular file`);
      if ((st.mode & 0o777) !== 0o600) fs.fchmodSync(f, 0o600);
      ino = st.ino;
      dayBytes = st.size;
      // A write that landed part of a line and then failed (ENOSPC, EIO) leaves a fragment with no newline; end it
      // here so the next record starts a line of its own (the fragment is one unreadable line; nothing else is).
      if (st.size > 0) {
        const last = Buffer.alloc(1);
        if (fs.readSync(f, last, 0, 1, st.size - 1) === 1 && last[0] !== 0x0a) {
          if (fs.writeSync(f, '\n') !== 1) throw new Error('could not end a partial line');   // retried on the next record
          dayBytes += 1;
        }
      }
    } catch (err) {
      fs.closeSync(f);
      throw err;
    }
    fd = f;
    day = today;
    file = name;
    checkedAt = Date.now();
    capped = false;
    try {
      prune(today);
    } catch (err) {
      if (!pruneSaid) { pruneSaid = true; say(`[TeamClaude] Request ledger: could not prune old days in ${dir}: ${/** @type {any} */ (err)?.message || err}`); }
    }
  }

  /** Is the open descriptor still the file at its name? (Deleted, moved or replaced → reopen.) */
  function stillThere() {
    if (Date.now() - checkedAt < recheckMs) return true;
    checkedAt = Date.now();
    try { return fs.lstatSync(/** @type {string} */ (file)).ino === ino; } catch { return false; }
  }

  /**
   * @param {{ seat?: unknown, client?: unknown, session?: unknown, model?: unknown, method?: unknown, path?: unknown,
   *           status?: unknown, ms?: unknown,
   *           usage?: Record<string, unknown>|null, errorType?: unknown }} rec
   */
  function record(rec) {
    append((t) => {
      // Inside the builder, so a malformed record is an error the ledger counts, never one thrown at the caller.
      const u = rec.usage || {};
      return {
        t, seat: str(rec.seat), client: str(rec.client), session: str(rec.session), model: str(rec.model),
        method: ledgerMethod(rec.method), route: ledgerRoute(rec.path),
        status: Number.isInteger(rec.status) ? rec.status : null, ms: whole(rec.ms),
        in: count(u.input_tokens), out: count(u.output_tokens),
        cache_read: count(u.cache_read_input_tokens), cache_creation: count(u.cache_creation_input_tokens),
        // A non-2xx row may name the upstream's error type (W3e): a plain [a-z_] word, at most 32
        // characters, checked again here so no body text can reach the ledger; absent otherwise.
        ...(Number.isInteger(rec.status) && /** @type {number} */ (rec.status) >= 400 && plainErrorType(rec.errorType)
          ? { error_type: plainErrorType(rec.errorType) } : {}),
      };
    });
  }

  /**
   * One banked-reset rule attempt (see the header): which seat, rule and grant, the verdict, and the pool's
   * live_seats when the attempt began. Same file, same guarantees and caps as a request row.
   * @param {{ at?: unknown, seat?: unknown, rule?: unknown, grant?: unknown, verdict?: unknown, liveSeats?: unknown }} rec
   */
  function recordResetRule(rec) {
    append((t) => ({
      t, kind: 'reset_rule', at: isoOrNull(rec.at), seat: str(rec.seat), rule: str(rec.rule), grant: str(rec.grant),
      verdict: RULE_VERDICTS.has(/** @type {string} */ (rec.verdict)) ? rec.verdict : null,
      live_seats: Number.isInteger(rec.liveSeats) && /** @type {number} */ (rec.liveSeats) >= 0 ? rec.liveSeats : null,
    }));
  }

  /**
   * Write one JSON line built by `row` (handed the write time), never throwing into the caller.
   * @param {(t: string) => Record<string, unknown>} row
   */
  function append(row) {
    try {
      const t = now().toISOString();
      const today = t.slice(0, 10);
      if (day !== today || fd === null || !stillThere()) open(today);
      const buf = Buffer.from(JSON.stringify(row(t)) + '\n');
      if (dayBytes + buf.length > maxDayBytes) {
        dropped++;
        if (!capped) { capped = true; say(`[TeamClaude] Request ledger: ${file} reached ${maxDayBytes} bytes; further records today are counted, not written`); }
        return;
      }
      // A short write is finished, never left as half a line for the next record to run into.
      let off = 0;
      while (off < buf.length) {
        const n = fs.writeSync(/** @type {number} */ (fd), buf, off, buf.length - off);
        if (!(n > 0)) throw new Error('write made no progress');
        off += n;
      }
      dayBytes += buf.length;
      written++;
      if (failing) { failing = false; say(`[TeamClaude] Request ledger: writing again (${dir})`); }
    } catch (err) {
      errors++;
      shut();   // reopen on the next record: the directory may come back
      if (!failing) {
        failing = true;
        say(`[TeamClaude] Request ledger: cannot write to ${dir}: ${/** @type {any} */ (err)?.message || err}`);
      }
    }
  }

  return {
    record,
    recordResetRule,
    stats: () => ({ dir, written, errors, dropped, day }),
    close: shut,
  };
}
