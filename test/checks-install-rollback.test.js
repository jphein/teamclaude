// scripts/checks/install.sh: rollback after a failed install, and signals during it (docs/CHECKS.md). Split from
// checks-install.test.js by theme, to keep each file under half the 120 s per-file timeout; fixtures in
// test-helpers/checks-install-harness.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, chmodSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fresh } from '../test-helpers/checks-harness.js';
import { NEW_WRAPPER } from '../test-helpers/checks-probe.js';
import { repoAt, payload, install, RUNNING, installWith } from '../test-helpers/checks-install-harness.js';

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
