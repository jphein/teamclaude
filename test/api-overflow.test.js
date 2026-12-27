import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDirSync } from '../test-helpers/tmp.js';
import { overflowPolicy, overflowAllowsModel, overflowFailure, defaultOverflowKeyFile, OVERFLOW_KEY_NAME, overflowAllowsClient, readOverflowKey, isOverflowPath, overflowHeaders, overflowFailed, UsageTap, RouteStats, API_ORIGIN } from '../src/api-overflow.js';
import { overflowText } from '../src/dashboard.js';
import * as AO from '../src/api-overflow.js';

// The key here is an obvious fake that matches no real key pattern.
const FAKE_KEY = 'fake-overflow-key-for-tests-only';

test('overflowPolicy: off unless enabled; the key file defaults beside the config; every client by default once on', () => {
  assert.equal(overflowPolicy({}).enabled, false);
  assert.equal(overflowPolicy({}, '/cfg/teamclaude-api-overflow.key').keyFile, null, 'off: no key file named');
  const dflt = overflowPolicy({ overflow: { enabled: true } }, '/cfg/teamclaude-api-overflow.key');
  assert.equal(dflt.enabled, true, 'enabled alone is enough');
  assert.equal(dflt.keyFile, '/cfg/teamclaude-api-overflow.key', 'the default key file');
  assert.equal(overflowPolicy({ overflow: { keyFile: '/k' } }).enabled, false, 'not enabled');
  const p = overflowPolicy({ overflow: { enabled: true, keyFile: ' /run/k ' } });
  assert.equal(p.enabled, true);
  assert.equal(p.keyFile, '/run/k');
  assert.equal(p.clients, null);
  assert.equal(overflowAllowsClient(p, 'any-lane'), true);
  assert.equal(overflowAllowsClient(p, null), true);
  const named = overflowPolicy({ overflow: { enabled: true, keyFile: '/k', clients: ['lane-a'], excludeClients: ['lane-b'] } });
  assert.equal(overflowAllowsClient(named, 'lane-a'), true);
  assert.equal(overflowAllowsClient(named, 'lane-c'), false);
  assert.equal(overflowAllowsClient(named, 'lane-b'), false);
  assert.equal(overflowAllowsClient(overflowPolicy({ overflow: { enabled: true, keyFile: '/k', excludeClients: ['(shared key)'] } }), null), false);
});

test('defaultOverflowKeyFile: teamclaude-api-overflow.key in the config file directory', () => {
  assert.equal(OVERFLOW_KEY_NAME, 'teamclaude-api-overflow.key');
  const saved = { a: process.env.TEAMROUTER_CONFIG, b: process.env.TEAMCLAUDE_CONFIG };
  try {
    delete process.env.TEAMROUTER_CONFIG;
    process.env.TEAMCLAUDE_CONFIG = '/srv/proxy-cfg/teamclaude.json';
    assert.equal(defaultOverflowKeyFile(), '/srv/proxy-cfg/teamclaude-api-overflow.key');
    assert.equal(overflowPolicy({ overflow: { enabled: true } }).keyFile, '/srv/proxy-cfg/teamclaude-api-overflow.key', 'the policy uses it when keyFile is unset');
    assert.equal(overflowPolicy({ overflow: { enabled: true, keyFile: '/elsewhere/k' } }).keyFile, '/elsewhere/k', 'a named keyFile wins');
  } finally {
    for (const [k, v] of [['TEAMROUTER_CONFIG', saved.a], ['TEAMCLAUDE_CONFIG', saved.b]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test('the API origin is the Anthropic API, a constant', () => {
  assert.equal(API_ORIGIN, 'https://api.anthropic.com');
  const p = overflowPolicy({ overflow: { enabled: true, keyFile: '/k', url: 'https://example.invalid', origin: 'https://example.invalid' } });
  assert.equal(Object.values(p).some((v) => typeof v === 'string' && v.includes('example.invalid')), false, 'no config field moves the key');
});

test('readOverflowKey: absolute, regular, 0600 or tighter, one token; the reason never holds the key', () => {
  const dir = tmpDirSync('tc-ovk-');
  try {
    const f = path.join(dir, 'k');
    fs.writeFileSync(f, `  ${FAKE_KEY}\n`, { mode: 0o600 }); fs.chmodSync(f, 0o600);
    assert.deepEqual(readOverflowKey(f), { ok: true, key: FAKE_KEY });
    fs.chmodSync(f, 0o400);
    assert.equal(readOverflowKey(f).ok, true, '0400 is tighter');
    fs.chmodSync(f, 0o640);
    const g = readOverflowKey(f);
    assert.equal(g.ok, false); assert.match(/** @type {any} */ (g).why, /readable by others \(mode 640/);
    fs.chmodSync(f, 0o600);
    assert.match(/** @type {any} */ (readOverflowKey('relative/k')).why, /not an absolute path/);
    assert.match(/** @type {any} */ (readOverflowKey(path.join(dir, 'none'))).why, /ENOENT/);
    assert.match(/** @type {any} */ (readOverflowKey(dir)).why, /not a regular file/);
    assert.match(/** @type {any} */ (readOverflowKey(null)).why, /no overflow.keyFile/);
    const l = path.join(dir, 'link'); fs.symlinkSync(f, l);
    assert.match(/** @type {any} */ (readOverflowKey(l)).why, /not a regular file/, 'a symlink is not followed');
    fs.writeFileSync(f, '\n'); assert.match(/** @type {any} */ (readOverflowKey(f)).why, /empty/);
    fs.writeFileSync(f, `${FAKE_KEY} extra\n`);
    const two = readOverflowKey(f);
    assert.match(/** @type {any} */ (two).why, /does not hold one key/);
    assert.ok(!/** @type {any} */ (two).why.includes(FAKE_KEY));
    fs.writeFileSync(f, 'x'.repeat(5000)); assert.match(/** @type {any} */ (readOverflowKey(f)).why, /larger than 4096/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('isOverflowPath: Messages and its token count, POST only', () => {
  assert.equal(isOverflowPath('POST', '/v1/messages'), true);
  assert.equal(isOverflowPath('POST', '/v1/messages?beta=true'), true);
  assert.equal(isOverflowPath('POST', '/v1/messages/count_tokens'), true);
  assert.equal(isOverflowPath('GET', '/v1/messages'), false);
  assert.equal(isOverflowPath('POST', '/v1/models'), false);
  assert.equal(isOverflowPath('POST', '/v1/messages/batches'), false);
  assert.equal(isOverflowPath('POST', '/v1/organizations/x'), false);
  assert.equal(isOverflowPath('POST', '/api/oauth/usage'), false);
});

test('overflowHeaders: allow-listed headers, the key, no OAuth bearer, no oauth beta flag', () => {
  const h = overflowHeaders({
    authorization: 'Bearer seat', 'x-api-key': 'proxy-key', cookie: 'c', host: 'x', 'proxy-authorization': 'p',
    'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'anthropic-beta': 'oauth-2025-04-20, fine-2025', 'user-agent': 'cli', 'x-claude-code-session-id': 's',
  }, FAKE_KEY);
  assert.deepEqual(h, { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'anthropic-beta': 'fine-2025', 'user-agent': 'cli', 'x-api-key': FAKE_KEY });
  assert.equal(overflowHeaders({ 'anthropic-beta': 'oauth-2025-04-20' }, FAKE_KEY)['anthropic-beta'], undefined, 'only the oauth flag: the header goes');
  assert.equal(overflowHeaders({}, FAKE_KEY)['anthropic-version'], '2023-06-01');
});

test('overflowFailed: the key or the API failing, not an answer about this request', () => {
  for (const s of [401, 403, 429, 500, 503, 529]) assert.equal(overflowFailed(s), true, String(s));
  for (const s of [200, 400, 404, 413, 422]) assert.equal(overflowFailed(s), false, String(s));
});

test('UsageTap: stream usage across chunk boundaries; whole JSON usage', () => {
  const t = new UsageTap();
  const sse = `event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":12,"output_tokens":1,"cache_creation_input_tokens":4}}}\n\nevent: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":9}}\n\n`;
  for (let i = 0; i < sse.length; i += 7) t.pushSse(sse.slice(i, i + 7));
  assert.deepEqual(t.usage(), { input_tokens: 12, output_tokens: 9, cache_read_input_tokens: 0, cache_creation_input_tokens: 4 });
  const j = new UsageTap(); j.takeJson('{"usage":{"input_tokens":5,"output_tokens":6}}');
  assert.deepEqual(j.usage(), { input_tokens: 5, output_tokens: 6, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
  const bad = new UsageTap(); bad.takeJson('not json'); bad.pushSse('data: {broken\n');
  assert.equal(bad.usage().input_tokens, 0);
});

test('RouteStats: by route, since start and today; today rolls over at local midnight; api share', () => {
  let now = new Date(2026, 11, 26, 23, 59).getTime();
  const s = new RouteStats(() => now);
  s.record('pool', { input_tokens: 10, output_tokens: 2 });
  s.record('api', { input_tokens: 100, output_tokens: 20 });
  s.record('api', null);
  const p = overflowPolicy({});
  let snap = s.snapshot(p);
  assert.equal(snap.since_start.pool.requests, 1);
  assert.equal(snap.since_start.api.requests, 2);
  assert.equal(snap.since_start.api.input_tokens, 100);
  assert.equal(snap.today.api.output_tokens, 20);
  assert.equal(snap.since_start.api_share, 0.667);
  assert.equal(snap.day, '2026-12-26');
  now = new Date(2026, 11, 27, 0, 1).getTime();
  snap = s.snapshot(p);
  assert.equal(snap.day, '2026-12-27');
  assert.equal(snap.today.api.requests, 0, 'today starts empty');
  assert.equal(snap.since_start.api.requests, 2, 'since start keeps it');
  assert.equal(snap.key_file_ok, false);
});

test('overflowText: nothing when off and unused; pool vs API with the share, today and since start', () => {
  assert.equal(overflowText(null), null);
  assert.equal(overflowText({ enabled: false, since_start: { api: { requests: 0 } } }), null);
  const b = { pool: { requests: 3, input_tokens: 1200, output_tokens: 300 }, api: { requests: 1, input_tokens: 2_000_000, output_tokens: 500_000 }, api_share: 0.25 };
  assert.equal(overflowText({ enabled: true, key_file_ok: true, today: b, since_start: b }),
    'API overflow on · today pool 3 req / 2k tok, API 1 req / 2.5M tok (25% API) · since start pool 3 req / 2k tok, API 1 req / 2.5M tok (25% API)');
  assert.match(overflowText({ enabled: true, key_file_ok: false, today: {}, since_start: {} }), /^API overflow on, key file unusable · today pool 0 req \/ 0 tok, API 0 req \/ 0 tok \(0% API\)/);
  assert.match(overflowText({ enabled: false, since_start: { api: { requests: 2 } }, today: {} }), /^API overflow off · /, 'off now but used earlier: still shown');
});

test('overflowFailure: key or API state falls back; billing and spent credit included; a 4xx about the request is relayed', () => {
  for (const s of [401, 403, 429, 500, 503, 529]) assert.equal(overflowFailure(s, '').kind, 'failed', String(s));
  assert.equal(overflowFailure(402, '{"type":"error","error":{"type":"billing_error","message":"x"}}').kind, 'credit');
  assert.equal(overflowFailure(402, '').kind, 'credit');
  assert.equal(overflowFailure(400, '{"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}').kind, 'credit');
  assert.equal(overflowFailure(400, '{"type":"error","error":{"type":"billing_error","message":"x"}}').kind, 'credit');
  assert.equal(overflowFailure(400, '{"type":"error","error":{"type":"invalid_request_error","message":"max_tokens: too large"}}'), null);
  assert.equal(overflowFailure(404, '{"type":"error","error":{"type":"not_found_error","message":"model"}}'), null);
  assert.equal(overflowFailure(400, 'not json'), null);
  assert.equal(overflowFailure(200, ''), null);
});

test('overflowPolicy: dailyUsdCap, includeCapped and models; a bad cap is no cap', () => {
  const p = overflowPolicy({ overflow: { enabled: true, keyFile: '/k', dailyUsdCap: 25, includeCapped: true, models: ['claude-opus-5-5', 7] } });
  assert.equal(p.dailyUsdCap, 25);
  assert.equal(p.includeCapped, true);
  assert.deepEqual(p.models, ['claude-opus-5-5']);
  const d = overflowPolicy({ overflow: { enabled: true, keyFile: '/k' } });
  assert.equal(d.dailyUsdCap, null);
  assert.equal(d.includeCapped, false, 'strictly true');
  assert.equal(d.models, null, 'every model');
  for (const bad of [0, -1, 'x', NaN, Infinity]) assert.equal(overflowPolicy({ overflow: { enabled: true, keyFile: '/k', dailyUsdCap: bad } }).dailyUsdCap, null, String(bad));
  assert.equal(overflowPolicy({ overflow: { enabled: true, keyFile: '/k', includeCapped: 'yes' } }).includeCapped, false);
  assert.equal(overflowAllowsModel(d, 'claude-fable-5-1'), true);
  assert.equal(overflowAllowsModel(p, 'claude-opus-5-5'), true);
  assert.equal(overflowAllowsModel(p, 'claude-opus-5-5[1m]'), true, 'a context suffix is the same model');
  assert.equal(overflowAllowsModel(p, 'claude-fable-5-1'), false);
  assert.equal(overflowAllowsModel(p, null), false, 'an unknown model is not on a list');
});

test('readOverflowKey reads through one descriptor that refuses a symlink', () => {
  const dir = tmpDirSync('tc-ofk-');
  try {
    const real = path.join(dir, 'real.key'); fs.writeFileSync(real, FAKE_KEY, { mode: 0o600 });
    const link = path.join(dir, 'link.key'); fs.symlinkSync(real, link);
    const r = readOverflowKey(link);
    assert.equal(r.ok, false);
    assert.match(/** @type {any} */ (r).why, /symlink|not a regular file/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('overflowFailure: LiteLLM budget_exceeded at 422 (and at 400 or 429) is credit; another 422 is not a failure', () => {
  const budget = JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Budget has been exceeded!', litellm_error_type: 'budget_exceeded' } });
  assert.deepEqual(overflowFailure(422, budget), { kind: 'credit' });
  assert.deepEqual(overflowFailure(400, budget), { kind: 'credit' });
  assert.deepEqual(overflowFailure(429, budget), { kind: 'credit' });
  assert.equal(overflowFailure(422, JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'bad' } })), null);
  assert.equal(overflowFailure(422, 'not json'), null);
});

test('overflowPolicy: baseUrl defaults to the API origin; a usable one is kept without its trailing slash; a bad one disables', () => {
  const base = { overflow: { enabled: true, keyFile: '/x/k' } };
  assert.equal(overflowPolicy(base).baseUrl, null);
  assert.equal(overflowPolicy({ overflow: { ...base.overflow, baseUrl: 'http://10.0.0.1:4000/' } }).baseUrl, 'http://10.0.0.1:4000');
  assert.equal(overflowPolicy({ overflow: { ...base.overflow, baseUrl: 'https://gw.example/llm/' } }).baseUrl, 'https://gw.example/llm');
  for (const bad of ['ftp://h/', 'http://u:p@h/', 'nope', 'http://h/#x', 'http://h/?a=1', 42]) {
    const p = overflowPolicy({ overflow: { ...base.overflow, baseUrl: bad } });
    assert.equal(p.enabled, false, String(bad));
    assert.match(p.disabledReason ?? '', /baseUrl/, String(bad));
  }
});

test('overflowModelFor: exact ids, then globs; the [1m] tag ignored; Fable and Mythos never mapped; no map renames nothing', () => {
  const overflowModelFor = /** @type {any} */ (AO).overflowModelFor;
  const p = overflowPolicy({ overflow: { enabled: true, keyFile: '/x/k', modelMap: { 'claude-opus-*': 'claude-palace-opus', 'claude-*': 'catch-all', 'claude-opus-5-5': 'exact-alias', bad: 7 } } });
  assert.equal(overflowModelFor(p, 'claude-opus-5-5'), 'exact-alias', 'an exact id wins over a glob listed before it');
  assert.equal(overflowModelFor(p, 'claude-opus-5-5[1m]'), 'exact-alias', 'the tag is ignored for an exact id');
  assert.equal(overflowModelFor(p, 'claude-opus-5-6[1m]'), 'claude-palace-opus');
  assert.equal(overflowModelFor(p, 'claude-sonnet-5-6'), 'catch-all');
  assert.equal(overflowModelFor(p, 'claude-fable-5-2'), null);
  assert.equal(overflowModelFor(p, 'claude-mythos-5'), null);
  assert.equal(overflowModelFor(p, null), null);
  const none = overflowPolicy({ overflow: { enabled: true, keyFile: '/x/k' } });
  assert.equal(none.modelMap, null);
  assert.equal(overflowModelFor(none, 'claude-opus-5-5'), 'claude-opus-5-5');
});

test('overflowPolicy.directClients: empty unless a list of names', () => {
  assert.deepEqual(overflowPolicy({ overflow: { enabled: true, keyFile: '/k' } }).directClients, []);
  assert.deepEqual(overflowPolicy({ overflow: { enabled: true, keyFile: '/k', directClients: 'lane-a' } }).directClients, []);
  assert.deepEqual(overflowPolicy({ overflow: { enabled: true, keyFile: '/k', directClients: ['lane-a', 7, '', 'lane-b'] } }).directClients, ['lane-a', 'lane-b']);
});

test('RouteStats: API answers by reason and by client, rolled over at local midnight', () => {
  let now = new Date(2026, 11, 26, 23, 59).getTime();
  const s = new RouteStats(() => now);
  const usage = { input_tokens: 100, output_tokens: 20 };
  s.record('api', usage, 'claude-opus-5-5', { client: 'lane-a', reason: 'direct' });
  s.record('api', usage, 'claude-opus-5-5', { client: null, reason: 'wall' });
  s.record('api', usage, 'claude-opus-5-5', { client: 'constructor', reason: 'wall' });
  s.record('pool', usage);
  let snap = s.snapshot(overflowPolicy({}));
  assert.equal(snap.today.api_by_reason.direct.requests, 1);
  assert.equal(snap.today.api_by_reason.wall.requests, 2);
  assert.equal(snap.today.api_by_client['lane-a'].requests, 1);
  assert.equal(snap.today.api_by_client['(shared key)'].requests, 1);
  assert.equal(snap.today.api_by_client.constructor.requests, 1);
  assert.ok(snap.today.api_by_client['lane-a'].usd > 0);
  now = new Date(2026, 11, 27, 0, 1).getTime();
  snap = s.snapshot(overflowPolicy({}));
  assert.equal(snap.today.api_by_reason.direct.requests, 0);
  assert.deepEqual({ ...snap.today.api_by_client }, {});
  assert.equal(snap.since_start.api_by_client['lane-a'].requests, 1);
});

test('RouteStats: today survives export and restore on the same day; an older day or bad values start at zero', () => {
  let now = new Date(2026, 11, 26, 20, 0).getTime();
  const a = new RouteStats(() => now);
  a.record('api', { input_tokens: 100, output_tokens: 20 }, 'claude-opus-5-5', { client: 'lane-a', reason: 'direct' });
  a.record('pool', { input_tokens: 10, output_tokens: 2 });
  const saved = JSON.parse(JSON.stringify(a.exportState()));
  const b = new RouteStats(() => now);
  b.restoreState(saved);
  const p = overflowPolicy({});
  assert.deepEqual(b.snapshot(p).today, a.snapshot(p).today);
  assert.equal(b.todayApiUsd(), a.todayApiUsd());
  assert.equal(b.snapshot(p).since_start.api.requests, 0);
  const bad = new RouteStats(() => now);
  bad.restoreState({ day: saved.day, api: { requests: 'x', usd: -1 }, clients: { c: null }, reasons: { wall: 7, other: {} } });
  assert.equal(bad.todayApiUsd(), 0);
  assert.equal(bad.snapshot(p).today.api.requests, 0);
  assert.equal(bad.snapshot(p).today.api_by_reason.wall.requests, 0);
  assert.equal(bad.snapshot(p).today.api_by_reason.other, undefined);
  for (const junk of [null, undefined, 'x', 7, {}]) new RouteStats(() => now).restoreState(junk);
  now = new Date(2026, 11, 27, 0, 1).getTime();
  const c = new RouteStats(() => now);
  c.restoreState(saved);
  assert.equal(c.snapshot(p).today.api.requests, 0, 'yesterday is not restored');
  assert.equal(c.todayApiUsd(), 0);
  assert.equal(a.exportState().api.requests, 0, 'an export after midnight is the new day');
});
