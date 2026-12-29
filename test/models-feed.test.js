// scripts/checks/models-feed.mjs: one feed of every model the fleet can reach (Flow 688e7ec2, Sen 09:3x, JP #5490).
// build() is pure: the gateway registry (forge route show), the host feed files, direct.json (the nightly CHECK
// forge-models) and a week of forge spend go in; forge.models/v1 comes out. The fixtures follow the measured shapes:
// price_usd_per_mtok is [input, output] or null, billing_class first-party or local, host states idle or loaded.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { writeFileSync, readFileSync, mkdirSync, statSync, chmodSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { C, fresh } from '../test-helpers/checks-harness.js';
import { build, weekSince } from '../scripts/checks/models-feed.mjs';

// Flow 6cc03c85: the host these tests run on must not decide them. A lane host has umask 002 and sss accounts in its
// nsswitch, where publish() trusts no group-writable directory on the way to the plan dir (r9.1); both are forced
// here, so every host runs the case those hosts hit.
process.umask(0o002);
const NSS = join(fresh(), 'nsswitch.conf');
writeFileSync(NSS, 'passwd: files sss\ngroup: files sss\n');
// A HOME the script may publish under: owner-only whatever the umask, as a real home is (fresh() takes the default mode).
const home = () => { const d = fresh(); chmodSync(d, 0o700); return d; };

const NOW = Date.parse('2026-12-23T23:00:00Z');
const iso = (ms) => new Date(ms).toISOString();
const route = {
  ok: true,
  gateway: { host: 'ubox0', url: 'http://10.0.6.11:4000' },
  models: [
    { name: 'local/katana-qwen35-9b', provider: 'local', billing_class: 'local', enabled: true, mode: null, host: { kind: 'ollama', name: 'katana', quant: 'Q4_K_M', sleeps: true, vram_total_mib: 11264 }, note: 'desktop RTX 2080 Ti; secret-ish note', upstream: '', price_usd_per_mtok: null },
    { name: 'local/b60-qwen36-coder', provider: 'local', billing_class: 'local', enabled: true, mode: null, host: { kind: 'llama-server', name: 'familiar-b60', vram_total_mib: 24576 }, price_usd_per_mtok: null },
    { name: 'local/familiar-nomic-embed', provider: 'local', billing_class: 'local', enabled: true, mode: 'embedding', host: { kind: 'ollama', name: 'familiar-gpu1', vram_total_mib: 4096 }, price_usd_per_mtok: null },
    { name: 'foundry/gpt-6.1-sol', provider: 'azure', billing_class: 'first-party', enabled: true, mode: null, host: { kind: null }, price_usd_per_mtok: [2, 8], upstream: 'azure/gpt-6.1-sol' },
    { name: 'nebius/glm-5.4', provider: 'nebius', billing_class: 'first-party', enabled: false, mode: null, disabled_reason: 'no-published-price', price_usd_per_mtok: null },
  ],
};
const hosts = {
  katana: { schema: 'forge.host/v1', host: 'katana', kind: 'llm', role: null, model: 'qwen3.5:9b', state: 'idle', ts: iso(NOW - 120_000), vram_mib: { total: 11264, used: 0 }, endpoint: { kind: 'ollama', litellm_model: null }, error: null },
  'familiar-b60': { schema: 'forge.host/v1', host: 'familiar-b60', kind: 'llm', role: null, model: 'qwen3.6-coder', state: 'loaded', ts: iso(NOW - 60_000), vram_mib: { total: 24576, used: 20000 }, endpoint: { kind: 'llama.cpp', litellm_model: 'local/b60-qwen36-coder' }, error: null },
  'familiar-piper-cori': { schema: 'forge.host/v1', host: 'familiar-piper-cori', kind: 'speech', role: 'tts', model: 'en_GB-cori-high', state: 'idle', ts: iso(NOW - 60_000), endpoint: { kind: 'wyoming', litellm_model: null }, error: null },
  'familiar-scribe': { schema: 'forge.host/v1', host: 'familiar-scribe', kind: 'speech', role: 'asr', model: 'en_GB-cori-high', state: 'idle', ts: iso(NOW - 60_000), endpoint: { kind: 'http', litellm_model: null }, error: null },
  'familiar-old': { schema: 'forge.host/v1', host: 'familiar-old', kind: 'llm', role: null, model: 'old', state: 'loaded', ts: iso(NOW - 3 * 3600_000), endpoint: { kind: 'llama.cpp', litellm_model: null }, error: null },
};
const direct = {
  schema: 'forge.direct/v1', ts: iso(NOW - 6 * 3600_000), models: [
    { name: 'assemblyai', label: 'AssemblyAI', route: 'vendor', provider: 'AssemblyAI', kind: 'stt', tier: 'credit ($150 hackathon credits)', policy: 'vendor-direct', vault: 'assemblyai-api-key', reachable: false, checked: iso(NOW - 6 * 3600_000), error: 'vault locked' },
    { name: 'openwakeword', label: 'openWakeWord', route: 'local', provider: null, kind: 'wake', host: 'familiar', tier: 'local', policy: 'local', reachable: true, checked: iso(NOW - 6 * 3600_000), error: null },
    { name: 'claude-opus-5-5', label: 'Opus 5.5', route: 'teamclaude', provider: null, kind: 'llm', tier: 'seat', policy: 'claude-teamclaude-only', reachable: true, checked: iso(NOW - 6 * 3600_000), error: null },
    { name: 'foundry-inner-auth', label: 'Foundry (Entra)', route: 'vendor', provider: 'Azure AI Foundry', kind: 'llm', auth: 'entra', tier: 'credit (Sponsorship)', reachable: true, checked: iso(NOW - 6 * 3600_000), error: null },
    { name: 'google-ai', label: 'Google AI', route: 'vendor', provider: 'Google', kind: 'llm', tier: 'AI Studio key', vault: 'aistudio someone@example.com API gemini', reachable: false, checked: iso(NOW - 6 * 3600_000), error: 'vault locked' },
  ],
};
const spend = { ok: true, rows: [
  { day: '2026-12-20', key_alias: 'jobs', provider: 'azure', model: 'foundry/gpt-6.1-sol', spend_usd: 1.5, requests: 10, tokens_in: 1000, tokens_out: 200 },
  { day: '2026-12-23', key_alias: 'dreamteam', provider: 'azure', model: 'foundry/gpt-6.1-sol', spend_usd: 0.5, requests: 5, tokens_in: 100, tokens_out: 50 },
  { day: '2026-12-23', key_alias: 'dreamteam', provider: 'local', model: 'local/katana-qwen35-9b', spend_usd: 0, requests: 2, tokens_in: 771, tokens_out: 159 },
  { day: '2026-12-23', key_alias: 'jobs', provider: 'other', model: 'other', spend_usd: 9, requests: 99, tokens_in: 1, tokens_out: 1 },
] };
const inp = (over = {}) => ({ route, hosts, direct, spend, ...over });
const row = (doc, name) => doc.models.find((m) => m.name === name);
const clone = (x) => JSON.parse(JSON.stringify(x));

test('models-feed: every gateway model, host-feed model and direct model is one row, schema forge.models/v1', () => {
  const doc = build(inp(), NOW);
  assert.equal(doc.schema, 'forge.models/v1');
  assert.equal(doc.ts, iso(NOW));
  assert.equal(doc.poller, 'teamclaude-models-feed');
  const names = doc.models.map((m) => m.name).sort();
  assert.deepEqual(names, ['assemblyai', 'claude-opus-5-5', 'en_GB-cori-high', 'en_GB-cori-high@familiar-scribe', 'foundry-inner-auth', 'foundry/gpt-6.1-sol',
    'google-ai', 'local/b60-qwen36-coder', 'local/familiar-nomic-embed', 'local/katana-qwen35-9b', 'nebius/glm-5.4', 'old', 'openwakeword']);
});

test('models-feed: a gateway model carries host, card, VRAM, purpose, endpoint, auth, health, week use, cost class and price', () => {
  const doc = build(inp(), NOW);
  const k = row(doc, 'local/katana-qwen35-9b');
  assert.equal(k.host, 'katana');
  assert.equal(k.card, 'RTX 2080 Ti');
  assert.deepEqual(k.vram_mib, { total: 11264, used: 0 });
  assert.equal(k.purpose, 'chat');
  assert.deepEqual(k.endpoint, { via: 'gateway', model: 'local/katana-qwen35-9b', runtime: 'ollama' });
  assert.equal(k.auth, 'gateway key');
  // katana's report names no gateway model; it is the one gateway model on katana, so the report is its (r1 #5)
  assert.deepEqual(k.health, { state: 'idle', source: 'host feed', at: iso(NOW - 120_000) });
  assert.deepEqual(k.week, { calls: 2, tokens: 930 });
  assert.equal(k.cost, 'local');
  const b = row(doc, 'local/b60-qwen36-coder');
  assert.deepEqual(b.health, { state: 'loaded', source: 'host feed', at: iso(NOW - 60_000) });
  assert.deepEqual(b.vram_mib, { total: 24576, used: 20000 });
  const g = row(doc, 'foundry/gpt-6.1-sol');
  assert.equal(g.cost, 'paid');
  assert.equal(g.provider, 'Azure AI Foundry');
  assert.deepEqual(g.week, { calls: 15, tokens: 1350, usd: 2 });
  assert.equal(g.host, null);
  assert.deepEqual(g.health, { state: 'enabled', source: 'gateway registry', at: iso(NOW) });
  assert.deepEqual(g.price_usd_per_mtok, { input: 2, output: 8 });   // r1 decisions: the measured shape is [in, out]
  const e = row(doc, 'local/familiar-nomic-embed');
  assert.equal(e.purpose, 'embedding');
  assert.equal(e.card, null);                  // no card on record for that host: null, never a guess
  assert.deepEqual(e.health, { state: 'no report', source: 'host feed', at: null });
  const off = row(doc, 'nebius/glm-5.4');
  assert.deepEqual(off.health, { state: 'disabled', reason: 'no published price', source: 'gateway registry', at: iso(NOW) });
  assert.deepEqual(off.week, { calls: 0, tokens: 0, usd: 0 });
  assert.equal('price_usd_per_mtok' in off, false);
});

test('models-feed: host-feed speech and direct rows; a stale host report says stale with its time', () => {
  const doc = build(inp(), NOW);
  const p = row(doc, 'en_GB-cori-high');
  assert.equal(p.purpose, 'text to speech');
  assert.equal(p.cost, 'local');
  assert.equal(p.auth, 'none (LAN)');
  assert.deepEqual(p.endpoint, { via: 'host', runtime: 'wyoming' });
  assert.equal(p.week, null);                  // not metered outside the gateway
  const old = row(doc, 'old');
  assert.deepEqual(old.health, { state: 'stale', last: 'loaded', source: 'host feed', at: iso(NOW - 3 * 3600_000) });
  const a = row(doc, 'assemblyai');
  assert.equal(a.cost, 'credit');
  assert.equal(a.auth, 'vault key');            // the kind, never the item's name (names can hold an address)
  assert.deepEqual(a.health, { state: 'unreachable', reason: 'vault locked', source: 'nightly check', at: iso(NOW - 6 * 3600_000) });
  assert.deepEqual(a.endpoint, { via: 'vendor' });
  const w = row(doc, 'openwakeword');
  assert.equal(w.purpose, 'wake word');
  assert.deepEqual(w.health, { state: 'reachable', source: 'nightly check', at: iso(NOW - 6 * 3600_000) });
});

test('models-feed: a seat model, an Entra model and a vault model say their kind of auth, cost and provider', () => {
  const doc = build(inp(), NOW);
  assert.equal(row(doc, 'claude-opus-5-5').cost, 'seat');
  assert.equal(row(doc, 'claude-opus-5-5').auth, 'teamclaude seat');
  assert.equal(row(doc, 'claude-opus-5-5').provider, 'Anthropic');   // provider null on the teamclaude route
  assert.equal(row(doc, 'foundry-inner-auth').auth, 'Entra token');
  assert.equal(row(doc, 'foundry-inner-auth').cost, 'credit');
  assert.equal(row(doc, 'google-ai').auth, 'vault key');
  assert.equal(row(doc, 'google-ai').cost, 'unknown');                // "AI Studio key" names no cost class (r1 #6)
  assert.equal(row(doc, 'en_GB-cori-high@familiar-scribe').purpose, 'speech to text');
});

test('models-feed: no address, note or key text reaches the feed', () => {
  const s = JSON.stringify(build(inp(), NOW));
  assert.ok(!/10\.0\.6\.|https?:\/\/|secret-ish|RTX 2080 Ti; |@example|aistudio/.test(s), s);
});

test('models-feed: a source that cannot be read is named in errors, and the rest still builds', () => {
  const doc = build(inp({ route: null, spend: null }), NOW);
  assert.deepEqual(doc.errors.sort(), ['gateway registry unreadable', 'host feed: 1 stale report(s)', 'spend unreadable']);
  assert.ok(row(doc, 'en_GB-cori-high'));
  assert.ok(row(doc, 'assemblyai'));
  const doc2 = build(inp({ direct: { schema: 'forge.direct/v1', ts: iso(NOW - 50 * 3600_000), models: [] } }), NOW);
  assert.ok(doc2.errors.includes('direct.json stale (over 36 h)'), doc2.errors.join('; '));
});

test('models-feed: the spend week is the six UTC days before today and today', () => {
  assert.equal(weekSince(NOW), '2026-12-17');
});

const script = (env) => new Promise((res) => execFile('node', [join(C, 'models-feed.mjs')], {
  env: { PATH: process.env.PATH, MODELS_FEED_NOW_MS: String(NOW), CHECK_FM_NSSWITCH: NSS, ...env },
}, (e, so) => res({ code: e ? e.code : 0, out: so })));

test('models-feed: the script writes models.json 0640 from fixture inputs and prints one line (warn: a stale report, a gateway model with no report)', async () => {
  const d = home();
  const plan = join(d, 'plan'); mkdirSync(plan, { recursive: true, mode: 0o700 });
  const f = join(d, 'in.json'); writeFileSync(f, JSON.stringify(inp()));
  const { out } = await script({ HOME: d, MODELS_FEED_INPUTS: f, MODELS_FEED_PLAN: plan });
  assert.match(out, /^warn\t13 models \(5 gateway, 3 host feed, 5 direct\); /);
  assert.match(out, /host feed: 1 stale report\(s\)/);
  assert.match(out, /host feed: no report for 1 gateway model\(s\)/);
  const doc = JSON.parse(readFileSync(join(plan, 'models.json'), 'utf8'));
  assert.equal(doc.models.length, 13);
  assert.equal(statSync(join(plan, 'models.json')).mode & 0o777, 0o640);
});

// ── xreview r1 #1: no free text from any input reaches models.json ───────────────────────────────────────────────
const SECRETS = ['Bearer sk-live-ABC123SECRET', 'someone@example.com', 'https://10.0.6.9/token/SECRET', 'vault item assemblyai-api-key',
  { leak: 'SECRET' }, ['SECRET'], 'sk-live-ABC123SECRET'];
const FORBIDDEN = /SECRET|sk-live|example\.com|10\.0\.6\.|https?:|assemblyai-api-key|"leak"/;
test('r1 #1: a secret, an address or an object planted in every copied field never reaches the feed', () => {
  for (const P of SECRETS) {
    const r = { ok: true, models: [
      { name: 'local/p1', provider: P, billing_class: 'local', enabled: true, mode: P, host: { kind: P, name: 'ph', vram_total_mib: 1 }, price_usd_per_mtok: [P, P] },
      { name: 'p2', provider: 'azure', billing_class: P, enabled: false, mode: null, disabled_reason: P, price_usd_per_mtok: [1, P] },
      { name: 'p3', provider: 'azure', billing_class: 'first-party', enabled: true, mode: null, price_usd_per_mtok: [P, 1] },
      { name: 'p4', provider: 'azure', billing_class: 'first-party', enabled: true, price_usd_per_mtok: { input: 1, output: P } },
      { name: 'p5', provider: 'azure', billing_class: 'first-party', enabled: P },
    ] };
    const h = {
      ph: { schema: 'forge.host/v1', host: 'ph', kind: P, role: P, model: 'm1', state: P, ts: iso(NOW - 1000), endpoint: { kind: P, litellm_model: 'local/p1' }, error: P },
      pq: { schema: 'forge.host/v1', host: 'pq', kind: P, role: P, model: 'm2', state: P, ts: iso(NOW - 1000), endpoint: { kind: P, litellm_model: null }, error: P },
    };
    const dd = { schema: 'forge.direct/v1', ts: iso(NOW - 1000), models: [
      { name: 'd1', label: P, route: 'vendor', provider: P, kind: P, tier: P, auth: P, vault: P, reachable: false, checked: iso(NOW - 1000), error: P, note: P },
      { name: 'd2', label: P, route: P, provider: P, kind: P, tier: P, reachable: true, checked: iso(NOW - 1000), error: P, host: 'dh' },
    ] };
    const sp = { ok: true, rows: [{ day: '2026-12-23', key_alias: P, provider: P, model: 'p3', spend_usd: 1, requests: 1, tokens_in: 1, tokens_out: 1 }] };
    const doc = build({ route: r, hosts: h, direct: dd, spend: sp }, NOW);
    const s = JSON.stringify(doc);
    assert.ok(!FORBIDDEN.test(s), `${JSON.stringify(P)} reached the feed: ${s}`);
    // the fixed fallbacks stand where the planted values were
    assert.equal(row(doc, 'local/p1').provider, 'other');
    assert.equal(row(doc, 'local/p1').purpose, 'other');
    assert.deepEqual(row(doc, 'local/p1').endpoint, { via: 'gateway', model: 'local/p1' });
    assert.equal(row(doc, 'local/p1').health.state, 'unknown');
    assert.equal('price_usd_per_mtok' in row(doc, 'local/p1'), false);
    assert.equal(row(doc, 'p2').health.reason, 'other');
    assert.equal(row(doc, 'p2').cost, 'unknown');
    assert.equal('price_usd_per_mtok' in row(doc, 'p3'), false);
    assert.equal('price_usd_per_mtok' in row(doc, 'p4'), false);
    assert.equal(row(doc, 'p5').health.state, 'unknown');
    assert.equal(row(doc, 'm2').purpose, 'other');
    assert.deepEqual(row(doc, 'm2').endpoint, { via: 'host' });
    assert.equal(row(doc, 'd1').label, 'd1');
    assert.equal(row(doc, 'd1').provider, 'other');
    assert.equal(row(doc, 'd1').health.reason, 'error');
    assert.equal(row(doc, 'd1').cost, 'unknown');
  }
});

test('r1 #1: the fixed vocabularies: disabled reasons, direct errors, runtimes, host states, purposes, price', () => {
  const r = clone(route);
  r.models.push({ name: 'x/other-off', provider: 'azure', billing_class: 'first-party', enabled: false, disabled_reason: 'other' });
  r.models.push({ name: 'x/odd-off', provider: 'azure', billing_class: 'first-party', enabled: false, disabled_reason: 'upstream-deprecated' });
  r.models.push({ name: 'x/neg', provider: 'azure', billing_class: 'first-party', enabled: true, price_usd_per_mtok: [-1, 2] });
  r.models.push({ name: 'x/short', provider: 'azure', billing_class: 'first-party', enabled: true, price_usd_per_mtok: [2] });
  r.models.push({ name: 'x/zero', provider: 'azure', billing_class: 'first-party', enabled: true, price_usd_per_mtok: [0, 0] });
  r.models.push({ name: 'x/resp', provider: 'azure', billing_class: 'first-party', enabled: true, mode: 'responses' });
  r.models.push({ name: 'x/vllm', provider: 'local', billing_class: 'local', enabled: true, host: { kind: 'vllm', name: 'vh' } });
  const h = { ...clone(hosts), vh: { schema: 'forge.host/v1', host: 'vh', kind: 'llm', role: null, model: 'v', state: 'busy', ts: iso(NOW - 1000), endpoint: { kind: 'vllm', litellm_model: 'x/vllm' } },
    as: { schema: 'forge.host/v1', host: 'as', kind: 'llm', role: null, model: 'asleep-model', state: 'asleep', ts: iso(NOW - 1000), endpoint: { kind: 'llama.cpp', litellm_model: null } } };
  const dd = clone(direct);
  dd.models.push({ name: 'np', route: 'vendor', provider: 'IBM', kind: 'audio', tier: 'trial (50 Bobcoins/month)', reachable: false, checked: iso(NOW - 1000), error: 'not probed: needs the gpu host' });
  dd.models.push({ name: 'nr', route: 'vendor', provider: 'NVIDIA', kind: 'image', tier: 'free credits', reachable: false, checked: iso(NOW - 1000), error: 'not read' });
  dd.models.push({ name: 'ne', route: 'vendor', provider: 'fal', kind: 'image', tier: 'credit (MegaJam perk)', reachable: false, checked: iso(NOW - 1000), error: 'HTTP 401 for key abc' });
  dd.models.push({ name: 'fs', route: 'foundry-direct', provider: null, kind: 'embedding', tier: 'credit', reachable: true, checked: iso(NOW - 1000), error: null });
  const doc = build(inp({ route: r, hosts: h, direct: dd }), NOW);
  assert.equal(row(doc, 'x/other-off').health.reason, 'other');
  assert.equal(row(doc, 'x/odd-off').health.reason, 'other');
  for (const n of ['x/neg', 'x/short']) assert.equal('price_usd_per_mtok' in row(doc, n), false, n);
  assert.deepEqual(row(doc, 'x/zero').price_usd_per_mtok, { input: 0, output: 0 });
  assert.equal(row(doc, 'x/resp').purpose, 'chat (responses API)');
  assert.deepEqual(row(doc, 'x/vllm').endpoint, { via: 'gateway', model: 'x/vllm', runtime: 'vllm' });
  assert.equal(row(doc, 'x/vllm').health.state, 'busy');
  assert.equal(row(doc, 'asleep-model').health.state, 'unknown');
  assert.deepEqual(row(doc, 'asleep-model').endpoint, { via: 'host', runtime: 'llama.cpp' });
  assert.equal(row(doc, 'np').health.reason, 'not probed');
  assert.equal(row(doc, 'np').purpose, 'audio');
  assert.equal(row(doc, 'np').cost, 'trial');
  assert.equal(row(doc, 'np').provider, 'IBM');
  assert.equal(row(doc, 'nr').health.reason, 'not read');
  assert.equal(row(doc, 'nr').cost, 'free');
  assert.equal(row(doc, 'ne').health.reason, 'error');
  assert.equal(row(doc, 'fs').provider, 'Azure AI Foundry');
  assert.equal(row(doc, 'fs').cost, 'credit');
});

test('r1 #1: a name that is also an Object property never picks up a prototype value', () => {
  const r = { ok: true, models: [{ name: 'constructor', provider: 'constructor', billing_class: 'first-party', enabled: true, mode: 'constructor', host: { kind: 'constructor', name: 'constructor' } }] };
  const sp = { ok: true, rows: [{ day: '2026-12-23', key_alias: 'a', provider: 'a', model: 'constructor', spend_usd: 1, requests: 1, tokens_in: 1, tokens_out: 1 }] };
  const doc = build(inp({ route: r, spend: sp }), NOW);
  const c = row(doc, 'constructor');
  assert.equal(c.provider, 'other');
  assert.equal(c.purpose, 'other');
  assert.equal(c.card, null);
  assert.deepEqual(c.week, { calls: 1, tokens: 2, usd: 1 });
});

// ── xreview r1 #2: the host feed's own failures warn ──────────────────────────────────────────────────────────────
test('r1 #2: unreadable, wrong-schema, empty, missing and stale host reports are counted in errors', () => {
  const r = { ok: true, models: [] };
  const fresh1 = clone(hosts['familiar-piper-cori']);
  let doc = build(inp({ route: r, hosts: { 'familiar-piper-cori': fresh1, b: { schema: 'forge.host/v2', ts: iso(NOW) }, c: [], d: null, e: { schema: 'forge.host/v1', model: 'x' } }, hostsBad: 2 }), NOW);
  assert.ok(doc.errors.includes('host feed: 6 report(s) unreadable'), doc.errors.join('; '));   // 2 from collect, 4 here
  assert.ok(row(doc, 'en_GB-cori-high'), 'the readable report still builds');
  doc = build(inp({ route: r, hosts: {} }), NOW);
  assert.ok(doc.errors.includes('host feed empty'), doc.errors.join('; '));
  doc = build(inp({ route: r, hosts: null }), NOW);
  assert.ok(doc.errors.includes('host feed unreadable'), doc.errors.join('; '));
  const fut = { ...clone(fresh1), host: 'fpc2', ts: iso(NOW + 5 * 60_000) };
  doc = build(inp({ route: r, hosts: { 'familiar-piper-cori': fresh1, fpc2: fut, 'familiar-old': clone(hosts['familiar-old']) } }), NOW);
  assert.ok(doc.errors.includes('host feed: 2 stale report(s)'), doc.errors.join('; '));
  assert.equal(row(doc, 'en_GB-cori-high').health.state, 'idle');
  assert.equal(row(doc, 'en_GB-cori-high@fpc2').health.state, 'stale');   // the report from the future
});

test('r1 #2: a local gateway model with no host report warns', () => {
  const doc = build(inp(), NOW);
  assert.ok(doc.errors.includes('host feed: no report for 1 gateway model(s)'), doc.errors.join('; '));
});

// the collection path: real files in a temp plan dir and a fake forge in the temp HOME, no MODELS_FEED_INPUTS
function plantPlan({ hostFiles = hosts, extra = {}, hostsDir = true, r = { ...route, models: route.models.filter((m) => m.name !== 'local/familiar-nomic-embed') } } = {}) {
  const d = home();
  const plan = join(d, 'plan'); mkdirSync(plan, { recursive: true, mode: 0o700 });
  if (hostsDir) {
    mkdirSync(join(plan, 'hosts'), { mode: 0o700 });
    for (const [k, v] of Object.entries(hostFiles)) writeFileSync(join(plan, 'hosts', `${k}.json`), JSON.stringify(v));
    for (const [k, v] of Object.entries(extra)) writeFileSync(join(plan, 'hosts', k), v);
  }
  writeFileSync(join(plan, 'direct.json'), JSON.stringify(direct));
  const bin = join(d, '.local', 'bin'); mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'route.json'), JSON.stringify(r));
  writeFileSync(join(bin, 'spend.json'), JSON.stringify(spend));
  writeFileSync(join(bin, 'forge'), '#!/bin/sh\nd=$(dirname "$0")\ncase "$1" in route) cat "$d/route.json" ;; spend) cat "$d/spend.json" ;; *) exit 1 ;; esac\n', { mode: 0o755 });
  return { d, plan };
}
const freshHosts = Object.fromEntries(Object.entries(hosts).filter(([k]) => k !== 'familiar-old'));

test('r1 #2 (collection): clean real files and a fake forge give ok', async () => {
  const { d, plan } = plantPlan({ hostFiles: freshHosts });
  const { code, out } = await script({ HOME: d, MODELS_FEED_PLAN: plan });
  assert.equal(code, 0);
  assert.match(out, /^ok\t11 models \(4 gateway, 2 host feed, 5 direct\)\n$/);
});

test('r1 #2 (collection): malformed, oversized, linked, wrong-schema and non-object files warn; the readable rows still build', async () => {
  const { d, plan } = plantPlan({ hostFiles: freshHosts, extra: { 'bad.json': '{not json', 'big.json': ' '.repeat(1024 * 1024 + 10) + '{}', 'wrong.json': '{"schema":"forge.host/v9","ts":"2026-12-23T22:59:00Z"}', 'arr.json': '[]', 'notes.txt': 'ignored' } });
  symlinkSync(join(plan, 'direct.json'), join(plan, 'hosts', 'link.json'));
  const { code, out } = await script({ HOME: d, MODELS_FEED_PLAN: plan });
  assert.equal(code, 0);
  assert.match(out, /^warn\t11 models .*host feed: 5 report\(s\) unreadable/);
  assert.equal(JSON.parse(readFileSync(join(plan, 'models.json'), 'utf8')).models.length, 11);
});

test('r1 #2 (collection): an empty hosts dir, a missing one and a stale report warn', async () => {
  let p = plantPlan({ hostFiles: {} });
  let res = await script({ HOME: p.d, MODELS_FEED_PLAN: p.plan });
  assert.match(res.out, /^warn\t.*host feed empty/);
  p = plantPlan({ hostsDir: false });
  res = await script({ HOME: p.d, MODELS_FEED_PLAN: p.plan });
  assert.match(res.out, /^warn\t.*host feed unreadable/);
  p = plantPlan({ hostFiles: hosts });
  res = await script({ HOME: p.d, MODELS_FEED_PLAN: p.plan });
  assert.match(res.out, /^warn\t.*host feed: 1 stale report\(s\)/);
});

// ── xreview r1 #3: stale or clock-skewed direct results ───────────────────────────────────────────────────────────
test('r1 #3: a direct row checked long ago, never, or in the future is stale, and so is every row of a stale document', () => {
  const dd = clone(direct);
  delete dd.models[1].checked;                                  // openwakeword: never checked
  dd.models[2].checked = iso(NOW - 40 * 3600_000);              // claude-opus-5-5: 40 h ago
  dd.models[3].checked = iso(NOW + 5 * 60_000);                 // foundry-inner-auth: 5 min in the future
  let doc = build(inp({ direct: dd }), NOW);
  assert.deepEqual(row(doc, 'openwakeword').health, { state: 'stale', last: 'reachable', source: 'nightly check', at: null });
  assert.deepEqual(row(doc, 'claude-opus-5-5').health, { state: 'stale', last: 'reachable', source: 'nightly check', at: iso(NOW - 40 * 3600_000) });
  assert.equal(row(doc, 'foundry-inner-auth').health.state, 'stale');
  assert.equal(row(doc, 'assemblyai').health.state, 'unreachable');
  assert.ok(doc.errors.includes('direct.json: 3 stale row(s)'), doc.errors.join('; '));
  for (const ts of [iso(NOW - 50 * 3600_000), iso(NOW + 10 * 60_000), undefined]) {
    const d2 = clone(direct); d2.ts = ts;
    doc = build(inp({ direct: d2 }), NOW);
    for (const m of direct.models) assert.equal(row(doc, m.name).health.state, 'stale', `${m.name} at doc ts ${ts}`);
    assert.deepEqual(row(doc, 'assemblyai').health, { state: 'stale', last: 'unreachable', reason: 'vault locked', source: 'nightly check', at: iso(NOW - 6 * 3600_000) });
    assert.ok(doc.errors.includes('direct.json: 5 stale row(s)'), doc.errors.join('; '));
    assert.ok(doc.errors.some((e) => /^direct\.json (stale|dated in the future)/.test(e)), doc.errors.join('; '));
  }
});

// ── xreview r1 #4: the spend week ─────────────────────────────────────────────────────────────────────────────────
test('r1 #4: only rows of real days in [since, today] with finite, non-negative measures count; the rest are counted', () => {
  const base = { key_alias: 'jobs', provider: 'azure', model: 'foundry/gpt-6.1-sol', spend_usd: 100, requests: 100, tokens_in: 100, tokens_out: 100 };
  const sp = { ok: true, rows: [...spend.rows,
    { ...base, day: '2026-12-24' }, { ...base, day: '2026-12-99' }, { ...base, day: '9999' }, { ...base, day: '2026-12-10' },
    { ...base, day: '2026-12-22', requests: -5 }, { ...base, day: '2026-12-22', spend_usd: 'Infinity' }, { ...base, day: '2026-12-22', tokens_in: '7' },
    { ...base, day: '2026-02-30' }, { ...base, day: 20261222 },
    // inside [since, today] as strings, yet no real day: only the calendar check refuses them
    { ...base, day: '2026-12-1z' }, { ...base, day: '2026-12-2' }] };
  const doc = build(inp({ spend: sp }), NOW);
  assert.equal(row(doc, 'foundry/gpt-6.1-sol').week, null);   // r2 #3: a model with a rejected row has no partial total
  assert.deepEqual(row(doc, 'local/katana-qwen35-9b').week, { calls: 2, tokens: 930 });
  assert.ok(doc.errors.includes('spend: 11 row(s) rejected'), doc.errors.join('; '));
});

test('r1 #4: unreadable spend leaves every gateway week unknown (null), never zero', () => {
  const doc = build(inp({ spend: null }), NOW);
  for (const n of ['local/katana-qwen35-9b', 'foundry/gpt-6.1-sol', 'nebius/glm-5.4']) assert.equal(row(doc, n).week, null, n);
  assert.ok(doc.errors.includes('spend unreadable'));
});

// ── xreview r1 #5: the join and the dedup ─────────────────────────────────────────────────────────────────────────
test('r1 #5: a host serving model A never lends its health to model B listed on that host', () => {
  const r = { ok: true, models: [
    { name: 'local/a', provider: 'local', billing_class: 'local', enabled: true, host: { kind: 'ollama', name: 'hx' } },
    { name: 'local/b', provider: 'local', billing_class: 'local', enabled: true, host: { kind: 'ollama', name: 'hx' } },
  ] };
  const h = { hx: { schema: 'forge.host/v1', host: 'hx', kind: 'llm', role: null, model: 'a', state: 'loaded', ts: iso(NOW - 1000), endpoint: { kind: 'ollama', litellm_model: 'local/a' } } };
  const doc = build(inp({ route: r, hosts: h }), NOW);
  assert.equal(row(doc, 'local/a').health.state, 'loaded');
  assert.equal(row(doc, 'local/b').health.state, 'no report');
  assert.equal(row(doc, 'a'), undefined, 'the report used for local/a is not also its own row');
  // and with no gateway name in the report, two gateway models on the host: neither takes it, it is its own row
  h.hx.endpoint.litellm_model = null;
  const doc2 = build(inp({ route: r, hosts: h }), NOW);
  assert.equal(row(doc2, 'local/a').health.state, 'no report');
  assert.equal(row(doc2, 'local/b').health.state, 'no report');
  assert.equal(row(doc2, 'a').health.state, 'loaded');
  assert.ok(doc2.errors.includes('host feed: no report for 2 gateway model(s)'), doc2.errors.join('; '));
});

test('r1 #5: two reports naming one gateway model are a conflict, never a silent pick', () => {
  const h = { ...clone(hosts), b2: { ...clone(hosts['familiar-b60']), host: 'b2', state: 'idle' } };
  const doc = build(inp({ hosts: h }), NOW);
  assert.deepEqual(row(doc, 'local/b60-qwen36-coder').health, { state: 'conflict', source: 'host feed', at: null });
  assert.ok(doc.errors.includes('host feed: 2 conflicting report(s)'), doc.errors.join('; '));
  assert.equal(row(doc, 'qwen3.6-coder'), undefined);
});

test('r1 #5: rows are distinct by route, name and host: same-named gateway and direct models are two rows; a third is dropped and counted', () => {
  const dd = clone(direct);
  dd.models.push({ name: 'foundry/gpt-6.1-sol', route: 'vendor', provider: 'Azure AI Foundry', kind: 'llm', tier: 'credit', reachable: true, checked: iso(NOW - 1000), error: null });
  dd.models.push({ name: 'foundry/gpt-6.1-sol', route: 'vendor', provider: 'Azure AI Foundry', kind: 'llm', tier: 'credit', reachable: true, checked: iso(NOW - 1000), error: null });
  const doc = build(inp({ direct: dd }), NOW);
  assert.equal(row(doc, 'foundry/gpt-6.1-sol').route, 'gateway');
  assert.equal(row(doc, 'foundry/gpt-6.1-sol@vendor').route, 'vendor');
  assert.equal(row(doc, 'foundry/gpt-6.1-sol@vendor').label, 'foundry/gpt-6.1-sol');
  assert.equal(doc.models.filter((m) => m.label === 'foundry/gpt-6.1-sol').length, 2);
  assert.ok(doc.errors.includes('models: 1 duplicate row(s) dropped'), doc.errors.join('; '));
});

// ── xreview r1 #6: enabled and billing class ──────────────────────────────────────────────────────────────────────
test('r1 #6: enabled must be a boolean and the billing class a known one; else unknown, counted', () => {
  const r = clone(route);
  r.models.push({ name: 'x/str-false', provider: 'azure', billing_class: 'first-party', enabled: 'false' });
  r.models.push({ name: 'x/no-enabled', provider: 'azure', billing_class: 'first-party' });
  r.models.push({ name: 'x/seat-class', provider: 'anthropic', billing_class: 'seat', enabled: true });
  const doc = build(inp({ route: r }), NOW);
  assert.deepEqual(row(doc, 'x/str-false').health, { state: 'unknown', source: 'gateway registry', at: iso(NOW) });
  assert.equal(row(doc, 'x/no-enabled').health.state, 'unknown');
  assert.equal(row(doc, 'x/seat-class').cost, 'unknown');
  assert.equal(row(doc, 'x/seat-class').health.state, 'enabled');
  assert.ok(doc.errors.includes('gateway registry: 2 row(s) with no boolean enabled'), doc.errors.join('; '));
  assert.ok(doc.errors.includes('gateway registry: 1 unknown billing class(es)'), doc.errors.join('; '));
});

// ── xreview r2 #1: identifiers. Names come from fleet-owned config (the gateway registry, the host poller, the nightly
// check); model() and host() are the backstop that keeps a secret-shaped or address-shaped value out if one lands there.
const ID_SECRETS = [...SECRETS, 'assemblyai-api-key', '10.0.6.9', 'abcSECRETxyz9876543210', 'my_token', 'vault/secret/x', 'pk-test-abc',
  'sk-live-abc123', 'user-password', 'x/bearer', 'model-10.0.0.1-q4', 'local/api_key'];
const ID_FORBIDDEN = /SECRET|sk-live|example\.com|10\.0\.|https?:|assemblyai-api-key|"leak"|my_token|vault\/secret|pk-test|user-password|x\/bearer|api_key/;
test('r2 #1: the backstop: a secret-shaped or address-shaped value planted as a gateway name, host name, host-feed model, report name or direct name is refused and counted', () => {
  for (const P of ID_SECRETS) {
    const r = { ok: true, models: [
      { name: P, provider: 'azure', billing_class: 'first-party', enabled: true },
      { name: 'local/g1', provider: 'local', billing_class: 'local', enabled: true, host: { kind: 'ollama', name: P } },
    ] };
    const rep = (hn, over) => ({ schema: 'forge.host/v1', host: hn, kind: 'llm', role: null, model: 'm-ok', state: 'idle', ts: iso(NOW - 1000), endpoint: { kind: 'ollama', litellm_model: null }, ...over });
    const h = { hp: rep('hp', { model: P }), hq: rep('hq', { model: 'm-q', endpoint: { kind: 'ollama', litellm_model: P } }) };
    if (typeof P === 'string') h[P] = rep(P, { model: 'm-h' });     // a host name as its file key and its host field
    const dd = { schema: 'forge.direct/v1', ts: iso(NOW - 1000), models: [
      { name: P, route: 'vendor', provider: 'Google', kind: 'llm', tier: 'credit', reachable: true, checked: iso(NOW - 1000), error: null },
      { name: 'd-ok', route: 'local', provider: null, kind: 'wake', host: P, tier: 'local', reachable: true, checked: iso(NOW - 1000), error: null },
    ] };
    const sp = { ok: true, rows: [{ day: '2026-12-23', key_alias: 'a', provider: 'a', model: P, spend_usd: 1, requests: 1, tokens_in: 1, tokens_out: 1 }] };
    const doc = build({ route: r, hosts: h, direct: dd, spend: sp }, NOW);
    const out = JSON.stringify(doc);
    assert.ok(!ID_FORBIDDEN.test(out), `${JSON.stringify(P)} reached the feed: ${out}`);
    const why = `${JSON.stringify(P)}: ${doc.errors.join('; ')}`;
    assert.ok(doc.errors.includes('gateway registry: 2 row(s) with a refused name'), why);
    assert.ok(doc.errors.includes('host feed: 2 row(s) with a refused name'), why);
    assert.ok(doc.errors.includes('direct.json: 2 row(s) with a refused name'), why);
    if (typeof P === 'string') assert.ok(doc.errors.includes('host feed: 1 report(s) unreadable'), why);
    assert.equal(row(doc, 'local/g1').host, null, why);
    assert.equal(row(doc, 'local/g1').card, null, why);
    assert.equal(row(doc, 'd-ok').host, null, why);
    assert.ok(row(doc, 'm-q'), why);                                 // the report is still read, its refused name is not
    assert.equal(row(doc, 'm-h'), undefined, why);
    assert.deepEqual(doc.models.map((m) => m.name).sort(), ['d-ok', 'local/g1', 'm-q'], why);
  }
});

test('r2 #1: real-shaped names pass: credential words count only as whole words, a long mixed run only from 20 characters', () => {
  const ok = ['local/donkey-4b', 'keyboard-1b', 'tokenizer-x', 'foundry-inner-auth', 'Meta-Llama-3.1-70B-Instruct', 'qwen3.5:9b',
    'en_GB-cori-high', 'claude-opus-5-5', 'monkeys/passport-7b', 'abcdefghij123456789', 'gpt-4o-mini-2024-07-18'];
  const bad = ['abcdefghij1234567890', 'local/key', 'secrets-store', 'x.token.y', 'Bearer', 'RK-abc', 'a://b', 'm-192.168.1.1'];
  const r = { ok: true, models: [...ok, ...bad].map((n) => ({ name: n, provider: 'azure', billing_class: 'first-party', enabled: true })) };
  const doc = build(inp({ route: r }), NOW);
  for (const n of ok) assert.ok(row(doc, n), n);
  for (const n of bad) assert.equal(row(doc, n), undefined, n);
  assert.ok(doc.errors.includes(`gateway registry: ${bad.length} row(s) with a refused name`), doc.errors.join('; '));
  const hr = { ok: true, models: ['familiar-donkey', 'familiar-b60', 'katana'].map((hn, k) => ({ name: `local/h${k}`, provider: 'local', billing_class: 'local', enabled: true, host: { kind: 'ollama', name: hn } })) };
  const d2 = build(inp({ route: hr }), NOW);
  assert.deepEqual(['local/h0', 'local/h1', 'local/h2'].map((n) => row(d2, n).host), ['familiar-donkey', 'familiar-b60', 'katana']);
  assert.ok(!d2.errors.some((e) => /refused name/.test(e)), d2.errors.join('; '));
  // a secret's shape: a long random alphanumeric run, alone or inside a name, is refused; a real name passes
  const RAND = 'q7Zk2Lm9Xa4Pw8Rt3Vb6Nc1Hd5Js0Gf2';   // 32 characters, letters and digits
  assert.equal(RAND.length, 32);
  const runs = { ok: true, models: [RAND, `local/${RAND}-q4`, `vendor.${RAND}`, 'local/donkey-4b'].map((n) => ({ name: n, provider: 'azure', billing_class: 'first-party', enabled: true })) };
  const d4 = build(inp({ route: runs }), NOW);
  assert.deepEqual(d4.models.filter((m) => m.route === 'gateway').map((m) => m.name), ['local/donkey-4b']);
  assert.ok(!JSON.stringify(d4).includes(RAND));
  assert.ok(d4.errors.includes('gateway registry: 3 row(s) with a refused name'), d4.errors.join('; '));
  // a host name is a DNS label: a model-shaped one (capitals, dots, a slash) is refused too, and leaves host null
  const odd = { ok: true, models: ['Katana', 'katana.lan', 'a/b'].map((hn, k) => ({ name: `local/o${k}`, provider: 'local', billing_class: 'local', enabled: true, host: { kind: 'ollama', name: hn } })) };
  const dd = { schema: 'forge.direct/v1', ts: iso(NOW - 1000), models: [{ name: 'd-odd', route: 'local', kind: 'wake', host: 'Familiar.LAN', tier: 'local', reachable: true, checked: iso(NOW - 1000), error: null }] };
  const d3 = build(inp({ route: odd, direct: dd }), NOW);
  for (const n of ['local/o0', 'local/o1', 'local/o2', 'd-odd']) assert.equal(row(d3, n).host, null, n);
  assert.ok(d3.errors.includes('gateway registry: 3 row(s) with a refused name'), d3.errors.join('; '));
  assert.ok(d3.errors.includes('direct.json: 1 row(s) with a refused name'), d3.errors.join('; '));
});

// ── xreview r2 #2: no row is dropped silently ─────────────────────────────────────────────────────────────────────
test('r2 #2: a null row, a missing name and an invalid name are counted, per source', () => {
  const r = { ok: true, models: [null, { provider: 'azure', billing_class: 'first-party', enabled: true }, { name: 'bad name', enabled: true }, route.models[3]] };
  const base = { schema: 'forge.host/v1', kind: 'llm', role: null, state: 'idle', ts: iso(NOW - 1000), endpoint: { kind: 'ollama', litellm_model: null } };
  const h = { n1: { ...base, host: 'n1' }, n2: { ...base, host: 'n2', model: 'bad name' }, n3: { ...base, host: 'n3', model: 'fine' } };
  const dd = { schema: 'forge.direct/v1', ts: iso(NOW - 1000), models: [null, { route: 'vendor', reachable: true, checked: iso(NOW - 1000) }, { name: 'bad name', route: 'vendor' }, direct.models[0]] };
  const doc = build(inp({ route: r, hosts: h, direct: dd }), NOW);
  assert.ok(doc.errors.includes('gateway registry: 3 row(s) with a refused name'), doc.errors.join('; '));
  assert.ok(doc.errors.includes('host feed: 2 row(s) with a refused name'), doc.errors.join('; '));
  assert.ok(doc.errors.includes('direct.json: 3 row(s) with a refused name'), doc.errors.join('; '));
  assert.deepEqual(doc.models.map((m) => m.name).sort(), ['assemblyai', 'fine', 'foundry/gpt-6.1-sol']);
  // a document of invalid names only is not a quiet empty source
  const only = build(inp({ direct: { schema: 'forge.direct/v1', ts: iso(NOW - 1000), models: [{ name: '' }, { name: 'a b' }] } }), NOW);
  assert.ok(only.errors.includes('direct.json: 2 row(s) with a refused name'), only.errors.join('; '));
  // the clean fixtures refuse nothing
  assert.ok(!build(inp(), NOW).errors.some((e) => /refused name/.test(e)));
});

// ── xreview r2 #3: a rejected spend row never leaves a measured-looking total ──────────────────────────────────────
test('r2 #3: a model with a rejected spend row has week null; others keep theirs; an unattributable row makes every gateway week null', () => {
  const bad = { day: '2026-12-22', key_alias: 'jobs', provider: 'azure', spend_usd: 1, requests: -1, tokens_in: 1, tokens_out: 1 };
  // a valid row and a rejected one for one model
  let doc = build(inp({ spend: { ok: true, rows: [...spend.rows, { ...bad, model: 'foundry/gpt-6.1-sol' }] } }), NOW);
  assert.equal(row(doc, 'foundry/gpt-6.1-sol').week, null);
  assert.deepEqual(row(doc, 'local/katana-qwen35-9b').week, { calls: 2, tokens: 930 });
  assert.deepEqual(row(doc, 'nebius/glm-5.4').week, { calls: 0, tokens: 0, usd: 0 });
  assert.ok(doc.errors.includes('spend: 1 row(s) rejected'), doc.errors.join('; '));
  // the only row of a model is rejected: unknown, never a zero
  const rows = spend.rows.filter((x) => x.model !== 'local/katana-qwen35-9b');
  doc = build(inp({ spend: { ok: true, rows: [...rows, { ...bad, model: 'local/katana-qwen35-9b', day: '2026-12-99', requests: 2 }] } }), NOW);
  assert.equal(row(doc, 'local/katana-qwen35-9b').week, null);
  assert.deepEqual(row(doc, 'foundry/gpt-6.1-sol').week, { calls: 15, tokens: 1350, usd: 2 });
  // a rejected row naming no valid model could belong to any: every gateway week is unknown
  for (const x of [{ ...bad, model: 'bad name', requests: 1 }, { ...bad, requests: 1, model: undefined }, null, 'row']) {
    doc = build(inp({ spend: { ok: true, rows: [...spend.rows, x] } }), NOW);
    for (const m of doc.models.filter((y) => y.route === 'gateway')) assert.equal(m.week, null, `${m.name} with ${JSON.stringify(x)}`);
    assert.ok(doc.errors.includes('spend: 1 row(s) rejected'), doc.errors.join('; '));
  }
});

// ── xreview r2 #4: a report is the host it says it is ─────────────────────────────────────────────────────────────
test('r2 #4: a report whose host differs from its file name is unreadable, never lent to that host', () => {
  const r = { ok: true, models: [{ name: 'local/a', provider: 'local', billing_class: 'local', enabled: true, host: { kind: 'ollama', name: 'hx' } }] };
  const h = { hx: { schema: 'forge.host/v1', host: 'hy', kind: 'llm', role: null, model: 'a', state: 'loaded', ts: iso(NOW - 1000), vram_mib: { total: 8, used: 7 }, endpoint: { kind: 'ollama', litellm_model: null } } };
  const doc = build(inp({ route: r, hosts: h }), NOW);
  assert.deepEqual(row(doc, 'local/a').health, { state: 'no report', source: 'host feed', at: null });
  assert.ok(doc.errors.includes('host feed: 1 report(s) unreadable'), doc.errors.join('; '));
  assert.ok(doc.errors.includes('host feed: no report for 1 gateway model(s)'), doc.errors.join('; '));
  assert.equal(row(doc, 'a'), undefined);
  for (const bad of [undefined, null, 'HX', 'h x']) {
    const d2 = build(inp({ route: r, hosts: { hx: { ...h.hx, host: bad } } }), NOW);
    assert.equal(row(d2, 'local/a').health.state, 'no report', String(bad));
  }
});

test('r2 #4: a report named by a gateway model but from another host is a counted conflict, not a healthy row', () => {
  const r = { ok: true, models: [{ name: 'local/a', provider: 'local', billing_class: 'local', enabled: true, host: { kind: 'ollama', name: 'hx' } }] };
  const h = { hz: { schema: 'forge.host/v1', host: 'hz', kind: 'llm', role: null, model: 'a', state: 'loaded', ts: iso(NOW - 1000), vram_mib: { total: 8, used: 7 }, endpoint: { kind: 'ollama', litellm_model: 'local/a' } } };
  const doc = build(inp({ route: r, hosts: h }), NOW);
  assert.deepEqual(row(doc, 'local/a').health, { state: 'conflict', source: 'host feed', at: null });
  assert.equal(row(doc, 'local/a').host, 'hx');
  assert.equal(row(doc, 'local/a').vram_mib?.used ?? null, null, 'no VRAM from another host');
  assert.ok(doc.errors.includes('host feed: 1 conflicting report(s)'), doc.errors.join('; '));
  assert.equal(row(doc, 'a'), undefined, 'the report is claimed, not also its own row');
  // the control: the same report from the registered host joins
  const ok = build(inp({ route: r, hosts: { hx: { ...h.hz, host: 'hx' } } }), NOW);
  assert.equal(row(ok, 'local/a').health.state, 'loaded');
  assert.ok(!ok.errors.some((e) => /conflicting/.test(e)), ok.errors.join('; '));
});

// ── xreview r3 #1: an address is refused wherever it sits in a name ───────────────────────────────────────────────
// model() and host() are a backstop over fleet-owned config, not a proof: these are the address shapes they refuse.
const ADDRS = ['local/m10.0.6.9q4', 'm10.0.6.9', 'x192.168.1.1y', '2001:db8::1', 'local/m-2001:db8::1-q4', '::1', 'fe80:0:0:1-x',
  'local/Fe80:aB:0:1-q4'];
const ADDR_FORBIDDEN = /10\.0\.6\.9|192\.168\.1\.1|2001:db8|::1|fe80:0:0:1|Fe80:aB/;
test('r3 #1: an IPv4 address with letters around it and an IPv6 address are refused as a gateway name, a host-feed model and a direct name; counted, never in the feed', () => {
  for (const P of ADDRS) {
    const r = { ok: true, models: [{ name: P, provider: 'azure', billing_class: 'first-party', enabled: true }, route.models[3]] };
    const rep = (hn, over) => ({ schema: 'forge.host/v1', host: hn, kind: 'llm', role: null, model: 'm-ok', state: 'idle', ts: iso(NOW - 1000), endpoint: { kind: 'ollama', litellm_model: null }, ...over });
    const h = { hp: rep('hp', { model: P }), hq: rep('hq', { model: 'm-q' }) };
    const dd = { schema: 'forge.direct/v1', ts: iso(NOW - 1000), models: [
      { name: P, route: 'vendor', provider: 'Google', kind: 'llm', tier: 'credit', reachable: true, checked: iso(NOW - 1000), error: null },
      { name: 'd-ok', route: 'local', provider: null, kind: 'wake', host: 'familiar', tier: 'local', reachable: true, checked: iso(NOW - 1000), error: null },
    ] };
    const doc = build(inp({ route: r, hosts: h, direct: dd }), NOW);
    const why = `${P}: ${doc.errors.join('; ')}`;
    assert.ok(!ADDR_FORBIDDEN.test(JSON.stringify(doc)), `${P} reached the feed`);
    assert.ok(doc.errors.includes('gateway registry: 1 row(s) with a refused name'), why);
    assert.ok(doc.errors.includes('host feed: 1 row(s) with a refused name'), why);
    assert.ok(doc.errors.includes('direct.json: 1 row(s) with a refused name'), why);
    assert.deepEqual(doc.models.map((m) => m.name).sort(), ['d-ok', 'foundry/gpt-6.1-sol', 'm-q'], why);
  }
  // the control: real-shaped names with dots, digits and one colon pass
  const ok = ['qwen3.5:9b', 'ollama/llama3:8b', 'Meta-Llama-3.1-70B-Instruct', 'gpt-4o-mini-2024-07-18', 'v1.2.3', 'local/b60-qwen36-coder',
    'gpt-oss:20b', 'en_GB-cori-high', 'deepseek-r1:1.5b'];
  const doc = build(inp({ route: { ok: true, models: ok.map((n) => ({ name: n, provider: 'azure', billing_class: 'first-party', enabled: true })) } }), NOW);
  for (const n of ok) assert.ok(row(doc, n), n);
  assert.ok(!doc.errors.some((e) => /refused name/.test(e)), doc.errors.join('; '));
});

// ── xreview r3 #2: a report's own model name is checked on the way in, joined or not ──────────────────────────────
test('r3 #2: a report joined to a gateway row, or suppressed as a conflict, with a refused or missing model is counted once; the gateway row keeps its health', () => {
  const b60 = hosts['familiar-b60'];
  for (const [what, m] of [['refused', 'bad name'], ['missing', undefined], ['an address', 'm10.0.6.9q4']]) {
    const h = { ...clone(hosts), 'familiar-b60': { ...clone(b60), model: m } };
    if (m === undefined) delete h['familiar-b60'].model;
    const doc = build(inp({ hosts: h }), NOW);
    const why = `${what}: ${doc.errors.join('; ')}`;
    assert.ok(doc.errors.includes('host feed: 1 row(s) with a refused name'), why);
    const g = row(doc, 'local/b60-qwen36-coder');
    assert.equal(g.health.state, 'loaded', why);                      // the join still lends health and VRAM
    assert.deepEqual(g.vram_mib, { total: 24576, used: 20000 }, why);
    assert.ok(!JSON.stringify(doc).includes('10.0.6.9'), why);
  }
  // a report whose model and gateway name are both refused is one report, counted once
  const both = { ...clone(hosts), 'familiar-b60': { ...clone(b60), model: 'bad name', endpoint: { kind: 'llama.cpp', litellm_model: 'bad name' } } };
  assert.ok(build(inp({ hosts: both }), NOW).errors.includes('host feed: 1 row(s) with a refused name'));
  // suppressed as a conflict: two reports naming one gateway model, one with a refused model
  const twin = { ...clone(b60), host: 'familiar-b61', model: 'bad name' };
  const doc = build(inp({ hosts: { ...clone(hosts), 'familiar-b61': twin } }), NOW);
  assert.ok(doc.errors.includes('host feed: 1 row(s) with a refused name'), doc.errors.join('; '));
  assert.ok(doc.errors.includes('host feed: 2 conflicting report(s)'), doc.errors.join('; '));
  assert.equal(row(doc, 'local/b60-qwen36-coder').health.state, 'conflict');
  // suppressed as a wrong-host conflict, with no model
  const r = { ok: true, models: [{ name: 'local/a', provider: 'local', billing_class: 'local', enabled: true, host: { kind: 'ollama', name: 'hx' } }] };
  const hz = { hz: { schema: 'forge.host/v1', host: 'hz', kind: 'llm', role: null, state: 'loaded', ts: iso(NOW - 1000), endpoint: { kind: 'ollama', litellm_model: 'local/a' } } };
  const d2 = build(inp({ route: r, hosts: hz }), NOW);
  assert.ok(d2.errors.includes('host feed: 1 row(s) with a refused name'), d2.errors.join('; '));
  assert.ok(d2.errors.includes('host feed: 1 conflicting report(s)'), d2.errors.join('; '));
  // the control: the clean fixtures refuse no report
  assert.ok(!build(inp(), NOW).errors.some((e) => /host feed: \d+ row\(s\) with a refused name/.test(e)));
});

// ── xreview r3 #3: conflicts are counted per report ──────────────────────────────────────────────────────────────
test('r3 #3: one report from a fourth host naming a model three gateway rows share is 1 conflicting report; all three rows are conflict', () => {
  const g = (hn) => ({ name: 'local/a', provider: 'local', billing_class: 'local', enabled: true, host: { kind: 'ollama', name: hn } });
  const r = { ok: true, models: [g('h1'), g('h2'), g('h3')] };
  const h4 = { h4: { schema: 'forge.host/v1', host: 'h4', kind: 'llm', role: null, model: 'a', state: 'loaded', ts: iso(NOW - 1000), endpoint: { kind: 'ollama', litellm_model: 'local/a' } } };
  const doc = build(inp({ route: r, hosts: h4 }), NOW);
  assert.ok(doc.errors.includes('host feed: 1 conflicting report(s)'), doc.errors.join('; '));
  const rows = doc.models.filter((m) => m.route === 'gateway');
  assert.equal(rows.length, 3);
  for (const m of rows) assert.equal(m.health.state, 'conflict', m.name);
  // two reports naming it from two other hosts: 2, however many rows share the name
  const h5 = { ...h4, h5: { ...h4.h4, host: 'h5' } };
  const d2 = build(inp({ route: r, hosts: h5 }), NOW);
  assert.ok(d2.errors.includes('host feed: 2 conflicting report(s)'), d2.errors.join('; '));
});

// ── publication: a failed write leaves the previous feed as it was ────────────────────────────────────────────────
test('publish: a plan dir others can write fails the CHECK (exit 1) and leaves the previous models.json byte-identical', async () => {
  const d = home();
  const plan = join(d, 'plan'); mkdirSync(plan, { recursive: true, mode: 0o700 });
  const prev = '{"schema":"forge.models/v1","previous":true}\n';
  writeFileSync(join(plan, 'models.json'), prev, { mode: 0o640 });
  chmodSync(plan, 0o777);
  const f = join(d, 'in.json'); writeFileSync(f, JSON.stringify(inp()));
  const { code, out } = await script({ HOME: d, MODELS_FEED_INPUTS: f, MODELS_FEED_PLAN: plan });
  chmodSync(plan, 0o700);
  assert.equal(code, 1);
  assert.match(out, /^fail\tmodels\.json not written \(EPATH\)\n$/);
  assert.equal(readFileSync(join(plan, 'models.json'), 'utf8'), prev);
});
