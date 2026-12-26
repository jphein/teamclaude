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
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/.test(v)) return null;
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
  if (raw == null || parseCancelAt(raw) != null) { warnedRaw.delete(account); return; }
  const shown = typeof raw === 'string' ? raw : JSON.stringify(raw);
  if (warnedRaw.get(account) === shown) return;
  warnedRaw.set(account, shown);
  console.warn(`[TeamClaude] Account ${JSON.stringify(String(name ?? '').slice(0, 64))}: ignoring cancelAt ${JSON.stringify(String(shown).slice(0, 64))}: it must be an ISO 8601 instant with a time and a zone, such as "2027-01-05T00:00:00-08:00"; the seat ranks as if it had no date`);
}
