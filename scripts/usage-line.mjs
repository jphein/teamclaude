#!/usr/bin/env node
// usage-line: the daily seat and API usage line, for the lead's 08:11 pass and the plan page. The owner asked on
// 2026-12-26 07:34 to use up the seats and the API credit before several accounts are cancelled, so "used down" is
// measured, not guessed: per seat, the share of its 5 h window and of its week used; for the pool, the same and the
// live seats; then two money fields, each named for what it measures.
//
// Seats are labelled seat1..N by first sight. The label is kept in a state map keyed by a hash of the account name
// (0600), so a label never moves when an account leaves and no account name is printed, written or kept in clear.
// A bucket the proxy did not measure is "?" (never 0); a disabled seat is "off".
//
// Money, two fields, neither called plain "API credit":
//   forge gateway credit  the forge gateway's Anthropic provider budget in LiteLLM (the prepaid credit on the key the
//                         gateway holds), read from its daily credit check (CHECK forge-claude-credits) when the
//                         result file is one line of the CHECK shape and under 26 h old; otherwise not measurable.
//   Anthropic API key spend  the key the proxy's API overflow uses. The organization cost endpoints need an Admin API
//                         key the fleet does not hold, and the overflow has no counters of its own yet, so this is
//                         "not measurable (...)" until those counters exist; then it reads them for the day.
//
// Output: one line on stdout, and the same with the parts as JSON in <out>/<local day>.json (directory 0750, file
// 0640, written to a temporary file then renamed). Exit 0 always: a reporter must not fail its caller; an unreachable
// proxy is said on the line ("seats: not measured (<why>)") and in the file (ok:false).
//
// Inputs: USAGE_PROXY (base URL), USAGE_QUOTA_FILE (a reply on disk, for tests), USAGE_CREDIT_LINE, USAGE_OUT_DIR,
// USAGE_STATE, USAGE_NOW_MS.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { get as httpGet } from 'node:http';
import { fileURLToPath } from 'node:url';

const HOME = homedir();
const CREDIT_MAX_AGE_H = 26;   // the credit check runs daily: one run plus slack
const MAX_BODY = 4 * 1024 * 1024;
const GATEWAY_WHAT = 'the forge gateway Anthropic provider budget in LiteLLM (CHECK forge-claude-credits)';
const KEY_SPEND_REASON = 'no Admin key; no overflow counters yet';

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const pct = (u) => (isNum(u) ? Math.round(u * 100) : null);
const shown = (p) => (p === null ? '?' : String(p));
const key = (name) => createHash('sha256').update(String(name)).digest('hex').slice(0, 16);
const two = (n) => String(n).padStart(2, '0');
const localDay = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`; };
const localTime = (ms) => { const d = new Date(ms); return `${two(d.getHours())}:${two(d.getMinutes())}`; };

// state {v:1, seats:{<hash>: n}} + the account names now present → the label map (name → n) and the next state.
export function assignLabels(state, names) {
  const seats = { ...(state && typeof state.seats === 'object' && state.seats ? state.seats : {}) };
  let next = Math.max(0, ...Object.values(seats).filter(isNum)) + 1;
  const map = new Map();
  for (const name of names) {
    const k = key(name);
    if (!isNum(seats[k])) seats[k] = next++;
    map.set(name, seats[k]);
  }
  return { map, state: { v: 1, seats } };
}

// The credit check's result file → {measurable:true, left_usd, total_usd, status, checked_at, source} or
// {measurable:false, reason}.
export function readCredit(path, now) {
  let st;
  try { st = statSync(path); } catch { return { measurable: false, reason: 'no credit check result' }; }
  const ageH = Math.floor((now - st.mtimeMs) / 3_600_000);
  if (ageH >= CREDIT_MAX_AGE_H) return { measurable: false, reason: `the credit check result is ${ageH} h old` };
  let text;
  try { text = readFileSync(path, 'utf8'); } catch { return { measurable: false, reason: 'the credit check result is unreadable' }; }
  const lines = text.split('\n').filter((l) => l !== '');
  const m = lines.length === 1 ? /^CHECK forge-claude-credits (ok|warn|fail) · .*?\$([0-9]+(?:\.[0-9]+)?) of \$([0-9]+(?:\.[0-9]+)?) left\b/.exec(lines[0]) : null;
  if (!m) return { measurable: false, reason: 'the credit check result is not one line of its shape' };
  return { measurable: true, left_usd: Number(m[2]), total_usd: Number(m[3]), status: m[1], checked_at: new Date(st.mtimeMs).toISOString(), source: 'CHECK forge-claude-credits (gateway spend log)' };
}

// quota reply (or an Error), credit, label map, now → the day's record.
export function buildUsage(quota, credit, labels, now) {
  const rec = { v: 1, at: new Date(now).toISOString(), day: localDay(now), time: localTime(now) };
  if (!quota || quota instanceof Error || !Array.isArray(quota.accounts)) {
    rec.ok = false;
    rec.error = quota instanceof Error ? quota.message : 'the quota reply has no accounts';
    rec.seats = [];
  } else {
    rec.ok = true;
    rec.seats = quota.accounts.map((a) => ({
      label: `seat${labels.get(a.name) ?? '?'}`,
      n: labels.get(a.name) ?? null,
      disabled: a.disabled === true,
      five_hour_pct: pct(a.buckets?.fiveHour?.utilization),
      weekly_pct: pct(a.buckets?.weeklyShared?.utilization),
      weekly_fable_pct: pct(a.buckets?.weeklyFable?.utilization),
      weekly_reset_at: isNum(a.buckets?.weeklyShared?.resetAt) ? new Date(a.buckets.weeklyShared.resetAt).toISOString() : null,
    })).sort((x, y) => (x.n ?? 1e9) - (y.n ?? 1e9));
    rec.pool = {
      five_hour_pct: pct(quota.aggregate?.fiveHour?.utilization),
      weekly_pct: pct(quota.aggregate?.weeklyShared?.utilization),
      weekly_fable_pct: pct(quota.aggregate?.weeklyFable?.utilization),
      live_seats: isNum(quota.live_seats) ? quota.live_seats : null,
      next_reset: typeof quota.next_reset === 'string' ? quota.next_reset : null,
    };
  }
  rec.gateway_credit = { what: GATEWAY_WHAT, ...(credit || { measurable: false, reason: 'not read' }) };
  rec.anthropic_api_key_spend = { what: 'the Anthropic API key the proxy overflow uses', measurable: false, reason: KEY_SPEND_REASON };
  return rec;
}

export function formatLine(rec) {
  const parts = [`usage ${rec.day} ${rec.time}`];
  if (!rec.ok) parts.push(`seats: not measured (${rec.error})`);
  else {
    const seats = rec.seats.map((s) => (s.disabled ? `${s.label} off` : `${s.label} ${shown(s.five_hour_pct)}/${shown(s.weekly_pct)}`));
    parts.push(`seats 5h/wk % used: ${seats.join(', ') || 'none'}`);
    parts.push(`pool 5h ${shown(rec.pool.five_hour_pct)}% wk ${shown(rec.pool.weekly_pct)}%`);
    parts.push(`live ${rec.pool.live_seats ?? '?'}/${rec.seats.length}`);
  }
  const c = rec.gateway_credit;
  parts.push(c.measurable
    ? `forge gateway credit (LiteLLM anthropic budget): $${c.left_usd.toFixed(2)} of $${c.total_usd.toFixed(2)} left (credit check ${c.status}, ${localTime(Date.parse(c.checked_at))})`
    : `forge gateway credit (LiteLLM anthropic budget): not measurable (${c.reason})`);
  parts.push(`Anthropic API key spend: not measurable (${rec.anthropic_api_key_spend.reason})`);
  return parts.join(' · ');
}

// node:http, not fetch: the proxy answers a browser-shaped request without a key with 401 (see usage-sample.mjs).
function getQuota(base) {
  return new Promise((resolve) => {
    const req = httpGet(base + '/teamclaude/quota', { timeout: 15000 }, (res) => {
      let body = '';
      let size = 0;
      res.setEncoding('utf8');
      res.on('data', (c) => { size += c.length; if (size > MAX_BODY) { req.destroy(); resolve(new Error('the quota reply is over its size cap')); } else body += c; });
      res.on('end', () => {
        if (res.statusCode !== 200) return resolve(new Error(`the proxy answered ${res.statusCode}`));
        try { resolve(JSON.parse(body)); } catch { resolve(new Error('the quota reply is not JSON')); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(new Error('the proxy did not answer in 15 s')); });
    req.on('error', (e) => resolve(new Error(`the proxy is unreachable (${e.code || 'error'})`)));
  });
}

function writePrivate(path, text, mode, dirMode) {
  mkdirSync(dirname(path), { recursive: true, mode: dirMode });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode });
  chmodSync(tmp, mode);
  renameSync(tmp, path);
}

async function main() {
  const now = Number(process.env.USAGE_NOW_MS || Date.now());
  const outDir = process.env.USAGE_OUT_DIR || join(HOME, 'Projects/teamclaude/scratch/usage');
  const statePath = process.env.USAGE_STATE || join(HOME, '.local/state/teamclaude-usage/seats.json');
  const creditPath = process.env.USAGE_CREDIT_LINE || join(HOME, '.local/state/checks/forge-claude-credits.line');
  let quota;
  if (process.env.USAGE_QUOTA_FILE) {
    try { quota = JSON.parse(readFileSync(process.env.USAGE_QUOTA_FILE, 'utf8')); } catch (e) { quota = new Error(`the quota file is unreadable (${e.code || 'not JSON'})`); }
  } else quota = await getQuota(process.env.USAGE_PROXY || 'http://127.0.0.1:3456');
  let state = { v: 1, seats: {} };
  if (existsSync(statePath)) { try { state = JSON.parse(readFileSync(statePath, 'utf8')); } catch { /* a garbled map starts again */ } }
  const names = quota && !(quota instanceof Error) && Array.isArray(quota.accounts) ? quota.accounts.map((a) => a.name) : [];
  const labels = assignLabels(state, names);
  if (names.length) writePrivate(statePath, JSON.stringify(labels.state) + '\n', 0o600, 0o700);
  const rec = buildUsage(quota, readCredit(creditPath, now), labels.map, now);
  rec.line = formatLine(rec);
  writePrivate(join(outDir, `${rec.day}.json`), JSON.stringify(rec, null, 2) + '\n', 0o640, 0o750);
  process.stdout.write(rec.line + '\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => { process.stdout.write(`usage · not measured (${e.message})\n`); process.exitCode = 0; });
}
