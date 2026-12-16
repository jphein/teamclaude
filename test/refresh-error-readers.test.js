import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';
import { refreshAccessToken, profileForCredentials } from '../src/oauth.js';
import { Warmer } from '../src/warmer.js';
import { ClaudeResetRedeemer } from '../src/claude-resets.js';
import { refreshFailureText, keepBody, ERROR_BODY_MAX } from '../src/safe-text.js';
import { setUpstreamProxy, resolveUpstreamProxy, resetUpstreamProxy } from '../src/upstream-proxy.js';

// Flow 81ec0088 (PR 193 xreview r2 #5): ensureTokenFresh cuts every token it
// holds from a refused refresh's kept RAW body before it caps. The other
// readers of a refresh error did not: they used err.message (the refresh token
// cut, then capped, so an echoed access token could be halved and kept) or
// err.oauthError (capped at 100, the same hazard). Each now goes through
// refreshFailureText (or, for the detail, a summary of the redacted body) with
// the tokens it knows. Every test plants tokens in the token endpoint's body
// and looks for any piece of them at the reader's sink.

test.beforeEach(() => setUpstreamProxy(resolveUpstreamProxy({ upstreamProxy: false }, {})));
test.afterEach(() => resetUpstreamProxy());

const RT = 'sk-ant-ort01-REFRESHsecretVALUEforReadersTest';
const AT = 'sk-ant-oat01-ACCESSsecretVALUEforReadersTest';
// Pieces no sink may hold: each token's distinguishing part, and the shared head.
const PIECES = ['sk-ant', 'REFRESHsec', 'ACCESSsec', 'forReaders'];
/** @param {string} text @param {string} where */
function clean(text, where) {
  for (const p of PIECES) assert.equal(String(text).includes(p), false, `${where} holds "${p}": ${String(text).slice(0, 160)}`);
}

// An access token straddling the 300-character cap of the endpoint's message,
// the refresh token echoed before it: the endpoint cuts the refresh token
// (shortening the text) and caps, which halves the access token.
const STRADDLE = `echo ${RT} ` + 'p'.repeat(270) + AT + ' tail';
// The refresh token's tail is the access token's head (overlapping occurrences).
const SHARED = 'sk-ant-oat01-SHAREDreaders';
const RT_OV = 'sk-ant-ort01-REFRESHsecretHEAD' + SHARED;
const AT_OV = SHARED + 'ACCESSsecretTAILforReaders';
const OVERLAP = `echo ${RT_OV}ACCESSsecretTAILforReaders end`;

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

test('helper: refreshFailureText cuts every token from the kept raw body before the cap; without one, from the message', async () => {
  const err = await refreshError(STRADDLE);
  assert.ok(err.message.includes('sk-ant-oat'), 'the endpoint\'s own message halves the access token (the hazard)');
  const text = refreshFailureText(err, [RT, AT]);
  clean(text, 'refreshFailureText');
  assert.ok(text.length <= ERROR_BODY_MAX);
  assert.match(text, /^Token refresh failed \(400\): echo \[redacted\] p+/);
  const ov = await refreshError(OVERLAP, RT_OV);
  assert.equal(refreshFailureText(ov, [RT_OV, AT_OV]), 'Token refresh failed (400): echo [redacted] end');
  // No kept body: cut from the message, bounded.
  assert.equal(refreshFailureText(new Error(`raw ${AT}\n${'z'.repeat(500)}`), [AT]).includes('ACCESSsec'), false);
  assert.ok(refreshFailureText(new Error('z'.repeat(5000)), []).length <= ERROR_BODY_MAX);
  // A kept body on a message without the "(status): " prefix still goes by the message.
  const odd = keepBody(new Error(`odd ${AT}`), `body ${AT}`);
  assert.equal(refreshFailureText(odd, [AT]), 'odd [redacted]');
});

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

test('profileForCredentials: the profile error (printed when an import fails) holds no piece of either token', async () => {
  for (const [what, body, rt, at] of /** @type {const} */ ([['straddle', STRADDLE, RT, AT], ['overlap', OVERLAP, RT_OV, AT_OV]])) {
    const { profile } = await profileAfterRefusedRefresh(body, rt, at);
    assert.match(profile.error, /token refresh failed: Token refresh failed \(400\):/, what);
    clean(profile.error, `profile.error (${what})`);
  }
  // The rejected branch too (invalid_grant), the token in its description.
  const rejected = JSON.stringify({ error: 'invalid_grant', error_description: `revoked ${RT} for ${AT}` });
  const { profile } = await profileAfterRefusedRefresh(rejected, RT, AT);
  assert.match(profile.error, /token refresh rejected: /);
  clean(profile.error, 'profile.error (rejected)');
});

test('ensureTokenFresh: the refresh_rejected detail (status, state file) is summarised from the redacted body: no halved access token', async () => {
  // oauthErrorSummary caps the description at 100: an access token at 90 would be halved by it.
  const body = JSON.stringify({ error: 'invalid_grant', error_description: 'd'.repeat(90) + AT });
  const ep = await endpoint(400, body);
  const was = console.error;
  console.error = () => {};
  try {
    const err = await refreshAccessToken(RT, ep.url).catch((e) => e);
    assert.ok(String(err.oauthError).includes('sk-ant-oat'), 'the endpoint\'s own oauthError halves the access token (the hazard)');
    const am = new AccountManager([{ name: 'a', type: 'oauth', accessToken: AT, refreshToken: RT, expiresAt: Date.now() - 1000 }], 0.98,
      { refreshFn: (/** @type {string} */ rt) => refreshAccessToken(rt, ep.url) });
    await am.ensureTokenFresh(0);
    const a = /** @type {any} */ (am.accounts[0]);
    assert.equal(a.errorReason?.code, 'refresh_rejected');
    assert.match(a.errorReason.detail, /invalid_grant: d+\[redacted\]/);
    clean(a.errorReason.detail, 'errorReason.detail');
    clean(JSON.stringify(am.getStatus()), 'status');
    clean(a._lastRefreshFailure?.reason ?? '', '_lastRefreshFailure.reason');
  } finally {
    console.error = was;
    ep.close();
  }
});

test('warmer: a refresh error kept in its status and returned holds no piece of either token and stays within the cap', async () => {
  for (const [what, body, rt, at] of /** @type {const} */ ([['straddle', STRADDLE, RT, AT], ['overlap', OVERLAP, RT_OV, AT_OV]])) {
    const err = await refreshError(body, rt);
    const account = { name: 'a', index: 0, type: 'oauth', status: 'active', accessToken: at, refreshToken: rt, credential: at };
    const am = /** @type {any} */ ({ accounts: [account], ensureTokenFresh: async () => { throw err; } });
    const w = new Warmer(am, { transport: 'direct', port: 1, log: () => {} });
    const out = await w.warmAccount(account);
    const kept = w.accountStatus.get('a')?.error ?? '';
    assert.match(out, /^error: Token refresh failed \(400\):/, what);
    clean(out, `warmAccount result (${what})`);
    clean(kept, `accountStatus error (${what})`);
    assert.ok(kept.length <= ERROR_BODY_MAX);
  }
});

test('claude-resets: a refresh error in the redeem read holds no piece of either token', async () => {
  for (const [what, body, rt, at] of /** @type {const} */ ([['straddle', STRADDLE, RT, AT], ['overlap', OVERLAP, RT_OV, AT_OV]])) {
    const err = await refreshError(body, rt);
    const account = { name: 'a', index: 0, type: 'oauth', status: 'active', accessToken: at, refreshToken: rt, credential: at };
    const am = /** @type {any} */ ({ accounts: [account], ensureTokenFresh: async () => { throw err; } });
    const r = new ClaudeResetRedeemer(am, { log: () => {} });
    const got = await /** @type {any} */ (r)._freshRead(account, Date.now() + 10_000);
    assert.match(got.error, /^token refresh failed \(Token refresh failed \(400\):/, what);
    clean(got.error, `_freshRead error (${what})`);
  }
});

// ── xreview r1 (Flow 81ec0088) ───────────────────────────────────────────────
// #1/#2: a token the endpoint echoes in an ENCODED form (its first character
// percent-escaped, or JSON-escaped as s) holds no literal copy for a cut to
// match; parsing or decoding makes it whole again. Such a body is withheld
// whole, and a decoded description is cut before its cap. #3: an accessToken
// that differs from the credential is cut too. #4: any other error comes out
// sanitised and capped (300; the redeemer 80).

const WITHHELD = 'body withheld: it carries a credential in an encoded form';
/** The token with its first character percent-escaped. @param {string} t */
const pct = (t) => '%' + t.charCodeAt(0).toString(16) + t.slice(1);
/** The token with its first character as a JSON \u escape, as it appears in a JSON body's text. @param {string} t */
const jsonEsc = (t) => '\\u00' + t.charCodeAt(0).toString(16) + t.slice(1);
/** A JSON body whose error_description is `before` + `token` spliced in as written (escaped forms stay escaped). */
function oauthBody(/** @type {string} */ before, /** @type {string} */ token, error = 'invalid_request') {
  return JSON.stringify({ error, error_description: before + 'TOKENHERE' }).replace('TOKENHERE', token);
}
// What no sink may hold of an encoded token: the head its escape leaves literal.
const ENC_PIECES = ['k-ant-oat', 'k-ant-ort'];
/** clean() and no head of an escaped token, in the text or any obvious decoding of it. @param {string} text @param {string} where */
function cleanEncoded(text, where) {
  const s = String(text);
  for (const view of [s, s.replace(/%([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))),
    s.replace(/\\u([0-9a-f]{4})/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))]) {
    clean(view, where);
    for (const p of ENC_PIECES) assert.equal(view.includes(p), false, `${where} holds "${p}": ${view.slice(0, 160)}`);
  }
}
// Bodies, each with the access token encoded; the *_CAP ones put it across the
// 300-character line ("Token refresh failed (400): " is 28) or the redeemer's 80.
const ENCODED = /** @type {const} */ ([
  ['percent', `echo ${pct(AT)} tail`],
  ['json', oauthBody('echo ', jsonEsc(AT))],
  ['percent at the cap', 'p'.repeat(259) + pct(AT) + ' tail'],
  ['json at the cap', oauthBody('p'.repeat(220), jsonEsc(AT))],
  ['percent at 80', 'p'.repeat(39) + pct(AT) + ' tail'],
  ['double-encoded', `echo %25${AT.charCodeAt(0).toString(16)}${AT.slice(1)}`],
  ['html', `echo &#${AT.charCodeAt(0)};${AT.slice(1)}`],
]);

test('r1 helper: an encoded token in the kept body withholds the body whole; a plain body is unchanged', async () => {
  for (const [what, body] of ENCODED) {
    const err = await refreshError(body);
    const text = refreshFailureText(err, [RT, AT]);
    assert.equal(text, `Token refresh failed (400): ${WITHHELD}`, what);
    cleanEncoded(text, `refreshFailureText (${what})`);
  }
  // The literal echo stays a cut, not a withholding.
  const plain = await refreshError(`echo ${AT} tail`);
  assert.equal(refreshFailureText(plain, [RT, AT]), 'Token refresh failed (400): echo [redacted] tail');
  // The refresh token itself, encoded, is withheld from the endpoint's own message too.
  const own = await refreshError(`echo ${pct(RT)} tail`);
  assert.equal(own.message, `Token refresh failed (400): ${WITHHELD}`);
  // A message with no kept body: withheld the same way.
  assert.equal(refreshFailureText(new Error(`boom ${pct(AT)}`), [AT]), 'error text withheld: it carries a credential in an encoded form');
});

test('r1 helper (#4): an error with no kept body is sanitised and capped at 300', () => {
  const msg = 'connect ECONNREFUSED\n\u001b[2J' + 'z'.repeat(500);
  const text = refreshFailureText(new Error(msg), [RT, AT]);
  assert.equal(text.length, ERROR_BODY_MAX);
  assert.equal(/[\r\n\u001b]/.test(text), false);
  assert.ok(text.startsWith('connect ECONNREFUSED zzz'), 'the escape sequence goes whole');
});

test('r1 profileForCredentials: an encoded token, in either branch, is withheld from the profile error', async () => {
  for (const [what, body] of ENCODED) {
    const { profile } = await profileAfterRefusedRefresh(body, RT, AT);
    assert.ok(profile.error.endsWith(`token refresh failed: Token refresh failed (400): ${WITHHELD}`), `${what}: ${profile.error}`);
    cleanEncoded(profile.error, `profile.error (${what})`);
  }
  const { profile } = await profileAfterRefusedRefresh(oauthBody('revoked ', jsonEsc(AT), 'invalid_grant'), RT, AT);
  assert.match(profile.error, /token refresh rejected: /);
  cleanEncoded(profile.error, 'profile.error (rejected, json)');
});

test('r1 profileForCredentials (#4): a refresh that fails without a body (a network error) is sanitised and capped at 300', async () => {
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

/** ensureTokenFresh with its refresh refused by `body`; the account, and what it logged. */
async function amAfterRefusal(/** @type {string} */ body, status = 400) {
  const ep = await endpoint(status, body);
  const was = console.error;
  /** @type {string[]} */
  const lines = [];
  console.error = (/** @type {any[]} */ ...a) => { lines.push(a.join(' ')); };
  try {
    const am = new AccountManager([{ name: 'a', type: 'oauth', accessToken: AT, refreshToken: RT, expiresAt: Date.now() - 1000 }], 0.98,
      { refreshFn: (/** @type {string} */ rt) => refreshAccessToken(rt, ep.url) });
    await am.ensureTokenFresh(0);
    return { am, a: /** @type {any} */ (am.accounts[0]), lines };
  } finally {
    console.error = was;
    ep.close();
  }
}

test('r1 ensureTokenFresh (#2): the refresh_rejected detail is cut from the DECODED description before its cap', async () => {
  // 90 d's then the access token JSON-escaped: parsed, it is whole at 90..; a cap at 100 first would keep its head.
  const { a, am, lines } = await amAfterRefusal(oauthBody('d'.repeat(90), jsonEsc(AT), 'invalid_grant'));
  assert.equal(a.errorReason?.code, 'refresh_rejected');
  assert.match(a.errorReason.detail, /invalid_grant: d{90}\[redacted\]\)$/);
  cleanEncoded(a.errorReason.detail, 'errorReason.detail (json)');
  cleanEncoded(JSON.stringify(am.getStatus()), 'status (json)');
  cleanEncoded(lines.join('\n'), 'console (json)');
  // Percent-escaped inside the description: still encoded once parsed, so withheld.
  const p = await amAfterRefusal(oauthBody('d'.repeat(90), pct(AT), 'invalid_grant'));
  assert.match(p.a.errorReason.detail, /invalid_grant: description withheld: it carries a credential in an encoded form\)$/);
  cleanEncoded(p.a.errorReason.detail, 'errorReason.detail (percent)');
  cleanEncoded(p.lines.join('\n'), 'console (percent)');
});

test('r1 ensureTokenFresh: the failure line and the kept reason withhold an encoded token', async () => {
  for (const [what, body] of ENCODED) {
    const { a, lines } = await amAfterRefusal(body);
    const line = lines.find((l) => l.includes('Token refresh failed for')) ?? '';
    assert.ok(line.endsWith(`Token refresh failed (400): ${WITHHELD}`), `${what}: ${line}`);
    cleanEncoded(line, `failure line (${what})`);
    cleanEncoded(JSON.stringify(a._lastRefreshFailure ?? {}), `_lastRefreshFailure (${what})`);
  }
});

test('r1 ensureTokenFresh (#4): a refresh that throws without a body is logged sanitised and capped at 300', async () => {
  const msg = 'socket hang up\n\u001b[2J' + 'h'.repeat(500);
  const was = console.error;
  /** @type {string[]} */
  const lines = [];
  console.error = (/** @type {any[]} */ ...a) => { lines.push(a.join(' ')); };
  try {
    const am = new AccountManager([{ name: 'a', type: 'oauth', accessToken: AT, refreshToken: RT, expiresAt: Date.now() - 1000 }], 0.98,
      { refreshFn: async () => { throw new Error(msg); } });
    await am.ensureTokenFresh(0);
  } finally { console.error = was; }
  const line = lines.find((l) => l.includes('Token refresh failed for')) ?? '';
  const said = line.slice(line.indexOf('": ') + 3);
  assert.equal(said, 'socket hang up ' + 'h'.repeat(ERROR_BODY_MAX - 15));
});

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

test('r1 warmer + redeemer: an encoded token is withheld from the status, the result and the redeem error', async () => {
  for (const [what, body] of ENCODED) {
    const r = readersOver(await refreshError(body), { accessToken: AT, refreshToken: RT, credential: AT });
    const { out, kept } = await r.warm();
    assert.equal(kept, `Token refresh failed (400): ${WITHHELD}`, what);
    assert.equal(out, `error: ${kept}`);
    const redeemed = await r.redeem();
    cleanEncoded(redeemed, `_freshRead error (${what})`);
    assert.equal(redeemed, `token refresh failed (${`Token refresh failed (400): ${WITHHELD}`.slice(0, 80)})`, what);
  }
});

test('r1 warmer + redeemer (#3): an accessToken that differs from the credential is cut too', async () => {
  const OTHER = 'sk-ant-oat01-CREDENTIALisANOTHERvalue';
  for (const [what, body] of /** @type {const} */ ([['literal', `echo ${AT} tail`], ['early', `${AT} tail`]])) {
    const r = readersOver(await refreshError(body), { accessToken: AT, refreshToken: RT, credential: OTHER });
    const { out, kept } = await r.warm();
    clean(out, `warmAccount result (${what})`);
    clean(kept, `accountStatus error (${what})`);
    clean(await r.redeem(), `_freshRead error (${what})`);
  }
});

test('r1 warmer + redeemer (#4): an error with no kept body is sanitised and capped (300; the redeemer 80)', async () => {
  const msg = 'spawn claude ENOENT\n\u001b[2J' + 'y'.repeat(500);
  const r = readersOver(new Error(msg), { accessToken: AT, refreshToken: RT, credential: AT });
  const { out, kept } = await r.warm();
  const flat = 'spawn claude ENOENT ' + 'y'.repeat(500);
  assert.equal(kept, flat.slice(0, ERROR_BODY_MAX));
  assert.equal(out, `error: ${kept}`);
  assert.equal(await r.redeem(), `token refresh failed (${flat.slice(0, 80)})`);
});
