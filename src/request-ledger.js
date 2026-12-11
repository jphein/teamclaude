// The request ledger (Flow row ea2a3877; Sen 2026-12-02 20:15, from PR 120's review).
//
// PR 120's usage ledger samples the proxy's cumulative counters every 5 minutes. A request that starts and ends
// between two samples, or one that ends just before a restart wipes the in-memory counters, cannot be told apart
// from the rest there. This writes ONE record per finished request, at completion, to a JSONL file on the proxy's
// own disk:
//
//   {"t":"…Z","seat":"claude3","client":"katana","session":"…","model":"claude-opus-5-5","status":200,"ms":1234,
//    "in":12,"out":500,"cache_read":4000,"cache_creation":300}
//
// - One file per UTC day, `requests-YYYY-MM-DD.jsonl`, in a directory of its own (0700; files 0600: session ids and
//   client names are not for every local user). Files older than keepDays are pruned when a day's file is opened;
//   nothing that does not match the dated name is ever touched.
// - Written with one synchronous write to an O_APPEND descriptor per record: the line is in the kernel before the
//   request's bookkeeping returns, so a proxy restart (or crash) loses no finished request. A power cut can lose the
//   page cache; nothing here pays an fsync per request for that.
// - It never throws into the request path. A write that fails is counted (stats().errors) and said ONCE, then every
//   time the ledger recovers or fails again after recovering.
// - Strings are cut at 200 characters and must be strings; token counts must be finite and non-negative (else 0).
//   JSON.stringify escapes what is left, so no field can break a line.

import fs from 'node:fs';
import path from 'node:path';

const MAX_STR = 200;
const DAY_FILE = /^requests-(\d{4}-\d\d-\d\d)\.jsonl$/;

/** @param {unknown} v */
const str = (v) => (typeof v === 'string' && v ? v.slice(0, MAX_STR) : null);
/** @param {unknown} v */
const count = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
/** @param {unknown} v */
const whole = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null);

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
 * @param {{ dir: string, keepDays?: number, now?: () => Date, log?: (msg: string) => void }} opts
 */
export function createRequestLedger({ dir, keepDays = 30, now = () => new Date(), log = (m) => console.error(m) }) {
  /** @type {number|null} */ let fd = null;
  /** @type {string|null} */ let day = null;
  let written = 0;
  let errors = 0;
  let failing = false;

  function prune(today) {
    const cutoff = Date.parse(`${today}T00:00:00.000Z`) - keepDays * 86_400_000;
    for (const name of fs.readdirSync(dir)) {
      const m = DAY_FILE.exec(name);
      if (m && Date.parse(`${m[1]}T00:00:00.000Z`) < cutoff) {
        try { fs.unlinkSync(path.join(dir, name)); } catch { /* gone already, or not ours to remove */ }
      }
    }
  }

  /** @param {string} today */
  function open(today) {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* already closed */ } fd = null; }
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fd = fs.openSync(path.join(dir, `requests-${today}.jsonl`), 'a', 0o600);
    day = today;
    try { prune(today); } catch { /* pruning is housekeeping: a failure must not cost the record */ }
  }

  /**
   * @param {{ seat?: unknown, client?: unknown, session?: unknown, model?: unknown, status?: unknown, ms?: unknown,
   *           usage?: Record<string, unknown>|null }} rec
   */
  function record(rec) {
    try {
      const at = now();
      const t = at.toISOString();
      const today = t.slice(0, 10);
      if (day !== today || fd === null) open(today);
      const u = rec.usage || {};
      const line = JSON.stringify({
        t, seat: str(rec.seat), client: str(rec.client), session: str(rec.session), model: str(rec.model),
        status: Number.isInteger(rec.status) ? rec.status : null, ms: whole(rec.ms),
        in: count(u.input_tokens), out: count(u.output_tokens),
        cache_read: count(u.cache_read_input_tokens), cache_creation: count(u.cache_creation_input_tokens),
      }) + '\n';
      fs.writeSync(/** @type {number} */ (fd), line);
      written++;
      if (failing) { failing = false; log(`[TeamClaude] Request ledger: writing again (${dir})`); }
    } catch (err) {
      errors++;
      day = null;   // reopen on the next record: the directory may come back
      if (!failing) {
        failing = true;
        log(`[TeamClaude] Request ledger: cannot write to ${dir}: ${/** @type {any} */ (err)?.message || err}`);
      }
    }
  }

  return {
    record,
    stats: () => ({ dir, written, errors, day }),
    close() {
      if (fd !== null) { try { fs.closeSync(fd); } catch { /* already closed */ } }
      fd = null;
      day = null;
    },
  };
}
