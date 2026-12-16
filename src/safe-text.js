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

/** How much of a refresh failure a reader's line carries. */
export const ERROR_BODY_MAX = 300;

// A token endpoint's error body is never shown as it came. A list of what to
// cut from it cannot be finished: a token can come back percent-encoded any
// number of times, base64'd, split across JSON strings, or as all but one of
// its characters (Flow 81ec0088 xreview r2). So what is shown is ALLOWED, not
// cleaned: only the OAuth error fields, read from fixed places, never decoded
// beyond the one JSON.parse, never walked (r2 redesign).

/** The largest body read at all; a larger one is only counted. */
export const REFRESH_BODY_MAX_BYTES = 64 * 1024;
/** How much of an error_description is shown. */
export const DESCRIPTION_MAX = 200;
// The OAuth error code, shown only as a plain word: the rule of error-type.js
// plainErrorType (W3e), held here until this branch is rebased past #194, and
// stricter in one way: a longer value is dropped, not cut.
const PLAIN_CODE = /^[a-z_]{1,32}$/;
// What a token, or an encoding of one (percent, base64, base64url, JSON or
// backslash escapes), is made of. Any run of 16 or more of these in a
// description is masked: no held token, whole or in part, encoded or not, is
// shown beyond 15 characters, and plain prose keeps its words.
const OPAQUE_RUN = /[A-Za-z0-9%+/=_\-.~\\]{16,}/g;

/**
 * The OAuth error fields of a token endpoint's body, from fixed places only:
 * `error` (a string) and `error_description` at the top, or, for the nested
 * shape (upstream 38fa86d), `error.type` with `error.error_description`
 * (else the top-level one, else `error.message`). Null when the body is over
 * REFRESH_BODY_MAX_BYTES, not JSON, or neither shape.
 * @param {unknown} raw
 * @returns {{ code: unknown, description: unknown }|null}
 */
function oauthFields(raw) {
  if (typeof raw !== 'string' || Buffer.byteLength(raw, 'utf8') > REFRESH_BODY_MAX_BYTES) return null;
  let body;
  try { body = JSON.parse(raw); } catch { return null; }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const e = body.error;
  if (typeof e === 'string') return { code: e, description: body.error_description };
  if (e && typeof e === 'object' && !Array.isArray(e)) {
    const description = typeof e.error_description === 'string' ? e.error_description
      : typeof body.error_description === 'string' ? body.error_description : e.message;
    return { code: e.type, description };
  }
  return null;
}

/**
 * An error description as it may be shown: the held secrets cut, every run of
 * 16+ token characters masked as "…", one line, at most `max`.
 * @param {unknown} text
 * @param {Array<string|null|undefined>} secrets
 * @param {number} [max]
 */
export function maskedDescription(text, secrets, max = DESCRIPTION_MAX) {
  return safeLine(withoutSecrets(text, secrets).replace(OPAQUE_RUN, '…'), max);
}

/**
 * The code and masked description a token endpoint's body allows, or null.
 * @param {unknown} raw
 * @param {Array<string|null|undefined>} secrets
 * @param {number} [max]
 * @returns {{ code: string|null, description: string }|null}
 */
export function refreshBodyFields(raw, secrets, max = DESCRIPTION_MAX) {
  const fields = oauthFields(raw);
  if (!fields) return null;
  const code = typeof fields.code === 'string' && PLAIN_CODE.test(fields.code) ? fields.code : null;
  const description = typeof fields.description === 'string' ? maskedDescription(fields.description, secrets, max) : '';
  return code || description ? { code, description } : null;
}

/**
 * A token endpoint's error body as any reader may show it:
 * `error invalid_grant: Refresh token expired`. A body that is over 64 KiB,
 * not JSON, or not an OAuth error is `(<n> bytes, not shown)`; none at all is
 * `(no body)`.
 * @param {unknown} raw
 * @param {Array<string|null|undefined>} secrets
 */
export function refreshBodySummary(raw, secrets) {
  if (typeof raw !== 'string') return '(no body)';
  const fields = refreshBodyFields(raw, secrets);
  if (!fields) return `(${Buffer.byteLength(raw, 'utf8')} bytes, not shown)`;
  const head = fields.code ? `error ${fields.code}` : 'error';
  return fields.description ? `${head}: ${fields.description}` : head;
}

/**
 * A failed refresh as any reader may log or keep it: the error's own prefix
 * (`Token refresh failed (400):`), then refreshBodySummary of the token
 * endpoint's RAW body kept for it (keepBody), with the given secrets. Without
 * a kept body, a message of that shape has its own body part summarised the
 * same way (it is never shown as is). Any other error - a network failure, a
 * spawn error, no "(status): " in it - is ours or node's words: the secrets
 * cut, one line, at most `max`.
 * @param {unknown} err
 * @param {Array<string|null|undefined>} secrets
 * @param {number} [max]
 */
export function refreshFailureText(err, secrets, max = ERROR_BODY_MAX) {
  const message = String(/** @type {any} */ (err)?.message || err);
  const cut = message.indexOf('): ');
  if (cut === -1) return safeLine(withoutSecrets(message, secrets), max);
  const raw = keptBody(err);
  const head = safeLine(withoutSecrets(message.slice(0, cut + 2), secrets).replace(OPAQUE_RUN, '…'), 80);
  return safeLine(`${head} ${refreshBodySummary(typeof raw === 'string' ? raw : message.slice(cut + 3), secrets)}`, max);
}
