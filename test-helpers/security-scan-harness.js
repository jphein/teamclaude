// The shared fixtures of the security-scan tests (test/checks-security-scan*.test.js; docs/CHECKS.md), moved here
// verbatim when the file was split in two to keep each well inside the runner's per-file timeout (rows 7afa7dc9,
// f6a560e6). Each importing process starts its own proxy stand-in, so each file still sees exactly one.
import { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, spawn } from 'node:child_process';
import { writeFileSync, readFileSync, chmodSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fresh, BASE_ENV, run } from './checks-harness.js';

// What is real in these tests, by name: "[live VM]" runs the real VM script (sh, against a git clone) and the
// real ls-tree comparison; "[live git]" runs real git fetch; "[stub X]" runs the real probe function with a stub
// binary X on PATH (its exit status and output are what the check must read); everything else in a test comes
// from recorded probe output (fixtures), parsed by the same code the live probes feed. No test reaches the
// network, the VM, the docker host, GitHub or the vault.
export const PIN = (c) => c.repeat(64);
export const SHA = (c) => c.repeat(40);
// [live VM] tests expect the proxy process: a stand-in whose command line carries a pattern unique to this test
// process (CI runs other suites' real `src/index.js server` at the same time, and pgrep sees the whole host: on
// 2026-11-24 the shared pattern matched one of those). The `; :` keeps sh from exec'ing sleep, which would drop
// that argument. Started before the files are made, killed after.
export const PROC_PATTERN = `tc-scan-test-proxy-${process.pid}`;
export const fakeProxy = spawn('sh', ['-c', 'sleep 600; :', PROC_PATTERN], { stdio: 'ignore' });
after(() => fakeProxy.kill());
spawnSync('sleep', ['1.1']);   // the stand-in's start second is before any file the tests write
export const git = (cwd, ...a) => {
  const r = spawnSync('git', a, { cwd, encoding: 'utf8', env: { ...BASE_ENV, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
export function scanRepo({ lock = true } = {}) { // a fork with origin/master and upstream/master refs, and a VM clone of it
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
export function stubs(dir, scripts) { // name -> shell body; returns a PATH with the stubs first
  const b = join(dir, 'stubs'); mkdirSync(b, { recursive: true });
  for (const [name, body] of Object.entries(scripts)) { writeFileSync(join(b, name), `#!/bin/sh\n${body}\n`); chmodSync(join(b, name), 0o755); }
  return `${b}:${process.env.PATH}`;
}
export const AUDIT = (v = {}, rc = 1, vulns = {}) => `${JSON.stringify({ metadata: { vulnerabilities: { critical: 0, high: 0, moderate: 0, low: 1, total: 1, ...v } }, vulnerabilities: vulns })}\n#RC ${rc}\n`;
export const COMPOSE = `services:\n  db: # the gateway's database\n    image: postgres@sha256:${PIN('b')}\n  litellm:\n    image: ghcr.io/berriai/litellm-non_root@sha256:${PIN('a')} # v1.106.9\nnetworks:\n  internal: {internal: true}\n`;
export const DOCKER = `/forge-litellm-1 litellm sha256:${PIN('9')} ghcr.io/berriai/litellm-non_root@sha256:${PIN('a')}\n/forge-db-1 db sha256:${PIN('8')} postgres@sha256:${PIN('b')}\n`;
export function scanFixtures(over = {}) {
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
export function scan(fx, { repo = scanRepo(), state = fresh(), flowFails = false, flowAsServer = false, env = {} } = {}) {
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
