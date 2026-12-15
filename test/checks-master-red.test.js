// scripts/checks/master-red.sh (row cf950a3c; Sen 2026-11-24: a red master is a Flow row within the hour; Sen
// 2026-12-02 21:07, #122 r1 ruling: a red master fails, full stop). The check runs its own acquisition against a
// fake gh and a fake flow on PATH: each answers from fixtures by endpoint and logs what it was asked, so the
// endpoints, the exits and the raw replies are the production ones (r1 point 6).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, chmodSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { C, fresh, run, LINE } from '../test-helpers/checks-harness.js';

const NOW = Date.parse('2026-12-02T18:00:00Z');
const H = 3_600_000;
const iso = (ms) => new Date(ms).toISOString();
const SHA = 'c'.repeat(40);
const R = 'repos/jphein/teamclaude';
const job = (wfRun, jobId) => `https://github.com/jphein/teamclaude/actions/runs/${wfRun}/job/${jobId}`;
let ids = 100;
const cr = (name, conclusion, at, { status = 'completed', wfRun = 4700, app = 'github-actions', url, headSha = 'c'.repeat(40) } = {}) => {
  const id = ids++;
  const u = url ?? (app === 'github-actions' ? job(wfRun, id) : `https://example.test/checks/${id}`);
  return { id, name, head_sha: headSha, status, conclusion, completed_at: at == null ? null : iso(at), html_url: u, details_url: u, app: { slug: app } };
};
const runs = (list) => ({ total_count: list.length, check_runs: list });
const row = (id, what, last = '') => ({ id, lane: 'x', state: 'in-progress', what, last_line: last });

// fixtures: { '<endpoint>': reply | { out, err, rc } }; an endpoint with no fixture is gh's 404
function fakes(d, fx, flowRows = [], flowRc = 0) {
  const bin = join(d, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(d, 'fx.json'), JSON.stringify(fx));
  writeFileSync(join(d, 'rows.json'), typeof flowRows === 'string' ? flowRows : JSON.stringify(flowRows));
  writeFileSync(join(bin, 'gh'), `#!/usr/bin/env node
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(join(d, 'gh.log'))}, process.argv.slice(2).join(' ') + '\\n');
const fx = JSON.parse(fs.readFileSync(${JSON.stringify(join(d, 'fx.json'))}, 'utf8'));
const [verb, path] = process.argv.slice(2);
const f = verb === 'api' ? fx[path] : undefined;
if (f === undefined) { process.stdout.write('{"message":"Not Found","status":"404"}'); process.stderr.write('gh: Not Found (HTTP 404)\\n'); process.exit(1); }
const r = (f && typeof f === 'object' && 'rc' in f) ? f : { out: typeof f === 'string' ? f : JSON.stringify(f), err: '', rc: 0 };
process.stdout.write(r.out ?? ''); process.stderr.write(r.err ?? ''); process.exit(r.rc);
`);
  writeFileSync(join(bin, 'flow'), `#!/bin/bash\necho "$*" >> '${d}/flow.log'\n[ ${flowRc} = 0 ] || exit ${flowRc}\ncat '${d}/rows.json'\n`);
  chmodSync(join(bin, 'gh'), 0o755); chmodSync(join(bin, 'flow'), 0o755);
  return bin;
}
const head = (sha = SHA) => ({ sha, commit: { committer: { date: iso(NOW - 2 * H) } } });
const wf = (id, name = 'CI') => ({ id, name, path: '.github/workflows/ci.yml', html_url: `https://github.com/jphein/teamclaude/actions/runs/${id}` });

function mr(fx, flowRows = [], flowRc = 0) {
  const d = fresh();
  const bin = fakes(d, fx, flowRows, flowRc);
  const tmpdir = join(d, 'tmp'); mkdirSync(tmpdir);   // the check's own TMPDIR, so a leaked reading dir shows
  const r = run('master-red.sh', { PATH: `${bin}:${process.env.PATH}`, CHECK_NOW_MS: String(NOW), TZ: 'UTC', TMPDIR: tmpdir });
  const log = existsSync(join(d, 'gh.log')) ? readFileSync(join(d, 'gh.log'), 'utf8').trim().split('\n') : [];
  return { ...r, gh: log, d, tmpLeft: readdirSync(tmpdir) };
}
const std = (list, extra = {}) => ({ [`${R}/commits/master`]: head(), [`${R}/commits/${SHA}/check-runs?per_page=100`]: runs(list), [`${R}/actions/runs/4700`]: wf(4700), ...extra });

test('master-red: every run removes its reading dir: green, red, undecided and a gh failure leave TMPDIR empty', () => {
  // 2026-12-14: lib.sh's check_emit had a `local tmp`, and the EXIT trap (run in check_emit's scope) removed that
  // instead of this check's dir: about 2,500 reading dirs piled up in familiar's 512 MB /tmp in one day.
  const cases = {
    green: std([cr('test', 'success', NOW - H)]),
    red: std([cr('node 24', 'failure', NOW - H)]),
    undecided: std([]),
    'gh fails': { [`${R}/commits/master`]: { out: '', err: 'gh: Server Error (HTTP 502)\n', rc: 1 } },
  };
  for (const [name, fx] of Object.entries(cases)) {
    const r = mr(fx);
    assert.match(r.line, LINE, name);
    assert.deepEqual(r.tmpLeft, [], `${name}: the reading dir was left behind`);
  }
});

test('master-red: a green head is ok, read from the head commit and its one page of check runs, nothing older', () => {
  const r = mr(std([cr('test', 'success', NOW - H), cr('node 22', 'success', NOW - H), cr('lint', 'skipped', NOW - H), cr('x', 'neutral', NOW - H)]));
  assert.match(r.line, LINE);
  assert.match(r.line, /^CHECK master-red ok · jphein\/teamclaude master is green at ccccccc \(4 check runs, all passed\), at /);
  assert.deepEqual(r.gh, [`api ${R}/commits/master`, `api ${R}/commits/${SHA}/check-runs?per_page=100`]);
});

test('master-red r1 (1): red fails, owned or not, however young; a row only adds who owns it', () => {
  const red = [cr('node 24', 'failure', NOW - 30 * 60_000), cr('test', 'success', NOW - H)];
  const own = mr(std(red), [row('1234abcd', 'fix the test that went red at ccccccc')]);
  assert.equal(readFileSync(join(own.d, 'flow.log'), 'utf8'), '--who teamclaude-42 list --open --json\n', 'the open rows as this lane reads them');
  assert.match(own.line, /^CHECK master-red fail · jphein\/teamclaude master is red at ccccccc: workflow "CI" run 4700 \(node 24: failure\), since Wed 17:30 UTC \(0 h\); owned by Flow row\(s\) 1234abcd, at /);
  assert.match(mr(std(red), [row('5678abcd', 'teamclaude master red since 09:00')]).line, /^CHECK master-red fail · .*; owned by Flow row\(s\) 5678abcd/);
  assert.match(mr(std(red), [row('9abcdef0', 'x', 'teamclaude: master is RED on node 24')]).line, /; owned by Flow row\(s\) 9abcdef0/, 'the last line counts, any case');
  assert.match(mr(std(red), [row('1111aaaa', 'ubox0 main red'), row('2222bbbb', 'teamclaude docs wave')]).line,
    /^CHECK master-red fail · .*; no open Flow row names it: file one \(test\/README\.md: a red master is a row within the hour\)/);
  assert.match(mr(std(red), 'not json').line, /^CHECK master-red fail · .*; the open Flow rows could not be read, so no owner can be shown/);
  assert.match(mr(std(red), [], 3).line, /^CHECK master-red fail · .*; the open Flow rows could not be read/);
  for (const k of ['cancelled', 'timed_out', 'startup_failure', 'action_required']) {
    assert.match(mr(std([cr('test', k, NOW - H)])).line, new RegExp(`^CHECK master-red fail · .*red at ccccccc: workflow "CI" run 4700 \\(test: ${k}\\)`), k);
  }
  assert.match(mr(std([cr('test', 'failure', NOW - H), cr('node 20', null, null, { status: 'in_progress' })])).line, /^CHECK master-red fail · /, 'a concluded failure is measured red while others still run');
});

test('master-red r1 (2): a head still running, or with no runs, is UNMEASURED: never an older green, never ok', () => {
  const p = mr(std([cr('test', null, null, { status: 'in_progress' }), cr('lint', null, null, { status: 'queued' }), cr('x', 'success', NOW)]));
  assert.match(p.line, /^CHECK master-red warn · UNMEASURED: jphein\/teamclaude master ccccccc undecided: 1 in_progress, 1 queued of 3 check runs, at /);
  assert.equal(p.gh.length, 2, 'no older commit is read');
  assert.match(mr(std([])).line, /^CHECK master-red warn · UNMEASURED: jphein\/teamclaude master ccccccc has no check runs yet \(0 check runs read\)/);
});

test('master-red r1 (3): a malformed reply, a run of another conclusion, or more than one page is UNMEASURED', () => {
  const runsAt = `${R}/commits/${SHA}/check-runs?per_page=100`;
  const cases = [
    [{ [runsAt]: { total_count: 1 } }, /no check_runs array or total_count/],
    [{ [runsAt]: { total_count: 1, check_runs: 'x' } }, /no check_runs array or total_count/],
    [{ [runsAt]: [] }, /no check_runs array or total_count/],
    [{ [runsAt]: 'not json' }, /the check runs of .* did not parse/],
    [{ [runsAt]: runs([{ name: 'test', status: 'completed', conclusion: 'success' }]) }, /a check run without its id, name or status/],
    [{ [runsAt]: { total_count: 150, check_runs: [cr('test', 'success', NOW)] } }, /150 check runs, more than the 1 one page holds/],
    [{ [runsAt]: runs([cr('test', 'stale', NOW)]) }, /check runs completed as stale/],
    [{ [`${R}/commits/master`]: { sha: 'zz' } }, /the head of jphein\/teamclaude master did not parse/],
    [{ [`${R}/commits/master`]: 'garbage' }, /the head of jphein\/teamclaude master did not parse/],
  ];
  for (const [fx, re] of cases) {
    const r = mr({ ...std([cr('test', 'success', NOW)]), ...fx });
    assert.match(r.line, /^CHECK master-red warn · UNMEASURED: /, JSON.stringify(fx));
    assert.match(r.line, re, JSON.stringify(fx));
  }
});

test('master-red r1 (3): a non-zero gh exit, a rate limit included, is UNMEASURED with gh\'s error text', () => {
  const rl = { out: '{"message":"API rate limit exceeded for user ID 1."}', err: 'gh: API rate limit exceeded for user ID 1. (HTTP 403)\n', rc: 1 };
  const a = mr({ ...std([]), [`${R}/commits/master`]: rl });
  assert.match(a.line, /^CHECK master-red warn · UNMEASURED: gh api repos\/jphein\/teamclaude\/commits\/master exited 1: gh: API rate limit exceeded for user ID 1\. \(HTTP 403\)/);
  const b = mr({ ...std([]), [`${R}/commits/${SHA}/check-runs?per_page=100`]: rl });
  assert.match(b.line, /^CHECK master-red warn · UNMEASURED: gh api repos\/jphein\/teamclaude\/commits\/c{40}\/check-runs\?per_page=100 exited 1: gh: API rate limit exceeded/);
  assert.match(mr({}).line, /^CHECK master-red warn · UNMEASURED: .*exited 1: gh: Not Found \(HTTP 404\)/);
});

test('master-red r1 (4): the line names each failing workflow and its run id, and another app by its check-run id', () => {
  const list = [cr('node 24', 'failure', NOW - H, { wfRun: 4700 }), cr('node 20', 'failure', NOW - H, { wfRun: 4700 }),
    cr('nix package', 'failure', NOW - H, { wfRun: 4800 }), cr('codeql', 'failure', NOW - H, { app: 'some-app' })];
  const codeqlId = list[3].id;
  const r = mr(std(list, { [`${R}/actions/runs/4800`]: wf(4800, 'Nix') }), [row('1234abcd', 'teamclaude master red')]);
  assert.match(r.line, /red at ccccccc: workflow "CI" run 4700 \(node 24: failure, node 20: failure\); workflow "Nix" run 4800 \(nix package: failure\); app some-app check run \d+ \(codeql: failure\), since /);
  assert.ok(r.line.includes(`check run ${codeqlId} `));
  assert.ok(r.gh.includes(`api ${R}/actions/runs/4700`) && r.gh.includes(`api ${R}/actions/runs/4800`), r.gh.join(' | '));
  // r2 point 2: the workflow lookup is a read like any other: a non-zero exit or a reply that is not that run is UNMEASURED
  const lost = mr({ ...std([cr('test', 'failure', NOW - H)]), [`${R}/actions/runs/4700`]: { out: '', err: 'gh: Server Error (HTTP 502)\n', rc: 1 } });
  assert.match(lost.line, /^CHECK master-red warn · UNMEASURED: gh api repos\/jphein\/teamclaude\/actions\/runs\/4700 exited 1: gh: Server Error \(HTTP 502\)/);
  for (const body of [{}, { id: 4701, name: 'CI' }, { id: 4700 }, 'not json']) {
    const bad = mr({ ...std([cr('test', 'failure', NOW - H)]), [`${R}/actions/runs/4700`]: body });
    assert.match(bad.line, /^CHECK master-red warn · UNMEASURED: jphein\/teamclaude master ccccccc is red, but the reply for Actions run 4700 did not parse/, JSON.stringify(body));
  }
});

test('master-red r1 (7): a failing run with no completion time is named, never masked by another\'s timestamp', () => {
  const r = mr(std([cr('node 22', 'failure', NOW - H), cr('node 24', 'failure', NOW - 3 * H), cr('node 20', 'failure', null)]));
  assert.match(r.line, /since Wed 15:00 UTC \(3 h\); failing with no completion time, so possibly earlier: node 20; /);
  const none = mr(std([cr('node 20', 'failure', null)]));
  assert.match(none.line, /^CHECK master-red fail · .*since unknown: no failing run has a completion time \(node 20\)/);
});

test('master-red r1 (5): the unit carries the user-unit hardening set, and its ExecStart is the installed script', () => {
  const u = readFileSync(join(C, 'systemd', 'teamclaude-check-master-red.service'), 'utf8');
  for (const l of ['NoNewPrivileges=yes', 'LockPersonality=yes', 'RestrictRealtime=yes', 'SystemCallArchitectures=native',
    'RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX', 'UMask=0077', 'LimitCORE=0']) {
    assert.ok(u.split('\n').includes(l), l);
  }
  assert.ok(!/^(ProtectSystem|ProtectHome|PrivateTmp)=/m.test(u), 'no namespace option that a user unit skips silently');
  assert.match(u, /^ExecStart=%h\/\.local\/libexec\/teamclaude-checks\/master-red\.sh$/m);
});

test('master-red: an open-row listing over the kernel\'s 128 KB argument limit is read (2026-12-02: 292 KB live)', () => {
  const rows = Array.from({ length: 3000 }, (_, i) => row(String(i).padStart(8, '0'), `row ${i} `.padEnd(100, 'x')));
  rows.push(row('feedbeef', 'teamclaude master red'));
  assert.ok(JSON.stringify(rows).length > 200_000);
  assert.match(mr(std([cr('test', 'failure', NOW - H)]), rows).line, /; owned by Flow row\(s\) feedbeef/);
});

// #122 r2 (xreview 7389319784, Sen's ruling 7389337190): the adversarial fixtures; each is UNMEASURED or names every run
const RUNS = `${R}/commits/${SHA}/check-runs?per_page=100`;
const unmeasured = (r, re, what) => { assert.match(r.line, /^CHECK master-red warn · UNMEASURED: /, what); assert.match(r.line, re, what); };

test('master-red r2 (5): a non-zero exit carrying a green body is UNMEASURED, never read as green', () => {
  const green = JSON.stringify(runs([cr('test', 'success', NOW - H)]));
  unmeasured(mr({ ...std([]), [RUNS]: { out: green, err: 'gh: Bad Gateway (HTTP 502)\n', rc: 1 } }), /check-runs\?per_page=100 exited 1: gh: Bad Gateway \(HTTP 502\)/, 'runs');
  unmeasured(mr({ ...std([]), [`${R}/commits/master`]: { out: JSON.stringify(head()), err: 'gh: Bad Gateway (HTTP 502)\n', rc: 4 } }), /commits\/master exited 4: gh: Bad Gateway/, 'head');
});

test('master-red r2 (5): an empty body, for the head or its check runs, is UNMEASURED', () => {
  unmeasured(mr({ ...std([]), [RUNS]: '' }), /the check runs of jphein\/teamclaude master ccccccc did not parse/, 'runs');
  unmeasured(mr({ ...std([]), [`${R}/commits/master`]: '' }), /the head of jphein\/teamclaude master did not parse/, 'head');
});

test('master-red r2 (5): a run completed with a null conclusion is UNMEASURED', () => {
  unmeasured(mr(std([cr('test', 'success', NOW - H), cr('node 22', null, NOW - H)])), /ccccccc: check runs completed as null, success/);
});

test('master-red r2 (3): a check run for an older commit, or a total_count that is not the runs in the reply, is UNMEASURED', () => {
  unmeasured(mr(std([cr('test', 'success', NOW - H), cr('node 22', 'success', NOW - H, { headSha: 'a'.repeat(40) })])), /ccccccc: check runs for another commit \(aaaaaaa\)/, 'older sha');
  const noSha = cr('test', 'success', NOW - H); delete noSha.head_sha;
  unmeasured(mr(std([noSha])), /check runs for another commit \(none\)/, 'no head_sha');
  unmeasured(mr({ ...std([]), [RUNS]: { total_count: 0, check_runs: [cr('test', 'success', NOW - H)] } }), /ccccccc: total_count 0 but 1 check runs in the reply/, 'count');
});

test('master-red r2 (1): zero check runs, or only checks from other apps, is UNMEASURED; green says how many were read', () => {
  unmeasured(mr(std([])), /has no check runs yet \(0 check runs read\)/, 'zero');
  unmeasured(mr(std([cr('codeql', 'success', NOW - H, { app: 'some-app' }), cr('dco', 'neutral', NOW - H, { app: 'dco' })])), /ccccccc: 2 check runs read, none from GitHub Actions/, 'other apps');
  assert.match(mr(std([cr('codeql', 'success', NOW - H, { app: 'some-app' }), cr('test', 'success', NOW - H)])).line, /^CHECK master-red ok · .*green at ccccccc \(2 check runs, all passed\)/);
});

test('master-red r2 (4): four failing workflows: every run id is named, the workflow read for the first 3 only', () => {
  const list = [4700, 4701, 4702, 4703].map((w) => cr(`job ${w}`, 'failure', NOW - H, { wfRun: w }));
  const fx = std(list, Object.fromEntries([4700, 4701, 4702].map((w) => [`${R}/actions/runs/${w}`, wf(w, `wf ${w}`)])));
  const r = mr(fx, [row('1234abcd', 'teamclaude master red')]);
  assert.match(r.line, /^CHECK master-red fail · .*red at ccccccc: workflow "wf 4700" run 4700 \(job 4700: failure\); workflow "wf 4701" run 4701 \(job 4701: failure\); workflow "wf 4702" run 4702 \(job 4702: failure\); \+1 more \(workflow not looked up\): run 4703 \(job 4703: failure\), since /);
  assert.deepEqual(r.gh.filter((l) => l.includes('/actions/runs/')), [4700, 4701, 4702].map((w) => `api ${R}/actions/runs/${w}`), 'lookups bounded to 3');
});
