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

// The one rule for a line drawn on an operator's terminal (Flow a25c397e, scan
// F24 F25 F35 F38 F39 F40 F42; xreview PR 201 r1, r2, r3): every escape sequence
// goes WHOLE, its payload with it, so none of it is left as misleading text:
//   - a STRING control runs to ITS terminator or to the end of the value, and
//     nothing inside it ends it early (xreview r2 #2): OSC, 7- or 8-bit (ESC ]
//     or 0x9d), through BEL or ST (ESC \ or 0x9c); DCS, SOS, PM and APC (ESC P
//     X ^ _, or 0x90 0x98 0x9e 0x9f), through ST. An ESC inside one that is not
//     ESC \ (`ESC ( 0`, a CSI) is part of the string: a terminal would abort
//     the string there and print what follows, and this removes it with the
//     rest, which hides more than a terminal would and never less;
//   - CSI, 7- or 8-bit (ESC [ or 0x9b), with its parameters, through its final
//     byte, also when it is cut short (no final byte: the end of the value or a
//     character outside CSI). A C0 control inside it (BEL, TAB, CR, LF ... and
//     DEL) is part of it, because a terminal executes or ignores that control
//     and goes on reading the CSI (xreview r3 #1: `ESC [ 3 BEL 1 m` is still
//     an SGR 31); only CAN, SUB and ESC end it, as they do in a terminal, and
//     what follows CAN or SUB is text;
//   - a two-character ESC command (ESC ( 0, ESC 7, ESC c, ESC # 8 ...),
//     through its final byte, also when it is cut short: ESC and the
//     intermediates it collected go (a lone ESC is one of these);
//   - and in each of these a C0 control or DEL between the ESC and the rest
//     (`ESC ( BEL 0`, `ESC BEL ] ...`) is part of the sequence, as in a CSI:
//     a terminal executes it and goes on, so ESC BEL ] still opens an OSC and
//     its payload goes with it (xreview r3, follow-up). CAN, SUB and ESC end
//     it there, and what follows is text. The SGR a palette may keep is only
//     the plain form, `ESC [ digits ; m`, with nothing between;
// and then every control or format character left over, named, not \p{C}:
// C0 (ESC, BEL, CR, LF, TAB ...), DEL, C1 (0x80-0x9f), a lone surrogate, and
// every format character \p{Cf} but two: the bidi embeddings, overrides and
// isolates (U+202A-202E, U+2066-2069, the Trojan Source set), the bidi marks
// LRM, RLM and ALM (U+200E U+200F U+061C: RLM and ALM are strong right-to-left
// characters, so around `123-456` they can draw it `456-123`, and they move
// neutral punctuation; xreview r3 #3), the zero-width space and word joiner,
// the BOM, the soft hyphen, the tag characters (U+E0001, U+E0020-E007F:
// invisible ASCII; the cost is a subdivision flag such as Scotland's, drawn as
// a black flag). The cost of the marks is a mixed-direction name drawn in the
// order the terminal's own bidi gives it, which is how most terminals draw
// everything. Kept, because text is wrong without them (xreview r2 #5): ZWNJ
// and ZWJ (U+200C U+200D: Persian and Indic shaping, emoji sequences such as
// 👩‍💻); they join or part the characters beside them and move nothing.
// A private-use character (a Powerline glyph,
// U+E000-U+F8FF and the planes beyond) is printable and stays. A newline never
// stays, so a value cannot start a line of its own.
// An SGR may stay only for a caller that painted the line itself, and then only
// an SGR in that caller's PALETTE (`sgr`, see sgrPalette): a final pass over a
// composed line cannot tell the renderer's colour from a value's, so the value
// must go through this rule with no SGR at all BEFORE it is painted
// (terminalPayload; the TUI marks its own SGR instead, see tui.js PAINT_MARK).
// Unlike sanitizeText the spacing is left alone (`replacement` is what each
// removed piece becomes, '' by default), so a line whose columns were measured
// keeps them.
const TERMINAL_CONTROL_SOURCE = String.raw`(\x1b\[[0-9;]*m)|(?:\x1b[\x00-\x17\x19\x1c-\x1f\x7f]*\]|\x9d)(?:[^\x07\x1b\x9c]|\x1b(?!\\))*(?:\x07|\x1b\\|\x9c)?|(?:\x1b[\x00-\x17\x19\x1c-\x1f\x7f]*[P^_X]|[\x90\x98\x9e\x9f])(?:[^\x1b\x9c]|\x1b(?!\\))*(?:\x1b\\|\x9c)?|(?:\x1b[\x00-\x17\x19\x1c-\x1f\x7f]*\[|\x9b)[0-?\x00-\x17\x19\x1c-\x1f\x7f]*[ -/\x00-\x17\x19\x1c-\x1f\x7f]*[@-~]?|\x1b[ -/\x00-\x17\x19\x1c-\x1f\x7f]*[0-~]?|[\x00-\x1f\x7f-\x9f]|(?![\u200c\u200d])\p{Cf}|\p{Cs}`;
const TERMINAL_CONTROL = new RegExp(TERMINAL_CONTROL_SOURCE, 'gu');
const TERMINAL_CONTROL_AT = new RegExp(TERMINAL_CONTROL_SOURCE, 'uy');

/**
 * The escape sequence or control that starts exactly at `at` in `s`, as the
 * line rule (TERMINAL_CONTROL) would remove it whole, or null: for a walker
 * that copies a line piece by piece (tui.js truncate) and must never split an
 * introducer off its payload (xreview PR 201 r2 #3). `sgr` is true for an SGR.
 * @param {string} s
 * @param {number} at
 * @returns {{ text: string, sgr: boolean } | null}
 */
export function terminalControlAt(s, at) {
  TERMINAL_CONTROL_AT.lastIndex = at;
  const m = TERMINAL_CONTROL_AT.exec(s);
  return m ? { text: m[0], sgr: m[1] !== undefined } : null;
}

/**
 * The SGRs a renderer paints itself, for terminalLine's `sgr`: an SGR is kept
 * only when its parameters (`1`, `42;30`) are one of `codes`, exactly, or match
 * `pattern` (anchored, not global).
 * @param {string[]} codes
 * @param {RegExp|null} [pattern]
 * @returns {(params: string) => boolean}
 */
export function sgrPalette(codes, pattern = null) {
  const set = new Set(codes);
  return (params) => set.has(params) || (pattern !== null && pattern.test(params));
}

/**
 * A value as one line an operator's terminal may draw (see TERMINAL_CONTROL).
 * @param {unknown} value
 * @param {{ sgr?: ((params: string) => boolean) | null, replacement?: string }} [opts]
 */
export function terminalLine(value, { sgr = null, replacement = '' } = {}) {
  // anything but a palette function (an old `sgr: true`) keeps no SGR at all
  return String(value).replace(TERMINAL_CONTROL, (_m, colour) => (colour && typeof sgr === 'function' && sgr(colour.slice(2, -1)) ? colour : replacement));
}

/**
 * A COPY of a payload a renderer is about to draw, JSON-shaped, every string
 * in it (keys included) a terminalLine with no SGR, each removed piece one
 * space (the renderer's own field rules collapse and trim it): what came off
 * the wire carries no escape into the lines the renderer then paints (xreview
 * PR 201 r1 #1, r2 #4). Every value that can print is cleaned, not only the
 * plain ones: a boxed String, Number or Boolean becomes its primitive (the
 * string cleaned); any other object (a class instance, a Map) becomes a plain
 * object of its own enumerable entries, as JSON.stringify would see it; an
 * array stays an array. A Date stays as it is: the engine writes its text, so
 * it holds no control. Numbers, booleans, null and undefined stay; a function,
 * symbol or bigint cannot come out of JSON and is passed as it is. The input is
 * not changed. A cycle, or nesting past 32, is cut (null).
 * @param {unknown} value
 * @returns {any}
 */
export function terminalPayload(value, depth = 0, seen = new WeakSet()) {
  if (typeof value === 'string') return terminalLine(value, { replacement: ' ' });
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof String || value instanceof Number || value instanceof Boolean) return terminalPayload(value.valueOf(), depth, seen);
  if (value instanceof Date) return value;
  if (depth > 32 || seen.has(value)) return null;
  seen.add(value);
  const out = Array.isArray(value)
    ? value.map((v) => terminalPayload(v, depth + 1, seen))
    : Object.fromEntries(Object.entries(value).map(([k, v]) => [terminalLine(k, { replacement: ' ' }), terminalPayload(v, depth + 1, seen)]));
  seen.delete(value);
  return out;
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

// ── What a refresh failure may show (Flow 81ec0088; xreview r2, r3, r4, r5) ──
//
// A token endpoint's error body is never shown as it came, and neither is any
// refresh error's message. A list of what to cut cannot be finished (a token
// can come back percent-encoded any number of times, base64'd, split across
// JSON strings, or as all but one of its characters), so what is shown is
// ALLOWED, not cleaned:
//
// SHOWN
//   - the error's own prefix, e.g. `Token refresh failed (400):` (the status);
//   - from a body of at most REFRESH_BODY_MAX_BYTES that is one JSON object,
//     read from fixed places only (top-level `error` / `error_description`, or
//     the one nested `error` object: `type`, then `error_description`, else
//     the top-level one, else `message`), never walked, never decoded beyond
//     the one JSON.parse:
//       * the code, only as one of KNOWN_CODES, and only when it shares no
//         text with a held token (neither holds the other); any other string
//         is `other`;
//       * the description, MASKED (below), at most DESCRIPTION_MAX;
//   - otherwise only the body's size: `(<n> bytes, not shown)`,
//     `(over <max> bytes, not shown)`, `(body unreadable after <n> bytes, not
//     shown)`, or `(no body)`. A response with no stream to read is the
//     unreadable shape, after 0 bytes: its text() is never called
//     (oauth.js readRefreshErrorBody);
//   - an error whose message holds no `): ` (a network or spawn error, or a
//     refresh function's own words): its whole message, MASKED, at most
//     ERROR_BODY_MAX. One that does is split there: the part before, MASKED
//     at most 80, and the summary above of the body kept for it, or else of
//     the rest of the message. Either way the joined line is masked again
//     after its cap, so no branch trusts punctuation.
//
// MASKED means, in this order: control characters and escape sequences become
// one space (sanitizeText); every literal occurrence of each token the reader
// holds is cut (withoutSecrets, union of spans: `[redacted]`); every run of 16
// or more characters from [A-Za-z0-9%+/=_\-.~\\] becomes `…`, unless the whole
// run IS one of KNOWN_HOSTS; the line is capped; and the mask is applied once
// more after the cap. A reader that caps such a line again, shorter, does it
// with maskedLine, which applies the same mask after ITS cap (xreview r4 #6):
// claude-resets.js (80), account-manager.js's re-login detail (140) and
// status-renderer.js's re-login line (120).
//
// KNOWN_HOSTS is a fixed list, the hosts the fork's own code sends requests to
// for a token, a profile or the API: api.anthropic.com, platform.claude.com,
// console.anthropic.com (the token endpoint before platform.claude.com, still
// the manual login's redirect host) and auth.openai.com (refreshCodexToken's
// token endpoint). A run is kept only when it EQUALS one of them, character for
// character: never by pattern, suffix or case-folding. A label before one
// (`evil-api.anthropic.com`, `x.api.anthropic.com`), anything after one
// (`api.anthropic.com.evil`, a token glued on), another TLD or a lookalike is
// a different run and is masked whole. A held token is cut BEFORE this step,
// so one beside a known host is `[redacted]` and the host stays readable. A
// cap that cuts a known host short, these helpers' or a reader's (maskedLine),
// leaves a run that equals none, and it is masked.
//
// So no run of 16+ token-like characters from the body or the message reaches
// these lines other than those four public names and the KNOWN_CODES words,
// and no known code is shown that shares text with a held token: neither a
// whole token nor a piece of one of that length, literal or percent-,
// base64-, base64url- or backslash-encoded.
//
// KNOWN GAPS
//   - a piece of a token SHORTER than 16 characters that stands apart in prose
//     (between spaces or punctuation outside the class) is shown;
//   - a token the reader does not hold is cut only by the mask, so a piece of
//     it under 16 characters can be shown, as above;
//   - a URL, path or long identifier of 16+ such characters in a description
//     is masked too (readability, not safety), a known host inside a URL
//     (`https://api.anthropic.com/v1/...` is one run) included; only a known
//     host standing alone is shown, e.g. `getaddrinfo ENOTFOUND
//     platform.claude.com`;
//   - the words the code writes itself (`Token refresh failed`, the hold
//     line's `invalid_grant`, a status) are not checked against held tokens:
//     only what comes from the body or an error message is;
//   - a KNOWN_CODES word of 16 or more characters (`unsupported_grant_type`,
//     `temporarily_unavailable`, `authentication_error`, ...) is itself such a
//     run: refreshBodySummary and oauthErrorSummary show it, and any mask that
//     runs after them (refreshFailureText's joined line, maskedLine) makes it
//     `…` like any other run (readability, not safety). `invalid_grant`, the
//     code a dead refresh token is refused with, is 13 and always shown.

/** The largest body read at all; a larger one is only counted. */
export const REFRESH_BODY_MAX_BYTES = 64 * 1024;
/** How much of an error_description is shown. */
export const DESCRIPTION_MAX = 200;
// The error codes shown as they are: RFC 6749 §5.2's token-endpoint codes, the
// other OAuth codes the token endpoints answer (RFC 6749 §4.1.2.1, RFC 6750
// §3.1), and the Anthropic API error types its nested shape carries. Any other
// string is `other` (xreview r3 #1: a [a-z_] pattern is not a credential
// guarantee), and so is one of these that holds a held token or is held in one
// (refreshBodyFields, xreview r4 #7: `invalid_grant` with `invalid_grant`
// held is `other`).
export const KNOWN_CODES = new Set([
  'invalid_request', 'invalid_client', 'invalid_grant', 'unauthorized_client', 'unsupported_grant_type', 'invalid_scope',
  'access_denied', 'server_error', 'temporarily_unavailable', 'invalid_token',
  'invalid_request_error', 'authentication_error', 'permission_error', 'not_found_error', 'request_too_large',
  'rate_limit_error', 'api_error', 'overloaded_error',
]);
// A refresh body as only its size, from refreshBodySummary or the bounded read:
// passed through as it is, since nothing in this shape can hold a token.
const NOT_SHOWN = /^\((?:no body|\d{1,12} bytes, not shown|over \d{1,12} bytes, not shown|body unreadable after \d{1,12} bytes, not shown)\)$/;
// What a token, or an encoding of one (percent, base64, base64url, JSON or
// backslash escapes), is made of.
const OPAQUE_RUN = /[A-Za-z0-9%+/=_\-.~\\]{16,}/g;
// The only runs shown as they are (header: exact equality, nothing else).
const KNOWN_HOSTS = new Set(['api.anthropic.com', 'platform.claude.com', 'console.anthropic.com', 'auth.openai.com']);
/** Every 16+ run masked, except a run that is a known host, whole. @param {string} text */
function maskRuns(text) {
  return text.replace(OPAQUE_RUN, (run) => (KNOWN_HOSTS.has(run) ? run : '…'));
}

/**
 * A reader's own, shorter cap over text these helpers already MASKED: safeLine,
 * then the same mask once more, so a known host the cap cuts short is masked
 * like any other run, never left as a fragment (xreview r4 #6). A run already
 * masked or a known host is unchanged by it; a KNOWN_CODES word of 16+
 * characters becomes `…` (header, KNOWN GAPS).
 * @param {unknown} value
 * @param {number} max
 */
export function maskedLine(value, max) {
  return maskRuns(safeLine(value, max));
}

/**
 * Whether a known code shares text with a held token: it holds one, or one
 * holds it (xreview r4 #7). Either way it is not shown.
 * @param {string} code
 * @param {Array<string|null|undefined>} secrets
 */
function sharesHeldText(code, secrets) {
  return secrets.some((s) => typeof s === 'string' && s !== '' && (code.includes(s) || s.includes(code)));
}

/**
 * The OAuth error fields of a token endpoint's body, from fixed places only.
 * Null when the body is over REFRESH_BODY_MAX_BYTES, not JSON, or neither shape.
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
 * Text as it may be shown (MASKED, see the header): normalised FIRST, then the
 * held secrets cut, then 16+ runs masked (a known host, whole, is kept), then
 * capped, then masked again.
 * @param {unknown} text
 * @param {Array<string|null|undefined>} secrets
 * @param {number} [max]
 */
export function maskedDescription(text, secrets, max = DESCRIPTION_MAX) {
  const masked = maskRuns(withoutSecrets(sanitizeText(text), secrets));
  return maskRuns(safeLine(masked, max));
}

/**
 * The code (one of KNOWN_CODES that shares no text with a held token, or
 * `other`) and masked description a token endpoint's body allows, or null.
 * @param {unknown} raw
 * @param {Array<string|null|undefined>} secrets
 * @param {number} [max]
 * @returns {{ code: string|null, description: string }|null}
 */
export function refreshBodyFields(raw, secrets, max = DESCRIPTION_MAX) {
  const fields = oauthFields(raw);
  if (!fields) return null;
  const code = typeof fields.code !== 'string' || fields.code === '' ? null
    : KNOWN_CODES.has(fields.code) && !sharesHeldText(fields.code, secrets) ? fields.code : 'other';
  const description = typeof fields.description === 'string' ? maskedDescription(fields.description, secrets, max) : '';
  return code || description ? { code, description } : null;
}

/**
 * A token endpoint's error body as any reader may show it:
 * `error invalid_grant: Refresh token expired`, or its size only (header).
 * @param {unknown} raw
 * @param {Array<string|null|undefined>} secrets
 */
export function refreshBodySummary(raw, secrets) {
  if (typeof raw !== 'string') return '(no body)';
  if (NOT_SHOWN.test(raw)) return raw;
  const fields = refreshBodyFields(raw, secrets);
  if (!fields) return `(${Buffer.byteLength(raw, 'utf8')} bytes, not shown)`;
  const head = fields.code ? `error ${fields.code}` : 'error';
  return fields.description ? `${head}: ${fields.description}` : head;
}

/**
 * A failed refresh as any reader may log or keep it. A message holding `): `
 * is split at the first one: the part before (`Token refresh failed (400):`),
 * masked at most 80, then refreshBodySummary of the token endpoint's RAW body
 * kept for it (keepBody) - or, without one, of the rest of the message - with
 * the given secrets, the joined line capped at `max` and masked again. Any
 * other message is MASKED whole, at most `max`: no branch trusts the
 * message's punctuation (xreview r3 #3).
 * @param {unknown} err
 * @param {Array<string|null|undefined>} secrets
 * @param {number} [max]
 */
export function refreshFailureText(err, secrets, max = ERROR_BODY_MAX) {
  const message = String(/** @type {any} */ (err)?.message || err);
  const cut = message.indexOf('): ');
  if (cut === -1) return maskedDescription(message, secrets, max);
  const raw = keptBody(err);
  const head = maskedDescription(message.slice(0, cut + 2), secrets, 80);
  return maskRuns(safeLine(`${head} ${refreshBodySummary(typeof raw === 'string' ? raw : message.slice(cut + 3), secrets)}`, max));
}
