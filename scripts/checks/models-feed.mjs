// models-feed: one feed of every model the fleet can reach, for the plan's Forge (Flow 688e7ec2; Sen 09:3x, JP #5490).
// Every 10 min (teamclaude-models-feed.timer) it joins four sources into data/forge/models.json (forge.models/v1),
// which plan-feed-sync carries to the plan's host with the rest of data/forge/:
//   - the gateway registry: `forge route show --json` (argv, 10 s): every gateway model, its host and VRAM total
//   - the host feed: data/forge/hosts/*.json (forge.host/v1, realmwatch's poller): live state and VRAM in use
//   - direct.json (forge.direct/v1, the nightly CHECK forge-models): models reached outside the gateway
//   - a week of `forge spend --since <6 days ago> --json` (argv, 60 s): calls and tokens per gateway model
// One row per model: name, label, provider, purpose, host, card, VRAM, endpoint, auth, health, week, cost.
// What stays out: every free text of every input (xreview r1 #1): only validated names and fixed vocabularies are copied.
// A source that cannot be read, and every report, row or measure it rejects, is counted in errors[] (fixed text and
// counts, never an input's words), the CHECK warns, and the rest still builds; the feed is never left half-written.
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
const SKEW_MS = 60_000;                       // a time more than a minute ahead is a clock problem, never "fresh"
// NO FREE TEXT FROM ANY INPUT REACHES models.json (xreview r1 #1). Every string copied out is either a validated
// identifier (name(): a model or host name) or a word from one of the fixed vocabularies below, else a fixed fallback.
// The maps have no prototype and are read through pick(), so a value such as "constructor" finds nothing.
const dict = (o) => Object.freeze(Object.assign(Object.create(null), o));
const pick = (map, k) => (typeof k === 'string' && Object.hasOwn(map, k) ? map[k] : undefined);
// The cards on record (fixed words, never read from a note): a host with none here is null, never a guess.
export const CARDS = dict({ katana: 'RTX 2080 Ti', 'familiar-b60': 'Intel Arc Pro B60' });
const PROVIDERS = dict({ azure: 'Azure AI Foundry', azure_ai: 'Azure AI Foundry', bedrock: 'AWS Bedrock', vertex_ai: 'Google Vertex',
  nebius: 'Nebius', anthropic: 'Anthropic', openai: 'OpenAI', local: 'local',
  // direct.json's own provider words (forge-models), as written there
  AssemblyAI: 'AssemblyAI', Anthropic: 'Anthropic', 'Azure AI Foundry': 'Azure AI Foundry', 'Azure Speech': 'Azure Speech',
  Featherless: 'Featherless', Google: 'Google', IBM: 'IBM', NVIDIA: 'NVIDIA', fal: 'fal' });
// a direct row with no provider names it by its route
const ROUTE_PROVIDERS = dict({ teamclaude: 'Anthropic', 'foundry-direct': 'Azure AI Foundry', 'azure-speech': 'Azure Speech' });
const PURPOSES = dict({ chat: 'chat', embedding: 'embedding', responses: 'chat (responses API)', tts: 'text to speech',
  asr: 'speech to text', stt: 'speech to text', wake: 'wake word', image: 'image', llm: 'chat', audio: 'audio' });
const RUNTIMES = new Set(['llama-server', 'llama.cpp', 'ollama', 'wyoming', 'http', 'vllm']);
const HOST_STATES = new Set(['idle', 'loaded', 'busy', 'serving', 'starting', 'down', 'error', 'offline']);
const DISABLED = dict({ 'no-published-price': 'no published price', other: 'other' });
const BILLING = dict({ local: 'local', 'first-party': 'paid' });
const NAME = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,79}$/;
const name = (s) => (typeof s === 'string' && NAME.test(s) ? s : null);
const ms = (s) => { const t = typeof s === 'string' ? Date.parse(s) : NaN; return Number.isFinite(t) ? t : null; };
const runtime = (k) => (typeof k === 'string' && RUNTIMES.has(k) ? { runtime: k } : {});
const measure = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const realDay = (s) => {
  if (typeof s !== 'string' || !DAY.test(s)) return false;
  const t = Date.parse(`${s}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s;
};
// [input, output], two finite numbers >= 0; anything else is no price
const price = (p) => (Array.isArray(p) && p.length === 2 && p.every(measure) ? { price_usd_per_mtok: { input: p[0], output: p[1] } } : {});
const directReason = (e) => (e === null || e === undefined ? undefined
  : e === 'vault locked' || e === 'not read' ? e : typeof e === 'string' && /^not probed\b/.test(e) ? 'not probed' : 'error');
const tierCost = (t) => (t === 'local' ? 'local' : t === 'seat' ? 'seat' : t === 'free credits' ? 'free'
  : typeof t === 'string' && /^credit\b/.test(t) ? 'credit' : typeof t === 'string' && /^trial\b/.test(t) ? 'trial' : 'unknown');
const isReport = (h) => !!h && typeof h === 'object' && !Array.isArray(h) && h.schema === 'forge.host/v1' && ms(h.ts) !== null;
const reportStale = (h, now) => { const at = ms(h.ts); return now - at > HOST_STALE_MS || at - now > SKEW_MS; };

export function weekSince(now) {
  return new Date(now - 6 * 86400_000).toISOString().slice(0, 10);
}

function hostHealth(h, now) {
  if (!h) return { state: 'no report', source: 'host feed', at: null };
  const at = ms(h.ts);
  const state = typeof h.state === 'string' && HOST_STATES.has(h.state) ? h.state : 'unknown';
  if (reportStale(h, now)) return { state: 'stale', last: state, source: 'host feed', at: new Date(at).toISOString() };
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
  // rows are distinct by (route, name, host): a later row whose name is taken is name@host (name@route with no host);
  // if that is taken too it is dropped and counted (r1 #5)
  const taken = new Set();
  let dropped = 0;
  const add = (r) => {
    if (!taken.has(r.name)) { taken.add(r.name); models.push(r); return; }
    const alt = `${r.name}@${r.host ?? r.route}`;
    if (!taken.has(alt)) { taken.add(alt); models.push({ ...r, name: alt }); return; }
    dropped++;
  };

  // the host feed: validated reports only; the rest are counted (r1 #2)
  const hostsOk = !!inp.hosts && typeof inp.hosts === 'object' && !Array.isArray(inp.hosts);
  let unreadable = Number.isInteger(inp.hostsBad) && inp.hostsBad > 0 ? inp.hostsBad : 0;
  const reports = new Map();
  if (hostsOk) for (const [k, h] of Object.entries(inp.hosts)) { if (isReport(h)) reports.set(k, h); else unreadable++; }
  if (!hostsOk) errors.push('host feed unreadable');
  else if (reports.size === 0 && unreadable === 0) errors.push('host feed empty');
  if (unreadable) errors.push(`host feed: ${unreadable} report(s) unreadable`);
  const stale = [...reports.values()].filter((h) => reportStale(h, now)).length;
  if (stale) errors.push(`host feed: ${stale} stale report(s)`);
  // which reports name which gateway model; two for one name is a conflict, never a pick (r1 #5)
  const byGateway = new Map();
  for (const h of reports.values()) {
    const g = name(h.endpoint?.litellm_model);
    if (g) byGateway.set(g, [...(byGateway.get(g) || []), h]);
  }
  const used = new Set();
  let conflicting = 0;
  for (const list of byGateway.values()) if (list.length > 1) { conflicting += list.length; for (const h of list) used.add(h); }
  if (conflicting) errors.push(`host feed: ${conflicting} conflicting report(s)`);

  // a week of spend (r1 #4): real days in [since, today], finite measures >= 0; the rest counted
  const spendOk = inp.spend?.ok === true && Array.isArray(inp.spend.rows);
  const week = new Map();
  if (spendOk) {
    const since = weekSince(now);
    const today = new Date(now).toISOString().slice(0, 10);
    let rejected = 0;
    for (const r of inp.spend.rows) {
      const ok = !!r && typeof r === 'object' && realDay(r.day) && r.day >= since && r.day <= today && name(r.model)
        && measure(r.requests) && measure(r.tokens_in) && measure(r.tokens_out) && measure(r.spend_usd);
      if (!ok) { rejected++; continue; }
      const w = week.get(r.model) || { calls: 0, tokens: 0, usd: 0 };
      w.calls += r.requests; w.tokens += r.tokens_in + r.tokens_out; w.usd += r.spend_usd;
      week.set(r.model, w);
    }
    if (rejected) errors.push(`spend: ${rejected} row(s) rejected`);
  } else errors.push('spend unreadable');

  const at = new Date(now).toISOString();
  if (inp.route?.ok && Array.isArray(inp.route.models)) {
    const rows = inp.route.models.filter((m) => name(m?.name));
    const isLocal = (m) => m.billing_class === 'local' || m.provider === 'local';
    const localOnHost = new Map();
    for (const m of rows) { const hn = name(m.host?.name); if (isLocal(m) && hn) localOnHost.set(hn, (localOnHost.get(hn) || 0) + 1); }
    let noBool = 0, unknownBilling = 0, noReport = 0;
    for (const m of rows) {
      const n = m.name;
      const local = isLocal(m);
      const hn = name(m.host?.name);
      // the report for a local gateway model: the one report that names it; else, only when the host's report names no
      // gateway model and this is the one local gateway model on that host, the host's report (r1 #5)
      const named = byGateway.get(n) || [];
      let h = null;
      if (local && named.length === 1) h = named[0];
      else if (local && named.length === 0 && hn && reports.has(hn)) {
        const c = reports.get(hn);
        if ((c.endpoint?.litellm_model ?? null) === null && localOnHost.get(hn) === 1) h = c;
      }
      if (h) used.add(h);
      let health;
      if (m.enabled === false) {
        const reason = m.disabled_reason === undefined || m.disabled_reason === null ? undefined : pick(DISABLED, m.disabled_reason) ?? 'other';
        health = { state: 'disabled', ...(reason ? { reason } : {}), source: 'gateway registry', at };
      } else if (m.enabled !== true) { noBool++; health = { state: 'unknown', source: 'gateway registry', at }; }
      else if (!local) health = { state: 'enabled', source: 'gateway registry', at };
      else if (named.length > 1) health = { state: 'conflict', source: 'host feed', at: null };
      else { health = hostHealth(h, now); if (!h) noReport++; }
      const cost = pick(BILLING, m.billing_class) ?? 'unknown';
      if (cost === 'unknown') unknownBilling++;
      const w = week.get(n);
      add({
        name: n, label: n, route: 'gateway', provider: pick(PROVIDERS, m.provider) ?? 'other',
        purpose: m.mode === null || m.mode === undefined ? 'chat' : pick(PURPOSES, m.mode) ?? 'other',
        host: hn, card: hn ? pick(CARDS, hn) ?? null : null,
        vram_mib: local ? vram(m.host?.vram_total_mib, h) : null,
        endpoint: { via: 'gateway', model: n, ...runtime(m.host?.kind) },
        auth: 'gateway key', health,
        // unreadable spend is unknown, never a measured zero (r1 #4)
        week: !spendOk ? null : cost === 'local' ? { calls: w?.calls ?? 0, tokens: w?.tokens ?? 0 }
          : { calls: w?.calls ?? 0, tokens: w?.tokens ?? 0, usd: Math.round((w?.usd ?? 0) * 100) / 100 },
        cost, ...price(m.price_usd_per_mtok),
      });
    }
    if (noBool) errors.push(`gateway registry: ${noBool} row(s) with no boolean enabled`);
    if (unknownBilling) errors.push(`gateway registry: ${unknownBilling} unknown billing class(es)`);
    if (noReport) errors.push(`host feed: no report for ${noReport} gateway model(s)`);
  } else errors.push('gateway registry unreadable');

  // the host feed's own models (speech, and anything the gateway does not route)
  for (const h of reports.values()) {
    if (used.has(h)) continue;
    const m0 = name(h.model);
    if (!m0) continue;
    const hn = name(h.host);
    add({
      name: m0, label: m0, route: 'local', provider: 'local', purpose: pick(PURPOSES, h.role) ?? pick(PURPOSES, h.kind) ?? 'other',
      host: hn, card: hn ? pick(CARDS, hn) ?? null : null, vram_mib: vram(null, h),
      endpoint: { via: 'host', ...runtime(h.endpoint?.kind) },
      auth: 'none (LAN)', health: hostHealth(h, now), week: null, cost: 'local',
    });
  }

  // direct.json (r1 #3): a stale or future document makes every row stale; so does a row checked long ago, never, or ahead
  const d = inp.direct;
  if (d?.schema === 'forge.direct/v1' && Array.isArray(d.models)) {
    const dts = ms(d.ts);
    const docOld = dts === null || now - dts > DIRECT_STALE_MS;
    const docAhead = dts !== null && dts - now > SKEW_MS;
    if (docOld) errors.push('direct.json stale (over 36 h)');
    if (docAhead) errors.push('direct.json dated in the future');
    let staleRows = 0;
    for (const m of d.models) {
      const n = name(m?.name);
      if (!n) continue;
      const local = m.route === 'local' || m.tier === 'local';
      const checked = ms(m.checked);
      const rowStale = docOld || docAhead || checked === null || now - checked > DIRECT_STALE_MS || checked - now > SKEW_MS;
      if (rowStale) staleRows++;
      const last = m.reachable === true ? 'reachable' : 'unreachable';
      const reason = m.reachable === true ? undefined : directReason(m.error);
      const health = { state: rowStale ? 'stale' : last, ...(rowStale ? { last } : {}), ...(reason ? { reason } : {}),
        source: 'nightly check', at: checked === null ? null : new Date(checked).toISOString() };
      const hn = name(m.host);
      add({
        name: n, label: n, route: local ? 'local' : 'vendor',
        provider: local ? 'local' : pick(PROVIDERS, m.provider) ?? (m.provider == null ? pick(ROUTE_PROVIDERS, m.route) : undefined) ?? 'other',
        purpose: pick(PURPOSES, m.kind) ?? 'other', host: hn, card: hn ? pick(CARDS, hn) ?? null : null, vram_mib: null,
        endpoint: { via: local ? 'host' : 'vendor' },
        // the kind of auth, never a vault item's name (one names an account's address)
        auth: local ? 'none (LAN)' : m.tier === 'seat' ? 'teamclaude seat' : m.auth === 'entra' ? 'Entra token' : m.vault ? 'vault key' : 'unknown',
        health, week: null, cost: local ? 'local' : tierCost(m.tier),
      });
    }
    if (staleRows) errors.push(`direct.json: ${staleRows} stale row(s)`);
  } else errors.push('direct.json unreadable');

  if (dropped) errors.push(`models: ${dropped} duplicate row(s) dropped`);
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

// hostsBad counts the host files that could not be read as a JSON object (unreadable, a link, over CAP, malformed, not
// an object, a name that is not a host name); build() counts the wrong-schema ones on top (r1 #2)
export function collect(now) {
  let hosts = null;
  let hostsBad = 0;
  try {
    const files = readdirSync(join(PLAN, 'hosts'));
    hosts = {};
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      const k = f.slice(0, -5);
      const doc = name(k) ? readJson(join(PLAN, 'hosts', f)) : null;
      if (doc && typeof doc === 'object' && !Array.isArray(doc)) hosts[k] = doc; else hostsBad++;
    }
  } catch { hosts = null; hostsBad = 0; }
  return {
    route: forgeJson(['route', 'show', '--json'], 10_000),
    hosts,
    hostsBad,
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
