// scripts/checks/request-pull.sh: copies the proxy's request ledger (one JSONL file per day on the VM, PR 132) next
// to the usage ledger on familiar, so the plan reads every finished request (row 6addc194). The tests use a local
// directory as the source; rsync treats it the same way as host:path, only without ssh.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, appendFileSync, readFileSync, existsSync, statSync, mkdirSync, symlinkSync, readdirSync, truncateSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fresh, run, LINE } from '../test-helpers/checks-harness.js';

const DAY = 'requests-2026-12-11.jsonl';
const REC = (n) => `${JSON.stringify({ t: `2026-12-11T16:${String(n).padStart(2, '0')}:00.000Z`, seat: 'claude3', model: 'claude-opus-5-5', status: 200 })}\n`;

function setup() {
  const d = fresh();
  const src = join(d, 'vm'); const dst = join(d, 'ledger', 'requests');
  mkdirSync(src, { recursive: true, mode: 0o700 });
  return { d, src, dst };
}
const pull = (s, extra = {}) => run('request-pull.sh', { CHECK_REQ_SRC: `${s.src}/`, CHECK_REQ_DIR: s.dst, ...extra });
const mode = (p) => (statSync(p).mode & 0o777).toString(8);

test('PULL: the day files arrive whole, 0640 in a 0750 directory, and the line says so', () => {
  const s = setup();
  writeFileSync(join(s.src, DAY), REC(1) + REC(2));
  writeFileSync(join(s.src, 'requests-2026-12-10.jsonl'), REC(3));
  const r = pull(s);
  assert.match(r.line, LINE);
  assert.match(r.line, /^CHECK request-pull ok · /);
  assert.equal(readFileSync(join(s.dst, DAY), 'utf8'), REC(1) + REC(2));
  assert.equal(readFileSync(join(s.dst, 'requests-2026-12-10.jsonl'), 'utf8'), REC(3));
  assert.equal(mode(s.dst), '750');
  assert.equal(mode(join(s.dst, DAY)), '640');
  assert.match(r.line, /2 day files/);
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
  assert.deepEqual(readdirSync(s.dst).filter((f) => !f.startsWith('.')).sort(), [DAY]);
});

test('SHRINK: a source file shorter than the copy never shortens the copy, and the line warns', () => {
  const s = setup();
  writeFileSync(join(s.src, DAY), REC(1) + REC(2));
  pull(s);
  truncateSync(join(s.src, DAY), REC(1).length);
  const r = pull(s);
  assert.match(r.line, /^CHECK request-pull warn · /);
  assert.match(r.line, /requests-2026-12-11\.jsonl/);
  assert.match(r.line, /shorter/);
  assert.equal(readFileSync(join(s.dst, DAY), 'utf8'), REC(1) + REC(2));
});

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

test('COPY FAILS: a listing that works and a copy that does not (a directory where a day file goes) fails', () => {
  const s = setup();
  writeFileSync(join(s.src, DAY), REC(1));
  mkdirSync(join(s.dst, DAY, 'sub'), { recursive: true });
  const r = pull(s);
  assert.match(r.line, /^CHECK request-pull fail · copying /);
  assert.match(r.line, /rsync exit \d+/);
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
  const holder = spawn('flock', [join(s.dst, '.pull.lock'), 'sleep', '20'], { stdio: 'ignore' });
  try {
    for (let i = 0; i < 50 && !existsSync(join(s.dst, '.pull.lock')); i++) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 200));
    const r = pull(s, { CHECK_REQ_LOCK_WAIT_S: '1' });
    assert.match(r.line, /^CHECK request-pull warn · /);
    assert.match(r.line, /still running/);
    assert.equal(existsSync(join(s.dst, DAY)), false);
  } finally { holder.kill(); }
});
