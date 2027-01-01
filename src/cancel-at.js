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
