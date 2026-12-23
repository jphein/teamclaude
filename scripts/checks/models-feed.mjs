// models-feed: one feed of every model the fleet can reach, for the plan's Forge (Flow 688e7ec2; Sen 09:3x, JP #5490).
// Every 10 min (teamclaude-models-feed.timer) it joins four sources into data/forge/models.json (forge.models/v1),
// which plan-feed-sync carries to the plan's host with the rest of data/forge/:
//   - the gateway registry: `forge route show --json` (argv, 10 s): every gateway model, its host and VRAM total
//   - the host feed: data/forge/hosts/*.json (forge.host/v1, realmwatch's poller): live state and VRAM in use
//   - direct.json (forge.direct/v1, the nightly CHECK forge-models): models reached outside the gateway
//   - a week of `forge spend --since <6 days ago> --json` (argv, 60 s): calls and tokens per gateway model
// One row per model: name, label, provider, purpose, host, card, VRAM, endpoint, auth, health, week, cost.
// What stays out, as on the plan's own page: addresses, registry notes, key values (auth names a kind or a vault item).
// A source that cannot be read is named in errors[] and the rest still builds; the feed is never left half-written.
// Inputs (tests): MODELS_FEED_INPUTS=<json {route, hosts, direct, spend}> replaces collect(); MODELS_FEED_PLAN (the
// plan data/forge dir), MODELS_FEED_NOW_MS, MODELS_FEED_HOME.
import { readFileSync, readdirSync, lstatSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { publish } from './forge-models.mjs';

const HOME = process.env.MODELS_FEED_HOME || homedir();
const PLAN = process.env.MODELS_FEED_PLAN || join(HOME, 'srv/plan.realm.watch/data/forge');
const FORGE = join(HOME, '.local/bin/forge');
const CAP = 1024 * 1024;
const HOST_STALE_MS = 15 * 60_000;            // the host feed is written every 5 min
const DIRECT_STALE_MS = 36 * 3600_000;        // direct.json is nightly
// The cards on record (fixed words, never read from a note): a host with none here is null, never a guess.
export const CARDS = Object.freeze({ katana: 'RTX 2080 Ti', 'familiar-b60': 'Intel Arc Pro B60' });
const PROVIDERS = { azure: 'Azure AI Foundry', azure_ai: 'Azure AI Foundry', bedrock: 'AWS Bedrock', vertex_ai: 'Google Vertex',
  nebius: 'Nebius', anthropic: 'Anthropic', openai: 'OpenAI', local: 'local' };
const PURPOSES = { chat: 'chat', embedding: 'embedding', responses: 'chat (responses API)', tts: 'text to speech',
  asr: 'speech to text', stt: 'speech to text', wake: 'wake word', image: 'image', llm: 'chat' };
const NAME = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,79}$/;
const WORD = /^[A-Za-z0-9][A-Za-z0-9 ._:()$/+-]{0,79}$/;
const word = (s) => (typeof s === 'string' && WORD.test(s) ? s : null);
const name = (s) => (typeof s === 'string' && NAME.test(s) ? s : null);
const ms = (s) => { const t = typeof s === 'string' ? Date.parse(s) : NaN; return Number.isFinite(t) ? t : null; };

export function weekSince(now) {
  return new Date(now - 6 * 86400_000).toISOString().slice(0, 10);
}

function hostHealth(h, now) {
  const at = ms(h?.ts);
  if (!h || at === null) return { state: 'no report', source: 'host feed', at: null };
  const state = word(h.state) || 'unknown';
  if (now - at > HOST_STALE_MS || at - now > 60_000) return { state: 'stale', last: state, source: 'host feed', at: new Date(at).toISOString() };
  return { state, source: 'host feed', at: new Date(at).toISOString() };
}

function vram(total, h) {
  const used = Number.isFinite(h?.vram_mib?.used) ? h.vram_mib.used : null;
  const t = Number.isFinite(total) ? total : Number.isFinite(h?.vram_mib?.total) ? h.vram_mib.total : null;
  return t === null && used === null ? null : { total: t, used };
}

export function build(inp, now) {
  const errors = [];
  const models = [];
  const seen = new Set();
  const add = (r) => { if (r.name && !seen.has(r.name)) { seen.add(r.name); models.push(r); } };
  const hosts = inp.hosts && typeof inp.hosts === 'object' ? inp.hosts : {};
  if (!inp.hosts) errors.push('host feed unreadable');
  // which host file reports which gateway model
  const byGateway = {};
  for (const h of Object.values(hosts)) { const g = name(h?.endpoint?.litellm_model); if (g) byGateway[g] = h; }
  const used = new Set();

  const week = {};
  if (inp.spend?.ok && Array.isArray(inp.spend.rows)) {
    const since = weekSince(now);
    for (const r of inp.spend.rows) {
      if (typeof r?.day !== 'string' || r.day < since || !name(r.model)) continue;
      const w = (week[r.model] ||= { calls: 0, tokens: 0, usd: 0 });
      w.calls += Number(r.requests) || 0;
      w.tokens += (Number(r.tokens_in) || 0) + (Number(r.tokens_out) || 0);
      w.usd += Number(r.spend_usd) || 0;
    }
  } else errors.push('spend unreadable');

  const at = new Date(now).toISOString();
  if (inp.route?.ok && Array.isArray(inp.route.models)) {
    for (const m of inp.route.models) {
      const n = name(m?.name);
      if (!n) continue;
      const local = m.billing_class === 'local' || m.provider === 'local';
      const hn = name(m.host?.name);
      const h = byGateway[n] || (hn ? hosts[hn] : undefined);
      if (h) used.add(h);
      const w = week[n];
      const health = !m.enabled
        ? { state: 'disabled', ...(word(m.disabled_reason) ? { reason: m.disabled_reason } : {}), source: 'gateway registry', at }
        : local ? hostHealth(h, now) : { state: 'enabled', source: 'gateway registry', at };
      add({
        name: n, label: n, route: 'gateway', provider: PROVIDERS[m.provider] || word(m.provider),
        purpose: PURPOSES[m.mode || 'chat'] || word(m.mode), host: hn, card: hn ? CARDS[hn] ?? null : null,
        vram_mib: local ? vram(m.host?.vram_total_mib, h) : null,
        endpoint: { via: 'gateway', model: n, ...(word(m.host?.kind) ? { runtime: m.host.kind } : {}) },
        auth: 'gateway key', health,
        week: local ? { calls: w?.calls ?? 0, tokens: w?.tokens ?? 0 } : { calls: w?.calls ?? 0, tokens: w?.tokens ?? 0, usd: Math.round((w?.usd ?? 0) * 100) / 100 },
        cost: local ? 'local' : 'paid',
        ...(m.price_usd_per_mtok && Number.isFinite(m.price_usd_per_mtok.input) ? { price_usd_per_mtok: { input: m.price_usd_per_mtok.input, output: m.price_usd_per_mtok.output } } : {}),
      });
    }
  } else errors.push('gateway registry unreadable');

  // the host feed's own models (speech, and anything the gateway does not route)
  for (const h of Object.values(hosts)) {
    if (used.has(h) || h?.schema !== 'forge.host/v1') continue;
    const m0 = name(h.model);
    if (!m0) continue;
    const hn = name(h.host);
    const n = seen.has(m0) && hn ? `${m0}@${hn}` : m0;   // one model served on two hosts is one row per host
    add({
      name: n, label: m0, route: 'local', provider: 'local', purpose: PURPOSES[h.role] || PURPOSES[h.kind] || word(h.kind),
      host: hn, card: hn ? CARDS[hn] ?? null : null, vram_mib: vram(null, h),
      endpoint: { via: 'host', ...(word(h.endpoint?.kind) ? { runtime: h.endpoint.kind } : {}) },
      auth: 'none (LAN)', health: hostHealth(h, now), week: null, cost: 'local',
    });
  }

  const d = inp.direct;
  if (d?.schema === 'forge.direct/v1' && Array.isArray(d.models)) {
    const dts = ms(d.ts);
    if (dts === null || now - dts > DIRECT_STALE_MS) errors.push('direct.json stale (over 36 h)');
    for (const m of d.models) {
      const n = name(m?.name);
      if (!n) continue;
      const local = m.route === 'local' || m.tier === 'local';
      const checked = ms(m.checked);
      const health = { state: m.reachable === true ? 'reachable' : 'unreachable', ...(m.reachable !== true && word(m.error) ? { reason: m.error } : {}),
        source: 'nightly check', at: checked === null ? null : new Date(checked).toISOString() };
      const hn = name(m.host);
      add({
        name: n, label: word(m.label) || n, route: local ? 'local' : 'vendor', provider: local ? 'local' : word(m.provider),
        purpose: PURPOSES[m.kind] || word(m.kind), host: hn, card: hn ? CARDS[hn] ?? null : null, vram_mib: null,
        endpoint: { via: local ? 'host' : 'vendor' },
        // the kind of auth, never a vault item's name (one names an account's address)
        auth: local ? 'none (LAN)' : m.tier === 'seat' ? 'teamclaude seat' : m.auth === 'entra' ? 'Entra token' : m.vault ? 'vault key' : 'unknown',
        health, week: null,
        cost: local ? 'local' : m.tier === 'seat' ? 'seat' : /^credit/i.test(m.tier || '') ? 'credit' : /free/i.test(m.tier || '') ? 'free'
          : /^trial/i.test(m.tier || '') ? 'trial' : 'paid',
      });
    }
  } else errors.push('direct.json unreadable');

  return { schema: 'forge.models/v1', ts: at, poller: 'teamclaude-models-feed', models, errors };
}

function readJson(p) {   // a regular file (never followed through a link), at most CAP bytes; else null
  try {
    const st = lstatSync(p);
    if (!st.isFile() || st.size > CAP) return null;
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch { return null; }
}

function forgeJson(args, timeout) {
  const r = spawnSync(FORGE, args, { encoding: 'utf8', timeout, maxBuffer: 8 * CAP, env: { PATH: '/usr/bin:/bin', HOME } });
  if (r.status !== 0) return null;
  try { return JSON.parse(r.stdout); } catch { return null; }
}

export function collect(now) {
  let hosts = null;
  try {
    hosts = {};
    for (const f of readdirSync(join(PLAN, 'hosts'))) {
      if (!f.endsWith('.json')) continue;
      const doc = readJson(join(PLAN, 'hosts', f));
      if (doc) hosts[f.slice(0, -5)] = doc;
    }
  } catch { hosts = null; }
  return {
    route: forgeJson(['route', 'show', '--json'], 10_000),
    hosts,
    direct: readJson(join(PLAN, 'direct.json')),
    spend: forgeJson(['spend', '--since', weekSince(now), '--json'], 60_000),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const now = Number(process.env.MODELS_FEED_NOW_MS) || Date.now();
  let inp;
  try { inp = process.env.MODELS_FEED_INPUTS ? JSON.parse(readFileSync(process.env.MODELS_FEED_INPUTS, 'utf8')) : collect(now); }
  catch { process.stdout.write('fail\tcould not read its inputs\n'); process.exit(1); }
  const doc = build(inp, now);
  const count = (r) => doc.models.filter((m) => m.route === r).length;
  try { publish(doc, join(PLAN, 'models.json'), HOME); }
  catch (e) { process.stdout.write(`fail\tmodels.json not written (${['EPATH', 'ENOENT', 'EACCES', 'EEXIST'].includes(e?.code) ? e.code : 'error'})\n`); process.exit(1); }
  const bySource = (s) => doc.models.filter((m) => m.route !== 'gateway' && m.health.source === s).length;
  const line = `${doc.models.length} models (${count('gateway')} gateway, ${bySource('host feed')} host feed, ${bySource('nightly check')} direct)`;
  process.stdout.write(`${doc.errors.length ? 'warn' : 'ok'}\t${line}${doc.errors.length ? `; ${doc.errors.join('; ')}` : ''}\n`);
}
