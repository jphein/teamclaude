// scripts/checks/gate-host-disk.sh: root free space on the gate hosts (Flow e6539510). Under 10 G fails, under 25 G
// warns, and a host that warns or fails is named with its top consumers (docker images by compose project, the build
// cache, ~/.cache, model dirs). A host that does not answer is UNREAD, never ok. The tests stand in a fake ssh
// (CHECK_DISK_SSH) that runs the real probe script locally with a per-host PATH of fake df, docker and du.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, chmodSync, existsSync, readFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fresh, run, LINE } from '../test-helpers/checks-harness.js';

const G = 1024 * 1024; // KiB per GiB
const SIZE = 120 * G;

function exe(f, body) { writeFileSync(f, `#!/bin/bash\n${body}\n`); chmodSync(f, 0o755); }

/**
 * A fleet of fake hosts. spec[host] = { free (KiB) | df (raw df body) | down, docker ([{ id, repo, size, proj }],
 * one entry per `image ls` row) | null, cache (build cache Size string), du: { dir: KiB, or a shell body that answers
 * in du's place ($2 is the dir) } }.
 */
const sha = (n) => `sha256:${String(n).repeat(64).slice(0, 64)}`;
function fleet(spec) {
  const d = fresh();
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
      exe(join(bin, 'docker'), `echo "$1 \${UNDER_IONICE:-0}" >> "${join(d, `docker-calls-${h}`)}"
case "$1" in
  info) exit 0 ;;
  image) [ "$2" = ls ] && { cat <<'EOF'
${s.docker.map((i) => `${sha(i.id)}|${i.repo}|${i.size}`).join('\n')}
EOF
         printf '${s.lsAfter ?? ''}'; exit 0; }
         # docker 29 (measured on two gate hosts 12-23): .Config is a map read with missingkey=error, so a template
         # naming .Config.Labels fails for an image with no Labels key: no line for it, exit 1
         [ "$2" = inspect ] && case "$*" in *.Config.Labels*) cat <<'EOF'
${[...new Map(s.docker.filter((i) => i.proj !== undefined).map((i) => [i.id, `${sha(i.id)}|${i.proj}`])).values()].join('\n')}
EOF
         exit ${s.docker.some((i) => i.proj === undefined) ? 1 : 0} ;; esac
         # a template asking for json gets what docker 29 prints (measured 12-23): nothing for an image without
         # Labels, null for one without the compose label, else the label as a one-line JSON string
         [ "$2" = inspect ] && { ${s.inspect === 'empty' ? ':' : `case "$*" in *json*) cat <<'EOF'
${[...new Map(s.docker.map((i) => [i.id, `${sha(i.id)}|${i.labelRaw ?? (i.proj === undefined ? '' : i.proj === '<no value>' ? 'null' : JSON.stringify(i.proj))}`])).values()].join('\n')}
EOF
;; *) cat <<'EOF'
${[...new Map(s.docker.map((i) => [i.id, `${sha(i.id)}|${i.proj ?? ''}`])).values()].join('\n')}
EOF
;; esac`}
         exit ${s.inspectExit ?? 0}; } ;;
  system) ${s.sdfRaw !== undefined ? `printf '${s.sdfRaw}'` : s.sdf === 'unterminated' ? `printf 'Images|1GB\\nBuild Cache|%s' '${s.cache ?? '0B'}'` : s.sdf === 'nocache' ? "printf 'Images|1GB\\n'" : `printf 'Images|1GB\\nBuild Cache|%s\\n' '${s.cache ?? '0B'}'`}; printf '${s.sdfAfter ?? ''}'; exit ${s.sdfExit ?? 0} ;;
esac
exit 1`);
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
  exe(ssh, `h=$1; shift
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

test('DISK: docker images are summed by compose project, the rest as docker images (other), with the build cache', () => {
  const f = fleet({
    gpu1: {
      free: 14 * G,
      // image ls sizes (unpacked, decimal units); example-local-gate is listed under two tags and counts once
      docker: [
        { id: 1, repo: 'leihbase-app', size: '4.29GB', proj: 'leihbase' }, { id: 2, repo: 'leihbase-db', size: '2.15GB', proj: 'leihbase' },
        // docker's template prints "<no value>" for an image without the label (measured on a gate host)
        { id: 3, repo: 'example-local-gate', size: '3.22GB', proj: '<no value>' }, { id: 3, repo: 'example-local-gate', size: '3.22GB' },
        { id: 4, repo: '<none>', size: '1.07GB' }, { id: 5, repo: 'ruby', size: 'N/A' },
      ],
      cache: '8.075GB',
    },
  });
  const r = check(f, { CHECK_DISK_DIRS: '~/.cache' });
  // 6 GiB leihbase, 7.52 GiB build cache (8.075e9 bytes); the image outside a compose project and the untagged one
  // are 4.29e9 bytes together, under no name of theirs
  assert.match(r.line, /^CHECK gate-host-disk warn · gpu1 14\.0G free, under 25G: docker build cache 7\.5G, docker compose:leihbase 6\.0G, docker images \(other\) 4\.0G, at /);
  assert.doesNotMatch(r.line, /docker image:|example-local-gate|untagged/);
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
  const img = [{ id: 1, repo: 'app', size: '2GB', proj: 'stack' }];
  for (const s of [
    { inspectExit: 1 },          // inspect fails: images would fall back to their repository quietly
    { inspect: 'empty' },        // inspect answers nothing for an image it was asked about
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
    /^CHECK gate-host-disk warn · gpu1 14\.0G free, under 25G: docker compose:stack 1\.9G, ~\/\.cache 1\.0G, docker build cache 0\.9G, at /);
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
  const img = [{ id: 1, repo: 'app', size: '2GB', proj: 'stack' }];
  for (const s of [
    { lsAfter: '\\n' },                                    // a blank line after the image list
    { lsAfter: `\\n${sha(1)}|app|2GB\\n` },                // a blank record inside it (the row after is a known image)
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

test('DISK: docker metadata outside the protocol is made safe on the host: a low host still fails, never UNREAD', () => {
  const f = fleet({ gpu0: { free: 5 * G, cache: '0B', docker: [
    { id: 1, repo: 'r', size: '2GB', proj: 'a,b' },          // a compose project label with a comma
    { id: 2, repo: 'x'.repeat(150), size: '1GB' },           // a repository name past the line's bound
  ] } });
  const r = check(f, { CHECK_DISK_DIRS: '~/.cache' });
  assert.match(r.line, /^CHECK gate-host-disk fail · gpu0 5\.0G free, under 10G: docker compose:a_b 1\.9G, docker images \(other\) 0\.9G, at /, r.line);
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
  const f = fleet({ gpu1: { free: 14 * G, docker: [{ id: 1, repo: 'app', size: '2GB', proj: 'stack' }], cache: '1GB', sdf: 'unterminated' } });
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
    const f = fleet({ gpu1: { free: 14 * G, docker: [{ id: 1, repo: 'app', size: '2GB', proj: 'stack' }], sdfRaw } });
    assert.match(check(f, { CHECK_DISK_DIRS: '~/.cache' }).line,
      /^CHECK gate-host-disk warn · gpu1 14\.0G free, under 25G: .*\(docker unreadable\), at /, sdfRaw);
  }
  const f = fleet({ gpu1: { free: 14 * G, docker: [{ id: 1, repo: 'app', size: '2GB', proj: 'stack' }],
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

// xreview #212 r10 (12-23): a compose project label holding the protocol's | or a newline split the record before it
// was made safe, so a readable docker read as partial; now the label travels as JSON and is decoded, then made safe
test('DISK: a compose label with | or a newline is read and made safe, not a partial docker read', () => {
  for (const proj of ['a|b', 'a\nb']) {
    const f = fleet({ gpu0: { free: 5 * G, cache: '0B', docker: [{ id: 1, repo: 'r', size: '2GB', proj }] } });
    const line = check(f, { CHECK_DISK_DIRS: '~/.cache' }).line;
    assert.match(line, /^CHECK gate-host-disk fail · gpu0 5\.0G free, under 10G: docker compose:a_b 1\.9G, at /, `${JSON.stringify(proj)}: ${line}`);
  }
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
test('DISK: a compose label that is not a valid JSON string is a partial docker read', () => {
  for (const labelRaw of ['"a"junk"', '"a\\qb"', '"a', 'a']) {
    const f = fleet({ gpu0: { free: 5 * G, cache: '0B', docker: [{ id: 1, repo: 'r', size: '2GB', labelRaw }] } });
    const line = check(f, { CHECK_DISK_DIRS: '~/.cache' }).line;
    assert.match(line, /^CHECK gate-host-disk fail · gpu0 5\.0G free, under 10G: .*\(docker unreadable\), at /, `${labelRaw}: ${line}`);
  }
});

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

// The CHECK never names an image repository or registry (its line is public; a private registry's name is not): an
// image outside a compose project is summed into "docker images (other)", untagged ones too. A compose project still
// reads by its name.
const PRIVATE = /registry\.example|:5000|team\/|\bapp\b|\bsvc\b|1\.4\.2|docker image:/;
test('DISK: an image from a private registry, outside any compose project, is never named: its size is docker images (other)', () => {
  const f = fleet({ gpu1: { free: 14 * G, cache: '0B', docker: [
    { id: 1, repo: 'registry.example:5000/team/app', size: '7.9GB' },
    { id: 1, repo: 'registry.example:5000/team/app', size: '7.9GB' },          // the same image under a second tag: once
    { id: 2, repo: '<none>', size: '1.07GB' },
    { id: 3, repo: 'registry.example:5000/team/svc', size: '2.15GB', proj: 'stack' },   // the control: a compose project
  ] } });
  const r = check(f, { CHECK_DISK_DIRS: '~/.cache' });
  // 7.9e9 + 1.07e9 bytes = 8.35 GiB; the compose project's 2.15e9 = 2.0 GiB
  assert.match(r.line, /^CHECK gate-host-disk warn · gpu1 14\.0G free, under 25G: docker images \(other\) 8\.4G, docker compose:stack 2\.0G, at /, r.line);
  assert.doesNotMatch(r.line, PRIVATE, r.line);
});

test('DISK: the probe never asks docker for a tag, and names no repository in any line it prints', () => {
  const probe = readFileSync(join(import.meta.dirname, '..', 'scripts', 'checks', 'gate-host-disk-probe.sh'), 'utf8');
  assert.doesNotMatch(probe, /\{\{\.Tag\}\}/);
  assert.doesNotMatch(probe, /\{\{\.Repository\}\}/);
  assert.doesNotMatch(probe, /key = "docker image:"/);
});

test('DISK: a "docker image:" line from a host is folded into docker images (other) by the CHECK itself, never shown', () => {
  const f = fleet({ gpu0: { answer: `free_kb ${14 * G} size_kb ${SIZE}\\nuse ${3 * G} docker image:registry.example/team/app\\nuse ${G} docker image:untagged\\nuse ${2 * G} docker compose:stack\\nuse ${G / 2} docker images (other)\\nend\\n` } });
  const r = check(f);
  assert.match(r.line, /^CHECK gate-host-disk warn · gpu0 14\.0G free, under 25G: docker images \(other\) 4\.5G, docker compose:stack 2\.0G, at /, r.line);
  assert.doesNotMatch(r.line, PRIVATE, r.line);
});

test('DISK: the probe itself prints no repository: its raw lines, read before the CHECK folds anything', () => {
  const f = fleet({ gpu1: { free: 14 * G, cache: '0B', docker: [
    { id: 1, repo: 'registry.example:5000/team/app', size: '7.9GB' }, { id: 2, repo: '<none>', size: '1.07GB' },
    { id: 3, repo: 'registry.example:5000/team/svc', size: '2.15GB', proj: 'stack' },
  ] } });
  const probe = readFileSync(join(import.meta.dirname, '..', 'scripts', 'checks', 'gate-host-disk-probe.sh'), 'utf8');
  const r = spawnSync(f.ssh, ['gpu1', `bash -s -- ${25 * G}`], { input: probe, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const labels = r.stdout.split('\n').filter((l) => l.startsWith('use ')).map((l) => l.replace(/^use \d+ /, '')).sort();
  assert.deepEqual(labels, ['docker compose:stack', 'docker images (other)'], r.stdout);
  assert.doesNotMatch(r.stdout, PRIVATE, r.stdout);
});
