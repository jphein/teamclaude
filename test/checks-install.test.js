// scripts/checks/install.sh: a real install into a temporary HOME (docs/CHECKS.md). Split from checks.test.js (row 52cff50c).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, spawn } from 'node:child_process';
import { writeFileSync, readFileSync, chmodSync, mkdirSync, rmSync, existsSync, symlinkSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { C, fresh, run } from '../test-helpers/checks-harness.js';
import { SELF, pw, OK, withServer, home, probe, NEW_WRAPPER } from '../test-helpers/checks-probe.js';

// ---------- install (a real run into a temporary HOME, from a temporary repo whose origin/master is set)
function repoAt(files) {
  const d = fresh();
  const g = (...a) => spawnSync('git', a, { cwd: d, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  g('init', '-q');
  for (const [p, body] of Object.entries(files)) { mkdirSync(dirname(join(d, p)), { recursive: true }); writeFileSync(join(d, p), body); }
  g('add', '-A'); g('commit', '-q', '-m', 'x');
  g('update-ref', 'refs/remotes/origin/master', 'HEAD');
  return { dir: d, head: g('rev-parse', 'HEAD').stdout.trim() };
}
const payload = (omit = []) => {
  const files = {};
  for (const f of ['lib.sh', 'models-feed.sh', 'models-feed.mjs', 'pool-quota.sh', 'proxy-probe.sh', 'proxy-wrapper.sh', 'forge-keys.sh', 'fable-use.sh', 'resets-banked.sh', 'summary.sh', 'install.sh', 'forge-models.sh', 'forge-models.mjs', 'forge-direct.json', 'security-scan.sh', 'proxy-creds.sh', 'proxy-creds-probe.sh', 'compose-diff.py', 'usage-sample.mjs', 'usage-ledger.sh', 'master-red.sh', 'request-pull.sh', 'gate-host-disk.sh', 'gate-host-disk-probe.sh', 'credit-burn.sh', 'credit-burn.json']) if (!omit.includes(f)) files[`scripts/checks/${f}`] = readFileSync(join(C, f), 'utf8');
  for (const n of ['pool-quota', 'proxy-wrapper', 'forge-keys', 'fable-use', 'resets-banked', 'forge-models', 'models-feed', 'security-scan', 'proxy-creds', 'usage-sample', 'usage-ledger', 'master-red', 'request-pull', 'gate-host-disk', 'credit-burn']) for (const ext of ['service', 'timer']) files[`scripts/checks/systemd/teamclaude-check-${n}.${ext}`] = readFileSync(join(C, 'systemd', `teamclaude-check-${n}.${ext}`), 'utf8');
  files['scripts/claude-wrapper.sh'] = NEW_WRAPPER;
  return files;
};
// the fakes answer `show -p FragmentPath -p DropInPaths <unit>` the way systemd does: the unit file in the config dir,
// and every <unit>.d/*.conf beside it as a drop-in
const SHOW = `[ "$2" = show ] && [ "$4" = FragmentPath ] && { for u; do :; done; d="$HOME/.config/systemd/user"; echo "FragmentPath=$d/$u"; printf 'DropInPaths='; for f in "$d/$u.d"/*.conf "$d/\${u##*.}.d"/*.conf; do [ -e "$f" ] && printf '%s ' "$f"; done; echo; exit 0; }`;
function install(repo, h) {
  const fake = join(fresh(), 'systemctl'); writeFileSync(fake, `#!/bin/sh\necho "$@" >> '${join(h, 'systemctl.log')}'\n${SHOW}\n[ "$2" = is-active ] && { echo inactive; exit 3; }\n[ "$2" = is-enabled ] && echo enabled\nexit 0\n`); chmodSync(fake, 0o755);
  return spawnSync('bash', [join(repo.dir, 'scripts', 'checks', 'install.sh'), repo.head], { cwd: repo.dir, env: { PATH: process.env.PATH, HOME: h, CHECK_SYSTEMCTL: fake }, encoding: 'utf8' });
}

test('install: a complete merged commit is published and its timers enabled', () => {
  const h = fresh(); const r = install(repoAt(payload()), h);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(join(h, '.local/libexec/teamclaude-checks/claude-wrapper.sh'), 'utf8'), NEW_WRAPPER);
  assert.ok(existsSync(join(h, '.config/systemd/user/teamclaude-check-forge-keys.timer')));
  // every installed service runs a file the install published (a unit with no script would fail every run)
  const units = join(h, '.config/systemd/user');
  for (const f of readdirSync(units).filter((n) => n.endsWith('.service'))) {
    const exec = /^ExecStart=(?:\/usr\/bin\/env node )?(\S+)$/m.exec(readFileSync(join(units, f), 'utf8'))?.[1];
    assert.ok(exec, f);
    assert.ok(existsSync(exec.replace('%h', h)), `${f}: ${exec} was not installed`);
  }
  assert.match(readFileSync(join(h, 'systemctl.log'), 'utf8'), /^--user enable --now teamclaude-check-pool-quota\.timer teamclaude-check-proxy-wrapper\.timer teamclaude-check-forge-keys\.timer teamclaude-check-fable-use\.timer teamclaude-check-resets-banked\.timer teamclaude-check-forge-models\.timer teamclaude-check-models-feed\.timer teamclaude-check-security-scan\.timer teamclaude-check-proxy-creds\.timer teamclaude-check-usage-sample\.timer teamclaude-check-usage-ledger\.timer teamclaude-check-master-red\.timer teamclaude-check-request-pull\.timer teamclaude-check-gate-host-disk\.timer teamclaude-check-credit-burn\.timer$/m);
});

test('install: a commit missing a file publishes nothing over the existing install', () => {
  const h = fresh();
  assert.equal(install(repoAt(payload()), h).status, 0);
  const before = readFileSync(join(h, '.local/libexec/teamclaude-checks/pool-quota.sh'), 'utf8');
  const broken = payload(['summary.sh']); broken['scripts/checks/pool-quota.sh'] = before + '\n# changed\n';
  const r = install(repoAt(broken), h);
  assert.equal(r.status, 4);
  assert.equal(readFileSync(join(h, '.local/libexec/teamclaude-checks/pool-quota.sh'), 'utf8'), before, 'a partial payload was published');
});

test('install: a credit-burn.json that is not JSON publishes nothing (the check would fail every run on its conf)', () => {
  const h = fresh();
  assert.equal(install(repoAt(payload()), h).status, 0);
  const before = readFileSync(join(h, '.local/libexec/teamclaude-checks/credit-burn.json'), 'utf8');
  const broken = payload(); broken['scripts/checks/credit-burn.json'] = '{ "total_usd": 500,';
  const r = install(repoAt(broken), h);
  assert.equal(r.status, 4, r.stderr);
  assert.match(r.stderr, /credit-burn\.json is not JSON; nothing installed/);
  assert.equal(readFileSync(join(h, '.local/libexec/teamclaude-checks/credit-burn.json'), 'utf8'), before);
});

test('install: a commit not on origin/master is refused', () => {
  const repo = repoAt(payload());
  spawnSync('git', ['update-ref', '-d', 'refs/remotes/origin/master'], { cwd: repo.dir });
  spawnSync('git', ['commit', '-q', '--allow-empty', '-m', 'base'], { cwd: repo.dir, env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  spawnSync('git', ['update-ref', 'refs/remotes/origin/master', 'HEAD'], { cwd: repo.dir });
  spawnSync('git', ['checkout', '-q', '-b', 'side', 'HEAD~1'], { cwd: repo.dir });
  spawnSync('git', ['commit', '-q', '--allow-empty', '-m', 'side'], { cwd: repo.dir, env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  const side = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repo.dir, encoding: 'utf8' }).stdout.trim();
  const h = fresh();
  const r = spawnSync('bash', [join(repo.dir, 'scripts', 'checks', 'install.sh'), side], { cwd: repo.dir, env: { PATH: process.env.PATH, HOME: h, CHECK_SYSTEMCTL: '/bin/false' }, encoding: 'utf8' });
  assert.equal(r.status, 3);
  assert.equal(existsSync(join(h, '.local/libexec/teamclaude-checks/pool-quota.sh')), false);
});

test('install: a commit missing one unit publishes nothing', () => {
  const h = fresh();
  const files = payload(); delete files['scripts/checks/systemd/teamclaude-check-forge-keys.service'];
  const r = install(repoAt(files), h);
  assert.equal(r.status, 4);
  assert.match(r.stderr, /not exactly the check units; nothing installed/);
  assert.equal(existsSync(join(h, '.local/libexec/teamclaude-checks/pool-quota.sh')), false);
});

test('install: a destination that is not a regular file publishes nothing', () => {
  const h = fresh();
  assert.equal(install(repoAt(payload()), h).status, 0);
  const lib = join(h, '.local/libexec/teamclaude-checks/pool-quota.sh');
  const before = readFileSync(lib, 'utf8');
  const unit = join(h, '.config/systemd/user/teamclaude-check-proxy-wrapper.timer');
  rmSync(unit); mkdirSync(join(unit, 'x'), { recursive: true });
  const changed = payload(); changed['scripts/checks/pool-quota.sh'] = before + '\n# changed\n';
  const r = install(repoAt(changed), h);
  assert.equal(r.status, 5, r.stderr);
  assert.match(r.stderr, /is not a regular file; nothing installed/);
  assert.equal(readFileSync(lib, 'utf8'), before);
});

test('install: a move that fails mid-publish restores every file already moved', () => {
  const h = fresh();
  assert.equal(install(repoAt(payload()), h).status, 0);
  const lib = join(h, '.local/libexec/teamclaude-checks/pool-quota.sh');
  const unit = join(h, '.config/systemd/user/teamclaude-check-pool-quota.timer');
  const before = readFileSync(lib, 'utf8'), unitBefore = readFileSync(unit, 'utf8');
  const changed = payload();
  changed['scripts/checks/pool-quota.sh'] = before + '\n# changed\n';
  changed['scripts/checks/systemd/teamclaude-check-pool-quota.timer'] = unitBefore + '\n# changed\n';
  const fake = join(fresh(), 'systemctl'); writeFileSync(fake, '#!/bin/sh\n' + SHOW + '\n[ "$2" = is-active ] && { echo inactive; exit 3; }\n[ "$2" = is-enabled ] && echo enabled\nexit 0\n'); chmodSync(fake, 0o755);
  const repo = repoAt(changed);
  const r = spawnSync('bash', [join(repo.dir, 'scripts', 'checks', 'install.sh'), repo.head], { cwd: repo.dir, env: { PATH: process.env.PATH, HOME: h, CHECK_SYSTEMCTL: fake, CHECK_INSTALL_FAIL_AT: 'teamclaude-check-proxy-wrapper.timer' }, encoding: 'utf8' });
  assert.equal(r.status, 5, r.stderr);
  assert.match(r.stderr, /previous install is restored/);
  assert.equal(readFileSync(lib, 'utf8'), before, 'a moved script was not restored');
  assert.equal(readFileSync(unit, 'utf8'), unitBefore, 'a moved unit was not restored');
});

test('install: an unwritable destination publishes nothing', () => {
  const h = fresh();
  assert.equal(install(repoAt(payload()), h).status, 0);
  const lib = join(h, '.local/libexec/teamclaude-checks/pool-quota.sh');
  const before = readFileSync(lib, 'utf8');
  chmodSync(join(h, '.config/systemd/user'), 0o555);
  try {
    const changed = payload(); changed['scripts/checks/pool-quota.sh'] = before + '\n# changed\n';
    const r = install(repoAt(changed), h);
    assert.equal(r.status, 5, r.stderr);
    assert.equal(readFileSync(lib, 'utf8'), before);
  } finally { chmodSync(join(h, '.config/systemd/user'), 0o755); }
});

test('install: an extra unit file refuses the install; only the three named timers are enabled', () => {
  const h = fresh();
  const files = payload(); files['scripts/checks/systemd/unexpected.timer'] = '[Timer]\nOnCalendar=*:*\n'; files['scripts/checks/systemd/unexpected.service'] = '[Service]\nExecStart=/bin/true\n';
  const r = install(repoAt(files), h);
  assert.equal(r.status, 4);
  assert.match(r.stderr, /not exactly the check units/);
  assert.equal(existsSync(join(h, '.config/systemd/user/unexpected.timer')), false);
  assert.equal(existsSync(join(h, 'systemctl.log')), false);
});

test('install: timers are stopped before publishing and started again after', () => {
  const h = fresh(); const r = install(repoAt(payload()), h);
  assert.equal(r.status, 0, r.stderr);
  const log = readFileSync(join(h, 'systemctl.log'), 'utf8').trim().split('\n');
  const stop = log.findIndex((l) => l.startsWith('--user stop teamclaude-check-'));
  const reload = log.findIndex((l) => l === '--user daemon-reload');
  assert.ok(stop >= 0 && reload > stop, log.join(' | '));
});

// timers report active until this install stops them (as on a host where the checks run)
const RUNNING = (h) => `case "$2:$3" in stop:*) : > '${join(h, 'stopped')}' ;; is-active:*.timer) if [ -e '${join(h, 'stopped')}' ]; then echo inactive; exit 3; else echo active; exit 0; fi ;; esac`;
function installWith(repo, h, systemctlBody, extraEnv = {}) {
  const fake = join(fresh(), 'systemctl');
  writeFileSync(fake, `#!/bin/sh\necho "$@" >> '${join(h, 'systemctl.log')}'\n${systemctlBody}\n${SHOW}\n[ "$2" = is-active ] && { echo inactive; exit 3; }\n[ "$2" = is-enabled ] && echo enabled\nexit 0\n`); chmodSync(fake, 0o755);
  return spawnSync('bash', [join(repo.dir, 'scripts', 'checks', 'install.sh'), repo.head], { cwd: repo.dir, env: { PATH: process.env.PATH, HOME: h, CHECK_SYSTEMCTL: fake, CHECK_INSTALL_WAIT_STEP: '0', ...extraEnv }, encoding: 'utf8' });
}

test('install: waits for a running check to finish before publishing', () => {
  const h = fresh(); const n = join(h, 'n');
  // the first is-active answers "active", every later one "inactive"
  const r = installWith(repoAt(payload()), h, `case "$2:$3" in is-active:*.service) if [ ! -e '${n}' ]; then : > '${n}'; echo active; exit 0; fi ;; esac`);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(join(h, '.local/libexec/teamclaude-checks/pool-quota.sh')));
});

test('install: a check still running after the wait publishes nothing and restarts the timers', () => {
  const h = fresh();
  const r = installWith(repoAt(payload()), h, RUNNING(h) + '\ncase "$2:$3" in is-active:*.service) echo active; exit 0 ;; esac');
  assert.equal(r.status, 6);
  assert.match(r.stderr, /still running/);
  assert.equal(existsSync(join(h, '.local/libexec/teamclaude-checks/pool-quota.sh')), false);
  assert.match(readFileSync(join(h, 'systemctl.log'), 'utf8'), /^--user start teamclaude-check-pool-quota\.timer /m);
});

test('install: a failed publish restarts the stopped timers', () => {
  const h = fresh();
  assert.equal(install(repoAt(payload()), h).status, 0);
  rmSync(join(h, 'systemctl.log'));
  const r = installWith(repoAt(payload()), h, RUNNING(h), { CHECK_INSTALL_FAIL_AT: 'teamclaude-check-proxy-wrapper.timer' });
  assert.equal(r.status, 5, r.stderr);
  const log = readFileSync(join(h, 'systemctl.log'), 'utf8');
  assert.match(log, /^--user stop /m); assert.match(log, /^--user start teamclaude-check-pool-quota\.timer /m);
});

test('forge-keys: an empty models list is unrestricted, never "outside its allowlist"', () => {
  const d = fresh(); const p = join(d, 'psql'); const sql = join(d, 'sql');
  writeFileSync(p, `#!/bin/sh\ncat > '${sql}'\nprintf 'KEYS|1\\nUNKNOWN|0|0\\nREFUSED|0|0\\nEND\\n'\n`); chmodSync(p, 0o755);
  run('forge-keys.sh', { CHECK_FORGE_PSQL: p });
  const out = readFileSync(sql, 'utf8').split("SELECT 'IDLE'")[0];
  assert.match(out, /AND coalesce\(array_length\(t\.models, 1\), 0\) > 0/);
});

test('install: a timer that did not stop refuses the install and is started again', () => {
  const h = fresh();
  const r = installWith(repoAt(payload()), h, 'case "$2:$3" in stop:*) exit 1 ;; is-active:*.timer) echo active; exit 0 ;; esac');
  assert.equal(r.status, 6);
  assert.match(r.stderr, /did not stop; nothing installed/);
  assert.equal(existsSync(join(h, '.local/libexec/teamclaude-checks/pool-quota.sh')), false);
  assert.match(readFileSync(join(h, 'systemctl.log'), 'utf8'), /^--user start teamclaude-check-pool-quota\.timer /m);
});

test('install: an unexpected failure after the stop (daemon-reload) still starts the timers again', () => {
  const h = fresh();
  const once = join(h, 'reloaded-once');
  const r = installWith(repoAt(payload()), h, RUNNING(h) + `\ncase "$2" in daemon-reload) if [ ! -e '${once}' ]; then : > '${once}'; exit 1; fi ;; esac`);
  assert.notEqual(r.status, 0);
  const log = readFileSync(join(h, 'systemctl.log'), 'utf8').trim().split('\n');
  assert.equal(log[log.length - 1], '--user start teamclaude-check-pool-quota.timer teamclaude-check-proxy-wrapper.timer teamclaude-check-forge-keys.timer teamclaude-check-fable-use.timer teamclaude-check-resets-banked.timer teamclaude-check-forge-models.timer teamclaude-check-models-feed.timer teamclaude-check-security-scan.timer teamclaude-check-proxy-creds.timer teamclaude-check-usage-sample.timer teamclaude-check-usage-ledger.timer teamclaude-check-master-red.timer teamclaude-check-request-pull.timer teamclaude-check-gate-host-disk.timer teamclaude-check-credit-burn.timer', log.join(' | '));
});

test('install: a second install while one holds the lock is refused', async () => {
  const h = fresh();
  const lock = join(h, '.local/libexec/teamclaude-checks/.install.lock');
  mkdirSync(dirname(lock), { recursive: true });
  const holder = spawn('flock', [lock, '-c', 'sleep 5'], { stdio: 'ignore' });
  try {
    await new Promise((r) => setTimeout(r, 300));
    const r = installWith(repoAt(payload()), h, '');
    assert.equal(r.status, 7);
    assert.match(r.stderr, /another install is running/);
    assert.equal(existsSync(join(h, '.local/libexec/teamclaude-checks/pool-quota.sh')), false);
  } finally { holder.kill(); }
});

test('proxy-probe: counts running claude CLIs and those connected to a public :443 around the pool', async () => {
  const proc = fresh();
  const mk = (pid, exe) => { mkdirSync(join(proc, String(pid))); symlinkSync(exe, join(proc, String(pid), 'exe')); };
  mk(101, '/home/u/.local/share/claude/versions/2.1.325');
  mk(102, '/home/u/.local/share/claude/versions/2.1.325');
  mk(103, '/home/u/.local/share/claude/versions/2.1.325');
  mk(200, '/usr/bin/curl');
  const ssOut = [
    '0 0 127.0.0.1:50000 127.0.0.1:3456 users:(("claude",pid=101,fd=5))',
    '0 0 10.0.6.107:50001 160.79.104.10:443 users:(("claude",pid=102,fd=6))',
    '0 0 10.0.6.107:50002 10.0.6.145:3443 users:(("claude",pid=103,fd=7))',
    '0 0 10.0.6.107:50003 172.20.1.1:443 users:(("claude",pid=101,fd=8))',
    '0 0 10.0.6.107:50007 192.168.1.9:443 users:(("claude",pid=101,fd=10))',
    '0 0 10.0.6.107:50008 10.0.6.11:443 users:(("claude",pid=101,fd=11))',
    '0 0 10.0.6.107:50009 [::ffff:10.0.6.11]:443 users:(("claude",pid=101,fd=12))',
    '0 0 10.0.6.107:50010 169.254.1.1:443 users:(("claude",pid=101,fd=13))',
    '0 0 10.0.6.107:50011 [fe90::1%eth0]:443 users:(("claude",pid=101,fd=14))',
    '0 0 10.0.6.107:50012 [feb0::2]:443 users:(("claude",pid=101,fd=15))',
    '0 0 10.0.6.107:50004 [2606:4700::1]:443 users:(("claude",pid=103,fd=9))',
    '0 0 10.0.6.107:50005 160.79.104.10:8443 users:(("claude",pid=101,fd=9))',
    '0 0 10.0.6.107:50006 93.184.216.34:443 users:(("curl",pid=200,fd=3))',
  ].join('\n');
  const ss = join(fresh(), 'ss'); writeFileSync(ss, `#!/bin/sh\ncat <<'EOF'\n${ssOut}\nEOF\n`); chmodSync(ss, 0o755);
  await withServer(200, async (port) => {
    assert.equal(await probe(home(NEW_WRAPPER), port, { CHECK_PROC: proc, CHECK_SS: ss }), 'proxy=200 wrapper=refuses claude=3 direct=2');
  });
});

test('proxy-wrapper: claude processes connected around the pool warn', () => {
  const r = pw({ [SELF]: 'proxy=200 wrapper=refuses claude=5 direct=2' });
  assert.match(r.line, new RegExp(`^CHECK proxy-wrapper warn · ${SELF} 2 claude processes connected around the pool — ${SELF} :3456 200, wrapper refuses, 5 claude running`));
});

test('install: a systemd state that cannot be read is not "stopped"', () => {
  const h = fresh();
  const r = installWith(repoAt(payload()), h, 'case "$2" in is-active) exit 1 ;; esac');
  assert.equal(r.status, 6);
  assert.match(r.stderr, /cannot read the state of teamclaude-check-pool-quota\.timer \(no answer\)/);
  assert.equal(existsSync(join(h, '.local/libexec/teamclaude-checks/pool-quota.sh')), false);
});

test('install: a refused install does not start timers that were not running before it', () => {
  const h = fresh();
  const r = installWith(repoAt(payload()), h, 'case "$2:$3" in is-active:*.service) echo active; exit 0 ;; esac');
  assert.equal(r.status, 6);
  assert.doesNotMatch(readFileSync(join(h, 'systemctl.log'), 'utf8'), /^--user start /m);
});

test('install: an unreadable timer state before stopping refuses without stopping anything', () => {
  const h = fresh();
  const r = installWith(repoAt(payload()), h, 'case "$2" in is-active) exit 1 ;; esac');
  assert.equal(r.status, 6);
  assert.doesNotMatch(readFileSync(join(h, 'systemctl.log'), 'utf8'), /^--user stop /m);
});

test('proxy-probe: a failed connection listing reads "unknown", never 0; the check warns', async () => {
  const proc = fresh(); mkdirSync(join(proc, '101')); symlinkSync('/x/claude/versions/2', join(proc, '101', 'exe'));
  await withServer(200, async (port) => {
    assert.equal(await probe(home(NEW_WRAPPER), port, { CHECK_PROC: proc, CHECK_SS: '/bin/false' }), 'proxy=200 wrapper=refuses claude=1 direct=unknown');
  });
  const r = pw({ [SELF]: 'proxy=200 wrapper=refuses claude=1 direct=unknown' });
  assert.match(r.line, new RegExp(`^CHECK proxy-wrapper warn · ${SELF} claude connections could not be read — `));
});

test('install: after a failure, only the timers that were running are running again', () => {
  const h = fresh(); const stopped = join(h, 'stopped');
  // only pool-quota.timer runs before the install; a check stays busy, so the install refuses
  const body = `case "$2:$3" in stop:*) : > '${stopped}' ;; is-active:teamclaude-check-pool-quota.timer) if [ -e '${stopped}' ]; then echo inactive; exit 3; else echo active; exit 0; fi ;; is-active:*.service) echo active; exit 0 ;; esac`;
  const r = installWith(repoAt(payload()), h, body);
  assert.equal(r.status, 6);
  const starts = readFileSync(join(h, 'systemctl.log'), 'utf8').split('\n').filter((l) => l.startsWith('--user start '));
  assert.deepEqual(starts, ['--user start teamclaude-check-pool-quota.timer']);
});

test('install: a partial enable --now failure leaves no timer running that was not before', () => {
  const h = fresh();
  const r = installWith(repoAt(payload()), h, 'case "$2" in enable) exit 1 ;; esac');
  assert.notEqual(r.status, 0);
  const log = readFileSync(join(h, 'systemctl.log'), 'utf8').trim().split('\n');
  const enable = log.findIndex((l) => l.startsWith('--user enable --now '));
  assert.ok(enable >= 0, log.join(' | '));
  // stop all three timers first, then (after the wait) restore the files and reload; none was running before
  assert.equal(log[enable + 1], '--user stop teamclaude-check-pool-quota.timer teamclaude-check-proxy-wrapper.timer teamclaude-check-forge-keys.timer teamclaude-check-fable-use.timer teamclaude-check-resets-banked.timer teamclaude-check-forge-models.timer teamclaude-check-models-feed.timer teamclaude-check-security-scan.timer teamclaude-check-proxy-creds.timer teamclaude-check-usage-sample.timer teamclaude-check-usage-ledger.timer teamclaude-check-master-red.timer teamclaude-check-request-pull.timer teamclaude-check-gate-host-disk.timer teamclaude-check-credit-burn.timer', log.join(' | '));
  assert.ok(log.slice(enable + 2).includes('--user daemon-reload'), log.join(' | '));
  assert.equal(existsSync(join(h, '.local/libexec/teamclaude-checks/pool-quota.sh')), false, 'a first install that failed must not leave its files');
  assert.equal(log.slice(enable + 1).some((l) => l.startsWith('--user start ')), false);
});

test('proxy-wrapper: a blank host list is a fail, never an empty ok', () => {
  const r = run('proxy-wrapper.sh', { CHECK_HOSTS: '  ' });
  assert.equal(r.status, 0);
  assert.match(r.line, /^CHECK proxy-wrapper fail · no hosts to probe/);
});

test('proxy-wrapper: every line of the host list is probed; an option-like entry fails', () => {
  const r = pw({ [SELF]: OK, waki: 'proxy=000 wrapper=refuses claude=0 direct=0' });
  assert.match(r.line, /waki forwarder 000/);
  const d = fresh(); const p = join(d, 'probe');
  writeFileSync(p, `#!/bin/sh\necho 'proxy=200 wrapper=refuses claude=0 direct=0'\n`); chmodSync(p, 0o755);
  const multi = run('proxy-wrapper.sh', { CHECK_HOSTS: `${SELF}\nother`, CHECK_PROBE: p });
  assert.match(multi.line, new RegExp(`${SELF} :3456 200.*; other :3456 200`));
  const bad = run('proxy-wrapper.sh', { CHECK_HOSTS: '-oProxyCommand=/bin/true' });
  assert.equal(bad.status, 0); assert.match(bad.line, /^CHECK proxy-wrapper fail · bad host entry/);
});

test('install: a daemon-reload failure after publishing restores the previous files and reloads them', () => {
  const h = fresh();
  assert.equal(install(repoAt(payload()), h).status, 0);
  const lib = join(h, '.local/libexec/teamclaude-checks/pool-quota.sh');
  const before = readFileSync(lib, 'utf8');
  rmSync(join(h, 'systemctl.log'));
  const changed = payload(); changed['scripts/checks/pool-quota.sh'] = before + '\n# changed\n';
  const n = join(h, 'reloads');
  // the first daemon-reload fails, a later one succeeds; timers were running
  const body = RUNNING(h) + `\ncase "$2" in daemon-reload) if [ ! -e '${n}' ]; then : > '${n}'; exit 1; fi ;; esac`;
  const r = installWith(repoAt(changed), h, body);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /failed after publishing; the previous install is restored/);
  assert.equal(readFileSync(lib, 'utf8'), before, 'the new script stayed after a failed install');
  const log = readFileSync(join(h, 'systemctl.log'), 'utf8').trim().split('\n');
  assert.equal(log.filter((l) => l === '--user daemon-reload').length, 2, log.join(' | '));
  assert.ok(log.lastIndexOf('--user daemon-reload') < log.findIndex((l) => l.startsWith('--user start ')), log.join(' | '));
});

test('install: a $HOME holding | installs normally', () => {
  const h = join(fresh(), 'check|home'); mkdirSync(h);
  const r = install(repoAt(payload()), h);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(join(h, '.local/libexec/teamclaude-checks/pool-quota.sh')));
  assert.ok(existsSync(join(h, '.config/systemd/user/teamclaude-check-forge-keys.timer')));
});

test('install: after a failed enable --now, timers are stopped and checks waited for before any file is restored', () => {
  const h = fresh();
  assert.equal(install(repoAt(payload()), h).status, 0);
  rmSync(join(h, 'systemctl.log'));
  const lib = join(h, '.local/libexec/teamclaude-checks/pool-quota.sh');
  const before = readFileSync(lib, 'utf8');
  const changed = payload(); changed['scripts/checks/pool-quota.sh'] = before + '\n# changed\n';
  // after enable, a check is busy once; the restore must come after that wait
  const marker = join(h, 'enabled'); const seen = join(h, 'seen');
  const body = `case "$2:$3" in enable:*) : > '${marker}'; exit 1 ;; is-active:*.service) if [ -e '${marker}' ] && [ ! -e '${seen}' ]; then : > '${seen}'; echo active; exit 0; fi ;; esac`;
  const r = installWith(repoAt(changed), h, body);
  assert.notEqual(r.status, 0);
  assert.equal(readFileSync(lib, 'utf8'), before);
  const log = readFileSync(join(h, 'systemctl.log'), 'utf8').trim().split('\n');
  const en = log.findIndex((l) => l.startsWith('--user enable --now '));
  const after = log.slice(en + 1);
  assert.ok(after[0].startsWith('--user stop '), after.join(' | '));
  const waited = after.findIndex((l) => l.startsWith('--user is-active teamclaude-check-'));
  const reload = after.indexOf('--user daemon-reload');
  assert.ok(waited > 0 && reload > waited, after.join(' | '));
});

test('proxy-probe: a byte-identical wrapper under a path with a backslash still reads refuses', async () => {
  const h = join(fresh(), 'odd\\home'); mkdirSync(join(h, '.cargo', 'bin'), { recursive: true });
  writeFileSync(join(h, '.cargo', 'bin', 'claude'), NEW_WRAPPER); chmodSync(join(h, '.cargo', 'bin', 'claude'), 0o755);
  await withServer(200, async (port) => assert.equal(await probe(h, port), 'proxy=200 wrapper=refuses claude=0 direct=0'));
});

test('install: a check that never goes idle during rollback: no file is replaced under it, backups kept, timers stay stopped', () => {
  const h = fresh();
  assert.equal(install(repoAt(payload()), h).status, 0);
  rmSync(join(h, 'systemctl.log'));
  const lib = join(h, '.local/libexec/teamclaude-checks/pool-quota.sh');
  const before = readFileSync(lib, 'utf8');
  const changed = payload(); changed['scripts/checks/pool-quota.sh'] = before + '\n# changed\n';
  const marker = join(h, 'enabled');
  const body = RUNNING(h) + `\ncase "$2:$3" in enable:*) : > '${marker}'; exit 1 ;; is-active:*.service) if [ -e '${marker}' ]; then echo active; exit 0; fi ;; esac`;
  const r = installWith(repoAt(changed), h, body);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /ROLLBACK INCOMPLETE/);
  assert.equal(readFileSync(lib, 'utf8'), before + '\n# changed\n', 'a file was replaced under a running check');
  const keep = r.stderr.match(/previous files in (\S+)/)[1];
  const manifest = readFileSync(join(keep, 'MANIFEST'), 'utf8');
  const idx = manifest.split('\n').find((l) => l.endsWith('/pool-quota.sh')).split('\t')[0];
  assert.equal(readFileSync(join(keep, idx), 'utf8'), before, 'the backup of the previous file is kept');
  assert.doesNotMatch(readFileSync(join(h, 'systemctl.log'), 'utf8').split('--user enable')[1], /^--user start /m);
});

test('install: a timer that does not stop during rollback: no file is replaced, backups kept', () => {
  const h = fresh();
  assert.equal(install(repoAt(payload()), h).status, 0);
  const lib = join(h, '.local/libexec/teamclaude-checks/pool-quota.sh');
  const before = readFileSync(lib, 'utf8');
  const changed = payload(); changed['scripts/checks/pool-quota.sh'] = before + '\n# changed\n';
  const marker = join(h, 'enabled');
  // enable starts a timer and fails; after that, stop has no effect and the timer reads active
  const body = `case "$2:$3" in enable:*) : > '${marker}'; exit 1 ;; is-active:*.timer) if [ -e '${marker}' ]; then echo active; exit 0; fi ;; esac`;
  const r = installWith(repoAt(changed), h, body);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /ROLLBACK INCOMPLETE/);
  assert.equal(readFileSync(lib, 'utf8'), before + '\n# changed\n');
});

test('install: if the backups cannot be moved aside, the staging copy is kept and named', () => {
  const h = fresh();
  assert.equal(install(repoAt(payload()), h).status, 0);
  const libdir = join(h, '.local/libexec/teamclaude-checks');
  const before = readFileSync(join(libdir, 'pool-quota.sh'), 'utf8');
  const changed = payload(); changed['scripts/checks/pool-quota.sh'] = before + '\n# changed\n';
  const marker = join(h, 'enabled');
  // services stay busy after enable fails; a fake mv refuses to move the rollback directory
  const bin = fresh(); const mv = join(bin, 'mv');
  writeFileSync(mv, `#!/bin/sh\ncase "$*" in *.rollback-*) exit 1 ;; esac\nexec /bin/mv "$@"\n`); chmodSync(mv, 0o755);
  const body = RUNNING(h) + `\ncase "$2:$3" in enable:*) : > '${marker}'; exit 1 ;; is-active:*.service) if [ -e '${marker}' ]; then echo active; exit 0; fi ;; esac`;
  const r = installWith(repoAt(changed), h, body, { PATH: `${bin}:${process.env.PATH}` });
  assert.notEqual(r.status, 0);
  const m = r.stderr.match(/previous files in (\S+)/);
  assert.ok(m, r.stderr);
  const manifest = readFileSync(join(m[1], 'MANIFEST'), 'utf8');
  const idx = manifest.split('\n').find((l) => l.endsWith('/pool-quota.sh')).split('\t')[0];
  assert.equal(readFileSync(join(m[1], idx), 'utf8'), before);
});

test('install: a failed reload during rollback starts no timer and says how to finish', () => {
  const h = fresh();
  assert.equal(install(repoAt(payload()), h).status, 0);
  rmSync(join(h, 'systemctl.log'));
  const lib = join(h, '.local/libexec/teamclaude-checks/pool-quota.sh');
  const before = readFileSync(lib, 'utf8');
  const changed = payload(); changed['scripts/checks/pool-quota.sh'] = before + '\n# changed\n';
  const marker = join(h, 'enabled');
  // the publishing reload works, enable fails, the rollback reload fails; timers were running
  const body = RUNNING(h) + `\ncase "$2" in enable) : > '${marker}'; exit 1 ;; daemon-reload) [ -e '${marker}' ] && exit 1 ;; esac`;
  const r = installWith(repoAt(changed), h, body);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /ROLLBACK INCOMPLETE: previous files restored but systemd did not reload them/);
  assert.equal(readFileSync(lib, 'utf8'), before);
  const after = readFileSync(join(h, 'systemctl.log'), 'utf8').split('--user enable --now')[1];
  assert.doesNotMatch(after, /^--user start /m);
});

test('install: a restore that fails partway is reported, keeps the backups and starts no timer', () => {
  const h = fresh();
  assert.equal(install(repoAt(payload()), h).status, 0);
  rmSync(join(h, 'systemctl.log'));
  const libdir = join(h, '.local/libexec/teamclaude-checks');
  const before = readFileSync(join(libdir, 'summary.sh'), 'utf8');
  const changed = payload(); changed['scripts/checks/summary.sh'] = before + '\n# changed\n';
  // the publishing reload makes one published file read-only, then fails
  const body = RUNNING(h) + `\ncase "$2" in daemon-reload) if [ ! -e '${join(h, 'r1')}' ]; then : > '${join(h, 'r1')}'; chmod 0444 '${join(libdir, 'summary.sh')}'; exit 1; fi ;; esac`;
  const r = installWith(repoAt(changed), h, body);
  try {
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /ROLLBACK INCOMPLETE: could not restore \S*summary\.sh/);
    const keep = r.stderr.match(/previous files in (\S+)/)[1];
    const idx = readFileSync(join(keep, 'MANIFEST'), 'utf8').split('\n').find((l) => l.endsWith('/summary.sh')).split('\t')[0];
    assert.equal(readFileSync(join(keep, idx), 'utf8'), before);
    assert.doesNotMatch(readFileSync(join(h, 'systemctl.log'), 'utf8').split('--user daemon-reload')[1], /^--user start /m);
  } finally { chmodSync(join(libdir, 'summary.sh'), 0o644); }
});

test('install: a timer restart that fails after a rollback is reported with the retry command', () => {
  const h = fresh();
  assert.equal(install(repoAt(payload()), h).status, 0);
  const body = RUNNING(h) + '\ncase "$2" in start) exit 1 ;; esac';
  const r = installWith(repoAt(payload()), h, body, { CHECK_INSTALL_FAIL_AT: 'pool-quota.sh' });
  assert.equal(r.status, 5);
  assert.match(r.stderr, /ROLLBACK INCOMPLETE: the previous install is in place but its timers did not start\. Run: systemctl --user start teamclaude-check-pool-quota\.timer teamclaude-check-proxy-wrapper\.timer teamclaude-check-forge-keys\.timer teamclaude-check-fable-use\.timer teamclaude-check-resets-banked\.timer/);
});

test('install: a SIGTERM right after the first move still rolls that file back', () => {
  const h = fresh();
  assert.equal(install(repoAt(payload()), h).status, 0);
  const libdir = join(h, '.local/libexec/teamclaude-checks');
  const first = join(libdir, 'claude-wrapper.sh');   // the first file published (alphabetical)
  const before = readFileSync(first, 'utf8');
  const changed = payload(); changed['scripts/claude-wrapper.sh'] = NEW_WRAPPER + '\n# changed\n';
  const bin = fresh(); const mv = join(bin, 'mv'); const once = join(bin, 'once');
  writeFileSync(mv, `#!/bin/sh\n/bin/mv "$@" || exit $?\ncase "$*" in *-fT*) if [ ! -e '${once}' ]; then : > '${once}'; kill -TERM $PPID; fi ;; esac\n`); chmodSync(mv, 0o755);
  const r = installWith(repoAt(changed), h, RUNNING(h), { PATH: `${bin}:${process.env.PATH}` });
  assert.notEqual(r.status, 0);
  assert.equal(readFileSync(first, 'utf8'), before, 'the file moved before the signal was left new');
});

test('install: a second signal during the rollback does not cut it short', () => {
  const h = fresh();
  assert.equal(install(repoAt(payload()), h).status, 0);
  const libdir = join(h, '.local/libexec/teamclaude-checks');
  const a = join(libdir, 'claude-wrapper.sh'), b = join(libdir, 'forge-keys.sh');   // the first two published
  const beforeA = readFileSync(a, 'utf8'), beforeB = readFileSync(b, 'utf8');
  const changed = payload();
  changed['scripts/claude-wrapper.sh'] = NEW_WRAPPER + '\n# changed\n';
  changed['scripts/checks/forge-keys.sh'] = beforeB + '\n# changed\n';
  const bin = fresh(); const once = join(bin, 'cp-once');
  // the install fails on its third move (an ordinary exit), and a TERM arrives during the first restore
  writeFileSync(join(bin, 'cp'), `#!/bin/sh\n/bin/cp "$@" || exit $?\nif [ "$1" = -p ]; then case "$2" in */old/*) if [ ! -e '${once}' ]; then : > '${once}'; kill -TERM $PPID; fi ;; esac; fi\n`);
  chmodSync(join(bin, 'cp'), 0o755);
  const r = installWith(repoAt(changed), h, RUNNING(h), { PATH: `${bin}:${process.env.PATH}`, CHECK_INSTALL_FAIL_AT: 'lib.sh' });
  assert.notEqual(r.status, 0);
  assert.ok(existsSync(once), 'the second signal was never sent');
  assert.equal(readFileSync(a, 'utf8'), beforeA);
  assert.equal(readFileSync(b, 'utf8'), beforeB, 'the rollback stopped after the second signal');
});


// Sen 2026-12-02 20:43 (ruling on #121, a non-blocking note for the next CHECK PR): a test seam set in a unit would
// run the live check against fixtures, a fake clock or a fake proxy, and its line would still read ok. So no unit's
// environment names one: each Environment= may set PATH and the documented operator settings only, and no unit takes
// variables from a file or from the manager (EnvironmentFile=, PassEnvironment=), where a seam could not be read.
test('install: no check unit sets a test seam (CHECK_FM_*, CHECK_SCAN_*, LEDGER_*, ...) in its environment', () => {
  const SETTINGS = new Set(['PATH', 'CHECK_SCAN_AUDIT_FAIL', 'CHECK_SCAN_AUDIT_WARN']);   // operator settings, named on the line
  const dir = join(C, 'systemd');
  const units = readdirSync(dir).filter((f) => f.endsWith('.service'));
  assert.ok(units.includes('teamclaude-check-forge-models.service') && units.length >= 11, `units read: ${units.join(' ')}`);
  for (const u of units) {
    const lines = readFileSync(join(dir, u), 'utf8').split('\n').map((l) => l.trim());
    assert.deepEqual(lines.filter((l) => /^(EnvironmentFile|PassEnvironment)\s*=/.test(l)), [], `${u} takes variables from outside the unit`);
    for (const l of lines.filter((x) => /^Environment\s*=/.test(x))) {
      // Environment=A=1 "B=2 3": each assignment is a word, quoted words whole
      const words = l.replace(/^Environment\s*=\s*/, '').match(/"[^"]*"|'[^']*'|\S+/g) || [];
      for (const w of words) {
        const name = w.replace(/^["']/, '').split('=')[0];
        assert.ok(SETTINGS.has(name), `${u} sets ${name}, which is not an operator setting (a test seam would make the live line lie)`);
      }
    }
  }
  const fm = readFileSync(join(dir, 'teamclaude-check-forge-models.service'), 'utf8');
  assert.doesNotMatch(fm, /CHECK_FM_/, 'the forge-models unit names a CHECK_FM_* seam');
});

// a fake systemctl that keeps enablement the way systemd does: `enable` persists even when it then fails
function enablement(h, { enabled = [], fail = true } = {}) {
  const on = join(h, 'enabled.d'); mkdirSync(on, { recursive: true });
  for (const t of enabled) writeFileSync(join(on, t), '');
  const body = `case "$2" in
enable) shift 2; for u in "$@"; do case $u in --*) ;; *) : > '${on}'/"$u" ;; esac; done; ${fail ? 'exit 1' : 'exit 0'} ;;
disable) shift 2; for u in "$@"; do case $u in --*) ;; *) rm -f '${on}'/"$u" ;; esac; done; exit 0 ;;
is-enabled) if [ -e '${on}'/"$3" ]; then echo enabled; exit 0; fi; echo disabled; exit 1 ;;
esac`;
  return { body, list: () => readdirSync(on).sort() };
}

test('install: a failed first install leaves no timer enabled', () => {
  const h = fresh(); const e = enablement(h);
  const r = installWith(repoAt(payload()), h, e.body);
  assert.notEqual(r.status, 0, r.stderr);
  assert.deepEqual(e.list(), [], readFileSync(join(h, 'systemctl.log'), 'utf8'));
});

test('install: a failed reinstall keeps the timers that were enabled, and disables the ones it newly enabled', () => {
  const h = fresh(); const repo = repoAt(payload());
  assert.equal(install(repo, h).status, 0);
  // credit-burn is new to this host (no unit yet); request-pull was installed and left disabled
  const units = join(h, '.config', 'systemd', 'user');
  rmSync(join(units, 'teamclaude-check-credit-burn.timer'));
  const e = enablement(h, { enabled: ['teamclaude-check-pool-quota.timer', 'teamclaude-check-forge-keys.timer'] });
  const r = installWith(repo, h, e.body);
  assert.notEqual(r.status, 0, r.stderr);
  assert.deepEqual(e.list(), ['teamclaude-check-forge-keys.timer', 'teamclaude-check-pool-quota.timer']);
});

test('install: a disable that fails in the rollback is named', () => {
  const h = fresh(); const e = enablement(h);
  const r = installWith(repoAt(payload()), h, `[ "$2" = disable ] && exit 1\n${e.body}`);
  assert.match(r.stderr, /ROLLBACK INCOMPLETE: .*disable teamclaude-check-pool-quota\.timer/s, r.stderr);
});

test('install: a timer whose enablement cannot be read refuses before anything is changed', () => {
  for (const answer of ['', 'masked']) {
    const h = fresh(); const repo = repoAt(payload());
    assert.equal(install(repo, h).status, 0);
    rmSync(join(h, 'systemctl.log'));
    const changed = payload(); changed['scripts/claude-wrapper.sh'] = NEW_WRAPPER + '\n# changed\n';
    const wrapper = join(h, '.local/libexec/teamclaude-checks/claude-wrapper.sh'); const before = readFileSync(wrapper, 'utf8');
    const r = installWith(repoAt(changed), h, `[ "$2" = is-enabled ] && { echo '${answer}'; exit 1; }`);
    assert.equal(r.status, 6, `${answer}: ${r.stderr}`);
    assert.match(r.stderr, /cannot (read|keep) .*teamclaude-check-pool-quota\.timer.*nothing installed/, r.stderr);
    assert.doesNotMatch(readFileSync(join(h, 'systemctl.log'), 'utf8'), /--user (stop|enable|disable|daemon-reload)/);
    assert.equal(readFileSync(wrapper, 'utf8'), before);
  }
});

test('install: a failed reinstall leaves a runtime-enabled timer runtime-enabled, not persistently', () => {
  const h = fresh(); const repo = repoAt(payload());
  assert.equal(install(repo, h).status, 0);
  const on = join(h, 'on.d'), rt = join(h, 'rt.d'); mkdirSync(on); mkdirSync(rt);
  const t = 'teamclaude-check-pool-quota.timer'; writeFileSync(join(rt, t), '');
  const body = `case "$2" in
enable) shift 2; d='${on}'; for u in "$@"; do case $u in --runtime) d='${rt}' ;; --*) ;; *) : > "$d/$u" ;; esac; done; [ "$d" = '${rt}' ] && exit 0; exit 1 ;;
disable) shift 2; for u in "$@"; do case $u in --*) ;; *) rm -f '${on}'/"$u" '${rt}'/"$u" ;; esac; done; exit 0 ;;
is-enabled) if [ -e '${on}'/"$3" ]; then echo enabled; exit 0; fi; if [ -e '${rt}'/"$3" ]; then echo enabled-runtime; exit 0; fi; echo disabled; exit 1 ;;
esac`;
  const r = installWith(repo, h, body);
  assert.notEqual(r.status, 0, r.stderr);
  assert.deepEqual(readdirSync(on), [], 'left persistently enabled');
  assert.deepEqual(readdirSync(rt), [t], 'its runtime enablement is gone');
});

// xreview #219 r3.3: no unit file in ~/.config/systemd/user is not proof a timer was never enabled: systemd can load
// and runtime-enable it from $XDG_RUNTIME_DIR/systemd/user (or another search path), so is-enabled is always asked.
// The fake: on.d holds persistent enablement, rt.d runtime enablement; a unit in neither is not-found (systemd 259
// answers that on stdout, exit 4).
function runtimeOnly(h) {
  const on = join(h, 'on.d'), rt = join(h, 'rt.d'); mkdirSync(on); mkdirSync(rt);
  const body = `case "$2" in
enable) shift 2; d='${on}'; for u in "$@"; do case $u in --runtime) d='${rt}' ;; --*) ;; *) : > "$d/$u" ;; esac; done; [ "$d" = '${rt}' ] && exit 0; exit 1 ;;
disable) shift 2; for u in "$@"; do case $u in --*) ;; *) rm -f '${on}'/"$u" '${rt}'/"$u" ;; esac; done; exit 0 ;;
is-enabled) if [ -e '${on}'/"$3" ]; then echo enabled; exit 0; fi; if [ -e '${rt}'/"$3" ]; then echo enabled-runtime; exit 0; fi; echo not-found; exit 4 ;;
esac`;
  return { on, rt, body };
}

test('install: a timer that exists only in the runtime unit dir keeps its runtime enablement through a failed install', () => {
  const h = fresh(); const repo = repoAt(payload());
  const e = runtimeOnly(h); const t = 'teamclaude-check-pool-quota.timer'; writeFileSync(join(e.rt, t), '');
  assert.equal(existsSync(join(h, '.config', 'systemd', 'user', t)), false, 'no unit file in the config dir');
  const r = installWith(repo, h, e.body);
  assert.notEqual(r.status, 0, r.stderr);
  assert.deepEqual(readdirSync(e.on), [], 'left persistently enabled');
  assert.deepEqual(readdirSync(e.rt), [t], 'its runtime enablement is gone (or a not-found timer was runtime-enabled)');
  // the runtime enablement goes back after the rollback's reload, once the unit files are the previous ones
  const log = readFileSync(join(h, 'systemctl.log'), 'utf8').trim().split('\n');
  const reload = log.lastIndexOf('--user daemon-reload'); const back = log.lastIndexOf(`--user enable --runtime ${t}`);
  assert.ok(reload >= 0 && back > reload, log.join('\n'));
});

test('install: a timer with no unit file whose enablement cannot be read refuses before anything is changed', () => {
  const h = fresh();
  const r = installWith(repoAt(payload()), h, `[ "$2" = is-enabled ] && { echo ''; exit 1; }\n[ "$2" = show ] && exit 1`);
  assert.equal(r.status, 6, r.stderr);
  assert.match(r.stderr, /cannot read whether teamclaude-check-pool-quota\.timer is enabled.*nothing installed/s, r.stderr);
  assert.doesNotMatch(readFileSync(join(h, 'systemctl.log'), 'utf8'), /--user (stop|enable|disable|daemon-reload)/);
});

test('install: an older systemd that prints nothing for a missing unit is read through its load state (not-found: off)', () => {
  const h = fresh(); const e = enablement(h);
  const body = `[ "$2" = is-enabled ] && [ ! -e '${join(h, 'enabled.d')}'/"$3" ] && exit 1\n[ "$2" = show ] && [ "$4" = LoadState ] && { echo not-found; exit 0; }\n${e.body}`;
  const r = installWith(repoAt(payload()), h, body);
  assert.notEqual(r.status, 0, r.stderr);
  assert.deepEqual(e.list(), [], 'a timer it newly enabled stays enabled');
  assert.match(readFileSync(join(h, 'systemctl.log'), 'utf8'), /^--user show -p LoadState --value teamclaude-check-pool-quota\.timer$/m);
});

// xreview #219 r4.3: a unit systemd runs is its fragment plus every drop-in. After the reload and before any enable,
// each installed unit must load from the file just installed with no drop-in; otherwise the install is refused, the
// previous files are put back, and the unit and the drop-in are named.
test('install: a drop-in beside an installed unit refuses before any enable, restores the previous files and names it', () => {
  const h = fresh(); const repo = repoAt(payload());
  assert.equal(install(repo, h).status, 0);
  const units = join(h, '.config', 'systemd', 'user');
  const dd = join(units, 'teamclaude-check-credit-burn.timer.d'); mkdirSync(dd);
  writeFileSync(join(dd, 'override.conf'), '[Timer]\nOnCalendar=\nOnCalendar=yearly\n');
  rmSync(join(h, 'systemctl.log'));
  const changed = payload(); changed['scripts/claude-wrapper.sh'] = NEW_WRAPPER + '\n# changed\n';
  const wrapper = join(h, '.local/libexec/teamclaude-checks/claude-wrapper.sh'); const before = readFileSync(wrapper, 'utf8');
  const r = installWith(repoAt(changed), h, '');
  assert.notEqual(r.status, 0, r.stderr);
  assert.match(r.stderr, /teamclaude-check-credit-burn\.timer .*drop-in.*teamclaude-check-credit-burn\.timer\.d\/override\.conf/s, r.stderr);
  assert.equal(readFileSync(wrapper, 'utf8'), before, 'the previous files are not back');
  assert.doesNotMatch(readFileSync(join(h, 'systemctl.log'), 'utf8'), /^--user enable/m, 'enabled before the check');
});

// the reviewer's second case: a service drop-in that replaces ExecStart with an old script
test('install: a drop-in beside an installed service refuses too', () => {
  const h = fresh();
  const dd = join(h, '.config', 'systemd', 'user', 'teamclaude-check-credit-burn.service.d'); mkdirSync(dd, { recursive: true });
  writeFileSync(join(dd, 'old.conf'), '[Service]\nExecStart=\nExecStart=/bin/true\n');
  const r = installWith(repoAt(payload()), h, '');
  assert.equal(r.status, 8, r.stderr);
  assert.match(r.stderr, /teamclaude-check-credit-burn\.service has a drop-in this install does not manage: .*credit-burn\.service\.d\/old\.conf/, r.stderr);
  assert.doesNotMatch(readFileSync(join(h, 'systemctl.log'), 'utf8'), /^--user enable/m);
});

test('install: a unit that loads from anywhere but the file just installed (masked, or a higher search path) refuses', () => {
  const h = fresh();
  const r = installWith(repoAt(payload()), h, `[ "$2" = show ] && [ "$4" = FragmentPath ] && { echo FragmentPath=/dev/null; echo DropInPaths=; exit 0; }`);
  assert.notEqual(r.status, 0, r.stderr);
  assert.match(r.stderr, /teamclaude-check-[a-z-]+\.(service|timer) loads from \/dev\/null, not .*\.config\/systemd\/user/, r.stderr);
  assert.doesNotMatch(readFileSync(join(h, 'systemctl.log'), 'utf8'), /^--user enable/m);
});

// xreview #219 r5.5: both requested keys must come back; a missing DropInPaths is not "no drop-ins"
test('install: a show answer without the DropInPaths key refuses (unknown is not clean)', () => {
  const h = fresh();
  const r = installWith(repoAt(payload()), h, `[ "$2" = show ] && [ "$4" = FragmentPath ] && { for u; do :; done; echo "FragmentPath=$HOME/.config/systemd/user/$u"; exit 0; }`);
  assert.equal(r.status, 8, r.stderr);
  assert.match(r.stderr, /teamclaude-check-[a-z-]+\.(service|timer): systemd did not report DropInPaths/, r.stderr);
  assert.doesNotMatch(readFileSync(join(h, 'systemctl.log'), 'utf8'), /^--user enable/m);
});

test('install: a type-level drop-in (timer.d/*.conf, applying to every timer) refuses', () => {
  const h = fresh();
  const dd = join(h, '.config', 'systemd', 'user', 'timer.d'); mkdirSync(dd, { recursive: true });
  writeFileSync(join(dd, 'all.conf'), '[Timer]\nRandomizedDelaySec=1d\n');
  const r = installWith(repoAt(payload()), h, '');
  assert.equal(r.status, 8, r.stderr);
  assert.match(r.stderr, /teamclaude-check-credit-burn\.timer has a drop-in this install does not manage: .*\/timer\.d\/all\.conf/, r.stderr);
  assert.doesNotMatch(readFileSync(join(h, 'systemctl.log'), 'utf8'), /^--user enable/m);
});

// xreview #219 r5.4: a failed install's runtime enablement goes back only once the previous files are restored AND
// reloaded; otherwise nothing is runtime-enabled, the backups and staging are kept, and the path is named.
// Each case: a previous install, a runtime-enabled timer, then an install whose `enable --now` fails (exit 1).
function failedRuntimeInstall(extraBody, extraEnv = {}) {
  const h = fresh();
  assert.equal(install(repoAt(payload()), h).status, 0, 'the previous install');
  const e = runtimeOnly(h); const t = 'teamclaude-check-pool-quota.timer'; writeFileSync(join(e.rt, t), '');
  rmSync(join(h, 'systemctl.log'));
  const changed = payload(); changed['scripts/claude-wrapper.sh'] = NEW_WRAPPER + '\n# changed\n';
  const r = installWith(repoAt(changed), h, `${extraBody(h)}\n${e.body}`, extraEnv);
  const log = readFileSync(join(h, 'systemctl.log'), 'utf8');
  const lib = join(h, '.local/libexec/teamclaude-checks');
  const kept = readdirSync(lib).filter((f) => f.startsWith('.rollback-') || f.startsWith('.stage.'));
  return { h, r, log, lib, kept };
}
for (const [what, body, env, re] of [
  ['the restore fails', () => '', 'cp', /ROLLBACK INCOMPLETE: could not restore/],
  ['the rollback reload fails', (h) => `[ "$2" = daemon-reload ] && { [ -e '${join(h, 'reloaded')}' ] && exit 1; : > '${join(h, 'reloaded')}'; }`, null, /ROLLBACK INCOMPLETE: previous files restored but systemd did not reload them/],
  ['quiescence fails', (h) => `[ "$2" = enable ] && : > '${join(h, 'armed')}'\n[ "$2" = is-active ] && [ -e '${join(h, 'armed')}' ] && case "$3" in *.timer) echo active; exit 0 ;; esac`, null, /ROLLBACK INCOMPLETE: a timer or check is still active/]]) {
  test(`install: when ${what} in a failed install's rollback, no timer is runtime-enabled and the backups are kept and named`, () => {
    let extraEnv = {};
    if (env === 'cp') {
      const bin = fresh(); writeFileSync(join(bin, 'cp'), '#!/bin/sh\ncase "$2" in */old/*) exit 1 ;; esac\nexec /bin/cp "$@"\n'); chmodSync(join(bin, 'cp'), 0o755);
      extraEnv = { PATH: `${bin}:${process.env.PATH}` };
    }
    const { r, log, lib, kept } = failedRuntimeInstall(body, extraEnv);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, re, r.stderr);
    assert.doesNotMatch(log, /^--user enable --runtime/m, log);
    assert.equal(kept.length, 1, `backups kept: ${kept.join(' ')}`);
    const dir = kept[0].startsWith('.rollback-') ? join(lib, kept[0]) : join(lib, kept[0], 'old');
    assert.ok(existsSync(join(dir, 'MANIFEST')), 'no MANIFEST beside the backups');
    assert.ok(r.stderr.includes(join(lib, kept[0])), `the kept path is not named: ${r.stderr}`);
  });
}

// xreview #219 r6.3: the MANIFEST that maps the kept backups is written whole and read back before any backup moves.
// A short write (CHECK_INSTALL_MANIFEST_TRUNC, tests only, cuts it as a full disk would: partial, or empty) keeps the
// staging, says there is NO complete MANIFEST, and prints where each numbered copy belongs.
for (const [what, cut] of [['partial', '10'], ['empty', '0']]) {
  test(`install: a ${what} MANIFEST in a failed rollback keeps the staging, says so, and prints each copy's path`, () => {
    const bin = fresh(); writeFileSync(join(bin, 'cp'), '#!/bin/sh\ncase "$2" in */old/*) exit 1 ;; esac\nexec /bin/cp "$@"\n'); chmodSync(join(bin, 'cp'), 0o755);
    const { r, lib, kept } = failedRuntimeInstall(() => '', { PATH: `${bin}:${process.env.PATH}`, CHECK_INSTALL_MANIFEST_TRUNC: cut });
    assert.equal(r.status, 1, r.stderr);
    assert.deepEqual(kept.filter((f) => f.startsWith('.rollback-')), [], 'backups moved with a short MANIFEST');
    const stage = kept.find((f) => f.startsWith('.stage.')); assert.ok(stage, `staging not kept: ${kept.join(' ')}`);
    const old = join(lib, stage, 'old');
    assert.deepEqual(readdirSync(old).filter((f) => f.startsWith('MANIFEST')), [], 'a short MANIFEST left beside the copies');
    assert.match(r.stderr, /NO complete MANIFEST/, r.stderr);
    const wrapper = join(lib, 'claude-wrapper.sh');
    const line = r.stderr.split('\n').find((l) => l.endsWith(`-> ${wrapper}`));
    assert.ok(line, `no line for the wrapper's copy: ${r.stderr}`);
    const copy = line.replace(/^install\.sh: +/, '').split(' -> ')[0];
    assert.ok(copy.startsWith(`${old}/`) && existsSync(copy), `named copy ${copy} is not in the kept staging`);
  });
}
