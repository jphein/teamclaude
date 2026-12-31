// Install fixtures shared by test/checks-install.test.js and test/checks-install-rollback.test.js: a temporary repo
// whose origin/master is set, the checks payload, and scripts/checks/install.sh run into a temporary HOME with a fake
// systemctl. Split from checks-install.test.js to keep each file under half the 120 s per-file timeout (docs/CHECKS.md).
import { spawnSync } from 'node:child_process';
import { writeFileSync, readFileSync, chmodSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { C, fresh } from './checks-harness.js';
import { NEW_WRAPPER } from './checks-probe.js';

// ---------- install (a real run into a temporary HOME, from a temporary repo whose origin/master is set)
export function repoAt(files) {
  const d = fresh();
  const g = (...a) => spawnSync('git', a, { cwd: d, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  g('init', '-q');
  for (const [p, body] of Object.entries(files)) { mkdirSync(dirname(join(d, p)), { recursive: true }); writeFileSync(join(d, p), body); }
  g('add', '-A'); g('commit', '-q', '-m', 'x');
  g('update-ref', 'refs/remotes/origin/master', 'HEAD');
  return { dir: d, head: g('rev-parse', 'HEAD').stdout.trim() };
}
export const payload = (omit = []) => {
  const files = {};
  for (const f of ['lib.sh', 'models-feed.sh', 'models-feed.mjs', 'pool-quota.sh', 'proxy-probe.sh', 'proxy-wrapper.sh', 'forge-keys.sh', 'fable-use.sh', 'resets-banked.sh', 'summary.sh', 'install.sh', 'forge-models.sh', 'forge-models.mjs', 'forge-direct.json', 'security-scan.sh', 'proxy-creds.sh', 'proxy-creds-probe.sh', 'compose-diff.py', 'usage-sample.mjs', 'usage-ledger.sh', 'master-red.sh', 'request-pull.sh', 'gate-host-disk.sh', 'gate-host-disk-probe.sh', 'local-model-share.sh']) if (!omit.includes(f)) files[`scripts/checks/${f}`] = readFileSync(join(C, f), 'utf8');
  for (const n of ['pool-quota', 'proxy-wrapper', 'forge-keys', 'fable-use', 'resets-banked', 'forge-models', 'models-feed', 'security-scan', 'proxy-creds', 'usage-sample', 'usage-ledger', 'master-red', 'request-pull', 'gate-host-disk', 'local-model-share']) for (const ext of ['service', 'timer']) files[`scripts/checks/systemd/teamclaude-check-${n}.${ext}`] = readFileSync(join(C, 'systemd', `teamclaude-check-${n}.${ext}`), 'utf8');
  files['scripts/claude-wrapper.sh'] = NEW_WRAPPER;
  return files;
};
// every timer reads enabled unless a test's body answers is-enabled itself (as on a host where the checks run)
export const ENABLED = '[ "$2" = is-enabled ] && { echo enabled; exit 0; }';
export function install(repo, h) {
  const fake = join(fresh(), 'systemctl'); writeFileSync(fake, `#!/bin/sh\necho "$@" >> '${join(h, 'systemctl.log')}'\n[ "$2" = is-active ] && { echo inactive; exit 3; }\n${ENABLED}\nexit 0\n`); chmodSync(fake, 0o755);
  return spawnSync('bash', [join(repo.dir, 'scripts', 'checks', 'install.sh'), repo.head], { cwd: repo.dir, env: { PATH: process.env.PATH, HOME: h, CHECK_SYSTEMCTL: fake }, encoding: 'utf8' });
}

// timers report active until this install stops them (as on a host where the checks run)
export const RUNNING = (h) => `case "$2:$3" in stop:*) : > '${join(h, 'stopped')}' ;; is-active:*.timer) if [ -e '${join(h, 'stopped')}' ]; then echo inactive; exit 3; else echo active; exit 0; fi ;; esac`;
export function installWith(repo, h, systemctlBody, extraEnv = {}) {
  const fake = join(fresh(), 'systemctl');
  writeFileSync(fake, `#!/bin/sh\necho "$@" >> '${join(h, 'systemctl.log')}'\n${systemctlBody}\n[ "$2" = is-active ] && { echo inactive; exit 3; }\n${ENABLED}\nexit 0\n`); chmodSync(fake, 0o755);
  return spawnSync('bash', [join(repo.dir, 'scripts', 'checks', 'install.sh'), repo.head], { cwd: repo.dir, env: { PATH: process.env.PATH, HOME: h, CHECK_SYSTEMCTL: fake, CHECK_INSTALL_WAIT_STEP: '0', ...extraEnv }, encoding: 'utf8' });
}
