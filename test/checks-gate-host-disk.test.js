// scripts/checks/gate-host-disk.sh: root free space on the gate hosts (Flow e6539510). Under 10 G fails, under 25 G
// warns, and a host that warns or fails is named with its top consumers (docker images by compose project, the build
// cache, ~/.cache, model dirs). A host that does not answer is UNREAD, never ok. The tests stand in a fake ssh
// (CHECK_DISK_SSH) that runs the real probe script locally with a per-host PATH of fake df, docker and du.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, chmodSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fresh, run, LINE } from '../test-helpers/checks-harness.js';

const G = 1024 * 1024; // KiB per GiB
const SIZE = 120 * G;

function exe(f, body) { writeFileSync(f, `#!/bin/bash\n${body}\n`); chmodSync(f, 0o755); }

/**
 * A fleet of fake hosts. spec[host] = { free (KiB) | df (raw df body) | down, docker ([{ id, repo, size, proj }],
 * one entry per `image ls` row) | null, cache (build cache Size string), du: { dir: KiB } }.
 */
const sha = (n) => `sha256:${String(n).repeat(64).slice(0, 64)}`;
function fleet(spec) {
  const d = fresh();
  for (const [h, s] of Object.entries(spec)) {
    const bin = join(d, 'bin', h); const home = join(d, 'home', h);
    mkdirSync(bin, { recursive: true }); mkdirSync(home, { recursive: true });
    const df = s.df ?? `Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 ${SIZE} ${SIZE - Math.round(s.free)} ${Math.round(s.free)} 90% /`;
    exe(join(bin, 'df'), `[ "$*" = "-Pk /" ] || exit 9\ncat <<'EOF'\n${df}\nEOF\nexit ${s.dfExit ?? 0}`);
    // ionice marks what it runs, so a test can see which remote reads ran at idle I/O priority
    exe(join(bin, 'ionice'), `[ "$1" = -c3 ] || exit 9\nshift\nexport UNDER_IONICE=1\nexec "$@"`);
    if (s.docker) {
      exe(join(bin, 'docker'), `echo "$1 \${UNDER_IONICE:-0}" >> "${join(d, `docker-calls-${h}`)}"
case "$1" in
  info) exit 0 ;;
  image) [ "$2" = ls ] && { cat <<'EOF'
${s.docker.map((i) => `${sha(i.id)}|${i.repo}|${i.size}`).join('\n')}
EOF
         exit 0; }
         [ "$2" = inspect ] && { cat <<'EOF'
${[...new Map(s.docker.map((i) => [i.id, `${sha(i.id)}|${i.proj ?? ''}`])).values()].join('\n')}
EOF
         exit 0; } ;;
  system) printf 'Images|1GB\\nBuild Cache|%s\\n' '${s.cache ?? '0B'}'; exit 0 ;;
esac
exit 1`);
    } else if (s.docker === null) {
      exe(join(bin, 'docker'), 'exit 1'); // installed but its daemon cannot be read
    }
    // du reports the configured size for a known dir and leaves a mark that it ran. A key starting ~/ is in the fake
    // host's home; an absolute key (a model dir) is placed under that home too, at the same tail
    const at = (k) => (k.startsWith('~/') ? join(home, k.slice(2)) : join(home, k));
    const du = Object.entries(s.du ?? {}).map(([k, v]) => `  "${at(k)}") echo "${v}	$2" ;;`).join('\n');
    exe(join(bin, 'du'), `touch "${join(d, `du-ran-${h}`)}"\ncase "$2" in\n${du}\n  *) exit 1 ;;\nesac`);
    for (const k of Object.keys(s.du ?? {})) mkdirSync(at(k), { recursive: true });
  }
  const down = Object.entries(spec).filter(([, s]) => s.down).map(([h]) => h);
  const ssh = join(d, 'ssh');
  exe(ssh, `h=$1; shift
case " ${down.join(' ')} " in *" $h "*) echo "ssh: connect to host $h port 22: No route to host" >&2; exit 255 ;; esac
export PATH="${join(d, 'bin')}/$h:$PATH" HOME="${join(d, 'home')}/$h"
# a host given no docker has none, whatever the test host itself has installed
[ -x "${join(d, 'bin')}/$h/docker" ] || export GATE_DISK_DOCKER=docker-not-on-this-fixture-host
# like ssh, the remote command is the arguments joined into one line for the remote shell
${Object.entries(spec).map(([h, s]) => `[ "$h" = ${h} ] && export GATE_DISK_IONICE=${s.noIonice ? 'ionice-not-on-this-fixture-host' : 'ionice'}`).join('\n')}
# a transport that misbehaves after or during the answer: extra output, a cut-off answer, an ssh exit code
${Object.entries(spec).filter(([, s]) => s.after !== undefined || s.cut || s.exit !== undefined).map(([h, s]) =>
    `if [ "$h" = ${h} ]; then bash -c "$*" | ${s.cut ? `head -n ${s.cut === true ? 1 : s.cut}` : 'cat'}; ${s.after !== undefined ? `printf '%s\\n' '${s.after}';` : ''} exit ${s.exit ?? 0}; fi`).join('\n')}
exec bash -c "$*"`);
  return { d, ssh, hosts: Object.keys(spec).join(' ') };
}
const check = (f, env = {}) => run('gate-host-disk.sh', { CHECK_DISK_SSH: f.ssh, CHECK_HOSTS: f.hosts, ...env });
const ranDu = (f, h) => existsSync(join(f.d, `du-ran-${h}`));

test('DISK: every host above 25 G is ok, each named with its free space; no consumer is read', () => {
  const f = fleet({ serialhub: { free: 56 * G }, gpu0: { free: 30 * G }, gpu1: { free: 25 * G } });
  const r = check(f);
  assert.match(r.line, LINE);
  assert.match(r.line, /^CHECK gate-host-disk ok · serialhub 56\.0G free; gpu0 30\.0G free; gpu1 25\.0G free, at \d\d:\d\d · /);
  for (const h of ['serialhub', 'gpu0', 'gpu1']) assert.equal(ranDu(f, h), false, `${h}: du ran on an ok host`);
});

test('DISK: under 25 G warns and names the top three consumers, largest first', () => {
  const f = fleet({
    serialhub: { free: 56 * G },
    gpu0: { free: 18.5 * G, du: { '~/.cache': 9 * G, '~/.claude/projects': 15 * G, '/MODELS': 2 * G, '~/models': 1 * G } },
  });
  const r = check(f, { CHECK_DISK_DIRS: `~/.cache ~/.claude/projects ${join(f.d, 'home', 'gpu0', 'MODELS')} ~/models` });
  assert.match(r.line, LINE);
  assert.match(r.line, /^CHECK gate-host-disk warn · gpu0 18\.5G free, under 25G: ~\/\.claude\/projects 15\.0G, ~\/\.cache 9\.0G, \S*MODELS 2\.0G; serialhub 56\.0G free, at /);
  assert.doesNotMatch(r.line, /~\/models/);
});

test('DISK: under 10 G fails, and a fail outranks a warn', () => {
  const f = fleet({ gpu0: { free: 15 * G, du: { '~/.cache': 3 * G } }, gpu1: { free: 4.9 * G, du: { '~/.cache': 1 * G } } });
  const r = check(f, { CHECK_DISK_DIRS: '~/.cache' });
  assert.match(r.line, /^CHECK gate-host-disk fail · gpu1 4\.9G free, under 10G: ~\/\.cache 1\.0G; gpu0 15\.0G free, under 25G: ~\/\.cache 3\.0G, at /);
});

test('DISK: the boundaries: exactly 10 G warns (not a fail), exactly 25 G is ok', () => {
  const f = fleet({ a: { free: 10 * G }, b: { free: 25 * G } });
  const r = check(f, { CHECK_DISK_DIRS: '~/.cache' });
  assert.match(r.line, /^CHECK gate-host-disk warn · a 10\.0G free, under 25G: no consumer read; b 25\.0G free, at /);
});

test('DISK: docker images are summed by compose project, else by repository, with the build cache', () => {
  const f = fleet({
    gpu1: {
      free: 14 * G,
      // image ls sizes (unpacked, decimal units); car-coop is listed under two tags and counts once
      docker: [
        { id: 1, repo: 'leihbase-app', size: '4.29GB', proj: 'leihbase' }, { id: 2, repo: 'leihbase-db', size: '2.15GB', proj: 'leihbase' },
        // docker's template prints "<no value>" for an image without the label (measured on a gate host)
        { id: 3, repo: 'car-coop-local-gate', size: '3.22GB', proj: '<no value>' }, { id: 3, repo: 'car-coop-local-gate', size: '3.22GB' },
        { id: 4, repo: '<none>', size: '1.07GB' }, { id: 5, repo: 'ruby', size: 'N/A' },
      ],
      cache: '8.075GB',
    },
  });
  const r = check(f, { CHECK_DISK_DIRS: '~/.cache' });
  // 6 GiB leihbase, 7.52 GiB build cache (8.075e9 bytes), 3 GiB car-coop
  assert.match(r.line, /^CHECK gate-host-disk warn · gpu1 14\.0G free, under 25G: docker build cache 7\.5G, docker compose:leihbase 6\.0G, docker image:car-coop-local-gate 3\.0G, at /);
});

test('DISK: a docker that cannot be read is named, never a silent zero', () => {
  const f = fleet({ gpu1: { free: 14 * G, docker: null, du: { '~/.cache': 2 * G } } });
  const r = check(f, { CHECK_DISK_DIRS: '~/.cache' });
  assert.match(r.line, /^CHECK gate-host-disk warn · gpu1 14\.0G free, under 25G: ~\/\.cache 2\.0G \(docker unreadable\), at /);
});

test('DISK: a host that does not answer is UNREAD and never ok; the others are still read', () => {
  const f = fleet({ serialhub: { free: 56 * G }, gpu0: { down: true, free: 0 }, gpu1: { free: 30 * G } });
  const r = check(f);
  assert.match(r.line, LINE);
  assert.match(r.line, /^CHECK gate-host-disk warn · gpu0 UNREAD \(no answer\); serialhub 56\.0G free; gpu1 30\.0G free, at /);
});

test('DISK: every host unread is a fail: the check saw nothing', () => {
  const f = fleet({ gpu0: { down: true, free: 0 }, gpu1: { down: true, free: 0 } });
  assert.match(check(f).line, /^CHECK gate-host-disk fail · gpu0 UNREAD \(no answer\); gpu1 UNREAD \(no answer\), at /);
});

test('DISK: an answer not in the probe shape is UNREAD, never a number guessed from it', () => {
  for (const df of ['Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 x y z 90% /', 'garbage', '']) {
    const f = fleet({ gpu0: { df } });
    assert.match(check(f).line, /^CHECK gate-host-disk fail · gpu0 UNREAD \(no free-space reading\), at /, JSON.stringify(df));
  }
});

test('DISK: a blank host list fails; an option-like host entry fails before any ssh', () => {
  const f = fleet({ gpu0: { free: 56 * G } });
  assert.match(check(f, { CHECK_HOSTS: '  ' }).line, /^CHECK gate-host-disk fail · no hosts to read \(CHECK_HOSTS is blank\)/);
  assert.match(check(f, { CHECK_HOSTS: 'gpu0 -oProxyCommand=x' }).line, /^CHECK gate-host-disk fail · bad host entry in CHECK_HOSTS/);
});

test('DISK: a bad threshold or dir entry fails rather than reading with a wrong rule', () => {
  const f = fleet({ gpu0: { free: 56 * G } });
  assert.match(check(f, { CHECK_DISK_WARN_G: '5' }).line, /^CHECK gate-host-disk fail · bad thresholds/);
  assert.match(check(f, { CHECK_DISK_FAIL_G: 'x' }).line, /^CHECK gate-host-disk fail · bad thresholds/);
  assert.match(check(f, { CHECK_DISK_DIRS: '~/.cache relative/dir' }).line, /^CHECK gate-host-disk fail · bad dir entry in CHECK_DISK_DIRS/);
});

test('DISK: the defaults are the three gate hosts and the documented thresholds', () => {
  const f = fleet({ serialhub: { free: 24 * G }, gpu0: { free: 9 * G }, gpu1: { free: 26 * G } });
  const r = run('gate-host-disk.sh', { CHECK_DISK_SSH: f.ssh, CHECK_DISK_DIRS: '~/.cache' });
  assert.match(r.line, /^CHECK gate-host-disk fail · gpu0 9\.0G free, under 10G: no consumer read; serialhub 24\.0G free, under 25G: no consumer read; gpu1 26\.0G free, at /);
});

// xreview #212 r1 (12-23): a reading counts only when the whole answer is the probe's and the transport ended cleanly
test('DISK: a valid reading over a transport that then fails (timeout 124, ssh 255, any non-zero) is UNREAD', () => {
  for (const [exit, why] of [[255, 'no answer'], [124, 'no answer'], [1, 'no free-space reading']]) {
    const f = fleet({ gpu0: { free: 56 * G, exit }, gpu1: { free: 56 * G } });
    assert.match(check(f).line, new RegExp(`^CHECK gate-host-disk warn · gpu0 UNREAD \\(${why.replace(/ /g, ' ')}\\); gpu1 56\\.0G free, at `), String(exit));
  }
});

test('DISK: an answer cut off before its end line is UNREAD, never a reading', () => {
  const f = fleet({ gpu0: { free: 56 * G, cut: true }, gpu1: { free: 56 * G } });
  assert.match(check(f).line, /^CHECK gate-host-disk warn · gpu0 UNREAD \(answer not in the probe shape\); gpu1 56\.0G free, at /);
  // a low host cut after its first consumer line: two well-formed lines and no end, so only the end line can tell
  const g = fleet({ gpu0: { free: 14 * G, cut: 2, du: { '~/.cache': 2 * G, '~/models': 1 * G } }, gpu1: { free: 56 * G } });
  assert.match(check(g, { CHECK_DISK_DIRS: '~/.cache ~/models' }).line,
    /^CHECK gate-host-disk warn · gpu0 UNREAD \(answer not in the probe shape\); gpu1 56\.0G free, at /);
});

test('DISK: any line outside the probe protocol makes the host UNREAD, healthy or low', () => {
  for (const free of [56 * G, 14 * G]) {
    const f = fleet({ gpu0: { free, after: 'garbage' }, gpu1: { free: 56 * G } });
    assert.match(check(f, { CHECK_DISK_DIRS: '~/.cache' }).line,
      /^CHECK gate-host-disk warn · gpu0 UNREAD \(answer not in the probe shape\); gpu1 56\.0G free, at /, String(free));
  }
});

test('DISK: the probe accepts only a whole df -Pk / record that exited 0', () => {
  const head = 'Filesystem 1024-blocks Used Available Capacity Mounted on';
  for (const df of [
    `garbage header\n/dev/sda1 ${SIZE} 0 ${56 * G} 50% /`,          // a header that is not df's
    `garbage header\n/dev/sda1 ${SIZE} 0 ${56 * G}`,                 // and a short record (r1 item 2's own example)
    `${head}\n/dev/sda1 ${SIZE} 0 ${56 * G} 50% /home`,              // another mount
    `${head}\n/dev/sda1 ${SIZE} 0 ${56 * G} 50%`,                    // a record cut short
    `${head}\n/dev/sda1 ${SIZE} 0 ${56 * G} 50% /\n/dev/sdb1 1 0 1 1% /`, // two records
  ]) {
    const f = fleet({ gpu0: { df } });
    assert.match(check(f).line, /^CHECK gate-host-disk fail · gpu0 UNREAD \(no free-space reading\), at /, JSON.stringify(df));
  }
  const f = fleet({ gpu0: { free: 56 * G, dfExit: 1 } });
  assert.match(check(f).line, /^CHECK gate-host-disk fail · gpu0 UNREAD \(no free-space reading\), at /, 'df exit 1');
});

test('DISK: every docker read runs at idle I/O priority, like du', () => {
  const f = fleet({ gpu1: { free: 14 * G, docker: [{ id: 1, repo: 'app', size: '2GB' }], cache: '1GB', du: { '~/.cache': 1 * G } } });
  check(f, { CHECK_DISK_DIRS: '~/.cache' });
  const calls = readFileSync(join(f.d, 'docker-calls-gpu1'), 'utf8').trim().split('\n');
  assert.ok(calls.length >= 3, calls.join('|'));
  for (const c of calls) assert.match(c, / 1$/, `docker ${c.split(' ')[0]} ran without ionice`);
});

test('DISK: a host without ionice still reads its consumers and says they ran without idle I/O priority', () => {
  const f = fleet({ gpu0: { free: 14 * G, noIonice: true, du: { '~/.cache': 2 * G } } });
  assert.match(check(f, { CHECK_DISK_DIRS: '~/.cache' }).line,
    /^CHECK gate-host-disk warn · gpu0 14\.0G free, under 25G: ~\/\.cache 2\.0G \(no idle I\/O priority\), at /);
});

test('DISK: every timeout escalates to KILL, and the probe has a deadline on the host itself', () => {
  for (const s of ['gate-host-disk.sh', 'gate-host-disk-probe.sh']) {
    const t = readFileSync(join(import.meta.dirname, '..', 'scripts', 'checks', s), 'utf8');
    const bare = t.split('\n').filter((l) => !/^\s*#/.test(l) && /\btimeout [0-9]/.test(l));
    assert.deepEqual(bare, [], `${s}: a timeout without -k`);
  }
  const c = readFileSync(join(import.meta.dirname, '..', 'scripts', 'checks', 'gate-host-disk.sh'), 'utf8');
  assert.match(c, /remote="timeout -k [0-9]+ [0-9]+ bash -s --/);
});
