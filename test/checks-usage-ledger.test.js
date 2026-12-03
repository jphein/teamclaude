// scripts/checks/usage-sample.mjs (the usage ledger's sampler) and usage-ledger.sh (its CHECK), against a
// fixture proxy and a fake gateway query (docs/CHECKS.md; JP 2026-12-02 "logging all tokens at all times").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { writeFileSync, readFileSync, existsSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { C, fresh, run, LINE } from '../test-helpers/checks-harness.js';
import { newEvents, parseSpend, wallLine, localDay } from '../scripts/checks/usage-sample.mjs';

const NOW = Date.parse('2026-12-02T18:00:00Z');
const MIN = 60_000;
const iso = (ms) => new Date(ms).toISOString();

const quota = (live = 1) => ({
  live_seats: live, next_reset: null,
  aggregate: { fiveHour: { utilization: 0.2, remaining: 0.8, nextResetAt: NOW + 3_600_000, servableRemaining: 0.05 },
    weeklyShared: { utilization: 0.9, remaining: 0.1, nextResetAt: NOW + 86_400_000 } },
  accounts: [{ name: 'claude3@x.org', status: 'active', disabled: false,
    buckets: { fiveHour: { utilization: 0.5, remaining: 0.5, resetAt: NOW + 1000 }, weeklyShared: { utilization: 1, remaining: 0, resetAt: NOW + 2000 } } }],
});
const status = (items) => ({
  server: { version: '1.6.0', versionLabel: 'abc1234', startedAt: '2026-12-02T06:36:46.476Z', pid: 42 },
  accounts: [{ name: 'claude3@x.org', inFlight: 1, sessions: 2, unavailable: null,
    usage: { totalInputTokens: 10, totalOutputTokens: 20, totalCacheReadTokens: 300, totalCacheCreationTokens: 40, totalRequests: 5 } }],
  clients: { katana: { requests: 7, inputTokens: 70, outputTokens: 700 } },
  sessions: { known: 3, active: 2, tokens: { input: 1, output: 2, cacheRead: 3, cacheCreation: 4, reports: 5, activeContext: 6 },
    ...(items ? { items } : {}) },
});

// a fixture proxy that, like the real one, answers 401 to a browser-shaped request (sec-fetch-mode)
async function withProxy(state, fn) {
  const srv = createServer((req, res) => {
    if (req.headers['sec-fetch-mode']) { res.writeHead(401); return res.end('{}'); }
    const body = { '/teamclaude/quota': state.quota, '/teamclaude/status': state.status, '/teamclaude/events': { events: state.events } }[req.url];
    if (!body || state.down) { res.writeHead(state.down ? 503 : 404); return res.end('{}'); }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try { return await fn(`http://127.0.0.1:${srv.address().port}`); } finally { srv.close(); }
}

// a fake gateway query: prints $ANSWER, counts its calls
function spendCmd(d, answer) {
  const f = join(d, 'spend.sh');
  writeFileSync(join(d, 'answer'), answer);
  writeFileSync(f, `#!/bin/bash\ncat >/dev/null\necho x >> '${d}/calls'\ncat '${d}/answer'\n`);
  chmodSync(f, 0o755);
  return f;
}
const calls = (d) => (existsSync(join(d, 'calls')) ? readFileSync(join(d, 'calls'), 'utf8').trim().split('\n').length : 0);
const ANSWER = 'S|lane-a|gpt-6|2026-12-02|3|3|1.25|100|50\nS||(x)|2026-12-01|2|0|0|0|0\nEND\n';

function sample(d, proxy, now, extra = {}) {
  return new Promise((resolve) => {
    execFile('node', [join(C, 'usage-sample.mjs')], {
      env: { PATH: process.env.PATH, HOME: d, TZ: 'UTC', LEDGER_DIR: join(d, 'ledger'), LEDGER_STATE: join(d, 'state.json'),
        LEDGER_PROXY: proxy, LEDGER_NOW_MS: String(now),
        // the default answer only when the caller set none: writing it would replace the caller's
        LEDGER_SPEND_CMD: extra.LEDGER_SPEND_CMD ?? spendCmd(d, ANSWER), ...extra },
      timeout: 30_000,
    }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr }));
  });
}
const ledger = (d, day = '2026-12-02') => readFileSync(join(d, 'ledger', `${day}.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

test('usage-sample: a sample joins each seat\'s buckets and tokens, keeps clients and sessions, and reads spend once an hour', async () => {
  const d = fresh();
  const st = { quota: quota(), status: status(), events: [{ ts: iso(NOW - MIN), kind: 'quota-429', text: '429 on claude3' }] };
  await withProxy(st, async (p) => {
    const r = await sample(d, p, NOW);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^usage-sample ok live_seats 1 seats 1 clients 1 sessions 3; spend 2 rows/);
    const [s, ev, sp] = ledger(d);
    assert.equal(s.t, 'sample'); assert.equal(s.ok, true); assert.equal(s.at, iso(NOW));
    assert.deepEqual(s.seats[0].b.weeklyShared, { u: 1, rem: 0, resetAt: NOW + 2000 });
    assert.deepEqual(s.seats[0].tok, { in: 10, out: 20, cr: 300, cc: 40, req: 5 });
    assert.equal(s.seats[0].inFlight, 1);
    assert.deepEqual(s.clients, [{ name: 'katana', req: 7, in: 70, out: 700 }]);
    assert.deepEqual(s.sessions.tok, { in: 1, out: 2, cr: 3, cc: 4, reports: 5, ctx: 6 });
    assert.equal(s.items, null, 'no per-session rows unless the proxy itemises them');
    assert.equal(s.proxy.startedAt, '2026-12-02T06:36:46.476Z');
    assert.equal(s.agg.fiveHour.servable, 0.05);
    assert.deepEqual(ev, { t: 'event', at: iso(NOW - MIN), kind: 'quota-429', text: '429 on claude3' });
    assert.equal(sp.t, 'spend'); assert.equal(sp.ok, true);
    assert.deepEqual(sp.rows[0], { key: 'lane-a', model: 'gpt-6', day: '2026-12-02', calls: 3, ok: 3, spend: 1.25, in: 100, out: 50 });
    assert.equal(sp.rows[1].key, '(no alias)');
    assert.equal(readFileSync(join(d, 'ledger', '.gitignore'), 'utf8'), '*\n');
    // 5 minutes on: one more sample, the old event not written again, no spend query inside the hour
    st.events.push({ ts: iso(NOW + 4 * MIN), kind: 'switch', text: 'Switched' });
    await sample(d, p, NOW + 5 * MIN);
    const lines = ledger(d);
    assert.equal(lines.filter((l) => l.t === 'event').length, 2);
    assert.equal(lines.filter((l) => l.t === 'sample').length, 2);
    assert.equal(calls(d), 1);
    await sample(d, p, NOW + 61 * MIN);
    assert.equal(calls(d), 2, 'spend is read again after an hour');
  });
});

test('usage-sample: a proxy that does not answer is a missed sample on the ledger, not a silent gap', async () => {
  const d = fresh();
  await withProxy({ down: true }, async (p) => {
    const r = await sample(d, p, NOW, { LEDGER_SPEND_CMD: 'off' });
    assert.equal(r.code, 0);
    assert.match(r.stdout, /^usage-sample MISS \/teamclaude\/[a-z]+ answered 503/);
    const [s] = ledger(d);
    assert.deepEqual([s.t, s.ok], ['sample', false]);
    assert.match(s.error, /answered 503/);
  });
});

test('usage-sample: a failed or malformed spend answer is written as a miss and retried next run', async () => {
  for (const answer of ['S|a|m|2026-12-02|1|1|0.1|1|1\n', 'S|a|m|today|1|1|0.1|1|1\nEND\n', 'S|a|m|2026-12-02|1|1|x|1|1\nEND\n']) {
    const d = fresh();
    await withProxy({ quota: quota(), status: status(), events: [] }, async (p) => {
      await sample(d, p, NOW, { LEDGER_SPEND_CMD: spendCmd(d, answer) });
      const sp = ledger(d).find((l) => l.t === 'spend');
      assert.equal(sp.ok, false, answer);
      await sample(d, p, NOW + 5 * MIN, { LEDGER_SPEND_CMD: spendCmd(d, answer) });
      assert.equal(calls(d), 2, 'a failed read does not wait an hour');
    });
  }
});

test('usage-sample: per-session tokens are kept when the proxy itemises sessions', async () => {
  const d = fresh();
  const items = [{ id: 's1', session: 'abc', client: 'katana', active: true, requests: 4, pins: { unified7d: 0 }, dimensions: { project: 'x' }, tokens: { unified7d: { input: 1, output: 2 } } }];
  await withProxy({ quota: quota(), status: status(items), events: [] }, async (p) => {
    await sample(d, p, NOW, { LEDGER_SPEND_CMD: 'off' });
    const [s] = ledger(d);
    assert.deepEqual(s.items, [{ id: 's1', session: 'abc', client: 'katana', active: true, req: 4, pins: { unified7d: 0 }, dims: { project: 'x' }, tok: { unified7d: { input: 1, output: 2 } } }]);
  });
});

test('usage-sample: the day file follows the local day', () => {
  process.env.TZ = 'America/Los_Angeles';
  assert.equal(localDay(Date.parse('2026-12-03T07:59:00Z')), '2026-12-02');
  assert.equal(localDay(Date.parse('2026-12-03T08:00:00Z')), '2026-12-03');
});

test('newEvents: only events not written before, same-instant ones included once', () => {
  const st = {};
  const a = { ts: '2026-12-02T10:00:00.000Z', kind: 'a', text: '1' };
  const b = { ts: '2026-12-02T10:00:00.000Z', kind: 'b', text: '2' };
  assert.equal(newEvents([a], st).length, 1);
  assert.deepEqual(newEvents([a, b], st).map((e) => e.kind), ['b']);
  assert.equal(newEvents([a, b], st).length, 0);
  assert.equal(newEvents([a, b, { ts: '2026-12-02T10:00:01.000Z', kind: 'c', text: '3' }], st).length, 1);
});

test('wallLine: one line where live_seats reaches 0 and one where it leaves 0; an unknown count changes nothing', () => {
  const st = {};
  assert.equal(wallLine(1, st, NOW), null);
  assert.equal(wallLine(0, st, NOW).state, 'start');
  assert.equal(wallLine(0, st, NOW + MIN), null);
  assert.equal(wallLine(null, st, NOW + MIN), null);
  assert.equal(wallLine(2, st, NOW + 2 * MIN).state, 'end');
});

test('parseSpend: rows need the END marker and numeric fields', () => {
  assert.equal(parseSpend('END\n').length, 0);
  assert.throws(() => parseSpend('S|a|m|2026-12-02|1|1|0|0|0\n'), /END/);
  assert.throws(() => parseSpend('S|a|m|2026-12-02|1|1|0|0\nEND'), /malformed/);
  assert.throws(() => parseSpend('X|a|m|2026-12-02|1|1|0|0|0\nEND'), /malformed/);
});

// ---------- the CHECK
function ledgerDir(lines, day = '2026-12-02') {
  const d = fresh();
  writeFileSync(join(d, `${day}.jsonl`), lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
  return d;
}
const ok = (ms, live = 1) => ({ t: 'sample', v: 1, at: iso(ms), ok: true, live_seats: live });
const miss = (ms) => ({ t: 'sample', v: 1, at: iso(ms), ok: false, error: '/teamclaude/quota answered 503' });
const spend = (ms) => ({ t: 'spend', at: iso(ms), ok: true, rows: [{ key: 'a', model: 'm', day: '2026-12-02', calls: 1, ok: 1, spend: 1.234, in: 1, out: 1 }, { key: 'a', model: 'm', day: '2026-12-01', calls: 1, ok: 1, spend: 9, in: 1, out: 1 }] });
const lc = (dir, now = NOW) => run('usage-ledger.sh', { CHECK_LEDGER_DIR: dir, CHECK_NOW_MS: String(now), TZ: 'UTC' });

test('usage-ledger: a sample in the last 15 min and spend within 2 h is ok, with the hour\'s count, live_seats, walls and today\'s spend', () => {
  const r = lc(ledgerDir([ok(NOW - 13 * MIN), ok(NOW - 8 * MIN), miss(NOW - 6 * MIN), ok(NOW - 3 * MIN), spend(NOW - 20 * MIN)]));
  assert.match(r.line, LINE);
  assert.match(r.line, /^CHECK usage-ledger ok · last sample 17:57 UTC \(3 min ago\), 3 answered in the last hour, 1 missed \(last: \/teamclaude\/quota answered 503\), live_seats 1, walls today 0; gateway spend read 17:40 UTC, today \$1\.23, at \d\d:\d\d · /);
});

test('usage-ledger: no answered sample for over 15 min is a fail, misses or not', () => {
  assert.match(lc(ledgerDir([ok(NOW - 16 * MIN), spend(NOW - 20 * MIN)])).line, /^CHECK usage-ledger fail · no answered sample for 16 min: last sample 17:44 UTC/);
  assert.match(lc(ledgerDir([ok(NOW - 30 * MIN), miss(NOW - 10 * MIN), miss(NOW - 5 * MIN), spend(NOW - 20 * MIN)])).line, /^CHECK usage-ledger fail · no answered sample for 30 min: .*, 2 missed \(last: /);
  assert.match(lc(ledgerDir([miss(NOW - 5 * MIN)])).line, /^CHECK usage-ledger fail · no answered sample in /);
});

test('usage-ledger: no ledger file, or one that does not parse, is a fail', () => {
  assert.match(lc(fresh()).line, /^CHECK usage-ledger fail · no ledger file for 2026-12-02 or 2026-12-01 in /);
  assert.match(lc(ledgerDir([ok(NOW - MIN), '{"t":"sample",'])).line, /^CHECK usage-ledger fail · the ledger in .* does not parse/);
});

test('usage-ledger: spend unread for over 2 h, or never, warns', () => {
  assert.match(lc(ledgerDir([ok(NOW - MIN), spend(NOW - 121 * MIN)])).line, /^CHECK usage-ledger warn · .*gateway spend read 15:59 UTC, today \$1\.23 \(not read for 121 min\)/);
  assert.match(lc(ledgerDir([ok(NOW - MIN)])).line, /^CHECK usage-ledger warn · .*; gateway spend never read in these two days/);
});

test('usage-ledger: an open wall is named; across midnight yesterday\'s file still counts', () => {
  const wall = { t: 'wall', at: iso(NOW - 30 * MIN), state: 'start', live_seats: 0 };
  assert.match(lc(ledgerDir([wall, ok(NOW - MIN, 0), spend(NOW - MIN)])).line, /^CHECK usage-ledger ok · .*live_seats 0, walls today 1 \(one open since 17:30 UTC\);/);
  const mid = Date.parse('2026-12-03T00:05:00Z');
  assert.match(lc(ledgerDir([ok(mid - 7 * MIN), spend(mid - 30 * MIN)], '2026-12-02'), mid).line, /^CHECK usage-ledger ok · last sample 23:58 UTC \(7 min ago\)/);
});
