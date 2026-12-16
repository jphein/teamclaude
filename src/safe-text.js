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
// shows and the state file keeps (xreview PR 179 r1, r2). Every occurrence of
// every non-empty secret is found in the ORIGINAL text, and the union of those
// spans is cut: overlapping occurrences merge into one `[redacted]`, so no
// secret's head or tail survives beside another's (Flow 28aa7826 xreview r1
// #2: `abcdefghi` with `abcdef` and `defghi` is `[redacted]`, not
// `[redacted]ghi`). Occurrences that only touch stay two cuts, as before.
// (Moved here from account-manager.js, Flow 28aa7826, so the token endpoints'
// error messages are cut the same way.)
/** @param {unknown} text @param {Array<string|null|undefined>} secrets */
export function withoutSecrets(text, secrets) {
  const s = String(text);
  const list = [...new Set(secrets.filter(/** @returns {x is string} */ (x) => typeof x === 'string' && x !== ''))];
  /** @type {Array<[number, number]>} */
  const spans = [];
  for (const secret of list) {
    for (let at = s.indexOf(secret); at !== -1; at = s.indexOf(secret, at + 1)) spans.push([at, at + secret.length]);
  }
  if (!spans.length) return s;
  spans.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  let out = '';
  let pos = 0;
  for (let i = 0; i < spans.length;) {
    const start = spans[i][0];
    let end = spans[i][1];
    // Every span that starts inside this one (overlaps it) is part of the cut.
    for (i++; i < spans.length && spans[i][0] < end; i++) end = Math.max(end, spans[i][1]);
    out += s.slice(pos, start) + '[redacted]';
    pos = end;
  }
  return out + s.slice(pos);
}

// A token endpoint's raw error body, kept beside its error and NOT on it: a
// module-private WeakMap, so nothing that walks the error object (a
// serializer, getOwnPropertyNames, util.inspect with hidden properties) can
// reach it, and it goes when the error does (Flow 28aa7826 xreview r2 #2).
/** @type {WeakMap<object, string>} */
const keptBodies = new WeakMap();

/**
 * Keep a token endpoint's RAW body (nothing cut) for the error it raised. The
 * message carries the body capped, and a cap is lossy: a token the endpoint
 * does not hold (the access token) can be halved by it and then no longer be
 * matched, and cutting the refresh token first can leave the tail of an
 * overlapping access token (xreview r1 #1, r2 #1). The account manager reads
 * the raw body back with keptBody and cuts every token it holds in ONE pass
 * before it caps.
 * @param {object} err
 * @param {string} text
 */
export function keepBody(err, text) {
  if (err && typeof err === 'object' && typeof text === 'string') keptBodies.set(err, text);
  return err;
}

/**
 * The raw body keepBody kept for this error, or undefined.
 * @param {unknown} err
 * @returns {string|undefined}
 */
export function keptBody(err) {
  return err && typeof err === 'object' ? keptBodies.get(err) : undefined;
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

/**
 * A failed refresh as any reader may log or keep it: the error's own prefix
 * (`Token refresh failed (400):`), then the token endpoint's RAW body kept for
 * it (keepBody) with every given secret cut in ONE pass before any cap, one
 * line, at most `max` characters. An error with no kept body (any other
 * failure) is cut and bounded from its message. Every reader of a refresh
 * error goes through this, with the tokens it knows: the endpoint's own
 * message has only the refresh token cut, and its cap can halve an echoed
 * access token that could then no longer be matched (Flow 28aa7826 r1, r2;
 * Flow 81ec0088).
 * @param {unknown} err
 * @param {Array<string|null|undefined>} secrets
 * @param {number} [max]
 */
export function refreshFailureText(err, secrets, max = ERROR_BODY_MAX) {
  const message = String(/** @type {any} */ (err)?.message || err);
  const cut = message.indexOf('): ');
  const raw = keptBody(err);
  return typeof raw === 'string' && cut !== -1
    ? safeLine(`${safeLine(message.slice(0, cut + 2), 80)} ${boundedBody(raw, secrets, max)}`, max)
    : safeLine(withoutSecrets(message, secrets), max);
}
