// scripts/checks/models-feed.mjs: one feed of every model the fleet can reach (Flow 688e7ec2, Sen 09:3x, JP #5490).
// build() is pure: the gateway registry (forge route show), the host feed files, direct.json (the nightly CHECK
// forge-models) and a week of forge spend go in; forge.models/v1 comes out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { writeFileSync, readFileSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { C, fresh } from '../test-helpers/checks-harness.js';
import { build, weekSince } from '../scripts/checks/models-feed.mjs';

const NOW = Date.parse('2026-12-23T23:00:00Z');
const iso = (ms) => new Date(ms).toISOString();
const route = {
  ok: true,
  gateway: { host: 'ubox0', url: 'http://10.0.6.11:4000' },
  models: [
    { name: 'local/katana-qwen35-9b', provider: 'local', billing_class: 'local', enabled: true, host: { kind: 'ollama', name: 'katana', quant: 'Q4_K_M', sleeps: true, vram_total_mib: 11264 }, note: 'desktop RTX 2080 Ti; secret-ish note', upstream: '' },
    { name: 'local/familiar-nomic-embed', provider: 'local', billing_class: 'local', enabled: true, mode: 'embedding', host: { kind: 'ollama', name: 'familiar-gpu1', vram_total_mib: 4096 } },
    { name: 'foundry/gpt-6.1-sol', provider: 'azure', billing_class: 'first-party', enabled: true, price_usd_per_mtok: { input: 2, output: 8 }, upstream: 'azure/gpt-6.1-sol' },
    { name: 'nebius/glm-5.4', provider: 'nebius', billing_class: 'first-party', enabled: false, disabled_reason: 'upstream-deprecated' },
  ],
};
const hosts = {
  katana: { schema: 'forge.host/v1', host: 'katana', kind: 'llm', model: 'qwen3.5:9b', state: 'asleep', ts: iso(NOW - 120_000), vram_mib: { total: 11264, used: 0 }, endpoint: { kind: 'ollama', litellm_model: 'local/katana-qwen35-9b' }, error: null },
  'familiar-piper-cori': { schema: 'forge.host/v1', host: 'familiar-piper-cori', kind: 'speech', role: 'tts', model: 'en_GB-cori-high', state: 'idle', ts: iso(NOW - 60_000), endpoint: { kind: 'wyoming' }, error: null },
  'familiar-scribe': { schema: 'forge.host/v1', host: 'familiar-scribe', kind: 'speech', role: 'asr', model: 'en_GB-cori-high', state: 'idle', ts: iso(NOW - 60_000), endpoint: { kind: 'http' }, error: null },
  'familiar-old': { schema: 'forge.host/v1', host: 'familiar-old', kind: 'llm', model: 'old', state: 'loaded', ts: iso(NOW - 3 * 3600_000), error: null },
};
const direct = {
  schema: 'forge.direct/v1', ts: iso(NOW - 6 * 3600_000), models: [
    { name: 'assemblyai', label: 'AssemblyAI', route: 'vendor', provider: 'AssemblyAI', kind: 'stt', tier: 'credit ($150 hackathon credits)', policy: 'vendor-direct', vault: 'assemblyai-api-key', reachable: false, checked: iso(NOW - 6 * 3600_000), error: 'vault locked' },
    { name: 'openwakeword', label: 'openWakeWord', route: 'local', kind: 'wake', host: 'familiar', tier: 'local', policy: 'local', reachable: true, checked: iso(NOW - 6 * 3600_000), error: null },
    { name: 'claude-opus-5-5', label: 'Opus 5.5', route: 'vendor', provider: 'Anthropic', kind: 'chat', tier: 'seat', policy: 'claude-teamclaude-only', reachable: true, checked: iso(NOW - 6 * 3600_000), error: null },
    { name: 'foundry-inner-auth', label: 'Foundry (Entra)', route: 'vendor', provider: 'Azure', kind: 'chat', auth: 'entra', tier: 'credit (Sponsorship)', reachable: true, checked: iso(NOW - 6 * 3600_000), error: null },
    { name: 'google-ai', label: 'Google AI', route: 'vendor', provider: 'Google', kind: 'chat', tier: 'AI Studio key', vault: 'aistudio someone@example.com API gemini', reachable: false, checked: iso(NOW - 6 * 3600_000), error: 'vault locked' },
  ],
};
const spend = { ok: true, rows: [
  { day: '2026-12-10', key_alias: 'jobs', provider: 'azure', model: 'foundry/gpt-6.1-sol', spend_usd: 40, requests: 1000, tokens_in: 9, tokens_out: 9 },   // before the week
  { day: '2026-12-20', key_alias: 'jobs', provider: 'azure', model: 'foundry/gpt-6.1-sol', spend_usd: 1.5, requests: 10, tokens_in: 1000, tokens_out: 200 },
  { day: '2026-12-23', key_alias: 'dreamteam', provider: 'azure', model: 'foundry/gpt-6.1-sol', spend_usd: 0.5, requests: 5, tokens_in: 100, tokens_out: 50 },
  { day: '2026-12-23', key_alias: 'dreamteam', provider: 'local', model: 'local/katana-qwen35-9b', spend_usd: 0, requests: 2, tokens_in: 771, tokens_out: 159 },
  { day: '2026-12-23', key_alias: 'jobs', provider: 'other', model: 'other', spend_usd: 9, requests: 99, tokens_in: 1, tokens_out: 1 },
] };
const inp = (over = {}) => ({ route, hosts, direct, spend, ...over });
const row = (doc, name) => doc.models.find((m) => m.name === name);

test('models-feed: every gateway model, host-feed model and direct model is one row, schema forge.models/v1', () => {
  const doc = build(inp(), NOW);
  assert.equal(doc.schema, 'forge.models/v1');
  assert.equal(doc.ts, iso(NOW));
  assert.equal(doc.poller, 'teamclaude-models-feed');
  const names = doc.models.map((m) => m.name).sort();
  assert.deepEqual(names, ['assemblyai', 'claude-opus-5-5', 'en_GB-cori-high', 'en_GB-cori-high@familiar-scribe', 'foundry-inner-auth', 'foundry/gpt-6.1-sol',
    'google-ai', 'local/familiar-nomic-embed', 'local/katana-qwen35-9b', 'nebius/glm-5.4', 'old', 'openwakeword']);
});

test('models-feed: a gateway model carries host, card, VRAM, purpose, endpoint, auth, health, week use and cost class', () => {
  const doc = build(inp(), NOW);
  const k = row(doc, 'local/katana-qwen35-9b');
  assert.equal(k.host, 'katana');
  assert.equal(k.card, 'RTX 2080 Ti');
  assert.deepEqual(k.vram_mib, { total: 11264, used: 0 });
  assert.equal(k.purpose, 'chat');
  assert.deepEqual(k.endpoint, { via: 'gateway', model: 'local/katana-qwen35-9b', runtime: 'ollama' });
  assert.equal(k.auth, 'gateway key');
  assert.deepEqual(k.health, { state: 'asleep', source: 'host feed', at: iso(NOW - 120_000) });
  assert.deepEqual(k.week, { calls: 2, tokens: 930 });
  assert.equal(k.cost, 'local');
  const g = row(doc, 'foundry/gpt-6.1-sol');
  assert.equal(g.cost, 'paid');
  assert.equal(g.provider, 'Azure AI Foundry');
  assert.deepEqual(g.week, { calls: 15, tokens: 1350, usd: 2 });
  assert.equal(g.host, null);
  assert.deepEqual(g.health, { state: 'enabled', source: 'gateway registry', at: iso(NOW) });
  const e = row(doc, 'local/familiar-nomic-embed');
  assert.equal(e.purpose, 'embedding');
  assert.equal(e.card, null);                  // no card on record for that host: null, never a guess
  assert.deepEqual(e.health, { state: 'no report', source: 'host feed', at: null });
  const off = row(doc, 'nebius/glm-5.4');
  assert.deepEqual(off.health, { state: 'disabled', reason: 'upstream-deprecated', source: 'gateway registry', at: iso(NOW) });
  assert.deepEqual(off.week, { calls: 0, tokens: 0, usd: 0 });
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

test('models-feed: a seat model, an Entra model and a vault model say their kind of auth and cost', () => {
  const doc = build(inp(), NOW);
  assert.equal(row(doc, 'claude-opus-5-5').cost, 'seat');
  assert.equal(row(doc, 'claude-opus-5-5').auth, 'teamclaude seat');
  assert.equal(row(doc, 'foundry-inner-auth').auth, 'Entra token');
  assert.equal(row(doc, 'foundry-inner-auth').cost, 'credit');
  assert.equal(row(doc, 'google-ai').auth, 'vault key');
  assert.equal(row(doc, 'en_GB-cori-high@familiar-scribe').purpose, 'speech to text');
});

test('models-feed: no address, note or key text reaches the feed', () => {
  const s = JSON.stringify(build(inp(), NOW));
  assert.ok(!/10\.0\.6\.|https?:\/\/|secret-ish|RTX 2080 Ti; |@example|aistudio/.test(s), s);
});

test('models-feed: a source that cannot be read is named in errors, and the rest still builds', () => {
  const doc = build(inp({ route: null, spend: null }), NOW);
  assert.deepEqual(doc.errors.sort(), ['gateway registry unreadable', 'spend unreadable']);
  assert.ok(row(doc, 'en_GB-cori-high'));
  assert.ok(row(doc, 'assemblyai'));
  const doc2 = build(inp({ direct: { schema: 'forge.direct/v1', ts: iso(NOW - 50 * 3600_000), models: [] } }), NOW);
  assert.deepEqual(doc2.errors, ['direct.json stale (over 36 h)']);
});

test('models-feed: the spend week is the six UTC days before today and today', () => {
  assert.equal(weekSince(NOW), '2026-12-17');
});

test('models-feed: the script writes models.json 0640 from fixture inputs and prints one line', async () => {
  const d = fresh();
  const plan = join(d, 'plan'); mkdirSync(plan, { recursive: true, mode: 0o700 });
  const f = join(d, 'in.json'); writeFileSync(f, JSON.stringify(inp()));
  const out = await new Promise((res) => execFile('node', [join(C, 'models-feed.mjs')], {
    env: { PATH: process.env.PATH, HOME: d, MODELS_FEED_INPUTS: f, MODELS_FEED_PLAN: plan, MODELS_FEED_NOW_MS: String(NOW) },
  }, (e, so) => res(so)));
  assert.match(out, /^ok\t12 models \(4 gateway, 3 host feed, 5 direct\)\n$/);
  const doc = JSON.parse(readFileSync(join(plan, 'models.json'), 'utf8'));
  assert.equal(doc.models.length, 12);
  assert.equal(statSync(join(plan, 'models.json')).mode & 0o777, 0o640);
});
