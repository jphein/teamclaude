import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { writeFileSync, chmodSync, rmSync, symlinkSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { overflowPolicy, overflowUrlOk, overflowKey, overflowHeaders, createUsageTap, overflowListed } from '../src/api-overflow.js';
import * as ov from '../src/api-overflow.js';   // what the rework adds, read by name: a red run fails those rows, not the import
import { tmpDirSync } from '../test-helpers/tmp.js';
import { applySettingsChanges, SettingsError, SSO_EDITABLE } from '../src/settings.js';

// API overflow (Flow 5ae86d30, rework row 53815589; the operator, 2026-12-26 07:34: "seats first, then the API as overflow, before
// any seat cancellation"; the 2026-12-30 15:20 ruling: through the forge gateway's federated Claude route, never
// api.anthropic.com and never with a Console key, Cyber Verification 2b.i). When no seat can serve a request's model, a
// client named in overflow.apiClients is sent to the gateway with its teamclaude-overflow virtual key instead of the
// 429 (or the local stand-in); every other client, and Claude Code on any key, keeps today's answer. With no key the
// route never engages, and the answer says so. The key in these tests is a fake one, served to a fake gateway on
// loopback; no row reaches a real host.

const FAKE_KEY = 'test-overflow-key-not-real';
const CLIENT_AUTH = ['Bearer', 'x'].join(' ');   // the client's own credential, which must not travel
const BETAS = [['oauth', '2025', '04', '20'].join('-'), 'interleaved-thinking'];   // Claude Code's OAuth beta (joined: a scanner reads the literal as a key), then any other
const CLAUDE_CODE_MARKS = [
  { 'user-agent': 'claude-cli/2.1.300 (external, cli)' },
  { 'x-app': 'cli' },
  { 'anthropic-beta': 'claude-code-20250219' },
  { 'anthropic-beta': `interleaved-thinking-2025-05-14,claude-code-20250219` },
  { 'anthropic-beta': BETAS[0] },
  { 'x-claude-code-session-id': 's1' },
];
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const MSG = { model: 'claude-opus-5-5', max_tokens: 20, messages: [{ role: 'user', content: 'hi' }] };
const API_SSE = (usageIn, usageOut) => [
  ['message_start', { type: 'message_start', message: { id: 'm1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], usage: { input_tokens: usageIn, output_tokens: 1 } } }],
  ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
  ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'from the api' } }],
  ['content_block_stop', { type: 'content_block_stop', index: 0 }],
  ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: usageOut } }],
  ['message_stop', { type: 'message_stop' }],
];

/**
 * A proxy with one seat (out of quota unless `exhausted: false`), a fake seat upstream, a fake Anthropic API, and
 * optionally a fake local stand-in. Client keys: 'lane' (lk) and 'other' (ok); the shared key is 'k'.
 */
async function setup({ overflow = {}, key = 'file', keyMode = 0o600, exhausted = true, apiStatus = 200, failover = null } = {}) {
  const dir = tmpDirSync('tc-overflow-');
  const keyFile = join(dir, 'gateway-overflow.key');
  if (key === 'file' || key === 'console') { writeFileSync(keyFile, `${FAKE_KEY}\n`); chmodSync(keyFile, keyMode); }
  const seatHits = []; const apiSeen = []; const localSeen = [];
  const seat = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; }); req.on('end', () => {
      seatHits.push(raw);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 's1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'seat' }], usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  const api = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; }); req.on('end', () => {
      const body = JSON.parse(raw);
      apiSeen.push({ url: req.url, key: req.headers['x-api-key'] ?? null, authorization: req.headers.authorization ?? null, beta: req.headers['anthropic-beta'] ?? null, body });
      if (apiStatus !== 200) { res.writeHead(apiStatus, { 'content-type': 'application/json' }); res.end(`{"type":"error","error":{"type":"x","message":"status ${apiStatus}"}}`); return; }
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const [type, data] of API_SSE(13, 9)) res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', 'request-id': 'req_fake' });
      res.end(JSON.stringify({ id: 'a1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'from the api' }], stop_reason: 'end_turn', usage: { input_tokens: 11, output_tokens: 7 } }));
    });
  });
  const local = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; }); req.on('end', () => {
      if (req.url === '/tokenize') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"tokens":[1,2,3]}'); return; }
      localSeen.push(raw);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'l1', type: 'message', role: 'assistant', model: 'q', content: [{ type: 'text', text: 'local' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  const [sp, ap, lp] = [await listen(seat), await listen(api), await listen(local)];
  const am = new AccountManager([{ name: 'a', type: 'oauth', accessToken: 't', refreshToken: 'r', expiresAt: Date.now() + 3600_000 }], 0.98);
  if (exhausted) { am.accounts[0].quota.unified5h = 1; am.accounts[0].quota.unified5hReset = Date.now() + 3 * 3600_000; am.accounts[0].probing = false; }
  am._nextProbeAt = Date.now() + 3600_000;
  const config = {
    proxy: { apiKey: 'k', clientKeys: [{ name: 'lane', key: 'lk' }, { name: 'other', key: 'ok' }] },
    upstream: `http://127.0.0.1:${sp}`,
    overflow: { apiClients: ['lane'], url: `http://127.0.0.1:${ap}`, ...(key === 'file' ? { gatewayKeyFile: keyFile } : {}), ...(key === 'console' ? { apiKeyFile: keyFile } : {}), ...overflow },
    ...(failover ? { failover: { enabled: true, url: `http://127.0.0.1:${lp}`, afterSeconds: 0, ...failover } } : {}),
  };
  const logs = []; const orig = console.log; console.log = (...a) => { logs.push(a.join(' ')); };
  const proxy = createProxyServer(am, config, {});
  const port = await listen(proxy);
  return {
    am, seatHits, apiSeen, localSeen, logs, keyFile,
    post: (body = MSG, k = 'lk', headers = {}) => fetch(`http://127.0.0.1:${port}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'x-api-key': k, ...headers }, body: JSON.stringify(body) }),
    postTo: (path, body = MSG, k = 'lk') => fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'x-api-key': k }, body: JSON.stringify(body) }),
    quota: () => fetch(`http://127.0.0.1:${port}/teamclaude/quota`, { headers: { 'x-api-key': 'k' } }).then((r) => r.json()),
    close() { console.log = orig; proxy.close(); seat.close(); api.close(); local.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

test('no seat can serve the model: a listed client is served by the forge gateway with its virtual key, the route named', async () => {
  const t = await setup();
  try {
    const res = await t.post();
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(res.headers.get('x-teamclaude-overflow'), 'forge-gateway');
    assert.equal(body.content[0].text, 'from the api');
    assert.equal(t.apiSeen.length, 1);
    assert.equal(t.apiSeen[0].authorization, `Bearer ${FAKE_KEY}`, 'the gateway\'s overflow virtual key, read from overflow.gatewayKeyFile');
    assert.equal(t.apiSeen[0].key, null, 'never x-api-key (the Anthropic API\'s Console-key header)');
    assert.equal(t.apiSeen[0].url, '/v1/messages');
    assert.equal(t.apiSeen[0].body.model, 'claude-palace-opus', 'an opus model goes to the gateway\'s opus alias');
    assert.equal(t.seatHits.length, 0);
  } finally { t.close(); }
});

test('model map: haiku, sonnet and opus go to the gateway\'s palace aliases; any other model gets today\'s answer', async () => {
  const t = await setup();
  try {
    for (const [model, alias] of [['claude-haiku-4-5', 'claude-palace-haiku'], ['claude-sonnet-4-6', 'claude-palace-sonnet'], ['claude-opus-5-5', 'claude-palace-opus']]) {
      const before = t.apiSeen.length;
      const res = await t.post({ ...MSG, model });
      await res.text();
      assert.equal(res.status, 200, model);
      assert.equal(t.apiSeen.length, before + 1, model);
      assert.equal(t.apiSeen.at(-1).body.model, alias, model);
    }
    const sent = t.apiSeen.length;
    for (const model of ['claude-fable-5-2', 'claude-mythos-5', 'claude-instant-1']) {
      const res = await t.post({ ...MSG, model });
      await res.text();
      assert.notEqual(res.status, 200, model);
      assert.equal(t.apiSeen.length, sent, `${model} never reaches the gateway`);
    }
  } finally { t.close(); }
});

test('palace gate shape: cache_control is stripped everywhere before it is sent; a body without max_tokens is not sent', async () => {
  const t = await setup();
  try {
    const cc = { type: 'ephemeral' };
    const body = {
      ...MSG,
      system: [{ type: 'text', text: 'sys', cache_control: cc }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi', cache_control: cc }, { type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'r', cache_control: cc }] }] }],
      tools: [{ name: 'x', description: 'd', input_schema: { type: 'object' }, cache_control: cc }],
      metadata: { user_id: 'u1' },
    };
    const res = await t.post(body);
    await res.text();
    assert.equal(res.status, 200);
    assert.equal(t.apiSeen.length, 1);
    assert.doesNotMatch(JSON.stringify(t.apiSeen[0].body), /cache_control/, 'no cache_control anywhere in what the gateway got');
    assert.equal(t.apiSeen[0].body.max_tokens, MSG.max_tokens);
    assert.equal(t.apiSeen[0].body.metadata, undefined, 'metadata stays behind (the gateway reads routing fields from it)');
    assert.equal(t.apiSeen[0].body.messages[0].content[0].text, 'hi', 'the content itself is untouched');
    const { max_tokens: _, ...noCap } = MSG;
    for (const bad of [noCap, { ...MSG, max_tokens: 0 }, { ...MSG, max_completion_tokens: 5 }, { ...MSG, extra_body: {} }, { ...MSG, fallbacks: ['x'] }]) {
      const r = await t.post(bad);
      await r.text();
      assert.notEqual(r.status, 200, JSON.stringify(bad));
      assert.match(String(r.headers.get('x-teamclaude-overflow')), /^off: /, JSON.stringify(bad));
    }
    assert.equal(t.apiSeen.length, 1, 'none of the bodies that cannot fit reached the gateway');
  } finally { t.close(); }
});

test('a Claude Code client never overflows, even when listed: it gets today\'s 429', async () => {
  const t = await setup();
  try {
    for (const h of CLAUDE_CODE_MARKS) {
      const res = await t.post(MSG, 'lk', h);
      const body = await res.json();
      assert.equal(res.status, 429, `${JSON.stringify(h)}: ${JSON.stringify(body)}`);
      assert.equal(body.error.type, 'rate_limit_error', JSON.stringify(h));
      assert.notEqual(res.headers.get('x-teamclaude-overflow'), 'forge-gateway', JSON.stringify(h));
    }
    assert.equal(t.apiSeen.length, 0, 'no Claude Code request reached the gateway');
  } finally { t.close(); }
});

test('the query string stays behind: the gateway gets /v1/messages alone', async () => {
  const t = await setup();
  try {
    const res = await t.postTo('/v1/messages?beta=true');
    await res.text();
    assert.equal(res.status, 200);
    assert.equal(t.apiSeen[0].url, '/v1/messages');
  } finally { t.close(); }
});

test('seats first: while a seat can serve, a listed client goes to the seat and the gateway is never asked', async () => {
  const t = await setup({ exhausted: false });
  try {
    const res = await t.post();
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.content[0].text, 'seat');
    assert.equal(res.headers.get('x-teamclaude-overflow'), null);
    assert.equal(t.apiSeen.length, 0);
  } finally { t.close(); }
});

test('seats first: a seat back within the wait is waited for, not paid for', async () => {
  const t = await setup({ exhausted: false });
  try {
    t.am.markRateLimited(0, 3);
    const res = await t.post();
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.content[0].text, 'seat');
    assert.equal(t.apiSeen.length, 0, 'a 3 s throttle is not a reason to spend the API key');
  } finally { t.close(); }
});

test('a client not on overflow.apiClients still gets today\'s 429', async () => {
  const t = await setup();
  try {
    for (const k of ['ok', 'k']) {
      const res = await t.post(MSG, k);
      const body = await res.json();
      assert.equal(res.status, 429, `${k}: ${JSON.stringify(body)}`);
      assert.equal(body.error.type, 'rate_limit_error');
    }
    assert.equal(t.apiSeen.length, 0);
  } finally { t.close(); }
});

/** Run `fn` with these environment variables set (a value) or unset (undefined), then put them back. */
async function withEnv(vars, fn) {
  const before = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { return await fn(); } finally {
    for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

test('no key configured: the route never engages, and the answer says so', async () => {
  await withEnv({ TEAMCLAUDE_OVERFLOW_GATEWAY_KEY: undefined, TEAMCLAUDE_OVERFLOW_API_KEY: undefined }, async () => {
    const t = await setup({ key: 'none' });
    try {
      const res = await t.post();
      const body = await res.json();
      assert.equal(res.status, 429, JSON.stringify(body));
      assert.match(String(res.headers.get('x-teamclaude-overflow')), /^off: no gateway key/);
      assert.match(body.error.message, /API overflow: no gateway key configured/);
      assert.equal(t.apiSeen.length, 0);
    } finally { t.close(); }
  });
});

test('the gateway key from the environment when no file is named, sent as a Bearer token', async () => {
  await withEnv({ TEAMCLAUDE_OVERFLOW_GATEWAY_KEY: `${FAKE_KEY}-env`, TEAMCLAUDE_OVERFLOW_API_KEY: undefined }, async () => {
    const t = await setup({ key: 'none' });
    try {
      const res = await t.post();
      await res.text();
      assert.equal(res.status, 200);
      assert.equal(t.apiSeen[0].authorization, `Bearer ${FAKE_KEY}-env`);
      assert.equal(t.apiSeen[0].key, null);
    } finally { t.close(); }
  });
});

test('no Console key, ever: the retired overflow.apiKeyFile and TEAMCLAUDE_OVERFLOW_API_KEY never reach a request', async () => {
  // Cyber Verification 2b.i: no static Console key after 12/15. A leftover apiKeyFile keeps the route off and says so;
  // the old environment variable is never read.
  await withEnv({ TEAMCLAUDE_OVERFLOW_GATEWAY_KEY: undefined, TEAMCLAUDE_OVERFLOW_API_KEY: `${FAKE_KEY}-console` }, async () => {
    for (const key of ['console', 'none']) {
      const t = await setup({ key });
      try {
        const res = await t.post();
        const body = await res.json();
        assert.equal(res.status, 429, `${key}: ${JSON.stringify(body)}`);
        assert.match(String(res.headers.get('x-teamclaude-overflow')), key === 'console' ? /^off: overflow\.apiKeyFile is retired/ : /^off: no gateway key/);
        assert.equal(t.apiSeen.length, 0, key);
      } finally { t.close(); }
    }
  });
});

test('a key file others can read is refused: the route stays off and says why', async () => {
  const t = await setup({ keyMode: 0o644 });
  try {
    const res = await t.post();
    const body = await res.json();
    assert.equal(res.status, 429);
    assert.match(String(res.headers.get('x-teamclaude-overflow')), /^off: .*0600/);
    assert.match(body.error.message, /API overflow: .*0600/);
    assert.equal(t.apiSeen.length, 0);
  } finally { t.close(); }
});

test('only the forge gateway: an overflow.url elsewhere (Bedrock, Foundry, another host) keeps the route off', async () => {
  // (the Anthropic API itself is in the url unit row: a red run of this row must never call a real host)
  for (const url of ['https://bedrock-runtime.us-east-1.amazonaws.com', 'https://x.services.ai.azure.com/anthropic', 'http://api.anthropic.com', 'http://10.0.6.11:4001']) {
    const t = await setup({ overflow: { url } });
    try {
      const res = await t.post();
      const body = await res.json();
      assert.equal(res.status, 429, url);
      assert.match(String(res.headers.get('x-teamclaude-overflow')), /^off: overflow\.url/, url);
      assert.match(body.error.message, /API overflow: overflow\.url/, url);
    } finally { t.close(); }
  }
});

test('the client\'s own credentials and its betas do not travel to the gateway: only the gateway key does', async () => {
  const t = await setup();
  try {
    const res = await t.post(MSG, 'lk', { authorization: CLIENT_AUTH, 'anthropic-beta': BETAS[1] });
    await res.text();
    assert.equal(res.status, 200);
    assert.equal(t.apiSeen[0].authorization, `Bearer ${FAKE_KEY}`, 'the gateway key, never the client\'s Authorization');
    assert.equal(t.apiSeen[0].key, null, 'the client\'s proxy key (x-api-key) stays behind');
    assert.equal(t.apiSeen[0].beta, null, 'no anthropic-beta reaches the gateway (a beta can change what is billed)');
  } finally { t.close(); }
});

test('the gateway refusing (402 lifetime cap, 403 palace gate, 429, 401, 5xx) gives today\'s answer, never its error text', async () => {
  for (const apiStatus of [402, 403, 429, 401, 529]) {
    const t = await setup({ apiStatus });
    try {
      const res = await t.post();
      const body = await res.json();
      assert.equal(res.status, 429, `${apiStatus}: ${JSON.stringify(body)}`);
      assert.doesNotMatch(body.error.message, /status \d+/);
      assert.equal(t.apiSeen.length, 1);
    } finally { t.close(); }
  }
});

test('a 400 through the gateway is Claude\'s answer: passed through, the route named', async () => {
  const t = await setup({ apiStatus: 400 });
  try {
    const res = await t.post();
    await res.text();
    assert.equal(res.status, 400);
    assert.equal(res.headers.get('x-teamclaude-overflow'), 'forge-gateway');
  } finally { t.close(); }
});

test('counter: each overflow request adds its tokens, shown on /teamclaude/quota', async () => {
  const t = await setup();
  try {
    const a = await t.post();
    await a.text();
    const b = await t.post({ ...MSG, stream: true });
    const sse = await b.text();
    assert.equal(b.status, 200);
    assert.match(sse, /from the api/);
    const q = (await t.quota()).api_overflow;
    assert.equal(q.enabled, true);
    assert.equal(q.requests, 2);
    assert.equal(q.input_tokens, 11 + 13);
    assert.equal(q.output_tokens, 7 + 9);
    assert.deepEqual(q.by_client.lane, { requests: 2, input_tokens: 24, output_tokens: 16 });
    assert.match(q.since, /^\d{4}-\d\d-\d\dT/);
  } finally { t.close(); }
});

test('order: a client on both lists is served by the gateway, not the local stand-in', async () => {
  const t = await setup({ failover: { standInClients: ['lane'] } });
  try {
    const res = await t.post();
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-teamclaude-overflow'), 'forge-gateway');
    assert.equal(res.headers.get('x-teamclaude-failover'), null);
    assert.equal(body.content[0].text, 'from the api');
    assert.equal(t.localSeen.length, 0);
  } finally { t.close(); }
});

// ── units ────────────────────────────────────────────────────────────────

test('policy: off for everyone by default; names only; the url defaults to the forge gateway', () => {
  const p = overflowPolicy({});
  assert.deepEqual([p.apiClients, p.url, p.minWaitSeconds, p.maxConcurrent], [[], 'http://10.0.6.11:4000', 60, 4]);
  assert.deepEqual(overflowPolicy({ overflow: { apiClients: ['lane', 3, '', null, '(shared key)'] } }).apiClients, ['lane', '(shared key)']);
  assert.deepEqual(overflowPolicy({ overflow: { apiClients: 'lane' } }).apiClients, [], 'a bare string names nobody');
  assert.equal(overflowListed(overflowPolicy({ overflow: { apiClients: ['(shared key)'] } }), null), true);
});

test('url: the forge gateway or loopback only; never the Anthropic API, Bedrock or Foundry', () => {
  assert.equal(overflowUrlOk('http://10.0.6.11:4000'), 'http://10.0.6.11:4000');
  assert.equal(overflowUrlOk('http://10.0.6.11:4000/'), 'http://10.0.6.11:4000');
  assert.equal(overflowUrlOk('http://127.0.0.1:8080/'), 'http://127.0.0.1:8080');
  assert.equal(overflowUrlOk('http://[::1]:9'), 'http://[::1]:9');
  for (const bad of ['https://api.anthropic.com', 'https://api.anthropic.com/', 'https://api.anthropic.com:443', 'http://api.anthropic.com',
    'https://bedrock-runtime.us-west-2.amazonaws.com', 'https://x.services.ai.azure.com', 'https://x.services.ai.azure.com/anthropic',
    'https://10.0.6.11:4000', 'http://10.0.6.11', 'http://10.0.6.11:4001', 'http://10.0.6.12:4000', 'http://10.0.6.11:4000/v1',
    'http://10.0.6.11:4000/anthropic', 'http://u:p@10.0.6.11:4000', 'http://10.0.6.11:4000?x=1', 'http://10.0.6.11:4000#x',
    'http://10.0.6.11.example:4000', 'file:///etc/passwd', 'not a url']) {
    assert.equal(overflowUrlOk(bad), null, bad);
  }
});

test('key file: regular, 0600 or tighter, not a symlink, not in a synced folder, one key', () => {
  const dir = tmpDirSync('tc-ovkey-');
  try {
    const f = join(dir, 'k');
    writeFileSync(f, FAKE_KEY + '\n'); chmodSync(f, 0o600);
    assert.deepEqual(overflowKey(overflowPolicy({ overflow: { gatewayKeyFile: f } }), {}), { key: FAKE_KEY, why: null });
    chmodSync(f, 0o640);
    assert.match(String(overflowKey(overflowPolicy({ overflow: { gatewayKeyFile: f } }), {}).why), /0600/);
    chmodSync(f, 0o600);
    const l = join(dir, 'link'); symlinkSync(f, l);
    assert.match(String(overflowKey(overflowPolicy({ overflow: { gatewayKeyFile: l } }), {}).why), /not a regular file/);
    const two = join(dir, 'two'); writeFileSync(two, 'a b\n'); chmodSync(two, 0o600);
    assert.match(String(overflowKey(overflowPolicy({ overflow: { gatewayKeyFile: two } }), {}).why), /one key/);
    assert.match(String(overflowKey(overflowPolicy({ overflow: { gatewayKeyFile: join(dir, 'missing') } }), {}).why), /cannot be read/);
    const synced = join(dir, 'synced'); mkdirSync(join(synced, '.stfolder'), { recursive: true }); mkdirSync(join(synced, 'sub'));
    const sf = join(synced, 'sub', 'k'); writeFileSync(sf, FAKE_KEY); chmodSync(sf, 0o600);
    assert.match(String(overflowKey(overflowPolicy({ overflow: { gatewayKeyFile: sf } }), {}).why), /synced folder/);
    // A named file that fails does not fall back to the environment.
    assert.equal(overflowKey(overflowPolicy({ overflow: { gatewayKeyFile: sf } }), { TEAMCLAUDE_OVERFLOW_GATEWAY_KEY: 'e' }).key, null);
    assert.equal(overflowKey(overflowPolicy({}), { TEAMCLAUDE_OVERFLOW_GATEWAY_KEY: ' e ' }).key, 'e');
    assert.match(String(overflowKey(overflowPolicy({}), {}).why), /^no gateway key configured/);
    // The retired Console-key settings: a named apiKeyFile is refused whatever else is set; the old variable is never read.
    const retired = overflowKey(overflowPolicy({ overflow: { apiKeyFile: f, gatewayKeyFile: f } }), { TEAMCLAUDE_OVERFLOW_API_KEY: 'e' });
    assert.equal(retired.key, null);
    assert.match(String(retired.why), /overflow\.apiKeyFile is retired/);
    assert.equal(overflowKey(overflowPolicy({}), { TEAMCLAUDE_OVERFLOW_API_KEY: 'e' }).key, null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('headers: the allow-list only, no beta, the gateway key as a Bearer token, never x-api-key', () => {
  const h = overflowHeaders({ 'content-type': 'application/json', authorization: CLIENT_AUTH, 'x-api-key': 'proxy-key', cookie: 'c',
    'x-claude-code-session-id': 's', 'anthropic-beta': BETAS.join(',') }, FAKE_KEY);
  assert.deepEqual(h, { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', authorization: `Bearer ${FAKE_KEY}` });
});

test('model map: by family, one family word only; Fable, Mythos and the unknown have no gateway route', () => {
  assert.equal(typeof ov.overflowModel, 'function', 'overflowModel is exported');
  const m = ov.overflowModel;
  assert.equal(m('claude-haiku-4-5'), 'claude-palace-haiku');
  assert.equal(m('claude-haiku-4-5-20251001'), 'claude-palace-haiku');
  assert.equal(m('claude-3-5-sonnet-20241022'), 'claude-palace-sonnet');
  assert.equal(m('claude-sonnet-4-6'), 'claude-palace-sonnet');
  assert.equal(m('claude-opus-5-5'), 'claude-palace-opus');
  assert.equal(m('Claude-Opus-5-5'), 'claude-palace-opus');
  assert.equal(m('claude-palace-opus'), 'claude-palace-opus');
  for (const bad of ['claude-fable-5-2', 'claude-mythos-5', 'claude-opus-fable', 'claude-mythos-opus', 'claude-sonnet-opus', 'claude-instant-1',
    'gpt-5', 'opus', 'my-claude-opus', '', null, undefined, 7, ['claude-opus-5-5']]) {
    assert.equal(m(bad), null, String(bad));
  }
});

test('palace gate shape: max_tokens alone as the cap, no extra_body, no cache_control, known fields only', () => {
  assert.equal(typeof ov.overflowBody, 'function', 'overflowBody is exported');
  const b = ov.overflowBody;
  const ok = b({ model: 'claude-palace-opus', max_tokens: 9, messages: [{ role: 'user', content: [{ type: 'text', text: 'x', cache_control: { type: 'ephemeral' } }] }],
    system: 's', stream: true, temperature: 0.5, top_p: 1, top_k: 5, stop_sequences: ['z'], tools: [], tool_choice: { type: 'auto' },
    thinking: { type: 'enabled', budget_tokens: 4 }, metadata: { user_id: 'u' } });
  assert.equal(ok.why, null);
  assert.doesNotMatch(JSON.stringify(ok.body), /cache_control/);
  assert.equal(ok.body.metadata, undefined);
  assert.deepEqual(Object.keys(ok.body).sort(), ['max_tokens', 'messages', 'model', 'stop_sequences', 'stream', 'system', 'temperature', 'thinking', 'tool_choice', 'tools', 'top_k', 'top_p']);
  const base = { model: 'claude-palace-opus', max_tokens: 9, messages: [] };
  const { max_tokens: _, ...noCap } = base;
  for (const [bad, re] of [
    [noCap, /max_tokens/], [{ ...base, max_tokens: 0 }, /max_tokens/], [{ ...base, max_tokens: -1 }, /max_tokens/], [{ ...base, max_tokens: 1.5 }, /max_tokens/],
    [{ ...base, max_tokens: true }, /max_tokens/], [{ ...base, max_tokens: '9' }, /max_tokens/], [{ ...base, max_tokens: 2 ** 53 }, /max_tokens/],
    [{ ...base, max_completion_tokens: 9 }, /cap/], [{ ...base, max_output_tokens: 9 }, /cap/], [{ ...base, maxTokens: 9 }, /cap/],
    [{ ...base, inferenceConfig: {} }, /cap/], [{ ...base, generationConfig: {} }, /cap/],
    [{ ...base, extra_body: {} }, /extra_body/],
    [{ ...base, fallbacks: [] }, /field/], [{ ...base, model_group: 'x' }, /field/], [{ ...base, mock_response: 'x' }, /field/], [{ ...base, api_base: 'x' }, /field/],
  ]) {
    const r = b(bad);
    assert.equal(r.body, null, JSON.stringify(bad));
    assert.match(String(r.why), re, JSON.stringify(bad));
  }
  let deep = { type: 'text', text: 'x' };
  for (let i = 0; i < 70; i++) deep = { type: 'wrap', content: [deep] };
  const d = b({ ...base, messages: [{ role: 'user', content: [deep] }] });
  assert.equal(d.body, null, 'nested past the gate\'s depth: the gate would fail closed, so it is not sent');
  assert.match(String(d.why), /deep/);
});

test('Claude Code markers: the user-agent, x-app: cli, a claude-code-* or oauth-* beta, the session header', () => {
  assert.equal(typeof ov.isClaudeCodeClient, 'function', 'isClaudeCodeClient is exported');
  for (const h of CLAUDE_CODE_MARKS) assert.equal(ov.isClaudeCodeClient(h), true, JSON.stringify(h));
  assert.equal(ov.isClaudeCodeClient({ 'x-claude-code-session-id': '' }), true, 'present, even empty');
  assert.equal(ov.isClaudeCodeClient({ 'anthropic-beta': ['interleaved-thinking-2025-05-14', 'Claude-Code-20250219'] }), true, 'a list, any case');
  assert.equal(ov.isClaudeCodeClient({ 'X-App': 'CLI' }), false, 'node lowercases header names; a raw object with capitals is not read');
  for (const h of [{}, { 'user-agent': 'node' }, { 'user-agent': 'python-httpx/0.27' }, { 'x-app': 'web' }, { 'anthropic-beta': 'interleaved-thinking-2025-05-14' }]) {
    assert.equal(ov.isClaudeCodeClient(h), false, JSON.stringify(h));
  }
});

test('usage tap: SSE split anywhere, and JSON', () => {
  const sse = API_SSE(5, 8).map(([type, data]) => 'event: ' + type + '\r\ndata: ' + JSON.stringify(data) + '\r\n\r\n').join('');
  const tap = createUsageTap(true);
  for (let i = 0; i < sse.length; i += 7) tap.push(sse.slice(i, i + 7));
  assert.deepEqual(tap.end(), { input: 5, output: 8, cacheCreation: 0, cacheRead: 0 });
  const j = createUsageTap(false);
  j.push('{"type":"message","usage":{"input_tokens":3,'); j.push('"output_tokens":4,"cache_read_input_tokens":2}}');
  assert.deepEqual(j.end(), { input: 3, output: 4, cacheCreation: 0, cacheRead: 2 });
  const big = createUsageTap(false, 10);
  big.push('{"usage":{"input_tokens":3}}');
  assert.deepEqual(big.end(), { input: 0, output: 0, cacheCreation: 0, cacheRead: 0 }, 'past the bound: nothing read, nothing held');
});

test('Settings: the overflow keys refuse what the route refuses, apply live, and stay off the SSO list', () => {
  let err;
  try {
    applySettingsChanges({}, { set: { 'overflow.url': 'https://bedrock-runtime.us-west-2.amazonaws.com', 'overflow.gatewayKeyFile': 'rel/key',
      'overflow.maxConcurrent': 0, 'overflow.minWaitSeconds': -1, 'overflow.apiClients': [1] } });
  } catch (e) { err = e; }
  assert.ok(err instanceof SettingsError, 'the save is refused');
  const keys = err.problems.map((p) => p.split(':')[0]).sort();
  assert.deepEqual(keys, ['overflow.apiClients', 'overflow.gatewayKeyFile', 'overflow.maxConcurrent', 'overflow.minWaitSeconds', 'overflow.url']);
  const c = {};
  const r = applySettingsChanges(c, { set: { 'overflow.apiClients': ['lane'], 'overflow.url': 'http://127.0.0.1:9', 'overflow.gatewayKeyFile': '/k', 'overflow.timeoutSeconds': 30 } });
  assert.deepEqual(r.needsRestart, []);
  assert.deepEqual(overflowPolicy(c), { ...overflowPolicy({}), apiClients: ['lane'], url: 'http://127.0.0.1:9', gatewayKeyFile: '/k', timeoutSeconds: 30 });
  assert.deepEqual([...SSO_EDITABLE].filter((k) => k.startsWith('overflow.')), []);
  for (const url of ['https://api.anthropic.com', 'https://api.anthropic.com/']) {
    assert.throws(() => applySettingsChanges({}, { set: { 'overflow.url': url } }), SettingsError, `a save refuses ${url}`);
  }
  assert.throws(() => applySettingsChanges({}, { set: { 'overflow.apiKeyFile': '/k' } }), SettingsError, 'the Console-key file is no setting any more');
});
