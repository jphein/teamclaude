// One decision about what may reach an operator's terminal or a log file.
//
// Not every value that ends up there is ours. A pin segment is percent-encoded
// by the client and decoded here; an account name comes from an OAuth payload;
// a session title is read out of a transcript on disk. A control character in
// any of them is not cosmetic:
//
//   - an escape sequence repositions, colours, or clears the operator's
//     terminal when the value is rendered or the log is `cat`ed;
//   - a newline forges a whole log line. That is the one that matters, because
//     the activity log is what a deployment joins against to attribute traffic
//     to a person — a line an attacker can write is a line that can name
//     somebody else.
//
// So it is stripped once at the boundary, rather than at each interpolation
// where the next new field will forget to.

// SGR is only one of the escape forms: `\x1b[2J` (erase) and `\x1b[1;1H`
// (cursor home) are CSI sequences with a final byte outside `m`, so a
// colour-only strip lets them through. `\p{C}` then covers the rest —
// C0/C1 controls (including \n and \r), and format characters such as U+202E.
const CONTROL = /\x1b\[[0-?]*[ -/]*[@-~]|\p{C}/gu;

/**
 * Strip escape sequences and control characters, collapsing the whitespace they
 * leave behind so a stripped value cannot pad a column or split a line.
 * @param {unknown} value
 */
export function sanitizeText(value) {
  return String(value).replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * sanitizeText, bounded — for a value rendered into a fixed-width column.
 *
 * @param {unknown} value
 * @param {number} [max]
 */
export function safeLine(value, max = 120) {
  const cleaned = sanitizeText(value);
  return cleaned.length > max ? cleaned.slice(0, max) : cleaned;
}

// Upstream's own words about a refusal, with any of the given secrets (the
// tokens that were sent) cut out: they become errorReason.detail, which status
// shows and the state file keeps (xreview PR 179 r1, r2). Every non-empty
// secret is cut, whatever its length, in one pass over the original text with
// the longest first, so a secret that contains another is never left half shown.
// (Moved here from account-manager.js, Flow 28aa7826, so the token endpoints'
// error messages are cut the same way.)
/** @param {unknown} text @param {Array<string|null|undefined>} secrets */
export function withoutSecrets(text, secrets) {
  const list = [...new Set(secrets.filter(/** @returns {s is string} */ (s) => typeof s === 'string' && s !== ''))]
    .sort((a, b) => b.length - a.length)
    .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return list.length ? String(text).replace(new RegExp(list.join('|'), 'g'), '[redacted]') : String(text);
}

/** How much of a token endpoint's error body an error message carries. */
export const ERROR_BODY_MAX = 300;

/**
 * A response body as it may appear in an error message, a log line or status:
 * the given secrets cut out FIRST (so a cap cannot leave half a token), then
 * one line, at most `max` characters (Flow 28aa7826). The token endpoints
 * answer whatever they answer; an echo of the refresh token that was sent, a
 * multi-line page or ten kilobytes of it must not reach the journal as is.
 * @param {unknown} text
 * @param {Array<string|null|undefined>} secrets
 * @param {number} [max]
 */
export function boundedBody(text, secrets, max = ERROR_BODY_MAX) {
  return safeLine(withoutSecrets(text, secrets), max);
}
