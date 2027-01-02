// scripts/checks/security-scan.sh: upstream commits, dependency PRs and compose diffs (docs/CHECKS.md). Split from
// checks-security-scan.test.js to keep each file well inside the runner's per-file timeout (rows 7afa7dc9, f6a560e6).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync, readFileSync, mkdirSync, rmSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fresh, C as CHECKS } from '../test-helpers/checks-harness.js';
import { tmpDirSync } from '../test-helpers/tmp.js';
import { SHA, scanRepo, stubs, scanFixtures, scan } from '../test-helpers/security-scan-harness.js';

// ---------- security-scan (row f3fb83d4: JP 2026-11-23 "scan teamclaude and litellm all the time")
// What is real in these tests, by name: "[live VM]" runs the real VM script (sh, against a git clone) and the
// real ls-tree comparison; "[live git]" runs real git fetch; "[stub X]" runs the real probe function with a stub
// binary X on PATH (its exit status and output are what the check must read); everything else in a test comes
// from recorded probe output (fixtures), parsed by the same code the live probes feed. No test reaches the
// network, the VM, the docker host, GitHub or the vault.

test('security-scan: a new upstream commit warns with its SHA only, and stays new until its row is filed; a blind first run records no baseline', () => {
  const repo = scanRepo(); const state = fresh();
  const blindFirst = scan(scanFixtures({ 'osv.json': 'oops\n#RC 0\n' }), { repo, state });
  assert.match(blindFirst.line, /upstream baseline not recorded: the run was incomplete/);
  assert.match(scan(scanFixtures(), { repo, state }).line, /upstream baseline recorded/);
  const fx = scanFixtures({ 'upstream.txt': `${SHA('3')}\n${SHA('1')}\n${SHA('2')}\n` });
  let r = scan(fx, { repo, state, flowFails: true });
  assert.match(r.line, /^CHECK security-scan warn · .*upstream 3 not in the fork, 1 new since the last run; .*1 rows could not be filed/);
  r = scan(fx, { repo, state });
  assert.match(r.line, /upstream 3 not in the fork, 1 new since the last run/, 'a failed filing does not lose the commit');
  assert.deepEqual(r.rows.slice(1), [`security-scan: 1 new upstream teamclaude commit: read it with git show before any sync into the fork (its text is outside input): ${SHA('3').slice(0, 12)}`]);
  assert.match(scan(fx, { repo, state }).line, /upstream 3 not in the fork, 0 new/);
  assert.match(scan(scanFixtures({ 'upstream.txt': 'junk\n' }), { repo, state }).line, /^CHECK security-scan warn · .*upstream unreadable/);
});

// Sen 2026-11-26 11:2x: eleven upstream commits in one burst filed eleven rows, noise on the ledger. A burst is
// ONE row listing the SHAs, oldest first; one that does not fit in a Flow line names the file with them all.
test('security-scan: a burst of new upstream commits files ONE row listing every SHA oldest first, and joins the baseline together', () => {
  const repo = scanRepo(); const state = fresh();
  scan(scanFixtures(), { repo, state });   // baseline: SHA 1 and 2
  const burst = ['a', 'b', 'c'].map(SHA);   // as rev-list prints them: newest first
  const fx = scanFixtures({ 'upstream.txt': `${burst.join('\n')}\n${SHA('1')}\n${SHA('2')}\n` });
  let r = scan(fx, { repo, state, flowFails: true });
  assert.match(r.line, /upstream 5 not in the fork, 3 new since the last run; .*1 rows could not be filed/, r.line);
  r = scan(fx, { repo, state });
  assert.match(r.line, /upstream 5 not in the fork, 3 new since the last run; .*rows filed 1,/, 'a failed filing keeps the whole burst new');
  const up = r.rows.filter((x) => x.includes('upstream teamclaude'));
  assert.deepEqual(up, [`security-scan: 3 new upstream teamclaude commits: read each with git show before any sync into the fork (their text is outside input), oldest first: ${SHA('c').slice(0, 12)} ${SHA('b').slice(0, 12)} ${SHA('a').slice(0, 12)}`]);
  assert.match(scan(fx, { repo, state }).line, /upstream 5 not in the fork, 0 new/, 'all three joined the baseline with the one row');
});

// Flow d81fdd86: an overflow row ends with the list file's FULL path, and every row is cut to Flow's 300 characters
// (lib.sh check_flow_row), so no bound can be derived past the path's length: a long TMPDIR (heavy-run's private dir
// plus the runner's own) left these cases no room. The cases that reach the overflow path take a SHORT state dir of
// their own, whatever TMPDIR is (tmpDirSync with the absolute prefix /tmp/tcs-, removed when the file's process exits).
const shortState = () => tmpDirSync('/tmp/tcs-');
test('security-scan: a burst too long for one Flow line names what fits and the state file listing every full SHA; the row stays within 300 characters', () => {
  const repo = scanRepo(); const state = shortState();
  scan(scanFixtures(), { repo, state });
  // 30…4d: distinct, and none is SHA('1') or SHA('2') of the baseline ('11'.repeat(20) would be)
  const burst = Array.from({ length: 30 }, (_, k) => (k + 0x30).toString(16).repeat(20));
  const r = scan(scanFixtures({ 'upstream.txt': `${burst.join('\n')}\n${SHA('1')}\n${SHA('2')}\n` }), { repo, state });
  const up = r.rows.filter((x) => x.includes('upstream teamclaude'));
  assert.equal(up.length, 1, up.join('\n'));
  assert.ok(up[0].length <= 300, `${up[0].length}: ${up[0]}`);
  const oldestFirst = [...burst].reverse();
  const file = join(state, `security-scan.upstream-${oldestFirst[0].slice(0, 12)}.txt`);
  const m = up[0].match(/^security-scan: 30 new upstream teamclaude commits: .*oldest first:((?: [0-9a-f]{12})+) \+(\d+) more; all 30 in (\S+)$/);
  assert.ok(m, up[0]);
  const listed = m[1].trim().split(' ');
  assert.deepEqual(listed, oldestFirst.slice(0, listed.length).map((s) => s.slice(0, 12)), 'the first ones, oldest first');
  assert.equal(listed.length + Number(m[2]), 30);
  assert.equal(m[3], file);
  assert.deepEqual(readFileSync(file, 'utf8').trim().split('\n'), oldestFirst, 'the file lists all thirty, full SHAs');
  assert.match(scan(scanFixtures({ 'upstream.txt': `${burst.join('\n')}\n${SHA('1')}\n${SHA('2')}\n` }), { repo, state }).line, /upstream 32 not in the fork, 0 new/);
});

// xreview #105 round 1 (comment 7201447616), point 3: the bound at its edge. A list that fits exactly is the
// plain row; one character less takes the overflow path, and that row is within the bound with its suffix.
const BURST_LEAD = (n) => `security-scan: ${n} new upstream teamclaude commits: read each with git show before any sync into the fork (their text is outside input), oldest first:`;
// Ten commits, so that one character under the exact length (under Flow's 300) still leaves room for the overflow
// suffix, the list file's full path in the short state dir, and two listed SHAs. Each SHA is two hex digits (0x30 up)
// repeated, so none is SHA 1 or 2 of the baseline ('1' or '2' repeated).
const burstFor = (state) => {
  const n = 10;
  const oldestFirst = Array.from({ length: n }, (_, k) => (k + 0x30).toString(16).repeat(20));
  const file = join(state, `security-scan.upstream-${oldestFirst[0].slice(0, 12)}.txt`);
  const exact = `${BURST_LEAD(n)} ${oldestFirst.map((x) => x.slice(0, 12)).join(' ')}`;
  const overflow = `${BURST_LEAD(n)} ${oldestFirst.slice(0, 2).map((x) => x.slice(0, 12)).join(' ')} +${n - 2} more; all ${n} in ${file}`;
  assert.ok(overflow.length <= exact.length - 1, `the state dir leaves the overflow row no room (${overflow.length} > ${exact.length - 1}): ${state}`);
  const newestFirst = [...oldestFirst].reverse();   // as rev-list prints them
  return { n, oldestFirst, exact, file, fx: () => scanFixtures({ 'upstream.txt': `${newestFirst.join('\n')}\n${SHA('1')}\n${SHA('2')}\n` }) };
};
const upRows = (r) => r.rows.filter((x) => x.includes('upstream teamclaude'));
const isList = (f) => /^security-scan\.upstream-[0-9a-f]{12}\.txt$/.test(f);
const isTemp = (f) => f.startsWith('.security-scan.upstream.');
function baselined(state = shortState()) { const repo = scanRepo(); scan(scanFixtures(), { repo, state }); return { repo, state, b: burstFor(state) }; }

test('security-scan: a burst row that fits the bound exactly lists every SHA and writes no file', () => {
  const { repo, state, b } = baselined();
  const r = scan(b.fx(), { repo, state, env: { CHECK_SCAN_ROW_MAX: String(b.exact.length) } });
  assert.deepEqual(upRows(r), [b.exact]);
  assert.ok(!readdirSync(state).some(isList), readdirSync(state).join(' '));
});

test('security-scan: one character over takes the overflow path: the COMPLETE row, suffix included, is within the bound, and the file holds every SHA', () => {
  const { repo, state, b } = baselined();
  const max = b.exact.length - 1;
  const r = scan(b.fx(), { repo, state, env: { CHECK_SCAN_ROW_MAX: String(max) } });
  const [row] = upRows(r);
  assert.ok(row && row.length <= max, `${row?.length} > ${max}: ${row} · ${r.line}`);
  const m = row.match(new RegExp(`^(.*?:)((?: [0-9a-f]{12})*) \\+(\\d+) more; all ${b.n} in (\\S+)$`));
  assert.ok(m, row);
  assert.equal(m[1], BURST_LEAD(b.n));
  const listed = m[2].trim().split(' ').filter(Boolean);
  assert.ok(listed.length >= 2, `at least two SHAs listed: ${row}`);
  assert.deepEqual(listed, b.oldestFirst.slice(0, listed.length).map((s) => s.slice(0, 12)));
  assert.equal(listed.length + Number(m[3]), b.n);
  assert.equal(m[4], b.file);
  assert.deepEqual(readFileSync(b.file, 'utf8').trim().split('\n'), b.oldestFirst);
  assert.ok(!readdirSync(state).some(isTemp), 'no temp file left behind');
});

test('security-scan: an overflow burst whose order fails stays new, and the next run files its one row', () => {
  const { repo, state, b } = baselined();
  const env = { CHECK_SCAN_ROW_MAX: String(b.exact.length - 1) };
  // the lead's ruling on #105 (comment 7201633846): a failed order leaves the baseline byte for byte as it was
  const seen = join(state, 'security-scan.upstream-seen');
  const before = readFileSync(seen);
  let r = scan(b.fx(), { repo, state, env, flowFails: true });
  assert.match(r.line, new RegExp(`upstream ${b.n + 2} not in the fork, ${b.n} new since the last run; .*1 rows could not be filed`), r.line);
  assert.ok(readFileSync(seen).equals(before), `the baseline changed on a failed order:\n${readFileSync(seen, 'utf8')}`);
  r = scan(b.fx(), { repo, state, env });
  assert.match(r.line, new RegExp(`${b.n} new since the last run; .*rows filed 1,`), r.line);
  assert.equal(upRows(r).length, 1);
  assert.match(scan(b.fx(), { repo, state, env }).line, new RegExp(`upstream ${b.n + 2} not in the fork, 0 new`));
});

test('security-scan: when the SHA list cannot be written (or not even "+N more" fits) there is no row and the burst stays new', () => {
  const { repo, state, b } = baselined();
  const env = { CHECK_SCAN_ROW_MAX: String(b.exact.length - 1) };
  const file = b.file;
  mkdirSync(file);   // the rename onto the list's path fails
  let r = scan(b.fx(), { repo, state, env });
  assert.match(r.line, new RegExp(`^CHECK security-scan warn · .*${b.n} new since the last run; upstream: the row for the ${b.n} new commits could not be built \\(.*\\): no row, they stay new`), r.line);
  assert.deepEqual(upRows(r), []);
  assert.ok(!readdirSync(state).some(isTemp), 'the temp file is removed');
  rmSync(file, { recursive: true });
  // with the list's path free again, a bound shorter than the lead itself: the bound alone refuses the row
  r = scan(b.fx(), { repo, state, env: { CHECK_SCAN_ROW_MAX: '100' } });
  assert.match(r.line, /could not be built/, r.line);
  assert.deepEqual(upRows(r), []);
  assert.ok(!readdirSync(state).some(isList), 'no list written for a row that is not filed');
  r = scan(b.fx(), { repo, state, env });
  assert.equal(upRows(r).length, 1, 'the burst was never lost');
});

test('security-scan: open PRs that change dependencies, are truncated, bring upstream in, or cannot be read warn, each with a row', () => {
  const r = scan(scanFixtures({ 'prs-teamclaude.txt': '7\tpackage.json\n7\tsrc/a.js\n8\t(truncated)\n', 'prs-forge-gateway.txt': 'ERR\n9\tdeploy/compose.yaml\n', 'upstream-prs.txt': '11\n' }));
  assert.match(r.line, /^CHECK security-scan warn · .*teamclaude dependency PRs open: #7 #8; forge-gateway open PRs unreadable; forge-gateway dependency PRs open: #9; teamclaude PR #11 brings upstream commits; /, r.line);
  assert.equal(r.rows.length, 5, r.rows.join('\n'));
  assert.match(scan(scanFixtures({ 'upstream-prs.txt': 'ERR\n' })).line, /^CHECK security-scan warn · .*teamclaude upstream-PR check unreadable/);
});

test('security-scan: a compose.yaml change counts as a dependency PR only when flagged dep or nopatch, or with no flag; go.mod always counts', () => {
  const r = scan(scanFixtures({ 'prs-forge-gateway.txt': '41\tdeploy/compose.yaml\tdep\n42\tdeploy/compose.yaml\tnodep\n42\tdeploy/edge/nginx.conf\tnodep\n43\tdeploy/compose.yaml\tnopatch\n44\tdeploy/compose.yaml\n45\tgo.mod\tnodep\n46\tdeploy/compose.yaml\tNODEP\n' }));
  assert.match(r.line, /forge-gateway dependency PRs open: #41 #43 #44 #45 #46; /, r.line);
  assert.equal(r.rows.filter((x) => / PR 42 /.test(x)).length, 0, r.rows.join('\n'));
  const quiet = scan(scanFixtures({ 'prs-forge-gateway.txt': '42\tdeploy/compose.yaml\tnodep\n42\tdeploy/edge/nginx.conf\tnodep\n' }));
  assert.doesNotMatch(quiet.line, /forge-gateway dependency PRs/, quiet.line);
});

test('compose-diff: each change is judged for its own reason; only allowlisted service keys are exempt', () => {
  const d = fresh();
  const B = 'services:\n  edge:\n    image: nginx@sha256:aa\n    ports: ["80:80"]\n    restart: always\nx-n: 1\n';
  const diff = (head, base = B) => {
    writeFileSync(join(d, 'b'), base); writeFileSync(join(d, 'h'), head);
    const r = spawnSync('python3', ['-I', join(CHECKS, 'compose-diff.py'), join(d, 'b'), join(d, 'h')], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const sub = (a, b) => { assert.ok(B.includes(a), a); return B.replace(a, b); };
  assert.equal(diff(B), 'nodep');
  assert.equal(diff(sub('["80:80"]\n    restart: always', '["81:80"]  # c\n    restart: "no"\n    labels: [a=b]\n    healthcheck: {test: [CMD, "true"]}')), 'nodep');
  assert.match(diff(sub('    ports: ["80:80"]', '    ports: ["80:80"], image: nginx:2')), /^dep parse error/);
  assert.equal(diff(sub('  edge:\n    image: nginx@sha256:aa\n    ports: ["80:80"]\n    restart: always', '  edge: {ports: ["80:80"], image: "nginx:2", restart: always}')), 'dep service edge key image changed');
  assert.equal(diff(sub('x-n: 1', 'x-n: &a 1')), 'dep anchor or alias');
  assert.equal(diff(B, sub('x-n: 1', 'x-n: &a 1')), 'dep anchor or alias', 'an anchor in the base counts too');
  assert.equal(diff(sub('x-n: 1', 'x-n: true')), 'dep top-level x-n changed', '1 and true differ');
  assert.equal(diff(sub('x-n: 1', 'x-n: 1.0')), 'dep top-level x-n changed', '1 and 1.0 differ');
  assert.equal(diff(sub('    restart: always\n', '    restart: always\n    build: {dockerfile_inline: "FROM alpine"}\n')), 'dep service edge key build changed');
  assert.equal(diff(sub('    restart: always\n', '    restart: always\n    environment: {A: "1"}\n')), 'nodep', 'an environment block of plain values added (Flow 18a563f1)');
  assert.match(diff(sub('    restart: always\n', '    restart: always\n    restart: "no"\n')), /^dep parse error: ConstructorError/, 'a duplicate key');
  assert.equal(diff(`${B}  other: {image: x}\n`.replace('x-n: 1\n  other', 'x-n: 1\nservices2:\n  other')), 'dep top-level services2 changed');
  assert.equal(diff(sub('x-n: 1', '  more:\n    image: x\nx-n: 1')), 'dep a service added or removed');
  assert.equal(diff(`${B}---\nservices: {}\n`), 'dep not one mapping document');
  assert.equal(diff('- a\n'), 'dep not one mapping document');
  assert.equal(diff(sub('x-n: 1', 'x-n: !!python/name:os.system ""')), 'dep tag outside the plain set');
  // round 3 (typed equality): 1, 1.0 and true are one Python key; !!set compares natively. Narrowed at the loader.
  const K = 'services:\n  edge:\n    image: a\n    1: x\n';
  assert.equal(diff(K.replace('1: x', 'true: x'), K), 'dep non-string mapping key', 'a service key 1 -> true');
  assert.equal(diff(K.replace('1: x', '"1": x'), K), 'dep non-string mapping key', 'an int key in the base alone');
  assert.equal(diff(K.replace('    1: x\n', '    ports: {1.0: x}\n'), B), 'dep non-string mapping key', 'even under an allowlisted key');
  assert.equal(diff(sub('x-n: 1', 'x-n: !!set {a, b}')), 'dep tag outside the plain set');
  assert.equal(diff(sub('x-n: 1', 'x-n: !!binary aGVsbG8=')), 'dep tag outside the plain set');
  assert.equal(diff(sub('x-n: 1', 'x-n: !!timestamp 2026-12-01')), 'dep tag outside the plain set');
  assert.equal(diff(sub('x-n: 1', 'x-n: 2026-12-01')), 'dep tag outside the plain set', 'an implicit timestamp too');
  assert.equal(diff(sub('x-n: 1', 'x-n: !!omap [{a: 1}]')), 'dep tag outside the plain set');
  assert.equal(diff(sub('    restart: always\n', '    restart: always\n    <<: {image: evil}\n')), 'dep non-string mapping key', 'an inline merge key (<< is merge-tagged)');
  assert.equal(diff(sub('x-n: 1', 'x-n: !custom 1')), 'dep tag outside the plain set');
  assert.equal(diff(sub('x-n: 1', 'x-n: [a, [b, !!binary aGk=]]')), 'dep tag outside the plain set', 'inside nested sequences');
  assert.equal(diff(sub('    ports: ["80:80"]', '    ports: [{1: x}]')), 'dep non-string mapping key', 'a mapping inside a sequence');
  assert.equal(diff(sub('x-n: 1', 'x-n: !!str 1')), 'dep top-level x-n changed', 'an explicit plain tag is accepted, and typed');
  writeFileSync(join(d, 'h'), Buffer.from([0xff, 0xfe, 0x00]));
  const bad = spawnSync('python3', ['-I', join(CHECKS, 'compose-diff.py'), join(d, 'b'), join(d, 'h')], { encoding: 'utf8' });
  assert.equal(bad.stdout.trim(), 'dep unreadable: UnicodeDecodeError');
  const gone = spawnSync('python3', ['-I', join(CHECKS, 'compose-diff.py'), join(d, 'b'), join(d, 'nope')], { encoding: 'utf8' });
  assert.equal(gone.stdout.trim(), 'dep unreadable: FileNotFoundError');
});

test('compose-diff: a change to nothing but the environment values of a service in both files is nodep (forge-gateway#114 shape)', () => {
  const d = fresh();
  const B = 'services:\n  litellm:\n    image: ghcr.io/berriai/litellm-non_root@sha256:aa\n    environment:\n      LITELLM_MODE: "PRODUCTION"\n      NO_DOCS: "True"\n      NO_REDOC: "True"\n    # a directory mount\n    volumes: ["${FORGE_HOME}/rendered:/app/forge:ro"]\n';
  const diff = (head, base = B) => {
    writeFileSync(join(d, 'b'), base); writeFileSync(join(d, 'h'), head);
    const r = spawnSync('python3', ['-I', join(CHECKS, 'compose-diff.py'), join(d, 'b'), join(d, 'h')], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const sub = (a, b) => { assert.ok(B.includes(a), a); return B.replace(a, b); };
  // #114: one commented environment entry added to a service present in both files, nothing else changed
  assert.equal(diff(sub('      NO_REDOC: "True"\n', '      NO_REDOC: "True"\n      # a timing knob only\n      A_DRAIN_TIMEOUT_SECONDS: "30"\n')), 'nodep', 'an environment entry added');
  assert.equal(diff(sub('NO_DOCS: "True"', 'NO_DOCS: "False"')), 'nodep', 'an environment value changed');
  assert.equal(diff(sub('      NO_DOCS: "True"\n', '')), 'nodep', 'an environment entry removed');
  const L = B.replace('      LITELLM_MODE: "PRODUCTION"\n      NO_DOCS: "True"\n      NO_REDOC: "True"\n', '      - LITELLM_MODE=PRODUCTION\n');
  assert.equal(diff(L.replace('=PRODUCTION', '=DEV'), L), 'nodep', 'the list form');
  assert.equal(diff(sub('NO_DOCS: "True"', 'NO_DOCS: {nested: x}')), 'dep service litellm key environment is not plain values', 'a mapping for a value');
  assert.equal(diff(B, sub('NO_DOCS: "True"', 'NO_DOCS: [x]')), 'dep service litellm key environment is not plain values', 'in the base too');
  assert.equal(diff(L.replace('- LITELLM_MODE=PRODUCTION', '- {A: b}'), L), 'dep service litellm key environment is not plain values', 'a list of non-strings');
  assert.equal(diff(sub('    environment:\n      LITELLM_MODE: "PRODUCTION"\n      NO_DOCS: "True"\n      NO_REDOC: "True"\n', '    environment: x\n')), 'dep service litellm key environment is not plain values', 'a string for the block');
});

test('compose-diff: an image, tag, digest or volume change beside that environment still reads dep', () => {
  const d = fresh();
  const B = 'services:\n  litellm:\n    image: ghcr.io/berriai/litellm-non_root@sha256:aa\n    environment:\n      LITELLM_MODE: "PRODUCTION"\n    volumes: ["${FORGE_HOME}/rendered:/app/forge:ro"]\n';
  const diff = (head, base = B) => {
    writeFileSync(join(d, 'b'), base); writeFileSync(join(d, 'h'), head);
    const r = spawnSync('python3', ['-I', join(CHECKS, 'compose-diff.py'), join(d, 'b'), join(d, 'h')], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const sub = (a, b) => { assert.ok(B.includes(a), a); return B.replace(a, b); };
  assert.equal(diff(sub('@sha256:aa', '@sha256:bb')), 'dep service litellm key image changed', 'a new digest');
  assert.equal(diff(sub('@sha256:aa', ':v1.2.3')), 'dep service litellm key image changed', 'a tag for the digest');
  assert.equal(diff(sub('litellm-non_root@', 'litellm@')), 'dep service litellm key image changed', 'another image, same digest');
  assert.equal(diff(`${B}  sidecar:\n    image: busybox:1\n`), 'dep a service added or removed', 'a new image in a new service');
  assert.equal(diff(sub(':ro"]', ':rw"]')), 'dep service litellm key volumes changed', 'a volume made writable');
  assert.equal(diff(sub('@sha256:aa', '@sha256:bb').replace('"PRODUCTION"', '"DEV"')), 'dep service litellm key image changed', 'an environment change does not carry an image change');
  assert.equal(diff(sub(':ro"]', ':ro", "/var/run/docker.sock:/var/run/docker.sock"]')), 'dep service litellm key volumes changed', 'a volume added');
  assert.equal(diff(`${B}volumes:\n  data: {}\n`), 'dep top-level volumes changed', 'a top-level volume added');
  assert.equal(diff(sub('    volumes:', '    env_file: [x.env]\n    volumes:')), 'dep service litellm key env_file changed', 'env_file is not environment');
});

test('security-scan [stub gh]: compose is exempt only when base and head parse and differ only under allowlisted service keys or environment values; flow-style tricks, anchors, x-*, build, duplicates, bad patches and read errors count', () => {
  const d = fresh(); const api = join(d, 'api'); mkdirSync(api);
  const put = (url, v) => writeFileSync(join(api, url.replace(/[/?&=]/g, '_')), JSON.stringify(v));
  const P = '@@ -1 +1 @@\n-a\n+b'; // the patch only has to pass the patch gates; the files decide
  const BASE = 'services:\n  edge:\n    image: nginx@sha256:aa\n    ports: ["127.0.0.1:8080:80"]\n    restart: always\n  litellm:\n    image: ghcr.io/berriai/litellm-non_root@sha256:aa\n    environment:\n      DISABLE_ADMIN_UI: "True"\nx-note: one\nnetworks:\n  internal: {internal: true}\n';
  const sub = (a, b) => { assert.ok(BASE.includes(a), a); return BASE.replace(a, b); };
  const cases = { // number -> [patch, head file] (base is BASE); head null = contents unreadable
    // exempt: ports and restart changed, labels and a comment added, quoted keys; nginx.conf is not a gated file
    42: [P, sub('    ports: ["127.0.0.1:8080:80"]\n    restart: always\n', '    "ports" : ["127.0.0.1:8081:80"]  # ssh -L only\n    \'restart\': unless-stopped\n    labels: {admin: "ssh"}\n')],
    // exempt since Flow 18a563f1: an environment value changed
    76: [P, sub('"True"', '"False"')],
    // counts:
    70: [P, sub('    ports: ["127.0.0.1:8080:80"]\n', '    ports: ["8080:80"], image: nginx:2\n')], // flow-style line: not YAML
    71: [P, sub('  edge:\n    image: nginx@sha256:aa\n    ports: ["127.0.0.1:8080:80"]\n    restart: always\n', '  edge: {ports: ["8080:80"], image: "nginx:2", restart: always}\n')],
    72: [P, sub('nginx@sha256:aa', 'nginx@sha256:bb')],
    73: [P, sub('x-note: one\n', 'x-note: &ref nginx@sha256:aa\n')], // an anchor, even with nothing else changed
    74: [P, sub('x-note: one', 'x-note: two')],
    75: [P, sub('    restart: always\n', '    restart: always\n    build:\n      dockerfile_inline: |\n        # syntax=evil/frontend:1\n        FROM alpine\n')],
    77: [P, sub('    restart: always\n', '    restart: always\n    image: nginx@sha256:bb\n')], // duplicate key
    78: [P, `${BASE.replace('x-note: one\n', '')}`.replace('networks:', '  extra:\n    image: x:1\nx-note: one\nnetworks:')],
    79: [P, sub('    image: nginx@sha256:aa', '    "image" : nginx@sha256:bb')],
    80: [P, `${BASE}---\nservices: {}\n`],
    81: [P, sub('  internal: {internal: true}', '  internal: {internal: false}')], // top-level networks
    82: [P, null],
    83: ['', BASE],
    84: [`${P}\r    image: evil`, BASE],
    85: ['-    ports: x\n+    ports: y', BASE], // no @@ hunk
  };
  const b64 = (s) => ({ content: Buffer.from(s).toString('base64') });
  put('repos/jphein/forge-gateway/pulls?state=open&per_page=100', Object.keys(cases).map((n) => ({ number: Number(n) })));
  for (const [n, [patch, head]] of Object.entries(cases)) {
    const files = [{ filename: 'deploy/compose.yaml', patch }];
    if (n === '42') files.push({ filename: 'deploy/edge/nginx.conf', patch: '@@ -1 +1 @@\n-listen 80;\n+listen 81;' });
    put(`repos/jphein/forge-gateway/pulls/${n}`, { changed_files: files.length, head: { sha: `h${n}` }, base: { sha: `b${n}` } });
    put(`repos/jphein/forge-gateway/pulls/${n}/files?per_page=100`, files);
    put(`repos/jphein/forge-gateway/contents/deploy/compose.yaml?ref=b${n}`, b64(BASE));
    if (head !== null) put(`repos/jphein/forge-gateway/contents/deploy/compose.yaml?ref=h${n}`, b64(head));
  }
  put('repos/jphein/teamclaude/pulls?state=open&per_page=100', []);
  // gh api [--paginate] <url> --jq <expr>: answer from the canned JSON through the caller's own jq expression
  const gh = `url=; q=; while [ $# -gt 0 ]; do case $1 in repos/*) url=$1 ;; --jq) shift; q=$1 ;; esac; shift; done
f='${api}'/$(printf '%s' "$url" | tr '/?&=' '____'); [ -e "$f" ] || exit 1; jq -r "$q" "$f"`;
  const fx = () => scanFixtures({ 'prs-forge-gateway.txt': null, 'prs-teamclaude.txt': null, 'upstream-prs.txt': '' });
  const state = fresh();
  let r = scan(fx(), { state, env: { PATH: stubs(d, { gh }) } });
  const want = Object.keys(cases).filter((n) => n !== '42' && n !== '76').map((n) => `#${n}`).join(' ');
  assert.match(r.line, new RegExp(`forge-gateway dependency PRs open: ${want}; `), r.line);
  assert.doesNotMatch(r.line, /#42|#76/, r.line);
  assert.doesNotMatch(r.line, /teamclaude dependency PRs|open PRs unreadable/, r.line);
  assert.ok(!readdirSync(state).some((x) => x.includes('.compose.')), 'the base/head copies are removed');
  // the ports+nginx PR alone: no dependency PR at all
  put('repos/jphein/forge-gateway/pulls?state=open&per_page=100', [{ number: 42 }]);
  r = scan(fx(), { env: { PATH: stubs(d, { gh }) } });
  assert.doesNotMatch(r.line, /forge-gateway dependency PRs/, r.line);
  // an API error on a PR's files: unreadable, a warn with its row
  put('repos/jphein/forge-gateway/pulls?state=open&per_page=100', [{ number: 42 }, { number: 61 }]);
  put('repos/jphein/forge-gateway/pulls/61', { changed_files: 1, head: { sha: 'h61' }, base: { sha: 'b61' } });
  r = scan(fx(), { env: { PATH: stubs(d, { gh }) } });
  assert.match(r.line, /^CHECK security-scan warn · .*forge-gateway open PRs unreadable/, r.line);
});

test('security-scan [stub gh]: each PR read is retried once without the proxy and under a timeout; one that fails twice warns with the PR and the reason (Flow 6680d717)', () => {
  // The 12-31 06:44 run said only "teamclaude open PRs unreadable": the three gh calls ran through the proxy, with no
  // timeout and no retry, and their stderr was thrown away.
  const d = fresh(); const api = join(d, 'api'); const plan = join(d, 'plan'); const count = join(d, 'count');
  mkdirSync(api); mkdirSync(plan); mkdirSync(count);
  const key = (url) => url.replace(/[/?&=]/g, '_');
  const put = (url, v) => writeFileSync(join(api, key(url)), JSON.stringify(v));
  const LIST = 'repos/jphein/teamclaude/pulls?state=open&per_page=100';
  const META = 'repos/jphein/teamclaude/pulls/61';
  const FILES = 'repos/jphein/teamclaude/pulls/61/files?per_page=100';
  put(LIST, [{ number: 61 }]);
  put(META, { changed_files: 1, head: { sha: 'h61' }, base: { sha: 'b61' } });
  put(FILES, [{ filename: 'package.json', patch: '@@ -1 +1 @@\n-a\n+b' }]);
  // plan file per URL: line 1 = how many calls fail, line 2 = how (an error line on stderr, or "SLEEP"), line 3 = stdout
  // a failed call still prints (a retry must not keep a failed call's partial output)
  const fail = (url, times, how, out = '') => writeFileSync(join(plan, key(url)), `${times}\n${how}\n${out}\n`);
  const calls = (url) => { try { return Number(readFileSync(join(count, key(url)), 'utf8').trim()); } catch { return 0; } };
  const reset = () => { for (const x of [plan, count]) { rmSync(x, { recursive: true, force: true }); mkdirSync(x); } };
  const gh = `url=; q=; while [ $# -gt 0 ]; do case $1 in repos/*) url=$1 ;; --jq) shift; q=$1 ;; esac; shift; done
k=$(printf '%s' "$url" | tr '/?&=' '____')
if [ -n "$HTTPS_PROXY$https_proxy$HTTP_PROXY$http_proxy$ALL_PROXY" ]; then echo "error connecting to proxy" >&2; exit 1; fi
n=$(cat '${count}'/"$k" 2>/dev/null || echo 0); echo $((n + 1)) > '${count}'/"$k"
p='${plan}'/"$k"
if [ -e "$p" ] && [ "$n" -lt "$(sed -n 1p "$p")" ]; then
  how=$(sed -n 2p "$p"); [ "$how" = SLEEP ] && { sleep 5; exit 0; }
  sed -n 3p "$p"; printf '%s\\n' "$how" 'a second line that is not the reason' >&2; exit 1
fi
f='${api}'/"$k"; [ -e "$f" ] || exit 1; jq -r "$q" "$f"`;
  const fx = () => scanFixtures({ 'prs-teamclaude.txt': null });
  const env = (more = {}) => ({ env: { PATH: stubs(d, { gh }), ...more } });
  const ERR = 'HTTP 502: Bad Gateway (https://api.github.com/repos/jphein/teamclaude/pulls/61/files)';

  // control: every call answers
  let r = scan(fx(), env());
  assert.match(r.line, /teamclaude dependency PRs open: #61; /, r.line);
  assert.doesNotMatch(r.line, /open PRs unreadable/, r.line);

  // each of the three calls failing once: retried, read, no warn (the list's failed call printed a stray number)
  for (const [url, out] of [[LIST, '999'], [META, ''], [FILES, 'stray.json']]) {
    reset(); fail(url, 1, ERR, out);
    r = scan(fx(), env());
    const why = `${url}: ${r.line}`;
    assert.doesNotMatch(r.line, /open PRs unreadable/, why);
    assert.match(r.line, /teamclaude dependency PRs open: #61; /, why);
    assert.doesNotMatch(r.line, /#999/, why);
    assert.equal(calls(url), 2, `${url}: called once more after the failure`);
  }

  // failing twice: a warn and a row that name the PR and the first error line, its URL removed
  reset(); fail(FILES, 2, ERR);
  r = scan(fx(), env());
  assert.match(r.line, /^CHECK security-scan warn · .*teamclaude open PRs unreadable \(#61 files: HTTP 502: Bad Gateway\)/, r.line);
  assert.doesNotMatch(r.line, /api\.github\.com|a second line/, r.line);
  assert.ok(r.rows.some((x) => /could not see: teamclaude open PRs unreadable \(#61 files: HTTP 502: Bad Gateway\)/.test(x)), r.rows.join('\n'));
  assert.equal(calls(FILES), 2, 'tried twice, not more');
  reset(); fail(META, 2, 'gh: Not Found (HTTP 404)');
  r = scan(fx(), env());
  assert.match(r.line, /teamclaude open PRs unreadable \(#61: gh: Not Found \(HTTP 404\)\)/, r.line);
  reset(); fail(LIST, 2, 'gh: Server Error (HTTP 500)', '999');
  r = scan(fx(), env());
  assert.match(r.line, /teamclaude open PRs unreadable \(list: gh: Server Error \(HTTP 500\)\)/, r.line);
  assert.doesNotMatch(r.line, /#999/, r.line);

  // the proxy is never used for these reads
  reset();
  r = scan(fx(), env({ HTTPS_PROXY: 'http://127.0.0.1:9', https_proxy: 'http://127.0.0.1:9' }));
  assert.doesNotMatch(r.line, /open PRs unreadable/, r.line);

  // a hung call is cut at the timeout and retried; hung twice, the reason says so
  reset(); fail(FILES, 1, 'SLEEP');
  r = scan(fx(), env({ CHECK_SCAN_GH_TIMEOUT: '1' }));
  assert.doesNotMatch(r.line, /open PRs unreadable/, r.line);
  assert.equal(calls(FILES), 2);
  reset(); fail(FILES, 2, 'SLEEP');
  r = scan(fx(), env({ CHECK_SCAN_GH_TIMEOUT: '1' }));
  assert.match(r.line, /teamclaude open PRs unreadable \(#61 files: timed out after 1 s\)/, r.line);
});

test('security-scan [stub gh]: the upstream-PR check retries each read once without the proxy and under a timeout; one that fails twice warns with the PR and the reason, never a token (Flow 5d3d7f37)', () => {
  // 2027-01-01 06:43: "teamclaude upstream-PR check unreadable" from one transient failure; the rerun at 06:46 read it.
  // upstream_prs() made one try per call, through the proxy, and threw its stderr away.
  const repo = scanRepo();
  const d = fresh(); const api = join(d, 'api'); const plan = join(d, 'plan'); const count = join(d, 'count');
  mkdirSync(api); mkdirSync(plan); mkdirSync(count);
  const key = (url) => url.replace(/[/?&=]/g, '_');
  const put = (url, v) => writeFileSync(join(api, key(url)), JSON.stringify(v));
  const LIST = 'repos/jphein/teamclaude/pulls?state=open&per_page=100';
  const META = 'repos/jphein/teamclaude/pulls/61';
  const COMMITS = 'repos/jphein/teamclaude/pulls/61/commits?per_page=100';
  put(LIST, [{ number: 61 }]);
  put(META, { commits: 1 });
  put(COMMITS, [{ sha: repo.sha }]);   // upstream/master's own commit: the PR brings upstream in
  const fail = (url, times, how, out = '') => writeFileSync(join(plan, key(url)), `${times}\n${how}\n${out}\n`);
  const calls = (url) => { try { return Number(readFileSync(join(count, key(url)), 'utf8').trim()); } catch { return 0; } };
  const reset = () => { for (const x of [plan, count]) { rmSync(x, { recursive: true, force: true }); mkdirSync(x); } };
  const gh = `url=; q=; while [ $# -gt 0 ]; do case $1 in repos/*) url=$1 ;; --jq) shift; q=$1 ;; esac; shift; done
k=$(printf '%s' "$url" | tr '/?&=' '____')
if [ -n "$HTTPS_PROXY$https_proxy$HTTP_PROXY$http_proxy$ALL_PROXY" ]; then echo "error connecting to proxy" >&2; exit 1; fi
n=$(cat '${count}'/"$k" 2>/dev/null || echo 0); echo $((n + 1)) > '${count}'/"$k"
p='${plan}'/"$k"
if [ -e "$p" ] && [ "$n" -lt "$(sed -n 1p "$p")" ]; then
  how=$(sed -n 2p "$p"); [ "$how" = SLEEP ] && { sleep 5; exit 0; }
  sed -n 3p "$p"; printf '%s\\n' "$how" 'a second line that is not the reason' >&2; exit 1
fi
f='${api}'/"$k"; [ -e "$f" ] || exit 1; jq -r "$q" "$f"`;
  const fx = () => scanFixtures({ 'upstream-prs.txt': null });
  const env = (more = {}) => ({ repo, env: { PATH: stubs(d, { gh }), ...more } });
  const ERR = 'HTTP 502: Bad Gateway (https://api.github.com/repos/jphein/teamclaude/pulls/61/commits)';
  const SEES = /teamclaude PR #61 brings upstream commits/;

  // control: every call answers, and the check sees the upstream commit
  let r = scan(fx(), env());
  assert.match(r.line, SEES, r.line);
  assert.doesNotMatch(r.line, /upstream-PR check unreadable/, r.line);

  // each of the three calls failing once: retried, read, no warn (a failed call's stray output is never kept)
  for (const [url, out] of [[LIST, '999'], [META, ''], [COMMITS, '0000000000000000000000000000000000000000']]) {
    reset(); fail(url, 1, ERR, out);
    r = scan(fx(), env());
    const why = `${url}: ${r.line}`;
    assert.doesNotMatch(r.line, /upstream-PR check unreadable/, why);
    assert.match(r.line, SEES, why);
    assert.doesNotMatch(r.line, /#999/, why);
    assert.equal(calls(url), 2, `${url}: called once more after the failure`);
  }

  // failing twice: still blind, and the warn and its row name the call and the first error line, its URL removed
  reset(); fail(COMMITS, 2, ERR);
  r = scan(fx(), env());
  assert.match(r.line, /^CHECK security-scan warn · .*teamclaude upstream-PR check unreadable \(#61 commits: HTTP 502: Bad Gateway\)/, r.line);
  assert.doesNotMatch(r.line, /api\.github\.com|a second line/, r.line);
  assert.ok(r.rows.some((x) => /could not see: teamclaude upstream-PR check unreadable \(#61 commits: HTTP 502: Bad Gateway\)/.test(x)), r.rows.join('\n'));
  assert.equal(calls(COMMITS), 2, 'tried twice, not more');
  reset(); fail(META, 2, 'gh: Not Found (HTTP 404)');
  r = scan(fx(), env());
  assert.match(r.line, /teamclaude upstream-PR check unreadable \(#61: gh: Not Found \(HTTP 404\)\)/, r.line);
  reset(); fail(LIST, 2, 'gh: Server Error (HTTP 500)', '999');
  r = scan(fx(), env());
  assert.match(r.line, /teamclaude upstream-PR check unreadable \(list: gh: Server Error \(HTTP 500\)\)/, r.line);
  assert.doesNotMatch(r.line, /#999/, r.line);

  // never a token or a header value in the line or a row, whatever the error line carries (a made-up value)
  // (built at run time, so no token-shaped literal sits in the source for a secret scanner)
  const FAKE = ['ghp', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('_');
  const FAKE2 = ['github', 'pat', '11ABCDEFG0123456789', 'abcdefXYZ'].join('_');
  reset(); fail(COMMITS, 2, `HTTP 401: Bad credentials; Authorization: token ${FAKE} ${FAKE2}`);
  r = scan(fx(), env());
  assert.match(r.line, /teamclaude upstream-PR check unreadable \(#61 commits: HTTP 401: Bad credentials/, r.line);
  assert.doesNotMatch([r.line, ...r.rows].join('\n'), /ghp_|github_pat_|abcdefghijklmnop/, r.line);

  // the proxy is never used for these reads
  reset();
  r = scan(fx(), env({ HTTPS_PROXY: 'http://127.0.0.1:9', https_proxy: 'http://127.0.0.1:9' }));
  assert.doesNotMatch(r.line, /upstream-PR check unreadable/, r.line);
  assert.match(r.line, SEES, r.line);

  // a hung call is cut at the timeout and retried; hung twice, the reason says so
  reset(); fail(COMMITS, 1, 'SLEEP');
  r = scan(fx(), env({ CHECK_SCAN_GH_TIMEOUT: '1' }));
  assert.doesNotMatch(r.line, /upstream-PR check unreadable/, r.line);
  assert.equal(calls(COMMITS), 2);
  reset(); fail(COMMITS, 2, 'SLEEP');
  r = scan(fx(), env({ CHECK_SCAN_GH_TIMEOUT: '1' }));
  assert.match(r.line, /teamclaude upstream-PR check unreadable \(#61 commits: timed out after 1 s\)/, r.line);
});
