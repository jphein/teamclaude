import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpDirSync } from '../test-helpers/tmp.js';
import { checkUpstreamSync } from '../scripts/upstream-sync-check.mjs';

// CLAUDE.md: "No upstream commit reaches master unread: upstream syncs come only from a pinned, read upstream sha on a
// read branch, never upstream's moving master as a PR head." Each test builds a small fork and its upstream in one
// repository: `up` is upstream's branch, `master` the fork's, and `root` the fork's first own commit.
const SCRIPT = new URL('../scripts/upstream-sync-check.mjs', import.meta.url).pathname;
const DOC = 'docs/UPSTREAM-SYNC-2027-01-02.md';

function fork(t) {
  const dir = tmpDirSync(t, 'upstream-sync-');
  const git = (...a) => {
    const r = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' });
    assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const commit = (path, text, msg = path) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
    git('add', '--', path); git('commit', '-q', '-m', msg);
    return git('rev-parse', 'HEAD');
  };
  const merge = (ref) => { git('merge', '-q', '--no-ff', '--no-edit', ref); return git('rev-parse', 'HEAD'); };
  git('init', '-q', '-b', 'up');
  commit('shared.js', 'shared');
  git('checkout', '-q', '-b', 'master');
  const root = commit('fork.js', 'fork');
  git('checkout', '-q', 'up');
  const u1 = commit('u1.js', '1'), u2 = commit('u2.js', '2');
  git('checkout', '-q', 'master'); git('checkout', '-q', '-b', 'sync');
  const check = (head = 'HEAD', base = 'master') => checkUpstreamSync({ cwd: dir, base, head, root });
  return { dir, git, commit, merge, root, u1, u2, check };
}
const pin = (sha, ...names) => `# Sync\n\nPinned upstream sha: ${sha}\n\n${names.map((n) => `- \`${n}\`: read\n`).join('')}`;
const refused = (r, re) => { assert.equal(r.status, 1, r.lines.join('\n')); assert.match(r.lines.join('\n'), re); };

test('a branch with only the fork\'s own commits passes', (t) => {
  const f = fork(t); f.commit('a.js', 'a');
  const r = f.check();
  assert.equal(r.status, 0, r.lines.join('\n'));
  assert.match(r.lines.join('\n'), /no upstream commit/);
});

test('the head is the merge base: nothing to check, passes', (t) => {
  assert.equal(fork(t).check().status, 0);
});

test('an upstream merge with no pin is refused, and its commits are named', (t) => {
  const f = fork(t); f.merge('up');
  const r = f.check();
  refused(r, /not under a pinned/);
  for (const u of [f.u1, f.u2]) assert.ok(r.lines.join('\n').includes(u.slice(0, 12)), 'names the commit');
});

test('upstream\'s own branch as the head is refused, even when a commit in it writes a pin', (t) => {
  const f = fork(t); f.git('checkout', '-q', 'up');
  refused(f.check(), /head is an upstream commit/);
  f.commit(DOC, pin(f.u2, f.u1, f.u2));
  refused(f.check(), /head is an upstream commit/);
});

test('a pinned sync whose record names every commit passes, by full or short sha', (t) => {
  const f = fork(t); f.merge(f.u2); f.commit(DOC, pin(f.u2, f.u1.slice(0, 7), f.u2));
  const r = f.check();
  assert.equal(r.status, 0, r.lines.join('\n'));
  assert.match(r.lines.join('\n'), /2 upstream commit/);
});

test('the pin may be committed before the merge', (t) => {
  const f = fork(t); f.commit(DOC, pin(f.u2, f.u1, f.u2)); f.merge(f.u2);
  assert.equal(f.check().status, 0);
});

test('upstream moved after the pin: the later commits are refused by name, the pinned ones are not', (t) => {
  const f = fork(t); f.git('checkout', '-q', 'up'); const u3 = f.commit('u3.js', '3');
  f.git('checkout', '-q', 'sync'); f.merge('up'); f.commit(DOC, pin(f.u2, f.u1, f.u2, u3));
  const r = f.check();
  refused(r, /not under a pinned/);
  assert.ok(r.lines.join('\n').includes(u3.slice(0, 12)));
  assert.ok(!r.lines.join('\n').includes(f.u1.slice(0, 12)), 'a pinned commit is not listed');
});

test('a commit the record does not name was not read: refused by name', (t) => {
  const f = fork(t); f.merge(f.u2); f.commit(DOC, pin(f.u2, f.u2));
  const r = f.check();
  refused(r, /not named in/);
  assert.ok(r.lines.join('\n').includes(f.u1.slice(0, 12)));
});

test('a name shorter than 7 characters, or inside a longer hex word, names nothing', (t) => {
  for (const name of [(u) => u.slice(0, 6), (u) => `${u}0`, (u) => `0${u}`]) {
    const f = fork(t); f.merge(f.u2); f.commit(DOC, pin(f.u2, name(f.u1), f.u2));
    refused(f.check(), /not named in/);
  }
});

test('a pin is a full sha on its own line: a branch name, a short sha or a passing mention pins nothing', (t) => {
  for (const line of ['Pinned upstream sha: up', null, 'See: Pinned upstream sha: SHA', 'Pinned upstream sha: SHA or later']) {
    const f = fork(t); f.merge(f.u2);
    f.commit(DOC, `${(line ?? `Pinned upstream sha: ${f.u2.slice(0, 12)}`).replace('SHA', f.u2)}\n\n${f.u1} ${f.u2}\n`);
    refused(f.check(), /not under a pinned/);
  }
});

test('a record upstream wrote, or changed, does not count', (t) => {
  const f = fork(t); f.git('checkout', '-q', 'up'); f.commit(DOC, pin(f.u2, f.u1, f.u2));
  f.git('checkout', '-q', 'sync'); f.merge('up');
  refused(f.check(), /not under a pinned/);
  // the fork edits the file upstream brought in: still a file with upstream's words in it
  f.commit(DOC, pin(f.git('rev-parse', 'up'), f.u1, f.u2, f.git('rev-parse', 'up')));
  refused(f.check(), /not under a pinned/);
});

test('a pin outside docs/UPSTREAM-SYNC-<date>.md, or only in the working tree, does not count', (t) => {
  const f = fork(t); f.merge(f.u2); f.commit('docs/NOTES.md', pin(f.u2, f.u1, f.u2));
  refused(f.check(), /not under a pinned/);
  writeFileSync(join(f.dir, DOC), pin(f.u2, f.u1, f.u2));
  refused(f.check(), /not under a pinned/);
});

test('a committed record is read as committed, whatever the working tree says', (t) => {
  const f = fork(t); f.merge(f.u2); f.commit(DOC, pin(f.u2, f.u2));
  writeFileSync(join(f.dir, DOC), pin(f.u2, f.u1, f.u2));
  refused(f.check(), /not named in/);
});

test('a second, unpinned upstream line beside a pinned one is refused', (t) => {
  const f = fork(t); f.git('checkout', '-q', '-b', 'up-side', f.u1); const side = f.commit('side.js', 's');
  f.git('checkout', '-q', 'sync'); f.merge(f.u2); f.merge('up-side'); f.commit(DOC, pin(f.u2, f.u1, f.u2, side));
  const r = f.check();
  refused(r, /not under a pinned/);
  assert.ok(r.lines.join('\n').includes(side.slice(0, 12)));
});

test('each of two pins in one record covers its own line', (t) => {
  const f = fork(t); f.git('checkout', '-q', '-b', 'up-side', f.u1); const side = f.commit('side.js', 's');
  f.git('checkout', '-q', 'sync'); f.merge(f.u2); f.merge('up-side');
  f.commit(DOC, `${pin(f.u2, f.u1, f.u2)}\nPinned upstream sha: ${side}\n`);
  assert.equal(f.check().status, 0, f.check().lines.join('\n'));
});

test('a pin on the fork\'s own merge commit pins nothing: the pin is an upstream sha', (t) => {
  const f = fork(t); const m = f.merge(f.u2); f.commit(DOC, pin(m, f.u1, f.u2));
  refused(f.check(), /not under a pinned/);
});

test('a history with no common root is upstream\'s too', (t) => {
  const f = fork(t); f.git('checkout', '-q', '--orphan', 'other'); f.git('rm', '-rfq', '.'); f.commit('o.js', 'o');
  f.git('checkout', '-q', 'sync'); f.git('merge', '-q', '--no-edit', '--allow-unrelated-histories', 'other');
  refused(f.check(), /not under a pinned/);
});

test('an upstream commit already on the base is not checked again', (t) => {
  const f = fork(t); f.git('checkout', '-q', 'master'); f.merge(f.u2);
  f.git('checkout', '-q', '-b', 'next'); f.commit('n.js', 'n');
  assert.equal(f.check().status, 0);
});

test('a replace ref cannot hide an upstream commit', (t) => {
  const f = fork(t); const own = f.commit('a.js', 'a'); f.merge(f.u2);
  f.git('replace', 'HEAD', own);
  refused(f.check(f.git('rev-parse', 'HEAD')), /not under a pinned/);
});

test('what cannot be told is exit 2, never a pass: a shallow clone, an unknown ref, a base outside the fork', (t) => {
  const f = fork(t); f.commit('a.js', 'a');
  const unsure = (r, re) => { assert.equal(r.status, 2, r.lines.join('\n')); assert.match(r.lines.join('\n'), re); };
  unsure(f.check('nope'), /unknown/);
  unsure(f.check('HEAD', 'nope'), /unknown/);
  unsure(f.check('HEAD', 'up'), /not the fork/);
  const s = tmpDirSync(t, 'upstream-sync-shallow-');
  f.git('clone', '-q', '--depth', '1', `file://${f.dir}`, join(s, 'c'));
  unsure(checkUpstreamSync({ cwd: join(s, 'c'), base: 'HEAD', head: 'HEAD', root: f.root }), /shallow/);
});

test('the command exits with the status and uses the real fork\'s first commit: another repository is exit 2', (t) => {
  const f = fork(t); f.commit('a.js', 'a');
  const r = spawnSync(process.execPath, [SCRIPT, 'master', 'HEAD'], { cwd: f.dir, encoding: 'utf8' });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /not the fork/);
});

test('the gate runs it first, against the gate\'s base, and stops on a refusal', (t) => {
  const f = fork(t);
  mkdirSync(join(f.dir, 'scripts'));
  writeFileSync(join(f.dir, 'scripts/gate.sh'), readFileSync(new URL('../scripts/gate.sh', import.meta.url)));
  writeFileSync(join(f.dir, 'scripts/upstream-sync-check.mjs'), 'console.log(`checked ${process.argv.slice(2).join(" ")}`); process.exit(1);');
  const r = spawnSync('bash', [join(f.dir, 'scripts/gate.sh'), 'master'], { cwd: f.dir, encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', HOME: f.dir, XDG_CACHE_HOME: join(f.dir, 'cache') } });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.ok(r.stdout.includes(`checked ${f.git('rev-parse', 'master')}`), r.stdout);
  assert.match(r.stderr, /^gate: FAILED at upstream sync /m);
  assert.doesNotMatch(r.stdout, /gate: tests/, 'nothing runs after a refusal');
});
