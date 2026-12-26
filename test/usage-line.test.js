// scripts/usage-line.mjs: the daily seat and API usage line (used-down measurement before seats are cancelled).
// Seats are labelled seat1..N by first sight and the label is kept in a state map, so no account name is ever
// printed or written; an unmeasured value is "?" and never 0. Two money fields, each named for what it measures:
// the forge gateway's Anthropic credit (its LiteLLM provider budget, read from the gateway credit check's result when
// fresh and well formed), and the Anthropic API key spend, not measurable until an Admin key or the overflow's own
// counters exist. Neither is ever called plain "API credit".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, utimesSync, existsSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpDirSync } from '../test-helpers/tmp.js';
import { fileURLToPath } from 'node:url';
import { buildUsage, formatLine, readCredit, assignLabels } from '../scripts/usage-line.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/usage-line.mjs', import.meta.url));
const NOW = Date.parse('2026-12-26T16:40:00Z');
const H = 3_600_000;
const NAMES = ['acct-a@example.test', 'acct-b@example.test', 'acct-c@example.test'];

const bucket = (u) => ({ utilization: u, remaining: u == null ? null : 1 - u, resetAt: null, source: 'x' });
const acct = (name, five, week, { disabled = false, fable = 0 } = {}) => ({
  name, type: 'oauth', disabled, status: 'active',
  buckets: { fiveHour: bucket(five), weeklyShared: bucket(week), weeklySonnet: bucket(week), weeklyFable: bucket(fable) },
});
const quota = (accounts) => ({
  live_seats: accounts.filter((a) => !a.disabled).length, next_reset: '2026-12-29T07:00:00.000Z',
  aggregate: { fiveHour: { utilization: 0.0386 }, weeklyShared: { utilization: 0.4075 }, weeklyFable: { utilization: 0 } },
  accounts,
});
const CREDIT = 'CHECK forge-claude-credits warn · 20% left: Claude credit: $461.04 of $580.0 used, 11d 4h left · $118.96 of $580.0 left (LiteLLM: provider spend) at 07:10 · next 07:10 · owner x';

function dir() { return tmpDirSync('usage-line-'); }   // removed at exit too; each case also removes its own
function noNames(text) { for (const n of NAMES) { assert.ok(!text.includes(n), `account name leaked: ${n}`); assert.ok(!text.includes(n.split('@')[0]), 'local part leaked'); } assert.ok(!text.includes('@'), 'an @ leaked'); }

test('seats get seat1..N by first sight; the line and JSON carry no account name', () => {
  const labels = assignLabels({ v: 1, seats: {} }, NAMES);
  const u = buildUsage(quota([acct(NAMES[0], 0.12, 0.45), acct(NAMES[1], 0, 1), acct(NAMES[2], null, 0.3, { disabled: true })]), null, labels.map, NOW);
  const line = formatLine(u);
  assert.match(line, /seat1 12\/45/);
  assert.match(line, /seat2 0\/100/);
  assert.match(line, /seat3 off/);
  noNames(line);
  noNames(JSON.stringify(u));
});

test('a label never moves: a leaving account keeps its number free, a new one gets the next', () => {
  const first = assignLabels({ v: 1, seats: {} }, NAMES);
  const second = assignLabels(first.state, [NAMES[0], NAMES[2], 'acct-d@example.test']);
  assert.equal(second.map.get(NAMES[0]), 1);
  assert.equal(second.map.get(NAMES[2]), 3);
  assert.equal(second.map.get('acct-d@example.test'), 4);
  noNames(JSON.stringify(second.state));
});

test('an unmeasured bucket is "?", never 0', () => {
  const labels = assignLabels({ v: 1, seats: {} }, NAMES.slice(0, 1));
  const line = formatLine(buildUsage(quota([acct(NAMES[0], null, 0.5)]), null, labels.map, NOW));
  assert.match(line, /seat1 \?\/50/);
});

test('pool and live seats are on the line', () => {
  const labels = assignLabels({ v: 1, seats: {} }, NAMES.slice(0, 2));
  const line = formatLine(buildUsage(quota([acct(NAMES[0], 0, 0), acct(NAMES[1], 0, 0, { disabled: true })]), null, labels.map, NOW));
  assert.match(line, /pool 5h 4% wk 41%/);
  assert.match(line, /live 1\/2/);
});

test('a fresh credit check result gives the credit left; a stale, missing or malformed one is not measurable', () => {
  const d = dir();
  try {
    const f = join(d, 'credit.line');
    assert.equal(readCredit(f, NOW).measurable, false);
    assert.match(readCredit(f, NOW).reason, /no credit check result/);
    writeFileSync(f, CREDIT + '\n');
    utimesSync(f, (NOW - H) / 1000, (NOW - H) / 1000);
    const ok = readCredit(f, NOW);
    assert.deepEqual([ok.measurable, ok.left_usd, ok.total_usd], [true, 118.96, 580]);
    const okLine = formatLine(buildUsage(quota([]), ok, new Map(), NOW));
    assert.match(okLine, /forge gateway credit \(LiteLLM anthropic budget\): \$118\.96 of \$580\.00 left/);
    assert.ok(!/API credit/.test(okLine), 'the gateway budget is not labelled API credit');
    assert.match(okLine, /Anthropic API key spend: not measurable \(no Admin key; no overflow counters yet\)/);
    utimesSync(f, (NOW - 30 * H) / 1000, (NOW - 30 * H) / 1000);
    assert.match(readCredit(f, NOW).reason, /30 h old/);
    writeFileSync(f, 'garbage\n');
    assert.equal(readCredit(f, NOW).measurable, false);
    writeFileSync(f, CREDIT + '\n' + CREDIT + '\n');
    assert.equal(readCredit(f, NOW).measurable, false);
  } finally { rmSync(d, { recursive: true, force: true }); }
  const off = buildUsage(quota([]), { measurable: false, reason: 'r' }, new Map(), NOW);
  assert.match(formatLine(off), /forge gateway credit \(LiteLLM anthropic budget\): not measurable \(r\)/);
  assert.equal(off.anthropic_api_key_spend.measurable, false);
  assert.match(off.gateway_credit.what, /forge gateway/);
  assert.equal(off.api_credit, undefined);
});

test('the run prints one line, writes the day file and keeps labels across runs; no name on disk', () => {
  const d = dir();
  try {
    const qf = join(d, 'quota.json');
    writeFileSync(qf, JSON.stringify(quota([acct(NAMES[0], 0.5, 0.5), acct(NAMES[1], 0, 0)])));
    const env = { ...process.env, USAGE_QUOTA_FILE: qf, USAGE_CREDIT_LINE: join(d, 'none'), USAGE_OUT_DIR: join(d, 'out'), USAGE_STATE: join(d, 'st', 'seats.json'), USAGE_NOW_MS: String(NOW), TZ: 'America/Los_Angeles' };
    let r = spawnSync(process.execPath, [SCRIPT], { env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim().split('\n').length, 1);
    assert.match(r.stdout, /^usage 2026-12-26 08:40 · /);
    const day = join(d, 'out', '2026-12-26.json');
    assert.ok(existsSync(day));
    const j = JSON.parse(readFileSync(day, 'utf8'));
    assert.equal(j.seats.length, 2);
    assert.equal(j.line, r.stdout.trim());
    assert.equal(statSync(join(d, 'st', 'seats.json')).mode & 0o077, 0);
    noNames(readFileSync(day, 'utf8'));
    noNames(readFileSync(join(d, 'st', 'seats.json'), 'utf8'));
    writeFileSync(qf, JSON.stringify(quota([acct(NAMES[1], 0.25, 0)])));
    r = spawnSync(process.execPath, [SCRIPT], { env, encoding: 'utf8' });
    assert.match(r.stdout, /seat2 25\/0/);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('an unreachable quota is said on the line and in the file, exit 0', () => {
  const d = dir();
  try {
    const env = { ...process.env, USAGE_QUOTA_FILE: join(d, 'missing.json'), USAGE_CREDIT_LINE: join(d, 'none'), USAGE_OUT_DIR: join(d, 'out'), USAGE_STATE: join(d, 'seats.json'), USAGE_NOW_MS: String(NOW), TZ: 'America/Los_Angeles' };
    const r = spawnSync(process.execPath, [SCRIPT], { env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /seats: not measured \(/);
    assert.equal(JSON.parse(readFileSync(join(d, 'out', '2026-12-26.json'), 'utf8')).ok, false);
  } finally { rmSync(d, { recursive: true, force: true }); }
});
