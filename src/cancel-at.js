// A seat's cancellation date (accounts[].cancelAt). Its own module so the
// settings check and the account manager read it the one same way.

/**
 * The cancellation date as epoch ms, or null. Only an ISO 8601 instant with a
 * time and a zone is read ("2027-01-15T08:00:00-08:00", "...Z"): a date alone
 * or a zone-less time would land wherever the proxy's own clock zone puts it,
 * and a seat cancelled a day early or late ranks wrong for that day. Anything
 * else is null, as if the field were absent.
 * @param {unknown} v
 * @returns {number|null}
 */
export function parseCancelAt(v) {
  if (typeof v !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-](\d{2}):(\d{2}))$/.exec(v);
  if (!m) return null;
  // Date.parse rolls a date that does not exist over (2027-02-30 becomes 03-02): the date part
  // must come back from a UTC round trip as given, and each time field must be in range.
  const [y, mo, d, h, mi, sec, oh, om] = m.slice(1).map((x) => (x === undefined ? 0 : Number(x)));
  const day = new Date(Date.UTC(y, mo - 1, d));
  if (day.getUTCFullYear() !== y || day.getUTCMonth() !== mo - 1 || day.getUTCDate() !== d) return null;
  if (h > 23 || mi > 59 || sec > 59 || oh > 23 || om > 59) return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : null;
}

/** The raw value last warned about, per account object: one warning per account and value. */
const warnedRaw = new WeakMap();

/**
 * One warning when a seat's configured cancelAt cannot be read, naming the
 * account and the field; nothing when it reads or is absent. Called at load and
 * on reload; a value already warned about for this account is not warned again.
 * @param {object} account the live account object (the key for the dedupe)
 * @param {unknown} name @param {unknown} raw the configured value
 */
export function noteCancelAt(account, name, raw) {
  // An empty string is absent (a cleared field), not a malformed date: no warning.
  if (raw == null || raw === '' || parseCancelAt(raw) != null) { warnedRaw.delete(account); return; }
  const shown = typeof raw === 'string' ? raw : JSON.stringify(raw);
  if (warnedRaw.get(account) === shown) return;
  warnedRaw.set(account, shown);
  console.warn(`[TeamClaude] Account ${JSON.stringify(String(name ?? '').slice(0, 64))}: ignoring cancelAt ${JSON.stringify(String(shown).slice(0, 64))}: it must be an ISO 8601 instant with a time and a zone, such as "2027-01-05T00:00:00-08:00"; the seat ranks as if it had no date`);
}
