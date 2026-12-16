// What an activity line says about a non-2xx response: the upstream's error
// type, and nothing else from its body (upstream ec8c975, #672; W3e). An error
// body can quote the request (a rejected message, a model id, a tool name),
// and the activity log is shared, so only a plain word is let through.
//
// Fork narrowing (W3e brief): the type is the upstream's JSON `error.type`
// only (not_found_error, rate_limit_error, overloaded_error, …), a plain
// lowercase word of letters and `_`, at most ERROR_TYPE_MAX characters.
// Upstream also takes `error.details.error_code` and allows digits, `.` and
// `-`; the fork does not: no ids, no codes, no other body text.

import { safeLine } from './safe-text.js';

const PLAIN_WORD = /^[a-z_]+$/;
export const ERROR_TYPE_MAX = 32;

/**
 * The value as an error type, or null: a plain [a-z_] word, cut to
 * ERROR_TYPE_MAX. Anything else (prose, digits, quotes, spaces, control
 * characters, a non-string) is null, never a cleaned-up version of it.
 * @param {unknown} value
 * @returns {string|null}
 */
export function plainErrorType(value) {
  return typeof value === 'string' && PLAIN_WORD.test(value) ? safeLine(value, ERROR_TYPE_MAX) : null;
}

/**
 * Whether a response's content-type is JSON (application/json, or a
 * `+json` type), with or without parameters.
 * @param {unknown} contentType
 */
export function isJsonContentType(contentType) {
  return typeof contentType === 'string' && /^\s*application\/(?:[a-z0-9.+-]*\+)?json\s*(?:;|$)/i.test(contentType);
}

/**
 * The `error.type` of an upstream error body, or null when the body is not
 * JSON, has no `error` object, or its type is not a plain word.
 * @param {Uint8Array|null|undefined} body
 * @returns {string|null}
 */
export function upstreamErrorType(body) {
  if (!body || body.byteLength === 0) return null;
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString('utf8'));
  } catch {
    return null;
  }
  const error = parsed && typeof parsed === 'object' ? parsed.error : null;
  return error && typeof error === 'object' && !Array.isArray(error) ? plainErrorType(error.type) : null;
}

/**
 * The status as an activity line shows it: `404 not_found_error`, or just `200`.
 * The type is checked again here, so a caller cannot put other text on the line.
 * @param {unknown} status
 * @param {unknown} errorType
 */
export function statusLabel(status, errorType) {
  const type = plainErrorType(errorType);
  return type ? `${status} ${type}` : String(status);
}
