// CHECK credit-burn's install cases (#222), in their own file beside checks-install.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, chmodSync, mkdirSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fresh, run } from '../test-helpers/checks-harness.js';
import { NEW_WRAPPER } from '../test-helpers/checks-probe.js';
import { repoAt, payload, install, installWith } from '../test-helpers/checks-install-harness.js';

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
