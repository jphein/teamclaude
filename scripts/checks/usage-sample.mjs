#!/usr/bin/env node
// usage-sample: one sample of the pool's usage into the usage ledger, every 5 minutes (docs/CHECKS.md).
// JP 2026-12-02 16:5x: "we should be logging all tokens at all times ... to answer questions about if our
// efforts are working and where". The proxy keeps its counters in memory only and its quota readings are
// logged nowhere, so this is the history. It polls counters: requests between the last sample and a proxy
// restart are not seen; the durable path is a request-completion log in the proxy (Flow ea2a3877).
//
// One JSONL file per local day in $LEDGER_DIR (default the plan's data/usage-ledger; directory 0750, files 0640).
// Every line has `t`:
//   sample  each run. ok:true only when every expected collection is present (quota: live_seats, accounts,
//           aggregate; status: accounts, server, sessions, clients; events: events) and no reply carries ok:false;
//           otherwise ok:false with `error` naming what was absent: unmeasured, never zero. An ok sample holds
//           live_seats, the pool buckets, per seat (by local part) its buckets and cumulative tokens, per client host
//           its cumulative tokens, the session totals, per session (proxy.sessionDetail only) the harness session id
//           and its token sums, and `wall` {open, since}: the wall state seen and when the open wall started.
//   event   each new proxy event: its time, kind and the seat it names (by local part); never its text.
//   wall    start (live_seats reached 0), end (it left 0), unknown (a failed sample: the state is not known from
//           here), clear or start after an unknown (the state is known again; after_unknown says the gap).
//   spend   hourly: the forge gateway's (LiteLLM) spend per key alias, model and local day, today and yesterday,
//           from its spend log. Aliases only, never a key.
//   overflow  once a day when the day's file reached its size cap; later lines that day are not written.
// Counters are cumulative since the proxy started (proxy.startedAt): a reader takes differences between
// samples and starts again where startedAt changes.
//
// Inputs (tests): LEDGER_DIR, LEDGER_STATE, LEDGER_PROXY (base URL), LEDGER_NOW_MS, LEDGER_SPEND_CMD
// (a shell command reading SQL on stdin; "off" skips spend), LEDGER_SPEND_EVERY_MS, LEDGER_MAX_BODY,
// LEDGER_MAX_DAY_BYTES, LEDGER_LOCK_WAIT_S.
import { chmodSync, closeSync, existsSync, fstatSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync, readSync, renameSync, writeFileSync, writeSync } from 'node:fs';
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
const MAX_BODY = Number(process.env.LEDGER_MAX_BODY || 4 * 1024 * 1024);          // the replies are 20-60 KB today
const MAX_DAY = Number(process.env.LEDGER_MAX_DAY_BYTES || 64 * 1024 * 1024);      // a day is about 1.5 MB today
const LOCK_WAIT_S = Number(process.env.LEDGER_LOCK_WAIT_S || 30);                   // the CHECK holds its read lock for ms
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
      let size = 0;
      res.setEncoding('utf8');
      res.on('data', (c) => {
        if (size > MAX_BODY) return;
        size += Buffer.byteLength(c);
        // reject here: once the response has begun, destroying the request need not raise an error anywhere,
        // and a promise left pending lets the process exit without writing the sample
        if (size > MAX_BODY) { reject(new Error(`${path} answered over ${MAX_BODY} bytes`)); res.destroy(); return; }
        body += c;
      });
      res.on('end', () => {
        if (size > MAX_BODY) return;
        if (res.statusCode !== 200) return reject(new Error(`${path} answered ${res.statusCode}`));
        try { resolve(JSON.parse(body)); } catch { reject(new Error(`${path} answered with no JSON`)); }
      });
    });
    req.on('timeout', () => req.destroy(new Error(`${path} timed out`)));
    req.on('error', reject);
  });
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const obj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const bucket = (b) => (b ? { u: num(b.utilization), rem: num(b.remaining), resetAt: num(b.resetAt ?? b.nextResetAt) } : null);
const BUCKETS = ['fiveHour', 'weeklyShared', 'weeklySonnet', 'weeklyFable'];
// a seat by the local part of its address, reduced to a fixed alphabet: the ledger names seats, not mailboxes
export const seatName = (n) => String(n ?? '').split('@')[0].replace(/[^A-Za-z0-9._-]/g, '?').slice(0, 64) || '?';
const word = (s) => String(s ?? '').replace(/[^A-Za-z0-9._:-]/g, '?').slice(0, 64);

// every collection the sample stands on; absent is not empty (#120 r1 #1)
export function absent(quota, status, ev) {
  const miss = [];
  if (!obj(quota)) miss.push('quota');
  else {
    if (num(quota.live_seats) === null) miss.push('quota.live_seats');
    if (!Array.isArray(quota.accounts)) miss.push('quota.accounts');
    if (!obj(quota.aggregate)) miss.push('quota.aggregate');
    if (quota.ok === false) miss.push('quota.ok false');
  }
  if (!obj(status)) miss.push('status');
  else {
    for (const k of ['server', 'sessions', 'clients']) if (!obj(status[k])) miss.push(`status.${k}`);
    if (!Array.isArray(status.accounts)) miss.push('status.accounts');
    if (status.ok === false) miss.push('status.ok false');
  }
  if (!obj(ev) || !Array.isArray(ev.events)) miss.push('events.events');
  if (obj(ev) && ev.ok === false) miss.push('events.ok false');   // #120 r2 (1): every reply, not two of three
  return miss;
}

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
      name: seatName(q.name), status: word(q.status ?? s.status) || null, disabled: !!q.disabled, unavailable: s.unavailable ? word(s.unavailable) : null,
      inFlight: num(s.inFlight), sessions: num(s.sessions), b,
      tok: { in: num(u.totalInputTokens), out: num(u.totalOutputTokens), cr: num(u.totalCacheReadTokens),
        cc: num(u.totalCacheCreationTokens), req: num(u.totalRequests) },
    };
  });
  const clients = Object.entries(status.clients || {}).map(([name, c]) => ({
    name: word(name), req: num(c?.requests), in: num(c?.inputTokens), out: num(c?.outputTokens),
  }));
  const t = status.sessions?.tokens || {};
  const sessions = {
    known: num(status.sessions?.known), active: num(status.sessions?.active),
    tok: { in: num(t.input), out: num(t.output), cr: num(t.cacheRead), cc: num(t.cacheCreation),
      reports: num(t.reports), ctx: num(t.activeContext) },
  };
  // per session: the harness session id and flat token sums only (#120 r1 #5): no client, no project, no nesting
  const items = Array.isArray(status.sessions?.items)
    ? status.sessions.items.map((i) => {
      const sum = { in: 0, out: 0, cr: 0, cc: 0 };
      for (const b of Object.values(obj(i?.tokens) ? i.tokens : {})) {
        sum.in += num(b?.input) ?? 0; sum.out += num(b?.output) ?? 0; sum.cr += num(b?.cacheRead) ?? 0; sum.cc += num(b?.cacheCreation) ?? 0;
      }
      const sid = typeof i?.session === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(i.session) ? i.session : null;
      return { session: sid, active: !!i?.active, req: num(i?.requests), ...sum };
    })
    : null;
  return {
    t: 'sample', v: 2, at: new Date(at).toISOString(), ok: true,
    proxy: { version: word(status.server?.version) || null, label: word(status.server?.versionLabel) || null,
      startedAt: typeof status.server?.startedAt === 'string' ? word(status.server.startedAt) : null, pid: num(status.server?.pid) },
    live_seats: num(quota.live_seats), next_reset: num(quota.next_reset) ?? (typeof quota.next_reset === 'string' ? word(quota.next_reset) : null),
    agg, seats, clients, sessions, items,
  };
}

// events not written before: newer than the last written ts, or at that ts and not yet seen. Written as time,
// kind and the seat they name (matched against the proxy's own account names), never their text (#120 r1 #5).
export function newEvents(events, state, names = []) {
  const last = state.lastEventTs || '';
  const seen = new Set(state.lastEventKeys || []);
  const key = (e) => `${e.ts}|${e.kind}|${e.text}`;
  const fresh = (events || []).filter((e) => e && typeof e.ts === 'string' && (e.ts > last || (e.ts === last && !seen.has(key(e)))));
  fresh.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  const next = { ...state };
  if (fresh.length) {
    const top = fresh[fresh.length - 1].ts;
    const keys = (events || []).filter((e) => e?.ts === top).map(key);
    next.lastEventTs = top;
    next.lastEventKeys = top === last ? [...new Set([...seen, ...keys])] : keys;
  }
  const lines = fresh.map((e) => {
    const n = names.find((x) => typeof e.text === 'string' && e.text.includes(`"${x}"`));
    return { t: 'event', at: word(e.ts), kind: word(e.kind) || null, seat: n ? seatName(n) : null };
  });
  return { lines, next };
}

// the wall as observed by this sample (live_seats 0 = walled; null = the sample failed: unknown from here)
export function wallStep(live, state, at) {
  const iso = new Date(at).toISOString();
  const prev = state.wall ?? null;   // true, false, or null (no known state: first run, or after a failed sample)
  const next = { ...state };
  if (live === null) {
    next.wall = null; next.wallSince = null; next.unknownSince = prev === null ? state.unknownSince ?? null : iso;
    return { line: prev === null ? null : { t: 'wall', at: iso, state: 'unknown' }, next, obs: { open: null, since: null } };
  }
  const walled = live === 0;
  let line = null;
  if (prev === null) {
    line = { t: 'wall', at: iso, state: walled ? 'start' : 'clear', after_unknown: state.unknownSince ?? null };
    if (walled) next.wallSince = iso;
  } else if (walled && !prev) { line = { t: 'wall', at: iso, state: 'start' }; next.wallSince = iso; }
  else if (!walled && prev) { line = { t: 'wall', at: iso, state: 'end', since: state.wallSince ?? null }; next.wallSince = null; }
  next.wall = walled; next.unknownSince = null;
  return { line, next, obs: { open: walled, since: walled ? next.wallSince ?? null : null } };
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
  try { const s = JSON.parse(readFileSync(STATE, 'utf8')); return obj(s) ? s : {}; } catch { return {}; }
}
function writeState(s) {
  mkdirSync(dirname(STATE), { recursive: true, mode: 0o700 });
  const fd = openSync(STATE + '.tmp', 'w', 0o600);
  try { writeAll(fd, JSON.stringify(s)); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(STATE + '.tmp', STATE);
}

// the byte length the file keeps: up to and including its last newline (0 when it has none)
function completeLength(fd, size) {
  const buf = Buffer.alloc(65536);
  for (let end = size; end > 0;) {
    const start = Math.max(0, end - buf.length);
    const n = readSync(fd, buf, 0, end - start, start);
    const i = buf.subarray(0, n).lastIndexOf(10);
    if (i >= 0) return start + i + 1;
    end = start;
  }
  return 0;
}

// all of the text or an error: writeSync may write fewer bytes than asked (storage exhaustion), and a short count
// read as success would let the cursors move past a record that is not on disk (#120 r3 (3))
export function writeAll(fd, text, write = writeSync) {
  const b = Buffer.from(text);
  for (let off = 0; off < b.length;) {
    const n = write(fd, b, off, b.length - off);
    if (!(n > 0)) throw new Error(`short write: ${off} of ${b.length} bytes`);
    off += n;
  }
}

// one flock on the day file (#120 r3 (1)): the sampler holds it exclusive over the repair and the append, the CHECK
// shared over its read, so a read never spans a cut and the records that replace the fragment. Node has no flock(2):
// flock(1) is handed our descriptor as its fd 3, and a flock lock belongs to the open file description, which it
// shares with us, so the lock outlives flock(1) and is released when we close the file.
function lockExclusive(fd, f) {
  const r = spawnSync('flock', ['-x', '-w', String(LOCK_WAIT_S), '3'], { stdio: ['ignore', 'ignore', 'pipe', fd], encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`cannot lock ${f}: ${r.error?.message || (r.stderr || '').trim() || `flock exited ${r.status}`}`);
}

// append the lines durably (fsync) before any cursor moves; a day over its cap gets one overflow marker instead.
// It never moves the state itself: the caller keeps the committed cursors unless { written: true } (#120 r2 (2)).
// A failed write throws, and the caller then writes no state at all (#120 r3 (3)).
export function appendDay(dir, day, lines, state, at, { write = writeSync, maxDay = MAX_DAY } = {}) {
  mkdirSync(dir, { recursive: true, mode: 0o750 });
  chmodSync(dir, 0o750);
  // the ledger is data, not source: the plan repo ignores its data files one by one, so the folder
  // carries its own ignore rule instead of an untracked entry in that repo
  if (!existsSync(join(dir, '.gitignore'))) writeFileSync(join(dir, '.gitignore'), '*\n', { mode: 0o640 });
  const f = join(dir, `${day}.jsonl`);
  const fd = openSync(f, 'a+', 0o640);
  try {
    lockExclusive(fd, f);
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`${f} is not a regular file`);
    if ((st.mode & 0o777) !== 0o640) chmodSync(f, 0o640);
    // once a day has overflowed nothing more is written to it, whatever the size of this batch (#120 r3 (2))
    if (state.overflowDay === day) return { written: false, overflowDay: day };
    // a write cut short left a fragment with no newline: appended onto, it would merge with the next record into
    // one malformed line in the middle of the file. Cut it back to the last complete line first, and say so
    // (#120 r2 (3)).
    let size = st.size;
    const keep = size > 0 ? completeLength(fd, size) : 0;
    const head = [];
    if (keep < size) {
      ftruncateSync(fd, keep);
      head.push({ t: 'truncated', at: new Date(at).toISOString(), bytes: size - keep });
      size = keep;
    }
    const text = [...head, ...lines].map((l) => JSON.stringify(l)).join('\n') + '\n';
    if (size + Buffer.byteLength(text) > maxDay) {
      const marker = [...head, { t: 'overflow', at: new Date(at).toISOString(), limit: maxDay }];
      writeAll(fd, marker.map((l) => JSON.stringify(l)).join('\n') + '\n', write); fsyncSync(fd);
      return { written: false, overflowDay: day };
    }
    writeAll(fd, text, write); fsyncSync(fd);
    return { written: true };
  } finally { closeSync(fd); }
}

async function main() {
  let state = readState();
  const lines = [];
  let summary, next = state;
  let quota, status, ev, why = null;
  try {
    [quota, status, ev] = await Promise.all([get('/teamclaude/quota'), get('/teamclaude/status'), get('/teamclaude/events')]);
    const miss = absent(quota, status, ev);
    if (miss.length) why = `absent: ${miss.join(', ')}`;
  } catch (e) { why = String(e?.message || e).slice(0, 200); }
  if (why === null) {
    const sample = buildSample(quota, status, NOW);
    const ws = wallStep(sample.live_seats, state, NOW);
    const evs = newEvents(ev.events, ws.next, quota.accounts.map((a) => a?.name).filter((n) => typeof n === 'string'));
    lines.push({ ...sample, wall: ws.obs });
    if (ws.line) lines.push(ws.line);
    lines.push(...evs.lines);
    next = evs.next;
    summary = `ok live_seats ${sample.live_seats} seats ${sample.seats.length} clients ${sample.clients.length}`
      + ` sessions ${sample.sessions.known}${sample.items ? ` (${sample.items.length} itemised)` : ''}`;
  } else {
    const ws = wallStep(null, state, NOW);
    lines.push({ t: 'sample', v: 2, at: new Date(NOW).toISOString(), ok: false, error: why, wall: ws.obs });
    if (ws.line) lines.push(ws.line);
    next = ws.next;
    summary = `MISS ${why}`;
  }
  if (SPEND_CMD !== 'off' && !(NOW - (next.spendAt || 0) < SPEND_EVERY)) {
    const r = spawnSync('bash', ['-c', SPEND_CMD], { input: SPEND_SQL, encoding: 'utf8', timeout: 120000, maxBuffer: MAX_BODY });
    try {
      if (r.status !== 0) throw new Error(`spend query exited ${r.status ?? r.signal}`);
      const rows = parseSpend(r.stdout || '');
      lines.push({ t: 'spend', at: new Date(NOW).toISOString(), ok: true, rows });
      next = { ...next, spendAt: NOW };
      summary += `; spend ${rows.length} rows`;
    } catch (e) {
      lines.push({ t: 'spend', at: new Date(NOW).toISOString(), ok: false, error: String(e?.message || e).slice(0, 200) });
      summary += '; spend MISS';
    }
  }
  const w = appendDay(DIR, localDay(NOW), lines, state, NOW);
  if (!w.written) summary += '; OVERFLOW (the day file is at its cap)';
  // the cursors advance only after the lines are on disk (#120 r1 #6); records that were not written leave the
  // committed cursors where they were, with only the overflow marker noted (#120 r2 (2))
  writeState(w.written ? next : { ...state, overflowDay: w.overflowDay });
  console.log(`usage-sample ${summary}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error(`usage-sample: cannot write the ledger: ${e?.message || e}`); process.exit(1); });
}
