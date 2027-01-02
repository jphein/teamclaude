// scripts/checks/gate-host-disk.sh: root free space on the gate hosts (Flow e6539510). Under 10 G fails, under 25 G
// warns, and a host that warns or fails is named with its top consumers (docker images as one sum, the build
// cache, ~/.cache, model dirs). A host that does not answer is UNREAD, never ok. The tests stand in a fake ssh
// (CHECK_DISK_SSH) that runs the real probe script locally with a per-host PATH of fake df, docker and du.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, chmodSync, existsSync, readFileSync, readdirSync, symlinkSync, readlinkSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fresh, run, LINE } from '../test-helpers/checks-harness.js';
import { tmpDirSync } from '../test-helpers/tmp.js';

const G = 1024 * 1024; // KiB per GiB
const SIZE = 120 * G;

function exe(f, body) { writeFileSync(f, `#!/bin/bash\n${body}\n`); chmodSync(f, 0o755); }

/**
 * A fleet of fake hosts. spec[host] = { free (KiB) | df (raw df body) | down, docker ([{ id, repo, size }], one
 * entry per `image ls` row; repo is what a real image carries, which the probe must never ask for) | null, cache
 * (build cache Size string), du: { dir: KiB, or a shell body that answers in du's place ($2 is the dir) } }.
 */
const sha = (n) => `sha256:${String(n).repeat(64).slice(0, 64)}`;
// Flow bc9dd414: a fleet's fixtures live in their own short private dir (0700, removed at exit), whatever TMPDIR is.
// The rows put absolute dirs under a fixture home into CHECK_DISK_DIRS, which the check caps at 100 chars, so under a
// long TMPDIR (a gate's run dir) they read "bad dir entry" and failed.
const SHORT = tmpDirSync('/tmp/tcd-');
let fixtures = 0;
const fixture = () => { const d = join(SHORT, `f${fixtures++}`); mkdirSync(d, { recursive: true }); return d; };
function fleet(spec) {
  const d = fixture();
  for (const [h, s] of Object.entries(spec)) {
    const bin = join(d, 'bin', h); const home = join(d, 'home', h);
    mkdirSync(bin, { recursive: true }); mkdirSync(home, { recursive: true });
    const df = s.df ?? `Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 ${SIZE} ${SIZE - Math.round(s.free)} ${Math.round(s.free)} 90% /`;
    exe(join(bin, 'df'), s.dfRaw !== undefined
      ? `[ "$*" = "-Pk /" ] || exit 9\nprintf '${s.dfRaw}'\nexit 0`
      : `[ "$*" = "-Pk /" ] || exit 9\ncat <<'EOF'\n${df}\nEOF\nexit ${s.dfExit ?? 0}`);
    // ionice marks what it runs, so a test can see which remote reads ran at idle I/O priority
    exe(join(bin, 'ionice'), `[ "$1" = -c3 ] || exit 9\nshift\nexport UNDER_IONICE=1\nexec "$@"`);
    if (s.docker) {
      // xreview #216 r1 point 4: a strict fake. It answers only the exact calls the probe may make, each in the field
      // shape real docker prints for that template (image ls with {{.ID}}|{{.Size}}: the full ID and the size, nothing
      // else). Any other call (another subcommand, another template: a repository, {{json .}}, image inspect) leaves a
      // marker check() asserts absent, and exits 97.
      exe(join(bin, 'docker'), `echo "$1 \${UNDER_IONICE:-0}" >> "${join(d, `docker-calls-${h}`)}"
case "$*" in
  info) exit 0 ;;
  'image ls --no-trunc --format {{.ID}}|{{.Size}}') cat <<'EOF'
${s.docker.map((i) => `${sha(i.id)}|${i.size}`).join('\n')}
EOF
    printf '${s.lsAfter ?? ''}'; exit 0 ;;
  'system df --format {{.Type}}|{{.Size}}') ${s.sdfRaw !== undefined ? `printf '${s.sdfRaw}'` : s.sdf === 'unterminated' ? `printf 'Images|1GB\\nBuild Cache|%s' '${s.cache ?? '0B'}'` : s.sdf === 'nocache' ? "printf 'Images|1GB\\n'" : `printf 'Images|1GB\\nBuild Cache|%s\\n' '${s.cache ?? '0B'}'`}; printf '${s.sdfAfter ?? ''}'; exit ${s.sdfExit ?? 0} ;;
esac
printf '%s\\n' "$*" >> "${join(d, `docker-unexpected-${h}`)}"
exit 97`);
    } else if (s.docker === null) {
      exe(join(bin, 'docker'), 'exit 1'); // installed but its daemon cannot be read
    }
    // du reports the configured size for a known dir and leaves a mark that it ran. A key starting ~/ is in the fake
    // host's home; an absolute key (a model dir) is placed under that home too, at the same tail
    const at = (k) => (k.startsWith('~/') ? join(home, k.slice(2)) : join(home, k));
    const du = Object.entries(s.du ?? {}).map(([k, v]) => `  "${at(k)}") ${typeof v === 'string' ? v : `echo "${v}	$2"`}; exit ${s.duExit ?? 0} ;;`).join('\n');
    if (!s.realDu) exe(join(bin, 'du'), `touch "${join(d, `du-ran-${h}`)}"\ncase "$2" in\n${du}\n  *) exit 1 ;;\nesac`);
    for (const k of Object.keys(s.du ?? {})) mkdirSync(at(k), { recursive: true });
  }
  const down = Object.entries(spec).filter(([, s]) => s.down).map(([h]) => h);
  const ssh = join(d, 'ssh');
  exe(ssh, `echo "$1" >> "${join(d, 'ssh-calls')}"
h=$1; shift
case " ${down.join(' ')} " in *" $h "*) echo "ssh: connect to host $h port 22: No route to host" >&2; exit 255 ;; esac
export PATH="${join(d, 'bin')}/$h:$PATH" HOME="${join(d, 'home')}/$h"
# a host given no docker has none, whatever the test host itself has installed
[ -x "${join(d, 'bin')}/$h/docker" ] || export GATE_DISK_DOCKER=docker-not-on-this-fixture-host
# like ssh, the remote command is the arguments joined into one line for the remote shell
${Object.entries(spec).map(([h, s]) => `[ "$h" = ${h} ] && export GATE_DISK_IONICE=${s.noIonice ? 'ionice-not-on-this-fixture-host' : 'ionice'}`).join('\n')}
# a transport that answers with raw bytes of its own (a printf format) in place of the probe's
${Object.entries(spec).filter(([, s]) => s.answer !== undefined).map(([h, s]) =>
    `if [ "$h" = ${h} ]; then cat >/dev/null; printf '${s.answer}'; exit 0; fi`).join('\n')}
# a transport that misbehaves after or during the answer: extra output, a cut-off answer, an ssh exit code
${Object.entries(spec).filter(([, s]) => s.after !== undefined || s.cut || s.exit !== undefined).map(([h, s]) =>
    `if [ "$h" = ${h} ]; then bash -c "$*" | ${s.cut ? `head -n ${s.cut === true ? 1 : s.cut}` : 'cat'}; ${s.after !== undefined ? `printf '%s\\n' '${s.after}';` : ''} exit ${s.exit ?? 0}; fi`).join('\n')}
exec bash -c "$*"`);
  return { d, ssh, hosts: Object.keys(spec).join(' ') };
}
// every docker call the fake did not expect, per host ("docker-unexpected-<host>: <args>")
const unexpectedDocker = (f) => readdirSync(f.d).filter((n) => n.startsWith('docker-unexpected-'))
  .map((n) => `${n}: ${readFileSync(join(f.d, n), 'utf8').trim()}`);
const check = (f, env = {}) => {
  const r = run('gate-host-disk.sh', { CHECK_DISK_SSH: f.ssh, CHECK_HOSTS: f.hosts, ...env });
  assert.deepEqual(unexpectedDocker(f), [], 'the probe made a docker call outside its allowed set');
  return r;
};
const ranDu = (f, h) => existsSync(join(f.d, `du-ran-${h}`));
const sshCalls = (f) => (existsSync(join(f.d, 'ssh-calls')) ? readFileSync(join(f.d, 'ssh-calls'), 'utf8').trim().split('\n') : []);
const dockerCalls = (f, h) => (existsSync(join(f.d, `docker-calls-${h}`)) ? readFileSync(join(f.d, `docker-calls-${h}`), 'utf8').trim().split('\n') : []);

test('DISK: every host above 25 G is ok, each named with its free space; no consumer is read', () => {
  // each host has docker (the strict fake, which logs every call) and a dir: an ok host reads neither (xreview #216 r2 #4)
  const img = [{ id: 1, repo: 'registry.example/team/app', size: '1GB' }];
  const f = fleet({ serialhub: { free: 56 * G, docker: img, du: { '~/.cache': G } }, gpu0: { free: 30 * G, docker: img, du: { '~/.cache': G } },
    gpu1: { free: 25 * G, docker: img, du: { '~/.cache': G } } });
  const r = check(f, { CHECK_DISK_DIRS: '~/.cache' });
  assert.match(r.line, LINE);
  assert.match(r.line, /^CHECK gate-host-disk ok · serialhub 56\.0G free; gpu0 30\.0G free; gpu1 25\.0G free, at \d\d:\d\d · /);
  for (const h of ['serialhub', 'gpu0', 'gpu1']) {
    assert.equal(ranDu(f, h), false, `${h}: du ran on an ok host`);
    assert.deepEqual(dockerCalls(f, h), [], `${h}: docker ran on an ok host`);
  }
  assert.deepEqual(sshCalls(f).sort(), ['gpu0', 'gpu1', 'serialhub'], 'each host was asked once');
  // the control: the same fleet, one host low, reads that host's docker and dir
  const g = fleet({ gpu0: { free: 14 * G, docker: img, du: { '~/.cache': G } } });
  check(g, { CHECK_DISK_DIRS: '~/.cache' });
  assert.ok(dockerCalls(g, 'gpu0').length >= 2 && ranDu(g, 'gpu0'), 'a low host reads its consumers');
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

// xreview #216 r1 point 2 (decision): the line names no docker name of any kind, a compose project's included.
// Every image is one "docker images" sum, by ID and size alone.
test('DISK: docker images are one sum, whatever their project, repository or tag, beside the build cache', () => {
  const f = fleet({
    gpu1: {
      free: 14 * G,
      // image ls sizes (unpacked, decimal units); image 3 is listed under two tags and counts once; 5 has no size
      docker: [
        { id: 1, repo: 'shop-app', size: '4.29GB' }, { id: 2, repo: 'shop-db', size: '2.15GB' },
        { id: 3, repo: 'example-local-gate', size: '3.22GB' }, { id: 3, repo: 'example-local-gate', size: '3.22GB' },
        { id: 4, repo: '<none>', size: '1.07GB' }, { id: 5, repo: 'ruby', size: 'N/A' },
      ],
      cache: '8.075GB',
    },
  });
  const r = check(f, { CHECK_DISK_DIRS: '~/.cache' });
  // 10.73e9 bytes of images = 9.99 GiB; 7.52 GiB build cache (8.075e9 bytes)
  assert.match(r.line, /^CHECK gate-host-disk warn · gpu1 14\.0G free, under 25G: docker images 10\.0G, docker build cache 7\.5G, at /, r.line);
  assert.doesNotMatch(r.line, /compose|shop|example-local-gate|untagged|ruby|docker image:/);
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

// xreview #212 r2 (12-23): bytes are checked before bash reads them; df's whole record must be a possible one; a docker
// read that fails after the listing is named, never a quiet partial report
test('DISK: a NUL or a trailing blank line in the answer makes the host UNREAD, never a clean reading', () => {
  for (const answer of [
    `free_kb ${56 * G} size_kb ${SIZE}\\nend\\n\\000`,       // a NUL after end
    `free_kb ${56 * G} size_kb ${SIZE}\\nend\\n\\n\\n`,       // blank lines after end
    `free_kb 5\\000${56 * G} size_kb ${SIZE}\\nend\\n`,      // a NUL inside the reading
  ]) {
    const f = fleet({ gpu0: { answer }, gpu1: { free: 56 * G } });
    assert.match(check(f).line, /^CHECK gate-host-disk warn · gpu0 UNREAD \((no free-space reading|answer not in the probe shape)\); gpu1 56\.0G free, at /, JSON.stringify(answer));
  }
});

test('DISK: the probe refuses a df record holding a NUL or followed by a blank line', () => {
  const head = 'Filesystem 1024-blocks Used Available Capacity Mounted on';
  for (const s of [
    { dfRaw: `${head}\\n/dev/sda1 ${SIZE} 0 5\\0008720256 54%% /\\n` },   // 5<NUL>8720256 must not read as 58720256
    { df: `${head}\n/dev/sda1 ${SIZE} 0 ${56 * G} 54% /\n` },               // a blank line after the record
  ]) {
    const f = fleet({ gpu0: s });
    assert.match(check(f).line, /^CHECK gate-host-disk fail · gpu0 UNREAD \(no free-space reading\), at /, JSON.stringify(s));
  }
});

test('DISK: a df record that cannot be true is refused: Capacity not N%, Available or Used over the size', () => {
  const head = 'Filesystem 1024-blocks Used Available Capacity Mounted on';
  for (const df of [
    `${head}\n/dev/sda1 1 0 58720256 garbage /`,               // r2's own example
    `${head}\n/dev/sda1 ${SIZE} 0 ${56 * G} 5 /`,              // a partial Capacity
    `${head}\n/dev/sda1 1 0 58720256 50% /`,                    // Available over the size
    `${head}\n/dev/sda1 ${SIZE} ${SIZE + 1} 0 100% /`,         // Used over the size
    `${head}\n/dev/sda1 0 0 0 0% /`,                            // no size at all
  ]) {
    const f = fleet({ gpu0: { df } });
    assert.match(check(f).line, /^CHECK gate-host-disk fail · gpu0 UNREAD \(no free-space reading\), at /, JSON.stringify(df));
  }
  // and the check holds the same line: a reading with more free than size is not a reading
  for (const answer of [`free_kb 58720256 size_kb 1\\nend\\n`, `free_kb 0 size_kb 0\\nend\\n`]) {
    const f = fleet({ gpu0: { answer } });
    assert.match(check(f).line, /^CHECK gate-host-disk fail · gpu0 UNREAD \(no free-space reading\), at /, answer);
  }
});

test('DISK: a docker read that fails after the image list is named (docker unreadable), never a quiet partial report', () => {
  const img = [{ id: 1, repo: 'app', size: '2GB' }];
  for (const s of [
    { sdfExit: 1 },              // system df fails: the build cache would vanish
    { sdf: 'nocache' },          // system df answers without its Build Cache row
  ]) {
    const f = fleet({ gpu1: { free: 14 * G, docker: img, cache: '1GB', du: { '~/.cache': 1 * G }, ...s } });
    assert.match(check(f, { CHECK_DISK_DIRS: '~/.cache' }).line,
      /^CHECK gate-host-disk warn · gpu1 14\.0G free, under 25G: .*\(docker unreadable\), at /, JSON.stringify(s));
  }
  // the healthy read of the same host names no such thing
  const f = fleet({ gpu1: { free: 14 * G, docker: img, cache: '1GB', du: { '~/.cache': 1 * G } } });
  assert.match(check(f, { CHECK_DISK_DIRS: '~/.cache' }).line,
    /^CHECK gate-host-disk warn · gpu1 14\.0G free, under 25G: docker images 1\.9G, ~\/\.cache 1\.0G, docker build cache 0\.9G, at /);
});

test('DISK: the probe alone refuses an impossible df record: exit 3 and nothing printed (each end guards it)', () => {
  const head = 'Filesystem 1024-blocks Used Available Capacity Mounted on';
  const probe = join(import.meta.dirname, '..', 'scripts', 'checks', 'gate-host-disk-probe.sh');
  for (const df of [
    `${head}\n/dev/sda1 1 0 58720256 50% /`,              // Available over the size
    `${head}\n/dev/sda1 ${SIZE} ${SIZE + 1} 0 100% /`,   // Used over the size
    `${head}\n/dev/sda1 0 0 0 0% /`,                      // no size
  ]) {
    const f = fleet({ gpu0: { df } });
    const r = spawnSync('bash', [probe, String(25 * G)], {
      encoding: 'utf8', env: { PATH: `${join(f.d, 'bin', 'gpu0')}:${process.env.PATH}`, HOME: join(f.d, 'home', 'gpu0') },
    });
    assert.equal(r.status, 3, JSON.stringify(df));
    assert.equal(r.stdout, '', JSON.stringify(df));
  }
});

// xreview #212 r3 (12-23): the df capture is exactly two terminated lines with no NUL; every docker capture keeps its
// tail and every row is checked before it is counted; consumer labels are made safe on the host
test('DISK: the probe refuses an unterminated extra df line and a NUL anywhere in the record', () => {
  const head = 'Filesystem 1024-blocks Used Available Capacity Mounted on';
  for (const dfRaw of [
    `${head}\\n/dev/sda1 ${SIZE} 0 ${56 * G} 54%% /\\ngarbage`,      // an extra line with no newline
    `${head}\\n/dev/sda\\0001 ${SIZE} 0 ${56 * G} 54%% /\\n`,         // a NUL in the filesystem field
    `${head}\\n/dev/sda1 ${SIZE} 0 ${56 * G} 54%% /`,                // the record itself unterminated
  ]) {
    const f = fleet({ gpu0: { dfRaw } });
    assert.match(check(f).line, /^CHECK gate-host-disk fail · gpu0 UNREAD \(no free-space reading\), at /, JSON.stringify(dfRaw));
  }
});

test('DISK: a blank record in a docker answer, at the end or inside, is a partial read', () => {
  const img = [{ id: 1, repo: 'app', size: '2GB' }];
  for (const s of [
    { lsAfter: '\\n' },                                    // a blank line after the image list
    { lsAfter: `\\n${sha(1)}|2GB\\n` },                   // a blank record inside it (the row after is a known image)
    { sdfAfter: '\\n\\n' },                                // blank lines after system df
  ]) {
    const f = fleet({ gpu1: { free: 14 * G, docker: img, cache: '1GB', du: { '~/.cache': 1 * G }, ...s } });
    assert.match(check(f, { CHECK_DISK_DIRS: '~/.cache' }).line,
      /^CHECK gate-host-disk warn · gpu1 14\.0G free, under 25G: .*\(docker unreadable\), at /, JSON.stringify(s));
  }
});

test('DISK: a second row for a known image is still checked: a bad size there is a partial read', () => {
  const f = fleet({ gpu1: { free: 14 * G, docker: [{ id: 1, repo: 'app', size: '2GB' }, { id: 1, repo: 'app', size: 'garbage' }], cache: '1GB' } });
  assert.match(check(f, { CHECK_DISK_DIRS: '~/.cache' }).line,
    /^CHECK gate-host-disk warn · gpu1 14\.0G free, under 25G: .*\(docker unreadable\), at /);
});

test('DISK: docker images are read by ID and size alone: a repository past any bound changes nothing, never UNREAD', () => {
  const f = fleet({ gpu0: { free: 5 * G, cache: '0B', docker: [
    { id: 1, repo: 'a,b|c', size: '2GB' }, { id: 2, repo: 'x'.repeat(150), size: '1GB' },
  ] } });
  const r = check(f, { CHECK_DISK_DIRS: '~/.cache' });
  assert.match(r.line, /^CHECK gate-host-disk fail · gpu0 5\.0G free, under 10G: docker images 2\.8G, at /, r.line);
});

test('DISK: a dir entry past 100 characters fails as a bad entry, before any ssh', () => {
  const f = fleet({ gpu0: { free: 56 * G } });
  assert.match(check(f, { CHECK_DISK_DIRS: `~/${'d'.repeat(100)}` }).line, /^CHECK gate-host-disk fail · bad dir entry in CHECK_DISK_DIRS/);
});

// xreview #212 r4 (12-23): an answer ends in a terminated end line; a docker answer ends in a newline; a size no disk
// holds is a partial docker read, never a reason to unread the host
test('DISK: an answer whose end line is unterminated is UNREAD', () => {
  const f = fleet({ gpu0: { answer: `free_kb ${56 * G} size_kb ${SIZE}\\nend` }, gpu1: { free: 56 * G } });
  assert.match(check(f).line, /^CHECK gate-host-disk warn · gpu0 UNREAD \(answer not in the probe shape\); gpu1 56\.0G free, at /);
});

test('DISK: an unterminated docker answer is a partial read', () => {
  const f = fleet({ gpu1: { free: 14 * G, docker: [{ id: 1, repo: 'app', size: '2GB' }], cache: '1GB', sdf: 'unterminated' } });
  assert.match(check(f, { CHECK_DISK_DIRS: '~/.cache' }).line,
    /^CHECK gate-host-disk warn · gpu1 14\.0G free, under 25G: .*\(docker unreadable\), at /);
});

test('DISK: a docker size no disk holds marks docker unreadable; the failing host still fails', () => {
  for (const s of [{ docker: [{ id: 1, repo: 'big', size: '999999999TB' }] }, { docker: [{ id: 1, repo: 'app', size: '2GB' }], cache: '999999999TB' }]) {
    const f = fleet({ gpu0: { free: 5 * G, ...s }, gpu1: { free: 56 * G } });
    const r = check(f, { CHECK_DISK_DIRS: '~/.cache' });
    assert.match(r.line, /^CHECK gate-host-disk fail · gpu0 5\.0G free, under 10G: .*\(docker unreadable\); gpu1 56\.0G free, at /, JSON.stringify(s));
  }
});

// xreview #212 r5 (12-23): a negative Available is a full disk, not garbage; Used and Available together fit the size;
// every system df row is a known type with a size
test('DISK: a negative Available (reserved space used up) is 0 free and fails, never UNREAD', () => {
  const df = `Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 ${SIZE} ${SIZE - 1000} -1024 101% /`;
  const f = fleet({ gpu0: { df }, gpu1: { free: 56 * G } });
  assert.match(check(f, { CHECK_DISK_DIRS: '~/.cache' }).line, /^CHECK gate-host-disk fail · gpu0 0\.0G free, under 10G\b.*; gpu1 56\.0G free, at /);
});

test('DISK: a df record whose Used and Available overrun the size is refused', () => {
  const head = 'Filesystem 1024-blocks Used Available Capacity Mounted on';
  for (const df of [`${head}\n/dev/sda1 ${SIZE} ${SIZE} ${56 * G} 100% /`, `${head}\n/dev/sda1 ${SIZE} ${SIZE - 1} 2 99% /`]) {
    const f = fleet({ gpu0: { df } });
    assert.match(check(f).line, /^CHECK gate-host-disk fail · gpu0 UNREAD \(no free-space reading\), at /, df);
  }
});

test('DISK: every system df row is a known type with a size, else docker is a partial read', () => {
  for (const sdfRaw of ['Images|garbage\\nBuild Cache|0B\\n', 'nonsense|1GB\\nBuild Cache|0B\\n', 'Images|1GB|x\\nBuild Cache|0B\\n']) {
    const f = fleet({ gpu1: { free: 14 * G, docker: [{ id: 1, repo: 'app', size: '2GB' }], sdfRaw } });
    assert.match(check(f, { CHECK_DISK_DIRS: '~/.cache' }).line,
      /^CHECK gate-host-disk warn · gpu1 14\.0G free, under 25G: .*\(docker unreadable\), at /, sdfRaw);
  }
  const f = fleet({ gpu1: { free: 14 * G, docker: [{ id: 1, repo: 'app', size: '2GB' }],
    sdfRaw: 'Images|32.63GB\\nContainers|3.967GB\\nLocal Volumes|2.181GB\\nBuild Cache|8.075GB\\n' } });
  const line = check(f, { CHECK_DISK_DIRS: '~/.cache' }).line;
  assert.doesNotMatch(line, /docker unreadable/, line);   // the four real row types, as docker 29 prints them
  assert.match(line, /docker build cache 7\.5G/, line);
});

// xreview #212 r6 (12-23): df numbers are decimal even with a leading zero; the docker bound is on the total; the
// other system df rows are bounded too
test('DISK: a leading zero in a df number is decimal, never octal', () => {
  const head = 'Filesystem 1024-blocks Used Available Capacity Mounted on';
  // 0100000000 read as octal is 16777216 and would fit; as decimal Used + Available overruns the size
  let f = fleet({ gpu0: { df: `${head}\n/dev/sda1 ${SIZE} 0100000000 50000000 50% /` } });
  assert.match(check(f).line, /^CHECK gate-host-disk fail · gpu0 UNREAD \(no free-space reading\), at /);
  // 080000000 is no octal number at all: a valid record, not an arithmetic error
  f = fleet({ gpu0: { df: `${head}\n/dev/sda1 ${SIZE} 080000000 ${40 * G} 66% /` } });
  assert.match(check(f).line, /^CHECK gate-host-disk ok · gpu0 40\.0G free, at /);
});

test('DISK: the docker bound is on the total; a system df row no disk holds is a partial read', () => {
  const two = [{ id: 1, repo: 'a', size: '600TB' }, { id: 2, repo: 'b', size: '600TB' }];   // each under 1 PB, 1.2 PB together
  for (const s of [{ docker: two }, { docker: [{ id: 1, repo: 'app', size: '2GB' }], sdfRaw: 'Images|999999999TB\\nBuild Cache|0B\\n' }]) {
    const f = fleet({ gpu0: { free: 5 * G, ...s }, gpu1: { free: 56 * G } });
    assert.match(check(f, { CHECK_DISK_DIRS: '~/.cache' }).line,
      /^CHECK gate-host-disk fail · gpu0 5\.0G free, under 10G: .*\(docker unreadable\); gpu1 56\.0G free, at /, JSON.stringify(s));
  }
});

// xreview #212 r7 (12-23): du exiting non-zero (a subtree it could not read, a timeout after its first line) printed a
// partial total as a whole one; now no size, and the host says a dir went unread
test('DISK: a du that fails or reads in part gives no size, and says a dir went unread', () => {
  for (const duExit of [1, 124]) {
    const f = fleet({ gpu1: { free: 14 * G, du: { '~/.cache': 2 * G, '~/models': 3 * G }, duExit } });
    const line = check(f, { CHECK_DISK_DIRS: '~/.cache ~/models' }).line;
    assert.match(line, /^CHECK gate-host-disk warn · gpu1 14\.0G free, under 25G: no consumer read \(dir unreadable\), at /, `${duExit}: ${line}`);
  }
  // a failing host still fails, with the note
  const f = fleet({ gpu0: { free: 5 * G, du: { '~/.cache': 2 * G }, duExit: 1 }, gpu1: { free: 56 * G } });
  assert.match(check(f, { CHECK_DISK_DIRS: '~/.cache' }).line,
    /^CHECK gate-host-disk fail · gpu0 5\.0G free, under 10G: no consumer read \(dir unreadable\); gpu1 56\.0G free, at /);
});

// xreview #212 r8 (12-23): a du that exits 0 with more than one record, an unterminated record, a NUL in the size or
// another path gave a size from its first field; now only one terminated "<KiB>\t<dir>" record is a size
test('DISK: a du answer that is not exactly one record for the dir gives no size', () => {
  for (const body of [
    `printf '2097152\\t%s\\njunk\\n' "$2"`,           // a second line
    `printf '2097152\\t%s' "$2"`,                     // unterminated
    `printf '20\\00097152\\t%s\\n' "$2"`,             // a NUL in the size
    `printf '2097152\\t/elsewhere\\n'`,               // another path
    `printf '2097152 %s\\n' "$2"`,                    // a space, not a tab
  ]) {
    const f = fleet({ gpu1: { free: 14 * G, du: { '~/.cache': body } } });
    const line = check(f, { CHECK_DISK_DIRS: '~/.cache' }).line;
    assert.match(line, /^CHECK gate-host-disk warn · gpu1 14\.0G free, under 25G: no consumer read \(dir unreadable\), at /, `${body}: ${line}`);
  }
  // the control: one terminated record reads
  const f = fleet({ gpu1: { free: 14 * G, du: { '~/.cache': `printf '2097152\\t%s\\n' "$2"` } } });
  assert.match(check(f, { CHECK_DISK_DIRS: '~/.cache' }).line, /^CHECK gate-host-disk warn · gpu1 14\.0G free, under 25G: ~\/\.cache 2\.0G, at /);
});

// xreview #212 r8: an unread host's notes were left set for the next host
test('DISK: a note on a host read as UNREAD does not mark the next host', () => {
  const f = fleet({
    gpu0: { answer: `free_kb ${G} size_kb ${SIZE}\\nnote dir unreadable\\nnote no idle io priority\\ngarbage\\nend\\n` },
    gpu1: { free: 14 * G, du: { '~/.cache': 2 * G } },
  });
  const line = check(f, { CHECK_DISK_DIRS: '~/.cache' }).line;
  assert.match(line, /gpu1 14\.0G free, under 25G: ~\/\.cache 2\.0G[,;]/, line);
  assert.match(line, /gpu0 UNREAD/, line);
});

// xreview #212 r9 (12-23): [ -d ] is false both for a dir that is not there and for one whose parent we may not enter;
// only the first is skipped
test('DISK: a dir behind a parent the probe cannot enter is unread, not absent', (t) => {
  if (process.getuid?.() === 0) { t.skip('root enters any dir'); return; }
  const f = fleet({ gpu1: { free: 14 * G, du: { '/locked/models': 3 * G, '~/.cache': 2 * G } } });
  const locked = join(f.d, 'home', 'gpu1', 'locked');
  const dirs = `~/.cache ${join(locked, 'models')} ${join(f.d, 'home', 'gpu1', 'absent', 'models')}`;
  chmodSync(locked, 0o000);
  try {
    const line = check(f, { CHECK_DISK_DIRS: dirs }).line;
    assert.match(line, /^CHECK gate-host-disk warn · gpu1 14\.0G free, under 25G: ~\/\.cache 2\.0G \(dir unreadable\), at /, line);
  } finally { chmodSync(locked, 0o755); }
  // the control: a dir that is not there, under a parent we can enter, is skipped without a note
  const g = fleet({ gpu1: { free: 14 * G, du: { '~/.cache': 2 * G } } });
  assert.match(check(g, { CHECK_DISK_DIRS: `~/.cache ${join(g.d, 'home', 'gpu1', 'absent', 'models')}` }).line,
    /^CHECK gate-host-disk warn · gpu1 14\.0G free, under 25G: ~\/\.cache 2\.0G, at /);
});

// xreview #212 r10: a trailing slash made [ -e file/ ] false, so an existing non-dir read as absent
test('DISK: a dir entry with a trailing slash that names a file is unread, not absent', () => {
  for (const kind of ['file', 'link to a file']) {
    const f = fleet({ gpu1: { free: 14 * G, du: { '~/.cache': 2 * G } } });
    const home = join(f.d, 'home', 'gpu1');
    writeFileSync(join(home, 'plain'), 'x');
    if (kind !== 'file') symlinkSync(join(home, 'plain'), join(home, 'linked'));
    const entry = join(home, kind === 'file' ? 'plain' : 'linked') + '/';
    const line = check(f, { CHECK_DISK_DIRS: `~/.cache ${entry}` }).line;
    assert.match(line, /^CHECK gate-host-disk warn · gpu1 14\.0G free, under 25G: ~\/\.cache 2\.0G \(dir unreadable\), at /, `${kind}: ${line}`);
  }
  // the control: a trailing slash on a dir that is not there is still absent
  const g = fleet({ gpu1: { free: 14 * G, du: { '~/.cache': 2 * G } } });
  assert.match(check(g, { CHECK_DISK_DIRS: `~/.cache ${join(g.d, 'home', 'gpu1', 'nothing')}/` }).line,
    /^CHECK gate-host-disk warn · gpu1 14\.0G free, under 25G: ~\/\.cache 2\.0G, at /);
});

// xreview #212 r11 (12-23): an inspect label that is not one valid JSON string ("a"junk", an escape JSON has not) was
// cut and made safe as if read; now it makes the docker read partial
// xreview #212 r11: du without -H measured a configured symlink to a dir as the link (0 KiB), read as complete;
// this host runs the real du
test('DISK: a configured dir that is a symlink is measured at its target (real du)', () => {
  const f = fleet({ gpu1: { free: 14 * G, realDu: true } });
  const home = join(f.d, 'home', 'gpu1');
  mkdirSync(join(home, 'target'), { recursive: true }); mkdirSync(join(home, '.cache'), { recursive: true });
  writeFileSync(join(home, 'target', 'big'), Buffer.alloc(4 * 1024 * 1024, 1));
  writeFileSync(join(home, '.cache', 'small'), Buffer.alloc(64 * 1024, 1));
  symlinkSync(join(home, 'target'), join(home, 'models'));
  const line = check(f, { CHECK_DISK_DIRS: '~/.cache ~/models' }).line;
  assert.match(line, /under 25G: ~\/models [0-9.]+[MG], ~\/\.cache /, line);   // the target's 4 MiB first
});

// The CHECK never names a docker name of any kind (its line is public; a private registry's name is not, and a compose
// project's name may be the same text): every image is one "docker images" sum.
const PRIVATE = /registry\.example|:5000|team\/|\bapp\b|\bsvc\b|1\.4\.2|docker image:|compose|stack/;
test('DISK: an image from a private registry, in a compose project or not, is never named: docker images is one sum', () => {
  const f = fleet({ gpu1: { free: 14 * G, cache: '0B', docker: [
    { id: 1, repo: 'registry.example:5000/team/app', size: '7.9GB' },
    { id: 1, repo: 'registry.example:5000/team/app', size: '7.9GB' },          // the same image under a second tag: once
    { id: 2, repo: '<none>', size: '1.07GB' },
    { id: 3, repo: 'registry.example:5000/team/svc', size: '2.15GB' },
  ] } });
  const r = check(f, { CHECK_DISK_DIRS: '~/.cache' });
  // 7.9e9 + 1.07e9 + 2.15e9 bytes = 10.36 GiB
  assert.match(r.line, /^CHECK gate-host-disk warn · gpu1 14\.0G free, under 25G: docker images 10\.4G, at /, r.line);
  assert.doesNotMatch(r.line, PRIVATE, r.line);
});

test('DISK: the probe never asks docker for a tag, and names no repository in any line it prints', () => {
  const probe = readFileSync(join(import.meta.dirname, '..', 'scripts', 'checks', 'gate-host-disk-probe.sh'), 'utf8');
  assert.doesNotMatch(probe, /\{\{\.Tag\}\}/);
  assert.doesNotMatch(probe, /\{\{\.Repository\}\}/);
  assert.doesNotMatch(probe, /key = "docker image:"/);
});

test('DISK: a legacy "docker image:" or "docker compose:" line from a host folds into docker images, never shown', () => {
  const f = fleet({ gpu0: { answer: `free_kb ${14 * G} size_kb ${SIZE}\\nuse ${3 * G} docker image:registry.example/team/app\\nuse ${G} docker image:untagged\\nuse ${2 * G} docker compose:stack\\nuse ${G / 2} docker images\\nend\\n` } });
  const r = check(f);
  assert.match(r.line, /^CHECK gate-host-disk warn · gpu0 14\.0G free, under 25G: docker images 6\.5G, at /, r.line);
  assert.doesNotMatch(r.line, PRIVATE, r.line);
});

test('DISK: the probe itself prints no docker name: its raw lines, read before the CHECK folds anything', () => {
  const f = fleet({ gpu1: { free: 14 * G, cache: '0B', docker: [
    { id: 1, repo: 'registry.example:5000/team/app', size: '7.9GB' }, { id: 2, repo: '<none>', size: '1.07GB' },
    { id: 3, repo: 'registry.example:5000/team/svc', size: '2.15GB' },
  ] } });
  const probe = readFileSync(join(import.meta.dirname, '..', 'scripts', 'checks', 'gate-host-disk-probe.sh'), 'utf8');
  const r = spawnSync(f.ssh, ['gpu1', `bash -s -- ${25 * G}`], { input: probe, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(unexpectedDocker(f), [], 'the probe made a docker call outside its allowed set');
  const labels = r.stdout.split('\n').filter((l) => l.startsWith('use ')).map((l) => l.replace(/^use \d+ /, '')).sort();
  assert.deepEqual(labels, ['docker images'], r.stdout);
  assert.doesNotMatch(r.stdout, PRIVATE, r.stdout);
});

// xreview #216 r1 point 4: the strict fake fails loudly on a call outside the allowed set, and check() sees it (the
// control for every test above: a probe asking for more than ID and size cannot pass quietly)
test('DISK: the fake docker refuses any call outside the allowed set, and leaves the marker check() asserts absent', () => {
  const f = fleet({ gpu1: { free: 14 * G, cache: '0B', docker: [{ id: 1, repo: 'registry.example/team/app', size: '1GB' }] } });
  const docker = join(f.d, 'bin', 'gpu1', 'docker');
  for (const args of [['image', 'ls', '--no-trunc', '--format', '{{json .}}'], ['image', 'ls', '--format', '{{.ID}}|{{.Size}}'],
    ['image', 'inspect', sha(1)], ['image', 'ls', '--no-trunc', '--format', '{{.ID}}|{{.Repository}}|{{.Size}}']]) {
    const r = spawnSync(docker, args, { encoding: 'utf8' });
    assert.equal(r.status, 97, args.join(' '));
    assert.equal(r.stdout, '', args.join(' '));
  }
  assert.equal(unexpectedDocker(f).length, 1);
  assert.equal(readFileSync(join(f.d, 'docker-unexpected-gpu1'), 'utf8').trim().split('\n').length, 4);
  assert.throws(() => check(f, { CHECK_DISK_DIRS: '~/.cache' }), /outside its allowed set/);
  // the allowed calls answer in their real shapes
  assert.equal(spawnSync(docker, ['image', 'ls', '--no-trunc', '--format', '{{.ID}}|{{.Size}}'], { encoding: 'utf8' }).stdout, `${sha(1)}|1GB\n`);
});

// xreview #216 r1 point 1: the CHECK accepts only the labels the probe prints: "docker images", "docker build cache"
// and each CHECK_DISK_DIRS entry exactly as configured. A legacy "docker image:"/"docker compose:" line folds into
// docker images; any other label makes that host UNREAD, and its text is never shown.
const answerWith = (free, ...lines) => `free_kb ${free} size_kb ${SIZE}\\n${lines.map((l) => `${l}\\n`).join('')}end\\n`;
test('DISK: a consumer label the probe does not print makes the host UNREAD, and its text never appears', () => {
  for (const label of ['registry.example:5000/team/app:1.4.2', '/registry.example/team/app', '~/.cache/registry.example',
    'docker images (other)', 'docker build cache registry.example', 'docker imagesregistry.example']) {
    const f = fleet({ gpu0: { answer: answerWith(14 * G, `use ${G} ${label}`) }, gpu1: { free: 56 * G } });
    const r = check(f, { CHECK_DISK_DIRS: '~/.cache' });
    assert.match(r.line, /^CHECK gate-host-disk warn · gpu0 UNREAD \(answer not in the probe shape\); gpu1 56\.0G free, at /, `${label}: ${r.line}`);
    assert.ok(!r.line.includes(label) && !/registry|team\//.test(r.line), `${label}: ${r.line}`);
  }
  // the control: each label the probe does print is read
  const f = fleet({ gpu0: { answer: answerWith(14 * G, `use ${3 * G} ~/.cache`, `use ${2 * G} docker images`, `use ${G} docker build cache`) } });
  assert.match(check(f, { CHECK_DISK_DIRS: '~/.cache' }).line,
    /^CHECK gate-host-disk warn · gpu0 14\.0G free, under 25G: ~\/\.cache 3\.0G, docker images 2\.0G, docker build cache 1\.0G, at /);
});

// xreview #216 r1 point 3: at most 64 consumer lines a host, each label's sum below 10^15 KiB; past either, UNREAD
test('DISK: past 64 consumer lines a host is UNREAD; 64 are read', () => {
  const lines = (n) => Array.from({ length: n }, () => `use ${G} docker images`);
  const ok = fleet({ gpu0: { answer: answerWith(14 * G, ...lines(64)) } });
  assert.match(check(ok).line, /^CHECK gate-host-disk warn · gpu0 14\.0G free, under 25G: docker images 64\.0G, at /);
  const over = fleet({ gpu0: { answer: answerWith(14 * G, ...lines(65)) }, gpu1: { free: 56 * G } });
  assert.match(check(over).line, /^CHECK gate-host-disk warn · gpu0 UNREAD \(answer not in the probe shape\); gpu1 56\.0G free, at /);
});

test('DISK: a label whose sum reaches 10^15 KiB is UNREAD; one just below it is read', () => {
  const below = fleet({ gpu0: { answer: answerWith(14 * G, 'use 499999999999999 docker images', 'use 500000000000000 docker images') } });
  assert.match(check(below).line, /^CHECK gate-host-disk warn · gpu0 14\.0G free, under 25G: docker images 953674316\.4G, at /);
  for (const pair of [['500000000000000', '500000000000000'], ['999999999999999', '1']]) {
    const f = fleet({ gpu0: { answer: answerWith(14 * G, ...pair.map((n) => `use ${n} docker images`)) }, gpu1: { free: 56 * G } });
    assert.match(check(f).line, /^CHECK gate-host-disk warn · gpu0 UNREAD \(answer not in the probe shape\); gpu1 56\.0G free, at /, pair.join('+'));
  }
  // the bound is per label: two labels near it are each read
  const two = fleet({ gpu0: { answer: answerWith(14 * G, 'use 999999999999999 docker images', 'use 999999999999999 docker build cache') } });
  assert.match(check(two).line, /^CHECK gate-host-disk warn · gpu0 14\.0G free, under 25G: docker build cache 953674316\.4G, docker images 953674316\.4G, at /);
});

// xreview #216 r1 point 5: summing, isolation between hosts, the order of equal sizes, a healthy host's consumer line
test('DISK: the same label twice is summed, a dir label too', () => {
  const f = fleet({ gpu0: { answer: answerWith(14 * G, `use ${G} docker images`, `use ${G} ~/.cache`, `use ${G} docker images`, `use ${2 * G} ~/.cache`) } });
  assert.match(check(f, { CHECK_DISK_DIRS: '~/.cache' }).line, /^CHECK gate-host-disk warn · gpu0 14\.0G free, under 25G: ~\/\.cache 3\.0G, docker images 2\.0G, at /);
});

test('DISK: two low hosts keep their own sums', () => {
  const f = fleet({ gpu0: { answer: answerWith(14 * G, `use ${3 * G} docker images`) }, gpu1: { answer: answerWith(12 * G, `use ${G} docker images`, `use ${G} ~/.cache`) } });
  assert.match(check(f, { CHECK_DISK_DIRS: '~/.cache' }).line,
    /^CHECK gate-host-disk warn · gpu0 14\.0G free, under 25G: docker images 3\.0G; gpu1 12\.0G free, under 25G: docker images 1\.0G, ~\/\.cache 1\.0G, at /);
});

test('DISK: equal sizes are ordered by label (C byte order), so the top three are the same every run', () => {
  const f = fleet({ gpu0: { answer: answerWith(14 * G, `use ${G} ~/models`, `use ${G} ~/.cache`, `use ${G} docker images`, `use ${G} docker build cache`) } });
  for (const lang of [{}, { LC_ALL: 'en_US.UTF-8' }]) {
    assert.match(check(f, { CHECK_DISK_DIRS: '~/.cache ~/models', ...lang }).line,
      /^CHECK gate-host-disk warn · gpu0 14\.0G free, under 25G: docker build cache 1\.0G, docker images 1\.0G, ~\/\.cache 1\.0G, at /, JSON.stringify(lang));
  }
});

test('DISK: a host at or above the warn line that sends a consumer line is UNREAD', () => {
  for (const free of [25 * G, 30 * G]) {
    const f = fleet({ gpu0: { answer: answerWith(free, `use ${G} docker images`) }, gpu1: { free: 56 * G } });
    assert.match(check(f).line, /^CHECK gate-host-disk warn · gpu0 UNREAD \(answer not in the probe shape\); gpu1 56\.0G free, at /, String(free));
  }
});

test('DISK: more than 62 dir entries fail before any ssh: the probe could not answer within 64 consumer lines', () => {
  const f = fleet({ gpu0: { free: 56 * G } });
  const dirs = (n) => Array.from({ length: n }, (_, k) => `~/d${k}`).join(' ');
  assert.match(check(f, { CHECK_DISK_DIRS: dirs(63) }).line, /^CHECK gate-host-disk fail · too many dir entries in CHECK_DISK_DIRS \(over 62\)/);
  assert.deepEqual(sshCalls(f), [], 'no host was asked');   // xreview #216 r2 #4
  assert.match(check(f, { CHECK_DISK_DIRS: dirs(62) }).line, /^CHECK gate-host-disk ok · gpu0 56\.0G free, at /);
  assert.deepEqual(sshCalls(f), ['gpu0'], 'the control: a good configuration asks the host');
});

test('DISK: every bad configuration fails before any ssh', () => {
  for (const env of [{ CHECK_DISK_WARN_G: '5' }, { CHECK_DISK_DIRS: 'relative/dir' }, { CHECK_DISK_DIRS: `~/${'x'.repeat(100)}` },
    { CHECK_HOSTS: 'gpu0 -oProxyCommand=x' }, { CHECK_HOSTS: '  ' }]) {
    const f = fleet({ gpu0: { free: 56 * G } });
    assert.match(check(f, env).line, /^CHECK gate-host-disk fail · /, JSON.stringify(env));
    assert.deepEqual(sshCalls(f), [], JSON.stringify(env));
  }
});

// xreview #216 r2 #5: a note is a flag, said once however often a host sends it, so a host cannot grow the public line
test('DISK: a note sent many times is said once', () => {
  const notes = ['note docker unreadable', 'note no idle io priority', 'note dir unreadable'];
  const lines = [`use ${G} docker images`, ...Array.from({ length: 40 }, (_, k) => notes[k % 3])];
  const f = fleet({ gpu0: { answer: `free_kb ${14 * G} size_kb ${SIZE}\\n${lines.map((l) => `${l}\\n`).join('')}end\\n` } });
  const line = check(f).line;
  assert.match(line, /^CHECK gate-host-disk warn · gpu0 14\.0G free, under 25G: docker images 1\.0G \(docker unreadable\) \(dir unreadable\) \(no idle I\/O priority\), at /, line);
  for (const n of ['(docker unreadable)', '(dir unreadable)', '(no idle I/O priority)']) assert.equal(line.split(n).length - 1, 1, `${n}: ${line}`);
});

// xreview #216 r2 #6: the docs describe what the CHECK does now: no image inspect, no docker labels, and configured
// dirs are printed as configured (the operator's configuration is the publication boundary)
test('DISK: docs/CHECKS.md describes the CHECK as it is', () => {
  const doc = readFileSync(join(import.meta.dirname, '..', 'docs', 'CHECKS.md'), 'utf8');
  const sec = doc.slice(doc.indexOf('### gate-host-disk'), doc.indexOf('\n### ', doc.indexOf('### gate-host-disk') + 1));
  assert.ok(sec.length > 1000, 'the gate-host-disk section');
  assert.doesNotMatch(sec, /inspect|Labels|made safe on the host/);
  assert.match(sec, /printed exactly as configured/);
  assert.match(sec, /publication boundary/);
});

// row d200a7a2 (xreview #217 r1 info 3): a host's answer is read up to 64 KiB, one byte more telling a fit from an
// overflow. Over the cap the host is UNREAD and nothing of its answer is shown; at the cap exactly it is still read.
const ANSWER_MAX = 64 * 1024;
const padded = (bytes) => {
  // a valid answer of exactly `bytes` bytes: a reading, one consumer, then notes (each said once) to pad, then end
  const head = `free_kb ${14 * G} size_kb ${SIZE}\nuse ${G} docker images\n`;
  const tail = 'end\n';
  let rem = bytes - head.length - tail.length;
  const N = ['note no idle io priority\n', 'note docker unreadable\n', 'note dir unreadable\n'];   // 25, 23, 20 bytes
  for (let c = 0; c < 5; c++) for (let b = 0; b < 5; b++) {
    const r = rem - c * N[1].length - b * N[2].length;
    if (r >= 0 && r % N[0].length === 0) {
      const real = head + N[0].repeat(r / N[0].length) + N[1].repeat(c) + N[2].repeat(b) + tail;
      assert.equal(Buffer.byteLength(real), bytes);
      return real.replace(/\n/g, '\\n');                 // the fake's printf format
    }
  }
  throw new Error(`no padding for ${bytes}`);
};
test('DISK: an answer over 64 KiB is UNREAD with nothing of it shown; one of exactly 64 KiB is read', () => {
  const at = check(fleet({ gpu0: { answer: padded(ANSWER_MAX) } })).line;
  assert.match(at, /^CHECK gate-host-disk warn · gpu0 14\.0G free, under 25G: docker images 1\.0G \(docker unreadable\)/, at);
  for (const n of [ANSWER_MAX + 1, ANSWER_MAX + 25, 4 * ANSWER_MAX]) {
    const line = check(fleet({ gpu0: { answer: padded(n) }, gpu1: { free: 56 * G } })).line;
    assert.match(line, /^CHECK gate-host-disk warn · gpu0 UNREAD \(answer over 64 KiB\); gpu1 56\.0G free, at /, `${n}: ${line}`);
    assert.doesNotMatch(line, /docker images|note|unreadable|priority/, `${n}: ${line}`);
  }
  // raw bytes that are no answer at all, far over the cap: UNREAD the same way, never read whole
  const junk = check(fleet({ gpu0: { answer: 'leak '.repeat(50000) } })).line;
  assert.match(junk, /^CHECK gate-host-disk fail · gpu0 UNREAD \(answer over 64 KiB\), at /, junk);
  assert.doesNotMatch(junk, /leak/);
});

// the CHECK reads no more than the cap and one byte from the transport: a 20 MB answer ends the read at the cap (bounded
// here so that the red run, which buffers it whole, cannot exhaust the test host)
test('DISK: a 20 MB answer is cut at the cap, never buffered whole', () => {
  const f = fleet({ gpu0: { free: 56 * G } });
  const yes = join(f.d, 'endless-ssh');
  // the fake marks a file only if all 20 MB were taken from it: a read cut at the cap closes the pipe, and the rest fails
  const all = join(f.d, 'wrote-all');
  writeFileSync(yes, `#!/bin/bash\ncat >/dev/null\nif yes 'note dir unreadable' | head -c 20000000; then touch '${all}'; fi\n`, { mode: 0o755 });
  const r = check(f, { CHECK_DISK_SSH: yes });
  assert.match(r.line, /^CHECK gate-host-disk fail · gpu0 UNREAD \(answer over 64 KiB\), at /, r.line);
  assert.equal(existsSync(all), false, 'the whole 20 MB answer was read');
});

// Flow 20e1c2e9 (Sen; lead 2026-12-25 02:2x): gpu0 went from 20.8 G to 14.2 G free in 33 minutes while the wave's gates
// ran, and an hourly level said only "under 25G" both times. The CHECK keeps each host's last reading
// (<state>/gate-host-disk.free) and names a fall that would reach the fail floor within CHECK_DISK_RUNWAY_H hours
// (default 3). A host above the warn line that falls that fast warns.
const T0 = 1798200000;
// a reading as the check keeps it: one "<host> <time> <free KiB>" line per host (the format the state-content tests
// below pin by running the check). A run whose only effect is to leave a reading is replaced by writing it: the tests
// spend their runs on the readings they assert (the parallel suite's time budget, Sen 12-25).
const seed = (state, t, spec) => writeFileSync(join(state, 'gate-host-disk.free'),
  Object.entries(spec).map(([h, s]) => `${h} ${t} ${Math.round(s.free)}\n`).join(''));
// series: step 0 leaves the reading (written, its line is never asserted); each later step runs the check
const series = (steps, env = {}) => {
  const state = fresh();
  const [[t0, spec0], ...rest] = steps;
  seed(state, t0, spec0);
  return [null, ...rest.map(([t, spec]) => check(fleet(spec), { CHECK_STATE_DIR: state, CHECK_DISK_NOW: String(t), CHECK_DISK_DIRS: '~/.cache', ...env }).line)];
};
test('RUNWAY: a host above 25 G falling to the 10 G floor within 3 h warns, named with its consumers, rate and time left', () => {
  const state = fresh();
  const at = (t, free) => { const f = fleet({ gpu0: { free, du: { '~/.cache': 3 * G } } });
    return { f, line: check(f, { CHECK_STATE_DIR: state, CHECK_DISK_NOW: String(t), CHECK_DISK_DIRS: '~/.cache' }).line }; };
  const a = at(T0, 40 * G); const b = at(T0 + 3600, 28 * G);
  assert.match(a.line, /^CHECK gate-host-disk ok · gpu0 40\.0G free, at /, a.line);
  assert.equal(ranDu(a.f, 'gpu0'), false, 'du ran on an ok host');
  assert.match(b.line, /^CHECK gate-host-disk warn · gpu0 28\.0G free: ~\/\.cache 3\.0G, falling 12\.0G\/h \(10G floor in about 1h30m\), at /, b.line);
  // the control: a slow fall (1 G/h, the floor 29 h away) stays ok, says nothing of it, and reads no consumer
  const s2 = fresh();
  seed(s2, T0, { gpu0: { free: 40 * G } });
  const g = fleet({ gpu0: { free: 39 * G, du: { '~/.cache': 3 * G } } });
  const c = check(g, { CHECK_STATE_DIR: s2, CHECK_DISK_NOW: String(T0 + 3600), CHECK_DISK_DIRS: '~/.cache' }).line;
  assert.match(c, /^CHECK gate-host-disk ok · gpu0 39\.0G free, at /, c);
  assert.equal(ranDu(g, 'gpu0'), false, 'du ran on a slow fall');
});
test('RUNWAY: a host under 25 G names its fall after its consumers; one under the floor is a fail as before', () => {
  const [, b] = series([[T0, { gpu0: { free: 20 * G, du: { '~/.cache': 3 * G } } }], [T0 + 1800, { gpu0: { free: 14 * G, du: { '~/.cache': 3 * G } } }]]);
  assert.match(b, /^CHECK gate-host-disk warn · gpu0 14\.0G free, under 25G: ~\/\.cache 3\.0G, falling 12\.0G\/h \(10G floor in about 20 min\), at /, b);
  const [, c] = series([[T0, { gpu0: { free: 20 * G } }], [T0 + 3600, { gpu0: { free: 8 * G } }]]);
  assert.match(c, /^CHECK gate-host-disk fail · gpu0 8\.0G free, under 10G: no consumer read, at /, c);
});
test('RUNWAY: no rate from a reading under 10 min or over 3 h old, from the future, from a rise, or from a bad state line', () => {
  const low = { gpu0: { free: 28 * G } }; const high = { gpu0: { free: 40 * G } };
  // from 100 G, any of these would warn if its reading were taken (xreview #221 r3 #3): ok proves it was not
  for (const dt of [599, 10801, -3600]) {
    const [, b] = series([[T0, { gpu0: { free: 100 * G } }], [T0 + dt, low]]);
    assert.match(b, /^CHECK gate-host-disk ok · gpu0 28\.0G free, at /, `${dt}: ${b}`);
  }
  for (const dt of [600, 10800]) {   // the window's ends are inside it
    const [, b] = series([[T0, { gpu0: { free: 100 * G } }], [T0 + dt, low]]);
    assert.match(b, /falling/, `${dt}: ${b}`);
  }
  const [, up] = series([[T0, low], [T0 + 3600, high]]);
  assert.match(up, /^CHECK gate-host-disk ok · gpu0 40\.0G free, at /, up);
  const lowFleet = fleet(low);
  for (const bad of ['gpu0 1798200000', 'gpu0 x 41943040', '-o 1798200000 41943040', 'other 1798200000 99999999999', `gpu0 ${T0} 4194304000000000`]) {
    const state = fresh();
    writeFileSync(join(state, 'gate-host-disk.free'), `${bad}\n`);
    const r = check(lowFleet, { CHECK_STATE_DIR: state, CHECK_DISK_NOW: String(T0 + 3600) });
    assert.match(r.line, /^CHECK gate-host-disk ok · gpu0 28\.0G free, at /, `${bad}: ${r.line}`);
  }
  // the control for the bad lines: a good one gives the rate
  const state = fresh();
  writeFileSync(join(state, 'gate-host-disk.free'), `gpu0 ${T0} ${40 * G}\n`);
  assert.match(check(lowFleet, { CHECK_STATE_DIR: state, CHECK_DISK_NOW: String(T0 + 3600) }).line, /falling 12\.0G\/h/);
});
test('RUNWAY: an unread host keeps its last reading; the state holds one line per host, a link is never followed', () => {
  const [, mid, c] = series([[T0, { gpu0: { free: 40 * G }, gpu1: { free: 50 * G } }], [T0 + 1800, { gpu0: { down: true }, gpu1: { free: 50 * G } }],
    [T0 + 3600, { gpu0: { free: 28 * G }, gpu1: { free: 50 * G } }]]);
  assert.match(mid, /gpu0 UNREAD/, mid);
  assert.match(c, /^CHECK gate-host-disk warn · gpu0 28\.0G free: no consumer read, falling 12\.0G\/h/, c);
  const state = fresh();
  check(fleet({ gpu0: { free: 40 * G }, gpu1: { free: 50 * G } }), { CHECK_STATE_DIR: state, CHECK_DISK_NOW: String(T0) });
  assert.equal(readFileSync(join(state, 'gate-host-disk.free'), 'utf8'), `gpu0 ${T0} ${40 * G}\ngpu1 ${T0} ${50 * G}\n`);
  // a state path that is a symlink is neither read nor written through
  const s2 = fresh(); const target = join(s2, 'elsewhere');
  writeFileSync(target, `gpu0 ${T0} ${40 * G}\n`);
  symlinkSync(target, join(s2, 'gate-host-disk.free'));
  const r = check(fleet({ gpu0: { free: 28 * G } }), { CHECK_STATE_DIR: s2, CHECK_DISK_NOW: String(T0 + 3600) });
  assert.match(r.line, /^CHECK gate-host-disk ok · gpu0 28\.0G free, at /, r.line);
  assert.equal(readFileSync(target, 'utf8'), `gpu0 ${T0} ${40 * G}\n`, 'the link target was written');
});
test('RUNWAY: a bad clock or runway setting fails before any ssh', () => {
  for (const env of [{ CHECK_DISK_NOW: 'soon' }, { CHECK_DISK_NOW: '' }, { CHECK_DISK_RUNWAY_H: '0' }, { CHECK_DISK_RUNWAY_H: '100' }, { CHECK_DISK_RUNWAY_H: '-1' }]) {
    const f = fleet({ gpu0: { free: 40 * G } });
    const r = check(f, env);
    assert.match(r.line, /^CHECK gate-host-disk fail · bad (clock|runway)/, `${JSON.stringify(env)}: ${r.line}`);
    assert.deepEqual(sshCalls(f), [], 'ssh ran');
  }
});

// xreview #221 r1: the boundaries, the state's shape, the lock
test('RUNWAY: the runway end is inside it; a shorter runway setting moves it; an unchanged reading is no fall', () => {
  const [, edge] = series([[T0, { gpu0: { free: 40 * G } }], [T0 + 3600, { gpu0: { free: 32.5 * G } }]]);
  assert.match(edge, /^CHECK gate-host-disk warn · gpu0 32\.5G free: no consumer read, falling 7\.5G\/h \(10G floor in about 3h00m\), at /, edge);
  const [, past] = series([[T0, { gpu0: { free: 40 * G } }], [T0 + 3600, { gpu0: { free: 32.6 * G } }]]);
  assert.match(past, /^CHECK gate-host-disk ok · /, past);
  const [, one] = series([[T0, { gpu0: { free: 40 * G } }], [T0 + 3600, { gpu0: { free: 28 * G } }]], { CHECK_DISK_RUNWAY_H: '1' });
  assert.match(one, /^CHECK gate-host-disk ok · gpu0 28\.0G free, at /, one);
  const [, same] = series([[T0, { gpu0: { free: 12 * G } }], [T0 + 3600, { gpu0: { free: 12 * G } }]]);
  assert.match(same, /^CHECK gate-host-disk warn · gpu0 12\.0G free, under 25G: no consumer read, at /, same);
});
test('RUNWAY: exactly at the floor is a warn with 0 min left; a fall of a few KiB never reads 0.0G/h', () => {
  const [, at] = series([[T0, { gpu0: { free: 22 * G } }], [T0 + 3600, { gpu0: { free: 10 * G } }]]);
  assert.match(at, /^CHECK gate-host-disk warn · gpu0 10\.0G free, under 25G: no consumer read, falling 12\.0G\/h \(10G floor in about 0 min\), at /, at);
  const [, tiny] = series([[T0, { gpu0: { free: 10 * G + 4 } }], [T0 + 3600, { gpu0: { free: 10 * G } }]]);
  assert.match(tiny, /falling <0\.1G\/h \(10G floor in about 0 min\)/, tiny);
});
test('RUNWAY: a host named twice, a NUL, or an unterminated line in the state gives no rate', () => {
  const lowFleet = fleet({ gpu0: { free: 28 * G } });
  for (const body of [`gpu0 ${T0} ${40 * G}\ngpu0 ${T0} ${40 * G}\n`, `gpu0 ${T0} 41943\u0000040\n`, `gpu0 ${T0} ${40 * G}`]) {
    const state = fresh();
    writeFileSync(join(state, 'gate-host-disk.free'), body);
    const r = check(lowFleet, { CHECK_STATE_DIR: state, CHECK_DISK_NOW: String(T0 + 3600) });
    assert.match(r.line, /^CHECK gate-host-disk ok · gpu0 28\.0G free, at /, `${JSON.stringify(body)}: ${r.line}`);
  }
});
test('RUNWAY: a run that cannot have the state lock rates nothing and writes nothing; a link at the state path is left as it is, never followed into a dir', () => {
  const state = fresh();
  const before = `gpu0 ${T0} ${40 * G}\n`;
  writeFileSync(join(state, 'gate-host-disk.free'), before);
  const f = fleet({ gpu0: { free: 28 * G } });
  const lock = join(state, 'gate-host-disk.free.lock');
  writeFileSync(lock, '');
  const r = spawnSync('flock', [lock, 'bash', join(import.meta.dirname, '..', 'scripts', 'checks', 'gate-host-disk.sh')], {
    env: { PATH: process.env.PATH, HOME: f.d, CHECK_STATE_DIR: state, CHECK_DISK_SSH: f.ssh, CHECK_HOSTS: 'gpu0', CHECK_DISK_NOW: String(T0 + 3600) },
    encoding: 'utf8', timeout: 60_000 });
  assert.match(r.stdout.trim(), /^CHECK gate-host-disk ok · gpu0 28\.0G free, at /, r.stdout);
  assert.equal(readFileSync(join(state, 'gate-host-disk.free'), 'utf8'), before, 'a run without the lock wrote the state');
  // the control: the same run with the lock free rates the fall
  assert.match(check(fleet({ gpu0: { free: 28 * G } }), { CHECK_STATE_DIR: state, CHECK_DISK_NOW: String(T0 + 3600) }).line, /falling 12\.0G\/h/);
  // a symlink to a dir at the state path: never read, and the new state never moved into that dir
  const s2 = fresh(); const other = join(s2, 'otherdir');
  mkdirSync(other);
  symlinkSync(other, join(s2, 'gate-host-disk.free'));
  check(fleet({ gpu0: { free: 28 * G } }), { CHECK_STATE_DIR: s2, CHECK_DISK_NOW: String(T0) });
  assert.deepEqual(readdirSync(other), [], 'the state was written into the linked dir');
  assert.equal(readlinkSync(join(s2, 'gate-host-disk.free')), other, 'the link was replaced or removed');
});
test('RUNWAY: a fail elsewhere outranks a runway warn, and both are named', () => {
  const [, b] = series([[T0, { gpu0: { free: 40 * G }, gpu1: { free: 5 * G } }], [T0 + 3600, { gpu0: { free: 28 * G }, gpu1: { free: 5 * G } }]]);
  assert.match(b, /^CHECK gate-host-disk fail · gpu1 5\.0G free, under 10G: no consumer read; gpu0 28\.0G free: no consumer read, falling 12\.0G\/h/, b);
});

// xreview #221 r2
test('RUNWAY: a lock path that is a FIFO is refused before it is opened: the run ends, rates nothing, writes nothing', () => {
  const state = fresh();
  writeFileSync(join(state, 'gate-host-disk.free'), `gpu0 ${T0} ${40 * G}\n`);
  assert.equal(spawnSync('mkfifo', [join(state, 'gate-host-disk.free.lock')]).status, 0);
  const r = check(fleet({ gpu0: { free: 28 * G } }), { CHECK_STATE_DIR: state, CHECK_DISK_NOW: String(T0 + 3600) });
  assert.equal(r.signal, null, 'the run hung on the FIFO');
  assert.match(r.line, /^CHECK gate-host-disk ok · gpu0 28\.0G free, at /, r.line);
  assert.equal(readFileSync(join(state, 'gate-host-disk.free'), 'utf8'), `gpu0 ${T0} ${40 * G}\n`);
});
test('RUNWAY: a run whose clock is behind the stored reading keeps the newer reading', () => {
  const state = fresh();
  seed(state, T0 + 3600, { gpu0: { free: 28 * G } });
  const r = check(fleet({ gpu0: { free: 35 * G } }), { CHECK_STATE_DIR: state, CHECK_DISK_NOW: String(T0 + 1800) });
  assert.match(r.line, /^CHECK gate-host-disk ok · gpu0 35\.0G free, at /, r.line);
  assert.equal(readFileSync(join(state, 'gate-host-disk.free'), 'utf8'), `gpu0 ${T0 + 3600} ${28 * G}\n`);
});
test('RUNWAY: a second occurrence of a host counts though malformed or unterminated; the state is read whole up to 16 KiB or not at all', () => {
  const lowFleet = fleet({ gpu0: { free: 28 * G } });
  const good = `gpu0 ${T0} ${40 * G}\n`;
  const rated = (body) => {
    const state = fresh();
    writeFileSync(join(state, 'gate-host-disk.free'), body);
    return /falling 12\.0G\/h/.test(check(lowFleet, { CHECK_STATE_DIR: state, CHECK_DISK_NOW: String(T0 + 3600) }).line);
  };
  assert.equal(rated(good), true, 'the control: one good line rates');
  assert.equal(rated(`${good}gpu0 ${T0} ${40 * G}`), false, 'an unterminated duplicate');
  assert.equal(rated(`${good}gpu0 x y\n`), false, 'a malformed duplicate');
  assert.equal(rated(`${good}gpu0\n`), false, 'a bare duplicate name');
  assert.equal(rated(`${good}gpu0\tjunk\n`), false, 'a tab-separated duplicate');
  assert.equal(rated(`${good} gpu0 ${T0} ${40 * G}\n`), false, 'a duplicate after leading whitespace');
  const pad = (n) => { const unit = `zz ${T0} 1\n`; let t = unit.repeat(Math.floor((n - 1) / unit.length)); t += 'z'.repeat(n - t.length - 1) + '\n'; return t; };
  const exact = good + pad(16384 - good.length);
  assert.equal(Buffer.byteLength(exact), 16384);
  assert.equal(rated(exact), true, 'exactly 16 KiB is read');
  assert.equal(rated(`${exact}x`), false, 'one byte over 16 KiB: nothing of it is read');
  assert.equal(rated(`${exact}${good}`), false, 'a duplicate past 16 KiB cannot hide');
});

// xreview #221 r3 #2: each host's reading carries the time it was taken, not the run's start
test('RUNWAY: each reading is stamped when its host is read: a slow host before it never changes the next one\'s rate', () => {
  const state = fresh(); const clk = join(state, 'clock');
  writeFileSync(join(state, 'gate-host-disk.free'), `a ${T0} ${40 * G}\nb ${T0} ${40 * G}\n`);
  writeFileSync(clk, `${T0 + 3000}\n`);
  const f = fleet({ a: { free: 40 * G }, b: { free: 33 * G } });
  // host a's probe takes 10 minutes: the clock moves on while it is read
  const slow = join(f.d, 'slow-ssh');
  writeFileSync(slow, `#!/bin/bash\n[ "$1" = a ] && echo ${T0 + 3600} > '${clk}'\nexec '${f.ssh}' "$@"\n`, { mode: 0o755 });
  const r = check(f, { CHECK_STATE_DIR: state, CHECK_DISK_SSH: slow, CHECK_DISK_NOW: `@${clk}` });
  // b fell 7 G in 3600 s (7.0 G/h, the floor 3.3 h away): ok. Stamped at the run's start it would be 8.4 G/h and warn
  assert.match(r.line, /^CHECK gate-host-disk ok · a 40\.0G free; b 33\.0G free, at /, r.line);
  assert.equal(readFileSync(join(state, 'gate-host-disk.free'), 'utf8'), `a ${T0 + 3000} ${40 * G}\nb ${T0 + 3600} ${33 * G}\n`);
  // a clock file that does not hold epoch seconds is a bad clock, before any ssh
  writeFileSync(clk, 'soon\n');
  const g = fleet({ a: { free: 40 * G } });
  assert.match(check(g, { CHECK_STATE_DIR: fresh(), CHECK_DISK_NOW: `@${clk}` }).line, /^CHECK gate-host-disk fail · bad clock/);
  assert.deepEqual(sshCalls(g), [], 'ssh ran');
});

// Flow bc9dd414: the fixtures do not depend on TMPDIR's length: the deepest absolute dir a row configures stays far
// under the check's 100-char cap, and the fixtures' dir is private
test('DISK: fixture dirs are short and private whatever TMPDIR is', () => {
  const f = fleet({ gpu1: { free: 30 * G } });
  const deepest = join(f.d, 'home', 'gpu1', 'absent', 'models');
  assert.ok(deepest.length <= 60, `a fixture dir of ${deepest.length} chars (TMPDIR ${process.env.TMPDIR ?? 'unset'}): ${deepest}`);
  assert.equal(statSync(join(f.d, '..')).mode & 0o777, 0o700, 'the fixtures dir is not private');
});

// Flow 5b1015ba (Sen 2026-12-30 06:18): serialhub had 20.6 G free at the hourly 05:41 reading and 7 G at 06:14, and
// the CHECK said nothing until the next hour. The reading is cheap (one df per host; consumers are read only at warn
// or worse), so it runs every few minutes: the timer's worst gap between two runs is at most 5 min.
const timerText = () => readFileSync(join(import.meta.dirname, '..', 'scripts', 'checks', 'systemd', 'teamclaude-check-gate-host-disk.timer'), 'utf8');
// the longest time between two runs the timer allows, in seconds: the largest gap between the minutes OnCalendar
// names (a `*:M` or `*:M/S` hour pattern; anything else is refused), plus AccuracySec (systemd's default is 1 min)
// and RandomizedDelaySec (either may delay a run, never bring it forward)
const sec = (v) => { const m = /^(\d+)(s|min|m)?$/.exec(v.trim()); assert.ok(m, `a time span this test reads: ${v}`); return Number(m[1]) * (m[2] === 'min' || m[2] === 'm' ? 60 : 1); };
function worstGap(text) {
  const keys = [...text.matchAll(/^(\w+)=(.*)$/gm)].map((m) => [m[1], m[2]]);
  const get = (k) => keys.filter(([n]) => n === k).map(([, v]) => v);
  assert.deepEqual(get('OnUnitActiveSec'), [], 'one schedule: OnCalendar');
  const cal = get('OnCalendar');
  assert.equal(cal.length, 1, 'exactly one OnCalendar');
  const m = /^\*:(\d{1,2})(?:\/(\d{1,2}))?$/.exec(cal[0]);
  assert.ok(m, `an hour pattern this test reads: ${cal[0]}`);
  const start = Number(m[1]); const step = m[2] === undefined ? 60 : Number(m[2]);
  const mins = []; for (let x = start; x < 60; x += step) mins.push(x);
  let gap = 0; for (let i = 0; i < mins.length; i++) gap = Math.max(gap, ((mins[(i + 1) % mins.length] - mins[i] + 59) % 60) + 1);
  const acc = get('AccuracySec'); const rnd = get('RandomizedDelaySec');
  return gap * 60 + (acc.length ? sec(acc[0]) : 60) + (rnd.length ? sec(rnd[0]) : 0);
}
test('CADENCE: the timer runs the CHECK at least every 5 min: a 20 G to 7 G fall is read within 5 min, not at the next hour', () => {
  // the instrument first: an hourly timer (master before this row) is read as a 61 min gap, a 4 min one as 4 min 15 s
  assert.equal(worstGap('[Timer]\nOnCalendar=*:41\nPersistent=true\nRandomizedDelaySec=60\n'), 62 * 60);
  assert.equal(worstGap('[Timer]\nOnCalendar=*:1/4\nAccuracySec=15s\n'), 4 * 60 + 15);
  assert.equal(worstGap('[Timer]\nOnCalendar=*:0/7\nAccuracySec=1s\n'), 7 * 60 + 1);   // :56 to :00 is the short gap, 7 min the long
  const w = worstGap(timerText());
  assert.ok(w <= 300, `the timer allows ${w} s between runs (at most 300)`);
  assert.match(timerText(), /^Persistent=true$/m);
});
test('CADENCE: the line names the cadence the timer runs at, and the service ends before two runs could pile up', () => {
  const f = fleet({ gpu0: { free: 56 * G } });
  const line = check(f).line;
  assert.match(line, / · next run in 4 min · owner teamclaude lane$/, line);
  assert.match(timerText(), /^OnCalendar=\*:1\/4$/m);
  const svc = readFileSync(join(import.meta.dirname, '..', 'scripts', 'checks', 'systemd', 'teamclaude-check-gate-host-disk.service'), 'utf8');
  assert.match(svc, /^TimeoutStartSec=1000$/m, 'three hosts at 300 s each still fit (a run still going is never started twice)');  const doc = readFileSync(join(import.meta.dirname, '..', 'docs', 'CHECKS.md'), 'utf8');
  const row = doc.split('\n').find((l) => l.startsWith('| `gate-host-disk` |'));
  assert.ok(row, 'the CHECKS.md table row');
  assert.match(row, /\| every 4 min \(:01, :05 \.\.\. :57\) \|/, row);
  assert.doesNotMatch(row, /hourly/);
});
test('CADENCE: readings 4 min apart still give the runway: the reading it rates from is kept until it is 10 min old', () => {
  // 40 G, then 37 G 4 min later (no rate yet: under 10 min), then 34 G 8 min after the first and 31 G at 12 min.
  // Each run replacing the stored reading (master) would leave only a 4-minute-old one, and never rate a fall.
  const state = fresh(); const free = join(state, 'gate-host-disk.free');
  seed(state, T0, { gpu0: { free: 40 * G } });
  const at = (t, g) => check(fleet({ gpu0: { free: g * G } }), { CHECK_STATE_DIR: state, CHECK_DISK_NOW: String(t), CHECK_DISK_DIRS: '~/.cache' }).line;
  assert.match(at(T0 + 240, 37), /^CHECK gate-host-disk ok · gpu0 37\.0G free, at /);
  assert.equal(readFileSync(free, 'utf8'), `gpu0 ${T0} ${40 * G}\n`, 'the 4-minute reading replaced the one a rate needs');
  assert.match(at(T0 + 480, 34), /^CHECK gate-host-disk ok · gpu0 34\.0G free, at /);
  assert.equal(readFileSync(free, 'utf8'), `gpu0 ${T0} ${40 * G}\n`);
  // 9 G in 720 s is 45 G/h: the 10 G floor in about 28 min
  const c = at(T0 + 720, 31);
  assert.match(c, /^CHECK gate-host-disk warn · gpu0 31\.0G free: no consumer read, falling 45\.0G\/h \(10G floor in about 28 min\), at /, c);
  // a reading 10 min old or more is replaced, so the next rate is taken from this one, never from an hour ago
  assert.equal(readFileSync(free, 'utf8'), `gpu0 ${T0 + 720} ${31 * G}\n`);
});
test('CADENCE: a run every 4 min reads consumers only at warn or worse; the 06:14 fall to 7 G is a fail on the next run', () => {
  const state = fresh();
  seed(state, T0, { serialhub: { free: 30 * G } });
  const img = [{ id: 1, repo: 'r', size: '1GB' }];
  const at = (t, g) => { const f = fleet({ serialhub: { free: g * G, docker: img, du: { '~/.cache': 2 * G } } });
    return { f, line: check(f, { CHECK_STATE_DIR: state, CHECK_DISK_NOW: String(t), CHECK_DISK_DIRS: '~/.cache' }).line }; };
  // above the warn line, falling slowly: one df per host per run, nothing else
  for (const [i, g] of [[1, 29.9], [2, 29.8]]) {
    const r = at(T0 + 240 * i, g);
    assert.match(r.line, /^CHECK gate-host-disk ok · /, r.line);
    assert.equal(ranDu(r.f, 'serialhub'), false, `run ${i}: du ran above the warn line`);
    assert.deepEqual(dockerCalls(r.f, 'serialhub'), [], `run ${i}: docker ran above the warn line`);
  }
  const w = at(T0 + 720, 20.6);
  assert.match(w.line, /^CHECK gate-host-disk warn · serialhub 20\.6G free, under 25G: ~\/\.cache 2\.0G, docker images 0\.9G/, w.line);
  assert.ok(ranDu(w.f, 'serialhub') && dockerCalls(w.f, 'serialhub').length >= 2, 'a warn reads the consumers');
  const x = at(T0 + 960, 7);
  assert.match(x.line, /^CHECK gate-host-disk fail · serialhub 7\.0G free, under 10G: ~\/\.cache 2\.0G, docker images 0\.9G/, x.line);
  assert.ok(ranDu(x.f, 'serialhub'), 'a fail reads the consumers');
});

// #251 C1 (the 4-min cadence ran the consumer read 15 times an hour on the tight hosts): the df every run, the consumers
// at most once an hour per host, sooner only when the level worsens into a worse band; between reads the line repeats
// the last read and says when it was taken. A missing or corrupt entry reads (fails toward seeing).
const CONS = (state) => join(state, 'gate-host-disk.consumers');
const cadence = (state) => (t, g, extra = {}) => {
  const f = fleet({ gpu0: { free: g * G, docker: [{ id: 1, repo: 'r', size: '1GB' }], du: { '~/.cache': 3 * G } } });
  const line = check(f, { CHECK_STATE_DIR: state, CHECK_DISK_NOW: String(t), CHECK_DISK_DIRS: '~/.cache', ...extra }).line;
  return { line, read: ranDu(f, 'gpu0') || dockerCalls(f, 'gpu0').length > 0 };
};
test('CONSUMERS: a host held at warn reads its consumers once inside the hour; the runs between repeat the read with its time', () => {
  const state = fresh(); const at = cadence(state);
  const a = at(T0, 18);
  assert.ok(a.read, 'the first warn reads the consumers');
  assert.match(a.line, /^CHECK gate-host-disk warn · gpu0 18\.0G free, under 25G: ~\/\.cache 3\.0G, docker images 0\.9G, at /, a.line);
  // by run 3 the readings span 12 min, so the line may carry the runway clause (falling ...) after the repeated read
  for (const [i, g] of [[1, 17.8], [2, 17.6], [3, 17.4]]) {
    const r = at(T0 + 240 * i, g);
    assert.equal(r.read, false, `run ${i}: du or docker ran again inside the hour at the same level`);
    assert.match(r.line, new RegExp(`^CHECK gate-host-disk warn · gpu0 ${g.toFixed(1).replace('.', '\\.')}G free, under 25G: ~/\\.cache 3\\.0G, docker images 0\\.9G \\(consumers at \\d\\d:\\d\\d\\)(, falling [^,]+)?, at `), r.line);
  }
  // the control: no state kept (a state dir per run) reads every run, as before
  assert.ok(cadence(fresh())(T0 + 240, 17.8).read, 'a run with no entry did not read');
});
test('CONSUMERS: a worse band reads at once (runway -> under 25 G -> under 10 G); a better or equal one does not', () => {
  const state = fresh(); const at = cadence(state);
  assert.ok(at(T0, 18).read);
  const f = at(T0 + 240, 9);
  assert.ok(f.read, 'warn -> fail did not read the consumers');
  assert.match(f.line, /^CHECK gate-host-disk fail · gpu0 9\.0G free, under 10G: ~\/\.cache 3\.0G, docker images 0\.9G, at /, f.line);
  const g = at(T0 + 480, 8.5);
  assert.equal(g.read, false, 'fail -> fail read again inside the hour');
  assert.match(g.line, /under 10G: ~\/\.cache 3\.0G, docker images 0\.9G \(consumers at \d\d:\d\d\), at /, g.line);
  const b = at(T0 + 720, 15);
  assert.equal(b.read, false, 'fail -> warn (better) read again inside the hour');
  assert.match(b.line, /^CHECK gate-host-disk warn · gpu0 15\.0G free, under 25G: ~\/\.cache 3\.0G, docker images 0\.9G \(consumers at /, b.line);
  // runway (band 1) -> under 25 G (band 2): 40 G, then 28 G an hour later warns by its runway and reads; 24 G 4 min on reads
  const s2 = fresh(); const at2 = cadence(s2);
  assert.equal(at2(T0, 40).read, false);
  const r = at2(T0 + 3600, 28);
  assert.ok(r.read && /falling/.test(r.line), r.line);
  const w = at2(T0 + 3840, 24);
  assert.ok(w.read, 'runway -> under 25 G did not read the consumers');
  assert.doesNotMatch(w.line, /consumers at/, w.line);
});
test('CONSUMERS: a read an hour or more after the last one reads again; 1 s short of it does not', () => {
  const s1 = fresh(); const a = cadence(s1);
  assert.ok(a(T0, 18).read);
  assert.equal(a(T0 + 3599, 18).read, false, 'read again before the hour');
  const s2 = fresh(); const b = cadence(s2);
  assert.ok(b(T0, 18).read);
  const r = b(T0 + 3600, 18);
  assert.ok(r.read, 'no read after the hour');
  assert.doesNotMatch(r.line, /consumers at/, r.line);
  // CHECK_DISK_CONSUMERS_MIN sets the interval; a bad value fails the run before any ssh
  const s3 = fresh(); const c = cadence(s3);
  assert.ok(c(T0, 18, { CHECK_DISK_CONSUMERS_MIN: '10' }).read);
  assert.ok(c(T0 + 600, 18, { CHECK_DISK_CONSUMERS_MIN: '10' }).read, 'the 10-minute interval did not read at 10 min');
  for (const bad of ['0', '1441', 'x', '-5']) {
    assert.match(c(T0 + 900, 18, { CHECK_DISK_CONSUMERS_MIN: bad }).line, /^CHECK gate-host-disk fail · bad consumer interval/, bad);
  }
});
test('CONSUMERS: a missing, corrupt, duplicated, future or foreign entry reads (fails toward seeing); a valid one does not', () => {
  const valid = `gpu0\t${T0}\t2\t-\t${3 * G}\t~/.cache\n`;
  const run1 = (content, opts = {}) => {
    const state = fresh();
    if (opts.link) { writeFileSync(join(state, 'real'), content); symlinkSync(join(state, 'real'), CONS(state)); }
    else if (content !== null) writeFileSync(CONS(state), content);
    return cadence(state)(T0 + 240, 18);
  };
  const v = run1(valid);
  assert.equal(v.read, false, 'the control: a valid entry 4 min old was read again');
  assert.match(v.line, /under 25G: ~\/\.cache 3\.0G \(consumers at \d\d:\d\d\), at /, v.line);
  const cases = {
    missing: [null],
    'empty file': [''],
    'stamp not a number': [`gpu0\tx\t2\t-\t${3 * G}\t~/.cache\n`],
    'stamp blank': [`gpu0\t\t2\t-\t${3 * G}\t~/.cache\n`],
    'stamp in the future': [`gpu0\t${T0 + 9999}\t2\t-\t${3 * G}\t~/.cache\n`],
    'bad band': [`gpu0\t${T0}\t7\t-\t${3 * G}\t~/.cache\n`],
    'bad flags': [`gpu0\t${T0}\t2\tzz\t${3 * G}\t~/.cache\n`],
    'odd pairs': [`gpu0\t${T0}\t2\t-\t${3 * G}\n`],
    'a label not configured': [`gpu0\t${T0}\t2\t-\t${3 * G}\tregistry.example/team/app\n`],
    unterminated: [valid.slice(0, -1)],
    duplicated: [valid + valid],
    'a NUL': [`gpu0\t${T0}\0\t2\t-\t${3 * G}\t~/.cache\n`],
    'over 16 KiB': [valid + `#${'x'.repeat(17000)}\n`],
    symlink: [valid, { link: true }],
  };
  for (const [name, [content, opts]] of Object.entries(cases)) {
    const r = run1(content, opts);
    assert.ok(r.read, `${name}: the entry was trusted and no read ran`);
    assert.doesNotMatch(r.line, /consumers at/, `${name}: ${r.line}`);
  }
});
test('CONSUMERS: a band outside 1-3 is no entry, also on a host warned by its runway alone', () => {
  // A host above 25 G but falling toward the floor is read under its runway threshold. An entry from inside the hour
  // holds a read back only by its band: band 1 (runway) waits for the next worse band. A band the check never writes
  // must count as no entry, and read, not stand in for band 1. (The warn-level case above reads either way.)
  const run = (band) => {
    const state = fresh(); const at = cadence(state);
    assert.equal(at(T0, 40).read, false, 'the first reading, 40 G, is above every line');
    writeFileSync(CONS(state), `gpu0\t${T0 + 3360}\t${band}\t-\t${3 * G}\t~/.cache\n`);
    const r = at(T0 + 3600, 28);
    assert.match(r.line, /falling/, `band ${band}: the host is not warned by its runway: ${r.line}`);
    return r;
  };
  assert.equal(run('1').read, false, 'the control: a valid band-1 entry 4 min old was read again');
  for (const band of ['0', '4', '7', '9']) {
    const r = run(band);
    assert.ok(r.read, `band ${band}: the entry was trusted and no read ran`);
    assert.doesNotMatch(r.line, /consumers at/, `band ${band}: ${r.line}`);
  }
});
test('CONSUMERS: a repeated read keeps the notes of the read it repeats', () => {
  const state = fresh();
  writeFileSync(CONS(state), `gpu0\t${T0}\t2\tdri\t${3 * G}\t~/.cache\t${G}\tdocker images\n`);
  const r = cadence(state)(T0 + 240, 18);
  assert.equal(r.read, false, r.line);
  assert.match(r.line, /under 25G: ~\/\.cache 3\.0G, docker images 1\.0G \(consumers at \d\d:\d\d\) \(docker unreadable\) \(dir unreadable\) \(no idle I\/O priority\), at /, r.line);
});
