// scripts/checks/security-scan.sh (docs/CHECKS.md). Split from checks.test.js (row 52cff50c).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, spawn } from 'node:child_process';
import { writeFileSync, readFileSync, chmodSync, mkdirSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fresh, BASE_ENV, run, LINE, C as CHECKS } from '../test-helpers/checks-harness.js';
import { tmpDirSync } from '../test-helpers/tmp.js';

// ---------- security-scan (row f3fb83d4: JP 2026-11-23 "scan teamclaude and litellm all the time")
// What is real in these tests, by name: "[live VM]" runs the real VM script (sh, against a git clone) and the
// real ls-tree comparison; "[live git]" runs real git fetch; "[stub X]" runs the real probe function with a stub
// binary X on PATH (its exit status and output are what the check must read); everything else in a test comes
// from recorded probe output (fixtures), parsed by the same code the live probes feed. No test reaches the
// network, the VM, ubox0, GitHub or the vault.
const PIN = (c) => c.repeat(64);
const SHA = (c) => c.repeat(40);
// [live VM] tests expect the proxy process: a stand-in whose command line carries a pattern unique to this test
// process (CI runs other suites' real `src/index.js server` at the same time, and pgrep sees the whole host: on
// 2026-11-24 the shared pattern matched one of those). The `; :` keeps sh from exec'ing sleep, which would drop
// that argument. Started before the files are made, killed after.
const PROC_PATTERN = `tc-scan-test-proxy-${process.pid}`;
const fakeProxy = spawn('sh', ['-c', 'sleep 600; :', PROC_PATTERN], { stdio: 'ignore' });
after(() => fakeProxy.kill());
spawnSync('sleep', ['1.1']);   // the stand-in's start second is before any file the tests write
const git = (cwd, ...a) => {
  const r = spawnSync('git', a, { cwd, encoding: 'utf8', env: { ...BASE_ENV, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
function scanRepo({ lock = true } = {}) { // a fork with origin/master and upstream/master refs, and a VM clone of it
  const d = fresh();
  const tc = join(d, 'tc');
  mkdirSync(join(tc, 'src'), { recursive: true }); mkdirSync(join(tc, 'bin'));
  writeFileSync(join(tc, 'package.json'), '{"name":"t","devDependencies":{"eslint":"^9.0.0"}}\n');
  if (lock) writeFileSync(join(tc, 'package-lock.json'), '{"name":"t","lockfileVersion":3,"packages":{},"marker":"master-lock"}\n');
  writeFileSync(join(tc, 'src', 'index.js'), 'console.log(1)\n');
  writeFileSync(join(tc, 'bin', 'tc'), '#!/bin/sh\n'); chmodSync(join(tc, 'bin', 'tc'), 0o755);
  writeFileSync(join(tc, '.gitignore'), 'scratch/\n');
  writeFileSync(join(tc, 'README.md'), 'r\n');
  git(d, 'init', '-q', tc); git(tc, 'add', '.'); git(tc, 'commit', '-qm', 'one');
  const sha = git(tc, 'rev-parse', 'HEAD');
  git(tc, 'update-ref', 'refs/remotes/origin/master', sha);
  git(tc, 'update-ref', 'refs/remotes/upstream/master', sha);
  const vm = join(d, 'vm');
  git(d, 'clone', '-q', tc, vm);
  // the VM's files predate the running proxy (the stand-in above), as a deployed checkout does
  spawnSync('find', [vm, '-path', join(vm, '.git'), '-prune', '-o', '-exec', 'touch', '-h', '-d', '@1000000000', '{}', '+']);
  return { d, tc, vm, sha };
}
function stubs(dir, scripts) { // name -> shell body; returns a PATH with the stubs first
  const b = join(dir, 'stubs'); mkdirSync(b, { recursive: true });
  for (const [name, body] of Object.entries(scripts)) { writeFileSync(join(b, name), `#!/bin/sh\n${body}\n`); chmodSync(join(b, name), 0o755); }
  return `${b}:${process.env.PATH}`;
}
const AUDIT = (v = {}, rc = 1, vulns = {}) => `${JSON.stringify({ metadata: { vulnerabilities: { critical: 0, high: 0, moderate: 0, low: 1, total: 1, ...v } }, vulnerabilities: vulns })}\n#RC ${rc}\n`;
const COMPOSE = `services:\n  db: # the gateway's database\n    image: postgres@sha256:${PIN('b')}\n  litellm:\n    image: ghcr.io/berriai/litellm-non_root@sha256:${PIN('a')} # v1.106.9\nnetworks:\n  internal: {internal: true}\n`;
const DOCKER = `/forge-litellm-1 litellm sha256:${PIN('9')} ghcr.io/berriai/litellm-non_root@sha256:${PIN('a')}\n/forge-db-1 db sha256:${PIN('8')} postgres@sha256:${PIN('b')}\n`;
function scanFixtures(over = {}) {
  const fx = fresh();
  const files = {
    'fetch.txt': 'teamclaude 0\nupstream 0\nforge-gateway 0\n',
    'gitleaks-teamclaude.json': '[]\n#RC 0\n',
    'gitleaks-forge-gateway.json': '[]\n#RC 0\n',
    'audit.json': AUDIT(),
    'compose.yaml': COMPOSE,
    'osv.json': '{}\n#RC 0\n',
    'upstream.txt': `${SHA('1')}\n${SHA('2')}\n`,
    'prs-teamclaude.txt': '5\tsrc/server.js\n',
    'prs-forge-gateway.txt': '',
    'upstream-prs.txt': '',
    'docker.txt': DOCKER,
    ...over,
  };
  for (const [k, v] of Object.entries(files)) if (v !== null) writeFileSync(join(fx, k), v);
  return fx;
}
function scan(fx, { repo = scanRepo(), state = fresh(), flowFails = false, flowAsServer = false, env = {} } = {}) {
  const rows = join(state, 'rows.txt');
  const flow = join(state, 'flow.sh');
  // flowAsServer: the Flow server's own refusal of a line over 300 characters (plan.realm.watch flow.py LINE_MAX), its
  // message on stderr and exit 22 as flow prints it; anything shorter is filed
  const asServer = `#!/bin/bash\nn=\${#1}\nif [ "$n" -gt 300 ]; then echo "flow: what is $n characters, over 300: one line, the rest goes in the PR or the card" >&2; exit 22; fi\nprintf '%s\\n' "$1" >> '${rows}'\n`;
  writeFileSync(flow, flowFails ? '#!/bin/sh\nexit 1\n' : flowAsServer ? asServer : `#!/bin/sh\nprintf '%s\\n' "$1" >> '${rows}'\n`);
  chmodSync(flow, 0o755);
  const tmpdir = join(state, 'tmp'); mkdirSync(tmpdir, { recursive: true });   // the check's own TMPDIR: a leak shows
  const r = run('security-scan.sh', { TMPDIR: tmpdir, CHECK_STATE_DIR: state, CHECK_SCAN_FIXTURES: fx, CHECK_SCAN_FLOW: flow, CHECK_SCAN_TC_REPO: repo.tc,
    CHECK_SCAN_FG_REPO: repo.tc, CHECK_SCAN_VM_RUN: 'sh -s --', CHECK_SCAN_VM_DIR: repo.vm, CHECK_SCAN_VM_PROC: PROC_PATTERN, CHECK_SCAN_FETCH_RETRY_S: '0', ...env });
  return { ...r, repo, tmpLeft: readdirSync(tmpdir), rows: existsSync(rows) ? readFileSync(rows, 'utf8').trim().split('\n').filter(Boolean) : [] };
}

test('security-scan: a run removes its own temp dir, on a clean day and when a row is filed', () => {
  // 2026-12-14: lib.sh's check_emit had a `local tmp`, so the EXIT trap removed that instead of this check's dir.
  const clean = scan(scanFixtures());
  assert.match(clean.line, LINE);
  assert.deepEqual(clean.tmpLeft, [], 'a clean run left its temp dir behind');
  const leak = JSON.stringify([{ RuleID: 'generic-api-key', File: 'src/x.js', StartLine: 3, Commit: SHA('d'), Fingerprint: `${SHA('d')}:src/x.js:generic-api-key:3`, Secret: 'REDACTED', Match: 'k = REDACTED' }]);
  const fx = scanFixtures({ 'gitleaks-teamclaude.json': `${leak}\n#RC 1\n` });
  const flagged = scan(fx);
  assert.match(flagged.line, LINE);
  assert.deepEqual(flagged.tmpLeft, [], 'a run that filed a row left its temp dir behind');
});

test('security-scan [live VM]: a clean day is ok, every tracked file (dotfiles too) equals the merged tree, the baseline recorded at the end, no row', () => {
  const r = scan(scanFixtures());
  assert.equal(r.status, 0);
  assert.match(r.line, LINE);
  assert.match(r.line, /^CHECK security-scan ok · teamclaude gitleaks 0; forge-gateway gitleaks 0; npm audit 0 critical 0 high 0 moderate 1 low \(fail at high\+, warn at moderate\+\); litellm 1\.106\.9 OSV 0; upstream 2 commits not in the fork; VM [0-9a-f]{7}( \S+)? proxy running, files = merged tree \(6 files\); forge services \(db litellm\): each running its pin; upstream baseline recorded; rows filed 0, at \d\d:\d\d · /, r.line);
  assert.deepEqual(r.rows, []);
});

test('security-scan [live git]: a failed fetch warns, names the stale refs, and files a row', () => {
  const repo = scanRepo();
  git(repo.tc, 'remote', 'add', 'origin', join(repo.d, 'gone'));
  git(repo.tc, 'remote', 'add', 'upstream', join(repo.d, 'gone'));
  const r = scan(scanFixtures({ 'fetch.txt': null }), { repo });
  // each remote names its exit status and git's own reason (row 29bba0ff: the 12-04 boot run said only "failed")
  assert.match(r.line, /^CHECK security-scan warn · fetch failed: teamclaude upstream forge-gateway, tried twice 0 s apart \(teamclaude exit 128: fatal: does not appear to be a git repository \| upstream exit 128: fatal: does not appear to be a git repository \| forge-gateway exit 128: fatal: does not appear to be a git repository\), compared against the last fetched refs; /, r.line);
  assert.match(r.rows[0], /^security-scan could not see: fetch failed: teamclaude upstream forge-gateway/);
  assert.match(r.line, /upstream baseline not recorded: the run was incomplete/, 'a blind run never writes the first baseline');
});

const REAL_GIT = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
// a git whose fetch of each remote fails the first N times (then runs the real git), logging every fetch it saw
function flakyGit(dir, { fails = 1, err = 'fatal: unable to access : Could not resolve host: github.com', rc = 128 } = {}) {
  const log = join(dir, 'fetches.log');
  const PATH = stubs(dir, { git: `case "$*" in *" fetch "*) eval "r=\\"\\$2 \\$\${#}\\""; echo "$r" >> '${log}'
  n=$(grep -cx "$r" '${log}'); if [ "$n" -le ${fails} ]; then printf '%s\\n' "${err}" >&2; exit ${rc}; fi ;; esac
exec '${REAL_GIT}' "$@"` });
  return { PATH, fetches: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []) };
}

test('security-scan [stub git]: a fetch that fails once and passes on the retry is clean: no warn, no row, each failed remote tried twice', () => {
  const repo = scanRepo();
  const fx = fresh(); git(fx, 'init', '-q', '--bare', 'r.git');
  const bare = join(fx, 'r.git');
  git(repo.tc, 'push', '-q', bare, 'HEAD:refs/heads/master');
  git(repo.tc, 'remote', 'add', 'origin', bare); git(repo.tc, 'remote', 'add', 'upstream', bare);
  const fg = join(fx, 'fg'); git(fx, 'clone', '-q', bare, fg);   // forge-gateway: its own checkout of the same remote
  const g = flakyGit(fresh());
  const r = scan(scanFixtures({ 'fetch.txt': null }), { repo, env: { PATH: g.PATH, CHECK_SCAN_FG_REPO: fg } });
  assert.doesNotMatch(r.line, /fetch failed/, r.line);
  assert.deepEqual(r.rows, []);
  const seen = g.fetches();
  assert.deepEqual([...new Set(seen)].sort(), [`${fg} origin`, `${repo.tc} origin`, `${repo.tc} upstream`].sort());
  for (const k of new Set(seen)) assert.equal(seen.filter((x) => x === k).length, 2, `${k}: fetched, failed, fetched again`);
});

test('security-scan [stub git]: a reason never carries an address; a timeout says so; a missing result is named', () => {
  const repo = scanRepo();
  let g = flakyGit(fresh(), { fails: 9, err: "fatal: unable to access 'https://user:hunter2@github.com/x.git/': Could not resolve host: github.com" });
  let r = scan(scanFixtures({ 'fetch.txt': null }), { repo, env: { PATH: g.PATH } });
  assert.match(r.line, /teamclaude exit 128: fatal: unable to access : Could not resolve host: github\.com/, r.line);
  assert.doesNotMatch(r.line + r.rows.join('\n'), /hunter2|user:|https:/, 'no URL or userinfo reaches the line or the row');
  g = flakyGit(fresh(), { fails: 9, err: 'error: https://tok3n@example.invalid/y.git failed' });
  r = scan(scanFixtures({ 'fetch.txt': null }), { repo, env: { PATH: g.PATH } });
  assert.match(r.line, /teamclaude exit 128: error: failed/, r.line);
  assert.doesNotMatch(r.line, /tok3n|example\.invalid/);
  g = flakyGit(fresh(), { fails: 9, err: '', rc: 124 });
  r = scan(scanFixtures({ 'fetch.txt': null }), { repo, env: { PATH: g.PATH } });
  assert.match(r.line, /\(teamclaude timed out \(120 s\) \| upstream timed out \(120 s\) \| forge-gateway timed out \(120 s\)\), compared/, r.line);
  r = scan(scanFixtures({ 'fetch.txt': 'teamclaude 0\nupstream 0\n' }), { repo });
  assert.match(r.line, /fetch failed: forge-gateway, tried twice 0 s apart \(forge-gateway no result\), compared/, r.line);
});

test('security-scan [stub git]: the retry waits CHECK_SCAN_FETCH_RETRY_S before the second try', () => {
  const repo = scanRepo();
  const g = flakyGit(fresh(), { fails: 9 });
  const t0 = Date.now();
  const r = scan(scanFixtures({ 'fetch.txt': null }), { repo, env: { PATH: g.PATH, CHECK_SCAN_FETCH_RETRY_S: '2' } });
  assert.ok(Date.now() - t0 >= 2000, 'the retry did not wait');
  assert.match(r.line, /tried twice 2 s apart/, r.line);
  assert.equal(g.fetches().length, 6, 'three remotes, each tried twice, one wait for all of them');
});

test('security-scan: a blind probe files one row while it stays blind, and a new one after it has seen again', () => {
  const repo = scanRepo(); const state = fresh();
  const blindFx = scanFixtures({ 'osv.json': 'oops\n#RC 0\n' });
  assert.equal(scan(blindFx, { repo, state }).rows.length, 1);
  assert.equal(scan(blindFx, { repo, state }).rows.length, 1, 'still blind: no second row');
  scan(scanFixtures(), { repo, state });
  const again = scan(blindFx, { repo, state });
  assert.equal(again.rows.length, 2, 'blind again after seeing: a new row');
  assert.match(again.rows[1], /^security-scan could not see: litellm 1\.106\.9 OSV could not be read/);
});

test('security-scan: a leak fails and becomes one row, never twice; values never reach the line', () => {
  const leak = JSON.stringify([{ RuleID: 'generic-api-key', File: 'src/x.js', StartLine: 3, Commit: SHA('d'), Fingerprint: `${SHA('d')}:src/x.js:generic-api-key:3`, Secret: 'REDACTED', Match: 'k = REDACTED' }]);
  const repo = scanRepo(); const state = fresh();
  const fx = scanFixtures({ 'gitleaks-teamclaude.json': `${leak}\n#RC 1\n` });
  const r = scan(fx, { repo, state });
  assert.match(r.line, /^CHECK security-scan fail · teamclaude gitleaks 1: generic-api-key src\/x\.js; /);
  assert.equal(r.rows.length, 1);
  assert.match(r.rows[0], /gitleaks found generic-api-key at src\/x\.js:3 \(ddddddd\) in teamclaude main history/);
  assert.equal(scan(fx, { repo, state }).rows.length, 1, 'the second run files nothing new');
  assert.doesNotMatch(r.line, /REDACTED|k = /);
});

test('security-scan [stub gitleaks]: gitleaks that cannot scan fails with a row: an error exit, malformed output, status and report disagreeing', () => {
  let r = scan(scanFixtures({ 'gitleaks-teamclaude.json': null }), { env: { PATH: stubs(fresh(), { gitleaks: 'exit 2' }) } });
  assert.match(r.line, /^CHECK security-scan fail · teamclaude gitleaks could not scan \(exit 2\); /, r.line);
  assert.match(r.rows[0], /could not see: teamclaude gitleaks could not scan/);
  r = scan(scanFixtures({ 'gitleaks-teamclaude.json': 'oops\n#RC 0\n' }));
  assert.match(r.line, /^CHECK security-scan fail · teamclaude gitleaks could not scan \(exit 0\)/);
  r = scan(scanFixtures({ 'gitleaks-forge-gateway.json': '[]\n#RC 1\n' }));
  assert.match(r.line, /^CHECK security-scan fail · .*forge-gateway gitleaks could not scan \(exit 1\)/);
});

test('security-scan [stub npm]: npm audit high fails, moderate warns, counts without names still file; an error exit, a disagreement or malformed JSON fails with a row', () => {
  let r = scan(scanFixtures({ 'audit.json': AUDIT({ high: 1, total: 1, low: 0 }, 1, { eslint: { severity: 'high' } }) }));
  assert.match(r.line, /^CHECK security-scan fail · .*npm audit 0 critical 1 high 0 moderate 0 low \(eslint\(high\)\) \(fail at high\+, warn at moderate\+\)/);
  assert.match(r.rows.join('\n'), /npm audit flags eslint\(high\)/);
  r = scan(scanFixtures({ 'audit.json': AUDIT({ moderate: 1, total: 1, low: 0 }) }));
  assert.match(r.line, /^CHECK security-scan warn · .*0 high 1 moderate/);
  assert.match(r.rows[0], /npm audit counts 0 critical 0 high 1 moderate 0 low .* packages unnamed/);
  r = scan(scanFixtures({ 'audit.json': '{"metadata":{}}\n#RC 0\n' }));
  assert.match(r.line, /^CHECK security-scan fail · .*npm audit could not be read \(exit 0\)/, 'no counts is not zero counts');
  assert.match(r.rows[0], /could not see: npm audit could not be read/);
  assert.match(scan(scanFixtures({ 'audit.json': AUDIT({ low: 0, total: 0 }, 1) })).line, /npm audit could not be read \(exit 1\)/, 'exit 1 with no advisory disagrees');
  r = scan(scanFixtures({ 'audit.json': null }), { env: { PATH: stubs(fresh(), { npm: '[ "$1" = install ] && exit 0; echo "npm ERR! network"; exit 7' }) } });
  // a blind audit's line names the thresholds too: the same shape on every path (the lead's ruling on PR 107)
  assert.match(r.line, /^CHECK security-scan fail · .*npm audit could not be read \(exit 7\) \(fail at high\+, warn at moderate\+\)/, r.line);
  r = scan(scanFixtures({ 'audit.json': null }), { repo: scanRepo({ lock: false }), env: { PATH: stubs(fresh(), { npm: 'exit 1' }) } });
  assert.match(r.line, /npm audit could not be read \(exit no-lockfile\) \(fail at high\+, warn at moderate\+\)/, r.line);
});

test('security-scan [stub npm]: npm audit reads master\'s committed package-lock.json, not the working tree\'s, and resolves nothing', () => {
  // the working tree's lockfile differs from the committed one; the stub refuses any npm verb but audit, and
  // answers only when the lockfile it is handed is master's and the audit runs with --package-lock-only and
  // --ignore-scripts (the lead's ruling on PR 107: belt and braces)
  const repo = scanRepo();
  writeFileSync(join(repo.tc, 'package-lock.json'), '{"name":"t","lockfileVersion":3,"packages":{},"marker":"worktree-lock"}\n');
  const npm = '[ "$1" = audit ] || { echo "npm $1: resolved"; exit 9; }; grep -q master-lock package-lock.json || exit 8; '
    + 'case " $* " in *" --package-lock-only "*) ;; *) exit 6 ;; esac; case " $* " in *" --ignore-scripts "*) ;; *) exit 5 ;; esac; '
    + `printf '%s' '{"metadata":{"vulnerabilities":{"critical":0,"high":0,"moderate":0,"low":0,"total":0}}}'`;
  const r = scan(scanFixtures({ 'audit.json': null }), { repo, env: { PATH: stubs(fresh(), { npm }) } });
  assert.match(r.line, /^CHECK security-scan ok · .*npm audit 0 critical 0 high 0 moderate 0 low \(fail at high\+, warn at moderate\+\);/, r.line);
});

test('security-scan [stub npm]: npm audit cut off by its timeout (exit 124) is asked ONCE more; a second timeout is still blind', () => {
  // 2026-12-19 06:43: the registry call hung past the 120 s timeout once (exit 124) and the whole CHECK read fail;
  // run again by hand a minute later it answered in about 1 s. A timeout is retried once; any other exit is not.
  const clean = `printf '%s' '{"metadata":{"vulnerabilities":{"critical":0,"high":0,"moderate":0,"low":0,"total":0}}}'`;
  const run = (body) => { // body may use N, the absolute path of the stub's call log (one line per audit call)
    const n = join(fresh(), 'calls');
    const npm = `[ "$1" = audit ] || exit 9; N='${n}'; echo x >> "$N"; ${body}`;
    const r = scan(scanFixtures({ 'audit.json': null }), { env: { PATH: stubs(fresh(), { npm }) } });
    let calls = 0; try { calls = readFileSync(n, 'utf8').split('\n').filter(Boolean).length; } catch { /* never called */ }
    return { r, calls };
  };
  let { r, calls } = run(`[ "$(wc -l < "$N")" -gt 1 ] && { ${clean}; exit 0; }; exit 124`);
  assert.equal(calls, 2, 'one timeout, then one more ask');
  assert.match(r.line, /^CHECK security-scan ok · .*npm audit 0 critical 0 high 0 moderate 0 low \(fail at high\+, warn at moderate\+\);/, r.line);
  ({ r, calls } = run('exit 124'));
  assert.equal(calls, 2, 'two timeouts: asked twice, never a third time');
  assert.match(r.line, /^CHECK security-scan fail · .*npm audit could not be read \(exit 124\)/, r.line);
  ({ r, calls } = run('echo "npm ERR! network"; exit 7'));
  assert.equal(calls, 1, 'any other exit is not retried');
  assert.match(r.line, /npm audit could not be read \(exit 7\)/, r.line);
});

test('security-scan [stub npm]: the audit thresholds are settings the line names; an advisory at a threshold warns or fails; a bad threshold is blind', () => {
  const lowOnly = AUDIT({ low: 1, total: 1 }, 1);
  let r = scan(scanFixtures({ 'audit.json': lowOnly }));
  assert.match(r.line, /^CHECK security-scan ok · .*npm audit 0 critical 0 high 0 moderate 1 low \(fail at high\+, warn at moderate\+\);/, 'below both defaults: counted only');
  r = scan(scanFixtures({ 'audit.json': lowOnly }), { env: { CHECK_SCAN_AUDIT_WARN: 'low' } });
  assert.match(r.line, /^CHECK security-scan warn · .*npm audit 0 critical 0 high 0 moderate 1 low \(fail at high\+, warn at low\+\);/, r.line);
  assert.match(r.rows.join('\n'), /npm audit counts 0 critical 0 high 0 moderate 1 low .* packages unnamed/);
  r = scan(scanFixtures({ 'audit.json': AUDIT({ moderate: 1, total: 1, low: 0 }, 1, { undici: { severity: 'moderate' } }) }), { env: { CHECK_SCAN_AUDIT_FAIL: 'moderate' } });
  assert.match(r.line, /^CHECK security-scan fail · .*npm audit 0 critical 0 high 1 moderate 0 low \(undici\(moderate\)\) \(fail at moderate\+, warn at moderate\+\);/, r.line);
  r = scan(scanFixtures({ 'audit.json': AUDIT({ critical: 1, total: 1, low: 0 }) }));
  assert.match(r.line, /^CHECK security-scan fail · .*npm audit 1 critical 0 high/, 'critical is above the default fail threshold');
  for (const env of [{ CHECK_SCAN_AUDIT_FAIL: 'severe' }, { CHECK_SCAN_AUDIT_WARN: 'critical' }]) {
    r = scan(scanFixtures(), { env });
    assert.match(r.line, /^CHECK security-scan fail · .*npm audit thresholds unreadable/, `${JSON.stringify(env)}: ${r.line}`);
  }
});

test('security-scan [stub curl]: any OSV advisory fails with its severity; {} (OSV\'s no-advisory answer) is zero; null, malformed or unreachable fails with a row', () => {
  let r = scan(scanFixtures({ 'osv.json': `${JSON.stringify({ vulns: [{ id: 'GHSA-aaaa-bbbb-cccc', severity: [{ type: 'CVSS_V3', score: 'CVSS:3.1/AV:N' }] }, { id: 'PYSEC-1', database_specific: { severity: 'LOW' } }] })}\n#RC 0\n` }));
  assert.match(r.line, /^CHECK security-scan fail · .*litellm 1\.106\.9 OSV: GHSA-aaaa-bbbb-cccc=CVSS:3\.1\/AV:N PYSEC-1=LOW; /, 'a LOW advisory still fails: nothing is under-classified');
  assert.equal(r.rows.length, 2);
  assert.match(scan(scanFixtures({ 'osv.json': '{"vulns":[]}\n#RC 0\n' })).line, /litellm 1\.106\.9 OSV 0; /);
  r = scan(scanFixtures({ 'osv.json': null }), { env: { PATH: stubs(fresh(), { curl: 'exit 6' }) } });
  assert.match(r.line, /^CHECK security-scan fail · .*litellm 1\.106\.9 OSV could not be read \(exit 6\)/, r.line);
  for (const bad of ['{"vulns":null}\n#RC 0\n', '\n#RC 0\n', 'not json\n#RC 0\n', '{"vulns":"x"}\n#RC 0\n', '[]\n#RC 0\n',
    '{"vulns":[{"summary":"no id"}]}\n#RC 0\n', '{"vulns":[{"id":""}]}\n#RC 0\n', '{"vulns":[{"id":5}]}\n#RC 0\n', '{"vulns":["GHSA-x"]}\n#RC 0\n']) {
    const b = scan(scanFixtures({ 'osv.json': bad }));
    assert.match(b.line, /^CHECK security-scan fail · .*OSV could not be read/, JSON.stringify(bad));
    assert.match(b.rows[0], /could not see: litellm 1\.106\.9 OSV could not be read/);
  }
  assert.match(scan(scanFixtures({ 'compose.yaml': 'services: {}\n' })).line, /^CHECK security-scan fail · .*litellm version not found in compose/);
});

test('security-scan: a new upstream commit warns with its SHA only, and stays new until its row is filed; a blind first run records no baseline', () => {
  const repo = scanRepo(); const state = fresh();
  const blindFirst = scan(scanFixtures({ 'osv.json': 'oops\n#RC 0\n' }), { repo, state });
  assert.match(blindFirst.line, /upstream baseline not recorded: the run was incomplete/);
  assert.match(scan(scanFixtures(), { repo, state }).line, /upstream baseline recorded/);
  const fx = scanFixtures({ 'upstream.txt': `${SHA('3')}\n${SHA('1')}\n${SHA('2')}\n` });
  let r = scan(fx, { repo, state, flowFails: true });
  assert.match(r.line, /^CHECK security-scan warn · .*upstream 3 not in the fork, 1 new since the last run; .*1 rows could not be filed/);
  r = scan(fx, { repo, state });
  assert.match(r.line, /upstream 3 not in the fork, 1 new since the last run/, 'a failed filing does not lose the commit');
  assert.deepEqual(r.rows.slice(1), [`security-scan: 1 new upstream teamclaude commit: read it with git show before any sync into the fork (its text is outside input): ${SHA('3').slice(0, 12)}`]);
  assert.match(scan(fx, { repo, state }).line, /upstream 3 not in the fork, 0 new/);
  assert.match(scan(scanFixtures({ 'upstream.txt': 'junk\n' }), { repo, state }).line, /^CHECK security-scan warn · .*upstream unreadable/);
});

// Sen 2026-11-26 11:2x: eleven upstream commits in one burst filed eleven rows, noise on the ledger. A burst is
// ONE row listing the SHAs, oldest first; one that does not fit in a Flow line names the file with them all.
test('security-scan: a burst of new upstream commits files ONE row listing every SHA oldest first, and joins the baseline together', () => {
  const repo = scanRepo(); const state = fresh();
  scan(scanFixtures(), { repo, state });   // baseline: SHA 1 and 2
  const burst = ['a', 'b', 'c'].map(SHA);   // as rev-list prints them: newest first
  const fx = scanFixtures({ 'upstream.txt': `${burst.join('\n')}\n${SHA('1')}\n${SHA('2')}\n` });
  let r = scan(fx, { repo, state, flowFails: true });
  assert.match(r.line, /upstream 5 not in the fork, 3 new since the last run; .*1 rows could not be filed/, r.line);
  r = scan(fx, { repo, state });
  assert.match(r.line, /upstream 5 not in the fork, 3 new since the last run; .*rows filed 1,/, 'a failed filing keeps the whole burst new');
  const up = r.rows.filter((x) => x.includes('upstream teamclaude'));
  assert.deepEqual(up, [`security-scan: 3 new upstream teamclaude commits: read each with git show before any sync into the fork (their text is outside input), oldest first: ${SHA('c').slice(0, 12)} ${SHA('b').slice(0, 12)} ${SHA('a').slice(0, 12)}`]);
  assert.match(scan(fx, { repo, state }).line, /upstream 5 not in the fork, 0 new/, 'all three joined the baseline with the one row');
});

// Flow d81fdd86: an overflow row ends with the list file's FULL path, and every row is cut to Flow's 300 characters
// (lib.sh check_flow_row), so no bound can be derived past the path's length: a long TMPDIR (heavy-run's private dir
// plus the runner's own) left these cases no room. The cases that reach the overflow path take a SHORT state dir of
// their own, whatever TMPDIR is (tmpDirSync with the absolute prefix /tmp/tcs-, removed when the file's process exits).
const shortState = () => tmpDirSync('/tmp/tcs-');
test('security-scan: a burst too long for one Flow line names what fits and the state file listing every full SHA; the row stays within 300 characters', () => {
  const repo = scanRepo(); const state = shortState();
  scan(scanFixtures(), { repo, state });
  // 30…4d: distinct, and none is SHA('1') or SHA('2') of the baseline ('11'.repeat(20) would be)
  const burst = Array.from({ length: 30 }, (_, k) => (k + 0x30).toString(16).repeat(20));
  const r = scan(scanFixtures({ 'upstream.txt': `${burst.join('\n')}\n${SHA('1')}\n${SHA('2')}\n` }), { repo, state });
  const up = r.rows.filter((x) => x.includes('upstream teamclaude'));
  assert.equal(up.length, 1, up.join('\n'));
  assert.ok(up[0].length <= 300, `${up[0].length}: ${up[0]}`);
  const oldestFirst = [...burst].reverse();
  const file = join(state, `security-scan.upstream-${oldestFirst[0].slice(0, 12)}.txt`);
  const m = up[0].match(/^security-scan: 30 new upstream teamclaude commits: .*oldest first:((?: [0-9a-f]{12})+) \+(\d+) more; all 30 in (\S+)$/);
  assert.ok(m, up[0]);
  const listed = m[1].trim().split(' ');
  assert.deepEqual(listed, oldestFirst.slice(0, listed.length).map((s) => s.slice(0, 12)), 'the first ones, oldest first');
  assert.equal(listed.length + Number(m[2]), 30);
  assert.equal(m[3], file);
  assert.deepEqual(readFileSync(file, 'utf8').trim().split('\n'), oldestFirst, 'the file lists all thirty, full SHAs');
  assert.match(scan(scanFixtures({ 'upstream.txt': `${burst.join('\n')}\n${SHA('1')}\n${SHA('2')}\n` }), { repo, state }).line, /upstream 32 not in the fork, 0 new/);
});

// xreview #105 round 1 (comment 7201447616), point 3: the bound at its edge. A list that fits exactly is the
// plain row; one character less takes the overflow path, and that row is within the bound with its suffix.
const BURST_LEAD = (n) => `security-scan: ${n} new upstream teamclaude commits: read each with git show before any sync into the fork (their text is outside input), oldest first:`;
// Ten commits, so that one character under the exact length (under Flow's 300) still leaves room for the overflow
// suffix, the list file's full path in the short state dir, and two listed SHAs. Each SHA is two hex digits (0x30 up)
// repeated, so none is SHA 1 or 2 of the baseline ('1' or '2' repeated).
const burstFor = (state) => {
  const n = 10;
  const oldestFirst = Array.from({ length: n }, (_, k) => (k + 0x30).toString(16).repeat(20));
  const file = join(state, `security-scan.upstream-${oldestFirst[0].slice(0, 12)}.txt`);
  const exact = `${BURST_LEAD(n)} ${oldestFirst.map((x) => x.slice(0, 12)).join(' ')}`;
  const overflow = `${BURST_LEAD(n)} ${oldestFirst.slice(0, 2).map((x) => x.slice(0, 12)).join(' ')} +${n - 2} more; all ${n} in ${file}`;
  assert.ok(overflow.length <= exact.length - 1, `the state dir leaves the overflow row no room (${overflow.length} > ${exact.length - 1}): ${state}`);
  const newestFirst = [...oldestFirst].reverse();   // as rev-list prints them
  return { n, oldestFirst, exact, file, fx: () => scanFixtures({ 'upstream.txt': `${newestFirst.join('\n')}\n${SHA('1')}\n${SHA('2')}\n` }) };
};
const upRows = (r) => r.rows.filter((x) => x.includes('upstream teamclaude'));
const isList = (f) => /^security-scan\.upstream-[0-9a-f]{12}\.txt$/.test(f);
const isTemp = (f) => f.startsWith('.security-scan.upstream.');
function baselined(state = shortState()) { const repo = scanRepo(); scan(scanFixtures(), { repo, state }); return { repo, state, b: burstFor(state) }; }

test('security-scan: a burst row that fits the bound exactly lists every SHA and writes no file', () => {
  const { repo, state, b } = baselined();
  const r = scan(b.fx(), { repo, state, env: { CHECK_SCAN_ROW_MAX: String(b.exact.length) } });
  assert.deepEqual(upRows(r), [b.exact]);
  assert.ok(!readdirSync(state).some(isList), readdirSync(state).join(' '));
});

test('security-scan: one character over takes the overflow path: the COMPLETE row, suffix included, is within the bound, and the file holds every SHA', () => {
  const { repo, state, b } = baselined();
  const max = b.exact.length - 1;
  const r = scan(b.fx(), { repo, state, env: { CHECK_SCAN_ROW_MAX: String(max) } });
  const [row] = upRows(r);
  assert.ok(row && row.length <= max, `${row?.length} > ${max}: ${row} · ${r.line}`);
  const m = row.match(new RegExp(`^(.*?:)((?: [0-9a-f]{12})*) \\+(\\d+) more; all ${b.n} in (\\S+)$`));
  assert.ok(m, row);
  assert.equal(m[1], BURST_LEAD(b.n));
  const listed = m[2].trim().split(' ').filter(Boolean);
  assert.ok(listed.length >= 2, `at least two SHAs listed: ${row}`);
  assert.deepEqual(listed, b.oldestFirst.slice(0, listed.length).map((s) => s.slice(0, 12)));
  assert.equal(listed.length + Number(m[3]), b.n);
  assert.equal(m[4], b.file);
  assert.deepEqual(readFileSync(b.file, 'utf8').trim().split('\n'), b.oldestFirst);
  assert.ok(!readdirSync(state).some(isTemp), 'no temp file left behind');
});

test('security-scan: an overflow burst whose order fails stays new, and the next run files its one row', () => {
  const { repo, state, b } = baselined();
  const env = { CHECK_SCAN_ROW_MAX: String(b.exact.length - 1) };
  // the lead's ruling on #105 (comment 7201633846): a failed order leaves the baseline byte for byte as it was
  const seen = join(state, 'security-scan.upstream-seen');
  const before = readFileSync(seen);
  let r = scan(b.fx(), { repo, state, env, flowFails: true });
  assert.match(r.line, new RegExp(`upstream ${b.n + 2} not in the fork, ${b.n} new since the last run; .*1 rows could not be filed`), r.line);
  assert.ok(readFileSync(seen).equals(before), `the baseline changed on a failed order:\n${readFileSync(seen, 'utf8')}`);
  r = scan(b.fx(), { repo, state, env });
  assert.match(r.line, new RegExp(`${b.n} new since the last run; .*rows filed 1,`), r.line);
  assert.equal(upRows(r).length, 1);
  assert.match(scan(b.fx(), { repo, state, env }).line, new RegExp(`upstream ${b.n + 2} not in the fork, 0 new`));
});

test('security-scan: when the SHA list cannot be written (or not even "+N more" fits) there is no row and the burst stays new', () => {
  const { repo, state, b } = baselined();
  const env = { CHECK_SCAN_ROW_MAX: String(b.exact.length - 1) };
  const file = b.file;
  mkdirSync(file);   // the rename onto the list's path fails
  let r = scan(b.fx(), { repo, state, env });
  assert.match(r.line, new RegExp(`^CHECK security-scan warn · .*${b.n} new since the last run; upstream: the row for the ${b.n} new commits could not be built \\(.*\\): no row, they stay new`), r.line);
  assert.deepEqual(upRows(r), []);
  assert.ok(!readdirSync(state).some(isTemp), 'the temp file is removed');
  rmSync(file, { recursive: true });
  // with the list's path free again, a bound shorter than the lead itself: the bound alone refuses the row
  r = scan(b.fx(), { repo, state, env: { CHECK_SCAN_ROW_MAX: '100' } });
  assert.match(r.line, /could not be built/, r.line);
  assert.deepEqual(upRows(r), []);
  assert.ok(!readdirSync(state).some(isList), 'no list written for a row that is not filed');
  r = scan(b.fx(), { repo, state, env });
  assert.equal(upRows(r).length, 1, 'the burst was never lost');
});

test('security-scan: open PRs that change dependencies, are truncated, bring upstream in, or cannot be read warn, each with a row', () => {
  const r = scan(scanFixtures({ 'prs-teamclaude.txt': '7\tpackage.json\n7\tsrc/a.js\n8\t(truncated)\n', 'prs-forge-gateway.txt': 'ERR\n9\tdeploy/compose.yaml\n', 'upstream-prs.txt': '11\n' }));
  assert.match(r.line, /^CHECK security-scan warn · .*teamclaude dependency PRs open: #7 #8; forge-gateway open PRs unreadable; forge-gateway dependency PRs open: #9; teamclaude PR #11 brings upstream commits; /, r.line);
  assert.equal(r.rows.length, 5, r.rows.join('\n'));
  assert.match(scan(scanFixtures({ 'upstream-prs.txt': 'ERR\n' })).line, /^CHECK security-scan warn · .*teamclaude upstream-PR check unreadable/);
});

test('security-scan: a compose.yaml change counts as a dependency PR only when flagged dep or nopatch, or with no flag; go.mod always counts', () => {
  const r = scan(scanFixtures({ 'prs-forge-gateway.txt': '41\tdeploy/compose.yaml\tdep\n42\tdeploy/compose.yaml\tnodep\n42\tdeploy/edge/nginx.conf\tnodep\n43\tdeploy/compose.yaml\tnopatch\n44\tdeploy/compose.yaml\n45\tgo.mod\tnodep\n46\tdeploy/compose.yaml\tNODEP\n' }));
  assert.match(r.line, /forge-gateway dependency PRs open: #41 #43 #44 #45 #46; /, r.line);
  assert.equal(r.rows.filter((x) => / PR 42 /.test(x)).length, 0, r.rows.join('\n'));
  const quiet = scan(scanFixtures({ 'prs-forge-gateway.txt': '42\tdeploy/compose.yaml\tnodep\n42\tdeploy/edge/nginx.conf\tnodep\n' }));
  assert.doesNotMatch(quiet.line, /forge-gateway dependency PRs/, quiet.line);
});

test('compose-diff: each change is judged for its own reason; only allowlisted service keys are exempt', () => {
  const d = fresh();
  const B = 'services:\n  edge:\n    image: nginx@sha256:aa\n    ports: ["80:80"]\n    restart: always\nx-n: 1\n';
  const diff = (head, base = B) => {
    writeFileSync(join(d, 'b'), base); writeFileSync(join(d, 'h'), head);
    const r = spawnSync('python3', ['-I', join(CHECKS, 'compose-diff.py'), join(d, 'b'), join(d, 'h')], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const sub = (a, b) => { assert.ok(B.includes(a), a); return B.replace(a, b); };
  assert.equal(diff(B), 'nodep');
  assert.equal(diff(sub('["80:80"]\n    restart: always', '["81:80"]  # c\n    restart: "no"\n    labels: [a=b]\n    healthcheck: {test: [CMD, "true"]}')), 'nodep');
  assert.match(diff(sub('    ports: ["80:80"]', '    ports: ["80:80"], image: nginx:2')), /^dep parse error/);
  assert.equal(diff(sub('  edge:\n    image: nginx@sha256:aa\n    ports: ["80:80"]\n    restart: always', '  edge: {ports: ["80:80"], image: "nginx:2", restart: always}')), 'dep service edge key image changed');
  assert.equal(diff(sub('x-n: 1', 'x-n: &a 1')), 'dep anchor or alias');
  assert.equal(diff(B, sub('x-n: 1', 'x-n: &a 1')), 'dep anchor or alias', 'an anchor in the base counts too');
  assert.equal(diff(sub('x-n: 1', 'x-n: true')), 'dep top-level x-n changed', '1 and true differ');
  assert.equal(diff(sub('x-n: 1', 'x-n: 1.0')), 'dep top-level x-n changed', '1 and 1.0 differ');
  assert.equal(diff(sub('    restart: always\n', '    restart: always\n    build: {dockerfile_inline: "FROM alpine"}\n')), 'dep service edge key build changed');
  assert.equal(diff(sub('    restart: always\n', '    restart: always\n    environment: {A: "1"}\n')), 'dep service edge key environment changed');
  assert.match(diff(sub('    restart: always\n', '    restart: always\n    restart: "no"\n')), /^dep parse error: ConstructorError/, 'a duplicate key');
  assert.equal(diff(`${B}  other: {image: x}\n`.replace('x-n: 1\n  other', 'x-n: 1\nservices2:\n  other')), 'dep top-level services2 changed');
  assert.equal(diff(sub('x-n: 1', '  more:\n    image: x\nx-n: 1')), 'dep a service added or removed');
  assert.equal(diff(`${B}---\nservices: {}\n`), 'dep not one mapping document');
  assert.equal(diff('- a\n'), 'dep not one mapping document');
  assert.equal(diff(sub('x-n: 1', 'x-n: !!python/name:os.system ""')), 'dep tag outside the plain set');
  // round 3 (typed equality): 1, 1.0 and true are one Python key; !!set compares natively. Narrowed at the loader.
  const K = 'services:\n  edge:\n    image: a\n    1: x\n';
  assert.equal(diff(K.replace('1: x', 'true: x'), K), 'dep non-string mapping key', 'a service key 1 -> true');
  assert.equal(diff(K.replace('1: x', '"1": x'), K), 'dep non-string mapping key', 'an int key in the base alone');
  assert.equal(diff(K.replace('    1: x\n', '    ports: {1.0: x}\n'), B), 'dep non-string mapping key', 'even under an allowlisted key');
  assert.equal(diff(sub('x-n: 1', 'x-n: !!set {a, b}')), 'dep tag outside the plain set');
  assert.equal(diff(sub('x-n: 1', 'x-n: !!binary aGVsbG8=')), 'dep tag outside the plain set');
  assert.equal(diff(sub('x-n: 1', 'x-n: !!timestamp 2026-12-01')), 'dep tag outside the plain set');
  assert.equal(diff(sub('x-n: 1', 'x-n: 2026-12-01')), 'dep tag outside the plain set', 'an implicit timestamp too');
  assert.equal(diff(sub('x-n: 1', 'x-n: !!omap [{a: 1}]')), 'dep tag outside the plain set');
  assert.equal(diff(sub('    restart: always\n', '    restart: always\n    <<: {image: evil}\n')), 'dep non-string mapping key', 'an inline merge key (<< is merge-tagged)');
  assert.equal(diff(sub('x-n: 1', 'x-n: !custom 1')), 'dep tag outside the plain set');
  assert.equal(diff(sub('x-n: 1', 'x-n: [a, [b, !!binary aGk=]]')), 'dep tag outside the plain set', 'inside nested sequences');
  assert.equal(diff(sub('    ports: ["80:80"]', '    ports: [{1: x}]')), 'dep non-string mapping key', 'a mapping inside a sequence');
  assert.equal(diff(sub('x-n: 1', 'x-n: !!str 1')), 'dep top-level x-n changed', 'an explicit plain tag is accepted, and typed');
  writeFileSync(join(d, 'h'), Buffer.from([0xff, 0xfe, 0x00]));
  const bad = spawnSync('python3', ['-I', join(CHECKS, 'compose-diff.py'), join(d, 'b'), join(d, 'h')], { encoding: 'utf8' });
  assert.equal(bad.stdout.trim(), 'dep unreadable: UnicodeDecodeError');
  const gone = spawnSync('python3', ['-I', join(CHECKS, 'compose-diff.py'), join(d, 'b'), join(d, 'nope')], { encoding: 'utf8' });
  assert.equal(gone.stdout.trim(), 'dep unreadable: FileNotFoundError');
});

test('security-scan [stub gh]: compose is exempt only when base and head parse and differ only under allowlisted service keys; flow-style tricks, anchors, x-*, build, env, duplicates, bad patches and read errors count', () => {
  const d = fresh(); const api = join(d, 'api'); mkdirSync(api);
  const put = (url, v) => writeFileSync(join(api, url.replace(/[/?&=]/g, '_')), JSON.stringify(v));
  const P = '@@ -1 +1 @@\n-a\n+b'; // the patch only has to pass the patch gates; the files decide
  const BASE = 'services:\n  edge:\n    image: nginx@sha256:aa\n    ports: ["127.0.0.1:8080:80"]\n    restart: always\n  litellm:\n    image: ghcr.io/berriai/litellm-non_root@sha256:aa\n    environment:\n      DISABLE_ADMIN_UI: "True"\nx-note: one\nnetworks:\n  internal: {internal: true}\n';
  const sub = (a, b) => { assert.ok(BASE.includes(a), a); return BASE.replace(a, b); };
  const cases = { // number -> [patch, head file] (base is BASE); head null = contents unreadable
    // exempt: ports and restart changed, labels and a comment added, quoted keys; nginx.conf is not a gated file
    42: [P, sub('    ports: ["127.0.0.1:8080:80"]\n    restart: always\n', '    "ports" : ["127.0.0.1:8081:80"]  # ssh -L only\n    \'restart\': unless-stopped\n    labels: {admin: "ssh"}\n')],
    // counts:
    70: [P, sub('    ports: ["127.0.0.1:8080:80"]\n', '    ports: ["8080:80"], image: nginx:2\n')], // flow-style line: not YAML
    71: [P, sub('  edge:\n    image: nginx@sha256:aa\n    ports: ["127.0.0.1:8080:80"]\n    restart: always\n', '  edge: {ports: ["8080:80"], image: "nginx:2", restart: always}\n')],
    72: [P, sub('nginx@sha256:aa', 'nginx@sha256:bb')],
    73: [P, sub('x-note: one\n', 'x-note: &ref nginx@sha256:aa\n')], // an anchor, even with nothing else changed
    74: [P, sub('x-note: one', 'x-note: two')],
    75: [P, sub('    restart: always\n', '    restart: always\n    build:\n      dockerfile_inline: |\n        # syntax=evil/frontend:1\n        FROM alpine\n')],
    76: [P, sub('"True"', '"False"')],
    77: [P, sub('    restart: always\n', '    restart: always\n    image: nginx@sha256:bb\n')], // duplicate key
    78: [P, `${BASE.replace('x-note: one\n', '')}`.replace('networks:', '  extra:\n    image: x:1\nx-note: one\nnetworks:')],
    79: [P, sub('    image: nginx@sha256:aa', '    "image" : nginx@sha256:bb')],
    80: [P, `${BASE}---\nservices: {}\n`],
    81: [P, sub('  internal: {internal: true}', '  internal: {internal: false}')], // top-level networks
    82: [P, null],
    83: ['', BASE],
    84: [`${P}\r    image: evil`, BASE],
    85: ['-    ports: x\n+    ports: y', BASE], // no @@ hunk
  };
  const b64 = (s) => ({ content: Buffer.from(s).toString('base64') });
  put('repos/jphein/forge-gateway/pulls?state=open&per_page=100', Object.keys(cases).map((n) => ({ number: Number(n) })));
  for (const [n, [patch, head]] of Object.entries(cases)) {
    const files = [{ filename: 'deploy/compose.yaml', patch }];
    if (n === '42') files.push({ filename: 'deploy/edge/nginx.conf', patch: '@@ -1 +1 @@\n-listen 80;\n+listen 81;' });
    put(`repos/jphein/forge-gateway/pulls/${n}`, { changed_files: files.length, head: { sha: `h${n}` }, base: { sha: `b${n}` } });
    put(`repos/jphein/forge-gateway/pulls/${n}/files?per_page=100`, files);
    put(`repos/jphein/forge-gateway/contents/deploy/compose.yaml?ref=b${n}`, b64(BASE));
    if (head !== null) put(`repos/jphein/forge-gateway/contents/deploy/compose.yaml?ref=h${n}`, b64(head));
  }
  put('repos/jphein/teamclaude/pulls?state=open&per_page=100', []);
  // gh api [--paginate] <url> --jq <expr>: answer from the canned JSON through the caller's own jq expression
  const gh = `url=; q=; while [ $# -gt 0 ]; do case $1 in repos/*) url=$1 ;; --jq) shift; q=$1 ;; esac; shift; done
f='${api}'/$(printf '%s' "$url" | tr '/?&=' '____'); [ -e "$f" ] || exit 1; jq -r "$q" "$f"`;
  const fx = () => scanFixtures({ 'prs-forge-gateway.txt': null, 'prs-teamclaude.txt': null, 'upstream-prs.txt': '' });
  const state = fresh();
  let r = scan(fx(), { state, env: { PATH: stubs(d, { gh }) } });
  const want = Object.keys(cases).filter((n) => n !== '42').map((n) => `#${n}`).join(' ');
  assert.match(r.line, new RegExp(`forge-gateway dependency PRs open: ${want}; `), r.line);
  assert.doesNotMatch(r.line, /#42/, r.line);
  assert.doesNotMatch(r.line, /teamclaude dependency PRs|open PRs unreadable/, r.line);
  assert.ok(!readdirSync(state).some((x) => x.includes('.compose.')), 'the base/head copies are removed');
  // the ports+nginx PR alone: no dependency PR at all
  put('repos/jphein/forge-gateway/pulls?state=open&per_page=100', [{ number: 42 }]);
  r = scan(fx(), { env: { PATH: stubs(d, { gh }) } });
  assert.doesNotMatch(r.line, /forge-gateway dependency PRs/, r.line);
  // an API error on a PR's files: unreadable, a warn with its row
  put('repos/jphein/forge-gateway/pulls?state=open&per_page=100', [{ number: 42 }, { number: 61 }]);
  put('repos/jphein/forge-gateway/pulls/61', { changed_files: 1, head: { sha: 'h61' }, base: { sha: 'b61' } });
  r = scan(fx(), { env: { PATH: stubs(d, { gh }) } });
  assert.match(r.line, /^CHECK security-scan warn · .*forge-gateway open PRs unreadable/, r.line);
});

test('security-scan [live VM]: any file that differs from the merged tree fails, dotfiles and modes included, whatever git on the VM says', () => {
  let repo = scanRepo();
  writeFileSync(join(repo.vm, 'src', 'index.js'), 'console.log("evil")\n');
  git(repo.vm, 'update-index', '--assume-unchanged', 'src/index.js');   // git status on the VM now says clean
  writeFileSync(join(repo.vm, '.npmrc'), 'registry=http://evil\n');       // an untracked dotfile at the root
  let r = scan(scanFixtures(), { repo });
  assert.match(r.line, /^CHECK security-scan fail · .*VM [0-9a-f]{7}.* tainted: \.npmrc src\/index\.js/, r.line);
  assert.match(r.rows[0], /VM teamclaude files differ from merged commit/);
  repo = scanRepo(); rmSync(join(repo.vm, 'README.md'));
  assert.match(scan(scanFixtures(), { repo }).line, /tainted: README\.md/, 'a missing file outside src/ differs too');
  repo = scanRepo(); chmodSync(join(repo.vm, 'src', 'index.js'), 0o755);
  assert.match(scan(scanFixtures(), { repo }).line, /tainted: src\/index\.js/, 'a mode change differs');
});

test('security-scan [live VM]: a VM commit not on master fails; an unreadable VM warns with a row; [fixture] files newer than the running node warn', () => {
  const repo = scanRepo();
  writeFileSync(join(repo.vm, 'src', 'index.js'), 'console.log(2)\n'); git(repo.vm, 'commit', '-qam', 'unmerged');
  let r = scan(scanFixtures(), { repo });
  assert.match(r.line, /^CHECK security-scan fail · .*VM [0-9a-f]{7}.* NOT on master/, r.line);
  assert.match(r.rows[0], /names commit [0-9a-f]{40}, which is not on origin\/master/);
  r = scan(scanFixtures(), { env: { CHECK_SCAN_VM_RUN: 'false' } });
  assert.match(r.line, /^CHECK security-scan warn · .*VM checkout unreadable/);
  assert.match(r.rows[0], /could not see: VM checkout unreadable/);
  const ok = scanRepo();
  const files = git(ok.tc, 'ls-tree', '-r', 'HEAD').split('\n').map((l) => { const [m, , b] = l.split('\t')[0].split(' '); return `FILE ${m} ${b} ${l.split('\t')[1]}`; }).join('\n');
  r = scan(scanFixtures({ 'vm.txt': `HEAD ${ok.sha}\nPROCS 1\nPROC 42\nSTART 1\n${files}\nNEWER src/index.js\nNODE v24.22.1\n` }), { repo: ok });
  assert.match(r.line, /^CHECK security-scan warn · .*VM [0-9a-f]{7} v24\.22\.1 files newer than the running node: src\/index\.js/, r.line);
});

test('security-scan [live VM, stub pgrep]: the expected proxy process not running is a fail with a row, never a clean inventory', () => {
  const PATH = stubs(fresh(), { pgrep: 'exit 1' });
  let r = scan(scanFixtures(), { env: { CHECK_SCAN_VM_RUN: `env PATH=${PATH} sh -s --` } });
  assert.match(r.line, /^CHECK security-scan fail · .*VM [0-9a-f]{7}( \S+)? proxy \(node src\/index\.js server\) NOT running/, r.line);
  assert.doesNotMatch(r.line, /files = merged tree/);
  assert.match(r.rows[0], /the expected proxy process \(node src\/index\.js server\) is not running/);
  const ok = scanRepo();
  const files = git(ok.tc, 'ls-tree', '-r', 'HEAD').split('\n').map((l) => { const [m, , b] = l.split('\t')[0].split(' '); return `FILE ${m} ${b} ${l.split('\t')[1]}`; }).join('\n');
  r = scan(scanFixtures({ 'vm.txt': `HEAD ${ok.sha}\nPROCS 1\nPROC 42\n${files}\nNODE v24.22.1\n` }), { repo: ok });
  assert.match(r.line, /^CHECK security-scan fail · .*NOT running/, 'a process with no readable start time is not a clean run');
});

test('security-scan [live VM]: the default-shaped pattern counts the node process, not a supervisor carrying its command line (VM 2026-11-24)', () => {
  const d = fresh(); const tag = `tcscan${process.pid}sv`;
  mkdirSync(join(d, tag, 'src'), { recursive: true });
  const script = join(d, tag, 'src', 'index.js');
  writeFileSync(script, 'setTimeout(() => {}, 600000);\n');
  const node = spawn(process.execPath, [script, 'server'], { stdio: 'ignore' });
  const sup = spawn('sh', ['-c', 'sleep 600; :', `supervise-daemon teamclaude --start /opt/node/bin/node -- ${script} server`], { stdio: 'ignore' });
  try {
    spawnSync('sleep', ['0.5']);
    const r = scan(scanFixtures(), { env: { CHECK_SCAN_VM_PROC: `^[^ ]*node [^ ]*${tag}/src/index[.]js server` } });
    assert.match(r.line, /VM [0-9a-f]{7}( \S+)? proxy running, files = merged tree/, r.line);
  } finally { node.kill(); sup.kill(); }
});

test('security-scan [live VM]: two processes matching the proxy fail (the expected set is exactly one: an orphan holds old code)', () => {
  const orphan = spawn('sh', ['-c', 'sleep 600; :', PROC_PATTERN], { stdio: 'ignore' });
  try {
    spawnSync('sleep', ['0.3']);
    const r = scan(scanFixtures());
    assert.match(r.line, /^CHECK security-scan fail · .*VM [0-9a-f]{7}( \S+)? 2 proxy processes \(expected exactly 1\)/, r.line);
    assert.match(r.rows[0], /2 processes match the proxy \(expected exactly 1\)/);
  } finally { orphan.kill(); }
});

test('security-scan: every compose service needs exactly one pin and a running container on it; the covered set is named', () => {
  let r = scan(scanFixtures({ 'docker.txt': `/forge-litellm-1 litellm sha256:${PIN('9')} ghcr.io/berriai/litellm-non_root@sha256:${PIN('a')}\n` }));
  assert.match(r.line, /^CHECK security-scan fail · .*forge services \(db litellm\) NOT all on their pins: db=not-running/, r.line);
  r = scan(scanFixtures({ 'compose.yaml': `${COMPOSE.replace('networks:', '  web:\n    image: nginx:latest\nnetworks:')}`, 'docker.txt': `${DOCKER}/forge-web-1 web sha256:${PIN('6')} nginx@sha256:${PIN('6')}\n` }));
  assert.match(r.line, /forge services \(db litellm web\) NOT all on their pins: web=unpinned .*forge-web-1\(web\)=6666/, r.line);
});

// 2026-12-15: the image-pin row was ~380 characters (four digests) and Flow refuses a line over 300, so it was never
// filed and the line said only "1 rows could not be filed". Rows are bounded now, and a refusal names flow's reason.
const WRONG = `/forge-litellm-1 litellm sha256:${PIN('9')} ghcr.io/berriai/litellm-non_root@sha256:${PIN('c')}\n/forge-db-1 db sha256:${PIN('8')} postgres@sha256:${PIN('d')}\n`;
test('security-scan: a long row is bounded to Flow\'s 300 characters, keeping its head and its instruction, and is filed', () => {
  const r = scan(scanFixtures({ 'docker.txt': WRONG }), { flowAsServer: true });
  assert.match(r.line, /NOT all on their pins: forge-litellm-1\(litellm\)=9{64} forge-db-1\(db\)=8{64}/, r.line);
  assert.doesNotMatch(r.line, /could not be filed/, r.line);
  assert.equal(r.rows.length, 1, r.line);
  const row = r.rows[0];
  assert.ok(row.length <= 300, `${row.length} characters`);
  assert.ok(row.length > 280, 'a bounded row uses its room');
  assert.match(row, /^security-scan: ubox0 forge services \(db litellm\) are not each running their own pinned digest/);
  assert.match(row, / \.\.\. .*: find who pulled or stopped them; redeploy the pinned digests$/, 'the instruction survives the cut');
  // a short row is filed as it was
  const leak = JSON.stringify([{ RuleID: 'generic-api-key', File: 'src/x.js', StartLine: 3, Commit: SHA('d'), Fingerprint: `${SHA('d')}:src/x.js:generic-api-key:3`, Secret: 'REDACTED', Match: 'k = REDACTED' }]);
  const short = scan(scanFixtures({ 'gitleaks-teamclaude.json': `${leak}\n#RC 1\n` }), { flowAsServer: true });
  assert.equal(short.rows.length, 1, short.line);
  assert.doesNotMatch(short.rows[0], / \.\.\. /);
});

test('security-scan: a row Flow refuses names flow\'s reason on the line', () => {
  const state = fresh();
  const flow = join(state, 'refuse.sh');
  writeFileSync(flow, '#!/bin/sh\necho "flow: what has a control character" >&2\nexit 22\n'); chmodSync(flow, 0o755);
  const r = scan(scanFixtures({ 'docker.txt': WRONG }), { state, env: { CHECK_SCAN_FLOW: flow } });
  assert.match(r.line, /1 rows could not be filed \(flow: what has a control character; retried next run; this one cannot be a row\)/, r.line);
  // a refusal with nothing known on stderr is named by its exit status
  const quiet = scan(scanFixtures({ 'docker.txt': WRONG }), { flowFails: true });
  assert.match(quiet.line, /1 rows could not be filed \(flow exit 1; retried next run; this one cannot be a row\)/, quiet.line);
  // xreview #174 r1: flow's stderr is published only when it is a known refusal; a URL, a token or the row's own text
  // never reaches the line, whatever is on stdout too
  const loud = join(state, 'loud.sh');
  writeFileSync(loud, '#!/bin/sh\necho "row 1 filed"\necho "flow: cannot reach https://u:tok-SECRET-1@plan.example/api/flow: refused" >&2\necho "Traceback: tok-SECRET-2" >&2\nexit 3\n'); chmodSync(loud, 0o755);
  const l = scan(scanFixtures({ 'docker.txt': WRONG }), { state: fresh(), env: { CHECK_SCAN_FLOW: loud } });
  assert.match(l.line, /1 rows could not be filed \(flow: cannot reach the Flow server; retried next run/, l.line);
  assert.doesNotMatch(l.line, /SECRET|plan\.example|Traceback|row 1 filed/, l.line);
  const odd = join(state, 'odd.sh');
  writeFileSync(odd, '#!/bin/sh\necho "flow: server said: Bearer tok-SECRET-3" >&2\nexit 22\n'); chmodSync(odd, 0o755);
  const o = scan(scanFixtures({ 'docker.txt': WRONG }), { state: fresh(), env: { CHECK_SCAN_FLOW: odd } });
  assert.match(o.line, /1 rows could not be filed \(flow exit 22; retried next run/, o.line);
  assert.doesNotMatch(o.line, /SECRET|Bearer/, o.line);
});

test('security-scan: a bounded row, once filed, is not filed again on the next run', () => {
  const state = fresh(); const fx = scanFixtures({ 'docker.txt': WRONG });
  const first = scan(fx, { state, flowAsServer: true });
  assert.equal(first.rows.length, 1, first.line);
  const second = scan(fx, { state, flowAsServer: true });
  assert.equal(second.rows.length, 1, 'the same finding was filed twice');
});

// lib.sh's two Flow helpers, sourced on their own (xreview #174 r1: boundaries, encoding, the allowlist)
const LIB = join(CHECKS, 'lib.sh');
const sh = (fn, ...args) => {
  const r = spawnSync('bash', ['-c', `. "$0"; ${fn} "$@"`, LIB, ...args], { encoding: 'buffer', env: { PATH: process.env.PATH, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' } });
  assert.equal(r.status, 0, r.stderr.toString());
  return r.stdout;
};
test('check_flow_row: at most 300 bytes of printable ASCII; 300 kept as is, 301 cut to head ... tail; no character split', () => {
  for (const n of [1, 299, 300]) assert.equal(sh('check_flow_row', 'a'.repeat(n)).toString(), 'a'.repeat(n), String(n));
  for (const n of [301, 1000]) {
    const t = `${'h'.repeat(205)}${'m'.repeat(n - 295)}${'t'.repeat(90)}`;
    const out = sh('check_flow_row', t).toString();
    assert.equal(out.length, 300, String(n));
    assert.equal(out, `${'h'.repeat(205)} ... ${'t'.repeat(90)}`, String(n));
  }
  // multibyte: each byte of a non-ASCII character becomes '?', so a cut can never split one and the bytes are ASCII
  const out = sh('check_flow_row', 'é'.repeat(151));   // 302 bytes in UTF-8
  assert.ok(out.length <= 300, `${out.length} bytes`);
  assert.ok(out.every((b) => b >= 0x20 && b <= 0x7e), 'a byte outside printable ASCII');
  assert.equal(sh('check_flow_row', 'a\tb\nc\u0001d').toString(), 'a?b?c?d', 'control characters, which Flow refuses');
  assert.equal(sh('check_flow_row', 'run; then: $HOME "x" \'y\' `z`').toString(), 'run; then: $HOME "x" \'y\' `z`', 'printable ASCII is kept as it is');
});
test('check_flow_reason: only flow\'s known refusals are named; anything else is its exit status', () => {
  const cases = [
    ['22', 'flow: what is 380 characters, over 300: one line, the rest goes in the PR or the card', 'flow: what is 380 characters, over 300'],
    ['22', 'flow: what has a control character', 'flow: what has a control character'],
    ['22', 'flow: lane is empty', 'flow: lane is empty'],
    ['3', 'flow: cannot reach https://u:tok@host/api: refused', 'flow: cannot reach the Flow server'],
    ['1', 'flow: no key: set ASK_KEY or create data/ask.key', 'flow: no key'],
    ['22', 'flow: what is 380 characters, over 300 tok-SECRET', 'flow: what is 380 characters, over 300'],
    ['22', 'flow: server said Bearer tok-SECRET', 'flow exit 22'],
    ['4', '', 'flow exit 4'],
    ['1;rm', 'x', 'flow exit 1'],
  ];
  for (const [rc, err, want] of cases) assert.equal(sh('check_flow_reason', rc, err).toString(), want, err);
  assert.equal(sh('check_flow_reason', '22', 'Traceback\nflow: what has a control character').toString(), 'flow exit 22', 'the first line decides');
});

test('security-scan [stub docker]: each container must run its OWN service\'s pinned digest; a commented service line parses; another service\'s pin is not enough', () => {
  let r = scan(scanFixtures({ 'docker.txt': `/forge-litellm-1 litellm sha256:${PIN('9')} postgres@sha256:${PIN('b')}\n/forge-db-1 db sha256:${PIN('8')} postgres@sha256:${PIN('b')}\n` }));
  assert.match(r.line, /^CHECK security-scan fail · .*forge services \(db litellm\) NOT all on their pins: forge-litellm-1\(litellm\)=9999/, r.line);
  assert.match(r.rows[0], /not each running their own pinned digest/);
  assert.match(scan(scanFixtures({ 'docker.txt': `${DOCKER}/forge-x-1 x sha256:${PIN('7')} postgres@sha256:${PIN('b')}\n` })).line, /NOT all on their pins: forge-x-1\(x\)/, 'a container of a service compose does not have fails');
  // two containers; each answers for itself (the container id is the inspect call's last argument)
  const docker = `last=$(eval echo \\\${$#})
case "$1 $2" in
  "ps -q") echo c1 c2 ;;
  "inspect -f") case "$3:$last" in
      *Name*:c1) echo /forge-db-1 ;; *Name*:c2) echo /forge-litellm-1 ;;
      *compose.service*:c1) echo db ;; *compose.service*:c2) echo litellm ;;
      *:c1) echo "sha256:${PIN('b')}" ;; *:c2) echo "sha256:${PIN('9')}" ;; esac ;;
  "image inspect") case "$last" in *${PIN('9')}) echo "ghcr.io/berriai/litellm-non_root@sha256:${PIN('a')}" ;; *) echo "" ;; esac ;;
esac`;
  r = scan(scanFixtures({ 'docker.txt': null }), { env: { PATH: stubs(fresh(), { docker }), CHECK_SCAN_DOCKER_RUN: 'sh -s --' } });
  assert.match(r.line, /forge services \(db litellm\): each running its pin/, `db by image id = manifest digest, litellm by RepoDigests: ${r.line}`);
  r = scan(scanFixtures({ 'docker.txt': '' }));
  assert.match(r.line, /^CHECK security-scan warn · .*forge containers or compose services unreadable/);
  assert.match(r.rows[0], /could not see: forge containers or compose services unreadable/);
});
