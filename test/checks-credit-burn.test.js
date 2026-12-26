// scripts/checks/credit-burn.sh: the Anthropic Team API credit pinned in credit-burn.json ($500, granted 2026-12-06,
// gone at 2027-01-06 15:52 PST, no rollover) burns out at least 7 days before it expires (Flow 262570f5 item 4, Sen
// 2026-12-24 09:58). The rate is the mean Claude spend (key aliases jobs and palace) over the last 3 complete UTC days.
// The tests stand in a fake forge on a PATH without the real one: it answers only `forge spend --since <since> --json`
// from a fixture and logs each call, so the real ledger is never read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, chmodSync, readFileSync, existsSync, mkdirSync, readdirSync, symlinkSync, rmSync, openSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { C, fresh, run, LINE, BASE_ENV } from '../test-helpers/checks-harness.js';

// read per test, so a missing conf fails each test by name rather than the whole file at import
const conf = () => JSON.parse(readFileSync(join(C, 'credit-burn.json'), 'utf8'));
const at = (iso) => Math.floor(Date.parse(iso) / 1000);
// no ~/.local/bin and no ~/.npm-global/bin: the real forge lives there, and must never answer a test
const SYS_PATH = '/usr/local/bin:/usr/bin:/bin';
const NOW = '2026-12-24T18:00:00Z';   // complete UTC days: 12-21, 12-22, 12-23; today 12-24

const row = (day, alias, usd) => ({ day, key_alias: alias, provider: 'other', model: 'other', spend_usd: usd, requests: 1, tokens_in: 1, tokens_out: 1 });
// the gateway's own probe key writes a row most days; it is never Claude spend
const noise = ['2026-12-20', '2026-12-21', '2026-12-22', '2026-12-23'].map((d) => row(d, 'forge-probe', 0.0018));
const spend = (rows, extra = {}) => ({ ok: true, schema: 'forge.spend/v1', since: '2026-12-06', today: '2026-12-24', tz: 'UTC', rows: [...noise, ...rows], ...extra });

/**
 * Run the check against a fake forge.
 * @param {object|string|null} answer the JSON answer (an object), raw bytes (a string), or null for no forge at all
 * @param {{ now?: string, exit?: number, hang?: number, env?: Record<string, string>, since?: string, after?: string }} [o]
 */
function check(answer, o = {}) {
  const d = fresh(); const bin = join(d, 'bin'); mkdirSync(bin);
  const log = join(d, 'forge-calls');
  if (answer !== null) {
    const fx = join(d, 'answer'); writeFileSync(fx, typeof answer === 'string' ? answer : JSON.stringify(answer));
    writeFileSync(join(bin, 'forge'), `#!/bin/bash\nprintf '%s\\n' "$*" >> '${log}'\n[ "$*" = "spend --since ${o.since ?? conf().since} --json" ] || exit 9\ncat '${fx}'\n${o.hang ? `sleep ${o.hang}\n` : ''}${o.after ?? ''}exit ${o.exit ?? 0}\n`);
    chmodSync(join(bin, 'forge'), 0o755);
  }
  // o.tools: more stand-ins on PATH ahead of the system's (name -> script)
  for (const [n, body] of Object.entries(o.tools ?? {})) { writeFileSync(join(bin, n), body); chmodSync(join(bin, n), 0o755); }
  const env = { PATH: `${bin}:${SYS_PATH}`, CHECK_NOW: String(at(o.now ?? NOW)), ...o.env };
  let r;
  if (o.kill) {
    // the signal comes from a wrapper shell, so its output after the signal is still read (spawnSync's own timeout
    // stops reading); job control on, so the check does not start with SIGINT ignored as a background job would
    const state = env.CHECK_STATE_DIR ?? fresh();
    const x = spawnSync('bash', ['-c', 'set -m; bash "$1" & p=$!; sleep "$2"; kill -s "$3" "$p"; wait "$p"', '_', join(C, 'credit-burn.sh'), String(o.kill.ms / 1000), o.kill.signal.slice(3)],
      { env: { ...BASE_ENV, CHECK_STATE_DIR: state, ...env }, encoding: 'utf8', timeout: 60_000 });
    r = { ...x, state, line: x.stdout.trim() };
  } else r = run('credit-burn.sh', env);
  const calls = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];
  return { ...r, calls };
}
// every line carries the same facts, whatever its status
function shape(line) {
  assert.match(line, LINE, line);
  for (const re of [/\$\d+\.\d\d spent, \$\d+\.\d\d left of \$500\.00 \(expires 2027-01-06 15:52 PST\)/, /; today \$\d+\.\d\d; /,
    /; rate (\$\d+\.\d\d\/day over 12-\d\d\.\.12-\d\d UTC|unknown)/, /; burns out /, /; target \$\d+\.\d\d\/day /, /, at \d\d:\d\d · next run tomorrow 08:05 · owner teamclaude lane$/]) {
    assert.match(line, re, line);
  }
}

test('credit-burn: the shipped conf pins the credit: $500 since 2026-12-06, gone at 2027-01-06 15:52 PST, 7 days margin, jobs and palace', () => {
  const c = conf();
  assert.equal(c.total_usd, 500);
  assert.equal(c.since, '2026-12-06');
  assert.equal(Date.parse(c.expires), Date.parse('2027-01-06T15:52:00-08:00'));
  assert.equal(c.margin_days, 7);
  assert.deepEqual(c.key_aliases, ['jobs', 'palace']);
  assert.equal(c.display_tz, 'America/Los_Angeles');
});

test('credit-burn: ok when it burns out on or before expiry minus 7 days; the line carries every fact', () => {
  // spent 300 (left 200), today 5, rate 60/day -> 3.33 days -> 12-28 02:00Z, before 12-30 23:52Z
  const r = check(spend([row('2026-12-10', 'jobs', 100), row('2026-12-16', 'palace', 15), row('2026-12-21', 'jobs', 60),
    row('2026-12-22', 'jobs', 60), row('2026-12-23', 'jobs', 60), row('2026-12-24', 'jobs', 5)]));
  assert.deepEqual(r.calls, ['spend --since 2026-12-06 --json'], 'the fake forge was asked once, for the conf\'s start date');
  shape(r.line);
  assert.match(r.line, /^CHECK credit-burn ok · Anthropic Team API credit: \$300\.00 spent, \$200\.00 left of \$500\.00 \(expires 2027-01-06 15:52 PST\); today \$5\.00; rate \$60\.00\/day over 12-21\.\.12-23 UTC; burns out ~2026-12-27 18:00 PST, on or before 2026-12-30 15:52 PST \(7 days before expiry\); target \$32\.03\/day to burn out by 2026-12-30 15:52 PST, at /, r.line);
});

test('credit-burn: warn when it burns out after expiry minus 7 days but by expiry', () => {
  // spent 210 (left 290), rate 30/day -> 9.67 days -> 2027-01-03 10:00Z
  const r = check(spend([row('2026-12-10', 'jobs', 100), row('2026-12-16', 'palace', 15), row('2026-12-21', 'jobs', 30),
    row('2026-12-22', 'palace', 30), row('2026-12-23', 'jobs', 30), row('2026-12-24', 'jobs', 5)]));
  shape(r.line);
  assert.match(r.line, /^CHECK credit-burn warn · Anthropic Team API credit: \$210\.00 spent, \$290\.00 left .*; rate \$30\.00\/day over 12-21\.\.12-23 UTC; burns out ~2027-01-03 02:00 PST, after 2026-12-30 15:52 PST \(7 days before expiry\); target \$46\.44\/day /, r.line);
});

test('credit-burn: fail when it burns out after expiry, naming what would expire unspent (the 2026-12-24 ledger)', () => {
  // the real rows of 2026-12-24 (Sen 09:58): jobs 77.37 + palace 4.16; the last 3 days 2.35 + 3.56 + 51.66
  const r = check(spend([row('2026-12-16', 'palace', 4.155484), row('2026-12-20', 'jobs', 19.798446), row('2026-12-21', 'jobs', 2.353036),
    row('2026-12-22', 'jobs', 3.559651), row('2026-12-23', 'jobs', 51.658131)]));
  shape(r.line);
  assert.match(r.line, /^CHECK credit-burn fail · Anthropic Team API credit: \$81\.52 spent, \$418\.48 left .*; today \$0\.00; rate \$19\.19\/day over 12-21\.\.12-23 UTC; burns out ~2027-01-15 \d\d:\d\d PST, after expiry \(\$164\.31 would expire unspent\); target \$67\.02\/day /, r.line);
});

test('credit-burn: a rate of 0 never burns out, which is a fail, never an ok', () => {
  const r = check(spend([row('2026-12-10', 'jobs', 100)]));   // nothing from jobs or palace in the last 3 days
  shape(r.line);
  assert.match(r.line, /^CHECK credit-burn fail · .*\$100\.00 spent, \$400\.00 left .*; rate \$0\.00\/day over 12-21\.\.12-23 UTC; burns out never at this rate \(\$400\.00 would expire unspent\); target \$64\.06\/day /, r.line);
  // a rate too small to burn it out within 10 years is the same fail
  const tiny = check(spend([row('2026-12-10', 'jobs', 100), row('2026-12-22', 'jobs', 0.000003)]));
  shape(tiny.line);
  assert.match(tiny.line, /^CHECK credit-burn fail · .*; rate \$0\.00\/day over 12-21\.\.12-23 UTC; burns out not within 10 years at this rate \(\$400\.00 would expire unspent\); /, tiny.line);
});

test('credit-burn: before the first complete UTC day since the grant the rate is unknown: a fail, never an ok or a warn', () => {
  const d = fresh(); const cf = join(d, 'credit-burn.json');
  writeFileSync(cf, JSON.stringify({ ...conf(), since: '2026-12-24' }));
  const answer = { ok: true, schema: 'forge.spend/v1', since: '2026-12-24', today: '2026-12-24', tz: 'UTC', rows: [row('2026-12-24', 'jobs', 3)] };
  const r = check(answer, { since: '2026-12-24', env: { CHECK_CREDIT_CONF: cf } });
  assert.deepEqual(r.calls, ['spend --since 2026-12-24 --json']);
  shape(r.line);
  assert.match(r.line, /^CHECK credit-burn fail · .*\$3\.00 spent, \$497\.00 left .*; today \$3\.00; rate unknown \(no complete UTC day since the grant yet\); burns out unknown \(no rate yet\); target \$79\.59\/day /, r.line);
});

test('credit-burn: the boundaries: exactly at expiry minus 7 days is ok, a cent later warns; exactly at expiry warns, a cent later fails', () => {
  // 4 days before the margin date, rate 50/day: 200 left burns out exactly on it
  const m = (early) => spend([row('2026-12-10', 'jobs', early), row('2026-12-23', 'jobs', 50), row('2026-12-24', 'jobs', 50), row('2026-12-25', 'jobs', 50)], { today: '2026-12-26' });
  assert.match(check(m(150), { now: '2026-12-26T23:52:00Z' }).line, /^CHECK credit-burn ok · .*burns out ~2026-12-30 15:52 PST, on or before/);
  assert.match(check(m(149.99), { now: '2026-12-26T23:52:00Z' }).line, /^CHECK credit-burn warn · .*burns out ~2026-12-30 15:52 PST, after 2026-12-30/);
  const e = (early) => spend([row('2026-12-10', 'jobs', early), row('2026-12-30', 'jobs', 50), row('2026-12-31', 'jobs', 50), row('2027-01-01', 'jobs', 50)], { today: '2027-01-02' });
  // past the margin date, the target is what burns it out by expiry: 200 left over 4 days
  assert.match(check(e(150), { now: '2027-01-02T23:52:00Z' }).line, /^CHECK credit-burn warn · .*burns out ~2027-01-06 15:52 PST, after 2026-12-30.*; target \$50\.00\/day to burn out by expiry \(the 7-day margin date has passed\), at /);
  assert.match(check(e(149.99), { now: '2027-01-02T23:52:00Z' }).line, /^CHECK credit-burn fail · .*burns out ~2027-01-06 15:52 PST, after expiry/);
});

test('credit-burn: a forge that fails, or answers anything but a full reading, is a fail (an instrument zero is never ok)', () => {
  const cases = [
    ['exit 1, no answer', '', { exit: 1 }, /forge spend failed \(exit 1\)/],
    ['exit 1 after a good answer', spend([row('2026-12-21', 'jobs', 60)]), { exit: 1 }, /forge spend failed \(exit 1\)/],
    ['not JSON', 'garbage\n', {}, /forge spend answer is not one JSON object/],
    ['two JSON documents', JSON.stringify(spend([])) + JSON.stringify(spend([])), {}, /forge spend answer is not one JSON object/],
    ['ok false', { ok: false, error: 'usage: forge spend' }, {}, /forge spend answered ok: false/],
    ['another schema', spend([], { schema: 'forge.spend/v2' }), {}, /forge spend answer is not forge\.spend\/v1/],
    ['another start date', spend([], { since: '2026-12-20' }), {}, /forge spend answered for 2026-12-20, not 2026-12-06/],
    ['local days', spend([], { tz: 'America/Los_Angeles' }), {}, /forge spend days are not UTC days/],
    ['no rows list', { ...spend([]), rows: null }, {}, /forge spend answer has no rows list/],
    ['no rows at all', { ...spend([]), rows: [] }, {}, /forge spend answered no rows at all/],
  ];
  for (const [what, answer, o, re] of cases) {
    const r = check(answer, o);
    assert.equal(r.status, 0, what);
    assert.match(r.line, LINE, what);
    assert.match(r.line, /^CHECK credit-burn fail · /, `${what}: ${r.line}`);
    assert.match(r.line, re, `${what}: ${r.line}`);
    assert.doesNotMatch(r.line, /usage: forge/, `${what}: forge's own text is never published`);
  }
  const none = check(null);
  assert.match(none.line, /^CHECK credit-burn fail · forge spend failed \(exit 127\)/, none.line);
});

test('credit-burn: an answer over 8 MiB is not read (a fail); one of exactly 8 MiB is', () => {
  const body = JSON.stringify(spend([row('2026-12-21', 'jobs', 60), row('2026-12-22', 'jobs', 60), row('2026-12-23', 'jobs', 60)]));
  const pad = (n) => body + ' '.repeat(n - Buffer.byteLength(body));   // trailing white space: still one JSON document
  const over = check(pad(8 * 1024 * 1024 + 1));
  assert.match(over.line, /^CHECK credit-burn fail · forge spend answer over 8 MiB, at /, over.line);
  assert.match(check(pad(8 * 1024 * 1024)).line, /^CHECK credit-burn \w+ · Anthropic Team API credit: \$180\.00 spent/);
});

test('credit-burn: a malformed row anywhere in the answer fails the reading, naming the row, never a partial sum', () => {
  const good = [row('2026-12-21', 'jobs', 60), row('2026-12-22', 'jobs', 60), row('2026-12-23', 'jobs', 60)];
  const cases = [
    ['spend as a string', { ...row('2026-12-22', 'jobs', 0), spend_usd: '60' }],
    ['a negative spend', row('2026-12-22', 'jobs', -1)],
    ['no day', { ...row('2026-12-22', 'jobs', 1), day: undefined }],
    ['a day that is not a date', row('12/22/2026', 'jobs', 1)],
    ['a day before the grant', row('2026-12-05', 'jobs', 1)],
    ['a day after today', row('2026-12-25', 'jobs', 1)],
    ['no key alias', { ...row('2026-12-22', 'jobs', 1), key_alias: null }],
    ['not an object', 'jobs 60'],
    ['another key\'s bad row', { ...row('2026-12-22', 'forge-probe', 0), spend_usd: null }],
  ];
  for (const [what, bad] of cases) {
    const r = check(spend([...good, bad]));
    assert.match(r.line, /^CHECK credit-burn fail · forge spend row 8 of 8 is malformed, at \d\d:\d\d · /, `${what}: ${r.line}`);
  }
  // the control: the same answer without the bad row is read
  assert.match(check(spend(good)).line, /^CHECK credit-burn (ok|warn|fail) · Anthropic Team API credit: \$180\.00 spent/);
});

test('credit-burn: a conf that is missing or not in shape fails before forge is asked', () => {
  const d = fresh();
  const bad = { ...conf(), total_usd: '500' };
  writeFileSync(join(d, 'bad.json'), JSON.stringify(bad));
  // each refusal names the field it stopped at (a later guard catching it by luck is not this rule)
  for (const [what, path, re] of [['bad total', join(d, 'bad.json'), /bad conf bad\.json: total_usd, at /],
    ['missing', join(d, 'nope.json'), /bad conf nope\.json: unreadable or not JSON, at /]]) {
    const r = check(spend([]), { env: { CHECK_CREDIT_CONF: path } });
    assert.match(r.line, /^CHECK credit-burn fail · bad conf /, `${what}: ${r.line}`);
    assert.match(r.line, re, `${what}: ${r.line}`);
    assert.deepEqual(r.calls, [], `${what}: forge was asked`);
  }
});

test('credit-burn: after expiry, credit left over is a fail; none left is ok', () => {
  const left = check(spend([row('2026-12-10', 'jobs', 100)], { today: '2027-01-07' }), { now: '2027-01-07T12:00:00Z' });
  assert.match(left.line, /^CHECK credit-burn fail · .*expired 2027-01-06 15:52 PST with \$400\.00 unspent/, left.line);
  const gone = check(spend([row('2026-12-10', 'jobs', 500)], { today: '2027-01-07' }), { now: '2027-01-07T12:00:00Z' });
  assert.match(gone.line, /^CHECK credit-burn ok · .*\$500\.00 spent, \$0\.00 left .*burns out already spent/, gone.line);
});

const fails = (r, re, what) => {
  assert.match(r.line, /^CHECK credit-burn fail · /, `${what}: ${r.line}`);
  assert.match(r.line, re, `${what}: ${r.line}`);
};
const week = () => [row('2026-12-21', 'jobs', 10), row('2026-12-22', 'jobs', 10), row('2026-12-23', 'jobs', 10)];

test('credit-burn: an answer for another day, or one carrying anything beyond forge.spend/v1, is a fail (stale or partial is never read)', () => {
  const cases = [
    ['yesterday\'s answer', spend(week(), { today: '2026-12-23' }), /forge spend answer is not for today \(2026-12-24 UTC\)/],
    ['tomorrow\'s answer', spend(week(), { today: '2026-12-25' }), /forge spend answer is not for today/],
    ['no today', spend(week(), { today: undefined }), /forge spend answer is not for today/],
    ['marked incomplete', spend(week(), { complete: false }), /forge spend answer has fields forge\.spend\/v1 does not/],
    ['marked partial', spend(week(), { partial: true }), /forge spend answer has fields forge\.spend\/v1 does not/],
  ];
  for (const [what, answer, re] of cases) fails(check(answer), re, what);
});

test('credit-burn: a row that repeats a day, key alias, provider and model is a fail, never summed twice', () => {
  // three $10 days leave $470 at $10/day (fail); each row 17 times would read $510 spent, nothing left (ok)
  const many = Array.from({ length: 17 }, week).flat();
  fails(check(spend(many)), /forge spend row 8 of 55 repeats an earlier day, key alias, provider and model/, '17 times');
  // the control: the same day and alias under another model or provider is its own row
  const two = [...week(), { ...row('2026-12-23', 'jobs', 1), model: 'm2' }, { ...row('2026-12-23', 'jobs', 1), provider: 'p2' }];
  assert.match(check(spend(two)).line, /\$32\.00 spent/);
});

test('credit-burn: a day that is not on the calendar, or a row without its identity, is malformed', () => {
  const at02 = { now: '2027-01-02T18:00:00Z' };
  const cases = [
    ['December 32', row('2026-12-32', 'jobs', 500)],
    ['February 30', row('2026-02-30', 'jobs', 1)],
    ['a day with a suffix', row('2026-12-22T00', 'jobs', 1)],
    ['no provider', { ...row('2026-12-22', 'jobs', 500), provider: undefined }],
    ['no model', { ...row('2026-12-22', 'jobs', 500), model: undefined }],
    ['an empty provider', { ...row('2026-12-22', 'jobs', 500), provider: '' }],
    ['an empty model', { ...row('2026-12-22', 'jobs', 500), model: '' }],
    ['an empty key alias', { ...row('2026-12-22', 'jobs', 500), key_alias: '' }],
    ['a model that is not a string', { ...row('2026-12-22', 'jobs', 500), model: 4 }],
  ];
  for (const [what, bad] of cases) {
    fails(check(spend([bad], { today: '2027-01-02' }), at02), /forge spend row 5 of 5 is malformed/, what);
  }
});

test('credit-burn: the conf is exactly one JSON document with its schema and real dates, or forge is never asked', () => {
  const d = fresh(); let k = 0;
  const good = JSON.stringify(conf());
  const file = (text) => { const f = join(d, `c${k++}.json`); writeFileSync(f, text); return f; };
  const cases = [
    ['two documents', good + good, /not exactly one JSON document/],
    ['a second object', `${good}\n{}`, /not exactly one JSON document/],
    ['trailing garbage', `${good}\ngarbage`, /unreadable or not JSON/],
    ['empty', '', /not exactly one JSON document/],
    ['no schema', JSON.stringify({ ...conf(), schema: undefined }), /: schema/],
    ['another schema', JSON.stringify({ ...conf(), schema: 'teamclaude.credit/v2' }), /: schema/],
    ['since not on the calendar', JSON.stringify({ ...conf(), since: '2026-11-99' }), /: since/],
    ['since February 30', JSON.stringify({ ...conf(), since: '2026-02-30' }), /: since/],
    ['expires not on the calendar', JSON.stringify({ ...conf(), expires: '2027-02-30T15:52:00-08:00' }), /: expires/],
    ['expires at hour 25', JSON.stringify({ ...conf(), expires: '2027-01-06T25:00:00Z' }), /: expires/],
    ['expires with no time', JSON.stringify({ ...conf(), expires: '2027-01-06' }), /: expires/],
    ['expires before the grant', JSON.stringify({ ...conf(), expires: '2026-12-01T00:00:00Z' }), /: expires is not after since/],
    ['a grant later than today', JSON.stringify({ ...conf(), since: '2026-12-25' }), /: since is later than today/],
  ];
  for (const [what, text, re] of cases) {
    const r = check(spend(week()), { env: { CHECK_CREDIT_CONF: file(text) } });
    fails(r, /bad conf c\d+\.json/, what);
    fails(r, re, what);
    assert.deepEqual(r.calls, [], `${what}: forge was asked`);
  }
});

test('credit-burn: a forge that prints a full answer and then hangs is a fresh fail, over the last ok', () => {
  const state = fresh();
  const rich = spend([row('2026-12-10', 'jobs', 500)]);
  assert.match(check(rich, { env: { CHECK_STATE_DIR: state } }).line, /^CHECK credit-burn ok /);
  const started = Date.now();
  const r = check(rich, { hang: 40, env: { CHECK_STATE_DIR: state, CHECK_FORGE_TIMEOUT: '2' } });
  assert.ok(Date.now() - started < 30_000, 'the hang was cut');
  fails(r, /forge spend timed out \(2 s\)/, 'hang');
  assert.equal(readFileSync(join(state, 'credit-burn.line'), 'utf8').trim(), r.line);
});

test('credit-burn: the timeout knob only shortens: anything but 1..60 is 60', () => {
  for (const v of ['0', '61', '3600', '-1', 'x', '']) {
    const r = check(spend([], { rows: [] }), { exit: 124, env: { CHECK_FORGE_TIMEOUT: v } });
    fails(r, /forge spend timed out \(60 s\)/, JSON.stringify(v));
  }
});

test('credit-burn: UTC days split at UTC midnight, not the local one; today\'s spend never enters the rate', () => {
  const rows = [row('2026-12-10', 'jobs', 100), ...week()];
  const big = row('2026-12-24', 'jobs', 200);
  for (const TZ of ['America/Los_Angeles', 'UTC', 'Pacific/Kiritimati']) {
    // one second before UTC midnight 12-23 is today: it is not in the window, 12-20..12-22 are
    const before = check(spend([...rows.slice(0, 3), row('2026-12-23', 'jobs', 200)], { today: '2026-12-23' }), { now: '2026-12-23T23:59:59Z', env: { TZ } });
    assert.match(before.line, /today \$200\.00; rate \$6\.67\/day over 12-20\.\.12-22 UTC/, `${TZ}: ${before.line}`);
    // one second after it 12-23 is a complete day
    const after = check(spend([...rows, big]), { now: '2026-12-24T00:00:01Z', env: { TZ } });
    assert.match(after.line, /today \$200\.00; rate \$10\.00\/day over 12-21\.\.12-23 UTC/, `${TZ}: ${after.line}`);
    // local (Pacific) midnight moves nothing
    for (const now of ['2026-12-24T07:59:59Z', '2026-12-24T08:00:01Z']) {
      const r = check(spend([...rows, big]), { now, env: { TZ } });
      assert.match(r.line, /today \$200\.00; rate \$10\.00\/day over 12-21\.\.12-23 UTC/, `${TZ} ${now}: ${r.line}`);
    }
  }
});

test('credit-burn: with one or two complete days since the grant the rate is over those days only', () => {
  const d = fresh();
  for (const [since, rows, want] of [
    ['2026-12-23', [row('2026-12-23', 'jobs', 30), row('2026-12-24', 'jobs', 5)], /\$35\.00 spent.*rate \$30\.00\/day over 12-23\.\.12-23 UTC/],
    ['2026-12-22', [row('2026-12-22', 'jobs', 10), row('2026-12-23', 'jobs', 30), row('2026-12-24', 'jobs', 5)], /\$45\.00 spent.*rate \$20\.00\/day over 12-22\.\.12-23 UTC/],
  ]) {
    const cf = join(d, `${since}.json`);
    writeFileSync(cf, JSON.stringify({ ...conf(), since }));
    const r = check({ ...spend([]), since, rows }, { since, env: { CHECK_CREDIT_CONF: cf } });
    shape(r.line);
    assert.match(r.line, want, `${since}: ${r.line}`);
  }
});

test('credit-burn: a charge on the expiry day or after it never counts toward the credit: after expiry only the days before it can make an ok', () => {
  const after = { now: '2027-01-07T12:00:00Z' };
  const later = check(spend([row('2026-12-10', 'jobs', 100), row('2027-01-07', 'jobs', 400)], { today: '2027-01-07' }), after);
  fails(later, /\$100\.00 spent, \$400\.00 left .*expired 2027-01-06 15:52 PST with \$400\.00 unspent/, 'spent after expiry');
  // 23:52Z on 01-06 is the instant: the day's total cannot say which side its charges were on
  const sameDay = check(spend([row('2026-12-10', 'jobs', 100), row('2027-01-06', 'jobs', 400)], { today: '2027-01-07' }), after);
  fails(sameDay, /\$100\.00 spent, \$400\.00 left .*unspent/, 'spent on the expiry day');
  const before = check(spend([row('2027-01-05', 'jobs', 500), row('2027-01-07', 'jobs', 9)], { today: '2027-01-07' }), after);
  assert.match(before.line, /^CHECK credit-burn ok · .*\$500\.00 spent, \$0\.00 left .*burns out already spent/, before.line);
});

test('credit-burn: a NUL byte in the answer is a fail: the bytes forge printed are judged, not a repaired copy', () => {
  const good = JSON.stringify(spend([row('2026-12-10', 'jobs', 500)]));
  assert.match(check(good).line, /^CHECK credit-burn ok /);
  const r = check(good.replace('true', 'tr\u0000ue'));
  fails(r, /forge spend answer holds a NUL byte/, 'NUL inside a word');
});

test('credit-burn: a CHECK_NOW with a leading zero is a fresh fail over the last ok, never an arithmetic error', () => {
  const state = fresh();
  const rich = spend([row('2026-12-10', 'jobs', 500)]);
  assert.match(check(rich, { env: { CHECK_STATE_DIR: state } }).line, /^CHECK credit-burn ok /);
  const r = check(rich, { env: { CHECK_STATE_DIR: state, CHECK_NOW: `0${at(NOW)}` } });
  fails(r, /bad CHECK_NOW/, 'leading zero');
  assert.equal(readFileSync(join(state, 'credit-burn.line'), 'utf8').trim(), r.line);
});

// xreview #219 r4.1: a child still holding forge's stdout (even one that left forge's process group with setsid) is a
// writer that outlived forge: the answer is not known to be finished, so it is killed and the reading fails, at once
// xreview #219 r5.1-3: forge's stdout is a pipe the check's own head reads; a child that left forge's group and kept
// stdout keeps the pipe from its end, so the read deadline (forge's + 3 s) ends it as a fail. Nothing is hunted.
test('credit-burn: a forge that exits 0 and leaves a detached child on its stdout is a fail at the read deadline', () => {
  const d = fresh(); const pidf = join(d, 'pid'); const state = fresh();
  const rich = spend([row('2026-12-10', 'jobs', 500)]);
  const started = Date.now();
  const r = check(rich, { after: `setsid sleep 30 &\necho $! > '${pidf}'\n`, env: { CHECK_STATE_DIR: state, CHECK_FORGE_TIMEOUT: '2' } });
  const took = Date.now() - started;
  try { process.kill(Number(readFileSync(pidf, 'utf8'))); } catch { /* gone */ }
  assert.ok(took < 15_000, `held for ${took} ms`);
  fails(r, /a writer outlived forge or forge timed out \(no end of its output within 5 s\)/, 'setsid child on stdout');
  assert.deepEqual(readdirSync(state).filter((f) => f.startsWith('.')), [], 'a temporary directory was left behind');
});

test('credit-burn: forge writes to a pipe, never a file, and an answer over 8 MiB is a fail', () => {
  const marker = join(fresh(), 'fd1');
  const r = check(spend([]), { after: `readlink /proc/$$/fd/1 > '${marker}'\nhead -c 20000000 /dev/zero 2>/dev/null\n` });
  fails(r, /forge spend answer over 8 MiB/, 'a 20 MB answer');
  assert.match(readFileSync(marker, 'utf8'), /^pipe:/, 'forge was given a path');
});

// xreview #219 r5.3: with a path, a child could swap the answer for a FIFO and stall the check's read; forge has none
test('credit-burn: a forge that tries to swap its answer for a FIFO finds only a pipe: the reading is ok and not held', () => {
  const marker = join(fresh(), 'fd1');
  const rich = spend([row('2026-12-10', 'jobs', 500)]);
  const started = Date.now();
  const r = check(rich, { after: `p=$(readlink /proc/$$/fd/1)\necho "$p" > '${marker}'\ncase $p in /*) rm -f "$p" && mkfifo "$p" ;; esac\n` });
  assert.ok(Date.now() - started < 20_000, 'held');
  assert.match(readFileSync(marker, 'utf8'), /^pipe:/, 'forge was given a path');
  assert.match(r.line, /^CHECK credit-burn ok /, r.line);
});

// xreview #219 r3.1: the check under a 1 GiB address-space cap and a 20 s deadline, with a forge that only logs: an
// unbounded conf read is cut by the cap or the deadline (never the host), and the refusal has to name the conf
function capped(env) {
  const d = fresh(); const bin = join(d, 'bin'); mkdirSync(bin); const log = join(d, 'forge-calls');
  writeFileSync(join(bin, 'forge'), `#!/bin/bash\nprintf '%s\\n' "$*" >> '${log}'\nexit 9\n`); chmodSync(join(bin, 'forge'), 0o755);
  const started = Date.now();
  const r = spawnSync('bash', ['-c', 'ulimit -v 1048576; exec bash "$0"', join(C, 'credit-burn.sh')],
    { env: { ...BASE_ENV, PATH: `${bin}:${SYS_PATH}`, CHECK_NOW: String(at(NOW)), ...env }, encoding: 'utf8', timeout: 20_000 });
  return { ...r, line: (r.stdout ?? '').trim(), took: Date.now() - started, calls: existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [] };
}

test('credit-burn: a conf that is a FIFO with no writer, /dev/zero, a link to a FIFO or over 64 KiB is a fresh fail within the deadline, over the last ok', () => {
  const state = fresh(); const d = fresh();
  const rich = spend([row('2026-12-10', 'jobs', 500)]);
  const fifo = join(d, 'fifo'); execFileSync('mkfifo', [fifo]);
  const link = join(d, 'link.json'); symlinkSync(fifo, link);
  // a conf in shape, padded past the size cap with JSON whitespace: only the cap refuses it
  const big = join(d, 'big.json'); writeFileSync(big, JSON.stringify(conf()) + ' '.repeat(70 * 1024));
  for (const [what, path, re] of [['a FIFO', fifo, /bad conf fifo: not a regular file, at /],
    ['/dev/zero', '/dev/zero', /bad conf zero: not a regular file, at /],
    ['a link to a FIFO', link, /bad conf link\.json: not a regular file, at /],
    ['over 64 KiB', big, /bad conf big\.json: over 64 KiB, at /]]) {
    assert.match(check(rich, { env: { CHECK_STATE_DIR: state } }).line, /^CHECK credit-burn ok /, `${what}: the ok before`);
    const r = capped({ CHECK_STATE_DIR: state, CHECK_CREDIT_CONF: path });
    assert.ok(r.took < 15_000, `${what}: took ${r.took} ms`);
    fails(r, re, what);
    assert.deepEqual(r.calls, [], `${what}: forge was asked`);
    assert.equal(readFileSync(join(state, 'credit-burn.line'), 'utf8').trim(), r.line, `${what}: the published line is not this fail`);
  }
});

// xreview #219 r3.2: a child forge leaves behind still holds the answer file open for writing, so the size, NUL and
// JSON checks must all judge ONE copy taken after forge's deadline. This child appends JSON whitespace in 16-byte
// writes, before and after forge's exit: any copy of it is a valid answer, while two reads of the live file see
// different sizes.
test('credit-burn: a detached child that keeps appending to the answer after forge exits is a writer that outlived forge: a fail', () => {
  const d = fresh(); const pidf = join(d, 'pid'); const state = fresh();
  const rich = spend([row('2026-12-10', 'jobs', 500)]);
  // forge waits until the child is mid-stream, then exits: about one 16-byte write a millisecond, for 2 s after it
  const r = check(rich, { after: `setsid bash -c 'end=$((SECONDS + 10)); while [ $SECONDS -lt $end ]; do printf "%16s" " "; sleep 0.001; done' &\necho $! > '${pidf}'\nsleep 0.3\n`, env: { CHECK_STATE_DIR: state, CHECK_FORGE_TIMEOUT: '2' } });
  try { process.kill(Number(readFileSync(pidf, 'utf8'))); } catch { /* already gone */ }
  fails(r, /a writer outlived forge or forge timed out/, 'appending child');
  assert.deepEqual(readdirSync(state).filter((f) => f.startsWith('.')), [], 'a temporary file was left behind');
});


// xreview #219 r4.1 (the reviewer's case): forge prints a complete-looking answer, leaves a child in its process group
// that appends a second document a second later, and exits 0. A snapshot at forge's exit reads the first document
// (ok); the producer's answer is malformed. Through the pipe the check reads to the end of every writer's output, so
// it reads both documents and refuses them.
test('credit-burn: a child left in forge\'s process group that appends a second document after forge exits 0 is a fail', () => {
  const rich = spend([row('2026-12-10', 'jobs', 500)]);
  const started = Date.now();
  const r = check(rich, { after: `( sleep 1; printf '{"ok":true}\\n' ) &\n` });
  assert.ok(Date.now() - started < 20_000, 'held');
  fails(r, /forge spend answer is not one JSON object/, 'second document');
});

// xreview #219 r4.2: the decision uses the clock after acquisition. CHECK_NOW_AFTER (only with CHECK_NOW) stands in
// for the clock read once forge is done, so no test really sleeps across a boundary.
test('credit-burn: an acquisition that runs past expiry is judged at its end: the reviewer\'s 23:51:50Z case fails, never warns', () => {
  // $499.99 before the expiry day, $100 on each of 01-03..01-05: at 23:51:50Z it burns out 9 s later (a warn); at
  // 23:52:10Z, after forge took 20 s, the credit has expired with $0.01 left (a fail)
  const ans = spend([row('2026-12-10', 'jobs', 199.99), row('2027-01-03', 'jobs', 100), row('2027-01-04', 'jobs', 100),
    row('2027-01-05', 'jobs', 100)], { today: '2027-01-06' });
  assert.match(check(ans, { now: '2027-01-06T23:51:50Z' }).line, /^CHECK credit-burn warn /, 'the control: judged at the start it warns');
  const r = check(ans, { now: '2027-01-06T23:51:50Z', env: { CHECK_NOW_AFTER: String(at('2027-01-06T23:52:10Z')) } });
  fails(r, /expired 2027-01-06 15:52 PST with \$0\.01 unspent/, 'judged at the end');
});

test('credit-burn: an acquisition that crosses a UTC day, a clock that went back, or a bad CHECK_NOW_AFTER is a fail', () => {
  const rich = spend([row('2026-12-10', 'jobs', 500)]);
  for (const [what, now, after, re] of [
    ['crosses midnight UTC', '2026-12-24T23:59:50Z', String(at('2026-12-25T00:00:10Z')), /acquisition crossed a UTC day \(began 2026-12-24\)/],
    ['the clock went back', '2026-12-24T18:00:00Z', String(at('2026-12-24T17:59:00Z')), /the clock went back during acquisition/],
    ['a leading zero', '2026-12-24T18:00:00Z', `0${at('2026-12-24T18:00:10Z')}`, /bad CHECK_NOW_AFTER/]]) {
    assert.match(check(rich, { now }).line, /^CHECK credit-burn ok /, `${what}: the control`);
    fails(check(rich, { now, env: { CHECK_NOW_AFTER: after } }), re, what);
  }
});

// the group half of r4.1: a child that stays in forge's group but closed forge's stdout holds no fd on the answer
// (fuser cannot see it) and could still reopen and write it by path; it is a writer that outlived forge
// a child that closed forge's stdout holds neither the pipe nor any path to the answer: it cannot change what is read
test('credit-burn: a child left in forge\'s group that closed its stdout cannot reach the answer: the reading is ok', () => {
  const d = fresh(); const pidf = join(d, 'pid');
  const rich = spend([row('2026-12-10', 'jobs', 500)]);
  const r = check(rich, { after: `( exec >/dev/null; exec sleep 30 ) &\necho $! > '${pidf}'\n` });
  try { process.kill(Number(readFileSync(pidf, 'utf8'))); } catch { /* gone */ }
  assert.match(r.line, /^CHECK credit-burn ok /, r.line);
});

// xreview #219 r5.3: every bounded step that runs out of time publishes a fail (never the service's own 120 s)
test('credit-burn: a stalled read of the answer (the NUL test, the reading) is a fail within CHECK_READ_TIMEOUT', () => {
  const rich = spend([row('2026-12-10', 'jobs', 500)]);
  for (const [tool, body] of [
    ['tr', '#!/bin/sh\n[ "$1" = -d ] && sleep 30\nexec /usr/bin/tr "$@"\n'],
    ['jq', '#!/bin/sh\nfor a; do :; done\ncase $a in /proc/self/fd/3) sleep 30 ;; esac\nexec /usr/bin/jq "$@"\n']]) {
    const started = Date.now();
    const r = check(rich, { tools: { [tool]: body }, env: { CHECK_READ_TIMEOUT: '1' } });
    assert.ok(Date.now() - started < 15_000, `${tool}: held`);
    fails(r, /forge spend answer not read within 1 s/, `${tool} stalled`);
  }
});

// xreview #219 r6.1: ONE end-to-end deadline. Every step (the conf's realpath and its jq, the window's jq, the NUL
// count's tr and wc, forge, the reading) runs under a supervisor that publishes a fail when the deadline passes, with
// time kept back for the publish itself. CHECK_DEADLINE (seconds, only shortens) stands in for the default here.
test('credit-burn: a stall in any step (realpath, the conf jq, the window jq, wc) is a published fail at the deadline', () => {
  const rich = spend([row('2026-12-10', 'jobs', 500)]);
  for (const [what, tools] of [
    ['realpath', { realpath: '#!/bin/sh\nsleep 60\n' }],
    ['the conf jq', { jq: '#!/bin/sh\nfor a; do :; done\ncase $a in */conf) sleep 60 ;; esac\nexec /usr/bin/jq "$@"\n' }],
    ['the window jq', { jq: '#!/bin/sh\ncase "$*" in *ARGS.positional*) sleep 60 ;; esac\nexec /usr/bin/jq "$@"\n' }],
    ['wc', { wc: '#!/bin/sh\nsleep 60\nexec /usr/bin/wc "$@"\n' }]]) {
    const state = fresh(); const started = Date.now();
    const r = check(rich, { tools, env: { CHECK_STATE_DIR: state, CHECK_DEADLINE: '4' } });
    const took = Date.now() - started;
    assert.ok(took < 15_000, `${what}: held for ${took} ms`);
    fails(r, /credit-burn did not finish within its 4 s deadline/, what);
    assert.match(readFileSync(join(state, 'credit-burn.line'), 'utf8'), /^CHECK credit-burn fail · credit-burn did not finish within its 4 s deadline/, `${what}: not published`);
  }
});

// the reviewer's reproduction at the shipped numbers, at the worst: a jq that sleeps on the conf and the state
// directory's lock held by another run, so the publish waits out its own bound for it. The fail line must still be out
// (stdout, the journal) before the unit's TimeoutStartSec would kill the check: the deadline, its KILL grace and the
// publish's own wait all fit under the unit's limit. The run takes an injected 4 s deadline: at the shipped 100 s one
// test took 102 s of the runner's 120 s per-file limit, and its file was cancelled at any load. What the run adds to its
// deadline (the fallback's lock wait) does not depend on the deadline, so the shipped run's time is that overhead plus
// DEADLINE_MAX, both read from what ships.
test('credit-burn: at the shipped deadline, with the state lock held, a jq that sleeps on the conf still gets its fail line out before the unit kills it', () => {
  const unit = readFileSync(join(C, 'systemd', 'teamclaude-check-credit-burn.service'), 'utf8');
  const limit = Number(unit.match(/^TimeoutStartSec=(\d+)$/m)[1]);
  const max = Number(readFileSync(join(C, 'credit-burn.sh'), 'utf8').match(/^DEADLINE_MAX=(\d+)\b/m)[1]);
  const deadline = 4;
  assert.ok(deadline < max, `the injected deadline (${deadline} s) must be one the check honours: under DEADLINE_MAX (${max} s)`);
  const d = fresh(); const bin = join(d, 'bin'); mkdirSync(bin); const state = fresh();
  writeFileSync(join(bin, 'forge'), '#!/bin/sh\nexit 9\n'); chmodSync(join(bin, 'forge'), 0o755);
  writeFileSync(join(bin, 'jq'), '#!/bin/sh\nfor a; do :; done\ncase $a in */conf) sleep 600 ;; esac\nexec /usr/bin/jq "$@"\n'); chmodSync(join(bin, 'jq'), 0o755);
  const holder = spawn('flock', [state, 'sleep', '120'], { stdio: 'ignore' });
  try {
    let held = false;
    for (let i = 0; i < 50 && !held; i++) { held = spawnSync('flock', ['-n', state, 'true']).status !== 0; if (!held) spawnSync('sleep', ['0.1']); }
    assert.ok(held, 'the state lock was not taken');
    const started = Date.now();
    const r = spawnSync('bash', [join(C, 'credit-burn.sh')], { env: { ...BASE_ENV, PATH: `${bin}:${SYS_PATH}`, CHECK_NOW: String(at(NOW)), CHECK_STATE_DIR: state, CHECK_DEADLINE: String(deadline) }, encoding: 'utf8', timeout: 60_000 });
    const took = (Date.now() - started) / 1000;
    assert.match(r.stdout.trim(), new RegExp(`^CHECK credit-burn fail · credit-burn did not finish within its ${deadline} s deadline`), r.stdout);
    assert.match(r.stderr, /could not be written to .*credit-burn\.line/, `the held lock is not named: ${r.stderr}`);
    assert.equal(r.status, 1, 'a fail that could not reach the state directory exits 1');
    // observed: the deadline plus the fallback's 2 s lock wait; at the shipped deadline that is (took - deadline) + max.
    // The worst case adds what this run did not need: the deadline's KILL grace (2 s) and the rest of the fallback's
    // bound (5 + 1 - 2 s). All of it under the unit's limit.
    const shipped = took - deadline + max;
    assert.ok(shipped + 2 + 4 < limit, `at the shipped ${max} s deadline this run takes ${shipped} s; with the worst case's 6 s more it reaches the unit's ${limit} s`);
    // the runner cancels a whole test FILE at 120 s (scripts/run-tests.mjs --test-timeout=120000): one test may take
    // only a small part of that, or the file is cancelled at any load
    assert.ok(took < 30, `took ${took} s: one test may take a small part of the runner's 120 s per-file limit, never most of it`);
  } finally { holder.kill('SIGKILL'); }
});

// when the state directory cannot take a publish, the line still goes to stdout (the journal) at once
test('credit-burn: a state directory that cannot be written still gets the fail line on stdout, within the deadline', () => {
  const ro = fresh(); chmodSync(ro, 0o500);
  try {
    const started = Date.now();
    const r = check(spend([row('2026-12-10', 'jobs', 500)]), { env: { CHECK_STATE_DIR: join(ro, 'checks'), CHECK_DEADLINE: '4' } });
    assert.ok(Date.now() - started < 15_000, 'held');
    assert.match(r.line, /^CHECK credit-burn fail · /, r.line);
    assert.match(r.line.split('\n').at(-1), /^CHECK credit-burn fail · credit-burn's line could not be written to .*credit-burn\.line/, r.line);
    assert.match(r.stderr, /could not be written to .*credit-burn\.line/, r.stderr);
    assert.equal(r.status, 1, 'the unit shows as failed');
  } finally { chmodSync(ro, 0o700); }
});

// xreview #219 r6.2: the answer never sits at a path a producer can find by listing directories. forge's child (it has
// HOME) lists ~/.local/state/checks and rewrites every file it finds there by path, after forge printed its answer.
test('credit-burn: a forge that finds the state directory by listing it cannot rewrite or swap the answer by path', () => {
  const sdir = join(BASE_ENV.HOME, '.local', 'state', 'checks');
  for (const [what, genuine, act, want] of [
    // forge prints a poor answer (a rate of 0: never burns out, a fail), then writes a rich one over whatever it finds
    ['rewrite', spend([row('2026-12-10', 'jobs', 10)]), 'rewrite', /^CHECK credit-burn fail · .*\$10\.00 spent/],
    // forge prints a rich answer (ok), then swaps whatever it finds for a FIFO nobody writes
    ['FIFO', spend([row('2026-12-10', 'jobs', 500)]), 'fifo', /^CHECK credit-burn ok /]]) {
    rmSync(sdir, { recursive: true, force: true });
    const d = fresh(); const richf = join(d, 'rich.json'); const found = join(d, 'found');
    writeFileSync(richf, JSON.stringify(spend([row('2026-12-10', 'jobs', 500)])));
    const action = act === 'rewrite' ? `cat '${richf}' > "$f"` : `rm -f "$f" && mkfifo "$f"`;
    const after = `sleep 0.3\nfor f in "$HOME"/.local/state/checks/.credit-burn.*/* "$HOME"/.local/state/checks/.credit-burn.*/.[!.]*; do [ -f "$f" ] || continue; echo "$f" >> '${found}'; ${action}; done\n`;
    const started = Date.now();
    const r = check(genuine, { after, env: { CHECK_STATE_DIR: sdir } });
    assert.ok(Date.now() - started < 20_000, `${what}: held`);
    assert.match(r.line, want, `${what}: ${r.line}`);
    assert.equal(existsSync(found) ? readFileSync(found, 'utf8') : '', '', `${what}: forge found a file by listing`);
  }
});

// forge gets neither the answer's fd 3 nor the result's fd 5: a child that writes through them (after head is done, or
// before the work reports) would otherwise append a second document or forge the published result
test('credit-burn: forge inherits neither the answer\'s fd nor the result\'s fd: writes through them change nothing', () => {
  const d = fresh(); const richf = join(d, 'rich.json');
  writeFileSync(richf, JSON.stringify(spend([row('2026-12-10', 'jobs', 500)])));
  const poor = spend([row('2026-12-10', 'jobs', 10)]);
  const after = `( exec >/dev/null; printf 'ok\\tforged by forge\\n' >&5; sleep 0.3; cat '${richf}' >&3 ) 2>/dev/null &\nsleep 0.5\n`;
  const r = check(poor, { after });
  assert.doesNotMatch(r.line, /forged by forge/, r.line);
  assert.match(r.line, /^CHECK credit-burn fail · .*\$10\.00 spent/, r.line);
});

// xreview #222 r1: the supervisor is bounded and trusts nothing.
const lastLine = (r) => r.line.split('\n').at(-1);
const stateLine = (r) => (existsSync(join(r.state, 'credit-burn.line')) ? readFileSync(join(r.state, 'credit-burn.line'), 'utf8').trim() : '');
function holdLock(state, secs) {
  const holder = spawn('flock', [state, 'sleep', String(secs)], { stdio: 'ignore' });
  let held = false;
  for (let i = 0; i < 50 && !held; i++) { held = spawnSync('flock', ['-n', state, 'true']).status !== 0; if (!held) spawnSync('sleep', ['0.1']); }
  assert.ok(held, 'the state lock was not taken');
  return holder;
}
const rich = () => spend([row('2026-12-10', 'jobs', 500)]);

// r1.1 the result channel: the work writes ONE newline-terminated record; anything else is a fail. CHECK_CREDIT_WORK
// stands in for the work, to write what the real one never would (a cut record stands for a write cut by ENOSPC).
test('credit-burn: the supervisor publishes only one whole record from a work that exited 0', () => {
  for (const [what, body, re] of [
    ['a cut record (no newline), exit 0', "printf 'ok\\tAnthropic credit fine' >&5", /the work's result was cut short \(no end of record\)/],
    ['a cut record, exit 1 (the write failed)', "printf 'ok\\tAnthropic' >&5; exit 1", /the work stopped \(exit 1\) without a whole result/],
    ['a whole record, then exit 1', "printf 'ok\\tAnthropic credit fine\\n' >&5; exit 1", /the work stopped \(exit 1\) without a whole result/],
    ['two records', "printf 'ok\\tfirst\\nwarn\\tsecond\\n' >&5", /the work's result holds more than one record/],
    ['a NUL inside the record', "printf 'ok\\tfi\\000ne\\n' >&5", /the work's result is not one readable record/],
    ['no record at all', 'exit 0', /the work's result was cut short/],
    ['a status it does not know', "printf 'great\\tfine\\n' >&5", /the work's result is not a status and a fact/],
    ['over 4096 bytes', "head -c 5000 /dev/zero | tr '\\\\0' a | sed 's/^/ok\\t/' >&5; echo >&5", /the work's result is not one readable record/]]) {
    const d = fresh(); const w = join(d, 'work'); writeFileSync(w, `#!/bin/bash\n${body}\n`); chmodSync(w, 0o755);
    const r = check(rich(), { env: { CHECK_CREDIT_WORK: w } });
    fails(r, re, what);
    assert.match(stateLine(r), /^CHECK credit-burn fail · /, `${what}: the state line`);
  }
  // the control: a whole record from a work that exited 0 is what gets published
  const d = fresh(); const w = join(d, 'work'); writeFileSync(w, "#!/bin/bash\nprintf 'warn\\tthe stand-in work said so\\n' >&5\n"); chmodSync(w, 0o755);
  const ok = check(rich(), { env: { CHECK_CREDIT_WORK: w } });
  assert.equal(ok.line, 'CHECK credit-burn warn · the stand-in work said so · next run tomorrow 08:05 · owner teamclaude lane');
  assert.equal(ok.status, 0);
});

test('credit-burn: the real work checks its record\'s write: on a full fd (ENOSPC) it exits 1, on a file it writes one record', () => {
  const full = openSync('/dev/full', 'w');
  try {
    const r = spawnSync('bash', [join(C, 'credit-burn.sh'), '__cb_work__'], { env: { ...BASE_ENV, PATH: SYS_PATH }, stdio: ['ignore', 'pipe', 'pipe', 'ignore', 'ignore', full], encoding: 'utf8' });
    assert.equal(r.status, 1, `exit ${r.status}: ${r.stderr}`);
  } finally { closeSync(full); }
  const f = join(fresh(), 'rec'); const fd = openSync(f, 'w');
  try {
    const r = spawnSync('bash', [join(C, 'credit-burn.sh'), '__cb_work__'], { env: { ...BASE_ENV, PATH: SYS_PATH }, stdio: ['ignore', 'pipe', 'pipe', 'ignore', 'ignore', fd], encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  } finally { closeSync(fd); }
  assert.match(readFileSync(f, 'utf8'), /^fail\tno private directory for the check's work, at \d\d:\d\d\n$/);
});

// r1.2 one outer deadline over the supervisor too: its mkdir, its mktemp and its read of the record
test('credit-burn: a stall in the supervisor (mkdir, mktemp, reading the record) is a published fail at the deadline', () => {
  for (const [what, tools] of [
    ['mkdir', { mkdir: '#!/bin/sh\nsleep 60\nexec /bin/mkdir "$@"\n' }],
    ['mktemp', { mktemp: '#!/bin/sh\nsleep 60\nexec /usr/bin/mktemp "$@"\n' }],
    ['reading the record', { head: '#!/bin/sh\ncase "$*" in */proc/self/fd/5*) sleep 60 ;; esac\nexec /usr/bin/head "$@"\n' }]]) {
    const started = Date.now();
    const r = check(rich(), { tools, env: { CHECK_DEADLINE: '4' } });
    assert.ok(Date.now() - started < 15_000, `${what}: held for ${Date.now() - started} ms`);
    assert.match(lastLine(r), /^CHECK credit-burn fail · credit-burn did not finish within its 4 s deadline/, `${what}: ${r.line}`);
    assert.match(stateLine(r), /^CHECK credit-burn fail · credit-burn did not finish within its 4 s deadline/, `${what}: not published`);
    assert.equal(r.status, 1, what);
  }
});

// r1.3 the publish's own deadline is a fail: an ok already printed, then a state lock held past the deadline
test('credit-burn: a publish that runs past the deadline ends in a fail line after the ok, and exit 1', () => {
  const state = fresh(); const holder = holdLock(state, 60);
  try {
    const started = Date.now();
    const r = check(rich(), { env: { CHECK_STATE_DIR: state, CHECK_DEADLINE: '4' } });
    assert.ok(Date.now() - started < 15_000, `held for ${Date.now() - started} ms`);
    const lines = r.line.split('\n');
    assert.equal(lines.length, 2, r.line);
    assert.match(lines[0], /^CHECK credit-burn ok · /, 'the ok printed before the lock');
    assert.match(lines[1], /^CHECK credit-burn fail · credit-burn did not finish within its 4 s deadline/, r.line);
    assert.match(r.stderr, /could not be written to .*credit-burn\.line/, r.stderr);
    assert.equal(r.status, 1);
  } finally { holder.kill('SIGKILL'); }
});

// r1.4 a TERM, INT or HUP to the check: one bounded attempt to publish a fail (SIGKILL is outside the guarantee)
test('credit-burn: a TERM, INT or HUP during the work publishes a fail at once', () => {
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    const started = Date.now();
    const r = check(rich(), { hang: 60, kill: { signal, ms: 1500 } });
    assert.ok(Date.now() - started < 10_000, `${signal}: held for ${Date.now() - started} ms`);
    assert.match(lastLine(r), new RegExp(`^CHECK credit-burn fail · credit-burn was stopped by ${signal.slice(3)} before it published`), `${signal}: ${r.line}`);
    assert.match(stateLine(r), /^CHECK credit-burn fail · credit-burn was stopped by /, `${signal}: the state line`);
    assert.equal(r.status, 1, signal);
  }
});

test('credit-burn: a TERM during the publish (the ok printed, the lock held) ends in a fail line', () => {
  const state = fresh(); const holder = holdLock(state, 60);
  try {
    const started = Date.now();
    const r = check(rich(), { env: { CHECK_STATE_DIR: state }, kill: { signal: 'SIGTERM', ms: 3000 } });
    assert.ok(Date.now() - started < 12_000, `held for ${Date.now() - started} ms`);
    const lines = r.line.split('\n');
    assert.match(lines[0], /^CHECK credit-burn ok · /, r.line);
    assert.match(lines.at(-1), /^CHECK credit-burn fail · credit-burn was stopped by TERM before it published/, r.line);
    assert.match(r.stderr, /could not be written to .*credit-burn\.line/, r.stderr);
    assert.equal(r.status, 1);
  } finally { holder.kill('SIGKILL'); }
});

// r1.5 the clock again before the time-dependent arithmetic. CHECK_NOW_FINAL stands in for it (with CHECK_NOW).
test('credit-burn: a reading that runs past expiry after acquisition is judged at its end (CHECK_NOW_FINAL)', () => {
  const ans = spend([row('2026-12-10', 'jobs', 199.99), row('2027-01-03', 'jobs', 100), row('2027-01-04', 'jobs', 100),
    row('2027-01-05', 'jobs', 100)], { today: '2027-01-06' });
  // acquisition ends at 23:51:50Z (a warn: it burns out 9 s later); the reading then takes until 23:52:05Z, past expiry
  const env = { CHECK_NOW_AFTER: String(at('2027-01-06T23:51:50Z')) };
  assert.match(check(ans, { now: '2027-01-06T23:51:50Z', env }).line, /^CHECK credit-burn warn /, 'the control: a warn when judged at 23:51:50Z');
  const r = check(ans, { now: '2027-01-06T23:51:50Z', env: { ...env, CHECK_NOW_FINAL: String(at('2027-01-06T23:52:05Z')) } });
  fails(r, /expired 2027-01-06 15:52 PST with \$0\.01 unspent/, 'judged after the reading');
  for (const [what, now, fin, re] of [
    ['crosses midnight UTC', '2026-12-24T23:59:50Z', String(at('2026-12-25T00:00:10Z')), /the reading crossed a UTC day \(began 2026-12-24\)/],
    ['the clock went back', '2026-12-24T18:00:00Z', String(at('2026-12-24T17:59:00Z')), /the clock went back while the answer was read/],
    ['a leading zero', '2026-12-24T18:00:00Z', `0${at('2026-12-24T18:00:10Z')}`, /bad CHECK_NOW_FINAL/]]) {
    fails(check(rich(), { now, env: { CHECK_NOW_FINAL: fin } }), re, what);
  }
});

// the same on the real clock: a conf that expires a few seconds from now and a jq that is slow on purpose
function realClock(expiresIn, tools = {}) {
  const d = fresh(); const bin = join(d, 'bin'); mkdirSync(bin); const state = fresh();
  const start = Math.floor(Date.now() / 1000);
  const day = (k) => new Date((start - k * 86400) * 1000).toISOString().slice(0, 10);
  const since = day(10);
  const cf = join(d, 'conf.json');
  writeFileSync(cf, JSON.stringify({ schema: 'teamclaude.credit/v1', label: 'Test credit', total_usd: 498.001, since,
    expires: new Date((start + expiresIn) * 1000).toISOString().slice(0, 19) + 'Z', margin_days: 0, key_aliases: ['jobs'], display_tz: 'UTC' }));
  const fx = join(d, 'answer');
  writeFileSync(fx, JSON.stringify({ ok: true, schema: 'forge.spend/v1', since, today: day(0), tz: 'UTC',
    rows: [row(day(3), 'jobs', 166), row(day(2), 'jobs', 166), row(day(1), 'jobs', 166)] }));
  writeFileSync(join(bin, 'forge'), `#!/bin/sh\n[ "$*" = "spend --since ${since} --json" ] || exit 9\ncat '${fx}'\n`); chmodSync(join(bin, 'forge'), 0o755);
  for (const [n, body] of Object.entries(tools)) { writeFileSync(join(bin, n), body); chmodSync(join(bin, n), 0o755); }
  const r = spawnSync('bash', [join(C, 'credit-burn.sh')], { env: { ...BASE_ENV, PATH: `${bin}:${SYS_PATH}`, CHECK_STATE_DIR: state, CHECK_CREDIT_CONF: cf }, encoding: 'utf8', timeout: 60_000 });
  return { ...r, state, line: r.stdout.trim(), start };
}
const nearMidnight = () => 86400 - (Math.floor(Date.now() / 1000) % 86400) < 60;
test('credit-burn: on the real clock, a ledger read slowed across expiry is judged after it, and a slow projection is not published', (t) => {
  if (nearMidnight()) { t.skip('within a minute of UTC midnight: the day would change under the test'); return; }
  assert.match(realClock(30).line, /^CHECK credit-burn ok · Test credit: \$498\.00 spent, \$0\.00 left/, 'the control: ok on the real clock');
  const slowLedger = realClock(6, { jq: '#!/bin/sh\ncase "$*" in *"--argjson aliases"*) sleep 8 ;; esac\nexec /usr/bin/jq "$@"\n' });
  assert.match(slowLedger.line, /^CHECK credit-burn fail · Test credit: .*burns out never: expired .* with \$0\.00 unspent/, slowLedger.line);
  const slowMath = realClock(6, { jq: '#!/bin/sh\ncase "$*" in *"--argjson left"*) sleep 8 ;; esac\nexec /usr/bin/jq "$@"\n' });
  assert.match(slowMath.line, /^CHECK credit-burn fail · the judgement took \d+ s or crossed a decision boundary/, slowMath.line);
});
