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
// F24 F25 F35 F38 F39 F40 F42; xreview PR 201 r1-r4). A character of a value
// is drawn only when a terminal would print it, AND it is not inside a string
// control this rule holds open; everything else goes, every escape sequence
// WHOLE with its payload, so none of it is left as misleading text.
//
// "Would print" is a PARSER, not a pattern (xreview r4: a pattern kept finding
// corners a terminal parses differently, csi_ignore the last of them): the
// VT500-series state machine of vt100.net (Paul Williams, "A parser for DEC's
// ANSI-compatible video terminals"), run on code points. Only a character that
// reaches `print` in ground is drawn. So:
//   - ESC, CAN and SUB act anywhere (ESC starts a sequence; CAN and SUB cancel
//     one, and what follows is text), and so do the C1 controls: 0x9B is a CSI,
//     0x9D an OSC, 0x90 0x98 0x9E 0x9F a DCS, SOS, PM, APC; the rest, ST (0x9C)
//     among them, are executed and end any sequence;
//   - a C0 control or DEL inside a sequence is executed or ignored and the
//     sequence goes on (`ESC [ 3 BEL 1 m` is an SGR 31; `ESC BEL ]` an OSC);
//   - a CSI runs through its final byte (0x40-0x7E), csi_ignore included (a
//     parameter after an intermediate: `ESC [ 1 SP 2 m`); an ESC command
//     through its final byte (0x30-0x7E); an OSC to BEL or ST; a DCS, SOS, PM
//     or APC to ST; any of them to the end of the value when cut short.
// On top of the parser, three choices, each hiding MORE than a terminal does,
// never less (test/terminal-sanitize.test.js checks that, against a reference
// parser of its own, on thousands of hostile strings):
//   (a) a string control (OSC; DCS, SOS, PM, APC) is HELD to its OWN
//       terminator (OSC: BEL or ST; the others: ST) or the end of the value
//       (xreview r2 #2). A terminal aborts one at an ESC, CAN, SUB or C1 and
//       prints what follows (`ESC ] 0 ; t ESC ( 0 PAYLOAD BEL`); here that is
//       hidden too. The parser runs on while it is held, so a sequence the
//       hold ends inside of is hidden to its own end, and if the parser is in
//       a string when a hold ends, a new hold starts;
//   (b) of what ground would print, a format character \p{Cf} other than ZWNJ
//       and ZWJ (U+200C U+200D) and a lone surrogate \p{Cs} are not drawn:
//       the bidi embeddings, overrides and isolates (U+202A-202E, U+2066-2069,
//       the Trojan Source set) and the bidi marks LRM, RLM, ALM (U+200E U+200F
//       U+061C: RLM and ALM are strong right-to-left characters, so around
//       `123-456` they can draw it `456-123`; xreview r3 #3), the zero-width
//       space and word joiner, the BOM, the soft hyphen, the tag characters
//       (U+E0001, U+E0020-E007F: invisible ASCII; the cost is a subdivision
//       flag such as Scotland's, drawn as a black flag). ZWNJ and ZWJ stay
//       because text is wrong without them (Persian and Indic shaping, emoji
//       sequences such as 👩‍💻; xreview r2 #5). C0, DEL and C1 are never
//       drawn (a terminal executes them; a newline never starts a line);
//   (c) the diagram is for bytes: a code point U+00A0 or above INSIDE a
//       sequence is taken as part of it, never as text or as what ends it: in
//       ESC and an ESC command it is ignored and the state is kept (the
//       diagram ignores A0-FF there; taking it as the final byte drew what the
//       sequence consumes, `ESC é [31m`: xreview r5 #1), in a CSI an ignored
//       byte, in a string payload. Keeping the state only hides more: until
//       ground both draw nothing, and from ground on they agree.
// A private-use character (a Powerline glyph, U+E000-U+F8FF and the planes
// beyond) is printable and stays.
// An SGR may stay only for a caller that painted the line itself, and then only
// a PLAIN SGR (`ESC [` digits and `;`, then `m`, nothing else inside, not held)
// in that caller's PALETTE (`sgr`, see sgrPalette): a final pass over a
// composed line cannot tell the renderer's colour from a value's, so the value
// must go through this rule with no SGR at all BEFORE it is painted
// (terminalPayload; the TUI marks its own SGR instead, see tui.js PAINT_MARK).
// Unlike sanitizeText the spacing is left alone (`replacement` is what each
// removed run becomes, '' by default), so a line whose columns were measured
// keeps them.

const GROUND = 0, ESCAPE = 1, ESCAPE_INTERMEDIATE = 2, CSI = 3, OSC = 4, STRING = 5;
// A C0 control a sequence executes and goes on after: all but CAN, SUB, ESC.
const isC0Executed = (/** @type {number} */ c) => c <= 0x17 || c === 0x19 || (c >= 0x1c && c <= 0x1f);
const NOT_DRAWN = /^[\p{Cf}\p{Cs}]$/u;

/**
 * A value cut into the pieces the line rule sees (see above), in order, and
 * joining back to the value: `text` a terminal draws, a `sgr` (one plain SGR,
 * in ground, not held) and `control` (one run of everything else). The one
 * walk terminalLine and tui.js truncate share, so the two cannot disagree.
 * @param {unknown} value
 * @returns {Array<{ text: string, kind: 'text' | 'sgr' | 'control' }>}
 */
export function terminalSpans(value) {
  const s = String(value);
  /** @type {Array<{ text: string, kind: 'text' | 'sgr' | 'control' }>} */
  const spans = [];
  let state = GROUND;
  let hold = 0;          // 0, OSC or STRING: the string control (a) holds open
  let holdEsc = false;   // the character before, inside the hold, was ESC
  let escAt = -1;        // where the last ESC was
  let plain = false;     // the sequence from escAt is still `ESC [ digits ;`
  let start = 0;         // where the open span began
  /** @type {'text' | 'control' | null} */
  let kind = null;
  /** @param {number} end @param {'text' | 'sgr' | 'control'} k */
  const close = (end, k) => { if (end > start) spans.push({ text: s.slice(start, end), kind: k }); start = end; };
  for (let i = 0; i < s.length;) {
    const c = /** @type {number} */ (s.codePointAt(i));
    const len = c > 0xffff ? 2 : 1;
    const held = hold !== 0;
    let ends = false;
    if (held) {
      ends = c === 0x9c || (holdEsc && c === 0x5c) || (hold === OSC && c === 0x07);
      holdEsc = c === 0x1b;
    }
    let drawn = false;
    /** @type {number} */
    let sgrFrom = -1;
    if (c === 0x18 || c === 0x1a) state = GROUND;                       // CAN, SUB: cancel
    else if (c === 0x1b) { state = ESCAPE; escAt = i; plain = true; }    // ESC: anywhere
    else if (c >= 0x80 && c <= 0x9f) {                                   // C1: anywhere
      plain = false;
      state = c === 0x9b ? CSI : c === 0x9d ? OSC : (c === 0x90 || c === 0x98 || c === 0x9e || c === 0x9f) ? STRING : GROUND;
    } else {
      const wide = c >= 0xa0;   // (c)
      switch (state) {
        case GROUND:
          drawn = !held && c >= 0x20 && c !== 0x7f && !(wide && c !== 0x200c && c !== 0x200d && NOT_DRAWN.test(s.slice(i, i + len)));
          break;
        case ESCAPE:
          if (isC0Executed(c) || c === 0x7f || wide) break;            // (c): ignored, as the diagram's A0-FF
          if (c === 0x5b) { state = CSI; plain = plain && i === escAt + 1; }
          else if (c >= 0x20 && c <= 0x2f) state = ESCAPE_INTERMEDIATE;
          else if (c === 0x5d) state = OSC;
          else if (c === 0x50 || c === 0x58 || c === 0x5e || c === 0x5f) state = STRING;
          else state = GROUND;                                           // the final byte
          break;
        case ESCAPE_INTERMEDIATE:
          if (!(isC0Executed(c) || c === 0x7f || wide || (c >= 0x20 && c <= 0x2f))) state = GROUND;
          break;
        case CSI:
          if (c >= 0x40 && c <= 0x7e) {                                  // the final byte
            if (plain && c === 0x6d && !held) sgrFrom = escAt;
            state = GROUND;
          } else if (!((c >= 0x30 && c <= 0x39) || c === 0x3b)) plain = false;   // a C0, DEL, intermediate, : < = > ?, (c)
          break;
        case OSC:
          if (c === 0x07) state = GROUND;
          break;
        default:                                                         // STRING: to ST, ESC, CAN, SUB or a C1
          break;
      }
    }
    if (ends) hold = 0;
    if (hold === 0 && (state === OSC || state === STRING)) { hold = state; holdEsc = false; }   // (a)
    if (sgrFrom !== -1) {
      // a plain SGR: ESC [ digits ; m, every character of it control until now
      close(sgrFrom, 'control');
      close(i + len, 'sgr');
      kind = null;
    } else {
      const k = drawn ? 'text' : 'control';
      if (k !== kind) { if (kind) close(i, kind); kind = k; }
    }
    i += len;
  }
  if (kind) close(s.length, kind);
  return spans;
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
 * A value as one line an operator's terminal may draw (the rule above): its
 * text, a plain SGR in the `sgr` palette as it is, and every other run (each
 * dropped SGR, each run of controls) as `replacement`.
 * @param {unknown} value
 * @param {{ sgr?: ((params: string) => boolean) | null, replacement?: string }} [opts]
 */
export function terminalLine(value, { sgr = null, replacement = '' } = {}) {
  let out = '';
  for (const span of terminalSpans(value)) {
    if (span.kind === 'text') out += span.text;
    // anything but a palette function (an old `sgr: true`) keeps no SGR at all
    else if (span.kind === 'sgr' && typeof sgr === 'function' && sgr(span.text.slice(2, -1))) out += span.text;
    else out += replacement;
  }
  return out;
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
