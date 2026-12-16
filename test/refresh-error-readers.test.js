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
