// CHECK local-model-share (scripts/checks/local-model-share.sh; docs/CHECKS.md): for every mechanical alias in the
// gateway's routing, last 7 days: per key (the key alias, one per caller) local and paid calls and tokens and the local
// share, then the fleet total; red when any was served by a paid provider, naming key→alias.
// Fixtures: a routing.yaml in the gateway's flow style and canned psql output (the CHECK_LMS_PSQL test input), rows
//   CALL|<alias asked>|<served>|<key alias>|<calls>|<tokens>, or FAILED|... for calls that carry a failed-local record
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, chmodSync, mkdirSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { fresh, run, LINE } from '../test-helpers/checks-harness.js';

const ROUTING = `# Job aliases (fixture)
aliases:
  sort-a:      {mechanical: true,  chain: [local/box-small, local/box-coder, nebius/tier-fast, bedrock/tier-micro]}
  sum-b:       {mechanical: true,  chain: [local/box-coder, nebius/tier-super]}
  vec-c:       {mechanical: true,  chain: [local/box-embed]}
  review-d:    {mechanical: false, chain: [foundry/big-model, nebius/tier-ultra]}
  claude-x:    {mechanical: false, chain: [anthropic/claude-model]}
`;
const bytes = (s) => Buffer.byteLength(s, 'utf8');

// producers: the callers that send the failed-local tag. The tests of what the check does once one is listed use a
// stand-in; null runs the script's own list (empty today).
function lms(out, { rc = 0, routing = ROUTING, producers = 'some-caller', env = {} } = {}) {
  const d = fresh(); const p = join(d, 'psql'); const sql = join(d, 'sql'); const rt = join(d, 'routing.yaml');
  writeFileSync(join(d, 'out'), out);
  writeFileSync(rt, routing);
  writeFileSync(p, `#!/bin/sh\ncat > '${sql}'\ncat '${join(d, 'out')}'\nexit ${rc}\n`); chmodSync(p, 0o755);
  const r = run('local-model-share.sh', { CHECK_LMS_PSQL: p, CHECK_LMS_ROUTING: rt, ...(producers === null ? {} : { CHECK_LMS_PRODUCERS: producers }), ...env });
  let q = ''; try { q = readFileSync(sql, 'utf8'); } catch { /* the script may refuse before it asks */ }
  return { ...r, sql: q };
}

// The line, per key (its key alias): "<key> <local>/<paid> calls <local>/<paid> tokens <calls %>/<tokens %>"
// in a section "by key (local/paid calls, tokens, local %): ", ending in the fleet total; a row with no key alias
// counts under "(unknown)". Only calls on a mechanical alias count. Paid work is also named key→alias first.
const HEAD = 'by key, local\\/paid calls tokens, local %: ';

test('local-model-share: all-local mechanical work is ok; per key local/paid calls and tokens, local share, then the fleet total', () => {
  const r = lms('CALL|sort-a|sort-a|job-a|90|9000\nCALL|sort-a|local/box-coder|job-b|10|1000\nCALL|sum-b|sum-b|job-a|40|4000\nCALL|vec-c|vec-c|job-c|7|0\nEND\n');
  assert.equal(r.status, 0);
  assert.match(r.line, LINE);
  assert.match(r.line, new RegExp(`^CHECK local-model-share ok · ${HEAD}job-a 130/0 13000/0 100%/100%; job-b 10/0 1000/0 100%/100%; job-c 7/0 0/0 100%/-; fleet total 147/0 14000/0 100%/100%, at \\d\\d:\\d\\d, forge-models: absent \\(Azure off\\) · `));
});

test('local-model-share: a fallback to a credit provider lowers the local share but is neither local nor paid', () => {
  const r = lms('CALL|sort-a|sort-a|job-a|75|3000\nCALL|sort-a|nebius/tier-fast|job-a|20|6000\nCALL|sort-a|bedrock/tier-micro|job-b|5|1000\nEND\n');
  assert.match(r.line, /^CHECK local-model-share ok · .*job-a 75\/0 3000\/0 78%\/33%; job-b 0\/0 0\/0 0%\/0%; fleet total 75\/0 3000\/0 75%\/30%/);
});

test('local-model-share: paid work on a mechanical alias is red: key→alias named first, and the key\'s paid calls and tokens', () => {
  let r = lms('CALL|sort-a|sort-a|job-a|9|900\nCALL|sort-a|anthropic/claude-model|job-b|1|1800\nCALL|sum-b|sum-b|job-a|4|400\nEND\n');
  assert.equal(r.status, 0);
  assert.match(r.line, LINE);
  assert.match(r.line, new RegExp(`^CHECK local-model-share fail · paid calls on a mechanical alias: job-b→sort-a ×1 calls, 1800 tokens paid; ${HEAD}job-b 0/1 0/1800 0%/0%; job-a 13/0 1300/0 100%/100%; fleet total 13/1 1300/1800 92%/41%, at `));
  // one key on two aliases, two keys on one, a paid alias reached through another: each pair summed once, most paid tokens first
  r = lms('CALL|sum-b|foundry/big-model|job-a|2|50\nCALL|sum-b|review-d|job-a|3|70\nCALL|sort-a|claude-x|job-a|1|5\nCALL|sum-b|foundry/big-model|job-b|1|9\nEND\n');
  assert.match(r.line, /^CHECK local-model-share fail · paid calls on a mechanical alias: job-a→sum-b ×5 calls, 120 tokens paid[; ]/);
  assert.match(r.line, /local %: job-a 0\/6 0\/125 0%\/0%; job-b 0\/1 0\/9 0%\/0%; fleet total 0\/7 0\/134 0%\/0%/);
  assert.match(r.line, /fleet total 0\/7 0\/134 0%\/0%/);
  r = lms('CALL|sum-b|review-d|job-a|3|70\nCALL|sum-b|sum-b|job-a|1|30\nEND\n');   // through review-d: counted, paid
  assert.match(r.line, /job-a 1\/3 30\/70 25%\/30%; fleet total 1\/3 30\/70 25%\/30%/);
});

test('local-model-share: a call with no key alias counts under "(unknown)", not dropped', () => {
  const r = lms('CALL|sum-b|foundry/big-model||2|50\nCALL|sum-b|sum-b||1|10\nEND\n');
  assert.match(r.line, /^CHECK local-model-share fail · paid calls on a mechanical alias: \(unknown\)→sum-b ×2 calls, 50 tokens paid; /);
  assert.match(r.line, /\(unknown\) 1\/2 10\/50 33%\/16%; fleet total 1\/2 10\/50 33%\/16%/);
});

test('local-model-share: only mechanical calls count; a key with none is not listed', () => {
  const r = lms('CALL|sort-a|sort-a|job-a|3|30\nCALL|review-d|review-d|job-a|50|500\nCALL|claude-x|claude-x|job-b|9|90\nEND\n');
  assert.match(r.line, new RegExp(`^CHECK local-model-share ok · ${HEAD}job-a 3/0 30/0 100%/100%; fleet total 3/0 30/0 100%/100%, at `));
  assert.doesNotMatch(r.line, /job-b|review-d|claude-x/);
});

test('local-model-share: no mechanical call in 7 days is a warn that says nothing was measured, never an ok zero', () => {
  // an empty spend log, and a log whose calls are all on other aliases, are told apart
  let r = lms('END\n');
  assert.equal(r.status, 0);
  assert.match(r.line, LINE);
  assert.match(r.line, /^CHECK local-model-share warn · nothing measured: the gateway's spend log has no successful call in 7 days, at \d\d:\d\d, forge-models: absent \(Azure off\) · /);
  assert.doesNotMatch(r.line, /%|fleet total|0\/0/);
  r = lms('CALL|review-d|review-d|job-a|50|500\nCALL|claude-x|claude-x|job-b|9|90\nEND\n');
  assert.match(r.line, LINE);
  assert.match(r.line, /^CHECK local-model-share warn · nothing measured: none of the 59 successful calls in 7 days was on a mechanical alias, at \d\d:\d\d, forge-models: absent \(Azure off\) · /);
  assert.doesNotMatch(r.line, /%|fleet total|0\/0/);
  // rows that count no call measure nothing either
  assert.match(lms('CALL|sort-a|sort-a|job-a|0|0\nEND\n').line, /^CHECK local-model-share warn · nothing measured: /);
});

test('local-model-share: a deployment the routing cannot place is red, named; its calls are neither local nor paid', () => {
  const r = lms('CALL|sort-a|mystery-model|job-a|4|40\nCALL|sort-a|sort-a|job-a|4|60\nEND\n');
  assert.match(r.line, new RegExp(`^CHECK local-model-share fail · served by a deployment of unknown provider: sort-a→mystery-model ×4; ${HEAD}job-a 4/0 60/0 50%/60%; fleet total`));
});

test('local-model-share: a provider in no list is unknown and fails closed: direct, or first in an alias\'s chain', () => {
  let r = lms('CALL|sort-a|openai/some-model|job-a|4|40\nCALL|sort-a|sort-a|job-a|4|60\nEND\n');
  assert.match(r.line, LINE);
  assert.match(r.line, new RegExp(`^CHECK local-model-share fail · served by a deployment of unknown provider: sort-a→openai/some-model ×4; ${HEAD}job-a 4/0 60/0 50%/60%; fleet total`));
  r = lms('CALL|sort-a|other-e|job-a|2|20\nCALL|sort-a|sort-a|job-a|2|20\nEND\n',
    { routing: `${ROUTING}  other-e:     {mechanical: false, chain: [openai/some-model]}\n` });
  assert.match(r.line, /^CHECK local-model-share fail · served by a deployment of unknown provider: sort-a→other-e ×2; /);
  // a failed-local record does not vouch for a provider nobody classed
  r = lms('FAILED|sort-a|openai/some-model|job-a|4|40\nCALL|sort-a|sort-a|job-a|4|60\nEND\n');
  assert.match(r.line, /^CHECK local-model-share fail · served by a deployment of unknown provider: sort-a→openai\/some-model ×4; /);
});

test('local-model-share: vertex_ai is paid (the gateway has no credit for it)', () => {
  const r = lms('CALL|sort-a|vertex_ai/gemini-x|job-a|1|70\nCALL|sort-a|sort-a|job-a|9|30\nEND\n');
  assert.match(r.line, /^CHECK local-model-share fail · paid calls on a mechanical alias: job-a→sort-a ×1 calls, 70 tokens paid; .*fleet total 9\/1 30\/70 90%\/30%/);
});

test('local-model-share: a week in which no local model served anything is a warn that says so, not an ok 0%', () => {
  const r = lms('CALL|sort-a|nebius/tier-fast|job-a|20|6000\nCALL|sort-a|bedrock/tier-micro|job-b|5|1000\nEND\n');
  assert.match(r.line, LINE);
  assert.match(r.line, new RegExp(`^CHECK local-model-share warn · no call was served by a local model; ${HEAD}job-a 0/0 0/0 0%/0%; job-b 0/0 0/0 0%/0%; fleet total 0/0 0/0 0%/0%, at `));
  // one local call is enough to leave it out; a paid line stays about who paid
  assert.doesNotMatch(lms('CALL|sort-a|nebius/tier-fast|job-a|20|6000\nCALL|sort-a|sort-a|job-a|1|1\nEND\n').line, /no call was served/);
  assert.match(lms('CALL|sort-a|anthropic/claude-model|job-a|1|1\nEND\n').line, /^CHECK local-model-share fail · paid calls (?!.*no call was served)/);
});

test('local-model-share: a paid call that carries a failed-local record is allowed and shown; one without is red', () => {
  let r = lms('CALL|sort-a|sort-a|job-a|9|900\nFAILED|sort-a|anthropic/claude-model|job-a|1|100\nEND\n');
  assert.match(r.line, LINE);
  assert.match(r.line, new RegExp(`^CHECK local-model-share ok · paid after a failed local check: job-a→sort-a ×1 calls, 100 tokens; ${HEAD}job-a 9/1 900/100 90%/90%; fleet total 9/1 900/100 90%/90%, at `));
  // the same pair with and without: only the calls without a record are red, and they are named first
  r = lms('CALL|sort-a|sort-a|job-a|9|900\nFAILED|sort-a|anthropic/claude-model|job-a|1|100\nCALL|sort-a|anthropic/claude-model|job-a|2|50\nEND\n');
  assert.match(r.line, LINE);
  assert.match(r.line, /^CHECK local-model-share fail · paid calls on a mechanical alias: job-a→sort-a ×2 calls, 50 tokens paid; /);
  assert.match(r.line, /fleet total 9\/3 900\/150 75%\/85%/);
  // a record on a local call, or on another alias, changes nothing
  r = lms('FAILED|sort-a|sort-a|job-a|3|30\nFAILED|claude-x|claude-x|job-b|9|90\nEND\n');
  assert.match(r.line, new RegExp(`^CHECK local-model-share ok · ${HEAD}job-a 3/0 30/0 100%/100%; fleet total 3/0 30/0 100%/100%, at `));
});

test('local-model-share: the failed-local record is the request tag local-failed:<check>, read exactly and only as a yes or no', () => {
  const q = lms('END\n').sql;
  assert.match(q, /CASE WHEN .*request_tags.* THEN 'FAILED' ELSE 'CALL' END/s);
  assert.match(q, /'\^local-failed:\[a-z0-9\]\[a-z0-9-\]\{0,39\}\$'/);
  assert.match(q, /jsonb_typeof\(s\.request_tags::jsonb\) = 'array'/);   // a null or an object is no record, never an error
});

const NOPRODUCER = 'no caller sends local-failed:<check> yet';

test('local-model-share: no producer yet: a week with no paid call is a warn that says so, never a silent ok', () => {
  const r = lms('CALL|sort-a|sort-a|job-a|90|9000\nEND\n', { producers: null });
  assert.match(r.line, LINE);
  assert.match(r.line, new RegExp(`^CHECK local-model-share warn · ${HEAD}job-a 90/0 9000/0 100%/100%; fleet total 90/0 9000/0 100%/100%; ${NOPRODUCER}, at \\d\\d:\\d\\d, forge-models: absent \\(Azure off\\) · `));
  // with a producer listed the same week is ok and does not say it
  assert.match(lms('CALL|sort-a|sort-a|job-a|90|9000\nEND\n').line, /^CHECK local-model-share ok · (?!.*no caller sends)/);
});

test('local-model-share: no producer yet: untagged paid calls warn, still naming key→alias; once one is listed they fail', () => {
  const rows = 'CALL|sort-a|sort-a|job-a|9|900\nCALL|sort-a|anthropic/claude-model|job-b|40|1800\nEND\n';
  const r = lms(rows, { producers: null });
  assert.match(r.line, LINE);
  assert.match(r.line, new RegExp(`^CHECK local-model-share warn · paid calls on a mechanical alias: job-b→sort-a ×40 calls, 1800 tokens paid; .*fleet total 9/40 900/1800 18%/33%; ${NOPRODUCER}, at `));
  assert.match(lms(rows).line, /^CHECK local-model-share fail · paid calls on a mechanical alias: job-b→sort-a ×40 calls, 1800 tokens paid; (?!.*no caller sends)/);
});

test('local-model-share: no producer yet: an unknown provider and an unreadable answer still fail', () => {
  const r = lms('CALL|sort-a|openai/some-model|job-a|4|40\nCALL|sort-a|sort-a|job-a|4|60\nEND\n', { producers: null });
  assert.match(r.line, new RegExp(`^CHECK local-model-share fail · served by a deployment of unknown provider: sort-a→openai/some-model ×4; .*${NOPRODUCER}, at `));
  assert.match(lms('', { rc: 2, producers: null }).line, /^CHECK local-model-share fail · cannot read the gateway database/);
  assert.match(lms('END\n', { producers: null }).line, /^CHECK local-model-share warn · nothing measured: /);
});

test('local-model-share: no producer yet, but a paid call has the tag: a warn that an unlisted caller sends it', () => {
  const r = lms('CALL|sort-a|sort-a|job-a|9|900\nFAILED|sort-a|anthropic/claude-model|job-a|1|100\nEND\n', { producers: null });
  assert.match(r.line, LINE);
  assert.match(r.line, /^CHECK local-model-share warn · paid after a failed local check: job-a→sort-a ×1 calls, 100 tokens; .*; an unlisted caller sends local-failed:<check>, at /);
  assert.doesNotMatch(r.line, /no caller sends/);
});

test('local-model-share: no producer yet: within 300 bytes with 40 long key names, who paid, the fleet total and the note all show', () => {
  for (const served of ['anthropic/claude-model', 'sort-a', 'nebius/tier-fast', 'openai/some-model']) {
    const rows = []; for (let i = 0; i < 40; i++) rows.push(`CALL|sort-a|${served}|a-long-key-alias-number-${String(i).padStart(2, '0')}|99999|${99999000 + i}`);
    const r = lms(rows.join('\n') + '\nEND\n', { producers: null });
    assert.ok(bytes(r.line) <= 300, `${bytes(r.line)} bytes: ${r.line}`);
    assert.match(r.line, LINE);
    assert.match(r.line, new RegExp(`fleet total \\S+ \\S+ \\S+; ${NOPRODUCER}, at `));
    if (served.startsWith('anthropic')) assert.match(r.line, /: a-long-key-alias-number-39→sort-a ×99999 calls, 99999039 tokens paid \+39 more; /);
    if (served.startsWith('openai')) assert.match(r.line, /sort-a→openai\/some-model ×3999960/);
  }
});

test('local-model-share: no producer yet: a week with nothing measured says so too', () => {
  for (const out of ['END\n', 'CALL|review-d|review-d|job-a|50|500\nEND\n']) {
    const r = lms(out, { producers: null });
    assert.match(r.line, LINE);
    assert.match(r.line, new RegExp(`^CHECK local-model-share warn · nothing measured: .*; ${NOPRODUCER}, at \\d\\d:\\d\\d, forge-models: absent \\(Azure off\\) · `));
    assert.ok(bytes(r.line) <= 300, `${bytes(r.line)} bytes: ${r.line}`);
    assert.doesNotMatch(lms(out).line, /no caller sends/);   // with a producer listed, not said
  }
});

test('local-model-share: large numbers are shortened (k, M) per key and in the total; the paid list stays exact', () => {
  const r = lms('CALL|sort-a|sort-a|job-a|99999|12345678\nCALL|sort-a|anthropic/claude-model|job-b|1|123456\nEND\n');
  assert.match(r.line, /job-b→sort-a ×1 calls, 123456 tokens paid/);
  assert.match(r.line, /job-b 0\/1 0\/123k 0%\/0%; job-a 99999\/0 12M\/0 100%\/100%; fleet total 99999\/1 12M\/123k 99%\/99%/);
});

test('local-model-share: keys that pay come first, by paid tokens', () => {
  const r = lms('CALL|sort-a|sort-a|job-a|50|50000\nCALL|sort-a|anthropic/claude-model|job-b|1|10\nCALL|sort-a|foundry/big-model|job-c|1|900\nEND\n');
  assert.match(r.line, /local %: job-c 0\/1 0\/900 0%\/0%(; job-b 0\/1 0\/10 0%\/0%(; job-a 50\/0 50000\/0 100%\/100%| \+1 more)| \+2 more); fleet total/);
});

test('local-model-share: within 300 bytes with 40 paying keys: the paid list and the keys name what fits, the fleet total always shows', () => {
  const rows = []; for (let i = 0; i < 40; i++) rows.push(`CALL|sort-a|anthropic/claude-model|key-number-${String(i).padStart(2, '0')}|${i + 1}|${1000 * (i + 1)}`);
  const r = lms(rows.join('\n') + '\nEND\n');
  assert.ok(bytes(r.line) <= 300, `${bytes(r.line)} bytes: ${r.line}`);
  assert.match(r.line, LINE);
  assert.match(r.line, /^CHECK local-model-share fail · paid calls on a mechanical alias: key-number-39→sort-a ×40 calls, 40000 tokens paid[; ]/);
  assert.match(r.line, /local %: key-number-39 0\/40 0\/40000 0%\/0%/);
  const paidPart = r.line.split(' by key,')[0];
  const named = (paidPart.match(/key-number-\d\d→/g) || []).length; const more = Number((paidPart.match(/ \+(\d+) more/) || [])[1]);
  assert.equal(named + more, 40, r.line);
  assert.match(r.line, /fleet total 0\/820 0\/820k 0%\/0%, at /);
  assert.match(r.line, / · next /);
});

test('local-model-share: within 300 bytes with 30 keys and nothing paid: the keys name what fits, "+N more", then the fleet total', () => {
  const rows = []; for (let i = 0; i < 30; i++) rows.push(`CALL|sort-a|sort-a|key-number-${String(i).padStart(2, '0')}|1000|50000`);
  const r = lms(rows.join('\n') + '\nEND\n');
  assert.ok(bytes(r.line) <= 300, `${bytes(r.line)} bytes: ${r.line}`);
  const named = (r.line.match(/key-number-\d\d /g) || []).length; const more = Number((r.line.match(/ \+(\d+) more/) || [])[1]);
  assert.ok(named >= 2, r.line);
  assert.equal(named + more, 30, r.line);
  assert.match(r.line, /fleet total 30000\/0 1500k\/0 100%\/100%, at /);
});

test('local-model-share: an unreadable database, a cut-off or malformed answer, or no routing fails', () => {
  assert.match(lms('', { rc: 2 }).line, /^CHECK local-model-share fail · cannot read the gateway database/);
  assert.match(lms('CALL|sort-a|sort-a|job-a|3|30\n').line, /^CHECK local-model-share fail · gateway database answered incompletely or malformed/);
  for (const bad of ['CALL|sort-a|sort-a|job-a|x|1', 'CALL|sort-a|sort-a|job-a|1|x', 'CALL|sort-a|sort-a|job-a|3', 'CALL|sort-a|sort-a|3',
    'CALL|sort-a|sort-a|job-a|1234567890123456|1', 'CALL|sort-a|sort-a|job-a|1|1234567890123456', 'CALL||sort-a|job-a|1|1']) {
    assert.match(lms(`${bad}\nEND\n`).line, /fail · gateway database answered incompletely or malformed/, bad);
  }
  assert.match(lms('END\n', { routing: 'aliases:\n  x: {mechanical: false, chain: [local/a]}\n' }).line,
    /^CHECK local-model-share fail · the routing names no mechanical alias/);
  assert.match(lms('END\n', { env: { CHECK_LMS_ROUTING: '/nonexistent/routing.yaml' } }).line,
    /^CHECK local-model-share fail · the routing names no mechanical alias/);
});

test('local-model-share: with no test psql and no gateway host configured it fails, naming the setting', () => {
  const d = fresh(); const rt = join(d, 'routing.yaml'); writeFileSync(rt, ROUTING);
  const r = run('local-model-share.sh', { CHECK_LMS_ROUTING: rt, FORGE_DB_HOST: '' });
  assert.equal(r.status, 0);
  assert.match(r.line, /^CHECK local-model-share fail · no gateway host configured \(FORGE_DB_HOST\)/);
});

// the host lives outside the repo: FORGE_DB_HOST, else ~/.config/teamclaude-checks/forge-db-host (a host name only)
function viaSsh({ hostFile, env = {} } = {}) {
  const d = fresh(); const home = join(d, 'home'); const bin = join(d, 'bin'); const rt = join(d, 'routing.yaml');
  mkdirSync(join(home, '.config/teamclaude-checks'), { recursive: true }); mkdirSync(bin);
  writeFileSync(rt, ROUTING);
  if (hostFile !== undefined) writeFileSync(join(home, '.config/teamclaude-checks/forge-db-host'), hostFile);
  writeFileSync(join(bin, 'ssh'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${join(d, 'argv')}'\ncat >/dev/null\nprintf 'CALL|sort-a|sort-a|job-a|5|50\\nEND\\n'\n`);
  chmodSync(join(bin, 'ssh'), 0o755);
  const r = run('local-model-share.sh', { CHECK_LMS_ROUTING: rt, HOME: home, PATH: `${bin}:${process.env.PATH}`, CHECK_LMS_PRODUCERS: 'some-caller', ...env });
  let argv = []; try { argv = readFileSync(join(d, 'argv'), 'utf8').split('\n'); } catch { /* ssh never ran */ }
  return { ...r, argv };
}

test('local-model-share: the gateway host is read from its one-line file, and passed after -- to ssh', () => {
  const r = viaSsh({ hostFile: 'gw-host.example\n' });
  assert.match(r.line, /^CHECK local-model-share ok · .*job-a 5\/0 50\/0 100%\/100%; fleet total/);
  const i = r.argv.indexOf('--');
  assert.ok(i > 0 && r.argv[i + 1] === 'gw-host.example', r.argv.join(' '));
  assert.ok(r.argv.includes('BatchMode=yes'));
});

test('local-model-share: FORGE_DB_HOST wins over the file', () => {
  const r = viaSsh({ hostFile: 'file-host\n', env: { FORGE_DB_HOST: 'env-host' } });
  assert.equal(r.argv[r.argv.indexOf('--') + 1], 'env-host');
});

test('local-model-share: a host that is not a host name fails and never reaches ssh', () => {
  for (const bad of ['-oProxyCommand=touch_x', 'a;b', 'host name', 'x$(id)', '.', '', '\n', ' gw-host']) {
    const r = viaSsh({ hostFile: bad });
    assert.match(r.line, /^CHECK local-model-share fail · the configured gateway host is not a host name/, bad);
    assert.deepEqual(r.argv, [], bad);
  }
});

test('local-model-share: the SQL is read-only, 7 days, success only, names pass regexp_replace, fallback origin trusted only with attempts', () => {
  const q = lms('END\n').sql;
  assert.match(q, /"LiteLLM_SpendLogs"/);
  assert.match(q, /interval '7 days'/);
  assert.match(q, /s\.status = 'success'/);
  assert.match(q, /regexp_replace\(s\.model_group, '\[\^A-Za-z0-9\._:\/-\]', '\?', 'g'\)/);
  assert.match(q, /attempted_fallbacks', ''\) ~ '\^\[1-9\]\[0-9\]\*\$'/);
  assert.doesNotMatch(q, /\b(INSERT|UPDATE|DELETE|DROP|ALTER|JOIN|api_key|token)\b/i);
  assert.match(q, /SELECT 'END';\s*$/);
});

test('local-model-share: the SQL groups by key alias, sums total_tokens, and reads no key, hash or token value', () => {
  const q = lms('END\n').sql;
  assert.match(q, /regexp_replace\(coalesce\(s\.metadata::jsonb ->> 'user_api_key_alias', ''\), '\[\^A-Za-z0-9\._:\/-\]', '\?', 'g'\)/);
  assert.match(q, /coalesce\(sum\(s\.total_tokens\), 0\)/);
  assert.match(q, /GROUP BY 1, 2, 3, 4;/);
  // every column and metadata field it reads, from an allowlist: nothing that holds a key or its hash
  const cols = new Set([...q.matchAll(/\bs\.("?[A-Za-z_]+"?)/g)].map((m) => m[1].replace(/"/g, '')));
  assert.deepEqual([...cols].sort(), ['metadata', 'model_group', 'request_tags', 'startTime', 'status', 'total_tokens']);
  const fields = new Set([...q.matchAll(/->> '([A-Za-z_]+)'/g)].map((m) => m[1]));
  assert.deepEqual([...fields].sort(), ['attempted_fallbacks', 'original_model_group', 'user_api_key_alias']);
  assert.doesNotMatch(q, /\b(api_key|hashed\w*|user_api_key_hash|token)\b|LiteLLM_VerificationToken/);
});

test('local-model-share: a | or newline cannot come from a name (the protocol is checked before any number is used)', () => {
  const r = lms('CALL|sort-a|sort-a|job-a|2|3|extra\nEND\n');
  assert.match(r.line, /fail · gateway database answered incompletely or malformed/);
});

test('local-model-share: forge-models is read only if it is present and fresh; else the line says it is absent, never a zero', () => {
  const rows = 'CALL|sort-a|sort-a|job-a|3|30\nEND\n';
  const at = (text, ageDays = 0) => {
    const state = fresh();
    if (text !== undefined) {
      const p = join(state, 'forge-models.line'); writeFileSync(p, text);
      const t = Date.now() / 1000 - ageDays * 86400; utimesSync(p, t, t);
    }
    return lms(rows, { env: { CHECK_STATE_DIR: state } }).line;
  };
  const absent = /^CHECK local-model-share ok · .*, forge-models: absent \(Azure off\) · next /;
  assert.match(at(), absent);
  assert.match(at(''), absent);
  assert.match(at('not a check line\n'), absent);
  assert.match(at('CHECK forge-keys ok · other · x\n'), absent);
  assert.match(at('CHECK forge-models ok · 60 listed · next\n', 3), absent);   // its timer is off: an old line is no reading
  for (const v of ['ok', 'warn', 'fail']) {
    const line = at(`CHECK forge-models ${v} · 60 listed, other text · next\n`);
    assert.match(line, new RegExp(`^CHECK local-model-share ok · .*, forge-models: ${v} · next `));   // named, never this check's verdict
    assert.doesNotMatch(line, /listed|other text/);
  }
});
