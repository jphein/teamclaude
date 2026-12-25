import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';
import { refreshAccessToken, profileForCredentials, oauthErrorSummary, readRefreshErrorBody } from '../src/oauth.js';
import { refreshCodexToken } from '../src/codex-auth.js';
import { Warmer } from '../src/warmer.js';
import { ClaudeResetRedeemer } from '../src/claude-resets.js';
import { refreshFailureText, refreshBodySummary, keepBody, maskedLine, ERROR_BODY_MAX, REFRESH_BODY_MAX_BYTES, KNOWN_CODES } from '../src/safe-text.js';
import { unavailableLine } from '../src/status-renderer.js';
import { setUpstreamProxy, resolveUpstreamProxy, resetUpstreamProxy } from '../src/upstream-proxy.js';

// Flow 81ec0088: every reader of a refused refresh shows the token endpoint's
// body through ONE allowlist (refreshBodySummary, safe-text.js), with the
// tokens it knows. xreview r2 showed a list of encodings to look through cannot
// be finished (5 layers of %25, base64, a token split across JSON strings, all
// but its last character), so nothing is decoded and nothing is walked: a body
// over 64 KiB or not one JSON OAuth error is only counted; one that is shows
// its `error` code if it is a known one (else `other`, r3) and its
// `error_description` normalised, with the held tokens cut and every run of
// 16+ token characters masked. Every test plants tokens in the endpoint's body
// and looks at each reader's sink. The contract is in safe-text.js's header.

test.beforeEach(() => setUpstreamProxy(resolveUpstreamProxy({ upstreamProxy: false }, {})));
test.afterEach(() => resetUpstreamProxy());

const RT = 'sk-ant-ort01-REFRESHsecretVALUEforReadersTest';
const AT = 'sk-ant-oat01-ACCESSsecretVALUEforReadersTest';
const PIECES = ['sk-ant', 'REFRESHsec', 'ACCESSsec', 'forReaders'];
/** @param {string} text @param {string} where */
function clean(text, where) {
  for (const p of PIECES) assert.equal(String(text).includes(p), false, `${where} holds "${p}": ${String(text).slice(0, 160)}`);
}

/** The text, and what a reader of it could decode it to: percent (repeatedly) and JSON \u escapes. @param {string} s */
function views(s) {
  const out = [s, s.replace(/\\u([0-9a-f]{4})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))];
  let t = s;
  for (let i = 0; i < 8; i++) { t = t.replace(/%([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))); out.push(t); }
  return out;
}
/** No 12-character piece of either token, or of its base64, in the text or any view of it. @param {string} text @param {string} where */
function noPiece(text, where) {
  for (const v of views(String(text))) {
    clean(v, where);
    for (const tok of [RT, AT, Buffer.from(RT).toString('base64'), Buffer.from(AT).toString('base64')]) {
      for (let i = 0; i + 12 <= tok.length; i++) {
        assert.equal(v.includes(tok.slice(i, i + 12)), false, `${where} holds a piece "${tok.slice(i, i + 12)}": ${v.slice(0, 160)}`);
      }
    }
  }
}

/** The token with its first character percent-escaped. @param {string} t */
const pct = (t) => '%' + t.charCodeAt(0).toString(16) + t.slice(1);
/** The token with its first character as a JSON \u escape, as written in a body. @param {string} t */
const jsonEsc = (t) => '\\u00' + t.charCodeAt(0).toString(16) + t.slice(1);
/** A JSON OAuth error whose description is `before` + `token` spliced in as written. */
function oauthBody(/** @type {string} */ before, /** @type {string} */ token, error = 'invalid_request') {
  return JSON.stringify({ error, error_description: before + 'TOKENHERE' }).replace('TOKENHERE', token);
}
const ORDINARY = '{"error":"invalid_grant","error_description":"Refresh token expired"}';

// Every body the r1 and r2 reviews named, and then some. None may leave a piece of a token at any reader.
const NESTED = '['.repeat(200_000) + ']'.repeat(200_000);
// An OAuth error under 64 KiB with 30 000 levels beside it: JSON.parse takes it, a recursive walk of it overflows the stack.
const DEEP_OAUTH = '{"error":"invalid_request","error_description":"x","deep":' + '['.repeat(30_000) + ']'.repeat(30_000) + '}';
// The token in pieces of 15, under the mask's 16: only reading what the allowlist does not read shows them.
const SPLIT = [AT.slice(0, 15), AT.slice(15, 30), AT.slice(30)];
const ADVERSARIAL = /** @type {const} */ ([
  ['literal straddling the cap', `echo ${RT} ` + 'p'.repeat(270) + AT + ' tail'],
  ['percent', `echo ${pct(AT)} tail`],
  ['JSON-escaped in the description', oauthBody('echo ', jsonEsc(AT))],
  ['JSON-escaped at the 100 cap', oauthBody('d'.repeat(90), jsonEsc(AT), 'invalid_grant')],
  ['percent in the description', oauthBody('d'.repeat(90), pct(AT), 'invalid_grant')],
  ['five layers of %25', `echo %2525252573${AT.slice(1)}`],
  ['five layers of %25 in the description', oauthBody('echo ', `%2525252573${AT.slice(1)}`)],
  ['mixed: a JSON-escaped percent sign', oauthBody('echo ', '\\u002573' + AT.slice(1))],
  ['mixed: an HTML-escaped percent sign', oauthBody('echo ', '&#37;73' + AT.slice(1))],
  ['all but the last character', oauthBody('echo ', AT.slice(0, -1))],
  ['all but the last character, percent', oauthBody('echo ', pct(AT.slice(0, -1)))],
  ['split across a JSON array', JSON.stringify({ error: 'invalid_request', error_description: 'see parts', parts: SPLIT })],
  ['split across top-level fields', JSON.stringify({ error: 'invalid_request', error_description: 'see a, b, c', a: SPLIT[0], b: SPLIT[1], c: SPLIT[2] })],
  ['the description an array', JSON.stringify({ error: 'invalid_request', error_description: SPLIT })],
  ['a top-level array', JSON.stringify(SPLIT)],
  ['base64', oauthBody('token ', Buffer.from(AT).toString('base64'))],
  ['base64url', oauthBody('token ', Buffer.from(AT).toString('base64url'))],
  ['the code carrying it', JSON.stringify({ error: AT, error_description: 'x' })],
]);

/** A token endpoint on loopback answering every POST with `status` and `body` as is. */
async function endpoint(/** @type {number} */ status, /** @type {string} */ body) {
  const srv = http.createServer((req, res) => {
    req.resume();
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(body);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', () => r(undefined)));
  const { port } = /** @type {import('node:net').AddressInfo} */ (srv.address());
  return { close: () => srv.close(), url: `http://127.0.0.1:${port}/v1/oauth/token` };
}

/** The error refreshAccessToken throws for this body. @param {string} body @param {string} rt */
async function refreshError(body, rt = RT, status = 400) {
  const ep = await endpoint(status, body);
  try {
    return await refreshAccessToken(rt, ep.url).then(() => assert.fail('the refresh must fail'), (e) => e);
  } finally { ep.close(); }
}

/** profileForCredentials with an expired access token, its refresh refused by `body`, the profile 401. */
async function profileAfterRefusedRefresh(/** @type {string} */ body, /** @type {string} */ rt, /** @type {string} */ at, status = 400) {
  const ep = await endpoint(status, body);
  const real = globalThis.fetch;
  globalThis.fetch = /** @type {any} */ (async (/** @type {any} */ url, /** @type {any} */ init) => {
    if (String(url).includes('/api/oauth/profile')) {
      return { ok: false, status: 401, json: async () => ({ error: { message: 'invalid bearer token' } }), text: async () => '{"error":{"message":"invalid bearer token"}}', headers: new globalThis.Headers() };
    }
    return real(url, init);
  });
  try {
    const creds = { accessToken: at, refreshToken: rt, expiresAt: Date.now() - 1000 };
    return await profileForCredentials(creds, null, { renew: (c) => refreshAccessToken(c.refreshToken, ep.url) });
  } finally {
    globalThis.fetch = real;
    ep.close();
  }
}

/** ensureTokenFresh with its refresh refused by `body` (or by `refreshFn`); the account, the manager, and what it logged. */
async function amAfterRefusal(/** @type {string|null} */ body, { refreshFn = /** @type {any} */ (null), at = AT, rt = RT } = {}) {
  const ep = body == null ? null : await endpoint(400, body);
  const was = console.error;
  /** @type {string[]} */
  const lines = [];
  console.error = (/** @type {any[]} */ ...a) => { lines.push(a.join(' ')); };
  try {
    const am = new AccountManager([{ name: 'a', type: 'oauth', accessToken: at, refreshToken: rt, expiresAt: Date.now() - 1000 }], 0.98,
      { refreshFn: refreshFn ?? ((/** @type {string} */ r) => refreshAccessToken(r, /** @type {any} */ (ep).url)) });
    await am.ensureTokenFresh(0);
    return { am, a: /** @type {any} */ (am.accounts[0]), lines };
  } finally {
    console.error = was;
    ep?.close();
  }
}

/** A warmer and a redeemer over one stub account whose ensureTokenFresh throws `err`. */
function readersOver(/** @type {any} */ err, /** @type {Record<string, any>} */ tokens) {
  const account = { name: 'a', index: 0, type: 'oauth', status: 'active', ...tokens };
  const am = /** @type {any} */ ({ accounts: [account], ensureTokenFresh: async () => { throw err; } });
  return {
    warm: async () => {
      const w = new Warmer(am, { transport: 'direct', port: 1, log: () => {} });
      const out = await w.warmAccount(account);
      return { out, kept: w.accountStatus.get('a')?.error ?? '' };
    },
    redeem: async () => /** @type {any} */ (await /** @type {any} */ (new ClaudeResetRedeemer(am, { log: () => {} }))._freshRead(account, Date.now() + 10_000)).error,
  };
}

// ── the allowlist ────────────────────────────────────────────────────────────

test('allowlist: an ordinary OAuth error reads well, at every reader', async () => {
  assert.equal(refreshBodySummary(ORDINARY, [RT, AT]), 'error invalid_grant: Refresh token expired');
  assert.equal(oauthErrorSummary(ORDINARY, [RT, AT]), 'invalid_grant: Refresh token expired');
  const err = await refreshError(ORDINARY);
  assert.equal(err.message, 'Token refresh failed (400): error invalid_grant: Refresh token expired');
  assert.equal(err.oauthError, 'invalid_grant: Refresh token expired');
  assert.equal(refreshFailureText(err, [RT, AT]), 'Token refresh failed (400): error invalid_grant: Refresh token expired');
  const { profile } = await profileAfterRefusedRefresh(ORDINARY, RT, AT);
  assert.ok(profile.error.endsWith('token refresh rejected: Token refresh failed (400): error invalid_grant: Refresh token expired'), profile.error);
  const { a, lines } = await amAfterRefusal(ORDINARY);
  assert.equal(a.errorReason?.detail, 'upstream rejected its refresh token (400 invalid_grant: Refresh token expired)');
  assert.ok(lines.some((l) => l.endsWith('Token refresh failed (400): error invalid_grant: Refresh token expired')));
  const r = readersOver(err, { accessToken: AT, refreshToken: RT, credential: AT });
  assert.equal((await r.warm()).kept, 'Token refresh failed (400): error invalid_grant: Refresh token expired');
  assert.equal(await r.redeem(), 'token refresh failed (Token refresh failed (400): error invalid_grant: Refresh token expired)');
  // The nested shape upstream also answers (38fa86d), from its fixed places.
  assert.equal(refreshBodySummary('{"type":"error","error":{"type":"invalid_grant","message":"Refresh token expired"}}', []), 'error invalid_grant: Refresh token expired');
  // A long but plain sentence keeps its words; a URL-like run does not survive.
  assert.equal(refreshBodySummary(JSON.stringify({ error: 'invalid_request', error_description: 'The provided authorization grant is invalid, expired or revoked' }), []),
    'error invalid_request: The provided authorization grant is invalid, expired or revoked');
  assert.equal(refreshBodySummary(JSON.stringify({ error: 'access_denied', error_description: 'see https://claude.ai/restricted' }), []), 'error access_denied: see https:…');
});

test('allowlist: what is not one JSON OAuth error is only counted; an unknown code is "other"; no body is "(no body)"', () => {
  assert.equal(refreshBodySummary('<html>bad gateway</html>', [RT]), '(24 bytes, not shown)');
  assert.equal(refreshBodySummary('{"error":"<script>"}', []), 'error other', 'a code that is not a known one');
  assert.equal(refreshBodySummary(JSON.stringify({ error: 'x'.repeat(33) }), []), 'error other');
  assert.equal(refreshBodySummary(JSON.stringify({ error: 'Invalid-Grant', error_description: 'no' }), []), 'error other: no');
  assert.equal(refreshBodySummary(JSON.stringify({ error: 7, error_description: 'no' }), []), '(36 bytes, not shown)', 'an error that is not a string or an object: neither shape');
  assert.equal(refreshBodySummary(JSON.stringify({ error: {} }), []), '(12 bytes, not shown)', 'neither a code nor a description');
  assert.equal(refreshBodySummary(undefined, []), '(no body)');
  // Over 64 KiB: counted, never parsed, even if it is a perfectly good OAuth error.
  const big = JSON.stringify({ error: 'invalid_grant', error_description: 'word '.repeat(REFRESH_BODY_MAX_BYTES / 5) });
  assert.ok(Buffer.byteLength(big) > REFRESH_BODY_MAX_BYTES);
  assert.equal(refreshBodySummary(big, []), `(${Buffer.byteLength(big)} bytes, not shown)`);
});

test('allowlist: an OAuth error with 30 000 levels of nesting beside it is read from its fixed fields, never walked, never thrown on', async () => {
  assert.ok(Buffer.byteLength(DEEP_OAUTH) < REFRESH_BODY_MAX_BYTES, 'under the cap: it is parsed');
  assert.equal(refreshBodySummary(DEEP_OAUTH, [RT, AT]), 'error invalid_request: x');
  const err = await refreshError(DEEP_OAUTH);
  assert.equal(refreshFailureText(err, [RT, AT]), 'Token refresh failed (400): error invalid_request: x');
  const { a } = await amAfterRefusal(DEEP_OAUTH);
  assert.equal(a._lastRefreshFailure?.reason, 'Token refresh failed (400): error invalid_request: x');
});

test('allowlist: a 1 MB body and a deeply nested one are counted, never thrown on, at every reader', async () => {
  const mb = JSON.stringify({ error: 'invalid_grant', error_description: AT + ' '.repeat(1 << 20) });
  for (const [what, body] of /** @type {const} */ ([['1 MB', mb], ['deeply nested, no secret', NESTED]])) {
    assert.equal(refreshBodySummary(body, [RT, AT]), `(${Buffer.byteLength(body)} bytes, not shown)`, what);
    assert.equal(oauthErrorSummary(body, [RT, AT]), undefined, what);
    // The endpoint's reader stops at 64 KiB + 1 (r3 #4): it says so, not the size.
    const size = `(over ${REFRESH_BODY_MAX_BYTES} bytes, not shown)`;
    const err = await refreshError(body);
    assert.equal(err.message, `Token refresh failed (400): ${size}`, what);
    const { a, lines } = await amAfterRefusal(body);
    assert.ok(lines.some((l) => l.endsWith(`Token refresh failed (400): ${size}`)), what);
    assert.equal(a._lastRefreshFailure?.reason, `Token refresh failed (400): ${size}`, what);
    const r = readersOver(err, { accessToken: AT, refreshToken: RT, credential: AT });
    assert.equal((await r.warm()).kept, `Token refresh failed (400): ${size}`, what);
  }
});

// ── every adversarial body, every reader ─────────────────────────────────────

test('helper + the endpoint\'s own message + err.oauthError: no piece of a token, from any adversarial body', async () => {
  for (const [what, body] of ADVERSARIAL) {
    noPiece(refreshBodySummary(body, [RT, AT]), `refreshBodySummary (${what})`);
    noPiece(String(oauthErrorSummary(body, [RT, AT])), `oauthErrorSummary (${what})`);
    const err = await refreshError(body);
    noPiece(err.message, `err.message (${what})`);
    noPiece(String(err.oauthError), `err.oauthError (${what})`);
    const text = refreshFailureText(err, [RT, AT]);
    noPiece(text, `refreshFailureText (${what})`);
    assert.ok(text.length <= ERROR_BODY_MAX, what);
  }
});

test('profileForCredentials: no piece of a token in the profile error, from any adversarial body, either branch', async () => {
  for (const [what, body] of ADVERSARIAL) {
    const { profile } = await profileAfterRefusedRefresh(body, RT, AT);
    assert.match(profile.error, /token refresh (failed|rejected): Token refresh failed \(400\): /, what);
    noPiece(profile.error, `profile.error (${what})`);
  }
  const { profile } = await profileAfterRefusedRefresh(oauthBody('revoked ', jsonEsc(AT), 'invalid_grant'), RT, AT);
  assert.match(profile.error, /token refresh rejected: /);
  noPiece(profile.error, 'profile.error (rejected)');
});

test('ensureTokenFresh: no piece of a token in the failure line, the kept reason, the detail or status, from any adversarial body', async () => {
  for (const [what, body] of ADVERSARIAL) {
    const { a, am, lines } = await amAfterRefusal(body);
    noPiece(lines.join('\n'), `console (${what})`);
    noPiece(a._lastRefreshFailure?.reason ?? '', `_lastRefreshFailure (${what})`);
    noPiece(JSON.stringify(am.getStatus()), `status (${what})`);
    noPiece(JSON.stringify(am.exportQuotaState()), `state file (${what})`);
  }
  // The rejected branch: the detail is the code and the cut, masked description.
  const { a } = await amAfterRefusal(oauthBody('d'.repeat(90), jsonEsc(AT), 'invalid_grant'));
  assert.equal(a.errorReason?.detail, 'upstream rejected its refresh token (400 invalid_grant: …[redacted])');
});

test('warmer + redeemer: no piece of a token in the status, the result or the redeem error, from any adversarial body', async () => {
  for (const [what, body] of ADVERSARIAL) {
    const r = readersOver(await refreshError(body), { accessToken: AT, refreshToken: RT, credential: AT });
    const { out, kept } = await r.warm();
    noPiece(out, `warmAccount result (${what})`);
    noPiece(kept, `accountStatus error (${what})`);
    assert.ok(kept.length <= ERROR_BODY_MAX);
    const redeemed = await r.redeem();
    noPiece(redeemed, `_freshRead error (${what})`);
    assert.ok(redeemed.length <= 'token refresh failed ()'.length + 80);
  }
});

test('codex: the refresh message goes through the same allowlist', async () => {
  for (const [what, body] of ADVERSARIAL) {
    const ep = await endpoint(400, body);
    try {
      const err = await refreshCodexToken(RT, ep.url).catch((e) => e);
      assert.match(err.message, /^Codex token refresh failed \(400\): /, what);
      noPiece(err.message, `codex err.message (${what})`);
    } finally { ep.close(); }
  }
  const ep = await endpoint(400, ORDINARY);
  try {
    const err = await refreshCodexToken(RT, ep.url).catch((e) => e);
    assert.equal(err.message, 'Codex token refresh failed (400): error invalid_grant: Refresh token expired');
  } finally { ep.close(); }
});

// ── the fallback: no kept body ───────────────────────────────────────────────

test('fallback: a refused refresh with no kept body shows its message\'s body part through the allowlist, never err.oauthError', async () => {
  const fake = () => Object.assign(new Error(`Token refresh failed (400): ${pct(AT)} ${Buffer.from(AT).toString('base64')}`),
    { status: 400, grantRefused: true, oauthError: `invalid_grant: ${pct(AT)}` });
  const { a, am, lines } = await amAfterRefusal(null, { refreshFn: async () => { throw fake(); } });
  assert.equal(a.errorReason?.code, 'refresh_rejected');
  assert.match(a.errorReason.detail, /^upstream rejected its refresh token \(400 \(\d+ bytes, not shown\)\)$/);
  for (const t of [a.errorReason.detail, lines.join('\n'), JSON.stringify(am.getStatus()), JSON.stringify(am.exportQuotaState())]) noPiece(t, 'fallback');
  noPiece(refreshFailureText(fake(), [RT, AT]), 'refreshFailureText fallback');
  // A JSON body part is read like a kept body; a message without one says so.
  const json = () => Object.assign(new Error(`Token refresh failed (400): ${ORDINARY}`), { status: 400, grantRefused: true });
  assert.equal((await amAfterRefusal(null, { refreshFn: async () => { throw json(); } })).a.errorReason.detail,
    'upstream rejected its refresh token (400 invalid_grant: Refresh token expired)');
  assert.equal(refreshFailureText(json(), [RT, AT]), 'Token refresh failed (400): error invalid_grant: Refresh token expired');
});

// ── each reader passes the tokens it knows (r1 #3) ───────────────────────────
// Tokens shorter than 16 characters, which the mask does not reach: only the
// literal cut of the tokens a reader passes removes them.

test('each reader cuts the tokens it knows: a short refresh token, credential and a distinct accessToken', async () => {
  const rt = 'rt-short-1';
  const at = 'at-short-2';
  const cred = 'cr-short-3';
  const body = oauthBody(`rt ${rt} at ${at} cred ${cred} `, 'end');
  const err = await refreshError(body, rt);
  // The endpoint knows only the refresh token it sent.
  assert.equal(err.message, `Token refresh failed (400): error invalid_request: rt [redacted] at ${at} cred ${cred} end`);
  const r = readersOver(err, { accessToken: at, refreshToken: rt, credential: cred });
  const want = 'Token refresh failed (400): error invalid_request: rt [redacted] at [redacted] cred [redacted] end';
  const { out, kept } = await r.warm();
  assert.equal(kept, want);
  assert.equal(out, `error: ${want}`);
  assert.equal(await r.redeem(), `token refresh failed (${want.slice(0, 80)})`);
  const { profile } = await profileAfterRefusedRefresh(oauthBody(`rt ${rt} at ${at} `, 'end'), rt, at);
  assert.ok(profile.error.endsWith('Token refresh failed (400): error invalid_request: rt [redacted] at [redacted] end'), profile.error);
  const m = await amAfterRefusal(oauthBody(`rt ${rt} at ${at} `, 'end', 'invalid_grant'), { rt, at });
  assert.equal(m.a.errorReason?.detail, 'upstream rejected its refresh token (400 invalid_grant: rt [redacted] at [redacted] end)');
  assert.ok(m.lines.some((l) => l.endsWith('Token refresh failed (400): error invalid_grant: rt [redacted] at [redacted] end')));
});

// ── errors that are not a refused refresh (r1 #4) ────────────────────────────

test('non-refresh: an error with no "(status): " is masked like a description: tokens cut, sanitised, 16+ runs masked, capped at 300', () => {
  const msg = 'connect ECONNREFUSED\n\u001b[2J' + 'z '.repeat(250);
  const text = refreshFailureText(new Error(msg), [RT, AT]);
  assert.equal(text.length, ERROR_BODY_MAX);
  assert.equal(/[\r\n\u001b]/.test(text), false);
  assert.ok(text.startsWith('connect ECONNREFUSED z z'), 'the escape sequence goes whole');
  assert.equal(refreshFailureText(new Error('boom ' + 'z'.repeat(500)), []), 'boom …', 'a 16+ run is masked here too');
  assert.equal(refreshFailureText(new Error(`odd ${AT}`), [AT]), 'odd [redacted]');
  // A kept body on a message without the "(status): " shape still goes by the message.
  assert.equal(refreshFailureText(keepBody(new Error(`odd ${AT}`), `body ${AT}`), [AT]), 'odd [redacted]');
});

test('non-refresh: profile import (a network error) is sanitised, masked and capped at 300', async () => {
  const msg = 'getaddrinfo ENOTFOUND\nplatform.claude.com ' + 'q '.repeat(250);
  const real = globalThis.fetch;
  globalThis.fetch = /** @type {any} */ (async () => ({ ok: false, status: 401, json: async () => ({}), text: async () => '{}', headers: new globalThis.Headers() }));
  try {
    const creds = { accessToken: AT, refreshToken: RT, expiresAt: Date.now() - 1000 };
    const { profile } = await profileForCredentials(creds, null, { renew: async () => { throw new Error(msg); } });
    const why = profile.error.slice(profile.error.indexOf('token refresh failed: ') + 'token refresh failed: '.length);
    // A known host standing alone is shown (r4); the line is still sanitised and capped.
    assert.equal(why, ('getaddrinfo ENOTFOUND platform.claude.com ' + 'q '.repeat(250)).slice(0, ERROR_BODY_MAX));
  } finally { globalThis.fetch = real; }
});

test('non-refresh: ensureTokenFresh logs a refresh that throws without a body sanitised and capped at 300', async () => {
  const msg = 'socket hang up\n\u001b[2J' + 'h '.repeat(250);
  const { lines } = await amAfterRefusal(null, { refreshFn: async () => { throw new Error(msg); } });
  const line = lines.find((l) => l.includes('Token refresh failed for')) ?? '';
  assert.equal(line.slice(line.indexOf('": ') + 3), ('socket hang up ' + 'h '.repeat(250)).slice(0, ERROR_BODY_MAX));
});

test('non-refresh: warmer + redeemer (300; the redeemer 80)', async () => {
  const msg = 'spawn claude ENOENT\n\u001b[2J' + 'y '.repeat(250);
  const r = readersOver(new Error(msg), { accessToken: AT, refreshToken: RT, credential: AT });
  const { out, kept } = await r.warm();
  const flat = 'spawn claude ENOENT ' + 'y '.repeat(250);
  assert.equal(kept, flat.slice(0, ERROR_BODY_MAX));
  assert.equal(out, `error: ${kept}`);
  assert.equal(await r.redeem(), `token refresh failed (${flat.slice(0, 80)})`);
});

// ── xreview r3 ───────────────────────────────────────────────────────────────

/** No 12-character run of either token, or of its base64, in the text or any view of it (pieces under 12 are the contract's gap). @param {string} text @param {string} where */
function noRun(text, where) {
  for (const v of views(String(text))) {
    for (const tok of [RT, AT, Buffer.from(RT).toString('base64'), Buffer.from(AT).toString('base64')]) {
      for (let i = 0; i + 12 <= tok.length; i++) {
        assert.equal(v.includes(tok.slice(i, i + 12)), false, `${where} holds a run "${tok.slice(i, i + 12)}": ${v.slice(0, 160)}`);
      }
    }
  }
}

/** Every sink a refused refresh with this body reaches, each checked by `check`. */
async function everySink(/** @type {string} */ body, /** @type {(t: string, where: string) => void} */ check, { rt = RT, at = AT } = {}) {
  check(refreshBodySummary(body, [rt, at]), 'refreshBodySummary');
  check(String(oauthErrorSummary(body, [rt, at])), 'oauthErrorSummary');
  const err = await refreshError(body, rt);
  check(err.message, 'err.message');
  check(String(err.oauthError), 'err.oauthError');
  check(refreshFailureText(err, [rt, at]), 'refreshFailureText');
  const { a, am, lines } = await amAfterRefusal(body, { rt, at });
  check(lines.join('\n'), 'console');
  check(a._lastRefreshFailure?.reason ?? '', '_lastRefreshFailure');
  check(JSON.stringify(am.getStatus()), 'status');
  check(JSON.stringify(am.exportQuotaState()), 'state file');
  const r = readersOver(err, { accessToken: at, refreshToken: rt, credential: at });
  const { out, kept } = await r.warm();
  check(out, 'warmAccount result');
  check(kept, 'warmer status');
  check(await r.redeem(), 'redeemer');
  check((await profileAfterRefusedRefresh(body, rt, at)).profile.error, 'profile');
  const ep = await endpoint(400, body);
  try { check((await refreshCodexToken(rt, ep.url).catch((e) => e)).message, 'codex'); } finally { ep.close(); }
}

// r3 #1: the code is shown only as one of the known codes; any other string is
// `other`. A held token, or a lowercase piece of one, can be a plain [a-z_]
// word of 32 or fewer, which the r2 pattern let through.
const LOW_RT = 'held_refresh_token_word';
const LOW_AT = 'lowercase_access_token_value_with_more_letters';
test('r3 #1: a code that is a held token, or a lowercase piece of one, is "other" at every reader; the known codes read as they are', async () => {
  for (const [what, code] of /** @type {const} */ ([['a held token', LOW_RT], ['a lowercase piece of one', LOW_AT.slice(4, 28)]])) {
    assert.match(code, /^[a-z_]{1,32}$/, `${what} passes the r2 pattern`);
    const body = JSON.stringify({ error: code, error_description: 'x' });
    assert.equal(refreshBodySummary(body, [LOW_RT, LOW_AT]), 'error other: x', what);
    assert.equal(oauthErrorSummary(body, [LOW_RT, LOW_AT]), 'other: x', what);
    await everySink(body, (t, where) => assert.equal(String(t).includes(code), false, `${where} (${what}) shows the code: ${String(t).slice(0, 160)}`), { rt: LOW_RT, at: LOW_AT });
  }
  for (const code of KNOWN_CODES) assert.equal(refreshBodySummary(JSON.stringify({ error: code }), []), `error ${code}`, code);
  for (const code of ['invalid_request', 'invalid_client', 'invalid_grant', 'unauthorized_client', 'unsupported_grant_type', 'invalid_scope',
    'access_denied', 'server_error', 'temporarily_unavailable', 'invalid_token']) assert.ok(KNOWN_CODES.has(code), code);
  assert.equal(refreshBodySummary('{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}', []), 'error overloaded_error: Overloaded');
});

// r3 #2: the description is normalised BEFORE the cut and the mask, and masked
// again after the cap. (sanitizeText turns what it strips into one space, so
// this escape sequence leaves the two pieces apart either way; the order is
// what keeps it so if the sanitiser ever deletes - reversions O1/O2.)
const REJOIN = AT.slice(0, 8) + '\u001b[2J' + AT.slice(8, 16);
test('r3 #2: a token split by an escape sequence is never rejoined into a run, at every sink, with or without the status', async () => {
  await everySink(JSON.stringify({ error: 'invalid_request', error_description: `echo ${REJOIN} end` }), noRun);
  await everySink(JSON.stringify({ error: 'invalid_grant', error_description: `echo ${REJOIN} end` }), noRun);
  noRun(refreshFailureText(new Error(`boom ${REJOIN}`), [RT, AT]), 'no-status helper');
  const { lines } = await amAfterRefusal(null, { refreshFn: async () => { throw new Error(`boom ${REJOIN}`); } });
  noRun(lines.join('\n'), 'no-status console');
});

// r3 #3: an error with no "(status): " gets the description's mask: the
// punctuation of a message is not a trust boundary.
test('r3 #3: an encoded token in an error with no "(status): " is not shown, at every reader, a kept body or not', async () => {
  const boom = () => new Error('boom %73' + AT.slice(1));
  assert.equal(refreshFailureText(boom(), [RT, AT]), 'boom …');
  noPiece(refreshFailureText(boom(), [RT, AT]), 'helper');
  noPiece(refreshFailureText(keepBody(boom(), ORDINARY), [RT, AT]), 'helper, a kept body');
  const { a, am, lines } = await amAfterRefusal(null, { refreshFn: async () => { throw boom(); } });
  for (const [where, t] of /** @type {const} */ ([['console', lines.join('\n')], ['_lastRefreshFailure', a._lastRefreshFailure?.reason ?? ''],
    ['status', JSON.stringify(am.getStatus())], ['state file', JSON.stringify(am.exportQuotaState())]])) noPiece(t, where);
  const r = readersOver(boom(), { accessToken: AT, refreshToken: RT, credential: AT });
  const { out, kept } = await r.warm();
  noPiece(out, 'warmAccount result');
  noPiece(kept, 'warmer status');
  noPiece(await r.redeem(), 'redeemer');
  const real = globalThis.fetch;
  globalThis.fetch = /** @type {any} */ (async () => ({ ok: false, status: 401, json: async () => ({}), text: async () => '{}', headers: new globalThis.Headers() }));
  try {
    const { profile } = await profileForCredentials({ accessToken: AT, refreshToken: RT, expiresAt: Date.now() - 1000 }, null, { renew: async () => { throw boom(); } });
    noPiece(profile.error, 'profile');
  } finally { globalThis.fetch = real; }
});

// r3 #4: the refused body is read with a byte counter and a deadline.
/** A token endpoint that answers 400 and then: 'endless' (16 KiB chunks until the client goes), 'reset' (some bytes, then the socket is destroyed), 'stall' (some bytes, then nothing). */
async function streamingEndpoint(/** @type {'endless'|'reset'|'stall'} */ mode) {
  const state = { written: 0, closed: false };
  const srv = http.createServer((req, res) => {
    req.resume();
    res.writeHead(400, { 'content-type': 'application/json' });
    res.on('close', () => { state.closed = true; });
    if (mode === 'endless') {
      const chunk = Buffer.alloc(16 * 1024, 'a');
      const pump = () => {
        while (!state.closed) {
          state.written += chunk.length;
          if (!res.write(chunk)) { res.once('drain', pump); return; }
        }
      };
      pump();
    } else {
      res.write(`{"error":"invalid_grant","error_description":"${'d'.repeat(100)}`);
      if (mode === 'reset') setTimeout(() => res.socket?.destroy(), 50);
    }
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', () => r(undefined)));
  const { port } = /** @type {import('node:net').AddressInfo} */ (srv.address());
  return { state, url: `http://127.0.0.1:${port}/v1/oauth/token`, close: () => { srv.closeAllConnections(); srv.close(); } };
}
/** @param {() => boolean} ok @param {number} ms */
async function waitFor(ok, ms) {
  const until = Date.now() + ms;
  while (!ok() && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
  return ok();
}

test('r3 #4: a refused body is read bounded at both endpoints: an endless one is cancelled past 64 KiB, one that fails or stalls is said, never thrown', async () => {
  const over = `(over ${REFRESH_BODY_MAX_BYTES} bytes, not shown)`;
  for (const [who, refresh, prefix] of /** @type {const} */ ([['anthropic', refreshAccessToken, 'Token refresh failed'], ['codex', refreshCodexToken, 'Codex token refresh failed']])) {
    const head = `${prefix} (400): `;
    let ep = await streamingEndpoint('endless');
    try {
      const err = await refresh(RT, ep.url, null, { budgetMs: 10_000 }).then(() => assert.fail('must fail'), (e) => e);
      assert.equal(err.message, head + over, who);
      assert.equal(err.status, 400, who);
      assert.ok(await waitFor(() => ep.state.closed, 3000), `${who}: the read was cancelled, the connection dropped`);
      assert.ok(ep.state.written < 8 << 20, `${who}: the endpoint stopped after ${ep.state.written} bytes`);
    } finally { ep.close(); }
    ep = await streamingEndpoint('reset');
    try {
      const err = await refresh(RT, ep.url, null, { budgetMs: 10_000 }).then(() => assert.fail('must fail'), (e) => e);
      assert.match(err.message, /\(body unreadable after \d+ bytes, not shown\)$/, who);
      assert.ok(err.message.startsWith(head), who);
      assert.equal(err.status, 400, who);
    } finally { ep.close(); }
    ep = await streamingEndpoint('stall');
    try {
      const started = Date.now();
      const err = await refresh(RT, ep.url, null, { budgetMs: 400 }).then(() => assert.fail('must fail'), (e) => e);
      assert.match(err.message, /\(body unreadable after \d+ bytes, not shown\)$/, who);
      assert.ok(err.message.startsWith(head), who);
      assert.ok(Date.now() - started < 5000, `${who}: the stalled read ended with the refresh's own deadline`);
    } finally { ep.close(); }
  }
  // The reader itself, on web streams.
  let cancelled = false;
  let pulls = 0;
  const endless = new ReadableStream({ pull(c) { pulls++; c.enqueue(new Uint8Array(1024)); }, cancel() { cancelled = true; } });
  assert.deepEqual(await readRefreshErrorBody({ body: endless }, { max: 4096 }), { text: null, line: '(over 4096 bytes, not shown)' });
  assert.ok(await waitFor(() => cancelled, 1000), 'cancelled');
  assert.ok(pulls <= 8, `${pulls} pulls`);
  const failing = new ReadableStream({ start(c) { c.enqueue(new Uint8Array([123])); }, pull(c) { c.error(new Error(`boom ${AT}`)); } });
  assert.deepEqual(await readRefreshErrorBody({ body: failing }), { text: null, line: '(body unreadable after 1 bytes, not shown)' });
  let stopped = false;
  const stalled = new ReadableStream({ start(c) { c.enqueue(new Uint8Array(3)); }, pull() { return new Promise(() => {}); }, cancel() { stopped = true; } });
  assert.deepEqual(await readRefreshErrorBody({ body: stalled }, { timeoutMs: 50 }), { text: null, line: '(body unreadable after 3 bytes, not shown)' });
  assert.ok(await waitFor(() => stopped, 1000), 'the stalled read was cancelled');
  assert.deepEqual(await readRefreshErrorBody({ body: new globalThis.Response('{"error":"invalid_grant"}').body }), { text: '{"error":"invalid_grant"}', line: null });
});

test('readRefreshErrorBody: a body whose getReader throws (locked stream) is unreadable, not thrown', async () => {
  const locked = new ReadableStream();
  locked.getReader();
  assert.deepEqual(await readRefreshErrorBody({ body: locked }), { text: null, line: '(body unreadable after 0 bytes, not shown)' });
  const throwing = { getReader() { throw new TypeError('boom'); } };
  assert.deepEqual(await readRefreshErrorBody({ body: throwing }), { text: null, line: '(body unreadable after 0 bytes, not shown)' });
});

// r4: a fixed list of known hosts is shown as it is, by exact whole-run
// equality only; everything else of 16+ is still masked, and a held token is
// still cut beside one.
const KNOWN = ['api.anthropic.com', 'platform.claude.com', 'console.anthropic.com', 'auth.openai.com'];
const LOOKALIKES = [
  'evil-api.anthropic.com', 'evil.api.anthropic.com', 'xapi.anthropic.com',
  'api.anthropic.com.evil', 'platform.claude.com.evil', 'api.anthropic.co', 'api.anthropic.net',
  'platform.claude.co', 'platform.claude.cn', 'console.anthropic.co', 'auth.openai.com.evil',
  'API.ANTHROPIC.COM', 'api-anthropic.com.x', 'platform.claude.comm', 'api.anthropic.com-',
];

test('r4: getaddrinfo ENOTFOUND <known host> shows the host, at the no-status path, in a description and as the prefix', async () => {
  for (const host of KNOWN) {
    assert.equal(refreshFailureText(new Error(`getaddrinfo ENOTFOUND ${host}`), [RT, AT]), `getaddrinfo ENOTFOUND ${host}`);
    assert.equal(refreshBodySummary(JSON.stringify({ error: 'invalid_request', error_description: `upstream ${host} said no` }), [RT, AT]),
      `error invalid_request: upstream ${host} said no`);
    assert.equal(refreshFailureText(new Error(`Token refresh failed via ${host} (502): {}`), [RT, AT]), `Token refresh failed via ${host} (502): (2 bytes, not shown)`);
    // with a port, in parentheses, or after a colon: the run is still the host alone
    assert.equal(refreshFailureText(new Error(`connect ETIMEDOUT ${host}:443 (${host})`), []), `connect ETIMEDOUT ${host}:443 (${host})`);
  }
  const { lines } = await amAfterRefusal(null, { refreshFn: async () => { throw new Error('getaddrinfo ENOTFOUND platform.claude.com'); } });
  assert.ok(lines.join('\n').includes('getaddrinfo ENOTFOUND platform.claude.com'), 'the console line shows the known host');
});

test('r4: a lookalike host (a label before, a suffix after, another TLD, another case) stays masked whole', () => {
  for (const host of LOOKALIKES) {
    assert.equal(refreshFailureText(new Error(`getaddrinfo ENOTFOUND ${host}`), []), 'getaddrinfo ENOTFOUND …', host);
    assert.equal(refreshBodySummary(JSON.stringify({ error: 'invalid_request', error_description: `via ${host} x` }), []), 'error invalid_request: via … x', host);
  }
  // inside a URL the known host is part of one longer run: masked
  assert.equal(refreshFailureText(new Error('fetch failed https://api.anthropic.com/v1/oauth/token'), []), 'fetch failed https:…');
});

test('r4: a token glued to a known host is masked with it; a held token beside one is cut and the host stays', async () => {
  const opaque = 'Zq9' + 'x'.repeat(30);
  for (const host of KNOWN) {
    for (const glued of [`${host}${opaque}`, `${opaque}${host}`, `${host}.${opaque}`, `${opaque}.${host}`, `${host}/${opaque}`, `${host}${AT.slice(0, 20)}`]) {
      const text = refreshFailureText(new Error(`getaddrinfo ENOTFOUND ${glued}`), []);
      assert.equal(text, 'getaddrinfo ENOTFOUND …', glued);
    }
    // a held token, glued on either side: cut, host shown
    assert.equal(refreshFailureText(new Error(`ENOTFOUND ${host}${AT}`), [RT, AT]), `ENOTFOUND ${host}[redacted]`);
    assert.equal(refreshFailureText(new Error(`ENOTFOUND ${RT}${host}`), [RT, AT]), `ENOTFOUND [redacted]${host}`);
    assert.equal(refreshBodySummary(JSON.stringify({ error: 'invalid_grant', error_description: `${host}${AT}` }), [RT, AT]), `error invalid_grant: ${host}[redacted]`);
    // a short held token (under 16) glued to a host: cut, not left to the mask
    assert.equal(refreshFailureText(new Error(`ENOTFOUND ${host}short9tok`), ['short9tok']), `ENOTFOUND ${host}[redacted]`);
  }
  // every sink: a body naming a known host with a held token glued on holds no piece of the token
  await everySink(JSON.stringify({ error: 'invalid_grant', error_description: `api.anthropic.com${AT} and ${RT}platform.claude.com` }), noRun);
});

test('r4: a cap that cuts a known host short masks what is left; the list is exactly the four hosts', () => {
  const pad = 'q '.repeat(140);
  const text = refreshFailureText(new Error(`${pad}console.anthropic.com`), []);
  assert.equal(text.length <= ERROR_BODY_MAX, true);
  assert.ok(!text.includes('console.anthro'), text.slice(-40));
  assert.ok(text.endsWith('…'), text.slice(-40));
  // claude.ai / chatgpt.com are under 16 characters: shown anyway, not because of the list
  assert.equal(refreshFailureText(new Error('ENOTFOUND claude.ai chatgpt.com'), []), 'ENOTFOUND claude.ai chatgpt.com');
});

// r4 #7: a known code is shown only when it shares no text with a held token.
// A held token that IS a known code (or holds one, or is held in one) makes
// the code `other`, at the helpers and at every reader.
test('r4 #7: a known code that holds a held token, or is held in one, is "other"; the review\'s own case first', async () => {
  assert.equal(refreshBodySummary('{"error":"invalid_grant"}', ['invalid_grant']), 'error other');
  assert.equal(oauthErrorSummary('{"error":"invalid_grant"}', ['invalid_grant']), 'other');
  const body = '{"error":"invalid_grant","error_description":"x"}';
  for (const held of ['invalid_grant', 'grant', 'd_g', 'xx_invalid_grant_yy']) {
    assert.equal(refreshBodySummary(body, [held]), 'error other: x', held);
    assert.equal(oauthErrorSummary(body, [null, '', held]), 'other: x', held);
  }
  // the nested shape's `type` too
  assert.equal(refreshBodySummary('{"error":{"type":"authentication_error","message":"m"}}', ['authentication_error']), 'error other: m');
  // a held token that shares nothing with the code leaves it shown; empty and missing ones are ignored
  assert.equal(refreshBodySummary(body, [RT, AT, '', null, undefined]), 'error invalid_grant: x');
  assert.equal(oauthErrorSummary(body, []), 'invalid_grant: x');
  for (const code of KNOWN_CODES) {
    assert.equal(refreshBodySummary(JSON.stringify({ error: code }), [code]), 'error other', code);
    assert.equal(refreshBodySummary(JSON.stringify({ error: code }), [RT]), `error ${code}`, code);
  }
  // Every reader, with the account's refresh token being `invalid_grant` and
  // the endpoint answering that very word: none shows it (status, the state
  // file, the console, the warmer, the redeemer, the profile, codex).
  await everySink(body, (t, where) => assert.equal(String(t).includes('invalid_grant'), false, `${where}: ${String(t).slice(0, 200)}`), { rt: 'invalid_grant' });
  // and the refusal is still judged by the RAW code: the account needs a re-login
  const { a } = await amAfterRefusal(body, { rt: 'invalid_grant' });
  assert.equal(a.errorReason?.code, 'refresh_rejected');
  assert.equal(a.errorReason?.detail, 'upstream rejected its refresh token (400 other: x)');
});

// r4 #6: a reader's own, shorter cap over masked text is masked again after
// it (maskedLine), so a known host cut short is never left as a fragment.
const HOST = 'console.anthropic.com';
/** An AccountManager whose refresh is refused by a Codex-shaped endpoint answering `body`. */
async function amAfterCodexRefusal(/** @type {string} */ body) {
  const ep = await endpoint(400, body);
  try {
    return await amAfterRefusal(null, { refreshFn: (/** @type {string} */ r) => refreshCodexToken(r, ep.url) });
  } finally { ep.close(); }
}

test('r4 #6: maskedLine masks what its cap cuts of a known host; masked runs and whole known hosts stay, a 16+ known code is masked', () => {
  assert.equal(maskedLine(`${'q '.repeat(31)}${HOST}`, 80), `${'q '.repeat(31)}…`);
  assert.equal(maskedLine(`${'q '.repeat(29)}${HOST}`, 80), `${'q '.repeat(29)}${HOST}`);
  assert.equal(maskedLine('error invalid_grant: [redacted] … x', 80), 'error invalid_grant: [redacted] … x');
  assert.equal(maskedLine(`ENOTFOUND ${HOST} …`, 80), `ENOTFOUND ${HOST} …`);
  // the known gap in the header: a known code of 16+ is a run, masked by any mask after the summary
  const long = JSON.stringify({ error: 'unsupported_grant_type', error_description: 'x' });
  assert.equal(oauthErrorSummary(long, []), 'unsupported_grant_type: x');
  assert.equal(maskedLine(oauthErrorSummary(long, []), 140), '…: x');
  assert.equal(refreshFailureText(keepBody(new Error('Token refresh failed (400): x'), long), []), 'Token refresh failed (400): error …: x');
});

test('r4 #6: the redeemer\'s 80 cap: the review\'s input leaves no piece of the host', async () => {
  const tokens = { accessToken: AT, refreshToken: RT, credential: AT };
  const cut = await readersOver(new Error(`${'q '.repeat(31)}${HOST}`), tokens).redeem();
  assert.equal(cut, `token refresh failed (${'q '.repeat(31)}…)`);
  assert.equal(cut.includes('console.anthro'), false, cut);
  // a host the cap does not reach is shown whole
  assert.equal(await readersOver(new Error(`${'q '.repeat(29)}${HOST}`), tokens).redeem(), `token refresh failed (${'q '.repeat(29)}${HOST})`);
});

test('r4 #6: the re-login detail\'s 140 cap and status\' 120 cap leave no piece of the host', async () => {
  const nested = (/** @type {string} */ m) => JSON.stringify({ error: { message: m } });
  // The review's input does not reach 140 here (it ends at 90 of the summary): the host is shown whole.
  const whole = await amAfterCodexRefusal(nested(`${'q '.repeat(31)}${HOST}`));
  assert.equal(whole.a.errorReason?.detail, `upstream rejected its refresh token (400 error: ${'q '.repeat(31)}${HOST})`);
  // The same shape padded so the host straddles 140 of the summary.
  const { a } = await amAfterCodexRefusal(nested(`${'q '.repeat(57)}${HOST}`));
  assert.equal(a.errorReason?.detail, `upstream rejected its refresh token (400 error: ${'q '.repeat(57)}…)`);
  // status' line caps the detail at 120: padded so the host straddles 120 of it.
  const paint = new Proxy({}, { get: () => (/** @type {any} */ v) => String(v) });
  const s = await amAfterCodexRefusal(nested(`${'q '.repeat(27)}${HOST}`));
  assert.equal(s.a.errorReason?.detail, `upstream rejected its refresh token (400 error: ${'q '.repeat(27)}${HOST})`);
  const line = String(unavailableLine(s.am.getStatus().accounts[0], paint));
  assert.ok(line.includes(`needs a re-login: upstream rejected its refresh token (400 error: ${'q '.repeat(27)}…`), line);
  assert.equal(line.includes('console.anthro'), false, line);
  // another code's detail is not masked by it
  const other = { unavailable: 'error', errorReason: { code: 'credential_rejected', detail: `api key rejected for ${'z'.repeat(20)}`, remedy: 'teamclaude login' } };
  assert.ok(String(unavailableLine(other, paint)).includes('z'.repeat(20)));
});

// r4 #4: a refused refresh's body is read from its stream only. A response
// without one is said as unreadable after 0 bytes, and its text() is never
// called, so nothing here can wait on an unbounded read.
test('r4 #4: a response with no stream is unreadable after 0 bytes; its text() is never called', async () => {
  let called = 0;
  const text = async () => { called++; return '{"error":"invalid_grant"}'; };
  const hang = () => { called++; return new Promise(() => {}); };
  for (const res of [{ text }, { body: null, text }, { body: {}, text }, { text: hang }, {}]) {
    assert.deepEqual(await readRefreshErrorBody(res, { timeoutMs: 60_000 }), { text: null, line: '(body unreadable after 0 bytes, not shown)' });
  }
  assert.equal(called, 0, 'text() was called');
  // through the refresh: the message says so, and nothing is kept or parsed
  const real = globalThis.fetch;
  globalThis.fetch = /** @type {any} */ (async () => ({ ok: false, status: 400, headers: new globalThis.Headers(), text: hang, json: hang }));
  try {
    const started = Date.now();
    const err = /** @type {any} */ (await refreshAccessToken(RT, 'http://127.0.0.1:9/v1/oauth/token').then(() => assert.fail('must fail'), (e) => e));
    assert.equal(err.message, 'Token refresh failed (400): (body unreadable after 0 bytes, not shown)');
    assert.equal(called, 0, 'text() was called');
    assert.ok(Date.now() - started < 5000, 'a stream-less body does not wait');
  } finally { globalThis.fetch = real; }
});
