// scripts/checks/usage-sample.mjs (the usage ledger's sampler) and usage-ledger.sh (its CHECK), against a
// fixture proxy and a fake gateway query (docs/CHECKS.md; JP 2026-12-02 "logging all tokens at all times").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { writeFileSync, readFileSync, existsSync, chmodSync, statSync, mkdirSync, symlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { C, fresh, run, LINE } from '../test-helpers/checks-harness.js';
import { newEvents, parseSpend, wallStep, localDay, absent, seatName, appendDay, writeAll } from '../scripts/checks/usage-sample.mjs';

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
    const body = { '/teamclaude/quota': state.quota, '/teamclaude/status': state.status, '/teamclaude/events': state.eventsBody ?? { events: state.events } }[req.url];
    if (!body || state.down) { res.writeHead(state.down ? 503 : 404); return res.end('{}'); }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try { return await fn(`http://127.0.0.1:${srv.address().port}`); } finally { srv.close(); }
}

// a fake gateway query: prints the answer file, counts its calls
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
  const st = { quota: quota(), status: status(), events: [{ ts: iso(NOW - MIN), kind: 'quota-429', text: 'Quota rejection (429) on "claude3@x.org" — throttling' }] };
  await withProxy(st, async (p) => {
    const r = await sample(d, p, NOW);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^usage-sample ok live_seats 1 seats 1 clients 1 sessions 3; spend 2 rows/);
    const lines = ledger(d);
    const s = lines.find((l) => l.t === 'sample');
    assert.equal(s.ok, true); assert.equal(s.at, iso(NOW));
    assert.equal(s.seats[0].name, 'claude3', 'a seat by its local part, never the address');
    assert.deepEqual(s.seats[0].b.weeklyShared, { u: 1, rem: 0, resetAt: NOW + 2000 });
    assert.deepEqual(s.seats[0].tok, { in: 10, out: 20, cr: 300, cc: 40, req: 5 });
    assert.deepEqual(s.clients, [{ name: 'katana', req: 7, in: 70, out: 700 }]);
    assert.deepEqual(s.sessions.tok, { in: 1, out: 2, cr: 3, cc: 4, reports: 5, ctx: 6 });
    assert.equal(s.items, null, 'no per-session rows unless the proxy itemises them');
    assert.equal(s.proxy.startedAt, '2026-12-02T06:36:46.476Z');
    assert.deepEqual(s.wall, { open: false, since: null });
    assert.deepEqual(lines.find((l) => l.t === 'event'), { t: 'event', at: iso(NOW - MIN), kind: 'quota-429', seat: 'claude3' });
    assert.ok(!JSON.stringify(lines).includes('x.org'), 'no address anywhere on the ledger');
    assert.ok(!JSON.stringify(lines).includes('throttling'), 'no event text on the ledger (#120 r1 #5)');
    const sp = lines.find((l) => l.t === 'spend');
    assert.deepEqual(sp.rows[0], { key: 'lane-a', model: 'gpt-6', day: '2026-12-02', calls: 3, ok: 3, spend: 1.25, in: 100, out: 50 });
    assert.equal(sp.rows[1].key, '(no alias)');
    assert.equal(readFileSync(join(d, 'ledger', '.gitignore'), 'utf8'), '*\n');
    st.events.push({ ts: iso(NOW + 4 * MIN), kind: 'switch', text: 'Switched' });
    await sample(d, p, NOW + 5 * MIN);
    const again = ledger(d);
    assert.equal(again.filter((l) => l.t === 'event').length, 2);
    assert.equal(again.filter((l) => l.t === 'sample').length, 2);
    assert.equal(calls(d), 1);
    await sample(d, p, NOW + 61 * MIN);
    assert.equal(calls(d), 2, 'spend is read again after an hour');
  });
});

test('usage-sample r1 #5: the ledger directory is 0750 and its files 0640; per-session rows are the session id and flat sums only', async () => {
  const d = fresh();
  const items = [{ id: 's1', session: 'abc-123', client: 'katana', active: true, requests: 4, pins: { unified7d: 0 }, dimensions: { project: 'x' },
    conversation: 'secret title', tokens: { unified7d: { input: 1, output: 2, cacheRead: 3, cacheCreation: 4 }, unified7dFable: { input: 10, output: 20, cacheRead: 30, cacheCreation: 40 } } },
  { id: 's2', session: 'bad id with spaces', active: false, requests: 1, tokens: {} }];
  await withProxy({ quota: quota(), status: status(items), events: [] }, async (p) => {
    await sample(d, p, NOW, { LEDGER_SPEND_CMD: 'off' });
    assert.equal(statSync(join(d, 'ledger')).mode & 0o777, 0o750);
    assert.equal(statSync(join(d, 'ledger', '2026-12-02.jsonl')).mode & 0o777, 0o640);
    const s = ledger(d).find((l) => l.t === 'sample');
    assert.deepEqual(s.items, [{ session: 'abc-123', active: true, req: 4, in: 11, out: 22, cr: 33, cc: 44 },
      { session: null, active: false, req: 1, in: 0, out: 0, cr: 0, cc: 0 }]);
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
    assert.deepEqual(s.wall, { open: null, since: null });
  });
});

test('usage-sample r1 #1: a 200 with absent collections is unmeasured (ok false, naming them), never an empty ok sample or a wall', async () => {
  for (const [q, s, want] of [
    [{ live_seats: 0 }, {}, /absent: quota\.accounts, quota\.aggregate, status\.server, status\.sessions, status\.clients, status\.accounts/],
    [{ ...quota(), accounts: undefined }, status(), /absent: quota\.accounts$/],
    [{ ...quota(), ok: false }, status(), /absent: quota\.ok false$/],
    [quota(), { ...status(), clients: undefined }, /absent: status\.clients$/],
  ]) {
    const d = fresh();
    await withProxy({ quota: q, status: s, events: [] }, async (p) => {
      await sample(d, p, NOW, { LEDGER_SPEND_CMD: 'off' });
      const lines = ledger(d);
      assert.equal(lines[0].ok, false, JSON.stringify(q));
      assert.match(lines[0].error, want);
      assert.ok(!lines.some((l) => l.t === 'wall' && l.state === 'start'), 'an unmeasured sample starts no wall');
    });
  }
});

test('usage-sample r1 #6: an over-size reply is a miss; the day file stops at its cap with one overflow marker', async () => {
  const d = fresh();
  await withProxy({ quota: quota(), status: status(), events: [] }, async (p) => {
    await sample(d, p, NOW, { LEDGER_SPEND_CMD: 'off', LEDGER_MAX_BODY: '100' });
    assert.match(ledger(d)[0].error, /answered over 100 bytes/);
    const e = fresh();
    for (let i = 0; i < 4; i++) await sample(e, p, NOW + i * 5 * MIN, { LEDGER_SPEND_CMD: 'off', LEDGER_MAX_DAY_BYTES: '3000' });
    const lines = ledger(e);
    assert.equal(lines.filter((l) => l.t === 'overflow').length, 1, JSON.stringify(lines.map((l) => l.t)));
    assert.ok(statSync(join(e, 'ledger', '2026-12-02.jsonl')).size <= 3000 + 200);
  });
});

test('usage-sample r1 #6: a ledger that cannot be written exits nonzero and leaves the event and spend cursors where they were', async () => {
  const d = fresh();
  await withProxy({ quota: quota(), status: status(), events: [{ ts: iso(NOW - MIN), kind: 'switch', text: 'x' }] }, async (p) => {
    writeFileSync(join(d, 'not-a-dir'), '');
    const r = await sample(d, p, NOW, { LEDGER_DIR: join(d, 'not-a-dir', 'ledger') });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /cannot write the ledger/);
    assert.equal(existsSync(join(d, 'state.json')), false, 'no cursor moved past lines that were never written');
  });
});

test('usage-sample: a failed or malformed spend answer is written as a miss and retried next run', async () => {
  for (const answer of ['S|a|m|2026-12-02|1|1|0.1|1|1\n', 'S|a|m|today|1|1|0.1|1|1\nEND\n', 'S|a|m|2026-12-02|1|1|x|1|1\nEND\n']) {
    const d = fresh();
    await withProxy({ quota: quota(), status: status(), events: [] }, async (p) => {
      await sample(d, p, NOW, { LEDGER_SPEND_CMD: spendCmd(d, answer) });
      assert.equal(ledger(d).find((l) => l.t === 'spend').ok, false, answer);
      await sample(d, p, NOW + 5 * MIN, { LEDGER_SPEND_CMD: spendCmd(d, answer) });
      assert.equal(calls(d), 2, 'a failed read does not wait an hour');
    });
  }
});

test('usage-sample: the day file follows the local day', () => {
  process.env.TZ = 'America/Los_Angeles';
  assert.equal(localDay(Date.parse('2026-12-03T07:59:00Z')), '2026-12-02');
  assert.equal(localDay(Date.parse('2026-12-03T08:00:00Z')), '2026-12-03');
});

test('newEvents: only events not written before, same-instant ones included once; the seat by its local part, no text', () => {
  let st = {};
  const a = { ts: '2026-12-02T10:00:00.000Z', kind: 'a', text: 'Account "claude3@x.org" 5h' };
  const b = { ts: '2026-12-02T10:00:00.000Z', kind: 'b', text: '2' };
  let r = newEvents([a], st, ['claude3@x.org']); st = r.next;
  assert.deepEqual(r.lines, [{ t: 'event', at: a.ts, kind: 'a', seat: 'claude3' }]);
  r = newEvents([a, b], st); st = r.next; assert.deepEqual(r.lines.map((e) => e.kind), ['b']);
  r = newEvents([a, b], st); st = r.next; assert.equal(r.lines.length, 0);
  assert.equal(newEvents([a, b, { ts: '2026-12-02T10:00:01.000Z', kind: 'c', text: '3' }], st).lines.length, 1);
});

test('wallStep r1 #4: start and end; a failed sample is an explicit unknown; the state after it is stated anew with the gap', () => {
  let st = {};
  let r = wallStep(1, st, NOW); st = r.next;
  assert.deepEqual(r.line, { t: 'wall', at: iso(NOW), state: 'clear', after_unknown: null });
  r = wallStep(0, st, NOW + MIN); st = r.next;
  assert.deepEqual([r.line.state, r.obs], ['start', { open: true, since: iso(NOW + MIN) }]);
  r = wallStep(0, st, NOW + 2 * MIN); st = r.next;
  assert.deepEqual([r.line, r.obs.since], [null, iso(NOW + MIN)], 'an open wall carries its start on every sample');
  r = wallStep(null, st, NOW + 3 * MIN); st = r.next;
  assert.deepEqual([r.line.state, r.obs], ['unknown', { open: null, since: null }], 'a failed sample does not bridge');
  r = wallStep(null, st, NOW + 4 * MIN); st = r.next;
  assert.equal(r.line, null, 'one unknown line per gap');
  r = wallStep(0, st, NOW + 5 * MIN); st = r.next;
  assert.deepEqual(r.line, { t: 'wall', at: iso(NOW + 5 * MIN), state: 'start', after_unknown: iso(NOW + 3 * MIN) });
  assert.equal(r.obs.since, iso(NOW + 5 * MIN), 'after a gap the wall is known from where it is seen, not before');
  r = wallStep(2, st, NOW + 6 * MIN); st = r.next;
  assert.deepEqual(r.line, { t: 'wall', at: iso(NOW + 6 * MIN), state: 'end', since: iso(NOW + 5 * MIN) });
});

test('absent and seatName', () => {
  assert.deepEqual(absent(quota(), status(), { events: [] }), []);
  assert.deepEqual(absent(null, null, null), ['quota', 'status', 'events.events']);
  assert.equal(seatName('claude3@techempower.org'), 'claude3');
  assert.equal(seatName('a b<c>@x'), 'a?b?c?');
});

test('parseSpend: rows need the END marker and numeric fields', () => {
  assert.equal(parseSpend('END\n').length, 0);
  assert.throws(() => parseSpend('S|a|m|2026-12-02|1|1|0|0|0\n'), /END/);
  assert.throws(() => parseSpend('S|a|m|2026-12-02|1|1|0|0\nEND'), /malformed/);
  assert.throws(() => parseSpend('X|a|m|2026-12-02|1|1|0|0|0\nEND'), /malformed/);
});

// ---------- the CHECK
function ledgerDir(byDay) {
  const d = fresh();
  for (const [day, lines] of Object.entries(byDay)) {
    writeFileSync(join(d, `${day}.jsonl`), lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
  }
  return d;
}
const ok = (ms, live = 1, wall = { open: false, since: null }) => ({ t: 'sample', v: 2, at: iso(ms), ok: true, live_seats: live, wall });
const miss = (ms) => ({ t: 'sample', v: 2, at: iso(ms), ok: false, error: '/teamclaude/quota answered 503' });
const spend = (ms) => ({ t: 'spend', at: iso(ms), ok: true, rows: [{ key: 'a', model: 'm', day: '2026-12-02', calls: 1, ok: 1, spend: 1.234, in: 1, out: 1 }, { key: 'a', model: 'm', day: '2026-12-01', calls: 1, ok: 1, spend: 9, in: 1, out: 1 }] });
const lc = (dir, now = NOW) => run('usage-ledger.sh', { CHECK_LEDGER_DIR: dir, CHECK_NOW_MS: String(now), TZ: 'UTC' });
const T = '2026-12-02', Y = '2026-12-01';

test('usage-ledger: a sample in the last 15 min and spend within 2 h is ok, with the hour\'s count, live_seats, walls and today\'s spend', () => {
  const r = lc(ledgerDir({ [T]: [ok(NOW - 13 * MIN), ok(NOW - 8 * MIN), miss(NOW - 6 * MIN), ok(NOW - 3 * MIN), spend(NOW - 20 * MIN)] }));
  assert.match(r.line, LINE);
  assert.match(r.line, /^CHECK usage-ledger ok · last sample 17:57 UTC \(3 min ago\), 3 answered in the last hour, 1 missed \(last: \/teamclaude\/quota answered 503\), live_seats 1, walls started today 0; gateway spend read 17:40 UTC, today \$1\.23, at \d\d:\d\d · /);
});

test('usage-ledger r1 #3: no answered sample for over 900 s fails, measured in seconds (15:59 is over)', () => {
  assert.match(lc(ledgerDir({ [T]: [ok(NOW - 959_000), spend(NOW - 20 * MIN)] })).line, /^CHECK usage-ledger fail · no answered sample for 959 s: /);
  assert.match(lc(ledgerDir({ [T]: [ok(NOW - 901_000), spend(NOW - 20 * MIN)] })).line, /^CHECK usage-ledger fail · no answered sample for 901 s/);
  assert.match(lc(ledgerDir({ [T]: [ok(NOW - 900_000), spend(NOW - 20 * MIN)] })).line, /^CHECK usage-ledger ok · /);
  assert.match(lc(ledgerDir({ [T]: [ok(NOW - 30 * MIN), miss(NOW - 10 * MIN), miss(NOW - 5 * MIN), spend(NOW - 20 * MIN)] })).line, /^CHECK usage-ledger fail · no answered sample for 1800 s: .*, 2 missed \(last: /);
  assert.match(lc(ledgerDir({ [T]: [miss(NOW - 5 * MIN)] })).line, /^CHECK usage-ledger fail · no answered sample in /);
});

test('usage-ledger r1 #3: a sample dated ahead of now beyond 60 s fails; within it passes', () => {
  assert.match(lc(ledgerDir({ [T]: [ok(NOW + 2 * MIN), spend(NOW - MIN)] })).line, /^CHECK usage-ledger fail · the newest answered sample is dated 18:02 UTC, 120 s ahead of now/);
  assert.match(lc(ledgerDir({ [T]: [ok(NOW + 30_000), spend(NOW - MIN)] })).line, /^CHECK usage-ledger ok · /);
});

test('usage-ledger r1 #2: no file, today\'s missing after 00:20, a non-regular, unreadable or malformed file fails', () => {
  assert.match(lc(fresh()).line, /^CHECK usage-ledger fail · no ledger file for today \(2026-12-02\) in /);
  assert.match(lc(ledgerDir({ [Y]: [ok(NOW - MIN), spend(NOW - MIN)] })).line, /^CHECK usage-ledger fail · no ledger file for today \(2026-12-02\)/);
  const early = Date.parse('2026-12-02T00:10:00Z');
  assert.match(lc(ledgerDir({ [Y]: [ok(early - 3 * MIN), spend(early - MIN)] }), early).line, /^CHECK usage-ledger ok · /, 'before 00:20 yesterday\'s file carries it');
  const dirAt = ledgerDir({ [T]: [ok(NOW - MIN), spend(NOW - MIN)] }); mkdirSync(join(dirAt, `${Y}.jsonl`));
  assert.match(lc(dirAt).line, /^CHECK usage-ledger fail · 2026-12-01\.jsonl in .* is not a regular file/);
  const link = ledgerDir({ [T]: [ok(NOW - MIN), spend(NOW - MIN)] }); symlinkSync('/etc/hostname', join(link, `${Y}.jsonl`));
  assert.match(lc(link).line, /^CHECK usage-ledger fail · 2026-12-01\.jsonl in .* is not a regular file/);
  if (process.getuid?.() !== 0) {
    const locked = ledgerDir({ [T]: [ok(NOW - MIN), spend(NOW - MIN)], [Y]: [ok(NOW - 1440 * MIN)] }); chmodSync(join(locked, `${Y}.jsonl`), 0);
    assert.match(lc(locked).line, /^CHECK usage-ledger fail · 2026-12-01\.jsonl in .* cannot be read/);
  }
  assert.match(lc(ledgerDir({ [T]: ['{"t":"sample",', ok(NOW - MIN), spend(NOW - MIN)] })).line, /^CHECK usage-ledger fail · 2026-12-02\.jsonl in .* holds 1 malformed line/);
  assert.match(lc(ledgerDir({ [Y]: ['not json', ok(NOW - 1440 * MIN)], [T]: [ok(NOW - MIN), spend(NOW - MIN)] })).line, /^CHECK usage-ledger fail · 2026-12-01\.jsonl in .* holds 1 malformed line/);
});

test('usage-ledger r1 #6: a partial last line (a write cut short) is tolerated', () => {
  const d = ledgerDir({ [T]: [ok(NOW - MIN), spend(NOW - MIN)] });
  writeFileSync(join(d, `${T}.jsonl`), readFileSync(join(d, `${T}.jsonl`), 'utf8') + '{"t":"sample","at":"2026-12-02T1');
  assert.match(lc(d).line, /^CHECK usage-ledger ok · last sample 17:59 UTC/);
});

test('usage-ledger r1 #3: yesterday\'s file is found by the calendar across a DST change', () => {
  // 2026-11-01 was 25 h long in Los Angeles: 01:30 local on 11-02 minus 86400 s is still 11-01 00:30, not 11-01 by
  // chance; the 03-08 spring-forward day (23 h) is where now - 86400 s lands two days back from just after midnight
  const now = Date.parse('2026-03-09T07:10:00Z');   // 00:10 PDT on 03-09; 86400 s earlier is 23:10 PST on 03-07
  const d = ledgerDir({ '2026-03-08': [ok(now - 5 * MIN, 1), { t: 'spend', at: iso(now - 10 * MIN), ok: true, rows: [] }] });
  const r = run('usage-ledger.sh', { CHECK_LEDGER_DIR: d, CHECK_NOW_MS: String(now), TZ: 'America/Los_Angeles' });
  assert.match(r.line, /^CHECK usage-ledger ok · last sample 00:05 PDT/, r.line);
});

test('usage-ledger: spend unread for over 2 h, or never, warns; an overflow today warns', () => {
  assert.match(lc(ledgerDir({ [T]: [ok(NOW - MIN), spend(NOW - 121 * MIN)] })).line, /^CHECK usage-ledger warn · .*gateway spend read 15:59 UTC, today \$1\.23 \(not read for 121 min\)/);
  assert.match(lc(ledgerDir({ [T]: [ok(NOW - MIN)] })).line, /^CHECK usage-ledger warn · .*; gateway spend never read in these two days/);
  assert.match(lc(ledgerDir({ [T]: [ok(NOW - MIN), spend(NOW - MIN), { t: 'overflow', at: iso(NOW - 2 * MIN), limit: 1 }] })).line, /^CHECK usage-ledger warn · .*today's file reached its size cap/);
});

test('usage-ledger r1 #4: an open wall is named from the last sample, however long ago it started', () => {
  const since = iso(NOW - 3 * 1440 * MIN);   // three days ago: in neither file
  const r = lc(ledgerDir({ [T]: [ok(NOW - MIN, 0, { open: true, since }), spend(NOW - MIN)] }));
  assert.match(r.line, /live_seats 0, walls started today 0 \(one open since 18:00 UTC\);/);
  const wall = { t: 'wall', at: iso(NOW - 30 * MIN), state: 'start' };
  assert.match(lc(ledgerDir({ [T]: [wall, ok(NOW - MIN, 0, { open: true, since: iso(NOW - 30 * MIN) }), spend(NOW - MIN)] })).line, /walls started today 1 \(one open since 17:30 UTC\);/);
  const mid = Date.parse('2026-12-03T00:05:00Z');
  assert.match(lc(ledgerDir({ [T]: [ok(mid - 7 * MIN), spend(mid - 30 * MIN)] }), mid).line, /^CHECK usage-ledger ok · last sample 23:58 UTC \(7 min ago\)/);
});

test('usage-sample r2 (1): an events reply with ok:false is unmeasured, like the other two', async () => {
  const d = fresh();
  await withProxy({ quota: quota(), status: status(), eventsBody: { ok: false, events: [] } }, async (p) => {
    await sample(d, p, NOW, { LEDGER_SPEND_CMD: 'off' });
    const l = ledger(d)[0];
    assert.equal(l.ok, false);
    assert.match(l.error, /absent: events\.ok false$/);
  });
});

test('usage-sample r2 (2): an overflow keeps the committed cursors; only the overflow day is noted', async () => {
  const d = fresh();
  const e1 = { ts: iso(NOW - MIN), kind: 'switch', text: 'x' };
  const e2 = { ts: iso(NOW + 4 * MIN), kind: 'switch', text: 'y' };
  await withProxy({ quota: quota(), status: status(), events: [e1] }, async (p) => {
    await sample(d, p, NOW, { LEDGER_SPEND_CMD: 'off' });
  });
  const before = JSON.parse(readFileSync(join(d, 'state.json'), 'utf8'));
  assert.equal(before.lastEventTs, e1.ts);
  const cap = statSync(join(d, 'ledger', `${T}.jsonl`)).size + 10;
  await withProxy({ quota: quota(0), status: status(), events: [e1, e2] }, async (p) => {
    const r = await sample(d, p, NOW + 5 * MIN, { LEDGER_MAX_DAY_BYTES: String(cap) });
    assert.match(r.stdout, /OVERFLOW/);
  });
  const after = JSON.parse(readFileSync(join(d, 'state.json'), 'utf8'));
  assert.deepEqual({ ...after, overflowDay: undefined }, { ...before, overflowDay: undefined }, 'no cursor moved past records never written');
  assert.equal(after.overflowDay, T);
  assert.equal(ledger(d).filter((l) => l.t === 'overflow').length, 1);
});

test('usage-sample r2 (3): a partial tail is cut back before the append, and the CHECK then reads the file whole', async () => {
  const d = fresh();
  mkdirSync(join(d, 'ledger'), { recursive: true });
  const frag = '{"t":"sample","at":"2026-12-02T1';
  writeFileSync(join(d, 'ledger', `${T}.jsonl`), JSON.stringify(ok(NOW - 5 * MIN)) + '\n' + frag);
  await withProxy({ quota: quota(), status: status(), events: [] }, async (p) => {
    const r = await sample(d, p, NOW);
    assert.equal(r.code, 0, r.stderr);
  });
  const text = readFileSync(join(d, 'ledger', `${T}.jsonl`), 'utf8');
  assert.ok(text.endsWith('\n'));
  const lines = text.trim().split('\n').map((l) => JSON.parse(l));   // every line parses: the fragment is gone
  assert.deepEqual(lines.filter((l) => l.t === 'truncated').map((l) => l.bytes), [Buffer.byteLength(frag)]);
  assert.match(lc(join(d, 'ledger')).line, /^CHECK usage-ledger ok · last sample 18:00 UTC/);
});

test('usage-ledger r2 (4): a malformed last line that ends in a newline is malformed, not a write cut short', () => {
  const d = ledgerDir({ [T]: [ok(NOW - MIN), spend(NOW - MIN), '{"t":"sample","at":"2026-12-02T1'] });
  assert.match(lc(d).line, /^CHECK usage-ledger fail · 2026-12-02\.jsonl in .* holds 1 malformed line\(s\)/);
});

test('usage-ledger r2 (5): after a failed sample the wall is unknown from the first failure, not the old open wall', () => {
  const walled = { open: true, since: iso(NOW - 60 * MIN) };
  const r = lc(ledgerDir({ [T]: [ok(NOW - 30 * MIN, 0, walled), miss(NOW - 25 * MIN), miss(NOW - 20 * MIN), spend(NOW - MIN)] }));
  assert.match(r.line, /\(the wall unknown since 17:35 UTC: no answered sample since\)/);
  assert.doesNotMatch(r.line, /one open since/);
  const back = lc(ledgerDir({ [T]: [miss(NOW - 10 * MIN), ok(NOW - MIN, 0, walled), spend(NOW - MIN)] }));
  assert.match(back.line, /\(one open since 17:00 UTC\)/);
});

// a process holding a flock on f while it runs `script` (sh, $1 = f); resolves once it holds the lock, with
// { finished } (wrapped: a promise resolved with a promise would wait for it)
function holdLock(mode, f, script) {
  const d = fresh();
  const ready = join(d, 'ready');
  let done;
  const finished = new Promise((r) => { done = r; });
  execFile('flock', [mode, f, 'sh', '-c', `touch '${ready}'; ${script}`, 'sh', f], { timeout: 30_000 }, (err) => done(err));
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const poll = () => (existsSync(ready) ? resolve({ finished }) : Date.now() - t0 > 10_000 ? reject(new Error('lock not taken')) : setTimeout(poll, 20));
    poll();
  });
}

test('usage-sample r3 (1): the cut-and-append waits for a CHECK reading under its shared lock; the read sees one state throughout', async () => {
  const d = fresh();
  mkdirSync(join(d, 'ledger'), { recursive: true });
  const f = join(d, 'ledger', `${T}.jsonl`);
  writeFileSync(f, JSON.stringify(ok(NOW - 5 * MIN)) + '\n' + '{"t":"sample","at":"2026-12-02T1');
  const r1 = join(d, 'r1'), r2 = join(d, 'r2');
  // a stub CHECK read: the file once, a pause the sampler starts in, the file again, all under one shared lock
  const reader = await holdLock('-s', f, `cat "$1" > '${r1}'; sleep 1.5; cat "$1" > '${r2}'`);
  await withProxy({ quota: quota(), status: status(), events: [] }, async (p) => {
    const r = await sample(d, p, NOW, { LEDGER_SPEND_CMD: 'off' });
    assert.equal(r.code, 0, r.stderr);
  });
  assert.equal(await reader.finished, null);
  assert.equal(readFileSync(r2, 'utf8'), readFileSync(r1, 'utf8'), 'nothing was cut or appended while the read held its lock');
  const lines = readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.t).slice(0, 3), ['sample', 'truncated', 'sample'], 'the sampler wrote once the read was done');
});

test('usage-ledger r3 (1): the CHECK reads under a shared lock: a file held for writing past the wait fails, never a half-written read', async () => {
  const d = ledgerDir({ [T]: [ok(NOW - MIN), spend(NOW - MIN)] });
  const writer = await holdLock('-x', join(d, `${T}.jsonl`), 'sleep 3');
  const r = lc2(d, { CHECK_LEDGER_LOCK_WAIT_S: '1' });
  assert.match(r.line, /^CHECK usage-ledger fail · 2026-12-02\.jsonl in .* stayed locked for writing over 1 s at .*: the sampler is stuck mid-write/);
  await writer.finished;
  assert.match(lc2(d, { CHECK_LEDGER_LOCK_WAIT_S: '1' }).line, /^CHECK usage-ledger ok · /, 'free again, it reads');
});
const lc2 = (dir, extra) => run('usage-ledger.sh', { CHECK_LEDGER_DIR: dir, CHECK_NOW_MS: String(NOW), TZ: 'UTC', ...extra });

test('usage-sample r3 (2): once the day has overflowed, a later batch that would fit is not written either', async () => {
  const d = fresh();
  await withProxy({ quota: quota(), status: status(), events: [] }, async (p) => {
    await sample(d, p, NOW, { LEDGER_SPEND_CMD: 'off' });
  });
  const f = join(d, 'ledger', `${T}.jsonl`);
  const size1 = statSync(f).size;
  assert.ok(size1 > 600, `an answered sample (${size1} bytes) is over the 600 bytes of room left`);
  const cap = String(size1 + 600);
  await withProxy({ quota: quota(), status: status(), events: [] }, async (p) => {
    assert.match((await sample(d, p, NOW + 5 * MIN, { LEDGER_SPEND_CMD: 'off', LEDGER_MAX_DAY_BYTES: cap })).stdout, /OVERFLOW/);
  });
  const committed = readFileSync(join(d, 'state.json'), 'utf8');
  const marked = readFileSync(f, 'utf8');
  // a missed sample is about 200 bytes: it would fit in the room the marker left
  await withProxy({ down: true }, async (p) => {
    const r = await sample(d, p, NOW + 10 * MIN, { LEDGER_SPEND_CMD: 'off', LEDGER_MAX_DAY_BYTES: cap });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^usage-sample MISS .*OVERFLOW/);
  });
  assert.equal(readFileSync(f, 'utf8'), marked, 'nothing after the overflow marker');
  assert.equal(readFileSync(join(d, 'state.json'), 'utf8'), committed, 'the committed cursors stay');
  assert.equal(ledger(d).at(-1).t, 'overflow');
});

test('usage-sample r3 (3): every byte is written or the append fails; a short write never reads as written', () => {
  const d = fresh();
  const dir = join(d, 'ledger');
  const line = { t: 'sample', v: 2, at: iso(NOW), ok: true, live_seats: 1, pad: 'x'.repeat(100) };
  // a writer that takes at most 7 bytes a call: the loop finishes the record
  const trickle = (fd, b, off, len) => writeSync(fd, b, off, Math.min(len, 7));
  assert.deepEqual(appendDay(dir, T, [line], {}, NOW, { write: trickle }), { written: true });
  assert.deepEqual(readFileSync(join(dir, `${T}.jsonl`), 'utf8'), JSON.stringify(line) + '\n');
  // a writer that stops after 10 bytes (the disk is full): the append throws, so the caller writes no state
  let left = 10;
  const full = (fd, b, off, len) => { const n = Math.min(len, left); left -= n; return n ? writeSync(fd, b, off, n) : 0; };
  assert.throws(() => appendDay(dir, T, [line], {}, NOW + MIN, { write: full }), /short write: 10 of \d+ bytes/);
  // the next run cuts the 10-byte fragment back and writes whole lines
  assert.deepEqual(appendDay(dir, T, [line], {}, NOW + 2 * MIN), { written: true });
  const after = ledger(d);
  assert.deepEqual(after.map((l) => l.t), ['sample', 'truncated', 'sample']);
  assert.equal(after[1].bytes, 10);
  // the overflow marker goes through the same loop: a short marker throws and no overflowDay is returned
  left = 5;
  assert.throws(() => appendDay(dir, T, [line], {}, NOW + 3 * MIN, { write: full, maxDay: 10 }), /short write: 5 of/);
  left = 1e9;
  assert.deepEqual(appendDay(dir, T, [line], {}, NOW + 4 * MIN, { write: trickle, maxDay: 10 }), { written: false, overflowDay: T });
  assert.equal(ledger(d).at(-1).t, 'overflow');
  // writeAll on its own: a writer that returns 0 at once
  assert.throws(() => writeAll(1, 'abc', () => 0), /short write: 0 of 3 bytes/);
});
