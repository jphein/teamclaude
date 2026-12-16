import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';
import { refreshAccessToken, profileForCredentials, oauthErrorSummary } from '../src/oauth.js';
import { refreshCodexToken } from '../src/codex-auth.js';
import { Warmer } from '../src/warmer.js';
import { ClaudeResetRedeemer } from '../src/claude-resets.js';
import { refreshFailureText, refreshBodySummary, keepBody, ERROR_BODY_MAX, REFRESH_BODY_MAX_BYTES } from '../src/safe-text.js';
import { setUpstreamProxy, resolveUpstreamProxy, resetUpstreamProxy } from '../src/upstream-proxy.js';

// Flow 81ec0088: every reader of a refused refresh shows the token endpoint's
// body through ONE allowlist (refreshBodySummary, safe-text.js), with the
// tokens it knows. xreview r2 showed a list of encodings to look through cannot
// be finished (5 layers of %25, base64, a token split across JSON strings, all
// but its last character), so nothing is decoded and nothing is walked: a body
// over 64 KiB or not one JSON OAuth error is only counted; one that is shows
// its `error` code as a plain [a-z_] word and its `error_description` with the
// held tokens cut and every run of 16+ token characters masked. Every test
// plants tokens in the endpoint's body and looks at each reader's sink.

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

test('allowlist: what is not one JSON OAuth error is only counted; no body is "(no body)"', () => {
  assert.equal(refreshBodySummary('<html>bad gateway</html>', [RT]), '(24 bytes, not shown)');
  assert.equal(refreshBodySummary('{"error":"<script>"}', []), '(20 bytes, not shown)', 'a code that is not a plain word, and no description');
  assert.equal(refreshBodySummary(JSON.stringify({ error: 'x'.repeat(33) }), []), `(${JSON.stringify({ error: 'x'.repeat(33) }).length} bytes, not shown)`, 'a code over 32 is dropped, not cut');
  assert.equal(refreshBodySummary(JSON.stringify({ error: 'Invalid-Grant', error_description: 'no' }), []), 'error: no', 'a code that is not [a-z_] is dropped');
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
    const size = `(${Buffer.byteLength(body)} bytes, not shown)`;
    assert.equal(refreshBodySummary(body, [RT, AT]), size, what);
    assert.equal(oauthErrorSummary(body, [RT, AT]), undefined, what);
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

test('non-refresh: an error with no "(status): " is our words: tokens cut, sanitised, capped at 300', () => {
  const msg = 'connect ECONNREFUSED\n\u001b[2J' + 'z'.repeat(500);
  const text = refreshFailureText(new Error(msg), [RT, AT]);
  assert.equal(text.length, ERROR_BODY_MAX);
  assert.equal(/[\r\n\u001b]/.test(text), false);
  assert.ok(text.startsWith('connect ECONNREFUSED zzz'), 'the escape sequence goes whole');
  assert.equal(refreshFailureText(new Error(`odd ${AT}`), [AT]), 'odd [redacted]');
  // A kept body on a message without the "(status): " shape still goes by the message.
  assert.equal(refreshFailureText(keepBody(new Error(`odd ${AT}`), `body ${AT}`), [AT]), 'odd [redacted]');
});

test('non-refresh: profile import (a network error) is sanitised and capped at 300', async () => {
  const msg = 'getaddrinfo ENOTFOUND\nplatform.claude.com ' + 'q'.repeat(500);
  const real = globalThis.fetch;
  globalThis.fetch = /** @type {any} */ (async () => ({ ok: false, status: 401, json: async () => ({}), text: async () => '{}', headers: new globalThis.Headers() }));
  try {
    const creds = { accessToken: AT, refreshToken: RT, expiresAt: Date.now() - 1000 };
    const { profile } = await profileForCredentials(creds, null, { renew: async () => { throw new Error(msg); } });
    const why = profile.error.slice(profile.error.indexOf('token refresh failed: ') + 'token refresh failed: '.length);
    assert.equal(why, msg.replace(/\s+/g, ' ').slice(0, ERROR_BODY_MAX));
  } finally { globalThis.fetch = real; }
});

test('non-refresh: ensureTokenFresh logs a refresh that throws without a body sanitised and capped at 300', async () => {
  const msg = 'socket hang up\n\u001b[2J' + 'h'.repeat(500);
  const { lines } = await amAfterRefusal(null, { refreshFn: async () => { throw new Error(msg); } });
  const line = lines.find((l) => l.includes('Token refresh failed for')) ?? '';
  assert.equal(line.slice(line.indexOf('": ') + 3), 'socket hang up ' + 'h'.repeat(ERROR_BODY_MAX - 15));
});

test('non-refresh: warmer + redeemer (300; the redeemer 80)', async () => {
  const msg = 'spawn claude ENOENT\n\u001b[2J' + 'y'.repeat(500);
  const r = readersOver(new Error(msg), { accessToken: AT, refreshToken: RT, credential: AT });
  const { out, kept } = await r.warm();
  const flat = 'spawn claude ENOENT ' + 'y'.repeat(500);
  assert.equal(kept, flat.slice(0, ERROR_BODY_MAX));
  assert.equal(out, `error: ${kept}`);
  assert.equal(await r.redeem(), `token refresh failed (${flat.slice(0, 80)})`);
});
