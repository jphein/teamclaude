import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { injectUiHelpers, uiCsp, dashboardCsp, renderDashboardHtml, inlineScripts, withKey, sseFrames, KEY_STORAGE } from '../src/dashboard.js';

// /ui from another machine (2026-10-07). The page is a static asset served
// before the key gate, like /teamclaude/dashboard; everything it shows or
// changes goes through /teamclaude/* behind the gate, with the key the page
// keeps in localStorage sent as x-api-key. Loopback stays key-exempt, and a
// reverse proxy (Caddy on another host, or on this one) gets no exemption.

const __dirname = dirname(fileURLToPath(import.meta.url));
const UI = join(__dirname, '..', 'src', 'web', 'index.html');

const KEY = 'test-client-key';
const PROXY = { apiKey: 'test-shared-key', clientKeys: [{ name: 'browser', key: KEY }] };
const REMOTE = '203.0.113.9';
const CADDY = '10.0.6.50';

function makeServer(hooks = {}, proxy = PROXY) {
  const am = new AccountManager([
    { name: 'a', type: 'apikey', apiKey: 'k1' },
    { name: 'b', type: 'apikey', apiKey: 'k2' },
  ], 0.98);
  const server = createProxyServer(am, { proxy, upstream: 'http://127.0.0.1:9' }, hooks);
  return { am, server };
}

// A request from an arbitrary peer address, emitted straight into the server:
// a real socket in a test can only come from loopback. Resolves on end(), or
// once an event stream has answered (it stays open), then closes the request.
function request(server, { method = 'GET', url, headers = {}, body = '', from = REMOTE }) {
  const req = Readable.from(body ? [Buffer.from(body)] : []);
  Object.assign(req, { method, url, headers, socket: { remoteAddress: from } });
  let done;
  const finished = new Promise(r => { done = r; });
  const res = {
    status: null, headers: {}, chunks: '', writableEnded: false,
    writeHead(status, h) {
      this.status = status; Object.assign(this.headers, h || {});
      // An event stream with nothing to replay writes only its head.
      if (/event-stream/.test(this.headers['Content-Type'] || '')) done();
      return this;
    },
    write(c) { this.chunks += c; done(); return true; },
    end(c) { if (c) this.chunks += c; this.writableEnded = true; done(); },
    on() { return this; },
    once() { return this; },
    setHeader(k, v) { this.headers[k] = v; },
    flushHeaders() {},
  };
  server.emit('request', req, res);
  return finished.then(() => { req.emit('close'); return res; });
}

const listen = (s) => new Promise(r => s.listen(0, '127.0.0.1', () => r(s.address().port)));

function spies() {
  const calls = [];
  const hooks = {
    reload: async () => { calls.push('reload'); return 0; },
    persistThreshold: () => { calls.push('threshold'); },
    persistAccountDisabled: () => { calls.push('account'); },
    probeQuota: async () => { calls.push('probe'); },
    reauth: {
      start: async () => { calls.push('reauth'); return { authUrl: 'https://example.invalid/auth' }; },
      submitCode: async () => { calls.push('reauth/code'); return { state: 'pending' }; },
      cancel: () => { calls.push('reauth/cancel'); },
      status: () => ({ state: 'idle' }),
    },
    addAccount: {
      start: async () => { calls.push('add-account'); return { authUrl: 'https://example.invalid/auth' }; },
      submitCode: async () => { calls.push('add-account/code'); return { state: 'pending' }; },
      cancel: () => { calls.push('add-account/cancel'); },
      status: () => ({ state: 'idle' }),
      pending: () => false,
    },
  };
  return { calls, hooks };
}

// Every state-changing endpoint /ui calls, with a body that would succeed.
const MUTATIONS = [
  ['/teamclaude/switch', { account: 'b' }],
  // /teamclaude/threshold is upstream's since the 2026-10-21 sync (percent body,
  // client keys refused, saved under the config lock); its own tests cover it.
  ['/teamclaude/account', { name: 'a', disabled: true }],
  ['/teamclaude/reauth', { name: 'a' }],
  ['/teamclaude/reauth/code', { code: 'x' }],
  ['/teamclaude/reauth/cancel', undefined],
  ['/teamclaude/add-account', {}],
  ['/teamclaude/add-account/code', { code: 'x' }],
  ['/teamclaude/add-account/cancel', undefined],
  ['/teamclaude/ui-ticket', undefined],
  ['/teamclaude/restart', undefined],
  ['/teamclaude/probe', undefined],
  ['/teamclaude/reload', undefined],
];
const JSON_HEADERS = { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' };

// ── The page asset ────────────────────────────────────────────

test('remote GET /ui is served without a key, with the dashboard\'s headers', async () => {
  const { server } = makeServer();
  for (const url of ['/ui', '/ui/', '/ui/index.html']) {
    const res = await request(server, { url });
    assert.equal(res.status, 200, url);
    assert.match(res.headers['Content-Type'], /text\/html/);
    assert.equal(res.headers['Cache-Control'], 'no-store');
    assert.equal(res.headers['X-Content-Type-Options'], 'nosniff');
    assert.match(res.chunks, /id="keybox"/);
    assert.equal(res.headers['Content-Security-Policy'], uiCsp(res.chunks));
  }
});

test('/ui\'s policy admits exactly its own inline scripts, and loosens the baseline by img-src data: only', async () => {
  const html = injectUiHelpers(await readFile(UI, 'utf8'));
  const csp = uiCsp(html);
  const blocks = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  assert.equal(blocks.length, 2, 'helpers block + page block');
  const scriptSrc = csp.split('; ').find(d => d.startsWith('script-src '));
  assert.deepEqual(scriptSrc.slice('script-src '.length).split(' ').sort(),
    blocks.map(b => `'sha256-${createHash('sha256').update(b, 'utf8').digest('base64')}'`).sort());
  assert.doesNotMatch(csp, /unsafe-eval/);
  assert.doesNotMatch(scriptSrc, /unsafe-inline/);
  for (const d of ["default-src 'none'", "connect-src 'self'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'"]) {
    assert.ok(csp.split('; ').includes(d), d);
  }
  // The only difference from the dashboard's policy is the favicon allowance.
  const strip = (p) => p.split('; ').filter(d => !d.startsWith('script-src ')).join('; ');
  assert.equal(strip(csp).replace("; img-src data:", ''), strip(dashboardCsp()));
  // The dashboard's own policy: one hash per inline script (upstream's page has
  // a theme bootstrap in <head> beside the main script since the 2026-10 sync).
  assert.equal(dashboardCsp().match(/'sha256-/g).length, inlineScripts(renderDashboardHtml()).length);
  // Nothing on the page loads from elsewhere, so connect/img/script need no host.
  assert.doesNotMatch(html, /(src|href)\s*=\s*["']https?:/i);
  assert.doesNotMatch(html, /@import|url\(\s*["']?https?:/i);
});

test('only GET reaches the pre-gate /ui handler', async () => {
  const { server } = makeServer();
  assert.equal((await request(server, { method: 'POST', url: '/ui' })).status, 401);
  assert.equal((await request(server, { url: '/ui?x=1' })).status, 401, 'exact paths only');
  // The one query the page itself is opened with: the launcher's ticket.
  assert.equal((await request(server, { url: '/ui?ticket=' + 'T'.repeat(43) })).status, 200, 'a well-formed ticket');
  for (const url of ['/ui?ticket=short', '/ui?ticket=' + 'T'.repeat(43) + '&x=1', '/ui?x=1&ticket=' + 'T'.repeat(43), '/ui?ticket=' + 'T'.repeat(40) + '%2F..']) {
    assert.equal((await request(server, { url })).status, 401, url);
  }
});

// ── The data and control endpoints behind it ──────────────────

test('remote reads need the key: none or wrong → 401, client or shared key → 200', async () => {
  const { server } = makeServer();
  for (const url of ['/teamclaude/status', '/teamclaude/quota', '/teamclaude/reauth', '/teamclaude/activity', '/teamclaude/logs']) {
    assert.equal((await request(server, { url })).status, 401, url + ' keyless');
    assert.equal((await request(server, { url, headers: { 'x-api-key': 'wrong' } })).status, 401, url + ' wrong key');
  }
  for (const key of [KEY, PROXY.apiKey]) {
    const res = await request(server, { url: '/teamclaude/status', headers: { 'x-api-key': key } });
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.chunks).accounts.length, 2);
  }
  const { hooks } = spies();
  const withReauth = makeServer(hooks).server;
  assert.equal((await request(withReauth, { url: '/teamclaude/reauth', headers: { 'x-api-key': KEY } })).status, 200);
  // The activity stream is what /ui reads with fetch + header now.
  const sse = await request(server, { url: '/teamclaude/activity', headers: { 'x-api-key': KEY } });
  assert.equal(sse.status, 200);
  assert.match(sse.headers['Content-Type'], /text\/event-stream/);
});

test('every mutating endpoint /ui calls refuses a keyless remote caller, with no side effect', async () => {
  const { calls, hooks } = spies();
  const { server, am } = makeServer(hooks);
  for (const [url, body] of MUTATIONS) {
    const res = await request(server, { method: 'POST', url, headers: JSON_HEADERS, body: body ? JSON.stringify(body) : '' });
    assert.equal(res.status, 401, url);
    const wrong = await request(server, { method: 'POST', url, headers: { ...JSON_HEADERS, 'x-api-key': 'wrong' }, body: body ? JSON.stringify(body) : '' });
    assert.equal(wrong.status, 401, url + ' wrong key');
  }
  assert.deepEqual(calls, []);
  assert.equal(am.currentIndex, 0);
  assert.equal(am.switchThreshold, 0.98);
  assert.equal(!!am.accounts[0].disabled, false);
});

test('a remote caller with the key reaches each mutating endpoint (restart excluded: it would run systemctl)', async () => {
  const { calls, hooks } = spies();
  const { server, am } = makeServer(hooks);
  // A client key is refused the account and restart controls (they retire or
  // stop the fleet for every tenant); the shared key below still reaches them.
  // Adding an account is operator-only: unlike Reauth there is no identity to
  // check a new seat against.
  const ADD = ['/teamclaude/add-account', '/teamclaude/add-account/code', '/teamclaude/add-account/cancel'];
  // A /ui ticket carries the minting key into the dashboard: operator-only.
  const OPERATOR_ONLY = new Set(['/teamclaude/account', '/teamclaude/restart', ...ADD, '/teamclaude/ui-ticket']);
  for (const [url, body] of MUTATIONS.filter(([u]) => u !== '/teamclaude/restart')) {
    const res = await request(server, { method: 'POST', url, headers: { ...JSON_HEADERS, 'x-api-key': KEY }, body: body ? JSON.stringify(body) : '' });
    assert.equal(res.status, OPERATOR_ONLY.has(url) ? 403 : 200, url + ' ' + res.chunks);
  }
  const shared = await request(server, { method: 'POST', url: '/teamclaude/account', headers: { ...JSON_HEADERS, 'x-api-key': PROXY.apiKey }, body: JSON.stringify({ name: 'a', disabled: true }) });
  assert.equal(shared.status, 200, 'the shared key still reaches /account');
  calls.splice(calls.indexOf('account'), 1);
  for (const url of ADD) {
    const res = await request(server, { method: 'POST', url, headers: { ...JSON_HEADERS, 'x-api-key': PROXY.apiKey }, body: url.endsWith('/code') ? JSON.stringify({ code: 'x' }) : '{}' });
    assert.equal(res.status, 200, 'the shared key reaches ' + url);
  }
  for (const c of ['add-account', 'add-account/code', 'add-account/cancel']) calls.splice(calls.indexOf(c), 1);
  const sharedTicket = await request(server, { method: 'POST', url: '/teamclaude/ui-ticket', headers: { ...JSON_HEADERS, 'x-api-key': PROXY.apiKey }, body: '' });
  assert.equal(sharedTicket.status, 200, 'the shared key mints a /ui ticket');
  assert.deepEqual(calls.sort(), ['probe', 'reauth', 'reauth/cancel', 'reauth/code', 'reload']);
  assert.equal(am.currentIndex, 1);
});

test('the threshold endpoint (upstream\'s since the 2026-10 sync) refuses a client key and a key-less remote caller', async () => {
  const { calls, hooks } = spies();
  const { server, am } = makeServer(hooks);
  const body = JSON.stringify({ percent: 70 });
  const withClient = await request(server, { method: 'POST', url: '/teamclaude/threshold', headers: { ...JSON_HEADERS, 'x-api-key': KEY }, body });
  assert.equal(withClient.status, 403, withClient.chunks);
  const noKey = await request(server, { method: 'POST', url: '/teamclaude/threshold', headers: JSON_HEADERS, body });
  assert.ok(noKey.status === 401 || noKey.status === 403, `key-less remote caller got ${noKey.status}`);
  assert.equal(am.switchThreshold, 0.98, 'nothing changed');
  assert.deepEqual(calls, []);
});

test('a page on another origin holding no key gets nothing; even with the key, a cross-site POST is refused', async () => {
  const { calls, hooks } = spies();
  const { server } = makeServer(hooks);
  for (const [url, body] of MUTATIONS) {
    // The no-cors / text/plain "simple request" a hostile page can send.
    const res = await request(server, {
      method: 'POST', url, body: body ? JSON.stringify(body) : '',
      headers: { 'content-type': 'text/plain', 'sec-fetch-site': 'cross-site', origin: 'https://evil.example', 'x-api-key': KEY },
    });
    assert.equal(res.status, 403, url);
  }
  assert.deepEqual(calls, []);
});

// ── Loopback unchanged ────────────────────────────────────────

test('loopback is unchanged: page, reads and controls work with no key', async () => {
  const { calls, hooks } = spies();
  const { server, am } = makeServer(hooks);
  const port = await listen(server);
  try {
    const base = `http://127.0.0.1:${port}`;
    const page = await fetch(`${base}/ui`);
    assert.equal(page.status, 200);
    assert.ok(page.headers.get('content-security-policy'));
    assert.equal((await fetch(`${base}/teamclaude/status`)).status, 200);
    const acct = await fetch(`${base}/teamclaude/account`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'a', disabled: true }) });
    assert.equal(acct.status, 200);
    assert.equal(!!am.accounts[0].disabled, true);
    assert.deepEqual(calls, ['account']);
  } finally { server.close(); }
});

// ── Behind a reverse proxy (Caddy → :3456) ────────────────────

test('behind a reverse proxy the page loads but the key is required, wherever the proxy runs', async () => {
  const { calls, hooks } = spies();
  const { server, am } = makeServer(hooks);
  const fwd = { 'x-forwarded-for': '198.51.100.4', 'x-forwarded-proto': 'https', host: 'tc.example.test' };
  // Caddy on another host: the peer is Caddy's address. Caddy on this host:
  // the peer is loopback, and the forwarding header refuses the exemption.
  // A forwarded-for that claims loopback buys nothing either: the header is
  // never read as an identity, only as "someone forwarded this".
  for (const [from, extra] of [[CADDY, {}], ['127.0.0.1', {}], ['::1', {}], [CADDY, { 'x-forwarded-for': '127.0.0.1' }], ['127.0.0.1', { 'x-forwarded-for': '127.0.0.1' }]]) {
    const headers = { ...fwd, ...extra };
    const label = `${from} xff=${headers['x-forwarded-for']}`;
    assert.equal((await request(server, { url: '/ui', headers, from })).status, 200, label);
    assert.equal((await request(server, { url: '/teamclaude/status', headers, from })).status, 401, label);
    assert.equal((await request(server, { url: '/teamclaude/activity', headers, from })).status, 401, label);
    assert.equal((await request(server, { method: 'POST', url: '/teamclaude/switch', headers: { ...headers, ...JSON_HEADERS }, body: '{"account":"b"}', from })).status, 401, label);
    assert.equal((await request(server, { url: '/teamclaude/status', headers: { ...headers, 'x-api-key': KEY }, from })).status, 200, label);
  }
  // `Forwarded` and `X-Real-IP` alone mark a request just the same.
  for (const h of [{ forwarded: 'for=198.51.100.4' }, { 'x-real-ip': '198.51.100.4' }]) {
    assert.equal((await request(server, { url: '/teamclaude/status', headers: h, from: '127.0.0.1' })).status, 401, Object.keys(h)[0]);
  }
  assert.deepEqual(calls, []);
  assert.equal(am.currentIndex, 0);
});

// ── The page's own script ─────────────────────────────────────

test('withKey adds the key as a header (never to the URL) and leaves the caller\'s init alone', () => {
  const init = { method: 'POST', headers: { 'content-type': 'application/json' } };
  const out = withKey(init, 'k');
  assert.deepEqual(out, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'k' } });
  assert.deepEqual(init.headers, { 'content-type': 'application/json' }, 'not mutated');
  assert.deepEqual(withKey(undefined, ''), { headers: {} }, 'no key, no header');
  assert.deepEqual(withKey({ cache: 'no-store' }, null), { cache: 'no-store', headers: {} });
});

test('sseFrames parses complete events and keeps the partial tail', () => {
  assert.deepEqual(sseFrames('data: {"a":1}\n\ndata: {"b"'), { events: ['{"a":1}'], rest: 'data: {"b"' });
  assert.deepEqual(sseFrames('data: x\r\n\r\n: comment\n\ndata:y\ndata: z\n\n'), { events: ['x', 'y\nz'], rest: '' });
  assert.deepEqual(sseFrames(''), { events: [], rest: '' });
  // Fed in arbitrary chunks, the stream yields the same events as in one piece.
  const whole = 'data: "one"\n\ndata: "two"\n\ndata: "three"\n\n';
  let buf = ''; const got = [];
  for (let i = 0; i < whole.length; i += 3) {
    const p = sseFrames(buf + whole.slice(i, i + 3));
    buf = p.rest; got.push(...p.events);
  }
  assert.deepEqual(got, ['"one"', '"two"', '"three"']);
  // CRLF framing split at every possible point — including between the CR and
  // the LF of one line ending — yields the same events, and never an extra one.
  const crlf = 'data: {"a":1}\r\ndata: {"b":2}\r\n\r\ndata: "z"\r\n\r\n';
  for (let cut = 0; cut <= crlf.length; cut++) {
    const p1 = sseFrames(crlf.slice(0, cut));
    const p2 = sseFrames(p1.rest + crlf.slice(cut));
    assert.deepEqual([...p1.events, ...p2.events], ['{"a":1}\n{"b":2}', '"z"'], `cut at ${cut}`);
    assert.equal(p2.rest, '');
  }
  // CR-only framing: the final CR is held mid-stream, and counts at the end.
  assert.deepEqual(sseFrames('data: {"ok":true}\r\r'), { events: [], rest: 'data: {"ok":true}\n\r' });
  assert.deepEqual(sseFrames('data: {"ok":true}\n\r', true).events, ['{"ok":true}']);
  // At the end an unterminated event is still dropped, not dispatched.
  assert.deepEqual(sseFrames('data: {"partial"', true).events, []);
});

test('an entered key wins over storage that still holds an old key and will not change', async () => {
  const page = await bootPage({ readOnlyStorage: 'stale-key' });
  const boot = page.take();
  // Boots with what storage holds; refused, it tries once with no key (an SSO
  // session would answer) — refused as well, so the key box comes up.
  const keyless = boot.filter(f => f.key === null);
  assert.deepEqual(keyless.map(f => f.url), ['/teamclaude/status'], 'one keyless try');
  assert.ok(boot.filter(f => f.key !== null).every(f => f.key === 'stale-key'), 'boots with what storage holds');
  assert.equal(page.elements.get('keybox').style.display, 'block');
  page.auto401 = false;
  await page.unlock('fresh-key');
  const after = page.take();
  assert.deepEqual(after.map(f => f.url).sort(), BOOT_URLS);
  assert.ok(after.every(f => f.key === 'fresh-key'), JSON.stringify(after));
});

test('script hashes are taken over LF-normalised text, as a browser computes them', () => {
  const lf = '<script>\nvar a = 1;\nvar b = 2;\n</script>';
  const crlf = lf.replace(/\n/g, '\r\n');
  const cr = lf.replace(/\n/g, '\r');
  assert.equal(uiCsp(crlf), uiCsp(lf));
  assert.equal(uiCsp(cr), uiCsp(lf));
  const browser = createHash('sha256').update('\nvar a = 1;\nvar b = 2;\n', 'utf8').digest('base64');
  assert.ok(uiCsp(crlf).includes(`'sha256-${browser}'`));
});

// Runs the real /ui scripts in a vm with a stub DOM, storage and fetch. Every
// fetch is recorded with the key it carried; `auto401` answers each with a 401
// at once, otherwise the call stays pending until the test settles it.
async function bootPage({ storageThrows = false, readOnlyStorage = null, href = null, auto401 = true, sessionThrows = false } = {}) {
  const html = injectUiHelpers(await readFile(UI, 'utf8'));
  const elements = new Map();
  const makeEl = (id) => {
    const handlers = {};
    const node = {
      id, style: {}, value: '', textContent: '', children: [], dataset: {}, disabled: false,
      classList: { add() {}, remove() {}, contains() { return false; }, toggle() {} },
      addEventListener(type, fn) { (handlers[type] ||= []).push(fn); },
      fire(type, ev = {}) { for (const fn of handlers[type] || []) fn(ev); },
      appendChild(c) { node.children.push(c); return c; },
      append() {}, insertBefore(c) { return c; }, removeChild() {}, setAttribute() {}, getAttribute() { return null; },
      focus() {}, closest() { return null; },
    };
    return node;
  };
  const document = {
    getElementById(id) { if (!elements.has(id)) elements.set(id, makeEl(id)); return elements.get(id); },
    createElement(tag) { return makeEl(tag); },
    createTextNode(t) { return { textContent: t }; },
    activeElement: null,
  };
  const store = new Map();
  const blocked = () => { throw new Error('SecurityError: storage blocked'); };
  const localStorage = storageThrows
    ? { getItem: blocked, setItem: blocked, removeItem: blocked }
    : readOnlyStorage !== null
      // Reads work and return an old key; every write throws (a full quota).
      ? { getItem: () => readOnlyStorage, setItem: blocked, removeItem: blocked }
      : {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => store.set(k, String(v)),
        removeItem: (k) => store.delete(k),
      };
  const page = { elements, store, fetches: [], auto401, replacedUrl: null, reloads: 0, session: new Map() };
  const fetchStub = (url, init) => {
    const call = { url, key: init?.headers?.['x-api-key'] ?? null, body: init?.body ?? null, redirect: init?.redirect ?? null };
    page.fetches.push(call);
    if (page.auto401) return Promise.resolve({ status: 401, ok: false, json: async () => ({}), body: null });
    return new Promise((resolve) => {
      call.answer = (status, payload = {}) => resolve({ status, ok: status < 300, json: async () => payload, body: null });
      call.answerRaw = (r) => resolve(r);
    });
  };
  const ctx = vm.createContext({
    document, localStorage, fetch: fetchStub, window: { open: () => null },
    setInterval: () => 0, clearInterval() {}, setTimeout: () => 0, clearTimeout() {},
    AbortController, TextDecoder, console, Date, Math, JSON, Map, Set, Promise, Error, Number, String, Object, Array, RegExp,
    // Only when a test names the address the page was opened at (the launcher).
    ...(href ? {
      URL,
      location: { href, reload: () => { page.reloads++; } },
      sessionStorage: sessionThrows
        ? { getItem: () => { throw new Error('SecurityError'); }, setItem: () => { throw new Error('SecurityError'); } }
        : { getItem: (k) => page.session.get(k) ?? null, setItem: (k, v) => page.session.set(k, String(v)) },
      history: { replaceState: (_s, _t, u) => { page.replacedUrl = u; } },
    } : {}),
  });
  for (const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) vm.runInContext(m[1], ctx);
  page.settle = async () => { for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r)); };
  page.unlock = async (key) => {
    elements.get('keyInput').value = key;
    elements.get('keyGo').fire('click');
    await page.settle();
  };
  page.take = () => page.fetches.splice(0);
  await page.settle();
  return page;
}

const BOOT_URLS = ['/teamclaude/activity', '/teamclaude/logs', '/teamclaude/status'];

test('the /ui script sends no key on loopback, prompts on 401, then sends the key on every call', async () => {
  const html = injectUiHelpers(await readFile(UI, 'utf8'));
  // The page never builds a URL with a key in it, and has no EventSource left.
  assert.doesNotMatch(html, /new EventSource/);
  assert.doesNotMatch(html, /[?&](api_?key|key|token)=/i);
  // Every network call in the page script goes through api() (one raw fetch: api's own).
  const pageScript = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)][1][1];
  assert.equal(pageScript.match(/\bfetch\(/g).length, 1);
  assert.match(pageScript, /await fetch\(path, withKey\(!sent \? \{ redirect: 'manual', \.\.\.init \} : init, sent\)\)/);

  const page = await bootPage();
  // Boot: status + both streams, all keyless (a loopback page needs none).
  const boot = page.take();
  assert.deepEqual(boot.map(f => f.url).sort(), BOOT_URLS);
  assert.ok(boot.every(f => f.key === null), 'no key stored → no header');
  // The 401 brought up the prompt and hid the app.
  assert.equal(page.elements.get('keybox').style.display, 'block');
  assert.equal(page.elements.get('app').style.display, 'none');

  // Unlock: the key is stored in the shared slot and rides on every call.
  page.auto401 = false;
  await page.unlock('  the-key  ');
  assert.equal(page.store.get(KEY_STORAGE), 'the-key');
  assert.equal(page.elements.get('keybox').style.display, 'none');
  const after = page.take();
  assert.deepEqual(after.map(f => f.url).sort(), BOOT_URLS);
  assert.ok(after.every(f => f.key === 'the-key'), JSON.stringify(after));
  // A control action carries it too.
  page.elements.get('probeBtn').fire('click');
  await page.settle();
  assert.deepEqual(page.take().map(({ url, key }) => ({ url, key })), [{ url: '/teamclaude/probe', key: 'the-key' }]);
});

test('a late 401 for an old key does not erase the key entered since', async () => {
  const page = await bootPage();
  page.take();
  page.auto401 = false;
  await page.unlock('old-key');
  const oldCalls = page.take();
  assert.ok(oldCalls.every(f => f.key === 'old-key'));
  // The operator rotates: a 401 on one call brings the prompt back — after one
  // try without a key (an SSO session would have answered it), refused too…
  oldCalls[0].answer(401);
  await page.settle();
  const probe = page.take();
  assert.deepEqual(probe.map(({ url, key }) => ({ url, key })), [{ url: '/teamclaude/status', key: null }]);
  probe[0].answer(401);
  await page.settle();
  assert.equal(page.elements.get('keybox').style.display, 'block');
  assert.equal(page.store.has(KEY_STORAGE), false);
  await page.unlock('new-key');
  page.take();
  // …and the other calls made with the old key now come back 401 as well.
  for (const c of oldCalls.slice(1)) c.answer(401);
  await page.settle();
  assert.equal(page.store.get(KEY_STORAGE), 'new-key', 'a refusal of the old key leaves the new one');
  assert.equal(page.elements.get('keybox').style.display, 'none');
});

test('behind SSO a stale saved key is dropped without asking: the page carries on keyless', async () => {
  const page = await bootPage({ auto401: false });
  page.take();
  await page.unlock('stale-key');
  const keyed = page.take();
  keyed[0].answer(401);
  await page.settle();
  // One keyless try; the SSO session answers it, so no prompt, and the page
  // reconnects without a key.
  const probe = page.take();
  assert.deepEqual(probe.map(({ url, key }) => ({ url, key })), [{ url: '/teamclaude/status', key: null }]);
  probe[0].answer(200, { caller: { kind: 'operator', sso: 'jp' } });
  await page.settle();
  assert.notEqual(page.elements.get('keybox').style.display, 'block');
  assert.equal(page.store.has(KEY_STORAGE), false, 'the stale key is gone');
  const again = page.take();
  assert.deepEqual(again.map(f => f.url).sort(), BOOT_URLS);
  assert.ok(again.every(f => f.key === null), JSON.stringify(again));
});

test('signed in by SSO, the page sends no key — not even one read-only storage keeps returning', async () => {
  const page = await bootPage({ readOnlyStorage: 'stale-key', auto401: false });
  const boot = page.take();
  assert.ok(boot.every(f => f.key === 'stale-key'));
  boot[0].answer(401);
  await page.settle();
  const probe = page.take();
  assert.deepEqual(probe.map(({ url, key }) => ({ url, key })), [{ url: '/teamclaude/status', key: null }]);
  probe[0].answer(200, { caller: { kind: 'operator', sso: 'jp' } });
  await page.settle();
  const again = page.take();
  assert.ok(again.length > 0);
  assert.ok(again.every(f => f.key === null), JSON.stringify(again));
});

test('the keyless try refuses redirects, and a 200 that does not name an SSO user is not a sign-in', async () => {
  const page = await bootPage({ auto401: false });
  page.take();
  await page.unlock('stale-key');
  page.take()[0].answer(401);
  await page.settle();
  const probe = page.take();
  assert.equal(probe.length, 1);
  assert.equal(probe[0].redirect, 'error', 'an expired session redirects to the portal: that is a failure');
  // The sign-in page itself (or a loopback status with no SSO) answers 200 too.
  probe[0].answer(200, { caller: { kind: 'operator', client: null, refused: [] } });
  await page.settle();
  assert.equal(page.elements.get('keybox').style.display, 'block', 'the key box comes up');
});

test('a keyless page whose sign-in expired (a redirect to the portal) reloads once, not in a loop', async () => {
  // The ordinary SSO page: a fresh browser, no key stored, nothing refused yet.
  const page = await bootPage({ auto401: false, href: 'https://tc.realm.watch/ui' });
  const calls = page.take();
  assert.ok(calls.length > 0 && calls.every(c => c.key === null && c.redirect === 'manual'), JSON.stringify(calls));
  const expired = () => ({ type: 'opaqueredirect', status: 0, ok: false, json: async () => ({}), body: null });
  calls[0].answerRaw(expired());
  await page.settle();
  assert.equal(page.reloads, 1, 'reloads through the portal');
  // Another one within the minute (a front proxy that lets the page through
  // but redirects its requests) shows the error instead of reloading again.
  calls[1].answerRaw(expired());
  await page.settle();
  assert.equal(page.reloads, 1, 'no reload loop');
});

test('with sessionStorage blocked an expired sign-in asks instead of reloading (a reload could not be limited)', async () => {
  const page = await bootPage({ auto401: false, href: 'https://tc.realm.watch/ui', sessionThrows: true });
  page.take()[0].answerRaw({ type: 'opaqueredirect', status: 0, ok: false, json: async () => ({}), body: null });
  await page.settle();
  assert.equal(page.reloads, 0);
});

test('with localStorage blocked the entered key still works for the page', async () => {
  const page = await bootPage({ storageThrows: true });
  assert.equal(page.elements.get('keybox').style.display, 'block');
  page.take();
  page.auto401 = false;
  await page.unlock('mem-key');
  const after = page.take();
  assert.deepEqual(after.map(f => f.url).sort(), BOOT_URLS);
  assert.ok(after.every(f => f.key === 'mem-key'), JSON.stringify(after));
  assert.equal(page.elements.get('keybox').style.display, 'none');
});


test('both dashboards keep the key in the same localStorage slot', () => {
  assert.match(renderDashboardHtml(), new RegExp(`var KEY = ${JSON.stringify(KEY_STORAGE)};`));
});

test('a host that cannot restart or show logs says why on the page, and the button comes back', async () => {
  const page = await bootPage();
  page.take();
  page.auto401 = false;
  await page.unlock('k');
  const logs = page.take().find(f => f.url === '/teamclaude/logs');
  logs.answer(501, { error: 'logs unavailable: journalctl is not installed here; set service.logs to { "file": "<path>" }' });
  await page.settle();
  const logLines = page.elements.get('logBox').children.map(c => c.textContent);
  assert.ok(logLines.some(t => /journalctl is not installed here/.test(t)), JSON.stringify(logLines));

  page.elements.get('restartBtn').fire('click');
  await page.settle();
  const restart = page.take().find(f => f.url === '/teamclaude/restart');
  restart.answer(501, { restarting: false, error: 'restart unavailable: "systemctl" is not installed here; set service.restart' });
  await page.settle();
  assert.match(page.elements.get('restartStatus').textContent, /^Restart unavailable: .*set service\.restart/);
  assert.equal(page.elements.get('restartBtn').disabled, false);
});

test('a stale 401 after unlock does not leave the restart button stuck', async () => {
  const page = await bootPage();
  page.take();
  page.auto401 = false;
  await page.unlock('k2');
  page.take();
  page.elements.get('restartBtn').fire('click');
  await page.settle();
  const restart = page.take().find(f => f.url === '/teamclaude/restart');
  // A 401 for a key that is no longer the one in use: no prompt, but no restart either.
  page.elements.get('keyInput').value = 'k3';
  page.elements.get('keyGo').fire('click');
  await page.settle();
  restart.answer(401);
  await page.settle();
  assert.equal(page.elements.get('restartBtn').disabled, false);
  assert.notEqual(page.elements.get('restartStatus').textContent, 'Restarting…');
});

// ── Desktop launcher: /ui?ticket=… ─────────────────────────────

test('a launcher ticket leaves the address bar first, is redeemed before anything else, and its key is used from then on', async () => {
  const page = await bootPage({ href: 'https://tc.realm.watch/ui?ticket=TICKET-abc123', auto401: false });
  assert.equal(page.replacedUrl, '/ui', 'the ticket is gone from the address bar');
  const boot = page.take();
  assert.deepEqual(boot.map(f => f.url), ['/teamclaude/ui-ticket/redeem'], 'nothing else goes out before the ticket is redeemed');
  assert.equal(JSON.parse(boot[0].body).ticket, 'TICKET-abc123');
  boot[0].answer(200, { ok: true, key: 'operator-key' });
  await page.settle();
  assert.equal(page.store.get(KEY_STORAGE), 'operator-key');
  const after = page.take();
  assert.deepEqual(after.map(f => f.url).sort(), BOOT_URLS);
  assert.ok(after.every(f => f.key === 'operator-key'), JSON.stringify(after));
});

test('a spent launcher ticket falls back to the normal boot', async () => {
  const page = await bootPage({ href: 'https://tc.realm.watch/ui?ticket=SPENT', auto401: false });
  const [redeem] = page.take();
  redeem.answer(404, { ok: false });
  await page.settle();
  assert.equal(page.store.has(KEY_STORAGE), false);
  assert.deepEqual(page.take().map(f => f.url).sort(), BOOT_URLS);
});
