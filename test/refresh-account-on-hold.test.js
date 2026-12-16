import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountManager } from '../src/account-manager.js';
import { refreshAccessToken, isRefreshRejection } from '../src/oauth.js';
import { unavailableLine, holdLine, renderStatus } from '../src/status-renderer.js';
import { problems } from '../src/dashboard.js';
import { anthropicLink, holdAppealUrl, knownHold, holdText, appealLinkWithout, DEFAULT_APPEAL_URL } from '../src/account-refusal.js';
import { exhaustedMessage } from '../src/server.js';
import { createToolSet } from '../src/mcp-tools.js';
import { readFileSync } from 'node:fs';

// Upstream ef77a3c (#614), adapted for the fork (W3c): a refresh refused because
// the account is on hold is NAMED as a hold: status, the dashboard, MCP
// get_status and the client's error say "on hold" with the appeal link, not
// "needs a re-login". What becomes of the token is unchanged (Sen 2026-12-15
// 09:09): under invalid_grant it is taken for dead, as every invalid_grant is;
// under access_denied it is kept and its renewal paused, as for any 4xx that
// does not refuse the grant. The hold sits beside errorReason (`hold`), so
// errorReason.code means what it did for its readers.
//
// Every refresh here goes through the real refreshAccessToken against a token
// endpoint on loopback: the hold is read from the body the endpoint answers.

const paint = new Proxy({}, { get: () => (/** @type {unknown} */ v) => String(v) });
const HOLD = { error: 'invalid_grant', error_description: 'account_on_hold', error_uri: 'https://claude.ai/restricted' };
const DENIED = { ...HOLD, error: 'access_denied' };
const HOLD_TEXT = "Your account is on hold and can't use Claude Code. View details or appeal: https://claude.ai/restricted";

/** A token endpoint on loopback answering every POST with `status` and `body`; counts the calls. */
async function tokenServer(/** @type {number} */ status, /** @type {any} */ body) {
  const seen = { calls: 0 };
  const srv = http.createServer((req, res) => {
    seen.calls++;
    req.resume();
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', () => r(undefined)));
  const { port } = /** @type {import('node:net').AddressInfo} */ (srv.address());
  return { srv, seen, endpoint: `http://127.0.0.1:${port}/v1/oauth/token` };
}

/** The error refreshAccessToken throws for an answer. */
async function refreshError(/** @type {number} */ status, /** @type {any} */ body) {
  const { srv, endpoint } = await tokenServer(status, body);
  try {
    return await refreshAccessToken('rt-a', endpoint).catch((e) => e);
  } finally {
    srv.close();
  }
}

const expiring = () => ({ name: 'a', type: 'oauth', accessToken: 'at-old', refreshToken: 'rt-a', expiresAt: Date.now() - 1000 });

/** A manager whose one account is due a refresh, renewed at a loopback endpoint answering `status`/`body`. */
async function held(/** @type {number} */ status, /** @type {any} */ body, run = async (/** @type {any} */ _x) => {}) {
  const ep = await tokenServer(status, body);
  try {
    const am = new AccountManager([expiring()], 0.98, { refreshFn: (/** @type {string} */ rt) => refreshAccessToken(rt, ep.endpoint) });
    /** @type {string[]} */
    const errors = [];
    am.onAccountError((a) => errors.push(a.name));
    await am.ensureTokenFresh(0);
    await run({ am, seen: ep.seen, errors });
    return { am, seen: ep.seen, errors };
  } finally {
    ep.srv.close();
  }
}

// ── reading the refusal ─────────────────────────────────────────────────────

test('refreshAccessToken names a hold with its appeal link and the grant error, under invalid_grant and access_denied', async () => {
  const ig = await refreshError(400, HOLD);
  assert.deepEqual(ig.accountOnHold, { link: 'https://claude.ai/restricted', grant: 'invalid_grant' });
  const ad = await refreshError(403, DENIED);
  assert.deepEqual(ad.accountOnHold, { link: 'https://claude.ai/restricted', grant: 'access_denied' });
  // The nested Anthropic shape too (oauthErrorOf).
  const nested = await refreshError(400, { type: 'error', error: { type: 'access_denied', error_description: 'account_on_hold' } });
  assert.deepEqual(nested.accountOnHold, { link: DEFAULT_APPEAL_URL, grant: 'access_denied' });
});

test('naming the hold changes nothing about the token: grantRefused stays invalid_grant only', async () => {
  const ig = await refreshError(400, HOLD);
  assert.equal(ig.grantRefused, true);
  assert.equal(isRefreshRejection(ig), true, 'a hold under invalid_grant is dead, as every invalid_grant is');
  const ad = await refreshError(403, DENIED);
  assert.equal(ad.grantRefused, false);
  assert.equal(isRefreshRejection(ad), false, 'a hold under access_denied keeps the token');
});

test('an appeal link off Anthropic\'s hosts is replaced by the default one', async () => {
  for (const uri of [undefined, 'http://claude.ai/restricted', 'https://claude.ai.example.com/x', 'https://user@claude.ai/x',
    'https://claude.ai:8443/x', `https://claude.ai/${'a'.repeat(2048)}`]) {
    const err = await refreshError(400, { ...HOLD, error_uri: uri });
    assert.equal(err.accountOnHold.link, DEFAULT_APPEAL_URL, String(uri));
  }
  const kept = await refreshError(400, { ...HOLD, error_uri: 'https://support.anthropic.com/appeal' });
  assert.equal(kept.accountOnHold.link, 'https://support.anthropic.com/appeal');
  assert.equal(anthropicLink('https://platform.claude.com/x'), 'https://platform.claude.com/x');
  assert.equal(anthropicLink(42), null);
});

test('an ordinary refusal is not a hold', async () => {
  for (const [status, body] of /** @type {const} */ ([
    [400, { error: 'invalid_grant', error_description: 'Refresh token not found or invalid' }],
    [400, { error: 'invalid_request', error_description: 'account_on_hold' }],
    [403, { error: 'access_denied' }],
  ])) {
    const err = await refreshError(status, body);
    assert.equal(err.accountOnHold, undefined, JSON.stringify(body));
  }
  assert.equal(holdAppealUrl(null), null);
});

// ── the account ─────────────────────────────────────────────────────────────

test('a hold under invalid_grant: the token is dead exactly as before, and the account says on hold', async () => {
  const { am, seen, errors } = await held(400, HOLD, async ({ am: m }) => {
    await m.ensureTokenFresh(0, true);
  });
  const a = am.accounts[0];
  // Token handling unchanged: dead-token guard armed, out as error, reported to sync, not sent again.
  assert.equal(a._deadRefreshToken, 'rt-a');
  assert.equal(a.refreshToken, 'rt-a', 'the refresh token is not discarded from the account');
  assert.equal(seen.calls, 1, 'the refused token is not sent again');
  assert.deepEqual(errors, ['a']);
  const row = am.getStatus().accounts[0];
  assert.equal(row.status, 'error');
  assert.equal(row.errorReason.code, 'refresh_rejected', 'errorReason.code keeps its meaning for its readers');
  assert.equal(row.hold.code, 'account_on_hold');
  assert.equal(row.hold.detail, HOLD_TEXT);
  assert.equal(row.hold.link, 'https://claude.ai/restricted');
  assert.equal(row.hold.grant, 'invalid_grant');
  assert.equal(am.eligibility(0).reason, 'on hold upstream (a re-login does not lift it)');
});

test('a hold under access_denied: the token is kept, its renewal paused as before, and the account says on hold', async () => {
  const { am, seen, errors } = await held(403, DENIED);
  const a = am.accounts[0];
  assert.equal(a._deadRefreshToken ?? null, null, 'not taken for dead');
  assert.equal(a.refreshToken, 'rt-a');
  assert.equal(a.credential, 'at-old');
  assert.notEqual(a.status, 'error', 'not out as error: the token is kept');
  assert.deepEqual(errors, [], 'not reported to sync: its row is not emptied');
  assert.ok(a._refreshHeldUntil > Date.now() && a._refreshHeldToken === 'rt-a', 'paused as any kept 4xx is');
  assert.equal(seen.calls, 1);
  const row = am.getStatus().accounts[0];
  assert.equal(row.errorReason, null);
  assert.deepEqual({ code: row.hold.code, grant: row.hold.grant, detail: row.hold.detail }, { code: 'account_on_hold', grant: 'access_denied', detail: HOLD_TEXT });
});

test('a renewal that works lifts the hold; a re-import of the same token keeps it; a new sign-in clears it', async () => {
  // access_denied, then the endpoint answers: the hold is gone.
  let answer = /** @type {'hold'|'ok'} */ ('hold');
  const ep = await tokenServer(200, {});
  ep.srv.removeAllListeners('request');
  ep.srv.on('request', (req, res) => {
    req.resume();
    if (answer === 'hold') { res.writeHead(403, { 'content-type': 'application/json' }); res.end(JSON.stringify(DENIED)); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ access_token: 'at-new', refresh_token: 'rt-b', expires_in: 28800 }));
  });
  try {
    const am = new AccountManager([expiring()], 0.98, { refreshFn: (/** @type {string} */ rt) => refreshAccessToken(rt, ep.endpoint) });
    await am.ensureTokenFresh(0);
    assert.ok(am.accounts[0].hold);
    answer = 'ok';
    am.accounts[0]._refreshHeldUntil = null;
    await am.ensureTokenFresh(0, true);
    assert.equal(am.accounts[0].credential, 'at-new');
    assert.equal(am.accounts[0].hold, null);
    assert.equal(am.getStatus().accounts[0].hold, null);
  } finally {
    ep.srv.close();
  }

  const { am } = await held(400, HOLD);
  am.updateAccountTokens(0, { accessToken: 'at-new', refreshToken: 'rt-a', expiresAt: Date.now() + 3600_000 });
  await am.ensureTokenFresh(0, true);
  assert.equal(am.getStatus().accounts[0].status, 'error');
  assert.equal(am.getStatus().accounts[0].hold?.code, 'account_on_hold', 'the same refused token keeps the hold');
  am.updateAccountTokens(0, { accessToken: 'at-2', refreshToken: 'rt-new', expiresAt: Date.now() + 3600_000 });
  assert.equal(am.accounts[0].hold, null, 'a different refresh token is a new sign-in');
});

test('a hold under invalid_grant outlives a restart with its rejection; an access_denied one is not saved', async () => {
  const { am } = await held(400, HOLD);
  const saved = am.exportQuotaState();
  assert.equal(saved[0].rejected.hold.code, 'account_on_hold');
  const fresh = new AccountManager([expiring()], 0.98);
  fresh.restoreQuotaState(saved);
  assert.equal(fresh.accounts[0].status, 'error');
  assert.equal(fresh.accounts[0]._deadRefreshToken, 'rt-a');
  assert.equal(fresh.getStatus().accounts[0].hold?.detail, HOLD_TEXT);

  const kept = await held(403, DENIED);
  assert.equal(kept.am.exportQuotaState()[0].rejected, undefined);
  assert.equal(knownHold({ code: 'other' }), null);
  assert.equal(knownHold({ code: 'account_on_hold', link: 'https://evil.example/x' })?.link, DEFAULT_APPEAL_URL);
});

test('a 429 from a request in flight does not turn an account in error into a hold that lapses', async () => {
  const { am } = await held(400, HOLD);
  am.markRateLimited(0, 30);
  assert.equal(am.accounts[0].status, 'error');
  assert.equal(am.getStatus().accounts[0].hold?.code, 'account_on_hold');
});

// ── where it shows ───────────────────────────────────────────────────────────

test('status says on hold with the appeal link, not that it needs a re-login', async () => {
  const { am } = await held(400, HOLD);
  const line = unavailableLine(am.getStatus().accounts[0], paint) ?? '';
  assert.match(line, /on hold upstream: Your account is on hold and can't use Claude Code\. View details or appeal: https:\/\/claude\.ai\/restricted — once it is lifted, run: teamclaude login/);
  assert.doesNotMatch(line, /needs a re-login/);
  const kept = await held(403, DENIED);
  const row = kept.am.getStatus().accounts[0];
  assert.match(holdLine(row, paint) ?? '', /^Hold\s+on hold upstream: .* — its token is kept, and renewal is tried again$/);
  assert.equal(holdLine(am.getStatus().accounts[0], paint), null, 'one in error says it on its Blocked row');
  assert.match(renderStatus(kept.am.getStatus(), { color: false }), /Hold\s+on hold upstream/);
  assert.equal(holdText({ hold: null }), null);
});

test('the dashboard banner says on hold with the appeal link, in error or not', async () => {
  const { am } = await held(400, HOLD);
  assert.deepEqual(problems(am.getStatus()).filter((p) => p.kind === 'account').map((p) => p.text),
    ['Account a is on hold upstream (appeal: https://claude.ai/restricted).']);
  const kept = await held(403, DENIED);
  assert.deepEqual(problems(kept.am.getStatus()).filter((p) => p.kind === 'account').map((p) => p.text),
    ['Account a is on hold upstream (appeal: https://claude.ai/restricted).']);
});

test('a disabled account on hold reads as on hold (the hold is the news)', async () => {
  const { am } = await held(400, HOLD);
  am.setDisabled(0, true);
  assert.match(problems(am.getStatus()).find((p) => p.kind === 'account')?.text ?? '', /on hold upstream/);
});

test('the client is told the account is on hold, not to re-login', async () => {
  const { am } = await held(400, HOLD);
  const msg = exhaustedMessage(am.accounts, null, 0);
  assert.match(msg, /account "a" is on hold upstream \(see: teamclaude status\)/);
  assert.doesNotMatch(msg, /re-login/);
});

// ── xreview r1 (gpt-6.1-sol, on 948b53f) ─────────────────────────────────────

const AT = 'sk-ant-oat01-ACCESSsecretVALUE0123456789';
const RT = 'sk-ant-ort01-REFRESHsecretVALUE0123456789';

test('r1 #1: a link keeps its scheme, host and path only', () => {
  assert.equal(anthropicLink('https://claude.ai/restricted?refresh_token=x&a=1#frag'), 'https://claude.ai/restricted');
  assert.equal(anthropicLink('https://support.anthropic.com/appeal/case?id=9'), 'https://support.anthropic.com/appeal/case');
  assert.equal(anthropicLink('https://claude.ai/x#y'), 'https://claude.ai/x');
  // A path that is not plain (an escape, markup, too long) is no link at all (xreview r2 #1).
  assert.equal(anthropicLink('https://claude.ai/"><img src=x onerror=alert(1)>'), null);
  assert.equal(anthropicLink('https://claude.ai/appeal/%41bc'), null);
  assert.equal(anthropicLink(`https://claude.ai/${'a'.repeat(201)}`), null);
  assert.equal(anthropicLink(`https://claude.ai/${'a'.repeat(200)}`), `https://claude.ai/${'a'.repeat(200)}`);
  assert.equal(anthropicLink('https://claude.ai/restricted'), 'https://claude.ai/restricted');
  assert.equal(anthropicLink('https://claude.ai/appeal/abc'), 'https://claude.ai/appeal/abc');
});

test('r1 #1: an error_uri carrying the account\'s real tokens puts no token text in status, MCP, the dashboard or the journal', async () => {
  for (const uri of [
    `https://claude.ai/restricted?refresh_token=${RT}&access_token=${AT}#${AT}`,
    `https://claude.ai/appeal/${RT}`,
    `https://claude.ai/appeal/${AT}/x`,
  ]) {
    const ep = await tokenServer(400, { ...HOLD, error_uri: uri });
    /** @type {string[]} */
    const journal = [];
    const was = console.error;
    console.error = (/** @type {any[]} */ ...a) => { journal.push(a.join(' ')); };
    try {
      const am = new AccountManager([{ name: 'a', type: 'oauth', accessToken: AT, refreshToken: RT, expiresAt: Date.now() - 1000 }], 0.98,
        { refreshFn: (/** @type {string} */ rt) => refreshAccessToken(rt, ep.endpoint) });
      await am.ensureTokenFresh(0);
      assert.ok(am.accounts[0].hold, uri);
      const status = am.getStatus();
      const tools = createToolSet('read', { accountManager: am, config: { proxy: { mcp: 'read' } }, hooks: {}, client: 'ci' });
      const mcp = await tools.call('get_status', {});
      const seen = [
        JSON.stringify(status.accounts[0].hold),
        renderStatus(status, { color: false }),
        JSON.stringify(mcp),
        JSON.stringify(problems(status)),
        journal.filter((l) => /on hold/.test(l)).join('\n'),
        JSON.stringify(am.exportQuotaState()),
      ];
      assert.ok(journal.some((l) => /is on hold upstream/.test(l)), 'the journal line was written');
      for (const text of seen) {
        assert.equal(text.includes(AT), false, `access token shown (${uri})`);
        assert.equal(text.includes(RT), false, `refresh token shown (${uri})`);
      }
      assert.ok(['https://claude.ai/restricted', 'https://claude.ai/appeal/x'].includes(am.accounts[0].hold.link) || am.accounts[0].hold.link === DEFAULT_APPEAL_URL);
    } finally {
      console.error = was;
      ep.srv.close();
    }
  }
});

test('r1 #2: a restored hold whose since makes no Date reads as now, and MCP get_status does not throw', async () => {
  const { am } = await held(400, HOLD);
  const saved = am.exportQuotaState();
  for (const since of [1e300, -1e300, 8.64e15 + 1, NaN, 'soon']) {
    saved[0].rejected.hold.since = since;
    const fresh = new AccountManager([expiring()], 0.98);
    const before = Date.now();
    fresh.restoreQuotaState(saved);
    assert.ok(fresh.accounts[0].hold.since >= before && fresh.accounts[0].hold.since <= Date.now(), String(since));
    const tools = createToolSet('read', { accountManager: fresh, config: { proxy: { mcp: 'read' } }, hooks: {}, client: 'ci' });
    const res = await tools.call('get_status', {});
    assert.notEqual(res.isError, true, String(since));
    assert.equal(res.structuredContent.accounts[0].hold.since, new Date(fresh.accounts[0].hold.since).toISOString());
  }
  assert.equal(knownHold({ code: 'account_on_hold', since: 1e300 })?.since !== 1e300, true);
});

test('r1 #3: a 429 keeps an ordinary account in error (no hold), and a new refresh token brings it back', async () => {
  // refresh_rejected, through the real endpoint's invalid_grant.
  const ep = await tokenServer(400, { error: 'invalid_grant', error_description: 'Refresh token not found or invalid' });
  try {
    const am = new AccountManager([expiring()], 0.98, { refreshFn: (/** @type {string} */ rt) => refreshAccessToken(rt, ep.endpoint) });
    await am.ensureTokenFresh(0);
    assert.equal(am.accounts[0].status, 'error');
    assert.equal(am.accounts[0].errorReason.code, 'refresh_rejected');
    assert.equal(am.accounts[0].hold, null);
    am.markRateLimited(0, 30);
    assert.equal(am.accounts[0].status, 'error', 'a 429 in flight does not make it throttled');
    assert.equal(am.accounts[0].rateLimitedUntil ?? null, null);
    am.updateAccountTokens(0, { accessToken: 'at-new', refreshToken: 'rt-new', expiresAt: Date.now() + 3600_000 });
    assert.equal(am.accounts[0].status, 'active', 'a sign-in brings it back');
  } finally {
    ep.srv.close();
  }
  // credential_rejected: a 401 on a refresh-less token.
  const am = new AccountManager([{ name: 'b', type: 'oauth', accessToken: 'at-b', expiresAt: Date.now() + 3600_000 }], 0.98);
  am.markCredentialRejected(0, 'upstream answered 401');
  assert.equal(am.accounts[0].status, 'error');
  assert.equal(am.accounts[0].errorReason.code, 'credential_rejected');
  am.markRateLimited(0, 30);
  assert.equal(am.accounts[0].status, 'error');
  am.updateAccountTokens(0, { accessToken: 'at-b2', refreshToken: 'rt-b2', expiresAt: Date.now() + 3600_000 });
  assert.equal(am.accounts[0].status, 'active');
  // And an active account is still throttled by a 429, as before.
  am.markRateLimited(0, 30);
  assert.equal(am.accounts[0].status, 'throttled');
});

test('r1 #4: both dashboards put the problems() text in the DOM as text, never as markup', () => {
  // The two sinks of problems(): the standalone page and the inline dashboard.
  const page = readFileSync(new URL('../src/web/index.html', import.meta.url), 'utf8');
  const pageFn = page.slice(page.indexOf('function renderProblems('), page.indexOf('function renderRoutes('));
  assert.match(pageFn, /wrap\.appendChild\(el\('div', \{ class: p\.severity, text: p\.text \}\)\)/);
  assert.doesNotMatch(pageFn, /innerHTML|insertAdjacentHTML|outerHTML/);
  const pageEl = page.slice(page.indexOf('function el(tag, attrs = {}, children = [])'), page.indexOf('function el(tag, attrs = {}, children = [])') + 600);
  assert.match(pageEl, /else if \(k === 'text'\) node\.textContent = v;/);

  const dash = readFileSync(new URL('../src/dashboard.js', import.meta.url), 'utf8');
  const dashFn = dash.slice(dash.indexOf('function renderProblems(s) {\n    var wrap'), dash.indexOf('function render(s) {'));
  assert.match(dashFn, /wrap\.appendChild\(el\('div', p\.severity, p\.text\)\)/);
  assert.doesNotMatch(dashFn, /innerHTML|insertAdjacentHTML|outerHTML/);
  assert.match(dash, /function el\(tag, cls, text\) \{\n\s+var e = document\.createElement\(tag\);\n\s+if \(cls\) e\.className = cls;\n\s+if \(text != null\) e\.textContent = text;/);

  // And what it is handed for an adversarial link holds no markup at all.
  // (xreview r2 #2: the problem must exist and carry the sanitized link before "no markup" means anything.)
  const hold = knownHold({ code: 'account_on_hold', link: 'https://claude.ai/"><script>alert(1)</script>', since: Date.now() });
  const found = problems({ accounts: [{ name: 'a', unavailable: 'error', hold }] }).find((p) => p.kind === 'account');
  assert.ok(found, 'the account problem is there');
  assert.equal(found.text, 'Account a is on hold upstream (appeal: https://claude.ai/restricted).');
  assert.doesNotMatch(found.text, /[<>"]/);
});

test('r2 #1: a percent-encoded token in the appeal path gives exactly the default link', async () => {
  const enc = (/** @type {string} */ t) => `%${t.charCodeAt(0).toString(16)}${t.slice(1)}`; // %73k-ant-…
  for (const uri of [
    `https://claude.ai/appeal/${enc(RT)}`,
    `https://claude.ai/appeal/${enc(AT)}`,
    `https://claude.ai/appeal/${encodeURIComponent(RT).replace(/-/g, '%2D')}`,
    'https://claude.ai/appeal/%E0%A4%A', // malformed escape
  ]) {
    const ep = await tokenServer(400, { ...HOLD, error_uri: uri });
    const was = console.error;
    console.error = () => {};
    try {
      const am = new AccountManager([{ name: 'a', type: 'oauth', accessToken: AT, refreshToken: RT, expiresAt: Date.now() - 1000 }], 0.98,
        { refreshFn: (/** @type {string} */ rt) => refreshAccessToken(rt, ep.endpoint) });
      await am.ensureTokenFresh(0);
      assert.equal(am.accounts[0].hold?.link, 'https://claude.ai/restricted', uri);
      assert.equal(am.getStatus().accounts[0].hold.detail, HOLD_TEXT, uri);
    } finally {
      console.error = was;
      ep.srv.close();
    }
  }
  // The second lock, on its own: a decoded path is compared too, and one that does not decode is refused.
  assert.equal(appealLinkWithout('https://claude.ai/appeal/abc', [RT, AT]), 'https://claude.ai/appeal/abc');
  assert.equal(appealLinkWithout('https://claude.ai/restricted', [RT, AT]), 'https://claude.ai/restricted');
  assert.equal(appealLinkWithout(`https://claude.ai/appeal/${RT}`, [RT]), DEFAULT_APPEAL_URL);
});

test('r3 #1: a host that is not a plain DNS name gives exactly the default link, through the real refresh', async () => {
  for (const uri of [
    'https://x".anthropic.com/appeal',
    'https://x%22.anthropic.com/appeal', // percent-encoded host: the parser decodes it to x"
    'https://a<b.anthropic.com/appeal',
    'https://a>b.anthropic.com/appeal',
    'https://a%3Cb.claude.ai/appeal',
    'https://-x.claude.ai/appeal',
    'https://x_y.claude.ai/appeal',
  ]) {
    const ep = await tokenServer(400, { ...HOLD, error_uri: uri });
    const was = console.error;
    console.error = () => {};
    try {
      const am = new AccountManager([expiring()], 0.98, { refreshFn: (/** @type {string} */ rt) => refreshAccessToken(rt, ep.endpoint) });
      await am.ensureTokenFresh(0);
      assert.equal(am.accounts[0].hold?.link, DEFAULT_APPEAL_URL, uri);
      assert.equal(am.getStatus().accounts[0].hold.detail, HOLD_TEXT, uri);
    } finally {
      console.error = was;
      ep.srv.close();
    }
  }
  // Anthropic's own hosts stay accepted, through the same pipeline.
  for (const [uri, want] of [
    ['https://claude.ai/restricted', 'https://claude.ai/restricted'],
    ['https://platform.claude.com/appeal', 'https://platform.claude.com/appeal'],
    ['https://support.anthropic.com/appeal/abc', 'https://support.anthropic.com/appeal/abc'],
    ['https://CLAUDE.AI/restricted', 'https://claude.ai/restricted'],
  ]) {
    const ep = await tokenServer(400, { ...HOLD, error_uri: uri });
    const was = console.error;
    console.error = () => {};
    try {
      const am = new AccountManager([expiring()], 0.98, { refreshFn: (/** @type {string} */ rt) => refreshAccessToken(rt, ep.endpoint) });
      await am.ensureTokenFresh(0);
      assert.equal(am.accounts[0].hold?.link, want, uri);
    } finally {
      console.error = was;
      ep.srv.close();
    }
  }
  assert.equal(anthropicLink('https://x".anthropic.com/appeal'), null);
});
