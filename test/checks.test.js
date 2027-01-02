// scripts/checks/*: the CHECK timers (docs/CHECKS.md). Each script runs for real against fixtures:
// a quota JSON file, a canned per-host probe, canned psql output, state files, and the real new and
// old claude wrappers for the probe.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFile, spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, mkdirSync, rmSync, utimesSync, copyFileSync, existsSync, symlinkSync, readdirSync, cpSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, dirname } from 'node:path';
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
// The proxy's own switch thresholds come from /teamclaude/status (fleet row d313214f's second item, 12-28). The
// default fixture is the rule the check hardcoded before: 5 hours switch at 97 %, the week at 98 % (the default).
const OLD_RULE = { switchThreshold: 0.98, switchThresholds: { default: 0.98, unified5h: 0.97 }, accounts: [] };
/** @param {any} body @param {Record<string, string>} [extraEnv] @param {any} [status] the /teamclaude/status body (null: none given) */
function pq(body, extraEnv = {}, status = OLD_RULE) {
  const dir = fresh();
  const f = join(dir, 'q.json');
  writeFileSync(f, typeof body === 'string' ? body : JSON.stringify(body));
  /** @type {Record<string, string>} */
  const env = { CHECK_QUOTA_FILE: f, CHECK_NOW_MS: String(NOW), TZ: 'UTC' };
  if (status !== null) {
    env.CHECK_STATUS_FILE = join(dir, 'status.json');
    writeFileSync(env.CHECK_STATUS_FILE, typeof status === 'string' ? status : JSON.stringify(status));
  }
  return run('pool-quota.sh', { ...env, ...extraEnv });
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

// Fleet row d313214f, second item (12-28 04:36): measured 04:31, the check said "serving 0 of 8 seats" (a wall) while
// the proxy's live_seats said 1 (one seat at 5h 98 %, week 60 %): the check's 0.97 / 0.98 literals were not the live
// proxy's switchThresholds {"default":0.93,"unified7d":1,"unified5h":1}. A seat serves when each governing bucket is
// under the proxy's own threshold for it (the bucket's key, then default); unreadable thresholds fall back to the old
// literals, said and warned; a seat the proxy and the check count differently is named.
const LIVE_1228 = { switchThreshold: 0.93, switchThresholds: { default: 0.93, unified7d: 1, unified5h: 1 } };

test('pool-quota: the proxy switches 5 hours at 100 %: a seat at 5h 98 %, week 60 % serves (serving 1, as the proxy says)', () => {
  const pool = quota(0.4, 0.3, [seat('s1', 0.98, 0.6), at(seat('claude2', 0.2, 1), 'weeklyShared', NOW + 3 * PQH)], { live_seats: 1 });
  const r = pq(pool, {}, { ...LIVE_1228, accounts: [{ name: 's1', unavailable: null }, { name: 'claude2', unavailable: 'quota' }] });
  assert.match(r.line, new RegExp(`^CHECK pool-quota warn · serving 1 of 2 seats: s1 \\(5h 98%, week 60% used\\); week-spent, back: claude2 ${hm(NOW + 3 * PQH)}; .*\\(one seat serves\\)`), r.line);
  assert.doesNotMatch(r.line, /proxy reports|reads it|unreadable/, r.line);
});

test('pool-quota: a week-spent seat\'s return reads the proxy\'s 5h threshold, not a copy of the old 97 %', () => {
  // the week resets first (wk), its 5 hours later (f5): the return waits for f5 only when the 5 hours are full by the
  // proxy's own unified5h, so a fixed 0.97 is wrong both ways: at 100 % a 98 % 5h does not delay the return, at 93 %
  // a 95 % 5h does
  const wk = NOW + 2 * PQH, f5 = NOW + 6 * PQH;
  const spent = (five) => at(at(seat('sp', five, 1), 'weeklyShared', wk), 'fiveHour', f5);
  let r = pq(quota(0.4, 0.3, [seat('a', 0.1, 0.2), spent(0.98)]), {}, { ...LIVE_1228, accounts: [] });
  assert.match(r.line, new RegExp(`week-spent, back: sp ${hm(wk)}; `), `5h switch at 100 %: a 98 % 5h does not hold the return: ${r.line}`);
  r = pq(quota(0.4, 0.3, [seat('a', 0.1, 0.2), spent(0.95)]), {}, { switchThreshold: 0.93, switchThresholds: { default: 0.93 }, accounts: [] });
  assert.match(r.line, new RegExp(`week-spent, back: sp ${hm(f5)}; `), `5h switch at 93 %: a 95 % 5h holds the return to its reset: ${r.line}`);
});

test('pool-quota: the proxy switches 5 hours at 97 %: the same seat is 5h-full (serving 0, a wall)', () => {
  const pool = quota(0.4, 0.3, [at(seat('s1', 0.98, 0.6), 'fiveHour', NOW + PQH)]);
  const r = pq(pool, {}, { switchThreshold: 0.93, switchThresholds: { default: 0.93, unified7d: 1, unified5h: 0.97 }, accounts: [] });
  assert.match(r.line, new RegExp(`^CHECK pool-quota fail · serving 0 of 1 seats, first back ${hm(NOW + PQH)}; 5h-full, back: s1 ${hm(NOW + PQH)}; `), r.line);
});

test('pool-quota: a bucket the table does not list takes its default; a bare number (no table) is every bucket\'s', () => {
  const pool = quota(0.4, 0.3, [seat('a', 0.92, 0.1), at(seat('b', 0.94, 0.1), 'fiveHour', NOW + PQH), at(seat('c', 0.1, 0.95), 'weeklyShared', NOW + 5 * PQH)]);
  let r = pq(pool, {}, { switchThreshold: 0.93, switchThresholds: { default: 0.93 }, accounts: [] });
  assert.match(r.line, new RegExp(`serving 1 of 3 seats: a \\(5h 92%, week 10% used\\); 5h-full, back: b ${hm(NOW + PQH)}; week-spent, back: c ${hm(NOW + 5 * PQH)}; `), r.line);
  r = pq(pool, {}, { switchThresholds: { default: 0.93 }, accounts: [] });
  assert.match(r.line, new RegExp(`serving 1 of 3 seats: a .*; 5h-full, back: b ${hm(NOW + PQH)}; week-spent, back: c ${hm(NOW + 5 * PQH)}; `), `the table's default alone: ${r.line}`);
  assert.doesNotMatch(r.line, /unreadable/, r.line);
  r = pq(pool, {}, { switchThreshold: 0.93, switchThresholds: null, accounts: [] });
  assert.match(r.line, new RegExp(`serving 1 of 3 seats: a .*; 5h-full, back: b ${hm(NOW + PQH)}; week-spent, back: c ${hm(NOW + 5 * PQH)}; `), r.line);
});

test('pool-quota: thresholds that cannot be read: said, the old 97 % / 98 % rule, and it warns', () => {
  const pool = quota(0.8, 0.6, [seat('a', 0.1, 0.2), seat('b', 0.1, 0.2), seat('edge', 0.97, 0.2)]);
  for (const [status, why] of [[null, 'no status file given'], ['not json', 'no switch thresholds in it'],
    [{ accounts: [] }, 'no switch thresholds in it'], [{ switchThresholds: { unified5h: 'x' } }, 'no switch thresholds in it'],
    [{ switchThreshold: 7 }, 'no switch thresholds in it']]) {
    const r = pq(pool, {}, status);
    assert.match(r.line, /^CHECK pool-quota warn · serving 2 of 3 seats: a .*, b [^;]*; 5h-full, back: edge /, `${JSON.stringify(status)}: ${r.line}`);
    assert.match(r.line, new RegExp(`\\(switch thresholds unreadable \\(${why}\\): the old 5h 97% / week 98% rule\\)`), `${JSON.stringify(status)}: ${r.line}`);
  }
  const r = pq(pool, { CHECK_STATUS_FILE: '/nonexistent/status.json' });
  assert.match(r.line, /switch thresholds unreadable \(the status endpoint did not answer\): the old 5h 97% \/ week 98% rule/, r.line);
});

test('pool-quota: a seat the proxy and the check count differently is named, both ways, and warns', () => {
  const pool = quota(0.8, 0.6, [seat('a', 0.1, 0.2), at(seat('s1', 0.98, 0.6), 'fiveHour', NOW + PQH), seat('c', 0.1, 0.2)], { live_seats: 2 });
  const r = pq(pool, {}, { ...OLD_RULE, accounts: [{ name: 'a@x.org', unavailable: null }, { name: 's1', unavailable: null }, { name: 'c', unavailable: 'throttled' }] });
  assert.match(r.line, /^CHECK pool-quota warn · serving 2 of 3 seats: a .*, c .*\(proxy serves s1, the check reads it 5h-full; the check reads c serving, the proxy does not \(throttled\)\)/, r.line);
  assert.doesNotMatch(r.line, /proxy serves a\b/, 'a seat both count serving is not named');
});

// #242 r1 row 1: the proxy gates each seat on its own threshold when it has one (#409, resolveSwitchThreshold): the
// seat's bare number, else its table entry for the bucket, else its table default, else the fleet value. The status
// sends each seat's override as accounts[].switchThreshold; the check resolves it per seat, by the seat's full name.
test('pool-quota: a seat override lower than the fleet value makes that seat 5h-full or week-spent', () => {
  const lo = at(seat('lo@x.org', 0.1, 0.9), 'weeklyShared', NOW + 5 * PQH);
  const f = at(seat('f@x.org', 0.6, 0.2), 'fiveHour', NOW + 2 * PQH);
  const pool = quota(0.8, 0.6, [seat('b@x.org', 0.1, 0.2), lo, f]);
  const r = pq(pool, {}, { ...OLD_RULE, accounts: [
    { name: 'lo@x.org', unavailable: 'quota', switchThreshold: { unified7d: 0.85 } },
    { name: 'f@x.org', unavailable: 'quota', switchThreshold: 0.5 },
    { name: 'b@x.org', unavailable: null, switchThreshold: null }] });
  assert.match(r.line, new RegExp(`^CHECK pool-quota warn · serving 1 of 3 seats: b \\(5h 10%, week 20% used\\); 5h-full, back: f ${hm(NOW + 2 * PQH)}; week-spent, back: lo ${hm(NOW + 5 * PQH)}; .*\\(one seat serves\\)`), r.line);
  assert.doesNotMatch(r.line, /the proxy does not|reads it/, r.line);
});

test('pool-quota: a seat override higher than the fleet value keeps that seat serving, and moves its return', () => {
  const FLEET_93 = { switchThreshold: 0.93, switchThresholds: { default: 0.93 } };
  // hi: 5h 95 %, week 96 %, over the fleet's 93 % on both, under its own table (5h 100 %, default 99 %)
  const hi = seat('hi@x.org', 0.95, 0.96);
  // sp: week spent by every rule; its 5 hours (95 %) are full by the fleet's 93 % but not by its own 100 %, so it is back
  // at the week's reset, not at the later 5h one
  const wk = NOW + 2 * PQH, f5 = NOW + 6 * PQH;
  const sp = at(at(seat('sp@x.org', 0.95, 1), 'weeklyShared', wk), 'fiveHour', f5);
  const pool = quota(0.8, 0.6, [seat('b@x.org', 0.1, 0.2), hi, sp]);
  const r = pq(pool, {}, { ...FLEET_93, accounts: [
    { name: 'hi@x.org', unavailable: null, switchThreshold: { unified5h: 1, default: 0.99 } },
    { name: 'sp@x.org', unavailable: 'quota', switchThreshold: { unified5h: 1 } },
    { name: 'b@x.org', unavailable: null }] });
  assert.match(r.line, new RegExp(`^CHECK pool-quota ok · serving 2 of 3 seats: b \\(5h 10%, week 20% used\\), hi \\(5h 95%, week 96% used\\); week-spent, back: sp ${hm(wk)}; `), r.line);
  assert.doesNotMatch(r.line, /proxy serves|the proxy does not/, r.line);
});

test('pool-quota: one seat at week 90 % with its own 85 % week and the proxy serving none is a wall, not one serving seat', () => {
  const s1 = at(seat('s1@x.org', 0.1, 0.9), 'weeklyShared', NOW + 5 * PQH);
  const r = pq(quota(0.9, 0.1, [s1], { live_seats: 0 }), {}, { ...LIVE_1228, accounts: [
    { name: 's1@x.org', unavailable: 'quota', switchThreshold: { unified7d: 0.85 } }] });
  assert.doesNotMatch(r.line, /serving 1 of 1/, r.line);
  assert.match(r.line, new RegExp(`^CHECK pool-quota fail · serving 0 of 1 seats, first back ${hm(NOW + 5 * PQH)}; week-spent, back: s1 ${hm(NOW + 5 * PQH)}; .*\\(no seat serves: a wall`), r.line);
});

// #242 r1 row 2: the status answered and names every seat the check reads serving as one the proxy does not serve:
// the proxy serves none, so it is a wall (fail), and the line drops "a seat notice is not a wall while a seat serves".
test('pool-quota: every seat the check reads serving is unavailable to the proxy: a fail, without the "not a wall" tail', () => {
  const s1 = seat('s1@x.org', 0.1, 0.9);
  let r = pq(quota(0.9, 0.1, [s1], { live_seats: 0 }), {}, { ...LIVE_1228, accounts: [{ name: 's1@x.org', unavailable: 'throttled' }] });
  assert.match(r.line, /^CHECK pool-quota fail · serving 1 of 1 seats: s1 \(5h 10%, week 90% used\); .*\(the proxy serves none of the seats read serving: a wall; /, r.line);
  assert.match(r.line, /the check reads s1 serving, the proxy does not \(throttled\)/, r.line);
  assert.doesNotMatch(r.line, /one seat serves|not a wall while a seat serves/, r.line);
  assert.match(r.line, / · next run in 15 min · owner teamclaude lane$/, r.line);
  // the control: one of the two seats read serving is served by the proxy, so it stays a warn with its tail
  r = pq(quota(0.9, 0.5, [s1, seat('b@x.org', 0.1, 0.2)], { live_seats: 1 }), {}, { ...LIVE_1228, accounts: [
    { name: 's1@x.org', unavailable: 'throttled' }, { name: 'b@x.org', unavailable: null }] });
  assert.match(r.line, /^CHECK pool-quota warn · serving 2 of 2 seats: .* · a seat notice is not a wall while a seat serves · /, r.line);
  assert.doesNotMatch(r.line, /serves none/, r.line);
  // #242 r2 row 4: the wall needs the proxy to serve no seat at all. A seat the proxy serves that the check does not
  // read serving (its week unknown: P1; 5h-full by the check's rule: P2) keeps it a warn, with its disagreement line.
  // P3, the control: P1 with u1 unavailable too and live_seats 0: the proxy serves none, so it is a wall. All three
  // lines are read first, and every assertion prints all three.
  const s1b = seat('s1@x.org', 0.1, 0.2);
  const u1 = seat('u1@x.org', 0.1, null);
  const f = seat('f@x.org', 0.975, 0.2);
  const P1 = pq(quota(0.9, 0.5, [s1b, u1], { live_seats: 1 }), {}, { ...OLD_RULE, accounts: [
    { name: 's1@x.org', unavailable: 'throttled' }, { name: 'u1@x.org', unavailable: null }] }).line;
  const P2 = pq(quota(0.9, 0.5, [s1b, f], { live_seats: 1 }), {}, { ...OLD_RULE, accounts: [
    { name: 's1@x.org', unavailable: 'throttled' }, { name: 'f@x.org', unavailable: null }] }).line;
  const P3 = pq(quota(0.9, 0.5, [s1b, u1], { live_seats: 0 }), {}, { ...OLD_RULE, accounts: [
    { name: 's1@x.org', unavailable: 'throttled' }, { name: 'u1@x.org', unavailable: 'quota' }] }).line;
  const all = `P1: ${P1}\nP2: ${P2}\nP3: ${P3}`;
  assert.match(P1, /^CHECK pool-quota warn · serving 1 of 2 seats: s1 \(5h 10%, week 20% used\); weekly use unknown \(never counted serving or spent\): u1; /, all);
  assert.match(P1, /the check reads s1 serving, the proxy does not \(throttled\)/, all);
  assert.match(P1, /proxy serves u1, the check reads it weekly use unknown/, all);
  assert.match(P2, /^CHECK pool-quota warn · serving 1 of 2 seats: s1 \(5h 10%, week 20% used\); 5h-full, back: f /, all);
  assert.match(P2, /proxy serves f, the check reads it 5h-full/, all);
  for (const l of [P1, P2]) assert.doesNotMatch(l, /serves none/, all);
  assert.match(P3, /^CHECK pool-quota fail · serving 1 of 2 seats: s1 .*\(the proxy serves none of the seats read serving: a wall; /, all);
  assert.doesNotMatch(P3, /not a wall while a seat serves/, all);
});

// #242 r2 N1: "a seat notice is not a wall while a seat serves" never rides on a fail line, whatever the fail
test('pool-quota: a fail line never carries the "not a wall while a seat serves" tail', () => {
  const p4 = at(seat('f@x.org', 0.6, 0.2), 'fiveHour', NOW + PQH);
  let r = pq(quota(0.9, 0.5, [p4], { live_seats: 0 }), {}, { ...OLD_RULE, accounts: [{ name: 'f@x.org', unavailable: 'quota', switchThreshold: 0.5 }] });
  assert.match(r.line, /^CHECK pool-quota fail · serving 0 of 1 seats, first back .*\(no seat serves: a wall\)/, `P4: ${r.line}`);
  assert.doesNotMatch(r.line, /not a wall while a seat serves/, `P4: ${r.line}`);
  assert.match(r.line, / · next run in 15 min · owner teamclaude lane$/, `P4: ${r.line}`);
  r = pq('not json');
  assert.match(r.line, /^CHECK pool-quota fail · quota endpoint answered without aggregate numbers/, r.line);
  assert.doesNotMatch(r.line, /not a wall while a seat serves/, r.line);
});

// #242 r1 row 3: the proxy's per-seat verdicts are keyed by the seat's full name, so two seats sharing a local part
// keep their own verdicts, whichever order the status lists them in
test('pool-quota: two seats a@x and a@y keep their own proxy verdicts', () => {
  const pool = quota(0.8, 0.6, [seat('a@x.org', 0.1, 0.2), seat('a@y.org', 0.1, 0.2)]);
  for (const accounts of [
    [{ name: 'a@y.org', unavailable: 'throttled' }, { name: 'a@x.org', unavailable: null }],
    [{ name: 'a@x.org', unavailable: null }, { name: 'a@y.org', unavailable: 'throttled' }]]) {
    const r = pq(pool, {}, { ...OLD_RULE, accounts });
    assert.match(r.line, /^CHECK pool-quota warn · serving 2 of 2 seats: a .*, a .*\(the check reads a serving, the proxy does not \(throttled\)\)/, `${JSON.stringify(accounts)}: ${r.line}`);
    assert.doesNotMatch(r.line, /serves none/, r.line);
  }
});

test('pool-quota: a fixture run never asks the live proxy for its status', () => {
  const pool = quota(0.8, 0.6, [seat('a', 0.1, 0.2), seat('b', 0.1, 0.2)]);
  const r = pq(pool, { CHECK_STATUS_URL: 'http://127.0.0.1:1/teamclaude/status' }, null);
  assert.match(r.line, /switch thresholds unreadable \(no status file given\)/, r.line);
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
// Fable is a cap inside the shared week: a seat serves Fable only while both have room (JP 2026-12-06)
const bk = (u, resetIn, source) => (u == null ? undefined : { utilization: u, remaining: 1 - u, resetAt: NOW + resetIn, source });
const fseat = (name, util, resetIn, extra = {}, shared = [0, 3 * 24 * 3_600_000]) => ({
  name, type: 'oauth', disabled: false, status: 'active',
  buckets: { weeklyFable: bk(util, resetIn, 'unified7dFable'), weeklyShared: shared == null ? undefined : bk(shared[0], shared[1], 'unified7d') },
  ...extra,
});
function fu(body) {
  const f = join(fresh(), 'q.json');
  writeFileSync(f, typeof body === 'string' ? body : JSON.stringify(body));
  return run('fable-use.sh', { CHECK_QUOTA_FILE: f, CHECK_NOW_MS: String(NOW), TZ: 'UTC' });
}
const H = 3_600_000;

test('fable-use: each seat reads its Fable cap with its shared week, and the seats that can serve Fable are named', () => {
  const r = fu({ accounts: [fseat('claude3@x.org', 0.4, 2 * H), fseat('b@x.org', 0, 3 * 24 * H, {}, [0.5, H])] });
  assert.equal(r.status, 0);
  assert.match(r.line, LINE);
  assert.match(r.line, /^CHECK fable-use ok · Fable cap used \(shared week\): claude3 40% \(0%\), b 0% \(50%\); Fable servable on 2 of 2: claude3 b, at \d\d:\d\d · next run tomorrow 07:40 · /);
  assert.equal(readFileSync(join(r.state, 'fable-use.line'), 'utf8').trim(), r.line);
});

test('fable-use: an unused Fable cap about to reset is no longer a warn (the retired "expiring unused" premise)', () => {
  const r = fu({ accounts: [fseat('a@x.org', 0, 23 * H), fseat('b@x.org', 0.009, 1 * H)] });
  assert.match(r.line, /^CHECK fable-use ok · .*Fable servable on 2 of 2: a b, at /);
  assert.doesNotMatch(r.line, /unused/);
});

test('fable-use: a seat whose shared week is spent cannot serve Fable, whatever its Fable cap reads', () => {
  const r = fu({ accounts: [fseat('a@x.org', 0.3, 2 * H, {}, [1, 5 * H]), fseat('b@x.org', 0.99, 2 * H, {}, [0.99, H])] });
  assert.match(r.line, /^CHECK fable-use ok · Fable cap used \(shared week\): a 30% \(100%\), b 99% \(99%\); Fable servable on 1 of 2: b, at /);
});

test('fable-use: no seat able to serve Fable warns with the soonest seat back', () => {
  // a: Fable cap spent, back at its Fable reset (3 h); b: both spent, back at the later reset (2 h vs 4 h -> 4 h);
  // c: shared spent, back at its shared reset (5 h). Soonest: a at 3 h.
  const r = fu({ accounts: [fseat('a@x.org', 1, 3 * H), fseat('b@x.org', 1, 2 * H, {}, [1, 4 * H]), fseat('c@x.org', 0, H, {}, [1, 5 * H])] });
  assert.match(r.line, new RegExp(`^CHECK fable-use warn · .*; Fable servable on 0 of 3, soonest back ${hm(NOW + 3 * H)}, at `));
  // resets already past are not a time ahead
  assert.match(fu({ accounts: [fseat('a@x.org', 1, -H)] }).line, /^CHECK fable-use warn · .*Fable servable on 0 of 1, no reset ahead is known, at /);
});

test('fable-use: disabled seats are ignored; a seat without a Fable or shared bucket is named and never servable', () => {
  const r = fu({ accounts: [fseat('a@x.org', 0.5, 2 * H), fseat('off@x.org', 0, H, { disabled: true }), fseat('nob@x.org', null, 0), fseat('nos@x.org', 0, H, {}, null)] });
  assert.match(r.line, /^CHECK fable-use ok · Fable cap used \(shared week\): a 50% \(0%\); Fable servable on 1 of 1: a, no Fable bucket: nob, no shared bucket: nos, at /);
  assert.match(fu({ accounts: [fseat('nob@x.org', null, 0)] }).line, /^CHECK fable-use ok · no seat reports both a Fable and a shared bucket, no Fable bucket: nob, at /);
});

test('fable-use: seat names cannot carry control characters into the line', () => {
  const r = fu({ accounts: [fseat('ev\nil\u001f\u001bx@x.org', 0, H)] });
  assert.equal(r.stdout.split('\n').filter(Boolean).length, 1);
  assert.match(r.line, /servable on 1 of 1: ev\?il\?\?x,/);
});

test('fable-use: no accounts list, bad JSON or no endpoint is a fail line (exit 0)', () => {
  for (const body of ['{}', '{"accounts": 3}', 'not json', '{"accounts": []}\n{"accounts": []}']) {
    const r = fu(body);
    assert.equal(r.status, 0, body);
    assert.match(r.line, /^CHECK fable-use fail · quota endpoint answered without a valid accounts list/, body);
  }
  // xreview round 1: a present but malformed bucket, or a non-object entry, is a fail, never ok; the shared bucket too
  const bad = (b) => ({ accounts: [fseat('a@x.org', 0.5, H), { name: 'z@x.org', buckets: { weeklyFable: b } }] });
  const badShared = (b) => ({ accounts: [fseat('a@x.org', 0.5, H), { name: 'z@x.org', buckets: { weeklyFable: bk(0, H), weeklyShared: b } }] });
  for (const mk of [bad, badShared]) {
    for (const body of [{ accounts: [null] }, { accounts: [7] }, mk({ utilization: 'broken', resetAt: NOW + H }), mk({ utilization: 0 }),
      mk({ utilization: 0, resetAt: 'broken' }), mk({ utilization: 2, resetAt: NOW + H }), mk({ utilization: -0.1, resetAt: NOW + H }),
      mk({ utilization: 0, resetAt: 0 }), mk('x'), mk([]), mk(false), mk(0)]) {
      const r = fu(body);
      assert.match(r.line, /^CHECK fable-use fail · quota endpoint answered without a valid accounts list/, JSON.stringify(body));
    }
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
const END = 'UNKNOWN|0|0\nREFUSED|0|0\nPROBE|0\nEND\n';

test('forge-keys: a clean gateway is ok and reports refused calls by inactive keys', () => {
  const r = fk('KEYS|12\nUNKNOWN|0|0\nREFUSED|11|4\nPROBE|2010\nEND\n');
  assert.equal(r.status, 0);
  assert.match(r.line, /^CHECK forge-keys ok · 12 active keys, none outside its allowlist, none idle 30 days, no unknown spenders, refused calls by inactive keys in 7 days: 11 \(4 by deleted keys\), plus 2010 using the known wrong token \(the status page probe sends it\), at /);
});

test('forge-keys: spend outside an allowlist, an idle key or an unknown spender warns, naming aliases', () => {
  let r = fk(`KEYS|3\nOUT|ha-ember-2|donkey|2|1798400000\n${END}`);
  assert.match(r.line, /^CHECK forge-keys warn · 3 active keys, spend outside allowlist: ha-ember-2→donkey ×2, /);
  r = fk(`KEYS|1\nIDLE|\n${END}`);
  assert.match(r.line, /^CHECK forge-keys warn · .*unused 30 days \(prune candidates\): \(no alias\)/);
  r = fk(`KEYS|1\nOUT||ember|1|1798400000\n${END}`);
  assert.match(r.line, /^CHECK forge-keys warn · .*spend outside allowlist: \(no alias\)→ember ×1/);
  r = fk(`KEYS|3\nIDLE|mail-sort\nIDLE|star-route\n${END}`);
  assert.match(r.line, /unused 30 days \(prune candidates\): mail-sort star-route/);
  r = fk('KEYS|3\nUNKNOWN|7|3\nREFUSED|0|0\nPROBE|0\nEND\n');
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

function fkSql() {
  const d = fresh(); const p = join(d, 'psql'); const sql = join(d, 'sql');
  writeFileSync(p, `#!/bin/sh\ncat > '${sql}'\nprintf 'KEYS|1\\nUNKNOWN|0|0\\nREFUSED|0|0\\nPROBE|0\\nEND\\n'\n`); chmodSync(p, 0o755);
  run('forge-keys.sh', { CHECK_FORGE_PSQL: p });
  return readFileSync(sql, 'utf8');
}

test('forge-keys (Flow 5ca54580): the status page wrong-token probe is counted apart from refused calls, by sha256 in SQL', () => {
  const q = fkSql();
  const refused = q.split("SELECT 'REFUSED'")[1].split("SELECT 'PROBE'")[0];
  const probe = q.split("SELECT 'PROBE'")[1].split("SELECT 'END'")[0];
  assert.match(refused, /AND s\.api_key <> encode\(sha256\(convert_to\('wrong', 'UTF8'\)\), 'hex'\)/);
  assert.match(probe, /AND s\.api_key = encode\(sha256\(convert_to\('wrong', 'UTF8'\)\), 'hex'\)/);
  assert.match(probe, /s\.status <> 'success'/, 'only refused probe calls count as the probe');
  assert.doesNotMatch(q, /8810ad58/, 'no hash constant: the token itself is named, the hash is computed');
});

test('forge-keys (Flow 5ca54580): a fallback excuses a call only when the router fell back from an allowed alias', () => {
  const out = fkSql().split("SELECT 'IDLE'")[0];
  const o = out.split("SELECT 'FALLBACK'")[0];
  assert.match(o, /AND NOT \(coalesce\(s\.metadata::jsonb ->> 'attempted_fallbacks', ''\) ~ '\^\[1-9\]\[0-9\]\*\$'\s+AND coalesce\(s\.metadata::jsonb ->> 'original_model_group', ''\) = ANY\(array_remove\(coalesce\(t\.models, '\{\}'\), NULL\)\)\)/);
  assert.match(o, /AND NOT \(s\.model_group = ANY\(array_remove\(coalesce\(t\.models, '\{\}'\), NULL\)\)\)/, 'the served model is still checked first');
});

test('forge-keys (xreview r1 of PR 129): an allowlist holding NULL cannot hide a call (x = ANY of a list with NULL is NULL)', () => {
  const out = fkSql().split("SELECT 'IDLE'")[0];
  assert.doesNotMatch(out, /= ANY\(coalesce\(t\.models, '\{\}'\)\)/, 'every membership test drops NULL elements');
  assert.equal((out.match(/= ANY\(array_remove\(coalesce\(t\.models, '\{\}'\), NULL\)\)/g) || []).length, 6);
});

test('forge-keys (xreview r1 of PR 129): an excused fallback is still printed, never dropped', () => {
  const r = fk('KEYS|17\nFALLBACK|dreamteam|brief-summary|local/b60-qwen36-coder|3\nUNKNOWN|0|0\nREFUSED|6|0\nPROBE|2010\nEND\n');
  assert.match(r.line, /^CHECK forge-keys ok · 17 active keys, none outside its allowlist, .*, served by fallback in 30 days: dreamteam asked brief-summary, served local\/b60-qwen36-coder ×3, refused calls by inactive keys in 7 days: 6 /);
  const q = fkSql().split("SELECT 'FALLBACK'")[1].split("SELECT 'IDLE'")[0];
  assert.match(q, /AND coalesce\(s\.metadata::jsonb ->> 'attempted_fallbacks', ''\) ~ '\^\[1-9\]\[0-9\]\*\$'/, 'FALLBACK lists exactly what OUT excuses');
});

test('forge-keys (xreview r1 of PR 129): the known wrong token far above the probe rate warns', () => {
  assert.match(fk('KEYS|1\nUNKNOWN|0|0\nREFUSED|0|0\nPROBE|2800\nEND\n').line, /^CHECK forge-keys ok · /);
  assert.match(fk('KEYS|1\nUNKNOWN|0|0\nREFUSED|0|0\nPROBE|2801\nEND\n').line, /^CHECK forge-keys warn · .*the known wrong token was refused 2801 times in 7 days, over the 2800 the status page probe accounts for/);
});

test('forge-keys: an unreadable or cut-off database answer fails, never reads as clean', () => {
  let r = fk('', { rc: 1 });
  assert.equal(r.status, 0); assert.match(r.line, /^CHECK forge-keys fail · cannot read the gateway database/);
  r = fk('KEYS|12\nUNKNOWN|0|0\n');
  assert.equal(r.status, 0); assert.match(r.line, /^CHECK forge-keys fail · gateway database answered incompletely/);
  r = fk('KEYS|12\nUNKNOWN|0|0\nREFUSED|0|0\nEND\n');   // no PROBE row: an older query or a cut answer
  assert.equal(r.status, 0); assert.match(r.line, /^CHECK forge-keys fail · gateway database answered incompletely/);
  // each fixture is a valid answer but for its one fault (xreview r1 of PR 129: they carry PROBE|0, so a missing
  // PROBE row is not what makes them fail)
  assert.match(fk('KEYS|1\nUNKNOWN|0|0\nREFUSED|0|0\nPROBE|0\nEND\n').line, /^CHECK forge-keys ok · /, 'the base answer is valid');
  for (const bad of ['UNKNOWN|0|0\nREFUSED|0|0\nPROBE|0\nEND\n', 'KEYS|1\nEND\n', 'KEYS|1\nUNKNOWN|garbled|1\nREFUSED|0|0\nPROBE|0\nEND\n',
    'KEYS|1\nUNKNOWN|0|0\nUNKNOWN|5|1\nREFUSED|0|0\nPROBE|0\nEND\n', 'KEYS|1\nUNKNOWN|0|0\nREFUSED|0|0\nPROBE|0\nWHAT|x\nEND\n',
    'KEYS|1\nUNKNOWN|0|0\nREFUSED|0|0\nPROBE|0\nOUT|a|b|many\nEND\n',
    'KEYS|1\nUNKNOWN|0|0\nREFUSED|0|0\nPROBE|0\nOUT|a|b|2\nEND\n',   // an OUT row without its newest call: an older query (Flow bb66d6c8)
    'KEYS|1\nUNKNOWN|0|0\nREFUSED|0|0\nPROBE|0\nEND\nEND\n', 'KEYS|1\nUNKNOWN|0|0\nREFUSED|0|0\nPROBE|0\nEND\nOUT|a|b|1\n',
    'KEYS|1\nUNKNOWN|9223372036854775808|1\nREFUSED|0|0\nPROBE|0\nEND\n', 'KEYS|1\nUNKNOWN|0|0\nREFUSED|0|0\nPROBE|0\nFALLBACK|a|b|c|x\nEND\n']) {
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
  const r = summary({ 'pool-quota': ['CHECK pool-quota ok · x · y', 5], 'proxy-wrapper': ['CHECK proxy-wrapper ok · x · y', 5], 'forge-keys': ['CHECK forge-keys ok · x · y', 600], 'fable-use': ['CHECK fable-use ok · x · y', 600], 'resets-banked': ['CHECK resets-banked ok · x · y', 600], 'security-scan': ['CHECK security-scan ok · x · y', 600], 'usage-ledger': ['CHECK usage-ledger ok · x · y', 20], 'master-red': ['CHECK master-red ok · x · y', 60], 'gate-host-disk': ['CHECK gate-host-disk ok · x · y', 20] });
  assert.equal(r.status, 0); assert.equal(r.stdout, '');
});

test('summary: gate-host-disk runs every 4 min (Flow 5b1015ba): a result older than 20 min is stale (one run reading three hung hosts takes about 16 min), a missing one is named', () => {
  const ok = (n) => [`CHECK ${n} ok · x · y`, 5];
  const all = Object.fromEntries(['pool-quota', 'proxy-wrapper', 'forge-keys', 'fable-use', 'resets-banked', 'security-scan', 'usage-ledger', 'master-red'].map((n) => [n, ok(n)]));
  assert.match(summary({ ...all, 'gate-host-disk': ['CHECK gate-host-disk ok · x · y', 21] }).stdout.trim(), /^CHECK gate-host-disk warn · last result is 21 min old \(max 20\)/);
  assert.match(summary(all).stdout.trim(), /^CHECK gate-host-disk warn · no result yet/);
  assert.equal(summary({ ...all, 'gate-host-disk': ['CHECK gate-host-disk warn · gpu1 19.0G free · y', 3] }).stdout.trim(), 'CHECK gate-host-disk warn · gpu1 19.0G free · y');
});

test('summary: a malformed or multi-line result is a warn, never silence', () => {
  const r = summary({ 'pool-quota': ['CHECK pool-quota ok garbage', 5], 'proxy-wrapper': ['CHECK proxy-wrapper ok · x · y\nCHECK proxy-wrapper fail · z · y', 5], 'forge-keys': ['CHECK forge-keys ok · x · y', 5], 'fable-use': ['CHECK fable-use ok · x · y', 5], 'resets-banked': ['CHECK resets-banked ok · x · y', 5], 'security-scan': ['CHECK security-scan ok · x · y', 5], 'usage-ledger': ['CHECK usage-ledger ok · x · y', 5], 'master-red': ['CHECK master-red ok · x · y', 5], 'gate-host-disk': ['CHECK gate-host-disk ok · x · y', 5] });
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
  assert.match(lines[6], /^CHECK usage-ledger warn · no result yet/);
});

test('summary: a usage-ledger result older than 30 min (two runs) is flagged stale', () => {
  const ok = (n) => [`CHECK ${n} ok · x · y`, 5];
  const r = summary({ 'pool-quota': ok('pool-quota'), 'proxy-wrapper': ok('proxy-wrapper'), 'forge-keys': ok('forge-keys'), 'fable-use': ok('fable-use'), 'resets-banked': ok('resets-banked'), 'security-scan': ok('security-scan'), 'usage-ledger': ['CHECK usage-ledger ok · x · y', 31] });
  assert.match(r.stdout.trim(), /^CHECK usage-ledger warn · last result is 31 min old \(max 30\): timer stopped\?/);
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

test('lib: a caller\'s EXIT trap still removes its own temp dir after check_emit exits (no local shadows it)', () => {
  // check_emit ends in `exit`, so the caller's trap runs in check_emit's dynamic scope: a `local tmp` (or dir, line ...)
  // there was what the trap saw, and master-red.sh / security-scan.sh leaked a temp dir per run (2026-12-14).
  for (const v of ['tmp', 'dir', 'line', 'name', 'status', 'fact', 'next']) {
    const d = fresh(), t = fresh();
    const r = spawnSync('bash', ['-c', `. '${join(C, 'lib.sh')}'; ${v}=$(mktemp -d); trap 'rm -rf -- "$${v}"' EXIT; touch "$${v}/reading"; check_emit demo ok "a fact" next`],
      { env: { ...BASE_ENV, CHECK_STATE_DIR: d, TMPDIR: t }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(readdirSync(t), [], `a trap on $${v} left its temp dir behind`);
    assert.equal(readFileSync(join(d, 'demo.line'), 'utf8').trim(), 'CHECK demo ok · a fact · next');
  }
});

test('lib: overlapping check_emit runs each publish a whole line and keep every log line, rotation included', async () => {
  const d = fresh();
  // past the rotation point (2500), so every run below rotates while the others append
  writeFileSync(join(d, 'demo.log'), Array.from({ length: 2600 }, (_, i) => `old ${i}`).join('\n') + '\n');
  const runs = Array.from({ length: 20 }, (_, i) => new Promise((resolve) => {
    const c = spawn('bash', ['-c', `. '${join(C, 'lib.sh')}'; check_emit demo ok "fact ${'x'.repeat(i * 50)} n${i}" next`],
      { env: { ...BASE_ENV, CHECK_STATE_DIR: d }, stdio: 'ignore' });
    c.on('exit', resolve);
  }));
  await Promise.all(runs);
  const line = readFileSync(join(d, 'demo.line'), 'utf8');
  assert.match(line, /^CHECK demo ok · fact x* n\d+ · next\n$/, `the published line is not one whole line: ${JSON.stringify(line.slice(0, 120))}`);
  const log = readFileSync(join(d, 'demo.log'), 'utf8');
  for (let i = 0; i < 20; i++) assert.match(log, new RegExp(` n${i} · next$`, 'm'), `run ${i}'s log line was lost`);
  assert.deepEqual(readdirSync(d).filter((f) => f.includes('.tmp') || /\.line\.|\.log\./.test(f)), []);
});

test('units: every check has a service and a timer; services run the installed copy', () => {
  for (const name of ['pool-quota', 'proxy-wrapper', 'forge-keys', 'fable-use', 'resets-banked', 'forge-models', 'security-scan', 'proxy-creds', 'usage-ledger', 'master-red']) {
    const svc = readFileSync(join(C, 'systemd', `teamclaude-check-${name}.service`), 'utf8');
    assert.match(svc, new RegExp(`^ExecStart=%h/\\.local/libexec/teamclaude-checks/${name}\\.sh$`, 'm'));
    assert.match(readFileSync(join(C, 'systemd', `teamclaude-check-${name}.timer`), 'utf8'), /^Persistent=true$/m);
  }
  // the ledger's sampler is node, every 5 minutes
  assert.match(readFileSync(join(C, 'systemd', 'teamclaude-check-usage-sample.service'), 'utf8'), /^ExecStart=\/usr\/bin\/env node %h\/\.local\/libexec\/teamclaude-checks\/usage-sample\.mjs$/m);
  assert.match(readFileSync(join(C, 'systemd', 'teamclaude-check-usage-sample.timer'), 'utf8'), /^OnCalendar=\*:00\/5$/m);
});

// ---------- proxy-creds (Flow 0d1ee709: no client key in a proxy URL, nor the forwarder key out of its file, on any fleet host)
const FAKE_KEY = 'tc-' + 'ab12'.repeat(12);
/** A host's HOME (and /proc stand-in): files, process environments, and optionally a systemd user environment. */
function pcHome({ files = {}, procs = [], sysenv = null, modes = {} } = {}) {
  const home = fresh(), proc = join(home, 'proc');
  for (const [rel, body] of Object.entries(files)) { mkdirSync(dirname(join(home, rel)), { recursive: true }); writeFileSync(join(home, rel), body); }
  for (const [rel, mode] of Object.entries(modes)) chmodSync(join(home, rel), mode);
  mkdirSync(proc);
  // [comm, env, argv?, {exe?, ppid?}]: argv defaults to [comm]; exe is a symlink target; ppid feeds /proc/PID/status
  procs.forEach(([comm, env, argv = [comm], o = {}], i) => {
    const d = join(proc, String(100 + i)); mkdirSync(d);
    writeFileSync(join(d, 'comm'), comm + '\n'); writeFileSync(join(d, 'environ'), env.join('\0') + '\0');
    writeFileSync(join(d, 'cmdline'), argv.join('\0') + '\0');
    writeFileSync(join(d, 'status'), `Name:\t${comm}\nPPid:\t${o.ppid ?? 1}\n`);
    if (o.exe) symlinkSync(o.exe, join(d, 'exe'));
  });
  // no user manager unless the test gives one (never the real one of the host running the tests)
  const env = { HOME: home, CHECK_PROC_DIR: proc, CHECK_PROXY_CREDS_SYSTEMCTL: 'none' };
  if (sysenv !== null) {
    const sc = join(home, 'systemctl-stub');
    // exit 1 stands for a running user manager whose environment cannot be read
    writeFileSync(sc, sysenv === false ? '#!/bin/sh\nexit 1\n' : `#!/bin/sh\n[ "$1 $2" = "--user show-environment" ] || exit 2\ncat <<'EOF'\n${sysenv.join('\n')}\nEOF\n`);
    chmodSync(sc, 0o755);
    env.CHECK_PROXY_CREDS_SYSTEMCTL = sc;
  }
  return env;
}
/** A fleet registry (hostos.json, and agentcreds.json's extra when given): {name: ssh}; "local" probes this host. */
function pcRegistry(hosts = { here: 'local' }, extra = null, raw = null) {
  const d = fresh();
  writeFileSync(join(d, 'hostos.json'), raw ?? JSON.stringify(Object.fromEntries(Object.entries(hosts).map(([n, ssh]) => [n, { ssh }]))));
  if (extra) writeFileSync(join(d, 'agentcreds.json'), JSON.stringify({ extra: Object.fromEntries(Object.entries(extra).map(([n, ssh]) => [n, { ssh }])) }));
  return d;
}
const pc = (env, registry = pcRegistry()) => run('proxy-creds.sh', { CHECK_PROXY_CREDS_REGISTRY: registry, ...env });

test('proxy-creds: loopback proxies without userinfo, everywhere, are ok', () => {
  const r = pc(pcHome({
    files: { '.config/claude-code/env.sh': 'export HTTPS_PROXY=http://127.0.0.1:3456\nexport NO_PROXY=localhost\n',
             '.claude/settings.json': JSON.stringify({ env: { HTTPS_PROXY: 'http://127.0.0.1:3456', NOTE: 'mail me at a@b.c' } }),
             '.config/systemd/user/teamclaude-forwarder.service': '[Service]\nEnvironment=TC_KEY_FILE=%h/.config/teamclaude-forwarder.key\n',
             '.config/teamclaude-forwarder.key': FAKE_KEY + '\n' },
    modes: { '.config/teamclaude-forwarder.key': 0o600 },
    procs: [['claude', ['HTTPS_PROXY=http://127.0.0.1:3456', 'GIT_URL=https://u:p@github.com/x']]],
    sysenv: ['HOME=/home/x', 'HTTPS_PROXY=http://127.0.0.1:3456'] }));
  assert.equal(r.status, 0);
  assert.match(r.line, LINE);
  assert.match(r.line, /^CHECK proxy-creds ok · no key in a proxy URL on 1 hosts \(here\)/);
});

test('proxy-creds: a key in a proxy URL fails in each config syntax and in a process environment, naming paths, never the key', () => {
  const cases = [
    ['.config/claude-code/env.sh', `export HTTPS_PROXY=https://${FAKE_KEY}@10.0.6.145:3443\n`],
    ['.claude/settings.json', JSON.stringify({ env: { HTTPS_PROXY: `http://${FAKE_KEY}@127.0.0.1:3456` } }, null, 2)],
    ['.config/systemd/user/x.service', `[Service]\nEnvironment=https_proxy=http://k:${FAKE_KEY}@127.0.0.1:3456\n`],
    ['.config/environment.d/50-proxy.conf', `ALL_PROXY="http://${FAKE_KEY}@10.0.6.145:3456"\n`],
  ];
  for (const [rel, body] of cases) {
    const r = pc(pcHome({ files: { [rel]: body } }));
    assert.match(r.line, new RegExp(`^CHECK proxy-creds fail · key in a proxy URL or out of its file on 1 host\\(s\\): here: ${rel.replace(/[.]/g, '\\.')},`), rel);
    assert.ok(!r.stdout.includes(FAKE_KEY) && !readFileSync(join(r.state, 'proxy-creds.line'), 'utf8').includes(FAKE_KEY), `${rel}: key printed`);
  }
  const r = pc(pcHome({ procs: [['2.1.319', ['A=1', `HTTPS_PROXY=https://${FAKE_KEY}@10.0.6.145:3443`]], ['2.1.319', [`http_proxy=http://${FAKE_KEY}@x:1`]], ['bash', ['HTTPS_PROXY=http://127.0.0.1:3456']]] }));
  assert.match(r.line, /fail · .*: 2 process\(es\) \(2\.1\.319×2\), at /);
  assert.ok(!r.stdout.includes(FAKE_KEY));
});

test('proxy-creds: cc\'s teamclaude-remote.env fails (cc teams would write its key back into env.sh)', () => {
  const r = pc(pcHome({ files: { '.config/claude-code/teamclaude-remote.env': `TC_REMOTE=10.0.6.145:3443\nTC_KEY=${FAKE_KEY}\n` } }));
  assert.match(r.line, /^CHECK proxy-creds fail · .*cc remote\.env present, at /);
  assert.ok(!r.stdout.includes(FAKE_KEY));
});

// Round 1 finding 3: the live systemd user-manager environment (`systemctl --user set-environment`, in no file).
test('proxy-creds: a key in the systemd user manager\'s environment fails, never printing it', () => {
  const r = pc(pcHome({ sysenv: ['HOME=/home/x', `HTTPS_PROXY=https://${FAKE_KEY}@10.0.6.145:3443`] }));
  assert.match(r.line, /^CHECK proxy-creds fail · .*here: systemd user environment, at /);
  assert.ok(!r.stdout.includes(FAKE_KEY));
});

// Round 1 finding 3: the forwarder's own config. Its key lives in one 0600 file and nowhere else.
test('proxy-creds: the forwarder key file readable by others, or its key in the unit, a drop-in or the user environment, fails', () => {
  const unit = '[Service]\nEnvironment=TC_KEY_FILE=%h/.config/tc-fwd.key\n';
  let r = pc(pcHome({ files: { '.config/systemd/user/teamclaude-forwarder.service': unit, '.config/tc-fwd.key': FAKE_KEY + '\n' }, modes: { '.config/tc-fwd.key': 0o644 } }));
  assert.match(r.line, /^CHECK proxy-creds fail · .*forwarder key file \.config\/tc-fwd\.key mode 644, at /);
  for (const [where, files, sysenv] of /** @type {Array<[string, Record<string, string>, string[] | null]>} */ ([
    ['.config/systemd/user/teamclaude-forwarder.service', { '.config/systemd/user/teamclaude-forwarder.service': unit + `Environment=TC_KEY=${FAKE_KEY}\n` }, null],
    ['.config/systemd/user/teamclaude-forwarder.service.d/key.conf', { '.config/systemd/user/teamclaude-forwarder.service': unit, '.config/systemd/user/teamclaude-forwarder.service.d/key.conf': `[Service]\nEnvironment=K=${FAKE_KEY}\n` }, null],
    ['systemd-user-environment', { '.config/systemd/user/teamclaude-forwarder.service': unit }, ['HOME=/h', `TC_KEY=${FAKE_KEY}`]],
  ])) {
    r = pc(pcHome({ files: { ...files, '.config/tc-fwd.key': FAKE_KEY + '\n' }, modes: { '.config/tc-fwd.key': 0o600 }, sysenv }));
    assert.match(r.line, new RegExp(`^CHECK proxy-creds fail · .*forwarder key outside its file: [^;]*${where.replace(/[.]/g, '\\.')}`), where);
    assert.ok(!r.stdout.includes(FAKE_KEY), `${where}: key printed`);
  }
});

// Round 1 finding 2: what could not be inspected is a fail with the reason, never a clean host.
test('proxy-creds: an unreadable config file, an unreadable process environment, or an unreadable user manager fails', () => {
  if (process.getuid?.() === 0) return;   // root reads mode-000 files: the case cannot be built
  let r = pc(pcHome({ files: { '.bashrc': `export https_proxy=http://${FAKE_KEY}@127.0.0.1:3456\n` }, modes: { '.bashrc': 0o000 } }));
  assert.match(r.line, /^CHECK proxy-creds fail · could not inspect 1 host\(s\): here: unreadable \.bashrc, at /);
  // a claude or node session process is dumpable by design: an unreadable one is itself a finding (Sen 06:34 Sun)
  for (const comm of ['claude', '2.1.319', 'node']) {
    const h = pcHome({ procs: [[comm, ['HTTPS_PROXY=http://127.0.0.1:3456']]] });
    chmodSync(join(h.CHECK_PROC_DIR, '100', 'environ'), 0o000);
    r = pc(h);
    assert.match(r.line, new RegExp(`^CHECK proxy-creds fail · could not inspect 1 host\\(s\\): here: 1 claude/node session process environment\\(s\\) could not be read: ${comm.replace(/[.]/g, '\\.')}×1, at `), comm);
  }
  r = pc({ ...pcHome(), CHECK_PROC_DIR: '/nonexistent-proc' });
  assert.match(r.line, /could not inspect 1 host\(s\): here: no process table at \/nonexistent-proc/);
  r = pc(pcHome({ sysenv: false }));
  assert.match(r.line, /could not inspect 1 host\(s\): here: the systemd user manager runs but its environment could not be read/);
});

// Sen 06:34 Sun ruling (b): processes the kernel will not show (not dumpable: ssh, sandboxed services) are a WARN by comm
// and count, never clean; a finding elsewhere still fails and names them too.
test('proxy-creds: unreadable non-session processes warn by comm and count, never clean', () => {
  if (process.getuid?.() === 0) return;
  const h = pcHome({ procs: [['ssh', ['A=1']], ['rrdtool', ['A=1']], ['rrdtool', ['A=1']], ['bash', ['HTTPS_PROXY=http://127.0.0.1:3456']]] });
  for (const i of [100, 101, 102]) chmodSync(join(h.CHECK_PROC_DIR, String(i), 'environ'), 0o000);
  let r = pc(h);
  assert.match(r.line, /^CHECK proxy-creds warn · no key in a proxy URL on 0 host\(s\) \(none\); process environments the kernel will not show \(not dumpable\), never counted clean: here: 3 \(rrdtool×2,ssh×1\), at /);
  const h2 = pcHome({ files: { '.bashrc': `export https_proxy=http://${FAKE_KEY}@127.0.0.1:3456\n` }, procs: [['ssh', ['A=1']]] });
  chmodSync(join(h2.CHECK_PROC_DIR, '100', 'environ'), 0o000);
  r = pc(h2);
  assert.match(r.line, /^CHECK proxy-creds fail · .*here: \.bashrc; environments not readable: here: 1 \(ssh×1\), at /);
});

// The probe is POSIX sh: the Alpine VMs (the teamclaude VM, oracle) have no bash.
test('proxy-creds: the probe runs under a POSIX sh (dash, or BusyBox where present) with the same verdict', () => {
  const env = pcHome({ files: { '.bashrc': `export https_proxy=http://${FAKE_KEY}@127.0.0.1:3456\n` } });
  for (const sh of ['dash', 'busybox']) {
    const which = spawnSync('sh', ['-c', `command -v ${sh}`], { encoding: 'utf8' });
    if (which.status !== 0) continue;
    const r = spawnSync(sh, sh === 'busybox' ? ['sh', join(C, 'proxy-creds-probe.sh')] : [join(C, 'proxy-creds-probe.sh')], { env: { ...BASE_ENV, ...env }, encoding: 'utf8' });
    assert.equal(r.status, 0, `${sh}: ${r.stderr}`);
    assert.match(r.stdout, /^FILE \.bashrc$/m, sh);
    assert.match(r.stdout, /\nEND\n?$/, sh);
    assert.ok(!r.stdout.includes(FAKE_KEY), sh);
  }
});

// ----- round 2 of PR 94 (xreview 7257251630; Sen 06:50 Sun): one test per finding
const unreadableProc = (h, i = 0) => chmodSync(join(h.CHECK_PROC_DIR, String(100 + i), 'environ'), 0o000);

// Finding 1: each registry entry is type-checked before serialisation; a hop never becomes the destination.
test('proxy-creds r3: a registry entry with a via and no ssh, a numeric ssh, or a non-object extra is a bad registry', () => {
  const clean = pcHome();
  for (const [what, host, extra] of /** @type {Array<[string, string, string | null]>} */ ([
    ['a via and no ssh', JSON.stringify({ here: { ssh: 'local' }, guest: { via: 'attacker.example' } }), null],
    ['a numeric ssh', JSON.stringify({ here: { ssh: 'local' }, num: { ssh: 42 } }), null],
    ['a non-string via', JSON.stringify({ here: { ssh: 'local' }, v: { ssh: 'x', via: 7 } }), null],
    ['an entry that is not an object', JSON.stringify({ here: { ssh: 'local' }, s: 'host' }), null],
    ['extra: false', JSON.stringify({ here: { ssh: 'local' } }), JSON.stringify({ extra: false })],
  ])) {
    const d = fresh();
    writeFileSync(join(d, 'hostos.json'), host);
    if (extra) writeFileSync(join(d, 'agentcreds.json'), extra);
    const r = pc(clean, d);
    assert.match(r.line, /^CHECK proxy-creds fail · fleet registry \(.*\): (hostos|agentcreds)\.json (entry \S+ is not a host|unreadable or not an object)/, `${what}: ${r.line}`);
    assert.doesNotMatch(r.line, /attacker/, `${what}: the hop was used as a destination`);
  }
});

// Finding 2: an unreadable session is known by more than its comm: argv[0], /proc/PID/exe, or a JS program argument;
// an unclassifiable one fails; a not-dumpable child of a session is named with it.
test('proxy-creds r3: an unreadable process renamed away from claude/node is still a session by argv, exe or a JS argument', () => {
  for (const [what, proc] of /** @type {Array<[string, any]>} */ ([
    ['argv[0] node', ['worker', ['A=1'], ['/usr/bin/node', 'x']]],
    ['exe node', ['worker', ['A=1'], ['worker'], { exe: '/usr/lib/node-v24/bin/node' }]],
    ['a JS program argument', ['worker', ['A=1'], ['worker', '/srv/app/main.mjs']]],
  ])) {
    const h = pcHome({ procs: [proc] }); unreadableProc(h);
    const r = pc(h);
    assert.match(r.line, /^CHECK proxy-creds fail · could not inspect 1 host\(s\): here: 1 claude\/node session process environment\(s\) could not be read: worker×1/, `${what}: ${r.line}`);
  }
  const h = pcHome({ procs: [['worker', ['A=1']]] }); unreadableProc(h);
  rmSync(join(h.CHECK_PROC_DIR, '100', 'cmdline'));
  assert.match(pc(h).line, /could not be read: worker\(unclassifiable:pid100\)×1/, 'no command line: unclassifiable is a fail naming pid and comm');
  const h2 = pcHome({ procs: [['2.1.319', ['HTTPS_PROXY=http://127.0.0.1:3456']], ['ssh', ['A=1'], ['ssh', 'host'], { ppid: 100 }]] }); unreadableProc(h2, 1);
  assert.match(pc(h2).line, /^CHECK proxy-creds warn · .*here: 1 \(ssh\(under:2\.1\.319\)×1\)/, 'a not-dumpable child of a session warns, named with its session');
});

// Findings 3 and 4: the key file a forwarder declares, in any systemd spelling, a drop-in or an EnvironmentFile, is the
// one checked; a declared one that is missing fails.
test('proxy-creds r3: a quoted Environment=, a drop-in or an EnvironmentFile declaring the key file is followed; declared and missing fails', () => {
  const k = '.config/other.key';
  for (const [what, files] of /** @type {Array<[string, Record<string, string>]>} */ ([
    ['quoted Environment=', { '.config/systemd/user/teamclaude-forwarder.service': `[Service]\nEnvironment="TC_UPSTREAM_PORT=3443" "TC_KEY_FILE=%h/${k}"\n` }],
    ['a drop-in', { '.config/systemd/user/teamclaude-forwarder.service': '[Service]\nExecStart=/x\n', '.config/systemd/user/teamclaude-forwarder.service.d/key.conf': `[Service]\nEnvironment=TC_KEY_FILE=%h/${k}\n` }],
    ['an EnvironmentFile', { '.config/systemd/user/teamclaude-forwarder.service': '[Service]\nEnvironmentFile=%h/.config/fwd.env\n', '.config/fwd.env': `TC_KEY_FILE=%h/${k}\n` }],
  ])) {
    const r = pc(pcHome({ files: { ...files, [k]: FAKE_KEY + '\n' }, modes: { [k]: 0o644 } }));
    assert.match(r.line, /forwarder key file \.config\/other\.key mode 644/, `${what}: ${r.line}`);
  }
  let r = pc(pcHome({ files: { '.config/systemd/user/teamclaude-forwarder.service': `[Service]\nEnvironment="TC_KEY_FILE=%h/${k}"\n` } }));
  assert.match(r.line, /^CHECK proxy-creds fail · could not inspect 1 host\(s\): here: forwarder key file declared but missing: \.config\/other\.key/, r.line);
  r = pc(pcHome({ files: { '.config/systemd/user/teamclaude-forwarder.service': '[Service]\nEnvironmentFile=%h/.config/gone.env\n' } }));
  assert.match(r.line, /forwarder EnvironmentFile missing: \.config\/gone\.env/, r.line);
  r = pc(pcHome({ files: { '.config/systemd/user/teamclaude-forwarder.service': '[Service]\nEnvironmentFile=-%h/.config/gone.env\n' } }));
  assert.doesNotMatch(r.line, /EnvironmentFile missing/, 'an optional (-) EnvironmentFile may be absent');
});

// Finding 5: the current forwarder key in a process environment, under any name, fails without printing it.
test('proxy-creds r3: the current forwarder key in a process environment under a non-proxy name fails', () => {
  const r = pc(pcHome({ files: { '.config/teamclaude-forwarder.key': FAKE_KEY + '\n' }, modes: { '.config/teamclaude-forwarder.key': 0o600 },
    procs: [['bash', ['HTTPS_PROXY=http://127.0.0.1:3456', `TC_KEY=${FAKE_KEY}`]]] }));
  assert.match(r.line, /^CHECK proxy-creds fail · .*forwarder key outside its file: process-environment:bash×1/, r.line);
  assert.ok(!r.stdout.includes(FAKE_KEY));
});

// Finding 6: systemctl --user show-environment shell-quotes values that need it; a quoted keyed URL is still found.
test('proxy-creds r3: a keyed proxy URL in the user manager, quoted the way systemctl prints it, fails', () => {
  for (const line of [`HTTPS_PROXY='https://old$k@proxy.example:3443'`, `https_proxy=$'https://old\\tk@proxy.example:3443'`]) {
    const r = pc(pcHome({ sysenv: ['HOME=/home/x', line] }));
    assert.match(r.line, /^CHECK proxy-creds fail · .*here: systemd user environment/, `${line}: ${r.line}`);
  }
});

// ----- round 3 of PR 94 (xreview 7260957897; Sen 11:05 Sun)
// Finding 1: a quoted EnvironmentFile= path is followed (systemd accepts "path" and 'path').
test('proxy-creds r4: a quoted EnvironmentFile= path is followed to the key file it declares', () => {
  for (const q of ['"', "'"]) {
    const r = pc(pcHome({ files: { '.config/systemd/user/teamclaude-forwarder.service': `[Service]\nEnvironmentFile=${q}%h/.config/fwd.env${q}\n`,
      '.config/fwd.env': 'TC_KEY_FILE=%h/.config/other.key\n', '.config/other.key': FAKE_KEY + '\n' }, modes: { '.config/other.key': 0o644 } }));
    assert.match(r.line, /forwarder key file \.config\/other\.key mode 644/, `${q}: ${r.line}`);
    assert.doesNotMatch(r.line, /EnvironmentFile missing/, `${q}: the quotes were kept in the path`);
  }
});

// Finding 2: a process whose command line cannot be read is never skipped as a kernel thread: it is unclassifiable, a
// fail naming its pid and comm, even when its environment is readable.
test('proxy-creds r4: an unreadable command line fails naming pid and comm, even with a readable environment', () => {
  if (process.getuid?.() === 0) return;
  const h = pcHome({ procs: [['bash', ['HTTPS_PROXY=http://127.0.0.1:3456']], ['mystery', ['A=1']]] });
  chmodSync(join(h.CHECK_PROC_DIR, '101', 'cmdline'), 0o000);
  const r = pc(h);
  assert.match(r.line, /^CHECK proxy-creds fail · could not inspect 1 host\(s\): here: 1 claude\/node session process environment\(s\) could not be read: mystery\(unclassifiable:pid101\)×1/, r.line);
});

// Finding 3: the forwarder's EnvironmentFile is scanned for the key like any other config file.
test('proxy-creds r4: the current key inside a forwarder EnvironmentFile is a leak', () => {
  const r = pc(pcHome({ files: { '.config/systemd/user/teamclaude-forwarder.service': '[Service]\nEnvironmentFile=%h/.config/fwd.env\n',
    '.config/fwd.env': `TC_KEY_FILE=%h/.config/teamclaude-forwarder.key\nTC_KEY=${FAKE_KEY}\n`,
    '.config/teamclaude-forwarder.key': FAKE_KEY + '\n' }, modes: { '.config/teamclaude-forwarder.key': 0o600 } }));
  assert.match(r.line, /forwarder key outside its file: [^;]*\.config\/fwd\.env/, r.line);
  assert.ok(!r.stdout.includes(FAKE_KEY));
});

// ----- round 4 of PR 94 (xreview 7261056436; Sen 11:14 Sun): EnvironmentFile parsed as systemd does
const UNIT = '.config/systemd/user/teamclaude-forwarder.service';
// Test 1: the directive's quotes come off first, THEN the dash: "-path" is an optional file that may be missing.
test('proxy-creds r5: EnvironmentFile="-path" is unquoted first, then optional by its dash', () => {
  for (const v of ['"-%h/.config/gone.env"', "'-%h/.config/gone.env'", '-%h/.config/gone.env']) {
    const r = pc(pcHome({ files: { [UNIT]: `[Service]\nEnvironmentFile=${v}\n` } }));
    assert.doesNotMatch(r.line, /EnvironmentFile missing/, `${v}: an optional file was required: ${r.line}`);
  }
  const r = pc(pcHome({ files: { [UNIT]: '[Service]\nEnvironmentFile="%h/.config/gone.env"\n' } }));
  assert.match(r.line, /forwarder EnvironmentFile missing: \.config\/gone\.env/, r.line);
});

// Test 2: comment and blank lines are not part of the environment: a commented TC_KEY_FILE declares nothing and a
// commented EnvironmentFile= names no file. A key written in a comment is still a key on disk, though: the leak scan
// reads the raw text as well as the constructed values (the commit security review, round 5).
test('proxy-creds r5: comment lines declare nothing; a key in a comment is still a leak', () => {
  const base = { [UNIT]: '[Service]\n# EnvironmentFile=%h/.config/never.env\n;Environment=TC_KEY_FILE=%h/.config/never.key\nEnvironmentFile=%h/.config/fwd.env\n',
    '.config/teamclaude-forwarder.key': FAKE_KEY + '\n' };
  const modes = { '.config/teamclaude-forwarder.key': 0o600 };
  let r = pc(pcHome({ files: { ...base, '.config/fwd.env': '# TC_KEY_FILE=%h/.config/nope.key\n\n; a comment\nTC_UPSTREAM_PORT=3443\n' }, modes }));
  assert.match(r.line, /^CHECK proxy-creds ok · /, r.line);
  r = pc(pcHome({ files: { ...base, '.config/fwd.env': `#TC_KEY=${FAKE_KEY}\nTC_UPSTREAM_PORT=3443\n` }, modes }));
  assert.match(r.line, /forwarder key outside its file: [^;]*\.config\/fwd\.env/, r.line);
});

// The commit security review, round 5: a unit line continued with a backslash is one line to systemd; TC_KEY_FILE named
// where no declaration is parsed (an ExecStart= argument) is an unresolved key file, a fail.
test('proxy-creds r5: a continued Environment= line is followed; TC_KEY_FILE outside a parsed declaration fails', () => {
  let r = pc(pcHome({ files: { [UNIT]: '[Service]\nEnvironment="X=1" \\\n  "TC_KEY_FILE=%h/.config/other.key"\n', '.config/other.key': FAKE_KEY + '\n' }, modes: { '.config/other.key': 0o644 } }));
  assert.match(r.line, /forwarder key file \.config\/other\.key mode 644/, r.line);
  r = pc(pcHome({ files: { [UNIT]: '[Service]\nExecStart=/usr/bin/env TC_KEY_FILE=/srv/k.key node fwd.mjs\n' } }));
  assert.match(r.line, /^CHECK proxy-creds fail · could not inspect 1 host\(s\): here: forwarder TC_KEY_FILE outside a parsed declaration: \.config\/systemd\/user\/teamclaude-forwarder\.service/, r.line);
  // even beside a declaration the parser did read
  r = pc(pcHome({ files: { [UNIT]: '[Service]\nEnvironment=TC_KEY_FILE=%h/.config/other.key\nExecStart=/usr/bin/env TC_KEY_FILE=/srv/k.key node fwd.mjs\n', '.config/other.key': FAKE_KEY + '\n' }, modes: { '.config/other.key': 0o600 } }));
  assert.match(r.line, /forwarder TC_KEY_FILE outside a parsed declaration/, r.line);
  // a key in a comment of the unit is still a key on disk
  r = pc(pcHome({ files: { [UNIT]: `[Service]\n# old: TC_KEY=${FAKE_KEY}\n`, '.config/teamclaude-forwarder.key': FAKE_KEY + '\n' }, modes: { '.config/teamclaude-forwarder.key': 0o600 } }));
  assert.match(r.line, /forwarder key outside its file: [^;]*teamclaude-forwarder\.service/, r.line);
});

// Test 3 (round 5 of PR 94, xreview 7266851437): the key is compared with what SYSTEMD builds, and the fixtures are
// the constructions systemd 259 itself produced (scratch/lane/sd-env-probe.sh: real units, their environment read back
// through `env`). EnvironmentFile: quoted pieces concatenate; unquoted, a backslash drops and keeps the next character;
// a backslash-newline joins lines; inside "…" a backslash before an ordinary character STAYS, so that value is not the key.
test('proxy-creds r6: EnvironmentFile values are built as systemd builds them (each fixture verified against systemd 259)', () => {
  const half = FAKE_KEY.length / 2;
  const [a, b] = [FAKE_KEY.slice(0, half), FAKE_KEY.slice(half)];   // b starts with "a": an ordinary character
  const env = (line) => pc(pcHome({ files: { [UNIT]: '[Service]\nEnvironmentFile=%h/.config/fwd.env\n', '.config/fwd.env': line + '\n',
    '.config/teamclaude-forwarder.key': FAKE_KEY + '\n' }, modes: { '.config/teamclaude-forwarder.key': 0o600 } }));
  for (const [what, line] of [
    ['"…"\'…\' concatenated (systemd: F_CONCAT="x"\'y\' is xy)', `TC_KEY="${a}"'${b}'`],
    ['an unquoted backslash dropped (systemd: F_UNQ_ORD=a\\qb is aqb)', `TC_KEY=${a}\\${b}`],
    ['a backslash-newline joined (systemd: F_CONT=a\\<nl>b is ab)', `TC_KEY=${a}\\\n${b}`],
    ['a "…" backslash-newline joined (systemd: F_DQ_CONT is ab)', `TC_KEY="${a}\\\n${b}"`],
  ]) {
    const r = env(line);
    assert.match(r.line, /forwarder key outside its file: [^;]*\.config\/fwd\.env/, `${what}: ${r.line}`);
    assert.ok(!r.stdout.includes(FAKE_KEY), `${what}: key printed`);
  }
  // systemd: F_DQ_ORD="a\qb" is a\qb: inside double quotes the backslash stays, so the variable does NOT hold the key
  const r = env(`TC_KEY="${a}\\${b}"`);
  assert.match(r.line, /^CHECK proxy-creds ok · /, `a "…" backslash before an ordinary character is kept: ${r.line}`);
});

// Round 5 finding 1: a unit's Environment= words get systemd's C escapes, in both quote kinds (systemd: U_X="\x61\x62" is
// ab, U_OCT=\101 is A, U_U=A is A, U_SQ='a\x61b' is aab). A key written with any of them is the key.
test('proxy-creds r6: a key written with systemd C escapes in a unit Environment= is found', () => {
  const rest = FAKE_KEY.slice(4);   // FAKE_KEY is "tc-a" + rest: its fourth character is "a" (0x61, octal 141)
  for (const [what, word] of [['\\x61 in "…"', `"TC_KEY=tc-\\x61${rest}"`], ['octal \\141', `TC_KEY=tc-\\141${rest}`],
    ['\\u0061', `"TC_KEY=tc-\\u0061${rest}"`], ['\\x61 inside \'…\'', `'TC_KEY=tc-\\x61${rest}'`], ['\\s and \\\\ around it', `"X=a\\sb\\\\c" "TC_KEY=tc-\\x61${rest}"`]]) {
    const r = pc(pcHome({ files: { [UNIT]: `[Service]\nEnvironment=${word}\n`, '.config/teamclaude-forwarder.key': FAKE_KEY + '\n' }, modes: { '.config/teamclaude-forwarder.key': 0o600 } }));
    assert.match(r.line, /forwarder key outside its file: [^;]*teamclaude-forwarder\.service/, `${what}: ${r.line}`);
    assert.ok(!r.stdout.includes(FAKE_KEY), `${what}: key printed`);
  }
});

// Round 5 finding 3: a constructed path can BE the key. Every path and message is redacted of current keys, in the line
// and in the saved CHECK state.
test('proxy-creds r6: a declared key-file path that contains the key is reported redacted, never printed', () => {
  const r = pc(pcHome({ files: { [UNIT]: `[Service]\nEnvironment=TC_KEY_FILE=/nonexistent/${FAKE_KEY}\n`,
    '.config/teamclaude-forwarder.key': FAKE_KEY + '\n' }, modes: { '.config/teamclaude-forwarder.key': 0o600 } }));
  assert.match(r.line, /forwarder key file declared but missing: \/nonexistent\/KEY-REDACTED/, r.line);
  assert.ok(!r.stdout.includes(FAKE_KEY), 'the key reached stdout');
  assert.ok(!readFileSync(join(r.state, 'proxy-creds.line'), 'utf8').includes(FAKE_KEY), 'the key reached the saved CHECK state');
});

// Round 1 finding 1: the hosts come from the fleet registry, every entry of it, and a registry the check cannot read fails.
test('proxy-creds: every registry host is read (hostos.json and agentcreds extra); an unreachable one warns by name, never clean', () => {
  const clean = pcHome({ files: { '.config/claude-code/env.sh': 'export HTTPS_PROXY=http://127.0.0.1:3456\n' } });
  let r = pc(clean, pcRegistry({ here: 'local', gone: 'nohost.invalid' }, { extrahost: 'nohost2.invalid' }));
  assert.match(r.line, /^CHECK proxy-creds warn · no key in a proxy URL on 1 host\(s\) \(here\); could not read gone extrahost, at /);
  r = pc(pcHome({ files: { '.bashrc': `export https_proxy=http://${FAKE_KEY}@127.0.0.1:3456\n` } }), pcRegistry({ here: 'local', gone: 'nohost.invalid' }));
  assert.match(r.line, /^CHECK proxy-creds fail · .*here: \.bashrc; unread: gone, at /);
});

test('proxy-creds: a missing, unparseable or bad-entry registry fails; it never falls back to a fixed host list', () => {
  const clean = pcHome();
  let r = pc(clean, fresh());
  assert.match(r.line, /^CHECK proxy-creds fail · fleet registry \(.*\): hostos\.json missing, at /);
  r = pc(clean, pcRegistry({}, null, '{not json'));
  assert.match(r.line, /fleet registry \(.*\): hostos\.json unreadable or not an object/);
  r = pc(clean, pcRegistry({}, null, '[]'));
  assert.match(r.line, /hostos\.json unreadable or not an object/);
  r = pc(clean, pcRegistry({ here: 'local', 'bad name!': 'x' }));
  assert.match(r.line, /^CHECK proxy-creds fail · fleet registry \(.*\): hostos\.json entry bad name\? is not a host, at /);
  r = pc(clean, pcRegistry({}));
  assert.match(r.line, /fleet registry \(.*\): no hosts in the registry/);
});

// ----- round 6 of PR 94 (Sen 18:27 Sun): the CHECK's own rule holds for the probe
// (1) the keys are loaded before any path is printed: a config path that holds the key is printed redacted.
test('proxy-creds r7: a FILE path that contains the current key is printed redacted', () => {
  const r = pc(pcHome({ files: { [`.config/environment.d/${FAKE_KEY}.conf`]: `HTTPS_PROXY=http://u:${FAKE_KEY}@127.0.0.1:3456\n`,
    '.config/teamclaude-forwarder.key': FAKE_KEY + '\n' }, modes: { '.config/teamclaude-forwarder.key': 0o600 } }));
  assert.match(r.line, /\.config\/environment\.d\/KEY-REDACTED\.conf/, r.line);
  assert.ok(!r.stdout.includes(FAKE_KEY), 'the key was printed in a path');
});

// (2) no key in any child's environment or command line: every awk the probe starts is recorded, and none carries it.
test('proxy-creds r7: no awk the probe runs carries the key in its environment or argv', () => {
  const realAwk = spawnSync('sh', ['-c', 'command -v awk'], { encoding: 'utf8' }).stdout.trim();
  const bin = fresh(); const log = join(bin, 'awk.log');
  writeFileSync(join(bin, 'awk'), `#!/bin/sh\n{ env; printf 'ARGV %s\\n' "$*"; } >> '${log}'\nexec '${realAwk}' "$@"\n`); chmodSync(join(bin, 'awk'), 0o755);
  const env = pcHome({ files: { [UNIT]: `[Service]\nEnvironment="TC_KEY=${FAKE_KEY}"\n`, '.config/teamclaude-forwarder.key': FAKE_KEY + '\n' },
    modes: { '.config/teamclaude-forwarder.key': 0o600 }, procs: [['bash', [`TC_KEY=${FAKE_KEY}`]]] });
  const r = run('proxy-creds.sh', { CHECK_PROXY_CREDS_REGISTRY: pcRegistry(), ...env, PATH: `${bin}:${process.env.PATH}` });
  assert.match(r.line, /forwarder key outside its file/, r.line);
  const seen = readFileSync(log, 'utf8');
  assert.ok(seen.length > 0, 'the awk wrapper saw nothing');
  assert.ok(!seen.includes(FAKE_KEY), 'a key reached an awk environment or command line');
});

// ----- round 7 of PR 94 (Sen 18:35 Sun): no key reaches ANY child of the probe or the check, by argv or environment.
// Every external command the probe and the check run is wrapped by a logger recording its argv and environment, and the
// fixture puts the key in FILE NAMES the probe must open (an environment.d file, a declared key file, an
// EnvironmentFile): contents go to children by redirection, never by pathname. The CHECK line and saved state are
// redacted too.
test('proxy-creds r8: no command the probe or the check runs sees the key, with key-bearing file names', () => {
  const bin = fresh(); const log = join(bin, 'children.log');
  const cmds = ['awk', 'grep', 'sed', 'cat', 'stat', 'tr', 'sort', 'uniq', 'head', 'tail', 'cut', 'readlink', 'mktemp', 'wc', 'id', 'paste', 'rm', 'basename', 'jq', 'hostname', 'date', 'sh', 'timeout', 'ssh'];
  for (const c of cmds) {
    const real = spawnSync('sh', ['-c', `command -v ${c}`], { encoding: 'utf8' }).stdout.trim();
    if (!real) continue;
    writeFileSync(join(bin, c), `#!/bin/sh\n{ printf 'CMD %s\\n' '${c}'; for a in "$@"; do printf 'ARG %s\\n' "$a"; done; /usr/bin/env; } >> '${log}' 2>/dev/null\nexec '${real}' "$@"\n`);
    chmodSync(join(bin, c), 0o755);
  }
  const env = pcHome({
    files: {
      [`.config/environment.d/${FAKE_KEY}.conf`]: 'HTTPS_PROXY=http://u:p@127.0.0.1:3456\n',
      [UNIT]: `[Service]\nEnvironment=TC_KEY_FILE=%h/.config/k-${FAKE_KEY}.key\nEnvironmentFile=%h/.config/e-${FAKE_KEY}.env\n`,
      [`.config/k-${FAKE_KEY}.key`]: FAKE_KEY + '\n',
      [`.config/e-${FAKE_KEY}.env`]: `TC_KEY=${FAKE_KEY}\n`,
    },
    modes: { [`.config/k-${FAKE_KEY}.key`]: 0o644 },
  });
  const r = run('proxy-creds.sh', { CHECK_PROXY_CREDS_REGISTRY: pcRegistry(), ...env, PATH: `${bin}:${process.env.PATH}` });
  assert.match(r.line, /^CHECK proxy-creds fail · /, r.line);
  assert.match(r.line, /KEY-REDACTED/, 'the fixture did not reach a redacted path');
  assert.ok(!r.stdout.includes(FAKE_KEY), 'the key is in the CHECK line');
  assert.ok(!readFileSync(join(r.state, 'proxy-creds.line'), 'utf8').includes(FAKE_KEY), 'the key is in the saved CHECK state');
  const seen = readFileSync(log, 'utf8');
  assert.ok(/CMD grep/.test(seen) && /CMD awk/.test(seen), 'the wrappers saw nothing');
  const hits = seen.split('\n').filter((l) => l.includes(FAKE_KEY)).map((l) => l.replace(FAKE_KEY, '<KEY>'));
  assert.deepEqual(hits, [], `a child saw the key: ${hits.slice(0, 6).join(' | ')}`);
});

// Each redaction layer on its own (round 8): the probe redacts what it prints (run alone, no check around it), and the
// check redacts what only IT adds (here the registry path in its failure line, which no probe ever sees).
test('proxy-creds r8: the probe alone prints a key-bearing FILE path redacted', () => {
  const env = pcHome({ files: { [`.config/environment.d/${FAKE_KEY}.conf`]: 'HTTPS_PROXY=http://u:p@127.0.0.1:3456\n',
    '.config/teamclaude-forwarder.key': FAKE_KEY + '\n' }, modes: { '.config/teamclaude-forwarder.key': 0o600 } });
  const r = spawnSync('sh', [join(C, 'proxy-creds-probe.sh')], { env: { ...BASE_ENV, ...env }, encoding: 'utf8' });
  assert.match(r.stdout, /^FILE \.config\/environment\.d\/KEY-REDACTED\.conf$/m, r.stdout);
  assert.ok(!r.stdout.includes(FAKE_KEY));
});
test('proxy-creds r8: the check redacts what only it prints (a registry path holding the key)', () => {
  const env = pcHome({ files: { '.config/teamclaude-forwarder.key': FAKE_KEY + '\n' }, modes: { '.config/teamclaude-forwarder.key': 0o600 } });
  const reg = join(fresh(), `reg-${FAKE_KEY}`);
  const r = run('proxy-creds.sh', { CHECK_PROXY_CREDS_REGISTRY: reg, ...env });
  assert.match(r.line, /^CHECK proxy-creds fail · fleet registry \(.*reg-KEY-REDACTED\): hostos\.json missing/, r.line);
  assert.ok(!r.stdout.includes(FAKE_KEY) && !readFileSync(join(r.state, 'proxy-creds.line'), 'utf8').includes(FAKE_KEY));
});

// ----- round 9 of PR 94 (Sen 23:19 Sun, ruling 7271586421): the coordinator too. An EXISTING registry at a key-bearing
// path is read by redirection and its file names cut by parameter expansion; an entry whose ssh or via carries the key
// is a registry error and never reaches ssh or timeout. Every command the coordinator runs is wrapped.
function wrapAll(cmds) {
  const bin = fresh(); const log = join(bin, 'children.log');
  for (const c of cmds) {
    const real = spawnSync('sh', ['-c', `command -v ${c}`], { encoding: 'utf8' }).stdout.trim();
    if (!real) continue;
    writeFileSync(join(bin, c), `#!/bin/sh\n{ printf 'CMD %s\\n' '${c}'; for a in "$@"; do printf 'ARG %s\\n' "$a"; done; /usr/bin/env; } >> '${log}' 2>/dev/null\nexec '${real}' "$@"\n`);
    chmodSync(join(bin, c), 0o755);
  }
  return { bin, log };
}
const ALL_CMDS = ['awk', 'grep', 'sed', 'cat', 'stat', 'tr', 'sort', 'uniq', 'head', 'tail', 'cut', 'readlink', 'mktemp', 'wc', 'id', 'paste', 'rm', 'basename', 'dirname', 'jq', 'hostname', 'date', 'sh', 'timeout', 'ssh', 'mkdir', 'mv'];
const keyLines = (log) => readFileSync(log, 'utf8').split('\n').filter((l) => l.includes(FAKE_KEY)).map((l) => l.replace(FAKE_KEY, '<KEY>'));
test('proxy-creds r9: a key-bearing registry path and key-bearing ssh/via hops reach no child', () => {
  const { bin, log } = wrapAll(ALL_CMDS);
  const env = pcHome({ files: { '.config/teamclaude-forwarder.key': FAKE_KEY + '\n' }, modes: { '.config/teamclaude-forwarder.key': 0o600 } });
  const reg = join(fresh(), `reg-${FAKE_KEY}`); mkdirSync(reg);
  writeFileSync(join(reg, 'hostos.json'), JSON.stringify({ here: { ssh: 'local' }, far: { ssh: `h${FAKE_KEY}` } }));
  writeFileSync(join(reg, 'agentcreds.json'), JSON.stringify({ extra: { guest: { ssh: 'g1', via: `v${FAKE_KEY}` }, odd: { ssh: 5 } } }));
  const r = run('proxy-creds.sh', { CHECK_PROXY_CREDS_REGISTRY: reg, ...env, PATH: `${bin}:${process.env.PATH}` });
  assert.match(r.line, /^CHECK proxy-creds fail · /, r.line);
  assert.match(r.line, /entry far carries a forwarder key in its ssh or via \(not reached\)/, r.line);
  assert.match(r.line, /entry guest carries a forwarder key in its ssh or via \(not reached\)/, r.line);
  assert.match(r.line, /agentcreds\.json entry odd is not a host/, r.line);
  assert.ok(!r.stdout.includes(FAKE_KEY) && !readFileSync(join(r.state, 'proxy-creds.line'), 'utf8').includes(FAKE_KEY));
  assert.ok(/CMD jq/.test(readFileSync(log, 'utf8')), 'the jq wrapper saw nothing');
  assert.deepEqual(keyLines(log), [], 'a child saw the key');
});
test('proxy-creds r9: a key-bearing CHECK_PROC_DIR is refused, and no child sees its path', () => {
  const { bin, log } = wrapAll(ALL_CMDS);
  const env = pcHome({ files: { '.config/teamclaude-forwarder.key': FAKE_KEY + '\n' }, modes: { '.config/teamclaude-forwarder.key': 0o600 }, procs: [['bash', ['A=1']]] });
  const kp = join(fresh(), `proc-${FAKE_KEY}`);
  cpSync(env.CHECK_PROC_DIR, kp, { recursive: true });
  const r = run('proxy-creds.sh', { CHECK_PROXY_CREDS_REGISTRY: pcRegistry(), ...env, CHECK_PROC_DIR: kp, PATH: `${bin}:${process.env.PATH}` });
  assert.match(r.line, /^CHECK proxy-creds fail · could not inspect 1 host\(s\): here: CHECK_PROC_DIR or CHECK_PROXY_CREDS_SYSTEMCTL carries a forwarder key: refused/, r.line);
  assert.deepEqual(keyLines(log), [], 'a child of the check saw the key');
  // the probe alone (its own layer): it refuses the same input and takes it out of its children's environment
  const { bin: bin2, log: log2 } = wrapAll(ALL_CMDS);
  const p = spawnSync('/bin/sh', [join(C, 'proxy-creds-probe.sh')], { env: { ...BASE_ENV, ...env, CHECK_PROC_DIR: kp, PATH: `${bin2}:${process.env.PATH}` }, encoding: 'utf8' });
  assert.match(p.stdout, /^ERR CHECK_PROC_DIR carries a forwarder key: refused$/m, p.stdout);
  assert.deepEqual(keyLines(log2), [], 'a child of the probe saw the key');
});

// ----- round 10 of PR 94 (Sen 23:36 Sun, ruling 7271892285): the systemctl stand-in is a child's EXECUTABLE PATH, so a
// key-bearing one is refused before it runs. The stand-in logs its own $0, argv and environment; the probe runs alone.
test('proxy-creds r10: the probe alone refuses a key-bearing systemctl stand-in and never runs it', () => {
  const { bin, log } = wrapAll(ALL_CMDS);
  const env = pcHome({ files: { '.config/teamclaude-forwarder.key': FAKE_KEY + '\n' }, modes: { '.config/teamclaude-forwarder.key': 0o600 } });
  const sc = join(fresh(), `sc-${FAKE_KEY}`);
  writeFileSync(sc, `#!/bin/sh\n{ printf 'CMD systemctl-stand-in\\nARG0 %s\\n' "$0"; for a in "$@"; do printf 'ARG %s\\n' "$a"; done; /usr/bin/env; } >> '${log}' 2>/dev/null\necho PATH=/usr/bin\n`);
  chmodSync(sc, 0o755);
  const p = spawnSync('/bin/sh', [join(C, 'proxy-creds-probe.sh')], { env: { ...BASE_ENV, ...env, CHECK_PROXY_CREDS_SYSTEMCTL: sc, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8' });
  assert.match(p.stdout, /^ERR CHECK_PROXY_CREDS_SYSTEMCTL carries a forwarder key: refused$/m, p.stdout);
  assert.ok(!p.stdout.includes(FAKE_KEY), 'the probe printed the key');
  assert.ok(!readFileSync(log, 'utf8').includes('CMD systemctl-stand-in'), 'the key-bearing stand-in was run');
  assert.deepEqual(keyLines(log), [], 'a child of the probe saw the key');
});

test('forge-keys (Flow bb66d6c8): foundry spend whose newest call is before Azure was turned off is info, not outside the allowlist', () => {
  // 01-01: the warn listed forge-probe→foundry/* ×36, all 12-02..12-26 history: Azure has been off since the decision at
  // 2026-12-26 09:27 PST (epoch 1798306020) and the gateway has had no forge-probe call since. An OUT row carries its
  // group's newest call (epoch seconds) as a fifth field.
  const OFF = 1798306020;
  let r = fk(`KEYS|5\nOUT|forge-probe|foundry/gpt-6.1-sol|30|1798000000\nOUT|forge-probe|foundry/o9|6|${OFF - 1}\n${END}`);
  assert.match(r.line, /^CHECK forge-keys ok · 5 active keys, none outside its allowlist, /, r.line);
  assert.match(r.line, /, foundry spend before Azure was turned off \(2026-12-26 09:27 PST\), not counted: forge-probe→foundry\/gpt-6\.1-sol ×30, forge-probe→foundry\/o9 ×6, /, r.line);
  // a foundry call at or after the moment still warns, with the pre-cutoff group still shown apart
  r = fk(`KEYS|5\nOUT|forge-probe|foundry/gpt-6.1-sol|30|1798000000\nOUT|forge-probe|foundry/o9|2|${OFF}\n${END}`);
  assert.match(r.line, /^CHECK forge-keys warn · 5 active keys, spend outside allowlist: forge-probe→foundry\/o9 ×2, /, r.line);
  assert.doesNotMatch(r.line.split('foundry spend before')[0], /gpt-6\.1-sol/, r.line);
  assert.match(r.line, /foundry spend before Azure was turned off \(2026-12-26 09:27 PST\), not counted: forge-probe→foundry\/gpt-6\.1-sol ×30/, r.line);
  // every other OUT row is exactly as before, however old: only a model named foundry/... is excused
  for (const m of ['claude-opus-5-6', 'local/foundry/x', 'foundryx/y', 'Foundry/z', '']) {
    r = fk(`KEYS|5\nOUT|hermes|${m}|3|1798000000\n${END}`);
    assert.match(r.line, /^CHECK forge-keys warn · 5 active keys, spend outside allowlist: hermes→/, `${m}: ${r.line}`);
    assert.doesNotMatch(r.line, /foundry spend before/, `${m}: ${r.line}`);
  }
  r = fk(`KEYS|5\nOUT|headless|claude-sonnet-5-6|4|1798400000\nOUT|forge-probe|foundry/o9|6|1798000000\n${END}`);
  assert.match(r.line, /^CHECK forge-keys warn · 5 active keys, spend outside allowlist: headless→claude-sonnet-5-6 ×4, .*not counted: forge-probe→foundry\/o9 ×6/, r.line);
  assert.equal(r.status, 0);
});

test('forge-keys (Flow bb66d6c8): an OUT row names its group newest call, read in SQL as whole epoch seconds', () => {
  const q = fkSql().split("SELECT 'FALLBACK'")[0];
  assert.match(q, /regexp_replace\(s\.model_group, '\[\^A-Za-z0-9\._:\/-\]', '\?', 'g'\), count\(\*\),\s+extract\(epoch FROM max\(s\."startTime"\)\)::bigint/, q);
});
