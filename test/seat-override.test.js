// The operator's seat override (row 3b5541e3; JP 2026-11-29 "teamclaude needs a change token button"):
// `teamclaude seat use <name> [--for <minutes>]`, POST /teamclaude/seat and a dashboard button put every request on
// one named seat, shown in status, until it runs out; then rotation resumes. A seat kept out of rotation (disabled,
// the admin seat) is reachable this way; no other bar is lifted. The operator only: a client key is refused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';

const H = 3_600_000;
// a client key for the refusal test, built at run time (a literal would read to a scanner like a real credential)
const LANE_KEY = 'tc-lane-' + 'x'.repeat(24);
const seats = () => [
  { name: 'a@x.org', type: 'apikey', apiKey: 'ka' },
  { name: 'b@x.org', type: 'apikey', apiKey: 'kb' },
  { name: 'admin@x.org', type: 'apikey', apiKey: 'kadmin', disabled: true },
];

test('seat override: every request goes to the named seat, a disabled (admin) seat included, and status shows it', () => {
  const am = new AccountManager(seats(), 0.98);
  assert.equal(am.getActiveAccount().name, 'a@x.org');
  const r = am.setSeatOverride(2, 30, 'test');
  assert.equal(r.ok, true);
  for (let i = 0; i < 3; i++) assert.equal(am.getActiveAccount().name, 'admin@x.org', 'the override did not win selection');
  const s = am.getStatus().seatOverride;
  assert.equal(s.account, 'admin@x.org');
  assert.equal(s.inEffect, true);
  assert.ok(s.minutesLeft > 0 && s.minutesLeft <= 30);
  assert.equal(am.accounts[2].disabled, true, 'the override changed the seat\'s own disabled flag');
  assert.equal(am.clearSeatOverride(), true);
  assert.equal(am.getActiveAccount().name, 'a@x.org', 'clearing did not hand back to rotation');
  assert.equal(am.getStatus().seatOverride, null);
});

test('seat override: it clears itself when its time runs out', () => {
  const am = new AccountManager(seats(), 0.98);
  am.setSeatOverride(1, 5);
  assert.equal(am.getActiveAccount().name, 'b@x.org');
  am.seatOverride.until = Date.now() - 1;
  assert.equal(am.getActiveAccount().name, 'a@x.org', 'an expired override still routed');
  assert.equal(am.seatOverride, null);
  assert.equal(am.getStatus().seatOverride, null);
});

test('seat override: a seat that cannot serve (spent, held) is not forced; rotation carries the request and status says why', () => {
  const am = new AccountManager(seats(), 0.98);
  const now = Date.now();
  Object.assign(am.accounts[2].quota, { unified5h: 1, unified5hReset: now + H, unified7d: 0.2, unified7dReset: now + 90 * H });
  am.setSeatOverride(2, 30);
  assert.equal(am.getActiveAccount().name, 'a@x.org', 'a spent seat was forced');
  const s = am.getStatus().seatOverride;
  assert.equal(s.inEffect, false);
  assert.ok(s.reason && s.reason !== 'disabled', `reason: ${s.reason}`);
  // the same for a seat in rotation (not disabled) whose window is spent
  const am2 = new AccountManager(seats(), 0.98);
  Object.assign(am2.accounts[1].quota, { unified5h: 1, unified5hReset: now + H, unified7d: 0.2, unified7dReset: now + 90 * H });
  am2.setSeatOverride(1, 30);
  assert.equal(am2.getActiveAccount().name, 'a@x.org', 'a spent seat in rotation was forced');
  assert.equal(am2.getStatus().seatOverride.inEffect, false);
});

// round 2 (Sen 18:37): pinned by NAME, resolved at selection. A removal that renumbers the pool never moves it onto
// another seat; the seat itself leaving the pool ends it, with a log line.
test('seat override: pinned by name; a renumbering removal keeps it on its seat, the seat leaving ends it with a log line', () => {
  const am = new AccountManager(seats(), 0.98);
  am.setSeatOverride(2, 30);
  am.removeAccount(0);   // admin@x.org slides from index 2 to 1; index 2 no longer exists
  assert.equal(am.getActiveAccount().name, 'admin@x.org', 'the override followed an index, not the name');
  assert.equal(am.getStatus().seatOverride.account, 'admin@x.org');
  const logged = []; const orig = console.log; console.log = (...a) => { logged.push(a.join(' ')); };
  try {
    am.removeAccount(am.accounts.findIndex((a) => a.name === 'admin@x.org'));
    assert.equal(am.getActiveAccount().name, 'b@x.org', 'rotation did not resume when the seat left the pool');
  } finally { console.log = orig; }
  assert.equal(am.seatOverride, null);
  assert.ok(logged.some((l) => /Seat override on "admin@x\.org" ended \(that seat left the pool\); rotation resumes/.test(l)), logged.join(' | '));
  // a seat removed and another added at its old index: still not the override's seat
  const am2 = new AccountManager(seats(), 0.98);
  am2.setSeatOverride(1, 30);
  am2.removeAccount(1);
  am2.addAccount({ name: 'c@x.org', type: 'apikey', apiKey: 'kc' });
  assert.notEqual(am2.getActiveAccount().name, 'c@x.org');
  assert.equal(am2.seatOverride, null);
});

// round 2: a pinned seat that is held (an API key's 401 cooldown) or logged out (an OAuth seat in error) is not forced:
// rotation carries the request, status says why, and the override serves again once the seat can (docs/usage.md).
test('seat override: a held or logged-out pinned seat falls back to rotation as documented, and resumes when it can serve', () => {
  const am = new AccountManager(seats(), 0.98);
  am.setSeatOverride(1, 30);
  assert.equal(am.getActiveAccount().name, 'b@x.org');
  am.accounts[1].credentialRejectedUntil = Date.now() + 60_000;   // held
  assert.equal(am.getActiveAccount().name, 'a@x.org', 'a held seat was forced');
  let s = am.getStatus().seatOverride;
  assert.equal(s.inEffect, false); assert.equal(s.reason, 'credential');
  am.accounts[1].credentialRejectedUntil = null;
  assert.equal(am.getActiveAccount().name, 'b@x.org', 'the override did not resume once the hold ended');
  const oauth = [{ name: 'o1@x.org', type: 'oauth', accessToken: 't1', refreshToken: 'r1', expiresAt: Date.now() + 3_600_000 },
    { name: 'o2@x.org', type: 'oauth', accessToken: 't2', refreshToken: 'r2', expiresAt: Date.now() + 3_600_000 }];
  const am2 = new AccountManager(oauth, 0.98);
  am2.setSeatOverride(1, 30);
  assert.equal(am2.getActiveAccount().name, 'o2@x.org');
  am2.markCredentialRejected(1, 'test: logged out');   // OAuth: status error, needs teamclaude login
  assert.equal(am2.accounts[1].status, 'error');
  assert.equal(am2.getActiveAccount().name, 'o1@x.org', 'a logged-out seat was forced');
  s = am2.getStatus().seatOverride;
  assert.equal(s.account, 'o2@x.org'); assert.equal(s.inEffect, false); assert.equal(s.reason, 'error');
});

test('seat override: minutes must be a whole number from 1 to 720; an unknown seat is refused', () => {
  const am = new AccountManager(seats(), 0.98);
  for (const m of [0, -5, 721, 1.5, NaN]) assert.equal(am.setSeatOverride(0, m).ok, false, `minutes ${m}`);
  assert.equal(am.setSeatOverride(9, 10).ok, false);
  assert.equal(am.seatOverride, null);
});

function listen(server) { return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port))); }
function post(port, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), ...headers } }, (res) => {
      let t = ''; res.on('data', (c) => { t += c; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(t || '{}') }));
    });
    req.on('error', reject); req.end(data);
  });
}

test('POST /teamclaude/seat: the operator sets and clears it; a client key is refused; bad input is a 400/404', async () => {
  const am = new AccountManager(seats(), 0.98);
  const proxy = createProxyServer(am, { proxy: { apiKey: 'tc-op', clientKeys: [{ name: 'lane', key: LANE_KEY }] }, upstream: 'https://api.anthropic.com' }, {});
  const port = await listen(proxy);
  try {
    let r = await post(port, '/teamclaude/seat', { account: 'admin@x.org', minutes: 15 }, { 'x-api-key': LANE_KEY });
    assert.equal(r.status, 403, 'a client key moved the fleet');
    assert.equal(am.seatOverride, null);
    r = await post(port, '/teamclaude/seat', { account: 'admin@x.org', minutes: 15 }, { 'x-api-key': 'tc-op' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.account, 'admin@x.org');
    assert.equal(r.body.inEffect, true);
    assert.equal(am.getActiveAccount().name, 'admin@x.org');
    // round 2: a fixed error listing the known names; the submitted selector is never reflected
    const probe = 'nobody-<b>REFLECT-ME</b>';
    r = await post(port, '/teamclaude/seat', { account: probe }, { 'x-api-key': 'tc-op' });
    assert.equal(r.status, 404);
    assert.deepEqual(r.body, { ok: false, error: 'no such account', accounts: ['a@x.org', 'b@x.org', 'admin@x.org'] });
    assert.ok(!JSON.stringify(r.body).includes('REFLECT-ME'), 'the selector was reflected');
    r = await post(port, '/teamclaude/seat', { account: 'a@x.org', minutes: 9999 }, { 'x-api-key': 'tc-op' });
    assert.equal(r.status, 400);
    assert.equal(am.getActiveAccount().name, 'admin@x.org', 'a refused request changed the override');
    r = await post(port, '/teamclaude/seat', { clear: true }, { 'x-api-key': 'tc-op' });
    assert.equal(r.status, 200);
    assert.equal(r.body.cleared, true);
    assert.equal(am.getActiveAccount().name, 'a@x.org');
  } finally { proxy.close(); }
});

test('teamclaude seat use NAME --for N, seat, and seat clear drive the running server', async () => {
  const am = new AccountManager(seats(), 0.98);
  const proxy = createProxyServer(am, { proxy: { apiKey: 'tc-op' }, upstream: 'https://api.anthropic.com' }, {});
  const port = await listen(proxy);
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-seat-'));
  const cfg = join(dir, 'config.json');
  await writeFile(cfg, JSON.stringify({ proxy: { port, apiKey: 'tc-op' }, upstream: 'https://api.anthropic.com', upstreamProxy: false, accounts: seats() }));
  const cli = (args) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('../src/index.js', import.meta.url)), ...args],
      { env: { ...process.env, TEAMCLAUDE_CONFIG: cfg }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; child.stdout.on('data', (c) => { out += c; }); child.stderr.on('data', (c) => { out += c; });
    const t = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('CLI did not exit')); }, 10_000);
    child.on('exit', (code) => { clearTimeout(t); resolve({ code, out }); });
  });
  try {
    let r = await cli(['seat', 'use', 'admin@x.org', '--for', '20']);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Every request now goes to "admin@x\.org" until \d\d:\d\d/);
    assert.equal(am.getActiveAccount().name, 'admin@x.org');
    r = await cli(['seat']);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /admin@x\.org.*in effect/);
    r = await cli(['seat', 'clear']);
    assert.equal(r.code, 0, r.out);
    assert.equal(am.seatOverride, null);
    r = await cli(['seat', 'use', 'admin@x.org', '--for', '0']);
    assert.notEqual(r.code, 0, 'a zero-minute override was accepted');
    // round 2: an unknown name gets the fixed error and the known names, never what was typed
    r = await cli(['seat', 'use', 'zz-REFLECT-ME']);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /^no such account$/m);
    assert.match(r.out, /Known accounts:\n {2}a@x\.org\n {2}b@x\.org\n {2}admin@x\.org/);
    assert.ok(!r.out.includes('REFLECT-ME'), 'the CLI reflected the selector');
    // round 2: 'seat use --clear' is an alias of 'seat clear'; a name with --clear is a usage error
    await cli(['seat', 'use', 'b@x.org', '--for', '5']);
    assert.equal(am.getActiveAccount().name, 'b@x.org');
    r = await cli(['seat', 'use', 'b@x.org', '--clear']);
    assert.equal(r.code, 2, r.out);
    assert.equal(am.getActiveAccount().name, 'b@x.org', 'a mistaken --clear with a name changed the override');
    r = await cli(['seat', 'use', '--clear']);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Seat override ended; rotation resumes\./);
    assert.equal(am.seatOverride, null);
  } finally { proxy.close(); }
});

test('dashboard: the seat button sends POST /teamclaude/seat; the summary names the override and says when it is not in effect', async () => {
  const { seatRequest, seatOverrideText } = await import('../src/dashboard.js');
  const set = seatRequest('admin@x.org', 60, 'k');
  assert.equal(set.url, '/teamclaude/seat');
  assert.deepEqual(JSON.parse(set.init.body), { account: 'admin@x.org', minutes: 60 });
  assert.deepEqual(JSON.parse(seatRequest(null, 0, 'k').init.body), { clear: true });
  assert.equal(seatOverrideText(null), '');
  assert.equal(seatOverrideText({ account: 'admin@x.org', minutesLeft: 42, inEffect: true }), 'seat override: every request on admin@x.org, 42 min left');
  assert.match(seatOverrideText({ account: 'b', minutesLeft: 5, inEffect: false, reason: 'exhausted' }), /not in effect now: exhausted/);
});

test('the client-key refusal and the scoped-key closure both cover /teamclaude/seat', async () => {
  const src = (await import('node:fs')).readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.match(src, /\['\/teamclaude\/seat', 'a client key cannot override the seat'\]/);
  const { SCOPED_ROUTES } = await import('../src/server.js');
  assert.ok(![...SCOPED_ROUTES].some((r) => r.includes('/teamclaude/seat')), 'a scoped key may reach the seat override');
});
