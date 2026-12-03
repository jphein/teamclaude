#!/usr/bin/env node
// usage-sample: one sample of the pool's usage into the usage ledger, every 5 minutes (docs/CHECKS.md).
// JP 2026-12-02 16:5x: "we should be logging all tokens at all times ... to answer questions about if our
// efforts are working and where". The proxy keeps its counters in memory only and its quota readings are
// logged nowhere, so this is the history.
//
// One JSONL file per local day in $LEDGER_DIR (default the plan's data/usage-ledger). Every line has `t`:
//   sample  each run: live_seats, the pool buckets, per seat its buckets + cumulative tokens, per client host
//           its cumulative tokens, the session totals, and per session its tokens when the proxy runs with
//           proxy.sessionDetail. ok:false with `error` when the proxy does not answer, so a gap is visible.
//   event   each proxy event (429s, near-limit, switches, ...) not written before, as the proxy stated it.
//   wall    live_seats reaching 0 (state start) and leaving 0 (state end).
//   spend   hourly: the forge gateway's (LiteLLM) spend per key alias, model and local day, today and
//           yesterday, from its spend log. Aliases only, never a key.
// Counters are cumulative since the proxy started (proxy.startedAt): a reader takes differences between
// samples and starts again where startedAt changes.
//
// Inputs (tests): LEDGER_DIR, LEDGER_STATE, LEDGER_PROXY (base URL), LEDGER_NOW_MS, LEDGER_SPEND_CMD
// (a shell command reading SQL on stdin; "off" skips spend), LEDGER_SPEND_EVERY_MS.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { get as httpGet } from 'node:http';

const HOME = homedir();
const DIR = process.env.LEDGER_DIR || join(HOME, 'Projects/plan.realm.watch/data/usage-ledger');
const STATE = process.env.LEDGER_STATE || join(HOME, '.local/state/teamclaude-ledger/state.json');
const PROXY = process.env.LEDGER_PROXY || 'http://127.0.0.1:3456';
const NOW = Number(process.env.LEDGER_NOW_MS || Date.now());
const SPEND_EVERY = Number(process.env.LEDGER_SPEND_EVERY_MS || 3600000);
const SPEND_CMD = process.env.LEDGER_SPEND_CMD
  || `timeout 90 ssh -o BatchMode=yes -o ConnectTimeout=8 ubox0 "docker exec -i forge-db-1 sh -c 'psql -X -q -v ON_ERROR_STOP=1 -U \\"\\$POSTGRES_USER\\" -d \\"\\\${POSTGRES_DB:-\\$POSTGRES_USER}\\" -At -F \\"|\\"'"`;

// the local calendar day (the process TZ), as the file name
export function localDay(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// node:http, not fetch: fetch always sends sec-fetch-mode, and the proxy answers a browser-shaped
// request without a key with 401 (measured 2026-12-02: curl 200, fetch 401 on the same URL)
function get(path) {
  return new Promise((resolve, reject) => {
    const req = httpGet(PROXY + path, { timeout: 15000 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error(`${path} answered ${res.statusCode}`));
        try { resolve(JSON.parse(body)); } catch { reject(new Error(`${path} answered with no JSON`)); }
      });
    });
    req.on('timeout', () => req.destroy(new Error(`${path} timed out`)));
    req.on('error', reject);
  });
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const bucket = (b) => (b ? { u: num(b.utilization), rem: num(b.remaining), resetAt: num(b.resetAt ?? b.nextResetAt) } : null);
const BUCKETS = ['fiveHour', 'weeklyShared', 'weeklySonnet', 'weeklyFable'];

// the sample from the three readings; pure, so the tests feed it fixtures
export function buildSample(quota, status, at) {
  const agg = {};
  for (const k of BUCKETS) {
    const b = quota.aggregate?.[k];
    if (b) agg[k] = { ...bucket(b), ...(num(b.servableRemaining) !== null ? { servable: b.servableRemaining } : {}) };
  }
  const usageBy = new Map((status.accounts || []).map((a) => [a.name, a]));
  const seats = (quota.accounts || []).map((q) => {
    const s = usageBy.get(q.name) || {};
    const u = s.usage || {};
    const b = {};
    for (const k of BUCKETS) if (q.buckets?.[k]) b[k] = bucket(q.buckets[k]);
    return {
      name: q.name, status: q.status ?? s.status ?? null, disabled: !!q.disabled, unavailable: s.unavailable ?? null,
      inFlight: num(s.inFlight), sessions: num(s.sessions), b,
      tok: { in: num(u.totalInputTokens), out: num(u.totalOutputTokens), cr: num(u.totalCacheReadTokens),
        cc: num(u.totalCacheCreationTokens), req: num(u.totalRequests) },
    };
  });
  const clients = Object.entries(status.clients || {}).map(([name, c]) => ({
    name, req: num(c.requests), in: num(c.inputTokens), out: num(c.outputTokens),
  }));
  const t = status.sessions?.tokens || {};
  const sessions = {
    known: num(status.sessions?.known), active: num(status.sessions?.active),
    tok: { in: num(t.input), out: num(t.output), cr: num(t.cacheRead), cc: num(t.cacheCreation),
      reports: num(t.reports), ctx: num(t.activeContext) },
  };
  const items = Array.isArray(status.sessions?.items)
    ? status.sessions.items.map((i) => ({ id: i.id, session: i.session ?? null, client: i.client ?? null,
      active: !!i.active, req: num(i.requests), pins: i.pins || {}, dims: i.dimensions || null, tok: i.tokens || {} }))
    : null;
  return {
    t: 'sample', v: 1, at: new Date(at).toISOString(), ok: true,
    proxy: { version: status.server?.version ?? null, label: status.server?.versionLabel ?? null,
      startedAt: status.server?.startedAt ?? null, pid: num(status.server?.pid) },
    live_seats: num(quota.live_seats), next_reset: quota.next_reset ?? null, agg, seats, clients, sessions, items,
  };
}

// events not written before: newer than the last written ts, or at that ts and not yet seen
export function newEvents(events, state) {
  const last = state.lastEventTs || '';
  const seen = new Set(state.lastEventKeys || []);
  const key = (e) => `${e.ts}|${e.kind}|${e.text}`;
  const fresh = (events || []).filter((e) => e && typeof e.ts === 'string' && (e.ts > last || (e.ts === last && !seen.has(key(e)))));
  fresh.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  if (fresh.length) {
    const top = fresh[fresh.length - 1].ts;
    const keys = (events || []).filter((e) => e?.ts === top).map(key);
    state.lastEventTs = top;
    state.lastEventKeys = top === last ? [...new Set([...seen, ...keys])] : keys;
  }
  return fresh.map((e) => ({ t: 'event', at: e.ts, kind: e.kind ?? null, text: e.text ?? null }));
}

// a wall is live_seats 0; one line where it starts and one where it ends
export function wallLine(live, state, at) {
  if (live === null) return null;
  const walled = live === 0;
  if (walled === !!state.wall) return null;
  state.wall = walled;
  return { t: 'wall', at: new Date(at).toISOString(), state: walled ? 'start' : 'end', live_seats: live };
}

export const SPEND_SQL = `SELECT 'S', regexp_replace(coalesce(t.key_alias, ''), '[^A-Za-z0-9._:/-]', '?', 'g'),
       regexp_replace(coalesce(s.model_group, s.model, ''), '[^A-Za-z0-9._:/-]', '?', 'g'),
       to_char((s."startTime" AT TIME ZONE 'UTC') AT TIME ZONE 'America/Los_Angeles', 'YYYY-MM-DD'),
       count(*), count(*) FILTER (WHERE s.status = 'success'), round(coalesce(sum(s.spend), 0)::numeric, 6),
       coalesce(sum(s.prompt_tokens), 0), coalesce(sum(s.completion_tokens), 0)
  FROM "LiteLLM_SpendLogs" s LEFT JOIN "LiteLLM_VerificationToken" t ON t.token = s.api_key
 WHERE s."startTime" >= (date_trunc('day', now() AT TIME ZONE 'America/Los_Angeles') - interval '1 day') AT TIME ZONE 'America/Los_Angeles' AT TIME ZONE 'UTC'
 GROUP BY 2, 3, 4 ORDER BY 4, 2, 3;
SELECT 'END';
`;

// the spend answer: every row S|alias|model|day|calls|ok|spend|in|out, then END; anything else is an error
export function parseSpend(out) {
  const lines = out.trim().split('\n').filter(Boolean);
  if (lines[lines.length - 1] !== 'END') throw new Error('spend answer has no END marker');
  return lines.slice(0, -1).map((l) => {
    const f = l.split('|');
    if (f.length !== 9 || f[0] !== 'S' || !/^\d{4}-\d{2}-\d{2}$/.test(f[3]) || !f.slice(4).every((x) => /^\d+(\.\d+)?$/.test(x))) {
      throw new Error('spend answer has a malformed row');
    }
    return { key: f[1] || '(no alias)', model: f[2] || '(no model)', day: f[3], calls: +f[4], ok: +f[5], spend: +f[6], in: +f[7], out: +f[8] };
  });
}

function readState() {
  try { return JSON.parse(readFileSync(STATE, 'utf8')); } catch { return {}; }
}
function writeState(s) {
  mkdirSync(dirname(STATE), { recursive: true });
  writeFileSync(STATE + '.tmp', JSON.stringify(s));
  renameSync(STATE + '.tmp', STATE);
}

async function main() {
  const state = readState();
  const lines = [];
  let summary;
  try {
    const [quota, status, ev] = await Promise.all([get('/teamclaude/quota'), get('/teamclaude/status'), get('/teamclaude/events')]);
    const sample = buildSample(quota, status, NOW);
    lines.push(sample);
    lines.push(...newEvents(ev.events, state));
    const w = wallLine(sample.live_seats, state, NOW);
    if (w) lines.push(w);
    summary = `ok live_seats ${sample.live_seats} seats ${sample.seats.length} clients ${sample.clients.length}`
      + ` sessions ${sample.sessions.known}${sample.items ? ` (${sample.items.length} itemised)` : ''}`;
  } catch (e) {
    lines.push({ t: 'sample', v: 1, at: new Date(NOW).toISOString(), ok: false, error: String(e?.message || e).slice(0, 200) });
    summary = `MISS ${lines[0].error}`;
  }
  if (SPEND_CMD !== 'off' && !(NOW - (state.spendAt || 0) < SPEND_EVERY)) {
    const r = spawnSync('bash', ['-c', SPEND_CMD], { input: SPEND_SQL, encoding: 'utf8', timeout: 120000 });
    try {
      if (r.status !== 0) throw new Error(`spend query exited ${r.status ?? r.signal}`);
      const rows = parseSpend(r.stdout || '');
      lines.push({ t: 'spend', at: new Date(NOW).toISOString(), ok: true, rows });
      state.spendAt = NOW;
      summary += `; spend ${rows.length} rows`;
    } catch (e) {
      lines.push({ t: 'spend', at: new Date(NOW).toISOString(), ok: false, error: String(e?.message || e).slice(0, 200) });
      summary += '; spend MISS';
    }
  }
  mkdirSync(DIR, { recursive: true });
  // the ledger is data, not source: the plan repo ignores its data files one by one, so the folder
  // carries its own ignore rule instead of an untracked entry in that repo
  if (!existsSync(join(DIR, '.gitignore'))) writeFileSync(join(DIR, '.gitignore'), '*\n');
  appendFileSync(join(DIR, `${localDay(NOW)}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  writeState(state);
  console.log(`usage-sample ${summary}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error(`usage-sample: cannot write the ledger: ${e?.message || e}`); process.exit(1); });
}
