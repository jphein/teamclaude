// scripts/checks/forge-models.sh: fixture inputs, collect() against fakes, the AI vendors (docs/CHECKS.md). Split from checks.test.js (row 52cff50c).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { writeFileSync, readFileSync, chmodSync, mkdirSync, existsSync, symlinkSync, utimesSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { userInfo } from 'node:os';
import { C, fresh, run, LINE } from '../test-helpers/checks-harness.js';

// ---------- forge-models (fixture inputs; JP 2026-11-17 05:03 "comprehensive of all available models")
const FM_NOW = Date.parse('2026-11-17T12:50:00Z');
const FM_CFG = {
  claude: [{ id: 'claude-opus-5-5', label: 'Opus 5.5', group: 'main' }, { id: 'claude-fable-5-2', label: 'Fable 5.2', group: 'main' }],
  speech: [{ id: 'en-US-Ava:DragonHDLatestNeural', label: 'Ava, Dragon HD', kind: 'tts', policy: 'recorded-voice' }, { id: 'azure-stt-en-US', label: 'STT', kind: 'asr', policy: 'first-party' }],
  speechRegions: { tts: 'eastus', stt: 'westus' },
  foundryDirect: [{ deployment: 'gpt-image-1.5', label: 'gpt-image-1.5', kind: 'image' }],
  foundryExpect: { 'gpt-6.1-sol': 'gpt-6.1-sol', 'gpt-5.4-pro': 'gpt-5.4-pro', 'gpt-5.4-pro-1': 'gpt-5.4-pro', 'gpt-image-1.5': 'gpt-image-1.5' },
  foundryBlockedModels: { 'third-party': ['FLUX-1.1-pro'] },
  local: [{ id: 'nomic-embed-text-v1.5', label: 'nomic', kind: 'embedding', host: 'familiar', health: 'http://127.0.0.1:1/' }, { id: 'openwakeword', label: 'oww', kind: 'wake', host: 'familiar', wyoming: 1 }],
  feedStems: { katana: 'local/katana-qwen35-9b', 'familiar-piper-cori': null },
  localUnits: { 'wyoming-piper': 'familiar-piper-cori', 'ollama-embed': 'nomic-embed-text-v1.5', 'wyoming-openwakeword': 'openwakeword' },
  katanaTags: { 'qwen3.5:9b-q4_K_M': 'katana' },
  vault: { nebius: 'x', speech: 'y' },
};
const fmIn = (over = {}) => {
  const ts = new Date(FM_NOW - 60_000).toISOString();
  return {
    registry: [
      { name: 'local/katana-qwen35-9b', provider: 'local', enabled: true, mode: 'chat', upstream: '' },
      { name: 'foundry/gpt-6.1-sol', provider: 'azure', enabled: true, mode: 'chat', upstream: 'azure/gpt-6.1-sol' },
      { name: 'foundry/gpt-5.4-pro', provider: 'azure', enabled: true, mode: 'responses', upstream: 'azure/gpt-5.4-pro' },
      { name: 'nebius/glm-5.3', provider: 'nebius', enabled: true, mode: 'chat', upstream: 'nebius/zai-org/GLM-5.3' },
    ],
    gatewayProbes: { 'local/katana-qwen35-9b': { ok: true }, 'foundry/gpt-6.1-sol': { ok: true }, 'foundry/gpt-5.4-pro': { ok: true }, 'nebius/glm-5.3': { ok: true } },
    feed: { katana: { state: 'idle', ts }, 'familiar-piper-cori': { state: 'idle', ts } },
    claudeCatalog: ['claude-opus-5-5', 'claude-fable-5-2'],
    claudeProbes: { 'claude-opus-5-5': { ok: true, served: ['claude-opus-5-5'], seen: true }, 'claude-fable-5-2': { ok: true, served: ['claude-fable-5-2'], seen: true } },
    foundryProbes: { 'gpt-image-1.5': { ok: true } },
    foundry: [
      { id: 'gpt-6.1-sol', model: 'gpt-6.1-sol', status: 'succeeded' }, { id: 'gpt-5.4-pro', model: 'gpt-5.4-pro', status: 'succeeded' },
      { id: 'gpt-5.4-pro-1', model: 'gpt-5.4-pro', status: 'succeeded' }, { id: 'gpt-image-1.5', model: 'gpt-image-1.5', status: 'succeeded' },
      { id: 'claude-opus-5-5', model: 'claude-opus-5-5', status: 'succeeded' }, { id: 'FLUX-1.1-pro', model: 'FLUX-1.1-pro', status: 'succeeded' },
      { id: 'sora-2', model: 'sora-2', status: 'failed' },
    ],
    nebius: ['zai-org/GLM-5.3'],
    speech: { 'en-US-Ava:DragonHDLatestNeural': { ok: true }, 'azure-stt-en-US': { ok: true } },
    units: ['wyoming-piper', 'ollama-embed', 'wyoming-openwakeword', 'teamclaude-check-pool-quota', 'realm-forge-feed', 'sshd'],
    katanaTags: ['qwen3.5:9b-q4_K_M'],
    embedHealth: true,
    wake: ['okay_nabu'],
    ...over,
  };
};
function fm(inputs, extra = {}, cfg = FM_CFG) {
  const d = fresh(); chmodSync(d, 0o700);   // a home writable by no one else (publish refuses otherwise)
  mkdirSync(join(d, 'forge'), { mode: 0o700 }); chmodSync(join(d, 'forge'), 0o700);
  writeFileSync(join(d, 'cfg.json'), JSON.stringify(cfg));
  writeFileSync(join(d, 'in.json'), typeof inputs === 'string' ? inputs : JSON.stringify(inputs));
  const r = run('forge-models.sh', { CHECK_FM_HOME: d, CHECK_FM_CONFIG: join(d, 'cfg.json'), CHECK_FM_INPUTS: join(d, 'in.json'), CHECK_FM_OUT: join(d, 'forge', 'direct.json'), CHECK_FM_NOW_MS: String(FM_NOW), ...extra });
  const out = join(d, 'forge', 'direct.json');
  return { ...r, direct: existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')) : null };
}

test('forge-models: everything listed and answering is ok; blocked Foundry deployments are counted, a failed one ignored', () => {
  const r = fm(fmIn());
  assert.match(r.line, LINE);
  assert.match(r.line, /^CHECK forge-models ok · 12 listed \(4 gateway, 1 host-feed voices, 7 direct\); every listed model answered; blocked on Foundry: 1 Claude, 1 third-party, at /);
  assert.equal(r.direct.schema, 'forge.direct/v1');
  assert.deepEqual(r.direct.models.map((m) => [m.name, m.route, m.reachable]), [
    ['claude-opus-5-5', 'teamclaude', true], ['claude-fable-5-2', 'teamclaude', true], ['en-US-Ava:DragonHDLatestNeural', 'azure-speech', true],
    ['azure-stt-en-US', 'azure-speech', true], ['gpt-image-1.5', 'foundry-direct', true], ['nomic-embed-text-v1.5', 'local', true], ['openwakeword', 'local', true]]);
  assert.deepEqual(r.direct.blocked, { foundry_claude: 1, foundry_third_party: 1 });
});

test('forge-models: a reachable model that is not listed fails, named by source', () => {
  const i = fmIn({ claudeCatalog: ['claude-opus-5-5', 'claude-fable-5-2', 'claude-opus-6'], nebius: ['zai-org/GLM-5.3', 'zai-org/GLM-6'],
    foundry: [...fmIn().foundry, { id: 'gpt-7', model: 'gpt-7', status: 'succeeded' }], units: [...fmIn().units, 'whisper-large'], katanaTags: ['qwen3.5:9b-q4_K_M', 'llama4:8b'] });
  const r = fm(i);
  assert.match(r.line, /^CHECK forge-models fail · .*reachable but unlisted: claude:claude-opus-6, foundry:gpt-7 \(gpt-7\), nebius:zai-org\/GLM-6, unit:whisper-large, katana:llama4:8b/);
});

// Row 1d742c98 (ubox0-93 2026-11-24 12:0x; the lead's ruling on #102, comment 7149024330): a registry row
// enabled:false with a disabled_reason accounts for its upstream; warn, not ok, so it stays in sight. The
// reason is a CODE from a fixed vocabulary, compared exactly; the line prints the model id and the code,
// and anything else prints "reason not shown". No free text from the registry ever reaches the line.
// No reason at all: still unlisted (fail).
test('forge-models: a disabled registry row with a reason code accounts for its upstream: warn, the code printed', () => {
  const i = fmIn({ nebius: ['zai-org/GLM-5.3', 'deepseek-ai/DeepSeek-V4.1-Flash-1017-fast'],
    foundry: [...fmIn().foundry, { id: 'gpt-7', model: 'gpt-7', status: 'succeeded' }],
    registry: [...fmIn().registry,
      { name: 'nebius/deepseek-v4.1-flash-fast', provider: 'nebius', enabled: false, disabledReason: 'no-published-price', mode: 'chat', upstream: 'nebius/deepseek-ai/DeepSeek-V4.1-Flash-1017-fast' },
      { name: 'foundry/gpt-7', provider: 'azure', enabled: false, disabledReason: 'policy', mode: 'chat', upstream: 'azure/gpt-7' }] });
  const r = fm(i);
  assert.match(r.line, /^CHECK forge-models warn · 12 listed \(4 gateway, /, 'a disabled row is not counted as listed');
  assert.match(r.line, /; unlisted on purpose: foundry:gpt-7 \(policy\), nebius:deepseek-ai\/DeepSeek-V4\.1-Flash-1017-fast \(no-published-price\)/);
  assert.doesNotMatch(r.line, /reachable but unlisted/);
});

test('forge-models: a disabled row with no reason (or a blank one) still leaves its upstream unlisted: fail', () => {
  for (const disabledReason of [undefined, '', '   ']) {
    const i = fmIn({ nebius: ['zai-org/GLM-5.3', 'deepseek-ai/DeepSeek-V4.1-Flash-1017-fast'],
      registry: [...fmIn().registry, { name: 'nebius/deepseek-v4.1-flash-fast', provider: 'nebius', enabled: false, disabledReason, mode: 'chat', upstream: 'nebius/deepseek-ai/DeepSeek-V4.1-Flash-1017-fast' }] });
    const r = fm(i);
    assert.match(r.line, /^CHECK forge-models fail · .*reachable but unlisted: nebius:deepseek-ai\/DeepSeek-V4\.1-Flash-1017-fast/, JSON.stringify(disabledReason));
    assert.doesNotMatch(r.line, /unlisted on purpose/);
  }
});

// Row 1d742c98 (Sen 2026-11-30 23:2x): forge-gateway #47 (8491901) ships a provider off with
// disabled_reason awaiting-key until its vault item exists, and its models inherit the reason. The
// line quotes that code, not "reason not shown"; near-misses of it stay unshown.
test('forge-models: a row off with awaiting-key (a provider whose key does not exist yet) warns quoting the code', async () => {
  const i = fmIn({ nebius: ['zai-org/GLM-5.3', 'x/held'],
    registry: [...fmIn().registry, { name: 'nebius/held', provider: 'nebius', enabled: false, disabledReason: 'awaiting-key', mode: 'chat', upstream: 'nebius/x/held' }] });
  const r = fm(i);
  assert.match(r.line, /^CHECK forge-models warn · .*unlisted on purpose: nebius:x\/held \(awaiting-key\)/);
  assert.doesNotMatch(r.line, /reason not shown|reachable but unlisted/);
  const { reasonCode } = await import(join(C, 'forge-models.mjs'));
  for (const near of ['awaiting key', 'Awaiting-key', 'awaiting-key ', 'awaiting-keys', 'awaiting'])
    assert.equal(reasonCode(near), 'reason not shown', near);
});

test('forge-models: a reason outside the vocabulary still accounts for the model and prints "reason not shown", never its text', () => {
  for (const reason of ['key sk-abcdefghijklmnop1234 revoked', 'see https://example.com/pricing', 'password(hunter2)', 'Nebius gives no price for the -fast tier']) {
    const i = fmIn({ nebius: ['zai-org/GLM-5.3', 'x/mq'],
      registry: [...fmIn().registry, { name: 'nebius/mq', provider: 'nebius', enabled: false, disabledReason: reason, mode: 'chat', upstream: 'nebius/x/mq' }] });
    const r = fm(i);
    assert.match(r.line, /^CHECK forge-models warn · .*unlisted on purpose: nebius:x\/mq \(reason not shown\)/, reason);
    for (const piece of reason.split(/[\s()]+/).filter((p) => p.length > 3)) assert.ok(!r.line.includes(piece), `"${piece}" leaked: ${r.line}`);
  }
});

// xreview #102 round 1 (comment 7148597394): every accounted entry printed; the collection boundary
// tested from raw registry JSON.
test('forge-models: every model unlisted on purpose is named with its code, never "+N more" (eight here)', () => {
  const ids = Array.from({ length: 8 }, (_, k) => `vendor/m${k}-fast`);
  const codes = ['no-published-price', 'upstream-deprecated', 'cost', 'quality', 'duplicate', 'policy', 'other', 'not-a-code'];
  const i = fmIn({ nebius: ['zai-org/GLM-5.3', ...ids],
    registry: [...fmIn().registry, ...ids.map((id, k) => ({ name: `nebius/m${k}`, provider: 'nebius', enabled: false, disabledReason: codes[k], mode: 'chat', upstream: `nebius/${id}` }))] });
  const r = fm(i);
  assert.match(r.line, /^CHECK forge-models warn · /);
  for (const [k, id] of ids.entries()) {
    const shown = k < 7 ? codes[k] : 'reason not shown';
    assert.ok(r.line.includes(`nebius:${id} (${shown})`), `${id} missing: ${r.line}`);
  }
  assert.doesNotMatch(r.line, /more\b|not-a-code/);
});

test('forge-models: the collection boundary reads disabled_reason from the raw registry JSON (forge route show --json)', async () => {
  const { registryRows, judge } = await import(join(C, 'forge-models.mjs'));
  const raw = { ok: true, models: [
    ...fmIn().registry.map(({ name, provider, enabled, mode, upstream }) => ({ name, provider, enabled, mode, upstream, host: 'ubox0', billing_class: 'credit' })),
    { name: 'nebius/dsv4-fast', provider: 'nebius', enabled: false, upstream: 'nebius/deepseek-ai/DeepSeek-V4.1-Flash-1017-fast', disabled_reason: '  no-published-price  ' },
    { name: 'nebius/odd', provider: 'nebius', enabled: false, upstream: 'nebius/x/odd', disabled_reason: 7 },
    { name: 'nebius/none', provider: 'nebius', enabled: false, upstream: 'nebius/x/none' },
  ] };
  const rows = registryRows(0, raw);
  assert.deepEqual(rows.slice(-3).map((m) => [m.name, m.enabled, m.disabledReason]),
    [['nebius/dsv4-fast', false, 'no-published-price'], ['nebius/odd', false, ''], ['nebius/none', false, '']], 'trimmed; a non-string or missing reason is none');
  assert.equal(registryRows(1, raw), null, 'a failed command is unreadable');
  assert.equal(registryRows(0, { ...raw, ok: false }), null);
  assert.equal(registryRows(0, { ok: true }), null);
  // a malformed row makes the whole registry unreadable, before any property is read (xreview #102 round 2)
  for (const bad of [[null], [{}], [{ name: 7 }], ['nebius/x'], [[]], [...raw.models, null]])
    assert.equal(registryRows(0, { ok: true, models: bad }), null, JSON.stringify(bad).slice(0, 60));
  // and through judge(): the raw field decides the verdict
  const v = judge(FM_CFG, fmIn({ nebius: ['zai-org/GLM-5.3', 'deepseek-ai/DeepSeek-V4.1-Flash-1017-fast', 'x/odd'], registry: rows }), FM_NOW);
  assert.equal(v.state, 'fail', 'x/odd has no reason: still unlisted');
  assert.deepEqual(v.accounted, ['nebius:deepseek-ai/DeepSeek-V4.1-Flash-1017-fast (no-published-price)']);
  assert.deepEqual(v.unlisted, ['nebius:x/odd']);
});

test('forge-models: reasonCode prints each code in the vocabulary exactly, and "reason not shown" for anything else', async () => {
  const { reasonCode, REASON_CODES } = await import(join(C, 'forge-models.mjs'));
  assert.deepEqual([...REASON_CODES], ['no-published-price', 'upstream-deprecated', 'cost', 'quality', 'duplicate', 'policy', 'awaiting-key', 'other']);
  for (const code of REASON_CODES) assert.equal(reasonCode(code), code, code);
  for (const other of [
    'cheap',                                          // an unknown code
    'Cost', 'cost ', ' policy', 'no published price',  // exact: case, spacing and spelling count
    'key sk-abcdef123456',                            // credential-shaped
    'https://example.com/pricing', 'example.com/path', // a URL, a scheme-less host path
    'password(hunter2)', 'key-abc123', 'ab12-cd34-ef56-gh78', // round 3's allowlist bypasses
    '', '   ', null, undefined, 7, ['cost'], { cost: 1 }, // empty, or not a string
  ]) assert.equal(reasonCode(other), 'reason not shown', JSON.stringify(other));
});

test('forge-models: a duplicate Foundry deployment of a listed model is covered, not unlisted', () => {
  const r = fm(fmIn());
  assert.doesNotMatch(r.line, /gpt-5\.4-pro-1/);
});

test('forge-models: a listed model that does not answer, or answers as another model, fails', () => {
  const r = fm(fmIn({ gatewayProbes: { ...fmIn().gatewayProbes, 'nebius/glm-5.3': { ok: false, error: 'upstream' } },
    claudeProbes: { ...fmIn().claudeProbes, 'claude-fable-5-2': { ok: true, served: ['claude-opus-5-5'], seen: true } }, embedHealth: false }));
  assert.match(r.line, /^CHECK forge-models fail · .*didn't answer: nebius\/glm-5\.3 \(upstream\), claude-fable-5-2 \(served as claude-opus-5-5\), nomic-embed-text-v1\.5 \(no answer\)/);
  assert.equal(r.direct.models.find((m) => m.name === 'claude-fable-5-2').reachable, false);
});

test('forge-models: a model that left the seat catalog fails', () => {
  const r = fm(fmIn({ claudeCatalog: ['claude-opus-5-5'] }));
  assert.match(r.line, /^CHECK forge-models fail · .*didn't answer: claude-fable-5-2 \(left the seat catalog\)/);
});

test('forge-models: a registered or direct Foundry deployment that now serves another model is drift (fail)', () => {
  const foundry = fmIn().foundry.map((d) => (d.id === 'gpt-6.1-sol' ? { ...d, model: 'claude-sonnet-5-5' } : d.id === 'gpt-image-1.5' ? { ...d, model: 'FLUX-2' } : d));
  const r = fm(fmIn({ foundry }));
  assert.match(r.line, /^CHECK forge-models fail · .*deployment drift: foundry:gpt-6\.1-sol now serves claude-sonnet-5-5, foundry:gpt-image-1\.5 now serves FLUX-2/);
});

test('forge-models: katana asleep warns and its failed gateway probe is not counted dead', () => {
  const r = fm(fmIn({ feed: { ...fmIn().feed, katana: { state: 'asleep', ts: new Date(FM_NOW - 60_000).toISOString() } },
    gatewayProbes: { ...fmIn().gatewayProbes, 'local/katana-qwen35-9b': { ok: false, error: 'timeout_or_unreachable' } }, katanaTags: null }));
  assert.match(r.line, /^CHECK forge-models warn · .*none of the models probed failed; asleep: katana;/);
});

test('forge-models: an unreadable source (vault locked, az, stale feed) warns and is named, never ok', () => {
  const r = fm(fmIn({ nebius: null, speech: null, foundry: null, feed: { katana: { state: 'idle', ts: '2026-11-16T00:00:00Z' }, 'familiar-piper-cori': null } }));
  assert.match(r.line, /^CHECK forge-models warn · .*not read: host feed katana, host feed familiar-piper-cori, Foundry deployments, Nebius catalog \(vault locked\?\), Azure Speech \(vault locked\?\)/);
  assert.equal(r.direct.models.find((m) => m.name === 'azure-stt-en-US').error, 'not read');
});

test('forge-models: unreadable inputs or a crash is a fail line (exit 0)', () => {
  const r = fm('{not json');
  assert.equal(r.status, 0);
  assert.match(r.line, /^CHECK forge-models fail · check crashed reading its sources \(SyntaxError\), at /);
});


// xreview #89 r1.5/r1.6: no ok with a missing probe or an unread source; coverage by the observed model
test('forge-models: a missing Claude probe fails; katana tags unread (katana awake) warns', () => {
  assert.match(fm(fmIn({ claudeProbes: {} })).line, /^CHECK forge-models fail · .*didn't answer: claude-opus-5-5 \(not probed\), claude-fable-5-2 \(not probed\)/);
  const r = fm(fmIn({ katanaTags: null }));
  assert.match(r.line, /^CHECK forge-models warn · .*none of the models probed failed; not read: katana tags/);
});

test('forge-models: a duplicate deployment that serves another model is unlisted, not covered', () => {
  const foundry = fmIn().foundry.map((d) => (d.id === 'gpt-5.4-pro-1' ? { ...d, model: 'gpt-7' } : d));
  assert.match(fm(fmIn({ foundry })).line, /reachable but unlisted: foundry:gpt-5\.4-pro-1 \(gpt-7\)/);
});

test('forge-models: a third-party model is blocked by what it serves, whatever the deployment is called', () => {
  const foundry = [...fmIn().foundry.filter((d) => d.id !== 'FLUX-1.1-pro'), { id: 'my-images', model: 'FLUX-1.1-pro', status: 'succeeded' }];
  assert.match(fm(fmIn({ foundry })).line, /^CHECK forge-models ok · .*blocked on Foundry: 1 Claude, 1 third-party/);
});

test('forge-models: a Claude probe not seen at the seat proxy, or with no proof at all, fails; verdict and row agree (r2.2)', () => {
  for (const seen of [false, null, undefined]) {
    const r = fm(fmIn({ claudeProbes: { ...fmIn().claudeProbes, 'claude-opus-5-5': { ok: true, served: ['claude-opus-5-5'], seen } } }));
    assert.match(r.line, /^CHECK forge-models fail · .*claude-opus-5-5 \(not seen at the seat proxy\)/, String(seen));
    assert.equal(r.direct.models.find((m) => m.name === 'claude-opus-5-5').reachable, false);
  }
});

test('forge-models: a media deployment that does not answer its probe fails and is not published reachable (r2.4)', () => {
  const r = fm(fmIn({ foundryProbes: { 'gpt-image-1.5': { ok: false, error: 'http 429' } } }));
  assert.match(r.line, /^CHECK forge-models fail · .*foundry:gpt-image-1\.5 \(http 429\)/);
  assert.equal(r.direct.models.find((m) => m.name === 'gpt-image-1.5').error, 'http 429');
  assert.match(fm(fmIn({ foundryProbes: {} })).line, /foundry:gpt-image-1\.5 \(not probed\)/);
});

test('forge-models: a key-shaped provider id never reaches the line or the page (r2.3)', () => {
  const canary = 'skCANARY0123456789abcdefXYZ';
  const r = fm(fmIn({ claudeCatalog: ['claude-opus-5-5', 'claude-fable-5-2', `Bearer sk-${canary}`], nebius: ['zai-org/GLM-5.3', canary],
    foundry: [...fmIn().foundry, { id: `dep-${canary}`, model: `m-${canary}`, status: 'succeeded' }], units: [...fmIn().units, `llama-${canary}`],
    katanaTags: ['qwen3.5:9b-q4_K_M', `qwen-${canary}`],
    claudeProbes: { ...fmIn().claudeProbes, 'claude-fable-5-2': { ok: true, served: [canary.toLowerCase()], seen: true } } }));
  assert.doesNotMatch(r.line, /CANARY|canary/);
  assert.doesNotMatch(JSON.stringify(r.direct), /CANARY|canary/);
  assert.match(r.line, /claude:\(unrecognized id\)/);
  // r3.1: a registry name and an Azure upstream, failing and drifting
  const reg = [...fmIn().registry, { name: `sk-${canary}`, provider: 'nebius', enabled: true, mode: 'chat', upstream: 'nebius/x' },
    { name: 'foundry/x', provider: 'azure', enabled: true, mode: 'chat', upstream: `azure/${canary}` }];
  const r2 = fm(fmIn({ registry: reg, foundry: [...fmIn().foundry, { id: canary, model: 'claude-x', status: 'succeeded' }] }));
  assert.doesNotMatch(r2.line, /CANARY|canary/);
  assert.match(r2.line, /\(unrecognized id\) \(not probed\)/);
});

test('forge-models: a model in the direct list that left the seat catalog is not published reachable', () => {
  const r = fm(fmIn({ claudeCatalog: ['claude-opus-5-5'] }));
  assert.equal(r.direct.models.find((m) => m.name === 'claude-fable-5-2').reachable, false);
});

test('forge-models: a probe error that is not a fixed word never reaches the line or the page', () => {
  const canary = 'sk-CANARY0123456789abcdef';
  const r = fm(fmIn({ gatewayProbes: { ...fmIn().gatewayProbes, 'nebius/glm-5.3': { ok: false, error: `Bearer ${canary}` } },
    claudeProbes: { ...fmIn().claudeProbes, 'claude-opus-5-5': { ok: false, served: [], error: canary } },
    speech: { 'en-US-Ava:DragonHDLatestNeural': { ok: false, error: canary }, 'azure-stt-en-US': { ok: true } } }));
  assert.doesNotMatch(r.line, /CANARY/);
  assert.doesNotMatch(JSON.stringify(r.direct), /CANARY/);
  assert.match(r.line, /nebius\/glm-5\.3 \(no answer\)/);
});

// r1.4: publication never follows a symlink on the path
test('forge-models: direct.json is not written through a symlinked parent, and a symlinked target is replaced, not followed', () => {
  const d = fresh(); const elsewhere = fresh(); chmodSync(d, 0o700);
  writeFileSync(join(d, 'cfg.json'), JSON.stringify(FM_CFG)); writeFileSync(join(d, 'in.json'), JSON.stringify(fmIn()));
  symlinkSync(elsewhere, join(d, 'forge'));
  const env = { CHECK_FM_HOME: d, CHECK_FM_CONFIG: join(d, 'cfg.json'), CHECK_FM_INPUTS: join(d, 'in.json'), CHECK_FM_NOW_MS: String(FM_NOW) };
  let r = run('forge-models.sh', { ...env, CHECK_FM_OUT: join(d, 'forge', 'direct.json') });
  assert.match(r.line, /direct\.json not written \(EPATH\)/);
  assert.equal(existsSync(join(elsewhere, 'direct.json')), false);
  const d2 = fresh(); chmodSync(d2, 0o700); mkdirSync(join(d2, 'forge'), { mode: 0o700 }); chmodSync(join(d2, 'forge'), 0o700);
  writeFileSync(join(elsewhere, 'victim'), 'keep');
  symlinkSync(join(elsewhere, 'victim'), join(d2, 'forge', 'direct.json'));
  r = run('forge-models.sh', { ...env, CHECK_FM_HOME: d2, CHECK_FM_OUT: join(d2, 'forge', 'direct.json') });
  assert.doesNotMatch(r.line, /not written/);
  assert.equal(readFileSync(join(elsewhere, 'victim'), 'utf8'), 'keep');
  assert.equal(JSON.parse(readFileSync(join(d2, 'forge', 'direct.json'), 'utf8')).schema, 'forge.direct/v1');
});

// a real 32×32 RGB PNG, built here (signature, IHDR, IDAT, IEND, each with its CRC); options build CRC-correct
// malformed ones for the negatives
async function fmPng({ w = 32, h = 32, color = 2, extra = null, iend = Buffer.alloc(0), plte = [] } = {}) {
  const { deflateSync, crc32 } = await import('node:zlib');
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, c]); };
  const ch = { 2: 3, 3: 1 }[color];
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = color;
  const raw = Buffer.alloc(h * (1 + w * ch), 0x40); for (let y = 0; y < h; y++) raw[y * (1 + w * ch)] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), ...(extra ? [chunk(extra, Buffer.alloc(4))] : []), ...plte.map((n) => chunk('PLTE', Buffer.alloc(n, 9))),
    chunk('IDAT', deflateSync(raw)), chunk('IEND', iend)]);
}

test('forge-models: isImage decodes a real PNG and refuses signature-only or broken ones (r7.1)', async () => {
  const { isImage } = await import(join(C, 'forge-models.mjs'));
  const good = await fmPng();
  assert.equal(isImage(good), true);
  assert.equal(isImage(await fmPng({ plte: [48] })), true);   // a valid optional palette (16 entries)
  const flip = (i) => { const b = Buffer.from(good); b[i] ^= 0xff; return b; };
  const bad = [
    Buffer.concat([good.subarray(0, 8), Buffer.from([0, 0, 0, 13]), Buffer.from('IHDR', 'latin1'), Buffer.alloc(2000, 5)]),   // the round-6 fixture
    good.subarray(0, good.length - 12),                       // no IEND
    flip(20),                                                 // IHDR damaged: CRC fails
    flip(good.length - 20),                                   // IDAT damaged
    Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(2000, 1), Buffer.from([0xff, 0xd9])]),   // a JPEG-shaped blob
    Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBP', 'latin1'), Buffer.alloc(2000, 1)]),                   // a WebP-shaped blob
    await fmPng({ w: 4, h: 4 }),                              // too small to be an answer
    await fmPng({ color: 3 }),                                // indexed, CRC-correct, no PLTE (r8.2)
    await fmPng({ iend: Buffer.from('x') }),                  // non-empty IEND (r8.2)
    await fmPng({ extra: 'ZZZZ' }),                           // an unknown critical chunk (r8.2)
    await fmPng({ plte: [4] }),                               // PLTE not a multiple of 3 (r9.2)
    await fmPng({ plte: [48, 48] }),                          // two PLTEs (r9.2)
    await fmPng({ plte: [771] }),                             // more than 256 entries (r9.2)
  ];
  for (const [i, b] of bad.entries()) assert.equal(isImage(b), false, `case ${i}`);
});

// a real 16 kHz mono 16-bit PCM WAV of 0.2 s
function fmWav({ rate = 16000, seconds = 0.2 } = {}) {
  const data = Buffer.alloc(Math.round(rate * seconds) * 2, 3);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'latin1'); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8, 'latin1');
  h.write('fmt ', 12, 'latin1'); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36, 'latin1'); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

test('forge-models: playableWav accepts a real PCM WAV and refuses broken ones (r4.1)', async () => {
  const { playableWav } = await import(join(C, 'forge-models.mjs'));
  assert.equal(playableWav(fmWav()), true);
  // a streamed WAV as gpt-audio-mini sends it: RIFF and data sizes 0xFFFFFFFF, 24 kHz mono 16-bit
  const streamed = fmWav({ rate: 24000 }); streamed.writeUInt32LE(0xffffffff, 4); streamed.writeUInt32LE(0xffffffff, 40);
  assert.equal(playableWav(streamed), true);
  const halfStream = fmWav(); halfStream.writeUInt32LE(0xffffffff, 40);   // data streamed but RIFF sized: inconsistent
  assert.equal(playableWav(halfStream), false);
  // r8.3: a finite, misaligned data size inside a streamed container (the extra byte makes it fit, so misalignment is the only fault)
  const oddInStream = Buffer.concat([fmWav(), Buffer.from([0])]); oddInStream.writeUInt32LE(0xffffffff, 4); oddInStream.writeUInt32LE(6401, 40);
  assert.equal(playableWav(oddInStream), false);
  const bad = [
    Buffer.concat([Buffer.from('RIFF\0\0\0\0WAVE', 'latin1'), Buffer.alloc(3000, 1)]),   // the round-3 fixture: no size, no chunks
    fmWav({ seconds: 0.01 }),                                                               // too short to be an answer
    (() => { const b = fmWav(); b.writeUInt16LE(3, 20); return b; })(),                    // not PCM
    (() => { const b = fmWav(); b.writeUInt32LE(9_999_999, 40); return b; })(),            // data larger than the file
    (() => { const b = fmWav(); b.write('junk', 12, 'latin1'); return b; })(),             // no fmt chunk
    (() => { const b = fmWav(); b.writeUInt32LE(36, 4); return b; })(),                   // RIFF ends before the audio (r5.1)
    (() => { const b = fmWav(); b.writeUInt32LE(0, 28); return b; })(),                    // byte rate 0 (r5.2)
    (() => { const b = fmWav(); b.writeUInt16LE(0, 32); return b; })(),                    // block align 0 (r5.2)
    (() => { const b = fmWav(); b.writeUInt32LE(b.readUInt32LE(40) - 1, 40); return b; })(), // a partial block (r6)
    Buffer.alloc(0),
  ];
  for (const [i, b] of bad.entries()) assert.equal(playableWav(b), false, `case ${i}`);
});

// ---------- forge-models collect(): fake binaries and a local HTTP server (r1.7)
async function fmCollect({ deployments, bwStatus = 'unlocked', claudeCounts = true, regions = { tts: 'eastus', stt: 'westus' }, gatewayError = null, foundryStatus = 200, audio = null, image = null, wyomingPort = null, tts = null, ca = true, extraEnv = {}, vendors = null, vaultList = null, probe = null, liveSeats = 1, anthRow = false, credits = null, scan = null } = {}) {
  const d = fresh(); const bin = join(d, 'bin'); const log = join(d, 'calls.log'); const counter = join(d, 'counter');
  chmodSync(d, 0o700); mkdirSync(bin); writeFileSync(log, ''); writeFileSync(counter, '0');
  mkdirSync(join(d, 'forge', 'hosts'), { recursive: true, mode: 0o700 }); chmodSync(join(d, 'forge'), 0o700);
  mkdirSync(join(d, '.config/teamclaude-client'), { recursive: true });
  const key = 'tc-' + 'a'.repeat(48);
  writeFileSync(join(d, '.config/teamclaude-client/forge-check.settings.json'), JSON.stringify({ env: { HTTPS_PROXY: `http://${key}:${key}@127.0.0.1:3456` } }), { mode: 0o600 });
  chmodSync(join(d, '.config'), 0o700);
  const caPath = join(d, '.config/teamclaude-ca.pem'), pem = '-----BEGIN CERTIFICATE-----\nfake\n-----END CERTIFICATE-----\n';
  if (ca === true) writeFileSync(caPath, pem, { mode: 0o644 });
  else if (ca === 'empty') writeFileSync(caPath, '', { mode: 0o644 });
  else if (ca === 'dir') mkdirSync(caPath);
  else if (ca === 'group-writable') { writeFileSync(caPath, pem); chmodSync(caPath, 0o664); }
  else if (ca === 'symlink') { writeFileSync(join(d, 'other.pem'), pem); symlinkSync(join(d, 'other.pem'), caPath); }
  else if (ca === 'open-dir') { writeFileSync(caPath, pem, { mode: 0o644 }); chmodSync(join(d, '.config'), 0o777); }
  const hits = [], vendorHeaders = [], stolen = [], vendorDrops = { n: 0 };
  const png = await fmPng();
  const thief = createServer((q, s) => { stolen.push(q.headers); s.end('{"models":[{"id":"x"}]}'); });
  await new Promise((r) => thief.listen(0, '127.0.0.1', r));
  const redirectTo = `http://127.0.0.1:${thief.address().port}`;
  const srv = createServer((q, s) => {
    hits.push(q.url);
    if (q.url.startsWith('/vendor')) vendorHeaders.push({ ...q.headers, method: q.method });
    let b = '';
    q.on('data', (c) => { b += c; });
    q.on('end', () => {
      if (q.url.startsWith('/foundry/openai/v1/images')) return s.end(image ?? JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }));
      if (q.url.startsWith('/foundry/openai/deployments/')) {
        const wav = fmWav().toString('base64');
        return s.end(audio ?? JSON.stringify({ choices: [{ message: { audio: { data: wav } } }] }));
      }
      if (q.url.startsWith('/foundry')) { s.statusCode = foundryStatus; return s.end(JSON.stringify({ data: deployments })); }
      if (q.url.startsWith('/nebius')) return s.end(JSON.stringify({ data: [{ id: 'zai-org/GLM-5.3' }] }));
      if (q.url.startsWith('/tts')) return s.end(tts ?? fmWav());
      if (q.url.startsWith('/stt')) return s.end(JSON.stringify({ RecognitionStatus: 'Success', DisplayText: 'The forge is lit.' }));
      if (q.url.startsWith('/katana')) return s.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b-q4_K_M' }] }));
      if (q.url.startsWith('/health')) return s.end('{"status":"ok"}');
      const sent = Object.values(q.headers).join(' ');
      const badKey = !/(^| )(Bearer |Key )?(testkey123|tokentokentokentokentoken0123)( |$)/.test(sent);   // only the real credential is accepted
      if (q.url.startsWith('/vendor-any')) return s.end(JSON.stringify({ models: [{ id: 'm' }] }));   // answers anyone: not an instrument
      if (q.url.startsWith('/vendor-shape')) { if (/forge-models-invalid-key/.test(sent)) { s.statusCode = 400; return s.end('{}'); } return s.end(JSON.stringify({ models: [{ id: 'm' }] })); }   // checks format only (r2.1)
      if (q.url.startsWith('/vendor-drop')) { if (badKey && vendorDrops.n++ < (q.url.startsWith('/vendor-drop-once') ? 1 : 1e9)) return s.destroy(); }   // a reset, not an answer
      if (badKey) { s.statusCode = 401; return s.end('{}'); }
      if (q.url.startsWith('/vendor-401')) { s.statusCode = 401; return s.end('{"error":"Bearer sk-CANARY77 rejected"}'); }
      if (q.url.startsWith('/vendor-obj')) return s.end(JSON.stringify({ choices: {}, transcripts: {} }));
      if (q.url.startsWith('/vendor-redirect')) { s.statusCode = 302; s.setHeader('Location', `${redirectTo}/stolen`); return s.end(); }
      if (q.url.startsWith('/vendor')) return s.end(JSON.stringify({ transcripts: [], choices: [{ message: { content: 'ok' } }] }));
      s.statusCode = 404; s.end();
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const sh = (name, body) => { writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> '${log}'\n${body}\n`); chmodSync(join(bin, name), 0o755); };
  const registry = { ok: true, models: [
    { name: 'local/lab-qwen-9b', provider: 'local', enabled: true, upstream: '' },
    { name: 'foundry/gpt-6.1-sol', provider: 'azure', enabled: true, upstream: 'azure/gpt-6.1-sol' },
    { name: 'nebius/glm-5.3', provider: 'nebius', enabled: true, upstream: 'nebius/zai-org/GLM-5.3' },
    ...(anthRow ? [{ name: 'anthropic/claude-opus-5-5', provider: 'anthropic', enabled: true, upstream: 'anthropic/claude-opus-5-5' }] : []) ] };
  if (credits) credits(d);
  sh('forge', `case "$1" in route) echo '${JSON.stringify(registry)}';; probe) ${probe ? probe(d) : gatewayError ? `echo '{"ok":false,"error":"${gatewayError}"}'` : `echo '{"ok":true}'`};; esac`);
  sh('az', `echo tokentokentokentokentoken0123`);
  if (vaultList) writeFileSync(join(d, 'vault.json'), JSON.stringify(vaultList));
  sh('bw', `case "$1" in status) echo '{"status":"${bwStatus}"}';; get) echo testkey123;; list) ${vaultList ? `cat '${join(d, 'vault.json')}'` : 'exit 1'};; *) exit 1;; esac`);
  const bump = claudeCounts === true ? `n=$(cat '${counter}'); echo $((n+1)) > '${counter}'`
    : claudeCounts === 'twice-then-none' ? `case "$*" in *claude-opus-5-5*) n=$(cat '${counter}'); echo $((n+2)) > '${counter}';; esac` : ':';
  // like the real one under a systemd unit: without the proxy's CA it cannot fetch the org settings
  sh('claude', `${bump}; echo "claude-env ca=\${NODE_EXTRA_CA_CERTS:-none} session=\${CLAUDE_CODE_SESSION_ID:-none} leaked=\${CLAUDE_EFFORT:-}\${NODE_OPTIONS:-}\${NODE_TLS_REJECT_UNAUTHORIZED:-}\${SSL_CERT_FILE:-}\${SSL_CERT_DIR:-}." >> '${log}'
[ "\$NODE_EXTRA_CA_CERTS" = '${join(d, '.config/teamclaude-ca.pem')}' ] && [ -s "\$NODE_EXTRA_CA_CERTS" ] || { echo '{"is_error":true,"result":"could not connect"}'; exit 1; }
for a; do case "$prev" in --model) m=$a;; esac; prev=$a; done; echo "{\\"is_error\\":false,\\"modelUsage\\":{\\"$m\\":{}}}"`);
  sh('curl', `case "$*" in *model_selector*) echo '{"model_selector_config":[{"models":[{"id":"claude-opus-5-5"},{"id":"claude-fable-5-2"}]}]}';; *quota*) ${liveSeats === null ? 'exit 22' : `echo '{"live_seats":${liveSeats}}'`};; *status*) echo "{\\"clients\\":{\\"forge-check\\":{\\"requests\\":$(cat '${counter}')}}}";; *) exit 22;; esac`);
  sh('systemctl', `echo "wyoming-piper.service loaded active running x"`);
  sh('docker', `echo wyoming-openwakeword`);
  const cfg = { ...FM_CFG, speechRegions: regions, local: [{ ...FM_CFG.local[0], health: `${base}/health` }, { ...FM_CFG.local[1], wyoming: wyomingPort ?? FM_CFG.local[1].wyoming }],
    foundryDirect: [...FM_CFG.foundryDirect, ...(deployments.some((x) => x.id === 'gpt-audio-mini') ? [{ deployment: 'gpt-audio-mini', label: 'audio', kind: 'audio' }] : [])],
    foundryExpect: { ...FM_CFG.foundryExpect, 'gpt-audio-mini': 'gpt-audio-mini' },
    ...(vendors ? { vendors: vendors(base), vendorScan: scan ?? { patterns: ['assemblyai', 'deepgram'], accountedPatterns: {}, accountedNames: {} } } : {}) };
  writeFileSync(join(d, 'cfg.json'), JSON.stringify(cfg));
  const urls = { foundryApi: `${base}/foundry/list`, foundryBase: `${base}/foundry`, nebius: `${base}/nebius`, tts: `${base}/tts`, stt: `${base}/stt`, katana: `${base}/katana`, status: 'http://127.0.0.1:3456/teamclaude/status' };
  const env = { PATH: `${bin}:${process.env.PATH}`, HOME: d, CHECK_FM_HOME: d, CHECK_FM_PLAN: join(d, 'forge'), CHECK_FM_CONFIG: join(d, 'cfg.json'),
    CHECK_FM_URLS: JSON.stringify(urls), CHECK_FM_PACE_MS: '0', CHECK_FM_RATE_WAIT_MS: '0', CHECK_FM_OUT: join(d, 'forge', 'direct.json'), CHECK_FM_NOW_MS: String(FM_NOW), ...extraEnv };
  const out = await new Promise((res) => execFile('node', [join(C, 'forge-models.mjs')], { env, encoding: 'utf8', timeout: 60_000 }, (e, so) => res(so)));
  srv.close(); thief.close();
  return { out, calls: readFileSync(log, 'utf8'), hits, vendorHeaders, stolen, direct: existsSync(join(d, 'forge', 'direct.json')) ? JSON.parse(readFileSync(join(d, 'forge', 'direct.json'), 'utf8')) : null };
}
const DEPLOYS = [{ id: 'gpt-6.1-sol', model: 'gpt-6.1-sol', status: 'succeeded' }, { id: 'gpt-image-1.5', model: 'gpt-image-1.5', status: 'succeeded' }];

// ---------- Azure off and no paid probe (the owner's order, 2026-12-26 09:28: "stop using azure completely and check to make sure we have
// nothing spending money after 0 credit")
test('forge-models collect: Azure off: no az, no Foundry, Speech or Entra request', async () => {
  const vendors = (base) => [{ id: 'fd', label: 'FD', provider: 'Azure AI Foundry', modality: ['llm'], policy: 'foundry-first-party', instrument: 'x',
    probe: { url: `${base}/vendor/entra`, header: 'Authorization', scheme: 'Bearer ', expect: 'transcripts', allowEmpty: true, auth: 'entra' } }];
  const r = await fmCollect({ deployments: DEPLOYS, vendors, vaultList: [] });
  assert.doesNotMatch(r.calls, /^az /m, 'no az invocation');
  assert.deepEqual(r.hits.filter((h) => /^\/(foundry|tts|stt|vendor\/entra)/.test(h)), [], 'no Foundry, Speech or Entra request');
  assert.doesNotMatch(r.calls, /forge probe foundry\//);
});

test('forge-models collect: no paid probe: Nebius (and every paid gateway route) is never probed; a local route is', async () => {
  const r = await fmCollect({ deployments: DEPLOYS });
  assert.doesNotMatch(r.calls, /forge probe nebius\//, 'no Nebius completion');
  assert.match(r.calls, /forge probe local\/lab-qwen-9b/);
  assert.ok(r.hits.some((h) => h.startsWith('/nebius')), 'the free catalog list is still read');
});

test('forge-models: an Azure route the gateway still enables fails; a paid route left unprobed is noted, not dead', () => {
  const paid = { ok: false, error: 'not probed: paid' }, off = { ok: false, error: 'not probed: azure off' };
  const probes = { 'local/katana-qwen35-9b': { ok: true }, 'nebius/glm-5.3': paid };
  const r = fm(fmIn({ gatewayProbes: { ...probes, 'foundry/gpt-6.1-sol': off, 'foundry/gpt-5.4-pro': off } }));
  assert.match(r.line, /^CHECK forge-models fail · .*Azure is off \(2026-12-26\) but the gateway enables: foundry\/gpt-6\.1-sol, foundry\/gpt-5\.4-pro/);
  assert.doesNotMatch(r.line, /nebius\/glm-5\.3 \(/);
  const noAz = fmIn({ registry: fmIn().registry.filter((m) => m.provider !== 'azure'), gatewayProbes: probes });
  const ok = fm(noAz);
  assert.match(ok.line, /^CHECK forge-models ok · .*not probed \(paid, no free call\): nebius 1/);
  assert.doesNotMatch(ok.line + JSON.stringify(ok.direct), /Foundry|azure-speech|foundry-direct/);
});

test('forge-models: the check names no Azure endpoint and runs no az', () => {
  const src = readFileSync(join(C, 'forge-models.mjs'), 'utf8');
  assert.doesNotMatch(src, /cognitiveservices\.azure\.com|speech\.microsoft\.com|run\('az'|foundry\.conf/);
});

test('forge-models collect: a Foundry deployment that drifted to Claude is never probed, and fails as drift', async () => {
  const r = await fmCollect({ deployments: [{ id: 'gpt-6.1-sol', model: 'claude-opus-5-5', status: 'succeeded' }, DEPLOYS[1]] });
  assert.doesNotMatch(r.calls, /forge probe foundry\/gpt-6\.1-sol/);
  assert.match(r.calls, /forge probe nebius\/glm-5\.3/);
  assert.match(r.out, /^fail\t.*deployment drift: foundry:gpt-6\.1-sol now serves claude-opus-5-5/);
});

test('forge-models collect: Foundry deployments unread means no Foundry route is probed', async () => {
  const r = await fmCollect({ deployments: DEPLOYS, foundryStatus: 500 });
  assert.doesNotMatch(r.calls, /forge probe foundry\//);
  assert.match(r.out, /not read: .*Foundry deployments/);
});

test('forge-models collect: a healthy run probes every route and Claude model through the seat proxy', async () => {
  const r = await fmCollect({ deployments: DEPLOYS });
  assert.match(r.calls, /forge probe foundry\/gpt-6\.1-sol/);
  assert.match(r.calls, /claude -p --settings .*forge-check\.settings\.json .*--model claude-opus-5-5/);
  assert.match(r.calls, /bw get password x --nointeraction/);
  assert.doesNotMatch(r.out, /not seen at the seat proxy/);
});

test('forge-models collect: a locked vault is never asked for a secret, and its sources are "not read"', async () => {
  const r = await fmCollect({ deployments: DEPLOYS, bwStatus: 'locked' });
  assert.match(r.calls, /bw status --nointeraction/);
  assert.doesNotMatch(r.calls, /bw (get|unlock|login)/);
  assert.match(r.out, /not read: .*Nebius catalog \(vault locked\?\), Azure Speech \(vault locked\?\)/);
});

test('forge-models collect: Claude probes that do not show at the proxy under forge-check fail', async () => {
  const r = await fmCollect({ deployments: DEPLOYS, claudeCounts: false });
  assert.match(r.out, /^fail\t.*claude-opus-5-5 \(not seen at the seat proxy\), claude-fable-5-2 \(not seen at the seat proxy\)/);
});

test('forge-models collect: a Speech region that is not a hostname label sends no request', async () => {
  const r = await fmCollect({ deployments: DEPLOYS, regions: { tts: 'evil.example/x', stt: 'westus' } });
  assert.equal(r.hits.some((h) => h.startsWith('/tts') || h.startsWith('/stt')), false);
  assert.match(r.out, /not read: .*Azure Speech/);
});

test('forge-models collect: Claude probes carry the seat CA and none of the calling session (2026-11-17 timer run)', async () => {
  // these reach the check's own node too, so the --require target must exist (it is empty)
  const hook = join(fresh(), 'noop.cjs'); writeFileSync(hook, '');
  const r = await fmCollect({ deployments: DEPLOYS, extraEnv: { NODE_EXTRA_CA_CERTS: '/etc/elsewhere.pem', CLAUDE_CODE_SESSION_ID: 'caller-session',
    CLAUDE_EFFORT: 'x', NODE_OPTIONS: `--require=${hook}`, NODE_TLS_REJECT_UNAUTHORIZED: '0', SSL_CERT_FILE: '/x.pem', SSL_CERT_DIR: '/x' } });
  assert.match(r.calls, /claude-env ca=\S*\/\.config\/teamclaude-ca\.pem session=none leaked=\./);
  assert.doesNotMatch(r.calls, /caller-session|elsewhere\.pem/);
  assert.doesNotMatch(r.out, /claude-opus-5-5 \(error\)/);
});

test('forge-models collect: a seat CA that is missing or replaceable is named, and no Claude probe is sent (r1.2)', async () => {
  for (const ca of [false, 'empty', 'dir', 'group-writable', 'symlink', 'open-dir']) {
    const r = await fmCollect({ deployments: DEPLOYS, ca });
    assert.doesNotMatch(r.calls, /claude -p/, `ca=${ca}`);
    assert.match(r.out, /^fail\t.*claude-opus-5-5 \(seat CA missing\)/, `ca=${ca}`);
  }
});

test('forge-models collect: a gateway error text is reduced to a fixed word', async () => {
  const r = await fmCollect({ deployments: DEPLOYS, gatewayError: 'Bearer sk-CANARY99' });
  assert.doesNotMatch(r.out, /CANARY/);
  assert.match(r.out, /nebius\/glm-5\.3 \(no answer\)/);
});

// ---------- forge-models AI vendors (JP 07:43 via Sen, plan-chat 2414: "The forge is missing assembly ai?")
const FM_VCFG = { ...FM_CFG,
  vendors: [
    { id: 'assemblyai', label: 'AssemblyAI', provider: 'AssemblyAI', modality: ['stt'], tier: 'credit', policy: 'vendor-direct', vault: 'assemblyai-api-key', instrument: 'list transcripts',
      probe: { url: 'https://api.assemblyai.com/v2/transcript?limit=1', header: 'authorization', scheme: '', expect: 'transcripts', allowEmpty: true } },
    { id: 'ibm-bob', label: 'IBM Bob', provider: 'IBM', modality: ['llm'], policy: 'vendor-direct', vault: 'IBM Bob API key', probe: null, why: 'no free read-only call is known' },
  ],
  vendorScan: { patterns: ['assemblyai', '\\bbob\\b', 'deepgram', 'claude', 'openai'], accountedPatterns: { '^teamclaude[ -]': 'teamclaude proxy credentials' },
    accountedNames: { 'web login, no API key': ['auth.openai.com'] } },
  vendorsWithoutKey: [{ vendor: 'Deepgram', status: 'no key in the vault' }],
};
const FM_VAULT = [{ name: 'assemblyai-api-key', hosts: ['www.assemblyai.com'] }, { name: 'IBM Bob API key', hosts: [] }, { name: 'teamclaude client key ha', hosts: [] },
  { name: 'auth.openai.com', hosts: ['auth.openai.com'] }, { name: 'resend.com api key', hosts: ['resend.com'] }];
const fmV = (over = {}) => fmIn({ vaultItems: FM_VAULT, vendorProbes: { assemblyai: { ok: true } }, ...over });

test('forge-models vendors: every AI vault item accounted for and every vendor key answering is ok; AssemblyAI is the first row', () => {
  const r = fm(fmV(), {}, FM_VCFG);
  assert.match(r.line, /^CHECK forge-models ok · 12 listed \(4 gateway, 1 host-feed voices, 7 direct\); 2 vendor keys \(1 probed\); every listed model answered/);
  const [a, b] = r.direct.models;
  assert.deepEqual([a.name, a.route, a.reachable, a.vault, a.modality, a.policy], ['assemblyai', 'vendor', true, 'assemblyai-api-key', ['stt'], 'vendor-direct']);
  assert.deepEqual([b.name, b.reachable, b.instrument], ['ibm-bob', null, 'none']);
  assert.match(b.error, /^not probed: no free read-only call/);
  assert.deepEqual(r.direct.vendorsWithoutKey, [{ vendor: 'Deepgram', status: 'no key in the vault' }]);
  assert.deepEqual(r.direct.vaultAccounted, [{ why: 'web login, no API key', names: ['auth.openai.com'] }, { why: 'teamclaude proxy credentials', count: 1 }]);
});

test('forge-models vendors: an AI key in the vault that the Forge does not list fails, matched by name or by host', () => {
  const r = fm(fmV({ vaultItems: [...FM_VAULT, { name: 'deepgram api key', hosts: [] }, { name: 'speech thing', hosts: ['console.deepgram.com'] }] }), {}, FM_VCFG);
  assert.match(r.line, /^CHECK forge-models fail · .*reachable but unlisted: vault:deepgram api key, vault:speech thing/);
  // the same item before the vendor row existed: AssemblyAI unlisted is exactly JP's 07:43 question
  const cfg = { ...FM_VCFG, vendors: FM_VCFG.vendors.slice(1) };
  assert.match(fm(fmV(), {}, cfg).line, /reachable but unlisted: vault:assemblyai-api-key/);
});

test('forge-models vendors: a key that does not answer fails with a fixed word; a vendor error text never reaches the line', () => {
  assert.match(fm(fmV({ vendorProbes: { assemblyai: { ok: false, error: 'http 401' } } }), {}, FM_VCFG).line, /^CHECK forge-models fail · .*didn't answer: assemblyai \(http 401\)/);
  const r = fm(fmV({ vendorProbes: { assemblyai: { ok: false, error: 'Bearer sk-CANARY55' } } }), {}, FM_VCFG);
  assert.doesNotMatch(r.line + JSON.stringify(r.direct), /CANARY/);
  assert.match(r.line, /assemblyai \(no answer\)/);
  assert.match(fm(fmV({ vendorProbes: {} }), {}, FM_VCFG).line, /assemblyai \(not probed\)/);
});

test('forge-models vendors: a locked vault warns (not read), it does not fail every vendor', () => {
  const r = fm(fmV({ vaultItems: null, vendorProbes: { assemblyai: { ok: false, error: 'vault locked' } } }), {}, FM_VCFG);
  assert.match(r.line, /^CHECK forge-models warn · .*not read: vault item list \(vault locked\?\), vendor keys \(vault locked\?\)/);
});

test('forge-models vendors: a vault name shaped like a credential is not printed (long, prefixed, short, or split by punctuation)', () => {
  const canaries = ['openai sk-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', 'openai sk-abcdefghijklmnopqrstuv', 'openai key abcd1234efgh5678ijkl', 'openai nvapi-q9w8e7r6t5'];
  const r = fm(fmV({ vaultItems: [...FM_VAULT, ...canaries.map((name) => ({ name, hosts: [] }))] }), {}, FM_VCFG);
  assert.match(r.line, /vault:\(unrecognized name\)/);
  for (const c of canaries) assert.ok(!(r.line + JSON.stringify(r.direct)).includes(c.split(' ').pop()), c);
});

test('forge-models vendors: vendorSpec takes https only (no credentials in the URL), a plain header, a known scheme and shape', async () => {
  const { vendorSpec } = await import(join(C, 'forge-models.mjs'));
  const ok = { url: 'https://api.example.com/v1/models', header: 'Authorization', scheme: 'Bearer ', expect: 'data' };
  assert.ok(vendorSpec(ok));
  for (const bad of [{ url: 'http://api.example.com/x' }, { url: 'https://u:p@api.example.com/x' }, { url: 'file:///etc/passwd' }, { header: 'X\r\nInjected: 1' },
    { header: '' }, { scheme: 'Basic ' }, { expect: 'a.b' }, { expect: '' }, { body: 'raw' }, { url: 'not a url' }])
    assert.equal(vendorSpec({ ...ok, ...bad }), null, JSON.stringify(bad));
  // the az login's Entra token: a Cognitive Services host only, as a bearer
  const en = { url: 'https://inner-auth-resource.cognitiveservices.azure.com/openai/deployments', header: 'Authorization', scheme: 'Bearer ', expect: 'data', auth: 'entra' };
  assert.equal(vendorSpec(en)?.auth, 'entra');
  for (const bad of [{ url: 'https://api.example.com/x' }, { url: 'https://cognitiveservices.azure.com.evil.example/x' }, { header: 'api-key', scheme: '' }, { scheme: 'Key ' }, { auth: 'other' }])
    assert.equal(vendorSpec({ ...en, ...bad }), null, JSON.stringify(bad));
});

test('forge-models collect: vendor keys go in the configured header only, never argv; the vault list keeps names, not passwords', async () => {
  const vaultList = [
    { type: 1, name: 'assemblyai-api-key', login: { password: 'PW-SECRET-1', uris: [{ uri: 'https://www.assemblyai.com/app' }] } },
    { type: 1, name: 'deepgram login', login: { password: '', uris: [] } },   // no password: not a key
    { type: 2, name: 'deepgram note', notes: 'x' },
  ];
  const vendors = (base) => [
    { id: 'assemblyai', label: 'AssemblyAI', provider: 'AssemblyAI', modality: ['stt'], policy: 'vendor-direct', vault: 'assemblyai-api-key', instrument: 'x',
      probe: { url: `${base}/vendor/transcript`, header: 'authorization', scheme: '', expect: 'transcripts', allowEmpty: true } },
    { id: 'nv', label: 'NV', provider: 'NVIDIA', modality: ['llm'], policy: 'vendor-direct', vault: 'assemblyai-api-key', instrument: 'x',
      probe: { url: `${base}/vendor-401`, header: 'Authorization', scheme: 'Bearer ', expect: 'choices', body: { model: 'm', max_tokens: 2 } } },
    { id: 'fd', label: 'FD', provider: 'Azure AI Foundry', modality: ['llm'], policy: 'foundry-first-party', instrument: 'x',
      probe: { url: `${base}/vendor/entra`, header: 'Authorization', scheme: 'Bearer ', expect: 'transcripts', allowEmpty: true, auth: 'entra' } },
  ];
  const r = await fmCollect({ deployments: DEPLOYS, vendors, vaultList });
  const real = (h) => /(^| )(Bearer |Key )?(testkey123|tokentokentokentokentoken0123)$/.test(String(h.authorization ?? h['x-api-key'] ?? ''));
  assert.equal(r.vendorHeaders.filter(real)[0].authorization, 'testkey123');
  assert.equal(r.vendorHeaders.filter((h) => !real(h)).length, 3, 'one invalid-credential control per vendor');
  assert.equal(r.vendorHeaders.filter((h) => h.method === 'POST' && real(h)).length, 1, 'a failed POST is never retried (r1.2)');
  assert.equal(r.vendorHeaders.find((h) => h.method === 'POST' && real(h)).authorization, 'Bearer testkey123');
  assert.equal(r.vendorHeaders.filter((h) => h.authorization === 'Bearer tokentokentokentokentoken0123').length, 1);   // the Entra row, and only it
  const fd = r.direct.models.find((m) => m.name === 'fd');
  assert.deepEqual([fd.reachable, fd.auth, fd.vault], [true, 'entra', undefined]);
  assert.doesNotMatch(r.calls, /testkey123|PW-SECRET/);
  assert.match(r.calls, /bw list items --nointeraction/);
  assert.match(r.out, /nv \(http 401\)/);
  assert.doesNotMatch(r.out, /CANARY|unlisted: .*vault:/);
  assert.doesNotMatch(JSON.stringify(r.direct), /PW-SECRET|testkey123/);
  assert.equal(r.direct.models[0].reachable, true);
});

test('forge-models collect: an endpoint that answers any key, a wrong shape, and a redirect are all refused (r1.3, r1.6)', async () => {
  const vaultList = [{ type: 1, name: 'assemblyai-api-key', login: { password: 'PW-SECRET-3', uris: [] } }];
  const mk = (id, path, method) => ({ id, label: id, provider: 'p', modality: ['llm'], policy: 'vendor-direct', vault: 'assemblyai-api-key', instrument: 'x',
    probe: { url: `BASE${path}`, header: 'x-api-key', scheme: '', expect: id === 'obj' ? 'choices' : 'models', ...(method === 'POST' ? { body: { m: 1 } } : {}) } });
  const vendors = (base) => [mk('any', '/vendor-any', 'GET'), mk('shape', '/vendor-shape', 'GET'), mk('obj', '/vendor-obj', 'POST'), mk('redir', '/vendor-redirect', 'GET')]
    .map((v) => ({ ...v, probe: { ...v.probe, url: v.probe.url.replace('BASE', base) } }));
  const r = await fmCollect({ deployments: DEPLOYS, vendors, vaultList });
  assert.match(r.out, /any \(accepts a bad key\)/);
  assert.match(r.out, /shape \(accepts a bad key\)/);   // refusing a malformed key is not authentication (r2.1)
  assert.match(r.out, /obj \(bad answer\)/);
  assert.match(r.out, /redir \(no answer\)/);
  assert.equal(r.stolen.length, 0, 'a redirect carried a credential to another host');
  assert.doesNotMatch(r.calls, /testkey123|PW-SECRET-3/);   // a fake secret no random temp-dir suffix can contain (CI 2026-11-17: tc-checks-8tPW9e matched /PW/)
});

test('forge-models collect: a control that gets no answer is "no answer", never "accepts a bad key"; a GET control is retried once', async () => {
  const vaultList = [{ type: 1, name: 'assemblyai-api-key', login: { password: 'PW-SECRET-3', uris: [] } }];
  const mk = (id, path, post) => ({ id, label: id, provider: 'p', modality: ['llm'], policy: 'vendor-direct', vault: 'assemblyai-api-key', instrument: 'x',
    probe: { url: `BASE${path}`, header: 'x-api-key', scheme: '', expect: 'transcripts', allowEmpty: true, ...(post ? { body: { m: 1 } } : {}) } });
  const one = async (path, post) => fmCollect({ deployments: DEPLOYS, vaultList,
    vendors: (base) => [mk('v', path, post)].map((v) => ({ ...v, probe: { ...v.probe, url: v.probe.url.replace('BASE', base) } })) });
  const real = (h) => h['x-api-key'] === 'testkey123';
  const count = (r) => [r.vendorHeaders.filter((h) => !real(h)).length, r.vendorHeaders.filter(real).length];
  const dead = await one('/vendor-drop');
  assert.match(dead.out, /v \(no answer\)/);
  assert.doesNotMatch(dead.out, /accepts a bad key/);
  assert.deepEqual(count(dead), [2, 0], 'a dead GET control: two wrong-key tries (one retry, no more), the real key never sent');
  const flaky = await one('/vendor-drop-once');
  assert.doesNotMatch(flaky.out, /v \((no answer|accepts a bad key)\)/);
  assert.equal(flaky.direct.models.find((m) => m.name === 'v').reachable, true);
  assert.deepEqual(count(flaky), [2, 1], 'a recovered GET control: the retry, then one real probe');
  const deadPost = await one('/vendor-drop', true);
  assert.match(deadPost.out, /v \(no answer\)/);
  assert.deepEqual(count(deadPost), [1, 0], 'a POST control is never retried (r1.2)');
});

test('forge-models vendors: the shipped forge-direct.json is well formed (r1.1)', async () => {
  const { vendorSpec, scanPatterns } = await import(join(C, 'forge-models.mjs'));
  const cfg = JSON.parse(readFileSync(join(C, 'forge-direct.json'), 'utf8'));
  assert.equal(cfg.vendors[0].id, 'assemblyai', 'AssemblyAI first (JP 07:43)');
  assert.equal(new Set(cfg.vendors.map((v) => v.id)).size, cfg.vendors.length);
  const modal = new Set(['stt', 'tts', 'llm', 'embeddings', 'vision', 'image', 'video']);
  const accounted = new Set(Object.values(cfg.vendorScan.accountedNames).flat());
  for (const v of cfg.vendors) {
    assert.ok(/^[a-z0-9-]{1,40}$/.test(v.id) && v.label && v.provider && v.policy, v.id);
    assert.ok(Array.isArray(v.modality) && v.modality.length && v.modality.every((m) => modal.has(m)), `${v.id} modality`);
    if (v.probe === null) { assert.ok(v.why && v.vault, `${v.id}: an unprobed row says why`); continue; }
    const spec = vendorSpec(v.probe);
    assert.ok(spec, `${v.id}: probe spec`);
    assert.ok(spec.auth === 'entra' ? !v.vault : !!v.vault, `${v.id}: a key row names its vault item, an Entra row none`);
    if (v.vault) assert.ok(!accounted.has(v.vault), `${v.id}: listed and accounted at once`);
    if (v.probe.body) assert.ok(v.probe.body.max_tokens <= 2, `${v.id}: an inference probe stays tiny`);
  }
  assert.ok(scanPatterns(cfg.vendorScan.patterns) && scanPatterns(Object.keys(cfg.vendorScan.accountedPatterns)));
  assert.ok(cfg.vendorsWithoutKey.every((x) => typeof x.vendor === 'string' && typeof x.status === 'string'));
});

test('forge-models vendors: wrongKey keeps the shape and changes the value', async () => {
  const { wrongKey } = await import(join(C, 'forge-models.mjs'));
  for (const k of ['testkey123', 'nvapi-AbCdEfGh0123456789zZ', 'a1b2c3d4e5f6a7b8c9d0', 'eyJ0eXAi.payload.sig-_9Zz']) {
    const w = wrongKey(k);
    assert.notEqual(w, k); assert.equal(w.length, k.length);
    assert.equal(w.replace(/[0-9]/g, '0').replace(/[a-z]/g, 'a').replace(/[A-Z]/g, 'A'), k.replace(/[0-9]/g, '0').replace(/[a-z]/g, 'a').replace(/[A-Z]/g, 'A'));
  }
  assert.equal(wrongKey('--------'), '--------');   // nothing to shift: the probe then refuses to trust itself
});

test('forge-models vendors: an allowed pattern cannot be made slow (r2.2), and a quantifier fails as config', { timeout: 60_000 }, () => {
  const heavy = '(a|a)(a|a)(a|a)(a|a)(a|a)(a|a)$';   // the worst the language allows: bounded, no loop
  const cfgOk = { ...FM_VCFG, vendorScan: { ...FM_VCFG.vendorScan, patterns: [...FM_VCFG.vendorScan.patterns, heavy] } };
  const names = Array.from({ length: 300 }, (_, i) => ({ name: 'a'.repeat(196) + String(i).padStart(3, '0') + '!', hosts: [] }));   // 200 characters, a near miss at the end
  const t0 = Date.now();
  const ok = fm(fmV({ vaultItems: [...FM_VAULT, ...names] }), {}, cfgOk);
  assert.ok(Date.now() - t0 < 20_000, `took ${Date.now() - t0} ms`);
  assert.match(ok.line, /^CHECK forge-models ok/);
  for (const bad of ['(a+)+$', 'x{2,}', '[', '\\d', 'a?a?a?a?a?a?a?a?a?$', '(?=a)']) {
    const cfg = { ...FM_VCFG, vendorScan: { ...FM_VCFG.vendorScan, patterns: [...FM_VCFG.vendorScan.patterns, bad] } };
    const r = fm(fmV({ vaultItems: [...FM_VAULT, { name: 'a'.repeat(5000) + '!', hosts: [] }] }), {}, cfg);
    assert.match(r.line, /^CHECK forge-models fail · .*config: a vendorScan pattern is not allowed/, bad);
  }
});

test('forge-models: a world-writable HOME refuses publication (r2.5)', () => {
  const d = fresh(); mkdirSync(join(d, 'forge'), { mode: 0o700 }); chmodSync(d, 0o777);
  writeFileSync(join(d, 'cfg.json'), JSON.stringify(FM_CFG)); writeFileSync(join(d, 'in.json'), JSON.stringify(fmIn()));
  const r = run('forge-models.sh', { CHECK_FM_HOME: d, CHECK_FM_CONFIG: join(d, 'cfg.json'), CHECK_FM_INPUTS: join(d, 'in.json'), CHECK_FM_OUT: join(d, 'forge', 'direct.json'), CHECK_FM_NOW_MS: String(FM_NOW) });
  chmodSync(d, 0o700);
  // group write by this user's own private group (Ubuntu's 775 ~/srv) is allowed; the test host's
  // group is private when /etc/group lists it for this user with no members
  chmodSync(d, 0o770);
  const r2 = run('forge-models.sh', { CHECK_FM_HOME: d, CHECK_FM_CONFIG: join(d, 'cfg.json'), CHECK_FM_INPUTS: join(d, 'in.json'), CHECK_FM_OUT: join(d, 'forge', 'direct.json'), CHECK_FM_NOW_MS: String(FM_NOW) });
  chmodSync(d, 0o700);
  // through a fake getent (r8.1): private → written; another account sharing the gid → refused
  const bin = join(d, 'bin'); mkdirSync(bin);
  const me = process.env.USER || 'u', gid = process.getgid();
  const fakeGetent = (others, dupGroup = false) => { writeFileSync(join(bin, 'getent'), `#!/bin/sh\ncase "$1" in group) echo "${me}:x:${gid}:"${dupGroup ? `; echo "shared:x:${gid}:intruder"` : ''};; passwd) echo "${me}:x:${process.getuid()}:${gid}::/h:/bin/sh"${others ? `; echo "intruder:x:4242:${gid}::/h:/bin/sh"` : ''};; esac\n`); chmodSync(join(bin, 'getent'), 0o755); };
  writeFileSync(join(d, 'nss-local'), 'passwd: files systemd\ngroup: files [SUCCESS=merge] systemd\n');
  writeFileSync(join(d, 'nss-sss'), 'passwd: files sss\ngroup: files sss\n');
  const env3 = { CHECK_FM_NSSWITCH: join(d, 'nss-local'), PATH: `${bin}:${process.env.PATH}`, CHECK_FM_HOME: d, CHECK_FM_CONFIG: join(d, 'cfg.json'), CHECK_FM_INPUTS: join(d, 'in.json'), CHECK_FM_OUT: join(d, 'forge', 'direct.json'), CHECK_FM_NOW_MS: String(FM_NOW) };
  fakeGetent(false); chmodSync(d, 0o770);
  const r3 = run('forge-models.sh', env3);
  fakeGetent(true);
  const r4 = run('forge-models.sh', env3);
  fakeGetent(false);
  const r5 = run('forge-models.sh', { ...env3, CHECK_FM_NSSWITCH: join(d, 'nss-sss') });   // r9.1: SSSD may hide accounts
  writeFileSync(join(bin, 'getent'), '#!/bin/sh\nexit 0\n'); chmodSync(join(bin, 'getent'), 0o755);
  const r6 = run('forge-models.sh', env3);                                                 // r9.1: an empty listing proves nothing
  fakeGetent(false, true);
  const r7 = run('forge-models.sh', env3);                                                 // a second group line with the same gid
  chmodSync(d, 0o700);
  assert.match(r5.line, /direct\.json not written \(EPATH\)/);
  assert.match(r6.line, /direct\.json not written \(EPATH\)/);
  assert.match(r7.line, /direct\.json not written \(EPATH\)/);
  if (userInfo().username === me) assert.doesNotMatch(r3.line, /not written/);
  assert.match(r4.line, /^CHECK forge-models warn · .*direct\.json not written \(EPATH\)/);
  assert.match(r.line, /^CHECK forge-models warn · .*direct\.json not written \(EPATH\)/);   // never ok while the page goes stale (r3.3)
});

test('forge-models collect: one call counted twice cannot cover another that never reached the proxy (r2.1)', async () => {
  const r = await fmCollect({ deployments: DEPLOYS, claudeCounts: 'twice-then-none' });
  assert.match(r.out, /^fail\t.*claude-fable-5-2 \(not seen at the seat proxy\)/);
  assert.doesNotMatch(r.out, /claude-opus-5-5 \(not seen/);
});


test('forge-models collect: an empty or non-WAV audio answer, or a bad image answer, is not a reachable model (r3.2)', async () => {
  const ok = await fmCollect({ deployments: [...DEPLOYS, { id: 'gpt-audio-mini', model: 'gpt-audio-mini', status: 'succeeded' }] });
  assert.doesNotMatch(ok.out, /foundry:gpt-(audio-mini|image-1\.5) \(/);
  for (const audio of [JSON.stringify({ choices: [{ message: { audio: { data: '' } } }] }), JSON.stringify({ choices: [{ message: { audio: { data: Buffer.alloc(3000).toString('base64') } } }] }), 'not json']) {
    const r = await fmCollect({ deployments: [...DEPLOYS, { id: 'gpt-audio-mini', model: 'gpt-audio-mini', status: 'succeeded' }], audio });
    assert.match(r.out, /^fail\t.*foundry:gpt-audio-mini \(bad answer\)/);
  }
  const r = await fmCollect({ deployments: [...DEPLOYS, { id: 'gpt-audio-mini', model: 'gpt-audio-mini', status: 'succeeded' }], image: JSON.stringify({ data: [{ b64_json: '' }] }) });
  assert.match(r.out, /^fail\t.*foundry:gpt-image-1\.5 \(bad answer\)/);
});


// bounded twice (r5.3): fmCollect's child is killed after 60 s (its output is then not a verdict, so the
// match fails), and the runner itself stops this test after 150 s
test('forge-models collect: a Wyoming peer that closes early or sends half an answer does not hang the check (r4.2)', { timeout: 150_000 }, async () => {
  for (const mode of ['eof', 'truncated']) {
    const { createServer: tcp } = await import('node:net');
    const srv = tcp((c) => { if (mode === 'truncated') c.write('{"type": "info", "data_length": 500}\n{"wa'); c.end(); });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const t0 = Date.now();
    const r = await fmCollect({ deployments: DEPLOYS, wyomingPort: srv.address().port });
    srv.close();
    assert.equal(typeof r.out, 'string', `${mode}: the collector was killed at its deadline`);
    assert.ok(Date.now() - t0 < 30_000, mode);
    assert.match(r.out, /^fail\t.*openwakeword \(no answer\)/, mode);
  }
});


test('forge-models collect: a Wyoming peer that trickles bytes forever is cut off by an absolute deadline (r6.1)', { timeout: 150_000 }, async () => {
  const { createServer: tcp } = await import('node:net');
  const conns = [];
  const srv = tcp((c) => { conns.push(c); const iv = setInterval(() => c.write('{'), 1000); c.on('close', () => clearInterval(iv)); c.on('error', () => {}); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const t0 = Date.now();
  const r = await fmCollect({ deployments: DEPLOYS, wyomingPort: srv.address().port });
  for (const c of conns) c.destroy();
  srv.close();
  assert.equal(typeof r.out, 'string');
  assert.ok(Date.now() - t0 < 40_000, `took ${Date.now() - t0} ms`);
  assert.match(r.out, /^fail\t.*openwakeword \(no answer\)/);
});

test('forge-models collect: a 200 that is not an image, or a TTS 200 that is not the WAV asked for, is a bad answer (r6.2)', async () => {
  const img = await fmCollect({ deployments: DEPLOYS, image: JSON.stringify({ data: [{ b64_json: Buffer.alloc(3000).toString('base64') }] }) });
  assert.match(img.out, /^fail\t.*foundry:gpt-image-1\.5 \(bad answer\)/);
  const tts = await fmCollect({ deployments: DEPLOYS, tts: Buffer.from('<html>' + 'x'.repeat(2000) + '</html>') });
  assert.match(tts.out, /^fail\t.*en-US-Ava:DragonHDLatestNeural \(bad answer\)/);
});


test('forge-models collect: malformed Wyoming wake data is no answer, never a crash (r7.2)', { timeout: 150_000 }, async () => {
  const { createServer: tcp } = await import('node:net');
  for (const data of [{ wake: [{ models: {} }] }, { wake: [null] }, { wake: [{ models: [null] }] }, { wake: [{ models: [{ name: 5 }] }] }]) {
    const body = JSON.stringify(data);
    const srv = tcp((c) => { c.on('error', () => {}); c.write(JSON.stringify({ type: 'info', data_length: body.length }) + '\n' + body); });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const r = await fmCollect({ deployments: DEPLOYS, wyomingPort: srv.address().port });
    srv.close();
    assert.match(r.out ?? '', /^fail\t.*openwakeword \(no answer\)/, JSON.stringify(data));
  }
});


// ---------- Row 1d742c98 (Sen 2026-11-30 23:2x): each pre-existing red gets a fix or an accept line with an expiry.
// Reds expected while a provider's key is stopped (Sen 11:2x 2026-12-22: money's Nebius STOP, the key paused until the
// lifetime cap lands, Flow 6c693fa3, forge-gateway #94): `expectedWhileStop: [{provider, errors, until, row, ref}]`. A
// probe of that provider's model failing with one of the named errors warns, every one listed with row/ref and the date;
// not_found is never expected (an id gone from the catalog is not explained by a stopped key); past `until` they fail.
const STOP = (over = {}) => ({ ...FM_CFG, expectedWhileStop: [{ provider: 'nebius', errors: ['auth'], until: '2026-11-30T00:00:00-08:00', row: '6c693fa3', ref: 'fg#94', ...over }] });
const nebFail = (errs) => fmIn({
  registry: [...fmIn().registry, { name: 'nebius/hermes-4-405b', provider: 'nebius', enabled: true, mode: 'chat', upstream: 'nebius/NousResearch/Hermes-4-405B' },
    { name: 'nebius/minimax-m3', provider: 'nebius', enabled: true, mode: 'chat', upstream: 'nebius/MiniMaxAI/MiniMax-M3' }],
  gatewayProbes: { ...fmIn().gatewayProbes, 'nebius/glm-5.3': { ok: false, error: errs[0] }, 'nebius/hermes-4-405b': { ok: false, error: errs[1] },
    'nebius/minimax-m3': { ok: false, error: errs[2] } },
  nebius: ['zai-org/GLM-5.3', 'NousResearch/Hermes-4-405B', 'MiniMaxAI/MiniMax-M3'],
});
test('forge-models: Nebius auth failures while its STOP is on warn, each listed with 6c693fa3/fg#94 and the date', () => {
  const r = fm(nebFail(['auth', 'auth', 'auth']), {}, STOP());
  assert.match(r.line, /^CHECK forge-models warn · /);
  assert.match(r.line, /; expected while nebius STOP \(6c693fa3\/fg#94\) until 2026-11-30: nebius\/glm-5\.3 \(auth\), nebius\/hermes-4-405b \(auth\), nebius\/minimax-m3 \(auth\)/);
  assert.doesNotMatch(r.line, /didn't answer/);
});
test('forge-models: under the STOP, a not_found Nebius model still fails (the id may have left the catalog)', () => {
  const r = fm(nebFail(['auth', 'auth', 'not_found']), {}, STOP());
  assert.match(r.line, /^CHECK forge-models fail · .*didn't answer: nebius\/minimax-m3 \(not_found\)/);
  assert.match(r.line, /; expected while nebius STOP \(6c693fa3\/fg#94\) until 2026-11-30: nebius\/glm-5\.3 \(auth\), nebius\/hermes-4-405b \(auth\)/);
});
test('forge-models: the STOP covers only its provider and its named errors: an upstream error, or another provider, still fails', () => {
  const r = fm(fmIn({ gatewayProbes: { ...fmIn().gatewayProbes, 'nebius/glm-5.3': { ok: false, error: 'upstream' }, 'foundry/gpt-6.1-sol': { ok: false, error: 'auth' } } }), {}, STOP());
  assert.match(r.line, /^CHECK forge-models fail · .*didn't answer: .*nebius\/glm-5\.3 \(upstream\)/);
  assert.match(r.line, /didn't answer: .*foundry\/gpt-6\.1-sol \(auth\)/);
  assert.doesNotMatch(r.line, /expected while/);
});
test('forge-models: past its date the STOP expects nothing: the reds fail again and the line says it lapsed', () => {
  const r = fm(nebFail(['auth', 'auth', 'auth']), {}, STOP({ until: '2026-11-17T04:00:00-08:00' }));
  assert.match(r.line, /^CHECK forge-models fail · .*didn't answer: nebius\/glm-5\.3 \(auth\)/);
  assert.match(r.line, /; STOP expectation lapsed: nebius \(6c693fa3\/fg#94, 2026-11-17\)/);
});
test('forge-models: a STOP row that is malformed, expects not_found, or runs past 31 days is a named config error (fail)', () => {
  for (const [over, why] of [[{ errors: ['not_found'] }, 'not_found'], [{ errors: ['auth', 'not_found'] }, 'not_found too'],
    [{ until: '2027-01-30T00:00:00Z' }, 'past 31 days'], [{ until: '2026-11-30' }, 'no zone'], [{ row: 'zz' }, 'bad row'],
    [{ ref: 'see me' }, 'bad ref'], [{ provider: 'Neb ius' }, 'bad provider'], [{ errors: [] }, 'no errors'], [{ errors: ['made-up'] }, 'unknown error']]) {
    const r = fm(nebFail(['auth', 'auth', 'auth']), {}, STOP(over));
    assert.match(r.line, /^CHECK forge-models fail · .*config: a STOP expectation needs/, why);
    assert.match(r.line, /expectedWhileStop\[0\] \(nebius|expectedWhileStop\[0\] \(provider/, why);
  }
});
// The cap is live (forge-gateway #94, 2026-12-22 14:20): the STOP row comes out, so Nebius auth reds fail honestly again
// (Sen 14:2x 2026-12-22).
test('forge-models: the shipped config carries no STOP row now the Nebius cap is live', () => {
  const cfg = JSON.parse(readFileSync(new URL('../scripts/checks/forge-direct.json', import.meta.url), 'utf8'));
  assert.deepEqual(cfg.expectedWhileStop ?? [], []);
});

// An id gone from its provider's catalog (Sen 14:2x 2026-12-22): accepted BY NAME, code `left-catalog`, with `left`
// (the date it left: a real YYYY-MM-DD, not after now, not after the review) and `until` as its review date. It
// covers that id's not_found red only: another error on the same id still fails, and so does a fifth id that leaves.
const LEFT = (over = {}) => ({ ...FM_CFG, accepted: [{ id: 'nebius/minimax-m3', until: '2026-12-16T00:00:00-08:00', code: 'left-catalog',
  left: '2026-11-16', row: '63aa095e', ...over }] });
const m3 = (err) => fmIn({
  registry: [...fmIn().registry, { name: 'nebius/minimax-m3', provider: 'nebius', enabled: true, mode: 'chat', upstream: 'nebius/MiniMaxAI/MiniMax-M3' }],
  gatewayProbes: { ...fmIn().gatewayProbes, 'nebius/minimax-m3': { ok: false, error: err } },
  nebius: [...fmIn().nebius, 'MiniMaxAI/MiniMax-M3'],
});
test('forge-models: an id that left the catalog is accepted by name, listed with the date it left and its review date', () => {
  const r = fm(m3('not_found'), {}, LEFT());
  assert.match(r.line, /^CHECK forge-models warn · /);
  assert.match(r.line, /; accepted until a date: nebius\/minimax-m3 \(not_found; left the catalog 2026-11-16, review 2026-12-16, row 63aa095e\)/);
  assert.doesNotMatch(r.line, /didn't answer/);
});
test('forge-models: a left-catalog acceptance covers only that id\'s not_found: another error on it, or a fifth id, still fails', () => {
  let r = fm(m3('auth'), {}, LEFT());
  assert.match(r.line, /^CHECK forge-models fail · .*didn't answer: nebius\/minimax-m3 \(auth\)/);
  assert.doesNotMatch(r.line, /accepted until a date/);
  r = fm(nebFail(['not_found', 'not_found', 'not_found']), {}, LEFT());
  assert.match(r.line, /^CHECK forge-models fail · .*didn't answer: nebius\/glm-5\.3 \(not_found\), nebius\/hermes-4-405b \(not_found\)/);
  assert.match(r.line, /; accepted until a date: nebius\/minimax-m3 \(not_found; left the catalog 2026-11-16, review 2026-12-16, row 63aa095e\)/);
});
test('forge-models: a left-catalog acceptance with no real leave date, one in the future or after its review, is a config error', () => {
  for (const [over, why] of [[{ left: undefined }, 'no left'], [{ left: 'yesterday' }, 'not a date'], [{ left: '2026-02-30' }, 'not a calendar date'],
    [{ left: '2026-11-18' }, 'after now'], [{ left: '2026-11-12', until: '2026-11-10T00:00:00-08:00' }, 'after the review (both before now, so only the review rule refuses it)'],
    [{ left: '2026-11-16T00:00:00Z' }, 'a time, not a date']]) {
    const r = fm(m3('not_found'), {}, LEFT(over));
    assert.match(r.line, /^CHECK forge-models fail · .*didn't answer: nebius\/minimax-m3 \(not_found\)/, why);
    assert.match(r.line, /config: an acceptance needs .* in [^ ;]*\/cfg\.json: accepted\[0\] \(id nebius\/minimax-m3\)/, why);
  }
});
test('forge-models: the shipped config accepts exactly the four Nebius ids gone from the catalog, by name, row 63aa095e', () => {
  const cfg = JSON.parse(readFileSync(new URL('../scripts/checks/forge-direct.json', import.meta.url), 'utf8'));
  const left = (cfg.accepted ?? []).filter((a) => a.code === 'left-catalog');
  assert.deepEqual(left.map((a) => a.id).sort(), ['nebius/glm-5.2', 'nebius/minimax-m3', 'nebius/nemotron-3-super-120b', 'nebius/nemotron-ultra']);
  for (const a of left) {
    assert.equal(a.left, '2026-12-22', a.id);
    assert.equal(a.row, '63aa095e', a.id);
    assert.match(a.until, /^2027-01-21T/, a.id);
  }
});

// A red accepted until a date stays on the line (warn) with its code, the date and its Flow row; past the date it
// fails again. No acceptance runs longer than 31 days, so none becomes a silent standing exception.
const RED = () => fmIn({ gatewayProbes: { ...fmIn().gatewayProbes, 'foundry/gpt-5.4-pro': { ok: false, error: 'auth' } } });
const ACC = (until, over = {}) => ({ ...FM_CFG, accepted: [{ id: 'foundry/gpt-5.4-pro', until, code: 'upstream-deprecated', row: '1d742c98', ...over }] });
test('forge-models: a red accepted until a date warns, naming its code, date and row; past the date it fails again', () => {
  let r = fm(RED(), {}, ACC('2026-11-24T12:00:00-08:00'));
  assert.match(r.line, /^CHECK forge-models warn · .*; accepted until a date: foundry\/gpt-5\.4-pro \(auth; upstream-deprecated until 2026-11-24, row 1d742c98\)/);
  assert.doesNotMatch(r.line, /didn't answer|every listed model answered/);
  r = fm(RED(), {}, ACC('2026-11-17T04:00:00-08:00'));   // FM_NOW is 04:50 PST that day
  assert.match(r.line, /^CHECK forge-models fail · .*didn't answer: foundry\/gpt-5\.4-pro \(auth\)/);
  assert.match(r.line, /; acceptance expired: foundry\/gpt-5\.4-pro \(2026-11-17\)/);
  assert.doesNotMatch(r.line, /accepted until a date/);
});

test('forge-models: an acceptance past 31 days, or without a real date and time zone, accepts nothing and fails as a config error', () => {
  for (const until of ['2026-12-19T04:51:00-08:00', '2026-11-24', '2026-11-24T12:00:00', 'next week', '2026-13-01T00:00:00Z', 7, null, undefined,
    // impossible calendar values Date.parse would roll over (round 1, defect 3): 11-31 read as 12-01
    '2026-11-31T12:00:00-08:00', '2026-02-29T12:00:00Z', '2026-11-24T24:00:00-08:00', '2026-11-24T12:60:00Z', '2026-11-24T12:00:60Z',
    '2026-11-24T12:00:00+15:00', '2026-11-24T12:00:00-08:60', '2026-00-10T12:00:00Z', '2026-11-00T12:00:00Z']) {
    const r = fm(RED(), {}, ACC(until));
    assert.match(r.line, /^CHECK forge-models fail · .*didn't answer: foundry\/gpt-5\.4-pro \(auth\)/, String(until));
    assert.match(r.line, /config: an acceptance needs an exact id, a real date with a time zone at most 31 days ahead, a reason code and a Flow row/, String(until));
    assert.doesNotMatch(r.line, /accepted until a date/, String(until));
  }
  const ok = fm(RED(), {}, ACC('2026-12-18T04:49:00-08:00'));   // just inside 31 days
  assert.match(ok.line, /^CHECK forge-models warn · .*accepted until a date: foundry\/gpt-5\.4-pro/);
  const noSeconds = fm(RED(), {}, ACC('2026-11-24T12:00Z'));   // seconds are optional
  assert.match(noSeconds.line, /^CHECK forge-models warn · .*accepted until a date: foundry\/gpt-5\.4-pro \(auth; upstream-deprecated until 2026-11-24/);
  const edge = fm(RED(), {}, ACC('2026-11-30T23:59:59+14:00'));   // the month's last real day, the widest real offset
  assert.match(edge.line, /^CHECK forge-models warn · .*accepted until a date: foundry\/gpt-5\.4-pro \(auth; upstream-deprecated until 2026-11-30, row 1d742c98\)/);
});

test('forge-models: an acceptance matches the exact id only, and needs a code from the vocabulary and a Flow row, else it is a config error', () => {
  let r = fm(RED(), {}, ACC('2026-11-24T12:00:00-08:00', { id: 'foundry/gpt-5.4' }));
  assert.match(r.line, /^CHECK forge-models fail · .*didn't answer: foundry\/gpt-5\.4-pro \(auth\)/, 'a prefix is not the id');
  // round 1, defect 1: a missing or invalid code or row accepts nothing (it used to print "reason not shown" and still accept)
  for (const over of [{ code: 'see sk-abcdefghijklmnop1234' }, { code: undefined }, { code: 'Cost' }, { code: 7 },
    { row: 'https://x.example/1' }, { row: undefined }, { row: '1D742C98' }, { row: '1d742c9' }, { row: 0x1d742c98 }, { id: 7 }, { id: '' }]) {
    r = fm(RED(), {}, ACC('2026-11-24T12:00:00-08:00', over));
    assert.match(r.line, /^CHECK forge-models fail · .*didn't answer: foundry\/gpt-5\.4-pro \(auth\)/, JSON.stringify(over));
    assert.match(r.line, /config: an acceptance needs an exact id, a real date/, JSON.stringify(over));
    assert.doesNotMatch(r.line, /accepted until a date|sk-abc|example/, JSON.stringify(over));
  }
  // a bad entry does not spoil a good one beside it: the good one still accepts, and the line fails on the bad one
  r = fm(RED(), {}, { ...FM_CFG, accepted: [{ id: 'foundry/gpt-5.4-pro', until: '2026-11-24T12:00:00-08:00', code: 'cost', row: '1d742c98' }, { id: 'x', until: 'soon' }] });
  assert.match(r.line, /^CHECK forge-models fail · .*accepted until a date: foundry\/gpt-5\.4-pro \(auth; cost until 2026-11-24, row 1d742c98\)/);
  // xreview 7328659171 (#119 round 2): each bad entry is named by the config path, its index and its id
  r = fm(RED(), {}, { ...FM_CFG, accepted: [{ id: 'x', until: 'soon' }, { id: 'foundry/gpt-5.4-pro', until: '2026-11-24T12:00:00-08:00', code: 'cost', row: '1d742c98' },
    { id: 'nebius/m', until: '2026-11-24T12:00:00-08:00', code: 'cost' }, { until: '2026-11-24T12:00:00-08:00' }, { id: 'sk-abcdefghijklmnopqrstuvwxyz123456', until: 'x' }] });
  // every bad entry, never "+N more", the path once
  assert.match(r.line, /; config: an acceptance needs an exact id, a real date with a time zone at most 31 days ahead, a reason code and a Flow row, in [^ ;]*\/cfg\.json: accepted\[0\] \(id x\), accepted\[2\] \(id nebius\/m\), accepted\[3\] \(no id\), accepted\[4\] \(id \(unrecognized id\)\);/);
  assert.doesNotMatch(r.line, /accepted\[1\]|sk-abc/, 'the valid entry is not named; a credential-shaped id is not printed');
  // an acceptance with nothing red to accept says nothing and changes nothing
  r = fm(fmIn(), {}, ACC('2026-11-24T12:00:00-08:00'));
  assert.match(r.line, /^CHECK forge-models ok · /);
});

// The forge-probe key allows one request at a time: a slow call ahead holds the slot, and the next probes are
// answered 429 for about 90 s (ubox0 LiteLLM log 2026-12-01 21:10–21:11Z: "Limit type: max_parallel_requests").
// A rate_limited answer is waited out (up to four attempts, longer apart each time); a transient first failure gets
// one retry; a definite answer, or any non-429 after a 429, ends the retries (lead ruling on #119 round 1).
const tries = (calls, model) => calls.split('\n').filter((l) => l === `forge probe ${model} --who forge-models --json`).length;
test('forge-models collect: a probe answered rate_limited is waited out and retried up to three more times', async () => {
  const flaky = (d) => `f='${d}/n-'$(printf %s "$2" | tr / _); n=$(cat "$f" 2>/dev/null || echo 0); echo $((n+1)) > "$f"; [ "$n" -lt 3 ] && echo '{"ok":false,"error":"rate_limited"}' || echo '{"ok":true}'`;
  let r = await fmCollect({ deployments: DEPLOYS, probe: flaky });
  assert.equal(tries(r.calls, 'nebius/glm-5.3'), 4);
  assert.doesNotMatch(r.out, /rate_limited/);
  r = await fmCollect({ deployments: DEPLOYS, gatewayError: 'rate_limited' });
  assert.equal(tries(r.calls, 'nebius/glm-5.3'), 4, 'never more than four');
  assert.match(r.out, /^fail\t.*nebius\/glm-5\.3 \(rate_limited\)/);
  // round 1, defect 2: a definite answer ends the retries; auth gets one attempt, and a non-429 after a 429 stops
  for (const definite of ['auth', 'not_found', 'bad_request', 'budget_exceeded']) {
    r = await fmCollect({ deployments: DEPLOYS, gatewayError: definite });
    assert.equal(tries(r.calls, 'nebius/glm-5.3'), 1, `${definite}: one attempt`);
  }
  const thenAuth = (d) => `f='${d}/n-'$(printf %s "$2" | tr / _); n=$(cat "$f" 2>/dev/null || echo 0); echo $((n+1)) > "$f"; [ "$n" -lt 1 ] && echo '{"ok":false,"error":"rate_limited"}' || echo '{"ok":false,"error":"auth"}'`;
  r = await fmCollect({ deployments: DEPLOYS, probe: thenAuth });
  assert.equal(tries(r.calls, 'nebius/glm-5.3'), 2, 'rate_limited, then auth: stop at the auth');
  assert.match(r.out, /nebius\/glm-5\.3 \(auth\)/);
  const thenUpstream = (d) => `f='${d}/n-'$(printf %s "$2" | tr / _); n=$(cat "$f" 2>/dev/null || echo 0); echo $((n+1)) > "$f"; [ "$n" -lt 1 ] && echo '{"ok":false,"error":"rate_limited"}' || echo '{"ok":false,"error":"upstream"}'`;
  r = await fmCollect({ deployments: DEPLOYS, probe: thenUpstream });
  assert.equal(tries(r.calls, 'nebius/glm-5.3'), 2, 'rate_limited, then any other answer: stop');
  // a transient first failure keeps the one retry the check always had (a single upstream error is not a dead model)
  for (const transient of ['upstream', 'timeout_or_unreachable', 'Bearer sk-CANARY99']) {
    r = await fmCollect({ deployments: DEPLOYS, gatewayError: transient });
    assert.equal(tries(r.calls, 'nebius/glm-5.3'), 2, `${transient}: one retry`);
  }
});

// With no live seat in the pool every Claude probe fails, which says nothing about the models: the instrument
// cannot see (the 04:50 runs of 2026-11-25, 26, 28 and 29 read every Claude model "error"). Not probed, warn.
test('forge-models collect: with no live seat in the pool, Claude models are not probed and read as not read, not failed', async () => {
  let r = await fmCollect({ deployments: DEPLOYS, liveSeats: 0 });
  assert.doesNotMatch(r.calls, /^claude -p/m);
  assert.match(r.out, /not read: .*Claude models \(the pool has no live seat\)/);   // the fake has no wake word port: that red is not this test's
  assert.doesNotMatch(r.out, /claude-(opus|fable)-5-[25] \(/);
  assert.equal(r.direct.models.find((m) => m.name === 'claude-opus-5-5').error, 'no live seat', 'the page says why too');
  r = await fmCollect({ deployments: DEPLOYS, liveSeats: null });   // the pool unreadable: probe as before
  assert.match(r.calls, /^claude -p/m);
  assert.doesNotMatch(r.out, /no live seat|Claude models/);
});

// A run can last 25 min (2026-12-01 13:15–13:40: Claude probes timing out): the feed is judged at the time it
// was read, not at the end of the run, or a fresh feed reads stale. With no read time, the run's own time.
test('forge-models: a host feed is judged by when it was read, not by when the run ended', () => {
  const late = String(FM_NOW + 30 * 60_000);
  let r = fm(fmIn({ feedAt: FM_NOW }), { CHECK_FM_NOW_MS: late });
  assert.doesNotMatch(r.line, /host feed/, 'read a minute after it was written: fresh');
  r = fm(fmIn(), { CHECK_FM_NOW_MS: late });
  assert.match(r.line, /not read: host feed katana, host feed familiar-piper-cori/, 'no read time: judged at the run time');
  r = fm(fmIn({ feedAt: FM_NOW + 20 * 60_000 }), { CHECK_FM_NOW_MS: late });
  assert.match(r.line, /not read: host feed katana/, 'a feed 21 min old when read is stale');
});

// Sen 2026-12-01 15:2x (row 1d742c98): the gateway's own credentials are gateway-only by design (Claude is served through
// the gateway's keys, never direct). In the REAL config they sit in a vault name list labelled "gateway-only", no vendor
// row probes them, and the line never names them as unlisted (palace's run read "vault:forge-gateway anthropic api key").
test('forge-models: the real config tags the gateway credentials gateway-only: listed by name, never probed, never unlisted', async () => {
  const { judge } = await import(join(C, 'forge-models.mjs'));
  const real = JSON.parse(readFileSync(join(C, 'forge-direct.json'), 'utf8'));
  const names = ['forge-gateway anthropic api key', 'forge-gateway litellm ui login', 'forge-gateway litellm master key'];
  const groups = Object.entries(real.vendorScan.accountedNames).filter(([label]) => /^gateway-only: /.test(label));
  for (const n of names) assert.ok(groups.some(([, list]) => list.includes(n)), `${n} is in no gateway-only group`);
  for (const n of names) assert.ok(!(real.vendors || []).some((v) => v.vault === n), `${n} has a vendor row (a probe path)`);
  const vault = [{ name: 'forge-gateway anthropic api key', hosts: ['platform.claude.com'] }, { name: 'forge-gateway litellm ui login', hosts: [] },
    { name: 'forge-gateway litellm master key', hosts: [] }];
  const v = judge(real, fmIn({ vaultItems: vault }), FM_NOW);
  assert.ok(!v.unlisted.some((u) => /forge-gateway/.test(u)), `named as unlisted: ${v.unlisted.join(', ')}`);
});

// ---------- Sen 2026-12-17 04:5x: the 04:55 run failed on the four palace federation ids (forge-gateway
// deploy/palace-ids.sh): Anthropic Console identifiers kept in a password field, matched by their host. An item is
// accounted as an identifier only when the config lists it under vendorScan.identifiers AND the value it holds has
// that declared shape; the shape is read inside collect and only its name leaves it. A shape alone exempts nothing.
const PALACE = {
  'forge-gateway palace federation rule id': 'anthropic-federation-rule',
  'forge-gateway palace organization id': 'uuid',
  'forge-gateway palace service account id': 'anthropic-service-account',
  'forge-gateway palace federation workspace id': 'anthropic-workspace',
};
const PALACE_VAULT = (shape = (n) => PALACE[n]) => Object.keys(PALACE).map((name) => ({ name, hosts: ['console.anthropic.com'], idShape: shape(name) }));
const ID_CFG = { ...FM_VCFG, vendorScan: { ...FM_VCFG.vendorScan, patterns: [...FM_VCFG.vendorScan.patterns, 'anthropic'], identifiers: PALACE } };

test('forge-models identifiers: listed ids holding their declared shape are accounted, not unlisted', () => {
  const r = fm(fmV({ vaultItems: [...FM_VAULT, ...PALACE_VAULT()] }), {}, ID_CFG);
  assert.match(r.line, /^CHECK forge-models ok · /);
  assert.doesNotMatch(r.line, /vault:forge-gateway palace/);
  assert.deepEqual(r.direct.vaultAccounted.find((a) => /^identifiers, not credentials/.test(a.why))?.count, 4);
});

test('forge-models identifiers: a listed id whose value is not its declared shape still fails (a key filed under an id name)', () => {
  for (const shape of [() => null, () => 'uuid']) {
    const r = fm(fmV({ vaultItems: [...FM_VAULT, ...PALACE_VAULT(shape)] }), {}, ID_CFG);
    assert.match(r.line, /^CHECK forge-models fail · .*reachable but unlisted: vault:forge-gateway palace federation rule id \(not its declared id shape\)/);
    assert.match(r.line, /vault:forge-gateway palace service account id \(not its declared id shape\)/);
  }
  // (xreview r1 #4) a value of no id shape under the org-id name (a non-UUID key) fails
  assert.match(fm(fmV({ vaultItems: [...FM_VAULT, ...PALACE_VAULT(() => null)] }), {}, ID_CFG).line, /vault:forge-gateway palace organization id \(not its declared id shape\)/);
});

test('forge-models identifiers: the accepted residual of a uuid declaration is pinned, and confined to the listed name (xreview r1 #1, Sen 05:2x choice B)', () => {
  // measured 2026-12-17 05:26 (shape names only): the org-id item holds a UUID that is no seat's organization id, so it is
  // declared a plain uuid. A UUID-format key stored under that exact name would pass: written in docs/CHECKS.md.
  assert.match(fm(fmV({ vaultItems: [...FM_VAULT, ...PALACE_VAULT()] }), {}, ID_CFG).line, /^CHECK forge-models ok · /);
  // under any other name the same UUID-shaped value is an unlisted key
  const r = fm(fmV({ vaultItems: [...FM_VAULT, ...PALACE_VAULT(), { name: 'anthropic uuid key', hosts: [], idShape: 'uuid' }] }), {}, ID_CFG);
  assert.match(r.line, /^CHECK forge-models fail · .*vault:anthropic uuid key/);
});

test('forge-models identifiers: an id shape on an item the config does not list exempts nothing', () => {
  const r = fm(fmV({ vaultItems: [...FM_VAULT, { name: 'anthropic org thing', hosts: [], idShape: 'uuid' }] }), {}, ID_CFG);
  assert.match(r.line, /^CHECK forge-models fail · .*reachable but unlisted: vault:anthropic org thing/);
  // and a name listed twice, once with the shape and once without, fails
  const two = [...FM_VAULT, ...PALACE_VAULT(), { name: 'forge-gateway palace organization id', hosts: [], idShape: null }];
  assert.match(fm(fmV({ vaultItems: two }), {}, ID_CFG).line, /vault:forge-gateway palace organization id \(not its declared id shape\)/);
});

test('forge-models identifiers: an unknown shape name in the config is a config error, never an exemption', () => {
  const cfg = { ...ID_CFG, vendorScan: { ...ID_CFG.vendorScan, identifiers: { ...PALACE, 'forge-gateway palace organization id': 'anything' } } };
  const r = fm(fmV({ vaultItems: [...FM_VAULT, ...PALACE_VAULT()] }), {}, cfg);
  assert.match(r.line, /^CHECK forge-models fail · .*config: a vendorScan identifier names an unknown shape/);
  for (const bad of [[], 'x', null]) {
    const c = { ...ID_CFG, vendorScan: { ...ID_CFG.vendorScan, identifiers: bad } };
    assert.match(fm(fmV({ vaultItems: [...FM_VAULT, ...PALACE_VAULT()] }), {}, c).line, /config: a vendorScan identifier names an unknown shape/, JSON.stringify(bad));
  }
  // (xreview r1 #3) a shape value that is not a string: an array, an object (even one that coerces to a shape), a number
  for (const s of [['uuid'], { toString: 'uuid' }, { toString: () => 'uuid' }, 1, true]) {
    const c = { ...ID_CFG, vendorScan: { ...ID_CFG.vendorScan, identifiers: { ...PALACE, 'forge-gateway palace organization id': s } } };
    assert.match(fm(fmV({ vaultItems: [...FM_VAULT] }), {}, c).line, /config: a vendorScan identifier names an unknown shape/, String(JSON.stringify(s)));
  }
});

test('forge-models identifiers: JSON-parsed __proto__ and constructor names exempt only an item of that exact name and shape (xreview r1 #4)', () => {
  const ids = JSON.parse('{"__proto__":"uuid","constructor":"anthropic-workspace"}');
  const cfg = { ...ID_CFG, vendorScan: { ...ID_CFG.vendorScan, identifiers: ids } };
  const keyItems = [{ name: 'anthropic key one', hosts: [], idShape: null }, { name: 'anthropic key two', hosts: [], idShape: 'uuid' }];
  const r = fm(fmV({ vaultItems: [...FM_VAULT, ...keyItems] }), {}, cfg);
  assert.match(r.line, /vault:anthropic key one/);
  assert.match(r.line, /vault:anthropic key two/);
  assert.doesNotMatch(r.line, /config: a vendorScan identifier/);
  // the inherited Object.prototype names are never identifiers when the config does not list them
  const r2 = fm(fmV({ vaultItems: [...FM_VAULT, { name: 'constructor anthropic', hosts: [], idShape: 'uuid' }, { name: 'toString', hosts: ['console.anthropic.com'], idShape: 'uuid' }] }), {}, ID_CFG);
  assert.match(r2.line, /vault:constructor anthropic/);
  assert.match(r2.line, /vault:toString/);
  // (xreview r2 #4) items named exactly __proto__ / constructor: listed, they pass only with their declared shape
  const h = ['console.anthropic.com'];
  const listed = (pShape, cShape) => fm(fmV({ vaultItems: [...FM_VAULT, { name: '__proto__', hosts: h, idShape: pShape }, { name: 'constructor', hosts: h, idShape: cShape }] }), {}, cfg).line;
  assert.doesNotMatch(listed('uuid', 'anthropic-workspace'), /vault:__proto__|vault:constructor/);
  assert.match(listed(null, 'anthropic-workspace'), /vault:__proto__ \(not its declared id shape\)/);
  assert.match(listed('uuid', 'uuid'), /vault:constructor \(not its declared id shape\)/);
  // not listed, the same exact names are unlisted keys whatever their shape
  const r3 = fm(fmV({ vaultItems: [...FM_VAULT, { name: '__proto__', hosts: h, idShape: 'uuid' }, { name: 'constructor', hosts: h, idShape: 'anthropic-workspace' }] }), {}, ID_CFG).line;
  assert.match(r3, /vault:__proto__/);
  assert.match(r3, /vault:constructor/);
  // inherited names as shape VALUES are config errors
  for (const s of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
    const c = { ...ID_CFG, vendorScan: { ...ID_CFG.vendorScan, identifiers: { ...PALACE, 'forge-gateway palace organization id': s } } };
    assert.match(fm(fmV({ vaultItems: [...FM_VAULT] }), {}, c).line, /config: a vendorScan identifier names an unknown shape/, s);
  }
});

test('forge-models identifiers: duplicates of a listed name are accounted only when every one holds the shape (xreview r1 #4)', () => {
  const dup = [...FM_VAULT, ...PALACE_VAULT(), { name: 'forge-gateway palace federation rule id', hosts: [], idShape: 'anthropic-federation-rule' }];
  assert.doesNotMatch(fm(fmV({ vaultItems: dup }), {}, ID_CFG).line, /vault:forge-gateway palace/);
  const bad = [...FM_VAULT, ...PALACE_VAULT(), { name: 'forge-gateway palace federation rule id', hosts: [], idShape: 'anthropic-workspace' }];
  assert.match(fm(fmV({ vaultItems: bad }), {}, ID_CFG).line, /vault:forge-gateway palace federation rule id \(not its declared id shape\)/);
});

test('forge-models identifiers: idShapeOf takes exactly the Console shapes forge-gateway check-env.sh checks', async () => {
  const { idShapeOf } = await import(join(C, 'forge-models.mjs'));
  assert.equal(idShapeOf('fdrl_01PushRuleId0000'), 'anthropic-federation-rule');
  assert.equal(idShapeOf('00000000-0000-4000-8000-000000000000'), 'uuid');
  assert.equal(idShapeOf('svac_01PushAccount000'), 'anthropic-service-account');
  assert.equal(idShapeOf('wrkspc_01PushSpace000'), 'anthropic-workspace');
  for (const v of ['sk-ant-api03-' + 'a'.repeat(40), 'fdrl_short', 'fdrl_' + 'a'.repeat(65), 'fdrl_abc defgh', ' fdrl_01PushRuleId0000', 'fdrl_01PushRuleId0000\n',
    '00000000-0000-4000-8000-00000000000G', '00000000-0000-4000-8000-000000000000x', 'ABCDEF00-0000-4000-8000-000000000000', '', null, undefined, 42, {}])
    assert.equal(idShapeOf(v), null, JSON.stringify(v));
});

test('forge-models identifiers: the real config lists the four palace ids with their documented shapes', async () => {
  const { judge } = await import(join(C, 'forge-models.mjs'));
  const real = JSON.parse(readFileSync(join(C, 'forge-direct.json'), 'utf8'));
  assert.deepEqual(real.vendorScan.identifiers, PALACE);
  const ok = judge(real, fmIn({ vaultItems: PALACE_VAULT() }), FM_NOW);
  assert.ok(!ok.unlisted.some((u) => /palace/.test(u)), `named as unlisted: ${ok.unlisted.join(', ')}`);
  const keys = judge(real, fmIn({ vaultItems: PALACE_VAULT(() => null) }), FM_NOW);
  assert.equal(keys.unlisted.filter((u) => /palace .* \(not its declared id shape\)$/.test(u)).length, 4);
});

test('forge-models identifiers collect: the shape is read from the password and only its name leaves; the value is never printed', async () => {
  const vaultList = [
    { type: 1, name: 'forge-gateway palace organization id', login: { password: '00000000-0000-4000-8000-0000000000ab', uris: [{ uri: 'https://console.anthropic.com/settings' }] } },
    { type: 1, name: 'forge-gateway palace service account id', login: { password: 'PW-SECRET-9-not-an-id', uris: [{ uri: 'https://console.anthropic.com/settings' }] } },
    { type: 1, name: 'anthropic uuid key', login: { password: '11111111-2222-4333-8444-5555555555cd', uris: [] } },
    // (xreview r2 #1) collect trims names: surrounding whitespace is the same name; inner spacing is another name
    { type: 1, name: '  forge-gateway palace organization id \t', login: { password: '00000000-0000-4000-8000-0000000000ab', uris: [{ uri: 'https://console.anthropic.com/' }] } },
    { type: 1, name: 'forge-gateway  palace organization id', login: { password: '00000000-0000-4000-8000-0000000000ab', uris: [{ uri: 'https://console.anthropic.com/' }] } },
  ];
  const vendors = (base) => [{ id: 'assemblyai', label: 'AssemblyAI', provider: 'AssemblyAI', modality: ['stt'], policy: 'vendor-direct', vault: 'assemblyai-api-key', instrument: 'x',
    probe: { url: `${base}/vendor/transcript`, header: 'authorization', scheme: '', expect: 'transcripts', allowEmpty: true } }];
  const scan = { patterns: ['anthropic'], accountedPatterns: {}, accountedNames: {},
    identifiers: { 'forge-gateway palace organization id': 'uuid', 'forge-gateway palace service account id': 'anthropic-service-account' } };
  const r = await fmCollect({ deployments: DEPLOYS, vendors, vaultList, scan });
  assert.doesNotMatch(r.out, /vault:forge-gateway palace organization id/);
  assert.match(r.out, /vault:forge-gateway palace service account id \(not its declared id shape\)/);
  // (xreview r1 #4) a UUID-shaped value under an unlisted name is still a key, through collect too
  assert.match(r.out, /vault:anthropic uuid key/);
  assert.match(r.out, /vault:forge-gateway {2}palace organization id/);
  for (const s of [r.out, r.calls, JSON.stringify(r.direct)]) assert.doesNotMatch(s, /0000000000ab|PW-SECRET-9|5555555555cd/);
});

// ---------- Row 93b5a22b (Sen 2026-12-01): Claude rows on the gateway (provider anthropic, palace #50) are not
// probed (a probe spends the credit); they are accounted to CHECK forge-claude-credits while its result is fresh
// and not failing, and fail as before otherwise. Any other provider with a Claude name still fails (Marketplace).
const H = 3_600_000;
const { judge } = await import(join(C, 'forge-models.mjs'));
const anth = (over = {}, credits = { status: 'ok', at: FM_NOW - 6 * H }) => {
  const base = fmIn();
  return fmIn({
    registry: [...base.registry,
      { name: 'anthropic/claude-opus-5-5', provider: 'anthropic', enabled: true, mode: 'chat', upstream: 'anthropic/claude-opus-5-5' },
      { name: 'anthropic/claude-haiku-5-5', provider: 'anthropic', enabled: true, mode: 'chat', upstream: 'anthropic/claude-haiku-5-5' }],
    gatewayProbes: { ...base.gatewayProbes, 'anthropic/claude-opus-5-5': { ok: false, error: 'not probed: claude' }, 'anthropic/claude-haiku-5-5': { ok: false, error: 'not probed: claude' } },
    creditsCheck: credits, ...over });
};

test('forge-models 93b5a22b: gateway Claude rows with a fresh, passing credit check are accounted, not failed', () => {
  for (const status of ['ok', 'warn']) {
    const v = judge(FM_CFG, anth({}, { status, at: FM_NOW - 6 * H }), FM_NOW);
    assert.equal(v.state, 'ok', `${status}: ${v.fact}`);
    assert.ok(!v.unreachable.some((u) => /anthropic\//.test(u)), v.unreachable.join(', '));
    assert.match(v.fact, new RegExp(`; Claude through the gateway, not probed: anthropic/claude-opus-5-5, anthropic/claude-haiku-5-5 \\(credit watched by CHECK forge-claude-credits, ${status}, its file written 6 h ago\\)`));
  }
});

test('forge-models 93b5a22b: no credit result, a stale one, a failing one or an unreadable one leaves them failed, saying why', () => {
  const cases = [
    [null, /anthropic\/claude-opus-5-5 \(not probed: claude; CHECK forge-claude-credits has no result\)/],
    [{ status: 'ok', at: FM_NOW - 27 * H }, /anthropic\/claude-opus-5-5 \(not probed: claude; CHECK forge-claude-credits result is 27 h old\)/],
    [{ status: 'fail', at: FM_NOW - H }, /anthropic\/claude-opus-5-5 \(not probed: claude; CHECK forge-claude-credits fails\)/],
    [{ status: 'unreadable', at: FM_NOW - H, error: 'malformed' }, /anthropic\/claude-opus-5-5 \(not probed: claude; CHECK forge-claude-credits result is unreadable \(malformed\)\)/],
    [{ status: 'unreadable', at: null, error: 'EACCES' }, /anthropic\/claude-opus-5-5 \(not probed: claude; CHECK forge-claude-credits result is unreadable \(EACCES\)\)/],
    [{ status: 'ok', at: FM_NOW + 2 * 60_000 }, /CHECK forge-claude-credits result is dated in the future/],
    [{ status: 'ok', at: FM_NOW + 2 * H }, /anthropic\/claude-opus-5-5 \(not probed: claude; CHECK forge-claude-credits result is dated in the future\)/],
  ];
  for (const [credits, rx] of cases) {
    const v = judge(FM_CFG, anth({}, credits), FM_NOW);
    assert.equal(v.state, 'fail', JSON.stringify(credits));
    assert.match(v.fact, rx, v.fact);
    assert.doesNotMatch(v.fact, /Claude through the gateway, not probed/);
  }
});

test('forge-models 93b5a22b: a Claude name on any other provider still fails, fresh credits or not', () => {
  const base = anth();
  const v = judge(FM_CFG, { ...base,
    registry: [...base.registry, { name: 'bedrock/claude-opus-5-5', provider: 'bedrock', enabled: true, mode: 'chat', upstream: 'bedrock/anthropic.claude-opus-5-5' }],
    gatewayProbes: { ...base.gatewayProbes, 'bedrock/claude-opus-5-5': { ok: false, error: 'not probed: claude' } } }, FM_NOW);
  assert.equal(v.state, 'fail');
  assert.match(v.fact, /didn't answer: [^;]*bedrock\/claude-opus-5-5 \(not probed: claude\)/);
});

test('forge-models 93b5a22b: an anthropic row that was probed and failed is not hidden by the credit check', () => {
  const base = anth();
  const v = judge(FM_CFG, { ...base, gatewayProbes: { ...base.gatewayProbes, 'anthropic/claude-opus-5-5': { ok: false, error: 'auth' } } }, FM_NOW);
  assert.equal(v.state, 'fail');
  assert.match(v.fact, /anthropic\/claude-opus-5-5 \(auth\)/);
});

test('forge-models 93b5a22b r1 #3: a credit file time up to a minute ahead is clock skew (+30 s ok), beyond it is not (+2 min)', () => {
  assert.equal(judge(FM_CFG, anth({}, { status: 'ok', at: FM_NOW + 30_000 }), FM_NOW).state, 'ok');
  assert.equal(judge(FM_CFG, anth({}, { status: 'ok', at: FM_NOW + 120_000 }), FM_NOW).state, 'fail');
});

// r1 #1/#4: through collect(): the credit line missing, unreadable (no permission, a directory) or malformed reports the
// gateway's Claude row as uncovered with the reason; the run never aborts
for (const [name, setup, rx] of [
  ['missing', () => {}, /anthropic\/claude-opus-5-5 \(not probed: claude; CHECK forge-claude-credits has no result\)/],
  ['no permission', (f) => { writeFileSync(f, 'CHECK forge-claude-credits ok · x · y\n'); chmodSync(f, 0o000); }, /CHECK forge-claude-credits result is unreadable \(EACCES\)/],
  ['a directory', (f) => mkdirSync(f), /CHECK forge-claude-credits result is unreadable \(EISDIR\)/],
  ['under a file, not a directory (stat fails, not with ENOENT)', (f) => { const p = join(f, '..'); rmSync(p, { recursive: true }); writeFileSync(p, ''); }, /CHECK forge-claude-credits result is unreadable \(ENOTDIR\)/],
  ['malformed', (f) => writeFileSync(f, 'CHECK forge-claude-credits maybe · x\n'), /CHECK forge-claude-credits result is unreadable \(malformed\)/],
  ['gone between the stat and the read (#121 r2)', (f, env) => { writeFileSync(f, 'CHECK forge-claude-credits ok · x · y\n'); env.CHECK_FM_CREDITS_GONE_AFTER_STAT = '1'; },
    /anthropic\/claude-opus-5-5 \(not probed: claude; CHECK forge-claude-credits has no result\)/],
  ['fresh and ok', (f) => { writeFileSync(f, 'CHECK forge-claude-credits ok · x · y\n'); utimesSync(f, FM_NOW / 1000 - 60, FM_NOW / 1000 - 60); }, null],
]) {
  test(`forge-models 93b5a22b collect: credit line ${name}`, { skip: name === 'no permission' && process.getuid?.() === 0 }, async () => {
    const extraEnv = {};
    const r = await fmCollect({ deployments: DEPLOYS, anthRow: true, extraEnv, credits: (d) => {
      const dir = join(d, '.local/state/checks'); mkdirSync(dir, { recursive: true });
      setup(join(dir, 'forge-claude-credits.line'), extraEnv);
    } });
    assert.match(r.out, /^(ok|warn|fail)\t\d+ listed /, r.out);   // the judged line (status, tab, fact): the run did not abort
    if (rx) assert.match(r.out, rx, r.out);
    else {
      assert.doesNotMatch(r.out, /didn't answer: [^;]*anthropic\//, r.out);
      assert.match(r.out, /Claude through the gateway, not probed: anthropic\/claude-opus-5-5 \(credit watched by CHECK forge-claude-credits, ok, its file written 0 h ago\)/, r.out);
    }
  });
}

// ---------- Sen 2026-12-22 05:1x: the 04:55 run failed on two new seat-picker ids (claude-opus-5-6, claude-sonnet-5-6)
// and on the per-consumer b60 keys the fg#89 switch (2026-12-21) put in the vault as "llama-server b60 key: <consumer>".
// The real config lists both ids and accounts that name prefix; a vendor key that merely mentions llama still fails.
test('forge-models: the real config lists the 5.6 seat ids and accounts the per-consumer b60 keys, nothing wider', async () => {
  const { judge } = await import(join(C, 'forge-models.mjs'));
  const real = JSON.parse(readFileSync(join(C, 'forge-direct.json'), 'utf8'));
  const ids = real.claude.map((c) => c.id);
  for (const id of ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-opus-5-5', 'claude-sonnet-5-5']) assert.ok(ids.includes(id), `${id} not listed`);
  assert.equal(new Set(ids).size, ids.length, 'a claude id is listed twice');
  const b60 = ['dreamteam-embed', 'familiar-sleep-now', 'forge-litellm', 'gnome-speaks'].map((c) => ({ name: `llama-server b60 key: ${c}`, hosts: [] }));
  const other = [{ name: 'llama api key openrouter', hosts: [] }, { name: 'x llama-server b60 key: gnome-speaks', hosts: [] }];
  const v = judge(real, fmIn({ vaultItems: [...b60, ...other] }), FM_NOW);
  assert.ok(!v.unlisted.some((u) => /^vault:llama-server b60 key: /.test(u)), `named as unlisted: ${v.unlisted.join(', ')}`);
  assert.ok(v.unlisted.includes('vault:llama api key openrouter'), v.unlisted.join(', '));
  assert.ok(v.unlisted.includes('vault:x llama-server b60 key: gnome-speaks'), v.unlisted.join(', '));
  assert.ok(!v.unread.some((u) => /vault/.test(u)), `the scan did not run: ${v.unread.join(', ')}`);
  const cat = judge(real, fmIn({ claudeCatalog: ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-opus-5-5'] }), FM_NOW);
  assert.ok(!cat.unlisted.some((u) => /^claude:/.test(u)), `named as unlisted: ${cat.unlisted.join(', ')}`);
});
