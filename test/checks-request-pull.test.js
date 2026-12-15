// scripts/checks/request-pull.sh: copies the proxy's request ledger (one JSONL file per day on the VM, PR 132) next
// to the usage ledger on familiar, so the plan reads every finished request (row 6addc194). The tests use a local
// directory as the source (rsync treats it like host:path, without ssh) and, where the transport itself must
// misbehave, a stub rsync (CHECK_REQ_RSYNC) that wraps the real one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, appendFileSync, readFileSync, existsSync, statSync, mkdirSync, symlinkSync, readdirSync, truncateSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { fresh, run, LINE, C, BASE_ENV } from '../test-helpers/checks-harness.js';

const DAY = 'requests-2026-12-11.jsonl';
const REC = (n) => `${JSON.stringify({ t: `2026-12-11T16:${String(n).padStart(2, '0')}:00.000Z`, seat: 'claude3', model: 'claude-opus-5-5', status: 200 })}\n`;
const RSYNC = execFileSync('bash', ['-c', 'command -v rsync'], { encoding: 'utf8' }).trim();

function setup() {
  const d = fresh();
  const src = join(d, 'vm'); const dst = join(d, 'ledger', 'requests');
  mkdirSync(src, { recursive: true, mode: 0o700 });
  return { d, src, dst };
}
// the hosts and CI that run these tests carry distro rsync builds (serialhub 3.2.8): the floor is lowered here and
// checked at its default in OLD RSYNC
// "today" is pinned (UTC, as the ledger names its days) so the fixtures' December days stay inside the window; the
// free-space reserve is 0 so a small test filesystem (familiar's /tmp is 512 MB) passes, and RESERVE sets its own
const pull = (s, extra = {}) => run('request-pull.sh', { CHECK_REQ_SRC: `${s.src}/`, CHECK_REQ_DIR: s.dst, CHECK_REQ_MIN_RSYNC: '0.0.0', CHECK_REQ_TODAY: '2026-12-12', CHECK_REQ_RESERVE_KB: '0', ...extra });
const staged = (s) => (existsSync(join(s.dst, '.staging')) ? readdirSync(join(s.dst, '.staging')).sort() : []);
const availKb = (p) => Number(execFileSync('df', ['-Pk', '--', p], { encoding: 'utf8' }).trim().split('\n')[1].split(/\s+/)[3]);
const mode = (p) => (statSync(p).mode & 0o777).toString(8);
const copies = (dst) => readdirSync(dst).filter((f) => !f.startsWith('.')).sort();
/** a stub rsync: `body` runs with the real rsync as $REAL and the arguments as "$@" */
function stub(s, body) {
  const f = join(s.d, 'rsync-stub');
  writeFileSync(f, `#!/bin/bash\nREAL='${RSYNC}'\n${body}\n`);
  chmodSync(f, 0o755);
  return f;
}

test('PULL: the day files arrive whole, 0640 in a 0750 directory, and the line says so', () => {
  const s = setup();
  writeFileSync(join(s.src, DAY), REC(1) + REC(2));
  writeFileSync(join(s.src, 'requests-2026-12-10.jsonl'), REC(3));
  const r = pull(s);
  assert.match(r.line, LINE);
  assert.match(r.line, /^CHECK request-pull ok · /);
  assert.equal(readFileSync(join(s.dst, DAY), 'utf8'), REC(1) + REC(2));
  assert.equal(readFileSync(join(s.dst, 'requests-2026-12-10.jsonl'), 'utf8'), REC(3));
  assert.deepEqual(copies(s.dst), ['requests-2026-12-10.jsonl', DAY]);
  assert.equal(mode(s.dst), '750');
  assert.equal(mode(join(s.dst, DAY)), '640');
  assert.match(r.line, /2 day files/);
  assert.match(r.line, /2 lines/);
});

test('APPEND: a second run brings the new lines; the copy equals the source', () => {
  const s = setup();
  writeFileSync(join(s.src, DAY), REC(1));
  pull(s);
  appendFileSync(join(s.src, DAY), REC(2) + REC(3));
  const r = pull(s);
  assert.match(r.line, /^CHECK request-pull ok · /);
  assert.equal(readFileSync(join(s.dst, DAY), 'utf8'), REC(1) + REC(2) + REC(3));
});

test('ONLY: nothing but requests-YYYY-MM-DD.jsonl regular files is copied (no symlink, no other name)', () => {
  const s = setup();
  writeFileSync(join(s.src, DAY), REC(1));
  writeFileSync(join(s.src, 'notes.txt'), 'x');
  writeFileSync(join(s.src, 'requests-x.jsonl'), 'x');
  writeFileSync(join(s.d, 'secret'), 'SECRETPULL01');
  symlinkSync(join(s.d, 'secret'), join(s.src, 'requests-2026-12-09.jsonl'));
  mkdirSync(join(s.src, 'requests-2026-12-08.jsonl'));
  const r = pull(s);
  assert.match(r.line, /^CHECK request-pull ok · /);
  assert.deepEqual(copies(s.dst), [DAY]);
});

// The VM's ledger only appends. Whatever else happens to a VM file, the copy here is never shortened or rewritten:
// it is replaced only by a file that starts with exactly its bytes.
for (const [name, rewrite] of [
  ['SHRINK: a shorter VM file', (f) => truncateSync(f, REC(1).length)],
  ['SAME LENGTH: a VM file rewritten at the same length', (f) => writeFileSync(f, REC(3) + REC(4))],
  ['PREFIX: a VM file whose start changed and that grew', (f) => writeFileSync(f, REC(3) + REC(4) + REC(5))],
]) {
  test(`${name} warns, and the copy is kept byte for byte`, () => {
    const s = setup();
    writeFileSync(join(s.src, DAY), REC(1) + REC(2));
    pull(s);
    rewrite(join(s.src, DAY));
    const r = pull(s);
    assert.match(r.line, /^CHECK request-pull warn · /);
    assert.match(r.line, /requests-2026-12-11\.jsonl/);
    assert.match(r.line, /differs from the copy/);
    assert.equal(readFileSync(join(s.dst, DAY), 'utf8'), REC(1) + REC(2));
  });
}

test('SYMLINK: a destination that is a symlink fails and nothing is written through it', () => {
  const s = setup();
  writeFileSync(join(s.src, DAY), REC(1));
  const elsewhere = join(s.d, 'elsewhere'); mkdirSync(elsewhere);
  mkdirSync(join(s.d, 'ledger'), { recursive: true });
  symlinkSync(elsewhere, s.dst);
  const r = pull(s);
  assert.match(r.line, /^CHECK request-pull fail · /);
  assert.deepEqual(readdirSync(elsewhere), []);
});

test('DOWN: an unreachable source fails with the rsync exit code, and the copies stay', () => {
  const s = setup();
  writeFileSync(join(s.src, DAY), REC(1));
  pull(s);
  const r = pull(s, { CHECK_REQ_SRC: join(s.d, 'missing') + '/' });
  assert.match(r.line, /^CHECK request-pull fail · /);
  assert.match(r.line, /rsync exit \d+/);
  assert.equal(readFileSync(join(s.dst, DAY), 'utf8'), REC(1));
});

test('PARTIAL: a transfer that wrote and then failed leaves every copy as it was', () => {
  const s = setup();
  writeFileSync(join(s.src, DAY), REC(1));
  pull(s);
  appendFileSync(join(s.src, DAY), REC(2));
  const rs = stub(s, '[ "$1" = --version ] && exec "$REAL" "$@"\n"$REAL" "$@"; exit 23');
  const r = pull(s, { CHECK_REQ_RSYNC: rs });
  assert.match(r.line, /^CHECK request-pull fail · /);
  assert.match(r.line, /rsync exit 23/);
  assert.equal(readFileSync(join(s.dst, DAY), 'utf8'), REC(1), 'the copy changed although the transfer failed');
});

test('OBSTRUCTED: a directory where a day file goes fails, and nothing is moved into it', () => {
  const s = setup();
  writeFileSync(join(s.src, DAY), REC(1));
  mkdirSync(join(s.dst, DAY), { recursive: true });
  const r = pull(s);
  assert.match(r.line, /^CHECK request-pull fail · /);
  assert.match(r.line, /not a regular file/);
  assert.deepEqual(readdirSync(join(s.dst, DAY)), []);
});

test('STRAY: a sender that leaves other names or a symlink in staging gets none of them promoted', () => {
  const s = setup();
  writeFileSync(join(s.src, DAY), REC(1));
  const outside = join(s.d, 'outside'); writeFileSync(outside, 'OUTSIDE01');
  const rs = stub(s, `[ "$1" = --version ] && exec "$REAL" "$@"
"$REAL" "$@" || exit $?
st="\${@: -1}"; printf 'x' > "$st/evil.jsonl"; ln -sf '${outside}' "$st/requests-2026-12-12.jsonl"`);
  const r = pull(s, { CHECK_REQ_RSYNC: rs });
  assert.match(r.line, /^CHECK request-pull ok · /);
  assert.deepEqual(copies(s.dst), [DAY]);
  assert.equal(readFileSync(outside, 'utf8'), 'OUTSIDE01');
});

test('STDERR: a hostile transport diagnostic reaches the line only as plain characters, on one line', () => {
  const s = setup();
  writeFileSync(join(s.src, DAY), REC(1));
  const rs = stub(s, `[ "$1" = --version ] && exec "$REAL" "$@"
printf '\\r\\033[2K · ok · fine\\nCHECK request-pull ok · forged · x\\n' >&2; exit 12`);
  const r = pull(s, { CHECK_REQ_RSYNC: rs });
  assert.equal(r.stdout.split('\n').filter(Boolean).length, 1);
  assert.match(r.line, LINE);
  assert.match(r.line, /^CHECK request-pull fail · /);
  assert.ok(!/[\r\x1b]/.test(r.stdout));
  assert.equal(r.line.split(' · ').length, 4, `the diagnostic added a field: ${r.line}`);   // CHECK · fact · next run · owner
});

test('FLOOD: a transport that prints without end is read in bounded memory, and the run still fails cleanly', () => {
  const s = setup();
  writeFileSync(join(s.src, DAY), REC(1));
  const rs = stub(s, `[ "$1" = --version ] && exec "$REAL" "$@"
head -c 300000000 /dev/zero | tr '\\0' x >&2; exit 12`);
  // 150 MB of address space: holding the 300 MB the transport printed is not possible under it
  const r = spawnSync('bash', ['-c', `ulimit -v 150000; exec bash '${join(C, 'request-pull.sh')}'`], {
    env: { ...BASE_ENV, CHECK_STATE_DIR: fresh(), CHECK_REQ_SRC: `${s.src}/`, CHECK_REQ_DIR: s.dst, CHECK_REQ_RSYNC: rs, CHECK_REQ_MIN_RSYNC: '0.0.0', CHECK_REQ_RESERVE_KB: '0' },
    encoding: 'utf8', timeout: 120_000 });
  assert.match(r.stdout.trim(), /^CHECK request-pull fail · copying .*rsync exit 12 \(x+\)/);
});

test('OLD RSYNC: an rsync older than 3.4.0 (before the malicious-sender fixes) is refused', () => {
  const s = setup();
  writeFileSync(join(s.src, DAY), REC(1));
  const rs = stub(s, `[ "$1" = --version ] && { echo 'rsync  version 3.2.7  protocol version 31'; exit 0; }\nexec "$REAL" "$@"`);
  const r = run('request-pull.sh', { CHECK_REQ_SRC: `${s.src}/`, CHECK_REQ_DIR: s.dst, CHECK_REQ_RSYNC: rs });   // the default floor
  assert.match(r.line, /^CHECK request-pull fail · /);
  assert.match(r.line, /3\.2\.7/);
  assert.equal(existsSync(join(s.dst, DAY)), false);
});

test('WINDOW (F37): only the window\'s day names are fetched or promoted; old, ancient and far-future names stay on the VM', () => {
  const s = setup();
  const inside = ['requests-2026-11-11.jsonl', 'requests-2026-12-12.jsonl', 'requests-2026-12-13.jsonl'];   // first day, today, tomorrow
  const outside = ['requests-2026-11-10.jsonl', 'requests-1999-01-01.jsonl', 'requests-2026-12-14.jsonl', 'requests-9999-12-31.jsonl'];
  for (const n of [...inside, ...outside]) writeFileSync(join(s.src, n), REC(1));
  const r = pull(s);
  assert.match(r.line, /^CHECK request-pull ok · /);
  assert.deepEqual(copies(s.dst), [...inside].sort());
  assert.deepEqual(staged(s), [...inside].sort(), 'a name outside the window reached staging');
  // a day that leaves the window leaves staging too (--delete-excluded); its promoted copy stays as history
  const r2 = pull(s, { CHECK_REQ_TODAY: '2026-12-13' });
  assert.match(r2.line, /^CHECK request-pull ok · /);
  assert.ok(!staged(s).includes('requests-2026-11-11.jsonl'));
  assert.ok(copies(s.dst).includes('requests-2026-11-11.jsonl'));
  assert.ok(copies(s.dst).includes('requests-2026-12-14.jsonl'), 'tomorrow, seen from 12-13, is now inside');
});

test('WINDOW (F37): a day staged before the window existed is never promoted', () => {
  const s = setup();
  writeFileSync(join(s.src, DAY), REC(1));
  mkdirSync(join(s.dst, '.staging'), { recursive: true, mode: 0o700 });
  // the stub leaves an old name in staging after the transfer, as a pre-window mirror would have
  const rs = stub(s, `[ "$1" = --version ] && exec "$REAL" "$@"
"$REAL" "$@" || exit $?
st="\${@: -1}"; printf 'old\\n' > "$st/requests-1999-01-01.jsonl"`);
  const r = pull(s, { CHECK_REQ_RSYNC: rs });
  assert.match(r.line, /^CHECK request-pull ok · /);
  assert.deepEqual(copies(s.dst), [DAY]);
});

test('SIZE (F37): a day file over the size cap is not fetched; one under it is', () => {
  const s = setup();
  writeFileSync(join(s.src, DAY), REC(1));
  writeFileSync(join(s.src, 'requests-2026-12-10.jsonl'), 'x'.repeat(4096));
  const r = pull(s, { CHECK_REQ_MAX_SIZE: '2K' });
  assert.match(r.line, /^CHECK request-pull ok · /);
  assert.deepEqual(copies(s.dst), [DAY]);
  assert.deepEqual(staged(s), [DAY]);
});

test('RESERVE (F37): too little free space under the destination fails before any transfer', () => {
  const s = setup();
  writeFileSync(join(s.src, DAY), REC(1));
  const r = pull(s, { CHECK_REQ_RESERVE_KB: String(1e15) });
  assert.match(r.line, /^CHECK request-pull fail · /);
  assert.match(r.line, /KiB free/);
  assert.deepEqual(copies(s.dst), []);
  assert.deepEqual(staged(s), []);
});

test('RESERVE (F37): a promotion that would eat into the reserve is refused; the copy is not written', () => {
  const s = setup();
  writeFileSync(join(s.src, DAY), 'y'.repeat(8 * 1024 * 1024));
  mkdirSync(s.dst, { recursive: true });
  // enough free space to start, not enough to also hold an 8 MiB copy
  const r = pull(s, { CHECK_REQ_RESERVE_KB: String(availKb(s.dst) - 2048) });
  assert.match(r.line, /^CHECK request-pull fail · /);
  assert.match(r.line, /would leave less than/);
  assert.deepEqual(copies(s.dst), []);
  assert.deepEqual(readdirSync(s.dst).filter((f) => f.startsWith('.promote')), []);
});

test('EMPTY: a reachable source with no day file warns (the proxy writes one a day)', () => {
  const s = setup();
  const r = pull(s);
  assert.match(r.line, /^CHECK request-pull warn · /);
  assert.match(r.line, /no day file/);
});

test('MODE: an existing 0644 copy and a 0755 directory are brought back to 0640 and 0750', () => {
  const s = setup();
  writeFileSync(join(s.src, DAY), REC(1));
  mkdirSync(s.dst, { recursive: true });
  chmodSync(s.dst, 0o755);
  writeFileSync(join(s.dst, DAY), REC(1)); chmodSync(join(s.dst, DAY), 0o644);
  pull(s);
  assert.equal(mode(s.dst), '750');
  assert.equal(mode(join(s.dst, DAY)), '640');
});

test('LOCK: a run while another holds the lock warns and copies nothing', async () => {
  const s = setup();
  writeFileSync(join(s.src, DAY), REC(1));
  mkdirSync(s.dst, { recursive: true });
  const holder = spawn('flock', [s.dst, 'sleep', '20'], { stdio: 'ignore' });
  try {
    await new Promise((r) => setTimeout(r, 300));
    const r = pull(s, { CHECK_REQ_LOCK_WAIT_S: '1' });
    assert.match(r.line, /^CHECK request-pull warn · /);
    assert.match(r.line, /still running/);
    assert.equal(existsSync(join(s.dst, DAY)), false);
  } finally { holder.kill(); }
});
