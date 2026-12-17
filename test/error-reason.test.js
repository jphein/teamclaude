import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { unavailableLine } from '../src/status-renderer.js';
import http from 'node:http';
import { oauthErrorSummary, refreshAccessToken } from '../src/oauth.js';
import { keepBody } from '../src/safe-text.js';

// A bare `error` told a status reader nothing it could act on: the reason went
// to the server log only. Each way into 'error' now leaves its reason on the
// account, and status carries it while, and only while, the account is in it.

const paint = new Proxy({}, { get: () => (v => String(v)) });

function expiring(over = {}) {
  return { name: 'a', type: 'oauth', accessToken: 'at-secret-value', refreshToken: 'rt-secret-value', expiresAt: Date.now() - 1000, ...over };
}

function rejected(status) {
  const e = /** @type {Error & { status?: number }} */ (new Error(`Token refresh failed (${status}): {"error":"invalid_grant"}`));
  e.status = status;
  return e;
}

test('a rejected refresh token reports its code, status, time and remedy', async () => {
  const before = Date.now();
  const am = new AccountManager([expiring()], 0.98, { refreshFn: async () => { throw rejected(400); } });
  await am.ensureTokenFresh(0);
  const row = am.getStatus().accounts[0];
  assert.equal(row.status, 'error');
  assert.equal(row.errorReason.code, 'refresh_rejected');
  // Its message's body part, read through the allowlist (Flow 81ec0088 xreview r2).
  assert.match(row.errorReason.detail, /\(400 invalid_grant\)/);
  assert.ok(row.errorReason.since >= before);
  assert.equal(row.errorReason.remedy, 'teamclaude login');
  assert.doesNotMatch(row.errorReason.detail, /[{}"]/, 'no upstream body in status');
  assert.doesNotMatch(JSON.stringify(row.errorReason), /secret-value/, 'no token in status');
});

test('a 401 on a token with nothing to refresh reports credential_rejected', () => {
  const am = new AccountManager([expiring({ refreshToken: undefined, expiresAt: Date.now() + 3600_000 })], 0.98);
  am.markCredentialRejected(0, 'upstream rejected its token (401) and it has no refresh token');
  const row = am.getStatus().accounts[0];
  assert.equal(row.errorReason.code, 'credential_rejected');
  assert.equal(row.errorReason.detail, 'upstream rejected its token (401) and it has no refresh token');
});

test('a Codex account is told to sign in with --codex', () => {
  const am = new AccountManager([expiring({ provider: 'codex', accountId: 'acct', refreshToken: undefined, expiresAt: Date.now() + 3600_000 })], 0.98);
  am.markCredentialRejected(0, 'upstream rejected its token (401) and it has no refresh token');
  assert.equal(am.getStatus().accounts[0].errorReason.remedy, 'teamclaude login --codex');
});

test('the reason leaves status once the account is back', async () => {
  const am = new AccountManager([expiring()], 0.98, { refreshFn: async () => { throw rejected(401); } });
  await am.ensureTokenFresh(0);
  am.updateAccountTokens(0, { accessToken: 'at2', refreshToken: 'rt2', expiresAt: Date.now() + 3600_000 });
  const row = am.getStatus().accounts[0];
  assert.equal(row.status, 'active');
  assert.equal(row.errorReason, null);
});

test('a transient refresh failure leaves no reason behind', async () => {
  const am = new AccountManager([expiring()], 0.98, { refreshFn: async () => { throw rejected(503); } });
  await am.ensureTokenFresh(0);
  assert.equal(am.getStatus().accounts[0].errorReason, null);
});

test('status prints the reason and the command instead of "see logs"', async () => {
  const am = new AccountManager([expiring()], 0.98, { refreshFn: async () => { throw rejected(400); } });
  await am.ensureTokenFresh(0);
  const line = unavailableLine(am.getStatus().accounts[0], paint);
  assert.match(line ?? '', /needs a re-login: upstream rejected its refresh token \(400 invalid_grant\) — run: teamclaude login/);
  assert.doesNotMatch(line ?? '', /see logs/);
});

// #629: the endpoint's own reason, and the last refresh that worked, tell an
// expired token from one revoked or rotated by another client.
test('the token endpoint reason is kept beside a rejected refresh token, bounded', async () => {
  assert.equal(oauthErrorSummary('{"error":"invalid_grant","error_description":"Refresh token expired"}'), 'invalid_grant: Refresh token expired');
  assert.equal(oauthErrorSummary('{"error":"invalid_grant"}'), 'invalid_grant');
  assert.equal(oauthErrorSummary('not json'), undefined);
  assert.equal(oauthErrorSummary('{"error":"<script>"}'), 'other', 'a code that is not a known one is "other" (Flow 81ec0088 r3)');
  assert.ok(oauthErrorSummary(`{"error":"invalid_grant","error_description":"${'x'.repeat(500)}"}`).length < 130);

  // The body kept for the error, as refreshAccessToken keeps it; an oauthError
  // on the error (another producer's text) is never shown (Flow 81ec0088 r2).
  const err = keepBody(rejected(400), '{"error":"invalid_grant","error_description":"Refresh token expired"}');
  /** @type {any} */ (err).oauthError = 'invalid_grant: SHOULD-NOT-BE-SHOWN';
  const am = new AccountManager([expiring()], 0.98, { refreshFn: async () => { throw err; } });
  await am.ensureTokenFresh(0);
  const row = am.getStatus().accounts[0];
  assert.equal(row.errorReason.detail, 'upstream rejected its refresh token (400 invalid_grant: Refresh token expired)');
  assert.equal(row.lastRefreshAt, null, 'no refresh has worked in this process');
  assert.doesNotMatch(unavailableLine(row, paint) ?? '', /last good refresh/);
});

// The same reason nested as an Anthropic API error (oauth.js oauthErrorOf):
// the code from error.type, the description from error_description, inside or
// beside it, else the nested message. Bounded and shape-checked the same way.
test('the token endpoint reason nested as an Anthropic API error is kept too', () => {
  assert.equal(oauthErrorSummary('{"type":"error","error":{"type":"invalid_grant","message":"Refresh token expired"}}'), 'invalid_grant: Refresh token expired');
  assert.equal(oauthErrorSummary('{"type":"error","error":{"type":"invalid_grant","error_description":"Refresh token expired","message":"other"}}'), 'invalid_grant: Refresh token expired');
  assert.equal(oauthErrorSummary('{"type":"error","error":{"type":"invalid_grant"},"error_description":"Refresh token expired"}'), 'invalid_grant: Refresh token expired');
  assert.equal(oauthErrorSummary('{"type":"error","error":{"type":"invalid_grant","error_description":"inside"},"error_description":"beside"}'), 'invalid_grant: inside', 'inside wins');
  assert.equal(oauthErrorSummary('{"type":"error","error":{"type":"invalid_grant"}}'), 'invalid_grant');
  assert.equal(oauthErrorSummary('{"type":"error","error":{"type":"<script>"}}'), 'other', 'a code that is not a known one is "other"');
  assert.equal(oauthErrorSummary('{"type":"error","error":{"message":"no type"}}'), undefined);
  assert.ok(oauthErrorSummary(`{"type":"error","error":{"type":"invalid_grant","message":"${'x'.repeat(500)}"}}`).length < 130);
});

test('status names the last good refresh beside a rejected refresh token', async () => {
  let calls = 0;
  const am = new AccountManager([expiring()], 0.98, {
    refreshFn: async () => {
      if (calls++ === 0) return { accessToken: 'at2', refreshToken: 'rt2', expiresAt: Date.now() - 1000 };
      throw rejected(400);
    },
  });
  await am.ensureTokenFresh(0);
  const okAt = am.getStatus().accounts[0].lastRefreshAt;
  assert.ok(Number.isFinite(okAt), 'a working refresh is recorded');
  await am.ensureTokenFresh(0);
  const row = am.getStatus().accounts[0];
  assert.equal(row.status, 'error');
  assert.equal(row.lastRefreshAt, okAt, 'the rejection does not move it');
  assert.match(unavailableLine(row, paint) ?? '', /needs a re-login: upstream rejected its refresh token \(400 invalid_grant\); last good refresh \S+ ago — run: teamclaude login/);
});

// Fork addition to the e5f9eb5 port: the token endpoint's refusal reaches the
// error refreshAccessToken throws, bounded, and a body that is not an OAuth
// error adds nothing (so the end to end path is covered, not only the helper).
test('refreshAccessToken carries the token endpoint\'s OAuth reason on its error', async () => {
  for (const [body, want] of [
    ['{"error":"invalid_grant","error_description":"Refresh token expired"}', 'invalid_grant: Refresh token expired'],
    ['{"type":"error","error":{"type":"invalid_grant","message":"Refresh token not found"}}', 'invalid_grant: Refresh token not found'],
    ['<html><body>Access denied</body></html>', undefined],
  ]) {
    const srv = http.createServer((_req, res) => { res.writeHead(400, { 'content-type': 'application/json' }); res.end(body); });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    try {
      const err = await refreshAccessToken('rt', `http://127.0.0.1:${/** @type {any} */ (srv.address()).port}/token`).catch((e) => e);
      assert.equal(err.status, 400);
      assert.equal(err.oauthError, want);
    } finally {
      srv.close();
    }
  }
});

// A restart started every account 'active', so a revoked token went back into
// rotation and took a 401 on the first request routed to it. The rejection is
// kept in the state file against the token it was about, never the token itself.
const restart = (am, entry) => {
  const restarted = new AccountManager([entry], 0.98);
  restarted.restoreQuotaState(JSON.parse(JSON.stringify(am.exportQuotaState())));
  return restarted;
};

test('a token rejected before a restart is still rejected after it', () => {
  const entry = expiring({ refreshToken: undefined, expiresAt: Date.now() + 3600_000 });
  const am = new AccountManager([{ ...entry }], 0.98);
  am.markCredentialRejected(0, 'upstream rejected its token (401) and it has no refresh token');
  const { since } = am.getStatus().accounts[0].errorReason;
  assert.doesNotMatch(JSON.stringify(am.exportQuotaState()), /secret-value/, 'no token in the state file');

  const row = restart(am, { ...entry }).getStatus().accounts[0];
  assert.equal(row.status, 'error');
  assert.equal(row.errorReason.code, 'credential_rejected');
  assert.equal(row.errorReason.since, since);
  assert.equal(row.errorReason.remedy, am.getStatus().accounts[0].errorReason.remedy);
});

test('a rejected refresh token is still rejected after a restart', async () => {
  const am = new AccountManager([expiring()], 0.98, { refreshFn: async () => { throw rejected(400); } });
  await am.ensureTokenFresh(0);
  const row = restart(am, expiring()).getStatus().accounts[0];
  assert.equal(row.status, 'error');
  assert.equal(row.errorReason.code, 'refresh_rejected');
});

test('a new token signed in while the proxy was down clears the saved rejection', () => {
  const entry = expiring({ refreshToken: undefined, expiresAt: Date.now() + 3600_000 });
  const am = new AccountManager([{ ...entry }], 0.98);
  am.markCredentialRejected(0, 'upstream rejected its token (401) and it has no refresh token');
  const row = restart(am, { ...entry, accessToken: 'at-new-value' }).getStatus().accounts[0];
  assert.equal(row.status, 'active');
  assert.equal(row.errorReason, null);
});


// Fork addition to the 311c21d port: the restored rejection re-arms the
// dead-token guard, so the refresh token upstream refused is not sent again
// after the restart (the perturbation that removed the re-arm stayed green).
test('after a restart the rejected refresh token is not sent again', async () => {
  const am = new AccountManager([expiring()], 0.98, { refreshFn: async () => { throw rejected(400); } });
  await am.ensureTokenFresh(0);
  let sent = 0;
  const restarted = new AccountManager([expiring()], 0.98, { refreshFn: async () => { sent++; throw rejected(400); } });
  restarted.restoreQuotaState(JSON.parse(JSON.stringify(am.exportQuotaState())));
  await restarted.ensureTokenFresh(0).catch(() => {});
  await restarted.ensureTokenFresh(0, true).catch(() => {});
  assert.equal(sent, 0, 'the dead refresh token is not re-sent');
});

// xreview PR 179 r1: upstream's description of a refusal becomes the detail
// status shows and the state file keeps; a description that echoes the token
// sent must not carry it there.
test('a refusal description that echoes the sent tokens is redacted in status and the state file', async () => {
  const entry = expiring();
  const refresh = entry.refreshToken;
  const access = entry.accessToken;
  const echo = keepBody(Object.assign(rejected(400), { grantRefused: true }),
    JSON.stringify({ error: 'invalid_grant', error_description: `token ${refresh} (access ${access}) is not valid` }));
  const am = new AccountManager([{ ...entry }], 0.98, { refreshFn: async () => { throw echo; } });
  await am.ensureTokenFresh(0).catch(() => {});
  const shown = JSON.stringify(am.getStatus().accounts[0].errorReason);
  const saved = JSON.stringify(am.exportQuotaState());
  for (const s of [shown, saved]) {
    assert.ok(!s.includes(refresh), 'no refresh token');
    assert.ok(!s.includes(access), 'no access token');
  }
  assert.match(shown, /\[redacted\]/);
  const restarted = restart(am, { ...entry }).getStatus().accounts[0];
  assert.ok(!JSON.stringify(restarted.errorReason).includes(refresh));
});

test('a saved detail that still holds the token (a state file from before redaction) is redacted on restore', async () => {
  const am = new AccountManager([expiring()], 0.98, { refreshFn: async () => { throw rejected(400); } });
  await am.ensureTokenFresh(0);
  const state = JSON.parse(JSON.stringify(am.exportQuotaState()));
  const row = state.find((r) => r.rejected) ?? state.accounts?.find((r) => r.rejected);
  assert.ok(row, 'a saved rejection');
  row.rejected.detail = 'invalid_grant: rt-secret-value was refused';
  const restarted = new AccountManager([expiring()], 0.98);
  restarted.restoreQuotaState(state);
  const shown = JSON.stringify(restarted.getStatus().accounts[0].errorReason);
  assert.equal(restarted.getStatus().accounts[0].errorReason.code, 'refresh_rejected');
  assert.ok(!shown.includes('rt-secret-value'), 'no refresh token in the restored detail');
});

// xreview PR 179 r2: every non-empty secret is cut whatever its length, and
// in one pass, so a secret that contains the other is not left half shown.
for (const [label, refresh, access] of [
  ['short tokens', 'rt1', 'at1'],
  ['the access token contains the refresh token', 'abcdefgh', 'prefixabcdefghsuffix'],
  ['the refresh token contains the access token', 'prefixabcdefghsuffix', 'abcdefgh'],
  ['the access token starts with the refresh token', 'abcdefgh', 'abcdefghsuffix'],
]) {
  test(`a refusal description is redacted when ${label}`, async () => {
    const entry = expiring({ refreshToken: refresh, accessToken: access });
    const echo = keepBody(Object.assign(rejected(400), { grantRefused: true }),
      JSON.stringify({ error: 'invalid_grant', error_description: `${refresh} / ${access}` }));
    const am = new AccountManager([{ ...entry }], 0.98, { refreshFn: async () => { throw echo; } });
    await am.ensureTokenFresh(0).catch(() => {});
    const detail = am.getStatus().accounts[0].errorReason.detail;
    for (const s of [refresh, access, 'prefix', 'suffix']) assert.ok(!detail.includes(s), `${s} not in ${detail}`);
    assert.match(detail, /\[redacted\] \/ \[redacted\]/);
  });
}
