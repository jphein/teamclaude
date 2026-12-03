// scripts/checks/master-red.sh (row cf950a3c, Sen 2026-11-24: a red master is a Flow row within the hour): the
// default branch's commits and check runs, and the open Flow rows, as fixtures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fresh, run, LINE } from '../test-helpers/checks-harness.js';

const NOW = Date.parse('2026-12-02T18:00:00Z');
const H = 3_600_000;
const iso = (ms) => new Date(ms).toISOString();
const sha = (c) => c.repeat(40);
const run_ = (name, conclusion, at, status = 'completed') => ({ name, status, conclusion, completed_at: at == null ? null : iso(at) });
const green = (c, at) => ({ sha: sha(c), date: iso(at), runs: [run_('test', 'success', at), run_('node 22', 'success', at), run_('lint', 'skipped', at)] });
const red = (c, at, failing = 'test') => ({ sha: sha(c), date: iso(at), runs: [run_(failing, 'failure', at), run_('node 22', 'success', at)] });
const running = (c, at) => ({ sha: sha(c), date: iso(at), runs: [run_('test', null, null, 'in_progress')] });
const row = (id, what, last = '') => ({ id, lane: 'x', state: 'in-progress', what, last_line: last });

function mr(commits, rows = [], extra = {}) {
  const d = fresh();
  writeFileSync(join(d, 'c.json'), typeof commits === 'string' ? commits : JSON.stringify(commits));
  writeFileSync(join(d, 'f.json'), typeof rows === 'string' ? rows : JSON.stringify(rows));
  return run('master-red.sh', { CHECK_MR_COMMITS_FILE: join(d, 'c.json'), CHECK_MR_FLOW_FILE: join(d, 'f.json'), CHECK_NOW_MS: String(NOW), TZ: 'UTC', ...extra });
}

test('master-red: a green head is ok', () => {
  const r = mr([green('a', NOW - H), red('b', NOW - 2 * H)]);
  assert.match(r.line, LINE);
  assert.match(r.line, /^CHECK master-red ok · jphein\/teamclaude master is green at aaaaaaa, at /);
});

test('master-red: a running head is passed over for the newest decided commit', () => {
  assert.match(mr([running('c', NOW), green('a', NOW - H)]).line, /^CHECK master-red ok · .* is green at aaaaaaa/);
  assert.match(mr([running('c', NOW), red('b', NOW - 7 * H)]).line, /^CHECK master-red fail · .* is red at bbbbbbb/);
  assert.match(mr([running('c', NOW)]).line, /^CHECK master-red ok · .*no decided commit among the last 10 \(newest ccccccc still running\)/);
});

test('master-red: red over 6 h with no open row naming it fails, counted from the first failing run after the last green', () => {
  const r = mr([red('c', NOW - 2 * H, 'node 24'), red('b', NOW - 7 * H), green('a', NOW - 8 * H)]);
  assert.match(r.line, /^CHECK master-red fail · jphein\/teamclaude master is red at ccccccc \(node 24\), 2 red commit\(s\) since Wed 11:00 UTC \(7 h\) and no open Flow row names it: file one/);
});

test('master-red: red under 6 h warns that a row is due within the hour', () => {
  assert.match(mr([red('c', NOW - 2 * H), green('a', NOW - 3 * H)]).line, /^CHECK master-red warn · .*red at ccccccc \(test\), 1 red commit\(s\) since Wed 16:00 UTC \(2 h\); no Flow row names it yet: file one within the hour/);
});

test('master-red: an open row naming the red (its short sha, or the repo with master and red) warns and quotes the row', () => {
  const commits = [red('c', NOW - 9 * H), green('a', NOW - 10 * H)];
  assert.match(mr(commits, [row('1234abcd', 'fix the test that went red at ccccccc')]).line, /^CHECK master-red warn · .*; on Flow row\(s\) 1234abcd, at /);
  assert.match(mr(commits, [row('5678abcd', 'teamclaude master red since 09:00: date bomb in quota.test.js')]).line, /; on Flow row\(s\) 5678abcd/);
  assert.match(mr(commits, [row('9abcdef0', 'x', 'teamclaude: master is RED on node 24')]).line, /; on Flow row\(s\) 9abcdef0/, 'the last line counts too, any case');
  assert.match(mr(commits, [row('1111aaaa', 'ubox0 main red'), row('2222bbbb', 'teamclaude docs wave')]).line, /^CHECK master-red fail · /, 'another repo, or no red, names nothing');
});

test('master-red: a cancelled, timed-out or startup-failed run is red; skipped and neutral are green', () => {
  for (const k of ['cancelled', 'timed_out', 'startup_failure', 'action_required']) {
    assert.match(mr([{ sha: sha('c'), date: iso(NOW - H), runs: [run_('test', k, NOW - H)] }, green('a', NOW - 2 * H)]).line, /^CHECK master-red warn · .*red at ccccccc/, k);
  }
  assert.match(mr([{ sha: sha('c'), date: iso(NOW - H), runs: [run_('a', 'neutral', NOW - H), run_('b', 'skipped', NOW - H)] }]).line, /^CHECK master-red ok · .*green at ccccccc/);
  assert.match(mr([{ sha: sha('c'), date: iso(NOW - H), runs: [] }, green('a', NOW - 2 * H)]).line, /^CHECK master-red ok · .*green at aaaaaaa/, 'no runs at all is undecided, not green');
});

test('master-red: unreadable inputs fail closed', () => {
  assert.match(mr('not json').line, /^CHECK master-red fail · the commits or check runs .* did not parse/);
  assert.match(mr([]).line, /^CHECK master-red fail · the commits or check runs .* did not parse/);
  assert.match(mr([red('c', NOW - 9 * H)], 'not json').line, /^CHECK master-red fail · .*the open Flow rows could not be read/);
  assert.match(mr([red('c', NOW - 9 * H)], [], { CHECK_MR_COMMITS_FILE: '/nonexistent' }).line, /^CHECK master-red fail · cannot read \/nonexistent/);
  assert.match(mr([{ sha: sha('c'), date: iso(NOW), runs: [run_('test', 'failure', null)] }]).line, /^CHECK master-red fail · .*red at ccccccc \(test\) with no completion time/);
});

test('master-red: an open-row listing over the kernel\'s 128 KB argument limit is read (2026-12-02: 292 KB live)', () => {
  const rows = Array.from({ length: 3000 }, (_, i) => row(String(i).padStart(8, '0'), `row ${i} `.padEnd(100, 'x')));
  rows.push(row('feedbeef', 'teamclaude master red'));
  assert.ok(JSON.stringify(rows).length > 200_000);
  assert.match(mr([red('c', NOW - 9 * H), green('a', NOW - 10 * H)], rows).line, /; on Flow row\(s\) feedbeef/);
});
