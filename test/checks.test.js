// scripts/checks/*: the CHECK timers (docs/CHECKS.md). Each script runs for real against fixtures:
// a quota JSON file, a canned per-host probe, canned psql output, state files, and the real new and
// old claude wrappers for the probe.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFile, spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, mkdirSync, rmSync, utimesSync, copyFileSync, existsSync, symlinkSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { C, fresh, BASE_ENV, run, LINE } from '../test-helpers/checks-harness.js';
import { SELF, pw, OK, withServer, home, sha, probe, NEW_WRAPPER } from '../test-helpers/checks-probe.js';
// ---------- pool-quota
const NOW = 1_794_680_000_000; // a fixed instant; the line's clock times are read in TZ=UTC
const PQH = 3_600_000;
// every time on the line carries its zone (round 1 of PR 95): under TZ=UTC that is " UTC"
const hm = (ms) => new Date(ms).toLocaleString('en-US', { weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'UTC' }).replace(',', '') + ' UTC';
const seat = (name, fiveUtil, weekUtil, extra = {}) => ({
  name, type: 'oauth', disabled: false, status: 'active',
  buckets: {
    fiveHour: fiveUtil == null ? null : { utilization: fiveUtil, remaining: 1 - fiveUtil, resetAt: NOW + PQH },
    weeklyShared: { utilization: weekUtil, remaining: 1 - weekUtil, resetAt: NOW + 24 * PQH },
  },
  ...extra,
});
const at = (s, bucket, ms) => { s.buckets[bucket].resetAt = ms; return s; };
const quota = (five, week, accounts, extra = {}) => ({ aggregate: { fiveHour: { remaining: five }, weeklyShared: { remaining: week } }, accounts, ...extra });
function pq(body, extraEnv = {}) {
  const f = join(fresh(), 'q.json');
  writeFileSync(f, typeof body === 'string' ? body : JSON.stringify(body));
  return run('pool-quota.sh', { CHECK_QUOTA_FILE: f, CHECK_NOW_MS: String(NOW), TZ: 'UTC', ...extraEnv });
}

test('pool-quota: two seats serving is ok; each serving seat shows its 5h and week; no email in the line', () => {
  const r = pq(quota(0.8, 0.6, [seat('a@x.org', 0.1, 0.2), seat('b@x.org', null, 0.5)]));
  assert.equal(r.status, 0);
  assert.match(r.line, LINE);
  assert.match(r.line, /^CHECK pool-quota ok · serving 2 of 2 seats: a \(5h 10%, week 20% used\), b \(5h \?, week 50% used\); 5h 80% left, week 60% left, at \d\d:\d\d UTC · a seat notice is not a wall while a seat serves · /);
  assert.doesNotMatch(r.line, /@/);
  assert.equal(readFileSync(join(r.state, 'pool-quota.line'), 'utf8').trim(), r.line);
});

test('pool-quota: one seat serving warns and names when each week-spent seat comes back, soonest first, grouped by minute', () => {
  const t1 = NOW + 10 * PQH, t2 = NOW + 30 * PQH;
  const r = pq(quota(0.86, 0.13, [
    at(seat('claude3@x.org', 0.3, 1), 'weeklyShared', t2 + 1000), // 1 s from jp's reset: same group (2026-11-19 it vanished)
    at(seat('jp@x.org', 0, 1), 'weeklyShared', t2),
    at(seat('claude2@x.org', 0, 0.99), 'weeklyShared', t1),
    seat('claude6', 0.66, 0.11),
  ], { live_seats: 1 }));
  assert.match(r.line, new RegExp(`^CHECK pool-quota warn · serving 1 of 4 seats: claude6 \\(5h 66%, week 11% used\\); week-spent, back: claude2 ${hm(t1)}, claude3 jp ${hm(t2)}; 5h 86% left, week 13% left \\(one seat serves; week at or under 15%\\)`), r.line);
});

test('pool-quota: no seat serving is a fail that names the first seat back, 5h-full seats included', () => {
  const r = pq(quota(0.5, 0.2, [
    at(seat('six', 0.98, 0.2), 'fiveHour', NOW + 2 * PQH),
    at(seat('two@x.org', 0.1, 0.98), 'weeklyShared', NOW + 5 * PQH),
  ], { live_seats: 0 }));
  assert.equal(r.status, 0, 'a check never gates, even on fail');
  assert.match(r.line, new RegExp(`^CHECK pool-quota fail · serving 0 of 2 seats, first back ${hm(NOW + 2 * PQH)}; 5h-full, back: six ${hm(NOW + 2 * PQH)}; week-spent, back: two ${hm(NOW + 5 * PQH)}; .*\\(no seat serves: a wall\\)`), r.line);
});

test('pool-quota: the servable 5h figure decides the 5h warning when the proxy reports it; the raw one otherwise', () => {
  const body = quota(0.86, 0.6, [seat('a', 0.2, 0.5), seat('b', 0.1, 0.4)]);
  body.aggregate.fiveHour.servableRemaining = 0.05;
  let r = pq(body);
  assert.match(r.line, /^CHECK pool-quota warn · .*; 5h servable 5% \(raw 86%\), week 60% left \(5h servable under 15%\)/, r.line);
  r = pq(quota(0.14, 0.5, [seat('a', 0.86, 0.5), seat('b', 0.1, 0.5)]));
  assert.match(r.line, /^CHECK pool-quota warn · .*; 5h 14% left, week 50% left \(5h servable under 15%\)/);
  r = pq(quota(0.15, 0.151, [seat('a', 0.85, 0.7), seat('b', 0.1, 0.5)]));
  assert.match(r.line, /^CHECK pool-quota ok /, '5h exactly 15% and week just over 15% are ok');
  r = pq(quota(0.8, 0.29, [seat('a', 0.2, 0.7), seat('b', 0.2, 0.7)]));
  assert.match(r.line, /^CHECK pool-quota ok · .*week 29% left, /, 'the old 30% weekly floor no longer warns (7-day cap 100%)');
});

// Round 2 of PR 95 (Sen 06:24 Sun): the count is the seats the line can NAME as serving; live_seats never overrides it.
// A disagreement is said in the line and warns.
test('pool-quota: the named serving seats are the count; a live_seats that disagrees is said and warns, never overrides', () => {
  let r = pq(quota(0.8, 0.6, [seat('a', 0.1, 0.2), seat('b', 0.1, 0.2)], { live_seats: 1 }));
  assert.match(r.line, /^CHECK pool-quota warn · serving 2 of 2 seats: a .*, b .*\(proxy reports 1 live, the seats read 2 serving\)/, r.line);
  r = pq(quota(0.8, 0.6, [seat('a', 0.1, 0.2), seat('b', 0.1, 0.2)], { live_seats: 2 }));
  assert.match(r.line, /^CHECK pool-quota ok · serving 2 of 2 seats/, 'agreeing counts are ok');
  assert.doesNotMatch(r.line, /proxy reports/, 'no disagreement note when the counts agree');
  r = pq(quota(0.8, 0.6, [seat('a', 0.1, 0.2), seat('b', 0.1, 0.2)], { live_seats: 'many' }));
  assert.match(r.line, /^CHECK pool-quota ok · serving 2 of 2 seats/, 'no live_seats: the seats alone');
});

test('pool-quota: the proxy serving none while the seats read two serving warns with both counts, naming the seats', () => {
  const r = pq(quota(0.8, 0.6, [seat('a', 0.1, 0.2), seat('b', 0.1, 0.2), at(seat('c', 0.1, 1), 'weeklyShared', NOW + 3 * PQH)], { live_seats: 0 }));
  assert.match(r.line, new RegExp(`^CHECK pool-quota warn · serving 2 of 3 seats: a \\(5h 10%, week 20% used\\), b .*; week-spent, back: c ${hm(NOW + 3 * PQH)}; .*\\(proxy reports 0 live, the seats read 2 serving\\)`), r.line);
});

// Round 2 of PR 95, finding 1: an unknown-only pool can never read as serving, whatever live_seats says.
test('pool-quota: every seat\'s week unknown with live_seats 2 reads warn/unknown, never serving', () => {
  const unk = (n) => { const s = seat(n, 0.1, 0.5); s.buckets.weeklyShared.utilization = null; return s; };
  const r = pq(quota(0.8, 0.6, [unk('u1'), unk('u2')], { live_seats: 2 }));
  assert.match(r.line, /^CHECK pool-quota warn · serving 0 of 2 seats; weekly use unknown \(never counted serving or spent\): u1 u2; .*\(no seat known to serve: weekly use unknown; proxy reports 2 live, the seats read 0 serving\)/, r.line);
  assert.doesNotMatch(r.line, /u1 \(5h|serving [12] of/, 'an unknown seat was called serving');
});

// Round 2 of PR 95, finding 2: the diff flipped pool-quota.sh to 100644; a check a unit runs must stay executable in git.
test('units: every check script a unit runs is executable in git (mode 100755)', () => {
  const ls = spawnSync('git', ['ls-files', '-s', '--', 'scripts/checks/*.sh'], { cwd: join(C, '..', '..'), encoding: 'utf8' });
  assert.equal(ls.status, 0, ls.stderr);
  const modes = Object.fromEntries(ls.stdout.trim().split('\n').map((l) => { const [mode, , , path] = l.split(/\s+/); return [path.replace('scripts/checks/', ''), mode]; }));
  for (const svc of readdirSync(join(C, 'systemd')).filter((f) => f.endsWith('.service'))) {
    const m = /^ExecStart=%h\/\.local\/libexec\/teamclaude-checks\/(\S+\.sh)$/m.exec(readFileSync(join(C, 'systemd', svc), 'utf8'));
    if (!m) continue;
    assert.equal(modes[m[1]], '100755', `${m[1]} (run by ${svc}) is ${modes[m[1]] ?? 'not tracked'} in git`);
  }
});

test('pool-quota: a week-spent seat whose 5 hours are also full comes back at the later reset; unknown if either is unknown', () => {
  const wk1 = NOW + 1 * PQH, f2 = NOW + 2 * PQH;
  let r = pq(quota(0.5, 0.5, [seat('a', 0.1, 0.2), seat('b', 0.1, 0.2), at(at(seat('both', 0.99, 0.99), 'weeklyShared', wk1), 'fiveHour', f2)]));
  assert.match(r.line, new RegExp(`week-spent, back: both ${hm(f2)}; `), r.line);
  r = pq(quota(0.5, 0.5, [seat('a', 0.1, 0.2), seat('b', 0.1, 0.2), at(at(seat('both', 0.99, 0.99), 'weeklyShared', f2), 'fiveHour', wk1)]));
  assert.match(r.line, new RegExp(`week-spent, back: both ${hm(f2)}; `), 'the week resetting later wins too');
  r = pq(quota(0.5, 0.5, [seat('a', 0.1, 0.2), seat('b', 0.1, 0.2), at(at(seat('both', 0.99, 0.99), 'weeklyShared', wk1), 'fiveHour', null)]));
  assert.match(r.line, /week-spent, back: both \?; /, r.line);
  r = pq(quota(0.5, 0.5, [seat('a', 0.1, 0.2), seat('b', 0.1, 0.2), at(at(seat('wkonly', 0.5, 0.99), 'weeklyShared', wk1), 'fiveHour', f2)]));
  assert.match(r.line, new RegExp(`week-spent, back: wkonly ${hm(wk1)}; `), 'a 5h bucket with room does not delay the return');
  r = pq(quota(0.5, 0.5, [at(at(seat('both', 0.99, 0.99), 'weeklyShared', wk1), 'fiveHour', f2)], { live_seats: 0 }));
  assert.match(r.line, new RegExp(`serving 0 of 1 seats, first back ${hm(f2)}; `), 'first back uses the same later reset');
});

test('pool-quota: an empty or domain-only name prints as ? and never shifts the serving entry', () => {
  const r = pq(quota(0.8, 0.6, [seat('', 0.1, 0.2), seat('@x.org', 0.3, 0.4)]));
  assert.match(r.line, /serving 2 of 2 seats: \? \(5h 10%, week 20% used\), \? \(5h 30%, week 40% used\); /, r.line);
});

test('pool-quota: hostile names in the 5h-full and week-spent groups are reduced; unknown times group last', () => {
  const r = pq(quota(0.5, 0.5, [seat('a', 0.1, 0.2), seat('b', 0.1, 0.2),
    at(seat('\u001b]0;x\u0007f5@x.org', 0.98, 0.2), 'fiveHour', NOW + PQH),
    at(seat('w\nk@x.org', 0.1, 0.99), 'weeklyShared', null),
    at(seat('zz', 0.1, 0.99), 'weeklyShared', 'soon'),
    at(seat('early', 0.1, 0.99), 'weeklyShared', NOW + 2 * PQH)]));
  assert.doesNotMatch(r.stdout, /[\x00-\x09\x0b-\x1f\x7f]/);
  assert.equal(r.stdout.trim().split('\n').length, 1);
  assert.match(r.line, new RegExp(`5h-full, back: \\?\\?0\\?x\\?f5 ${hm(NOW + PQH)}; week-spent, back: early ${hm(NOW + 2 * PQH)}, w\\?k zz \\?; `), r.line);
});

test('pool-quota: 5 hours at exactly 97 % is full; just under serves', () => {
  let r = pq(quota(0.5, 0.5, [seat('a', 0.1, 0.2), seat('b', 0.1, 0.2), at(seat('edge', 0.97, 0.2), 'fiveHour', NOW + PQH)]));
  assert.match(r.line, new RegExp(`serving 2 of 3 seats: a .*; 5h-full, back: edge ${hm(NOW + PQH)}; `), r.line);
  r = pq(quota(0.5, 0.5, [seat('a', 0.1, 0.2), seat('b', 0.1, 0.2), seat('edge', 0.969, 0.2)]));
  assert.match(r.line, /serving 3 of 3 seats: .*edge \(5h 97%, week 20% used\)/, r.line);
});

test('pool-quota: a low weekly pool with seats serving warns and never fails (the weekly fail is gone)', () => {
  const r = pq(quota(0.8, 0.04, [seat('a', 0.1, 0.9), seat('b', 0.1, 0.95)]));
  assert.match(r.line, /^CHECK pool-quota warn · serving 2 of 2 seats: .*week 4% left \(week at or under 15%\)/, r.line);
});

// Round 1 of PR 95: the zone is on every time, in the host's own zone (a lane elsewhere reads it unambiguously).
test('pool-quota: every time carries the host\'s zone, in a non-UTC zone too', () => {
  const t1 = NOW + 10 * PQH;
  const body = quota(0.5, 0.5, [seat('a', 0.1, 0.2), at(seat('wk', 0.1, 1), 'weeklyShared', t1)]);
  const la = new Date(t1).toLocaleString('en-US', { weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'America/Los_Angeles', timeZoneName: 'short' }).replace(',', '');
  const r = pq(body, { TZ: 'America/Los_Angeles' });
  assert.match(r.line, new RegExp(`week-spent, back: wk ${la.replace(/ (PST|PDT)$/, ' $1')}; `), r.line);
  assert.match(r.line, /, at \d\d:\d\d P[SD]T · /, r.line);
});

// Round 1 of PR 95: a weekly use that is not reported is UNKNOWN, never serving and never spent (missing quota is not
// evidence of exhaustion, and a retained reset must not become a "back at" time).
test('pool-quota: a seat whose weekly use is missing or not a number is unknown, never serving nor week-spent', () => {
  for (const bad of [null, 'x', undefined]) {
    const odd = seat('odd@x.org', 0.1, 0.5);
    if (bad === undefined) delete odd.buckets.weeklyShared; else odd.buckets.weeklyShared.utilization = bad;
    const r = pq(quota(0.8, 0.6, [seat('a', 0.1, 0.2), seat('b', 0.1, 0.3), odd]));
    assert.match(r.line, /^CHECK pool-quota ok · serving 2 of 3 seats: a .*, b [^;]*; weekly use unknown \(never counted serving or spent\): odd; /, `${bad}: ${r.line}`);
    assert.doesNotMatch(r.line, /week-spent/, `${bad}: an unknown week was called spent`);
    assert.doesNotMatch(r.line, /odd \(5h/, `${bad}: an unknown week was called serving`);
  }
  // alone in the pool it is not a serving seat, nor a proven wall: unknown, a warn, with nothing called back
  const odd = seat('odd', 0.1, 0.5); odd.buckets.weeklyShared.utilization = null;
  const r = pq(quota(0.8, 0.6, [odd]));
  assert.match(r.line, /^CHECK pool-quota warn · serving 0 of 1 seats; weekly use unknown \(never counted serving or spent\): odd; .*\(no seat known to serve: weekly use unknown\)/, r.line);
});

// Round 1 of PR 95 / the 2026-11-19 shape the check exists for: every seat's week spent, their 5-hour windows empty, so
// the raw 5h figure reads high (0.82) while nothing can serve. That is a FAIL, with live_seats 0 and without it.
test('pool-quota: the 11-19 shape (every week spent, every 5h window empty, raw 5h high) is a fail, with or without live_seats', () => {
  const seats = () => [
    at(seat('claude@x.org', 0, 1), 'weeklyShared', NOW + 20 * PQH),
    at(seat('claude2@x.org', 0, 0.99), 'weeklyShared', NOW + 30 * PQH),
    at(seat('claude3@x.org', 0, 1), 'weeklyShared', NOW + 44 * PQH),
    at(seat('claude6', 0, 0.985), 'weeklyShared', NOW + 50 * PQH),
  ];
  for (const extra of [{ live_seats: 0 }, {}]) {
    const r = pq(quota(0.82, 0.01, seats(), extra));
    assert.match(r.line, new RegExp(`^CHECK pool-quota fail · serving 0 of 4 seats, first back ${hm(NOW + 20 * PQH)}; week-spent, back: claude ${hm(NOW + 20 * PQH)}, claude2 ${hm(NOW + 30 * PQH)}, claude3 ${hm(NOW + 44 * PQH)}, claude6 ${hm(NOW + 50 * PQH)}; 5h 82% left, week 1% left \\(no seat serves: a wall; week at or under 15%\\)`), `${JSON.stringify(extra)}: ${r.line}`);
  }
});

test('pool-quota: a reset time that is missing or insane prints as ?', () => {
  for (const bad of ['soon', -1, 0, 1e20, null]) {
    const r = pq(quota(0.5, 0.5, [seat('a', 0.1, 0.2), seat('b', 0.1, 0.2), at(seat('c', 0.1, 1), 'weeklyShared', bad)]));
    assert.match(r.line, /week-spent, back: c \?; /, `resetAt ${bad}: ${r.line}`);
  }
});

test('pool-quota: a bucket reset more than 15 min ago that still shows usage is stale and warns', () => {
  const stale = at(seat('old@x.org', 0.4, 0.2), 'fiveHour', NOW - 16 * 60_000);
  const recent = at(seat('new@x.org', 0.4, 0.2), 'fiveHour', NOW - 10 * 60_000);
  const r = pq(quota(0.8, 0.6, [stale, recent]));
  assert.match(r.line, /^CHECK pool-quota warn · .*\(stale buckets: old\)/);
});

test('pool-quota: seat names cannot carry control characters into the line', () => {
  const r = pq(quota(0.5, 0.5, [seat('\u001b[2J\u001b[Hspoof@x.org', 0.1, 0.1), seat('ok', 0.1, 0.1), seat('re\nx@x.org', 0.1, 0.1, { status: 'bad\u0007' })]));
  assert.equal(r.status, 0);
  assert.doesNotMatch(r.stdout, /[\x00-\x09\x0b-\x1f\x7f]/);
  assert.equal(r.stdout.trim().split('\n').length, 1);
  assert.match(r.line, /serving 2 of 3 seats: \?\?2J\?\?Hspoof \(5h 10%, week 10% used\), ok .*, not active: re\?x=bad\?, /);
});

test('pool-quota: disabled seats are ignored; a seat not active is named and does not count as serving', () => {
  const r = pq(quota(0.8, 0.6, [seat('off@x.org', 0.1, 0.1, { disabled: true }), seat('a', 0.1, 0.1), seat('b', 0.1, 0.1), seat('re@x.org', 0.1, 0.1, { status: 'needs-reauth' })]));
  assert.match(r.line, /^CHECK pool-quota ok · serving 2 of 3 seats: a .*, b .*, not active: re=needs-reauth, /);
  assert.doesNotMatch(r.line, /off/);
});

test('pool-quota: no aggregate, bad JSON or no endpoint is a fail line (exit 0: a check never gates)', () => {
  for (const body of ['{"accounts":[]}', 'not json',
    '{"aggregate":{"fiveHour":{"remaining":0.8},"weeklyShared":{"remaining":0.8}},"accounts":[]}\n{}',
    '{"aggregate":{"fiveHour":{"remaining":0.8},"weeklyShared":{"remaining":0.8}},"accounts":[]}\n{"aggregate":{"fiveHour":{"remaining":0.8},"weeklyShared":{"remaining":0.8}},"accounts":[]}', '{"aggregate":{"fiveHour":{"remaining":"x"},"weeklyShared":{"remaining":0.5}}}']) {
    const r = pq(body);
    assert.equal(r.status, 0, body);
    assert.match(r.line, /^CHECK pool-quota fail · quota endpoint answered without aggregate numbers/);
  }
  const r = run('pool-quota.sh', { CHECK_QUOTA_URL: 'http://127.0.0.1:1/teamclaude/quota' });
  assert.equal(r.status, 0);
  assert.match(r.line, /^CHECK pool-quota fail · quota endpoint http:\/\/127\.0\.0\.1:1\/teamclaude\/quota did not answer/);
});

// JP 2026-11-27 13:0x: a seat's touch follows its reset within a minute. The line shows each seat's last reset
// and its touch, and warns when a touch came more than 60 s after the reset, or has not come and nothing says why.
// The lead's ruling on PR 108 round 1: per seat, "reset HH:MM, touch HH:MM, lag Ns", or "reset unknown, slot HH:MM
// starts it", or "reset unknown, no touch planned (<why>)". Every seat is listed.
const hhmm = (/** @type {number} */ t) => new Date(t).toISOString().slice(11, 16);
// A touched reset is lastResetAt with its touch; a reset with no touch (yet) is pendingResetAt, newer than the
// seat's last successful one (5 h before, touched +10 s), which the line then does not show (round 3 ruling).
const follow = (name, resetAgoMs, lagS, note = null, by = 'stagger') => (lagS == null ? {
  name, slot: null, nextTouchAt: null, last: null,
  lastResetAt: iso(NOW - resetAgoMs - 5 * 3_600_000), touchedAt: iso(NOW - resetAgoMs - 5 * 3_600_000 + 10_000),
  touchLagSeconds: 10, touchedBy: 'stagger', pendingResetAt: iso(NOW - resetAgoMs), followNote: note, nextFollowAt: null,
} : {
  name, slot: null, nextTouchAt: null, last: null,
  lastResetAt: iso(NOW - resetAgoMs), touchedAt: iso(NOW - resetAgoMs + lagS * 1000), pendingResetAt: null,
  touchLagSeconds: lagS, touchedBy: by, followNote: note, nextFollowAt: null,
});
const unknown = (name, slot, last = null) => ({
  name, slot, nextTouchAt: null, last, lastResetAt: null, touchedAt: null, touchLagSeconds: null, touchedBy: null, followNote: null, nextFollowAt: null,
});

test('pool-quota: the line lists every seat: its reset and touch, or what starts it when its reset is unknown; on time is ok', () => {
  const body = quota(0.8, 0.6, [seat('a@x.org', 0.1, 0.2), seat('b@x.org', 0.1, 0.2)]);
  body.stagger = { enabled: true, seats: [
    follow('claude2@x.org', 600_000, 10),
    follow('claude8@x.org', 900_000, 5, 'window started by a request', 'request'),
    follow('claude5@x.org', 30_000, null),           // reset 30 s ago: the touch is still due, not late
    { ...unknown('claude7@x.org', null), nextFollowAt: iso(NOW + 3_600_000) }, // a known reset ahead
    unknown('claude6', '04:30'),
    unknown('claude3@x.org', null, 'no slot today (weekly limit reached)'),
  ] };
  const r = pq(body, { TZ: 'UTC' });
  assert.match(r.line, LINE);
  const t = (/** @type {number} */ ms) => hhmm(NOW - ms);
  assert.ok(r.line.startsWith('CHECK pool-quota ok · '), r.line);
  assert.ok(r.line.includes(`, touches: claude2 reset ${t(600_000)}, touch ${hhmm(NOW - 600_000 + 10_000)}, lag 10s; `
    + `claude8 reset ${t(900_000)}, touch ${hhmm(NOW - 900_000 + 5_000)}, lag 5s (window started by a request); `
    + `claude5 reset ${t(30_000)}, touch due; claude7 reset ${hhmm(NOW + 3_600_000)}, touch due; `
    + 'claude6 reset unknown, slot 04:30 starts it; claude3 reset unknown, no touch planned (weekly limit reached), at '), r.line);
  assert.doesNotMatch(r.line, /@/);
});

test('pool-quota: a touch more than 60 s after its reset, or missing past 60 s whatever its note, warns and names the seat', () => {
  const body = quota(0.8, 0.6, [seat('a@x.org', 0.1, 0.2), seat('b@x.org', 0.1, 0.2)]);
  body.stagger = { enabled: true, seats: [
    follow('claude2@x.org', 600_000, 60),           // exactly 60 s: on time
    follow('claude6', 1_800_000, 75),
    follow('claude4@x.org', 180_000, null),
    follow('claude9@x.org', 240_000, null, 'touch failed: 529 overloaded'),
    follow('claude3@x.org', 300_000, null, 'left (weekly limit reached)'),
  ] };
  const r = pq(body, { TZ: 'UTC' });
  assert.match(r.line, /^CHECK pool-quota warn · serving 2 of 2 seats: .*\(touch late: claude6 \+75s; touch missing: claude4 claude9 claude3\), /, r.line);
  assert.match(r.line, /touches: claude2 reset \d\d:\d\d, touch \d\d:\d\d, lag 60s; claude6 reset \d\d:\d\d, touch \d\d:\d\d, lag 75s; claude4 reset \d\d:\d\d, no touch; claude9 reset \d\d:\d\d, no touch \(touch failed: 529 overloaded\); claude3 reset \d\d:\d\d, no touch \(left \(weekly limit reached\)\), at /, r.line);
  body.stagger = { enabled: false };
  assert.match(pq(body).line, /^CHECK pool-quota ok · .*, touches: stagger off, at /);
});

test('pool-quota: a reset that is not today carries its weekday, so a weekly reset days away does not read as today', () => {
  // the lead, 2026-11-27 17:3x: "Sat 14:00" style for any reset not today. NOW is Sat 18:13 UTC.
  const body = quota(0.8, 0.6, [seat('a@x.org', 0.1, 0.2), seat('b@x.org', 0.1, 0.2)]);
  body.stagger = { enabled: true, seats: [
    { ...unknown('claude3@x.org', null), nextFollowAt: iso(Date.UTC(2026, 10, 16, 22, 59)) }, // Mon 22:59
    { ...unknown('claude2@x.org', null), nextFollowAt: iso(NOW + 3_600_000) },              // today 19:13
    follow('claude@x.org', 30 * 3_600_000, 11),                                             // Fri 12:13
  ] };
  const r = pq(body, { TZ: 'UTC' });
  assert.ok(r.line.includes('touches: claude3 reset Mon 22:59, touch due; claude2 reset 19:13, touch due; '
    + 'claude reset Fri 12:13, touch Fri 12:13, lag 11s, at '), r.line);
});

// ---------- proxy-wrapper (assessment, with a canned probe)

test('proxy-wrapper: all forwarders up and every claude fails closed is ok', () => {
  const r = pw({ [SELF]: OK, waki: OK, kat: 'proxy=200 wrapper=envsh-pool claude=0 direct=0' });
  assert.equal(r.status, 0);
  assert.match(r.line, new RegExp(`^CHECK proxy-wrapper ok · ${SELF} :3456 200, wrapper refuses, 0 claude running; waki :3456 200, wrapper refuses, 0 claude running; kat :3456 200, wrapper envsh-pool, 0 claude running, at `));
});

test('proxy-wrapper: another host down or unreachable warns; this host down fails', () => {
  let r = pw({ [SELF]: OK, waki: 'proxy=000 wrapper=refuses claude=0 direct=0' });
  assert.equal(r.status, 0); assert.match(r.line, /^CHECK proxy-wrapper warn · waki forwarder 000 — /);
  r = pw({ [SELF]: OK, waki: '' });
  assert.match(r.line, /^CHECK proxy-wrapper warn · waki unreachable — /);
  r = pw({ [SELF]: 'proxy=502 wrapper=refuses claude=0 direct=0', waki: OK });
  assert.equal(r.status, 0); assert.match(r.line, new RegExp(`^CHECK proxy-wrapper fail · ${SELF} forwarder 502 — `));
});

test('proxy-wrapper: a claude that would run outside the pool warns', () => {
  for (const state of ['envsh-off', 'none']) {
    const r = pw({ [SELF]: OK, waki: `proxy=200 wrapper=${state} claude=0 direct=0` });
    assert.equal(r.status, 0);
    assert.match(r.line, new RegExp(`^CHECK proxy-wrapper warn · waki claude can run outside the pool \\(${state}\\) — `), state);
  }
});

test('proxy-wrapper: a probe that exits non-zero is unreachable even if its line looks healthy', () => {
  const d = fresh(); const p = join(d, 'probe');
  writeFileSync(p, `#!/bin/sh\necho 'proxy=200 wrapper=refuses'\nexit 1\n`); chmodSync(p, 0o755);
  const r = run('proxy-wrapper.sh', { CHECK_HOSTS: 'waki', CHECK_PROBE: p });
  assert.match(r.line, /^CHECK proxy-wrapper warn · waki unreachable/);
});

test('proxy-wrapper: an env.sh whose NO_PROXY skips the pool warns', () => {
  const r = pw({ [SELF]: OK, kat: 'proxy=200 wrapper=envsh-bypass claude=0 direct=0' });
  assert.match(r.line, /^CHECK proxy-wrapper warn · kat env\.sh NO_PROXY lets claude skip the pool — /);
});

test('proxy-wrapper: an env.sh that cannot be read without running it warns', () => {
  const r = pw({ [SELF]: OK, kat: 'proxy=200 wrapper=envsh-unverifiable claude=0 direct=0' });
  assert.match(r.line, /^CHECK proxy-wrapper warn · kat env\.sh cannot be read without running it — /);
});

test('proxy-wrapper: a wrapper that is not the reviewed one warns', () => {
  const r = pw({ [SELF]: OK, waki: 'proxy=200 wrapper=wrapper-1b2c3d4e claude=0 direct=0' });
  assert.match(r.line, /^CHECK proxy-wrapper warn · waki ~\/\.cargo\/bin\/claude is not the reviewed wrapper \(wrapper-1b2c3d4e\) — /);
});

test('proxy-wrapper: the probe is handed the reviewed wrapper\'s sha256', () => {
  const d = fresh(); const p = join(d, 'probe'); const seen = join(d, 'seen');
  writeFileSync(p, `#!/bin/sh\necho "$2" > '${seen}'\necho 'proxy=200 wrapper=refuses'\n`); chmodSync(p, 0o755);
  run('proxy-wrapper.sh', { CHECK_HOSTS: 'waki', CHECK_PROBE: p });
  assert.equal(readFileSync(seen, 'utf8').trim(), sha(NEW_WRAPPER));
});

test('proxy-wrapper: a garbled probe line counts as unreachable', () => {
  const r = pw({ [SELF]: OK, waki: 'proxy=200 wrapper=refuses; rm -rf /' });
  assert.match(r.line, /^CHECK proxy-wrapper warn · waki unreachable/);
});

// ---------- proxy-probe (runs the real wrappers)
// the pre-#66 wrapper: falls back to the own login when :3456 is down
const OLD_WRAPPER = '#!/bin/sh\nREAL=$(readlink -f "$HOME/.local/bin/claude")\nif [ -z "$TEAMCLAUDE_BYPASS" ] && timeout 2 bash -c \': </dev/tcp/127.0.0.1/3456\' 2>/dev/null; then\n  export HTTPS_PROXY=http://127.0.0.1:3456\nelse\n  echo "[claude] teamclaude tunnel down; using own login" >&2\nfi\nexec "$REAL" "$@"\n';

test('proxy-probe: the reviewed wrapper reads refuses; any other wrapper is named by hash and never run', async () => {
  await withServer(200, async (port) => {
    assert.equal(await probe(home(NEW_WRAPPER), port), 'proxy=200 wrapper=refuses claude=0 direct=0');
    assert.equal(await probe(home(OLD_WRAPPER), port), `proxy=200 wrapper=wrapper-${sha(OLD_WRAPPER).slice(0, 8)} claude=0 direct=0`);
    const rogue = '#!/bin/sh\ntouch "$HOME/probe-ran-me"\nexit 69\n';
    const h = home(rogue);
    assert.equal(await probe(h, port), `proxy=200 wrapper=wrapper-${sha(rogue).slice(0, 8)} claude=0 direct=0`);
    assert.equal(existsSync(join(h, 'probe-ran-me')), false, 'the probe executed the wrapper');
    const nx = home(NEW_WRAPPER); chmodSync(join(nx, '.cargo', 'bin', 'claude'), 0o644);
    assert.equal(await probe(nx, port), 'proxy=200 wrapper=wrapper-notexec claude=0 direct=0', 'a non-executable reviewed wrapper is skipped by PATH');
  });
});

// an env.sh body that settles all four proxy variables first, so the case tests its content
const envs = (body) => home(null, 'unset HTTPS_PROXY https_proxy NO_PROXY no_proxy\n' + body);
test('proxy-probe: katana-style env.sh is judged by where HTTPS_PROXY points', async () => {
  await withServer(200, async (port) => {
    assert.equal(await probe(envs('export HTTPS_PROXY=https://key:key@10.0.6.145:3443\n'), port), 'proxy=200 wrapper=envsh-pool claude=0 direct=0');
    assert.equal(await probe(envs('export HTTPS_PROXY=http://127.0.0.1:3456\n'), port), 'proxy=200 wrapper=envsh-pool claude=0 direct=0');
    assert.equal(await probe(envs('# cc direct\nunset HTTPS_PROXY\n'), port), 'proxy=200 wrapper=envsh-off claude=0 direct=0');
    assert.equal(await probe(envs('# export HTTPS_PROXY=http://127.0.0.1:3456\n'), port), 'proxy=200 wrapper=envsh-off claude=0 direct=0');
    assert.equal(await probe(envs('export HTTPS_PROXY=http://127.0.0.1:34560\n'), port), 'proxy=200 wrapper=envsh-off claude=0 direct=0', 'another port');
    assert.equal(await probe(envs('export HTTPS_PROXY=http://127.0.0.1:3456#x\n'), port), 'proxy=200 wrapper=envsh-off claude=0 direct=0', 'a # touching the value is part of it, as in bash');
    for (const loc of ['C', 'C.UTF-8'])
      assert.equal(await probe(envs('export HTTPS_PROXY=http://127.0.0.1:3456\u2003\n'), port, { LC_ALL: loc }), 'proxy=200 wrapper=envsh-off claude=0 direct=0', `an EM SPACE stays in the value (${loc})`);
    const P = 'export HTTPS_PROXY=http://127.0.0.1:3456\n';
    for (const [body, want, why] of [
      [P + "export NO_PROXY='*'\n", 'envsh-bypass', 'NO_PROXY=*'],
      [P + 'export no_proxy=localhost,.anthropic.com\n', 'envsh-bypass', 'no_proxy names anthropic'],
      [P + 'export NO_PROXY=claude.ai\n', 'envsh-bypass', 'NO_PROXY names claude.ai'],
      [P + 'export NO_PROXY=api.claude.ai\n', 'envsh-pool', 'a subdomain entry does not cover its parent claude.ai'],
      [P + 'export NO_PROXY=API.ANTHROPIC.COM\n', 'envsh-bypass', 'host matching is case-insensitive'],
      [P + 'export NO_PROXY=anthropic.com\n', 'envsh-bypass', 'a parent domain'],
      [P + "export NO_PROXY='*.anthropic.com:443'\n", 'envsh-bypass', 'a *. entry with a port'],
      [P + 'export NO_PROXY=claude.invalid,anthropic.example.org,notanthropic.com,thropic.com\n', 'envsh-pool', 'look-alikes and substrings are not the hosts'],
      [P + "export NO_PROXY='*anthropic.com'\n", 'envsh-bypass', 'a leading * matches any suffix (Node)'],
      [P + "export NO_PROXY='*:0443'\n", 'envsh-bypass', 'a wildcard with a port'],
      [P + "export NO_PROXY='*.example.org'\n", 'envsh-pool', 'a wildcard for another domain'],
      [P + "export NO_PROXY='api.anthropic.com:80'\n", 'envsh-pool', 'another port does not cover 443'],
      [P + "export NO_PROXY='api.anthropic.com:443'\n", 'envsh-bypass', 'port 443 does'],
      [P + "export NO_PROXY='api.anthropic.com:0443'\n", 'envsh-bypass', '0443 is 443'],
      [P + "export NO_PROXY='api.anthropic.com:18446744073709552059'\n", 'envsh-pool', '2^64+443 is not 443'],
      [P + "export NO_PROXY='api.anthropic.com:0'\n", 'envsh-pool', 'port 0 is not 443'],
      [P + "export NO_PROXY='api.anthropic.com:https'\n", 'envsh-bypass', 'a non-numeric port is read as covering the host'],
      [P + 'export NO_PROXY="api.anthropic.com\vlocalhost"\n', 'envsh-unverifiable', 'a \\v separator'],
      [P + 'export NO_PROXY="localhost\u00a0api.anthropic.com"\n', 'envsh-unverifiable', 'an NBSP separator'],
      [P + "export NO_PROXY='api.anth ropic.com'\n", 'envsh-pool', 'a blank separates entries, never joins them'],
      [P + "export NO_PROXY='localhost claude.ai'\n", 'envsh-bypass', 'a blank-separated list'],
      [P + 'export NO_PROXY=" localhost , *"\n', 'envsh-bypass', 'a spaced * entry'],
      [P + "export NO_PROXY='*'\nunset NO_PROXY\n", 'envsh-pool', 'a later unset clears the bypass'],
      [P + 'export NO_PROXY=localhost,127.0.0.1,10.0.0.0/8,.jphe.in\n', 'envsh-pool', 'a LAN-only NO_PROXY'],
      [P + 'export https_proxy=http://elsewhere:8080\n', 'envsh-off', 'lowercase https_proxy wins in Node and points elsewhere'],
      ['export https_proxy=http://127.0.0.1:3456\n', 'envsh-pool', 'lowercase alone at the pool'],
      ['export HTTPS_PROXY=https://k@x@10.0.6.145:3443\n', 'envsh-off', 'userinfo is token characters only'],
    ]) assert.equal(await probe(envs(body), port), `proxy=200 wrapper=${want} claude=0 direct=0`, why);
    for (const ws of ['\v', '\f'])
      assert.equal(await probe(envs(`export HTTPS_PROXY=http://127.0.0.1:3456${ws}\n`), port), 'proxy=200 wrapper=envsh-off claude=0 direct=0', `a trailing ${JSON.stringify(ws)} stays in the value, as in bash`);
    assert.equal(await probe(envs('export HTTPS_PROXY=http://127.0.0.1:3456\nunset HTTPS_PROXY\n'), port), 'proxy=200 wrapper=envsh-off claude=0 direct=0', 'a later unset wins');
    assert.equal(await probe(envs('export HTTPS_PROXY=http://127.0.0.1:3456\nexport HTTPS_PROXY=http://elsewhere:1\n'), port), 'proxy=200 wrapper=envsh-off claude=0 direct=0', 'a later export wins');
    assert.equal(await probe(envs('export HTTPS_PROXY=https://k@10.0.6.145:3443.evil\n'), port), 'proxy=200 wrapper=envsh-off claude=0 direct=0', 'anchored host');
    assert.equal(await probe(envs('unset HTTPS_PROXY; exit 0\n'), port), 'proxy=200 wrapper=envsh-unverifiable claude=0 direct=0', 'a compound line is not read');
    const mut = envs('touch "$HOME/probe-ran-envsh"\nexport HTTPS_PROXY=http://127.0.0.1:3456\n');
    assert.equal(await probe(mut, port), 'proxy=200 wrapper=envsh-unverifiable claude=0 direct=0');
    assert.equal(existsSync(join(mut, 'probe-ran-envsh')), false, 'the probe executed env.sh');
    for (const v of ["'http://127.0.0.1:3456'", '"http://127.0.0.1:3456"', 'https://k:k@10.0.6.145:3443 # a comment', 'http://127.0.0.1:3456/'])
      assert.equal(await probe(envs(`export HTTPS_PROXY=${v}\n`), port), 'proxy=200 wrapper=envsh-pool claude=0 direct=0', v);
    for (const body of ["export HTTPS_PROXY='http://127.0.0.1:3456'#$(printf suffix)\n", "export HTTPS_PROXY='http://127.0.0.1:3456'\r\n",
      'export HTTPS_PROXY=$POOL\n', 'export HTTPS_PROXY=http://127.0.0.1:3456\nexport NO_PROXY={example.org,anthropic.com}\n', 'export NO_PROXY=~/x\n', 'export NO_PROXY=*\n', 'if true; then export HTTPS_PROXY=http://127.0.0.1:3456; fi\n', '. ./other.sh\n', 'export HTTPS_PROXY=`cat x`\n'])
      assert.equal(await probe(envs(body), port), 'proxy=200 wrapper=envsh-unverifiable claude=0 direct=0', body);
    const katana = '# Claude Code active backend: teamclaude\nunset CLAUDE_CODE_USE_BEDROCK ANTHROPIC_BASE_URL\nunset HTTPS_PROXY HTTP_PROXY https_proxy http_proxy NODE_EXTRA_CA_CERTS\nexport TITLE=1  # Let shell set title\nexport HTTPS_PROXY=https://k:k@10.0.6.145:3443\nexport NO_PROXY=localhost,127.0.0.1\nexport no_proxy=localhost,127.0.0.1\nexport NODE_EXTRA_CA_CERTS=/home/u/.config/ca.pem\nunset ANTHROPIC_BASE_URL\n';
    assert.equal(await probe(home(null, katana), port), 'proxy=200 wrapper=envsh-pool claude=0 direct=0', 'katana-shaped file');
    assert.equal(await probe(home(null, null), port), 'proxy=200 wrapper=none claude=0 direct=0');
    // the file alone must decide: a variable it neither exports nor unsets comes from the caller
    assert.equal(await probe(home(null, 'export HTTPS_PROXY=http://127.0.0.1:3456\n'), port), 'proxy=200 wrapper=envsh-unverifiable claude=0 direct=0', 'https_proxy/NO_PROXY left to the caller');
    assert.equal(await probe(home(null, 'unset HTTPS_PROXY https_proxy NO_PROXY\nexport HTTPS_PROXY=http://127.0.0.1:3456\n'), port), 'proxy=200 wrapper=envsh-unverifiable claude=0 direct=0', 'no_proxy left to the caller');
    // a * entry must not be expanded as a file name in the probe's working directory
    const cwd = fresh(); writeFileSync(join(cwd, 'ordinary'), '');
    assert.equal(await probe(envs("export HTTPS_PROXY=http://127.0.0.1:3456\nexport NO_PROXY='*'\n"), port, {}, { cwd }), 'proxy=200 wrapper=envsh-bypass claude=0 direct=0', 'glob in cwd');
  });
});

test('proxy-probe: a forwarder that errors or is down reports its code', async () => {
  await withServer(502, async (port) => assert.equal(await probe(home(NEW_WRAPPER), port), 'proxy=502 wrapper=refuses claude=0 direct=0'));
  const srv = createServer(); await new Promise((r) => srv.listen(0, '127.0.0.1', r)); const { port } = srv.address(); await new Promise((r) => srv.close(r));
  assert.equal(await probe(home(NEW_WRAPPER), port), 'proxy=000 wrapper=refuses claude=0 direct=0');
});

// ---------- fable-use
const fseat = (name, util, resetIn, extra = {}) => ({
  name, type: 'oauth', disabled: false, status: 'active',
  buckets: { weeklyFable: util == null ? undefined : { utilization: util, remaining: 1 - util, resetAt: NOW + resetIn, source: 'unified7dFable' } },
  ...extra,
});
function fu(body) {
  const f = join(fresh(), 'q.json');
  writeFileSync(f, typeof body === 'string' ? body : JSON.stringify(body));
  return run('fable-use.sh', { CHECK_QUOTA_FILE: f, CHECK_NOW_MS: String(NOW) });
}
const H = 3_600_000;

test('fable-use: Fable used, or weeks far from their end, is ok and lists every seat by local part', () => {
  const r = fu({ accounts: [fseat('claude3@x.org', 0.4, 2 * H), fseat('b@x.org', 0, 3 * 24 * H)] });
  assert.equal(r.status, 0);
  assert.match(r.line, LINE);
  assert.match(r.line, /^CHECK fable-use ok · Fable week used: pool avg 20% \(claude3 40%, b 0%\), at \d\d:\d\d · next run tomorrow 07:40 · /);
  assert.equal(readFileSync(join(r.state, 'fable-use.line'), 'utf8').trim(), r.line);
});

test('fable-use: a seat whose Fable week ends within 24 h under 1% used warns, naming it', () => {
  const r = fu({ accounts: [fseat('a@x.org', 0, 23 * H), fseat('b@x.org', 0.009, 1 * H), fseat('c@x.org', 0.01, 1 * H), fseat('d@x.org', 0, 25 * H), fseat('e@x.org', 0, -H)] });
  assert.match(r.line, /^CHECK fable-use warn · .*; ending unused within 24 h: a b, at /);
  assert.match(fu({ accounts: [fseat('a@x.org', 0, 24 * H)] }).line, /^CHECK fable-use warn · .*ending unused within 24 h: a,/, 'exactly 24 h counts');
});

test('fable-use: disabled seats are ignored; a seat without a Fable bucket is named but does not warn', () => {
  const r = fu({ accounts: [fseat('a@x.org', 0.5, 2 * H), fseat('off@x.org', 0, H, { disabled: true }), fseat('nob@x.org', null, 0)] });
  assert.match(r.line, /^CHECK fable-use ok · Fable week used: pool avg 50% \(a 50%\), no Fable bucket: nob, at /);
  assert.match(fu({ accounts: [fseat('nob@x.org', null, 0)] }).line, /^CHECK fable-use ok · no seat reports a Fable bucket, no Fable bucket: nob, at /);
});

test('fable-use: seat names cannot carry control characters into the line', () => {
  const r = fu({ accounts: [fseat('ev\nil\u001f\u001bx@x.org', 0, H)] });
  assert.equal(r.stdout.split('\n').filter(Boolean).length, 1);
  assert.match(r.line, /ending unused within 24 h: ev\?il\?\?x,/);
});

test('fable-use: no accounts list, bad JSON or no endpoint is a fail line (exit 0)', () => {
  for (const body of ['{}', '{"accounts": 3}', 'not json', '{"accounts": []}\n{"accounts": []}']) {
    const r = fu(body);
    assert.equal(r.status, 0, body);
    assert.match(r.line, /^CHECK fable-use fail · quota endpoint answered without a valid accounts list/, body);
  }
  // xreview round 1: a present but malformed bucket, or a non-object entry, is a fail, never ok
  const bad = (b) => ({ accounts: [fseat('a@x.org', 0.5, H), { name: 'z@x.org', buckets: { weeklyFable: b } }] });
  for (const body of [{ accounts: [null] }, { accounts: [7] }, bad({ utilization: 'broken', resetAt: NOW + H }), bad({ utilization: 0 }),
    bad({ utilization: 0, resetAt: 'broken' }), bad({ utilization: 2, resetAt: NOW + H }), bad({ utilization: -0.1, resetAt: NOW + H }),
    bad({ utilization: 0, resetAt: 0 }), bad('x'), bad([]), bad(false), bad(0)]) {
    const r = fu(body);
    assert.match(r.line, /^CHECK fable-use fail · quota endpoint answered without a valid accounts list/, JSON.stringify(body));
  }
  const r = run('fable-use.sh', { CHECK_QUOTA_URL: 'http://127.0.0.1:1/teamclaude/quota' });
  assert.equal(r.status, 0);
  assert.match(r.line, /^CHECK fable-use fail · quota endpoint http:\/\/127\.0\.0\.1:1\/teamclaude\/quota did not answer/);
});

// ---------- resets-banked
const iso = (ms) => new Date(ms).toISOString();
const rseat = (name, r, spent = 0) => ({ name, resets: r, resetsSpent7d: spent });
const rb = (avail, weeklyBanked, wexpIn, oexpIn, extra = {}) => ({ eligible: true, available: avail, weeklyApplicable: 0, weeklyBanked,
  weeklyBankedExpiresAt: wexpIn == null ? null : iso(NOW + wexpIn), otherExpiresAt: oexpIn == null ? null : iso(NOW + oexpIn),
  expiresAt: iso(NOW + Math.min(...[wexpIn, oexpIn].filter((x) => x != null))), seenAt: iso(NOW - 600_000), ...extra });
function rbk(body) {
  const f = join(fresh(), 'q.json');
  writeFileSync(f, typeof body === 'string' ? body : JSON.stringify(body));
  return run('resets-banked.sh', { CHECK_QUOTA_FILE: f, CHECK_NOW_MS: String(NOW) });
}
const D = 86_400_000;

test('resets-banked: splits weekly-clearing from 5h-only with each soonest expiry, and counts spends in 7 days', () => {
  const r = rbk({ seats: [rseat('claude5@x.org', rb(3, 1, 24 * D, 113 * D), 1), rseat('claude3@x.org', rb(2, 0, null, 112 * D), 0)] });
  assert.equal(r.status, 0);
  assert.match(r.line, LINE);
  assert.match(r.line, /^CHECK resets-banked ok · banked: weekly-clearing 1 \(soonest expiry \w{3} \d+\), 5h-only 4 \(soonest expiry \w{3} \d+\); spent in 7 days: 1, at /);
});

test('resets-banked: a reset expiring within 48 h warns naming the seat; an unread seat is named', () => {
  const r = rbk({ seats: [rseat('a@x.org', rb(1, 1, 47 * 3_600_000, null)), rseat('b@x.org', rb(2, 0, null, 49 * 3_600_000)), rseat('c@x.org', null)] });
  assert.match(r.line, /^CHECK resets-banked warn · .*; expiring within 48 h unspent: a, no reading: c, at /);
});

test('resets-banked: no reading anywhere, a malformed reset block, or no endpoint fails (exit 0)', () => {
  assert.match(rbk({ seats: [rseat('a@x.org', null)] }).line, /^CHECK resets-banked fail · no seat has a fresh reset reading/);
  for (const body of ['{}', 'nope', { seats: [7] }, { seats: [rseat('a@x.org', { available: -1, weeklyBanked: 0 })] }, { seats: [rseat('a@x.org', { available: 1, weeklyBanked: 2 })] }, { seats: [rseat('a@x.org', 'x')] }, { seats: [rseat('a@x.org', { available: 1.5, weeklyBanked: 0 })] }]) {
    const r = rbk(body);
    assert.equal(r.status, 0);
    assert.match(r.line, /^CHECK resets-banked fail · quota endpoint answered without a valid seats list/, JSON.stringify(body));
  }
  const r = run('resets-banked.sh', { CHECK_QUOTA_URL: 'http://127.0.0.1:1/teamclaude/quota' });
  assert.match(r.line, /^CHECK resets-banked fail · quota endpoint http:\/\/127\.0\.0\.1:1\/teamclaude\/quota did not answer/);
});

test('resets-banked (xreview 2): readings over 2 h old are stale: named, not counted, warn; all stale fails', () => {
  const r = rbk({ seats: [rseat('a@x.org', rb(3, 1, 20 * D, 90 * D)), rseat('b@x.org', rb(2, 0, null, 90 * D, { seenAt: iso(NOW - 3 * 3_600_000) }))] });
  assert.match(r.line, /^CHECK resets-banked warn · banked: weekly-clearing 1 .*, 5h-only 2 .*; stale over 2 h \(not counted\): b, at /);
  const all = rbk({ seats: [rseat('a@x.org', rb(3, 1, 20 * D, 90 * D, { seenAt: iso(NOW - 8 * 3_600_000) })), rseat('b@x.org', rb(2, 0, null, 90 * D, { seenAt: null }))] });
  assert.match(all.line, /^CHECK resets-banked fail · no seat has a fresh reset reading \(probe down\?\), stale over 2 h: a b, at /);
  assert.match(rbk({ seats: [rseat('a@x.org', rb(3, 1, 20 * D, 90 * D, { seenAt: 'garbage' }))] }).line, /^CHECK resets-banked fail · quota endpoint answered without a valid seats list/);
});

test('resets-banked (xreview): resets false, a malformed expiry, or a proxy without weeklyBanked fails, never ok', () => {
  for (const r of [false, 0, { ...rb(1, 1, D, null), weeklyBankedExpiresAt: 'garbage' }, { ...rb(1, 0, null, D), otherExpiresAt: 7 }, { ...rb(1, 1, D, null), expiresAt: 'garbage' },
    { eligible: true, available: 3, weeklyApplicable: 0, expiresAt: iso(NOW + D) }]) {
    const out = rbk({ seats: [rseat('a@x.org', rb(1, 0, null, 9 * D)), rseat('b@x.org', r)] });
    assert.match(out.line, /^CHECK resets-banked fail · quota endpoint answered without a valid seats list/, JSON.stringify(r));
  }
  assert.match(rbk({ seats: [rseat('a@x.org', { eligible: true, available: 1, weeklyApplicable: 0, weeklyBanked: 0, weeklyBankedExpiresAt: null, otherExpiresAt: null, expiresAt: null, seenAt: iso(NOW - 60_000) })] }).line, /^CHECK resets-banked ok · /, 'null expiries are legitimate');
});

// ---------- forge-keys (canned psql output)
function fk(out, { rc = 0 } = {}) {
  const d = fresh(); const p = join(d, 'psql');
  writeFileSync(join(d, 'out'), out);
  writeFileSync(p, `#!/bin/sh\ncat >/dev/null\ncat '${join(d, 'out')}'\nexit ${rc}\n`); chmodSync(p, 0o755);
  return run('forge-keys.sh', { CHECK_FORGE_PSQL: p });
}
const END = 'UNKNOWN|0|0\nREFUSED|0|0\nEND\n';

test('forge-keys: a clean gateway is ok and reports refused calls by inactive keys', () => {
  const r = fk('KEYS|12\nUNKNOWN|0|0\nREFUSED|11|4\nEND\n');
  assert.equal(r.status, 0);
  assert.match(r.line, /^CHECK forge-keys ok · 12 active keys, none outside its allowlist, none idle 30 days, no unknown spenders, refused calls by inactive keys in 7 days: 11 \(4 by deleted keys\), at /);
});

test('forge-keys: spend outside an allowlist, an idle key or an unknown spender warns, naming aliases', () => {
  let r = fk(`KEYS|3\nOUT|ha-ember-2|donkey|2\n${END}`);
  assert.match(r.line, /^CHECK forge-keys warn · 3 active keys, spend outside allowlist: ha-ember-2→donkey ×2, /);
  r = fk(`KEYS|1\nIDLE|\n${END}`);
  assert.match(r.line, /^CHECK forge-keys warn · .*unused 30 days \(prune candidates\): \(no alias\)/);
  r = fk(`KEYS|1\nOUT||ember|1\n${END}`);
  assert.match(r.line, /^CHECK forge-keys warn · .*spend outside allowlist: \(no alias\)→ember ×1/);
  r = fk(`KEYS|3\nIDLE|mail-sort\nIDLE|star-route\n${END}`);
  assert.match(r.line, /unused 30 days \(prune candidates\): mail-sort star-route/);
  r = fk('KEYS|3\nUNKNOWN|7|3\nREFUSED|0|0\nEND\n');
  assert.match(r.line, /^CHECK forge-keys warn · .*unknown keys spent: 7 calls from 3 keys in 7 days/);
  assert.equal(r.status, 0);
});

test('forge-keys: aliases and model names reach the row protocol only through regexp_replace', () => {
  const d = fresh(); const p = join(d, 'psql'); const sql = join(d, 'sql');
  writeFileSync(p, `#!/bin/sh\ncat > '${sql}'\nprintf 'KEYS|1\\nUNKNOWN|0|0\\nREFUSED|0|0\\nEND\\n'\n`); chmodSync(p, 0o755);
  run('forge-keys.sh', { CHECK_FORGE_PSQL: p });
  const q = readFileSync(sql, 'utf8');
  assert.match(q, /SELECT 'OUT', regexp_replace\(coalesce\(t\.key_alias, ''\), '\[\^A-Za-z0-9\._:\/-\]', '\?', 'g'\),\s+regexp_replace\(s\.model_group, /);
  assert.match(q, /SELECT 'IDLE', regexp_replace\(coalesce\(t\.key_alias, ''\), /);
  assert.doesNotMatch(q, /SELECT 'OUT', coalesce\(t\.key_alias/);
});

test('forge-keys: an unreadable or cut-off database answer fails, never reads as clean', () => {
  let r = fk('', { rc: 1 });
  assert.equal(r.status, 0); assert.match(r.line, /^CHECK forge-keys fail · cannot read the gateway database/);
  r = fk('KEYS|12\nUNKNOWN|0|0\n');
  assert.equal(r.status, 0); assert.match(r.line, /^CHECK forge-keys fail · gateway database answered incompletely/);
  for (const bad of ['UNKNOWN|0|0\nREFUSED|0|0\nEND\n', 'KEYS|1\nEND\n', 'KEYS|1\nUNKNOWN|garbled|1\nREFUSED|0|0\nEND\n',
    'KEYS|1\nUNKNOWN|0|0\nUNKNOWN|5|1\nREFUSED|0|0\nEND\n', 'KEYS|1\nUNKNOWN|0|0\nREFUSED|0|0\nWHAT|x\nEND\n', 'KEYS|1\nUNKNOWN|0|0\nREFUSED|0|0\nOUT|a|b|many\nEND\n']) {
    r = fk(bad);
    assert.equal(r.status, 0, bad); assert.match(r.line, /answered incompletely or malformed/, bad);
  }
});

// ---------- summary
function summary(files, now = Math.floor(Date.now() / 1000)) {
  const d = fresh();
  for (const [name, [line, ageMin]] of Object.entries(files)) {
    const f = join(d, `${name}.line`); writeFileSync(f, `${line}\n`);
    const t = now - ageMin * 60; utimesSync(f, t, t);
  }
  return spawnSync('bash', [join(C, 'summary.sh')], { env: { PATH: process.env.PATH, CHECK_STATE_DIR: d, CHECK_NOW: String(now) }, encoding: 'utf8' });
}

test('summary: silent when every check is ok and fresh', () => {
  const r = summary({ 'pool-quota': ['CHECK pool-quota ok · x · y', 5], 'proxy-wrapper': ['CHECK proxy-wrapper ok · x · y', 5], 'forge-keys': ['CHECK forge-keys ok · x · y', 600], 'fable-use': ['CHECK fable-use ok · x · y', 600], 'resets-banked': ['CHECK resets-banked ok · x · y', 600], 'security-scan': ['CHECK security-scan ok · x · y', 600] });
  assert.equal(r.status, 0); assert.equal(r.stdout, '');
});

test('summary: a malformed or multi-line result is a warn, never silence', () => {
  const r = summary({ 'pool-quota': ['CHECK pool-quota ok garbage', 5], 'proxy-wrapper': ['CHECK proxy-wrapper ok · x · y\nCHECK proxy-wrapper fail · z · y', 5], 'forge-keys': ['CHECK forge-keys ok · x · y', 5], 'fable-use': ['CHECK fable-use ok · x · y', 5], 'resets-banked': ['CHECK resets-banked ok · x · y', 5], 'security-scan': ['CHECK security-scan ok · x · y', 5] });
  const lines = r.stdout.trim().split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^CHECK pool-quota warn · last result is malformed/);
  assert.match(lines[1], /^CHECK proxy-wrapper warn · last result is malformed/);
});

test('summary: repeats warn/fail lines, flags a stale result and a missing one', () => {
  const r = summary({ 'pool-quota': ['CHECK pool-quota warn · week 29% · y', 5], 'proxy-wrapper': ['CHECK proxy-wrapper ok · x · y', 11] });
  const lines = r.stdout.trim().split('\n');
  assert.equal(lines[0], 'CHECK pool-quota warn · week 29% · y');
  assert.match(lines[1], /^CHECK proxy-wrapper warn · last result is 11 min old \(max 10\): timer stopped\? last: ok · x · y/);
  assert.match(lines[2], /^CHECK forge-keys warn · no result yet/);
  assert.match(lines[3], /^CHECK fable-use warn · no result yet/);
  assert.match(lines[4], /^CHECK resets-banked warn · no result yet/);
});

// ---------- lib
test('lib: an unknown status becomes fail (still exit 0); the line file is written; the log keeps history', () => {
  const d = fresh();
  const r = spawnSync('bash', ['-c', `. '${join(C, 'lib.sh')}'; check_emit demo maybe "a fact" "next"`], { env: { ...BASE_ENV, CHECK_STATE_DIR: d }, encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), 'CHECK demo fail · bad status from the check itself: a fact · next');
  assert.ok(existsSync(join(d, 'demo.log')));
  assert.equal(readFileSync(join(d, 'demo.line'), 'utf8').trim(), r.stdout.trim());
  assert.equal(existsSync(join(d, 'demo.line.tmp')), false);
});

test('units: every check has a service and a timer; services run the installed copy', () => {
  for (const name of ['pool-quota', 'proxy-wrapper', 'forge-keys', 'fable-use', 'resets-banked', 'forge-models', 'security-scan']) {
    const svc = readFileSync(join(C, 'systemd', `teamclaude-check-${name}.service`), 'utf8');
    assert.match(svc, new RegExp(`^ExecStart=%h/\\.local/libexec/teamclaude-checks/${name}\\.sh$`, 'm'));
    assert.match(readFileSync(join(C, 'systemd', `teamclaude-check-${name}.timer`), 'utf8'), /^Persistent=true$/m);
  }
});
