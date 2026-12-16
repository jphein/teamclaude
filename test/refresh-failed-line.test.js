import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';
import { refreshAccessToken } from '../src/oauth.js';
import { refreshCodexToken } from '../src/codex-auth.js';
import { boundedBody, withoutSecrets, ERROR_BODY_MAX } from '../src/safe-text.js';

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

test('boundedBody cuts the secrets before the cap, then makes one bounded line', () => {
  assert.equal(ERROR_BODY_MAX, 300);
  const out = boundedBody(BODY, [RT]);
  assert.ok(out.length <= ERROR_BODY_MAX);
  clean(out, 'boundedBody');
  assert.match(out, /\[redacted\]/);
  // A token that straddles the cap is cut whole, never left half shown.
  const straddle = 'y'.repeat(ERROR_BODY_MAX - 10) + RT;
  assert.equal(boundedBody(straddle, [RT]).includes('REFRESHsec'.slice(0, 5)), false);
  assert.equal(withoutSecrets(`a ${RT} b ${AT}`, [RT, AT, '', null]), 'a [redacted] b [redacted]');
});

test('the refusal message carries the endpoint\'s body bounded, with the sent refresh token cut out', async () => {
  const ep = await endpoint(400, BODY);
  try {
    const err = await refreshAccessToken(RT, ep.url).catch((e) => e);
    assert.equal(err.status, 400);
    clean(err.message, 'err.message');
    assert.ok(err.message.length <= PREFIX_MAX + ERROR_BODY_MAX, `err.message is ${err.message.length} long`);
    assert.match(err.message, /^Token refresh failed \(400\): \{"error":"invalid_request","error_description":"bad refresh_token \[redacted\]"\}/);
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
