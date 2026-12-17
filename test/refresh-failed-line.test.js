import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';
import { refreshAccessToken } from '../src/oauth.js';
import { refreshCodexToken } from '../src/codex-auth.js';
import { refreshBodySummary, withoutSecrets, keepBody, keptBody, ERROR_BODY_MAX } from '../src/safe-text.js';
import util from 'node:util';

// Flow 28aa7826: a refused refresh's error message carried the token endpoint's
// WHOLE body, and ensureTokenFresh logged it. A body that echoes the refresh
// token that was sent, runs to many lines, or to kilobytes reached the journal
// (and _lastRefreshFailure, which the client's error and status read) as it
// came. The message now carries the body with the sent token cut out, on one
// line, at most ERROR_BODY_MAX characters; the parsed fields still read it all.

const AT = 'sk-ant-oat01-ACCESSsecretVALUE0123456789abcdef';
const RT = 'sk-ant-ort01-REFRESHsecretVALUE0123456789abcdef';
// The endpoint echoes the token, the access token too, breaks the line, then pads.
const BODY = JSON.stringify({ error: 'invalid_request', error_description: `bad refresh_token ${RT}` }) + `\nforged line ${AT}\n` + 'x'.repeat(10 * 1024);
// The message is "<prefix> (<status>): " + the bounded body.
const PREFIX_MAX = 'Codex token refresh failed (400): '.length;

/** A token endpoint on loopback answering every POST with `status` and `body` as is. */
async function endpoint(/** @type {number} */ status, /** @type {string} */ body) {
  const srv = http.createServer((req, res) => {
    req.resume();
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(body);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', () => r(undefined)));
  const { port } = /** @type {import('node:net').AddressInfo} */ (srv.address());
  return { srv, url: `http://127.0.0.1:${port}/v1/oauth/token` };
}

/** @param {string} text @param {string} what */
function clean(text, what) {
  assert.equal(text.includes(RT), false, `${what}: refresh token text`);
  assert.equal(text.includes('REFRESHsecret'), false, `${what}: part of the refresh token`);
  assert.equal(/[\r\n]/.test(text), false, `${what}: a line break`);
}

// Flow 81ec0088 xreview r2: the body goes through an allowlist (refreshBodySummary):
// a body that is not one JSON OAuth error is only counted; one that is shows its
// code and its description with the secrets cut and long token-like runs masked.
test('refreshBodySummary: a body that is not JSON is only counted; a JSON one shows its code and cut description', () => {
  assert.equal(ERROR_BODY_MAX, 300);
  const out = refreshBodySummary(BODY, [RT]);
  assert.equal(out, `(${Buffer.byteLength(BODY)} bytes, not shown)`);
  clean(out, 'refreshBodySummary');
  const json = JSON.stringify({ error: 'invalid_request', error_description: `bad refresh_token ${RT}` });
  assert.equal(refreshBodySummary(json, [RT]), 'error invalid_request: bad refresh_token [redacted]');
  assert.equal(withoutSecrets(`a ${RT} b ${AT}`, [RT, AT, '', null]), 'a [redacted] b [redacted]');
});

test('the refusal message carries the endpoint\'s body bounded, with the sent refresh token cut out', async () => {
  const ep = await endpoint(400, BODY);
  try {
    const err = await refreshAccessToken(RT, ep.url).catch((e) => e);
    assert.equal(err.status, 400);
    clean(err.message, 'err.message');
    assert.ok(err.message.length <= PREFIX_MAX + ERROR_BODY_MAX, `err.message is ${err.message.length} long`);
    assert.match(err.message, /^Token refresh failed \(400\): \(\d+ bytes, not shown\)$/);
    // The parsed fields still read the whole body (unchanged).
    assert.equal(err.grantRefused, false);
  } finally {
    ep.srv.close();
  }
});

test('the Codex refresh\'s message is bounded the same way', async () => {
  const ep = await endpoint(400, BODY);
  try {
    const err = await refreshCodexToken(RT, ep.url).catch((e) => e);
    clean(err.message, 'codex err.message');
    assert.ok(err.message.length <= PREFIX_MAX + ERROR_BODY_MAX);
  } finally {
    ep.srv.close();
  }
});

test('the journal line, _lastRefreshFailure.reason and status hold no token text and stay within the cap', async () => {
  const ep = await endpoint(400, BODY);
  /** @type {string[]} */
  const journal = [];
  const was = console.error;
  console.error = (/** @type {any[]} */ ...a) => { journal.push(a.join(' ')); };
  try {
    const am = new AccountManager([{ name: 'a', type: 'oauth', accessToken: AT, refreshToken: RT, expiresAt: Date.now() - 1000 }], 0.98,
      { refreshFn: (/** @type {string} */ rt) => refreshAccessToken(rt, ep.url) });
    await am.ensureTokenFresh(0);
    const failedLine = journal.find((l) => l.includes('Token refresh failed for "a"'));
    assert.ok(failedLine, 'the journal line was written');
    for (const line of journal) {
      clean(line, 'journal');
      assert.equal(line.includes(AT), false, 'journal: access token');
    }
    assert.ok(failedLine.length <= '[TeamClaude] Token refresh failed for "a": '.length + ERROR_BODY_MAX);
    const reason = am.accounts[0]._lastRefreshFailure?.reason;
    assert.ok(typeof reason === 'string' && reason.length > 0, 'a failure was recorded');
    clean(reason, '_lastRefreshFailure.reason');
    assert.equal(reason.includes(AT), false, 'reason: access token (the manager also cuts the credential)');
    assert.ok(reason.length <= ERROR_BODY_MAX);
    const status = JSON.stringify(am.getStatus());
    clean(status, 'status');
    assert.equal(status.includes(AT), false);
  } finally {
    console.error = was;
    ep.srv.close();
  }
});

test('a refresh function that does not bound its own message is bounded by the manager', async () => {
  /** @type {string[]} */
  const journal = [];
  const was = console.error;
  console.error = (/** @type {any[]} */ ...a) => { journal.push(a.join(' ')); };
  try {
    const am = new AccountManager([{ name: 'a', type: 'oauth', accessToken: AT, refreshToken: RT, expiresAt: Date.now() - 1000 }], 0.98,
      { refreshFn: async () => { const e = /** @type {any} */ (new Error(`raw ${RT}\n${AT}\n${'z'.repeat(5000)}`)); e.status = 503; throw e; } });
    await am.ensureTokenFresh(0);
    const reason = am.accounts[0]._lastRefreshFailure?.reason ?? '';
    clean(reason, 'reason');
    assert.equal(reason.includes(AT), false);
    assert.ok(reason.length <= ERROR_BODY_MAX);
    for (const line of journal) { clean(line, 'journal'); assert.equal(line.includes(AT), false); }
  } finally {
    console.error = was;
  }
});

// ── xreview r1 (gpt-6.1-sol, on 1eee131) ─────────────────────────────────────

test('r1 #1: an access token the endpoint cap would halve is still cut whole: no fragment in the journal or the reason', async () => {
  // The reviewer's counterexample: three whole ATs, padding to 290, then an AT straddling character 300.
  const body = AT.repeat(3) + 'x'.repeat(290 - 3 * AT.length) + AT;
  assert.ok(body.length > ERROR_BODY_MAX && body.indexOf(AT, 290) === 290);
  const ep = await endpoint(400, body);
  /** @type {string[]} */
  const journal = [];
  const was = console.error;
  console.error = (/** @type {any[]} */ ...a) => { journal.push(a.join(' ')); };
  try {
    // Not JSON: the endpoint's own message counts the body and shows none of it (r2) ...
    const err = await refreshAccessToken(RT, ep.url).catch((e) => e);
    assert.equal(err.message, `Token refresh failed (400): (${body.length} bytes, not shown)`);
    // ... but its raw body is kept beside the error (keptBody), not on it.
    assert.equal(keptBody(err), body);
    assert.equal(JSON.stringify({ ...err }).includes(AT.slice(0, 4)), false);

    const am = new AccountManager([{ name: 'a', type: 'oauth', accessToken: AT, refreshToken: RT, expiresAt: Date.now() - 1000 }], 0.98,
      { refreshFn: (/** @type {string} */ rt) => refreshAccessToken(rt, ep.url) });
    await am.ensureTokenFresh(0);
    const reason = am.accounts[0]._lastRefreshFailure?.reason ?? '';
    assert.equal(reason, `Token refresh failed (400): (${body.length} bytes, not shown)`);
    const fragment = AT.slice(0, 4); // 'sk-a': any piece of the AT's head
    assert.equal(reason.includes(fragment), false, 'reason');
    const lines = journal.filter((l) => l.includes('Token refresh failed for "a"'));
    assert.equal(lines.length, 1);
    for (const line of journal) assert.equal(line.includes(fragment), false, `journal: ${line.slice(0, 80)}`);
    assert.ok(reason.length <= ERROR_BODY_MAX);
  } finally {
    console.error = was;
    ep.srv.close();
  }
});

test('r1 #1: the Codex refresh keeps its raw body the same way', async () => {
  const body = `${RT} ${'q'.repeat(400)}`;
  const ep = await endpoint(400, body);
  try {
    const err = await refreshCodexToken(RT, ep.url).catch((e) => e);
    assert.equal(keptBody(err), body, 'raw and uncapped, for the manager to cut');
    clean(err.message, 'codex err.message');
  } finally {
    ep.srv.close();
  }
});

test('r1 #2: overlapping secrets are cut as the union of their spans', () => {
  assert.equal(withoutSecrets('abcdefghi', ['abcdef', 'defghi']), '[redacted]');
  assert.equal(withoutSecrets('xxabcdefghiyy', ['defghi', 'abcdef']), 'xx[redacted]yy');
  // Nested, repeated, touching and none: as before.
  // 'b' lies inside each 'abc': the union is the whole 'abc' (as the old longest-first pass gave too).
  assert.equal(withoutSecrets('a abc b abc', ['abc', 'b']), 'a [redacted] [redacted] [redacted]');
  assert.equal(withoutSecrets('abcabc', ['abc']), '[redacted][redacted]');
  assert.equal(withoutSecrets('aaaa', ['aa']), '[redacted]');
  assert.equal(withoutSecrets('nothing here', ['zz', '', null, undefined]), 'nothing here');
  assert.equal(withoutSecrets('x', []), 'x');
  assert.equal(withoutSecrets(`t ${RT}${AT} u`, [AT, RT]), 't [redacted][redacted] u');
});

test('r1 #3: the parsed fields read the whole body: decisive fields past character 300 still count', async () => {
  const pad = 'p'.repeat(400);
  const cases = [
    { body: { pad, error: 'invalid_grant', error_description: 'Refresh token expired' }, oauthError: 'invalid_grant: Refresh token expired', grantRefused: true, hold: undefined },
    { body: { pad, error: 'access_denied', error_description: 'account_on_hold', error_uri: 'https://claude.ai/restricted' }, oauthError: 'access_denied: account_on_hold', grantRefused: false, hold: { link: 'https://claude.ai/restricted', grant: 'access_denied' } },
    { body: { pad, error: 'invalid_grant', error_description: 'account_on_hold' }, oauthError: 'invalid_grant: account_on_hold', grantRefused: true, hold: { link: 'https://claude.ai/restricted', grant: 'invalid_grant' } },
  ];
  for (const c of cases) {
    const text = JSON.stringify(c.body);
    assert.ok(text.indexOf('"error"') > ERROR_BODY_MAX, 'the decisive field is past the cap');
    const ep = await endpoint(400, text);
    try {
      const err = await refreshAccessToken(RT, ep.url).catch((e) => e);
      assert.equal(err.message.includes('"error"'), false, 'the capped message does not reach the field');
      assert.equal(err.oauthError, c.oauthError);
      assert.equal(err.grantRefused, c.grantRefused);
      assert.deepEqual(err.accountOnHold, c.hold);
    } finally {
      ep.srv.close();
    }
  }
});

// ── xreview r2 (gpt-6.1-sol, on 7bdd849) ─────────────────────────────────────

// Real-length tokens whose occurrences overlap in the body: the refresh token's
// tail is the access token's head ('abcdefghi' with 'abcdef' and 'defghi').
const SHARED = 'sk-ant-oat01-SHAREDoverlap0123456789';
const RT_OV = 'sk-ant-ort01-REFRESHhead0123456789' + SHARED;
const AT_OV = SHARED + 'ACCESStail9876543210abcdef';
// The body holds RT_OV followed by the rest of AT_OV, then padding, then a
// marker only the raw body (past every cap) holds.
const BODY_OV = '{"error":"invalid_request","error_description":"echo ' + RT_OV + 'ACCESStail9876543210abcdef end"}' + ' pad'.repeat(200) + ' TAILMARKERrawOnly';
// The same echo as a body that is only JSON: the allowlist reads its description (r2).
const BODY_OV_JSON = '{"error":"invalid_request","error_description":"echo ' + RT_OV + 'ACCESStail9876543210abcdef end"}';

test('r2 #1: a refresh token and an access token that overlap in the body are cut as one span, endpoint to manager', async () => {
  assert.ok(BODY_OV_JSON.includes(RT_OV) && BODY_OV_JSON.includes(AT_OV) && BODY_OV_JSON.indexOf(AT_OV) < BODY_OV_JSON.indexOf(RT_OV) + RT_OV.length, 'the two overlap');
  const ep = await endpoint(400, BODY_OV_JSON);
  /** @type {string[]} */
  const journal = [];
  const was = console.error;
  console.error = (/** @type {any[]} */ ...a) => { journal.push(a.join(' ')); };
  try {
    const am = new AccountManager([{ name: 'a', type: 'oauth', accessToken: AT_OV, refreshToken: RT_OV, expiresAt: Date.now() - 1000 }], 0.98,
      { refreshFn: (/** @type {string} */ rt) => refreshAccessToken(rt, ep.url) });
    await am.ensureTokenFresh(0);
    const reason = am.accounts[0]._lastRefreshFailure?.reason ?? '';
    assert.equal(reason, 'Token refresh failed (400): error invalid_request: echo [redacted] end');
    const lines = journal.filter((l) => l.includes('Token refresh failed for "a"'));
    assert.equal(lines.length, 1);
    for (const piece of ['sk-ant', 'REFRESHhead', 'SHAREDoverlap', 'ACCESStail']) {
      assert.equal(reason.includes(piece), false, `reason holds ${piece}`);
      for (const line of journal) assert.equal(line.includes(piece), false, `journal holds ${piece}`);
    }
    assert.ok(reason.length <= ERROR_BODY_MAX);
  } finally {
    console.error = was;
    ep.srv.close();
  }
});

test('r2 #2: the raw body is kept off the error: no serializer, property walk or inspect reaches it', async () => {
  const ep = await endpoint(400, BODY_OV);
  try {
    const err = await refreshAccessToken(RT_OV, ep.url).catch((e) => e);
    // Positive control: the body is there, beside the error.
    assert.ok(keptBody(err)?.includes('TAILMARKERrawOnly'));
    assert.equal(keptBody(new Error('other')), undefined);
    assert.equal(keptBody(null), undefined);
    // Nothing that walks the error finds it.
    assert.equal(JSON.stringify(err, ['bodyText']), '{}');
    assert.equal(JSON.stringify(err).includes('TAILMARKER'), false);
    const names = Object.getOwnPropertyNames(err);
    assert.equal(names.includes('bodyText'), false);
    for (const n of names) assert.equal(String(/** @type {any} */ (err)[n]).includes('TAILMARKER'), false, `own property ${n}`);
    assert.equal(Object.getOwnPropertySymbols(err).length, 0);
    assert.equal(util.inspect(err, { showHidden: true, depth: 5 }).includes('TAILMARKER'), false);
    // keepBody ignores what it cannot key on.
    assert.equal(keepBody(/** @type {any} */ (null), 'x'), null);
  } finally {
    ep.srv.close();
  }
});
