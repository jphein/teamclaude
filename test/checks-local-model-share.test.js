// CHECK local-model-share (scripts/checks/local-model-share.sh; docs/CHECKS.md): for every mechanical alias in the
// gateway's routing, the share of last-7-day calls AND tokens a local model served; red when any was served by a paid
// provider, naming the key (key alias) that spent them.
// Fixtures: a routing.yaml in the gateway's flow style and canned psql output (the CHECK_LMS_PSQL test input), rows
//   CALL|<alias asked>|<served>|<key alias>|<calls>|<tokens>
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, chmodSync, mkdirSync } from 'node:fs';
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

function lms(out, { rc = 0, routing = ROUTING, env = {} } = {}) {
  const d = fresh(); const p = join(d, 'psql'); const sql = join(d, 'sql'); const rt = join(d, 'routing.yaml');
  writeFileSync(join(d, 'out'), out);
  writeFileSync(rt, routing);
  writeFileSync(p, `#!/bin/sh\ncat > '${sql}'\ncat '${join(d, 'out')}'\nexit ${rc}\n`); chmodSync(p, 0o755);
  const r = run('local-model-share.sh', { CHECK_LMS_PSQL: p, CHECK_LMS_ROUTING: rt, ...env });
  let q = ''; try { q = readFileSync(sql, 'utf8'); } catch { /* the script may refuse before it asks */ }
  return { ...r, sql: q };
}

test('local-model-share: all-local mechanical work is ok; per alias the local share of calls AND tokens', () => {
  const r = lms('CALL|sort-a|sort-a|job-a|90|9000\nCALL|sort-a|local/box-coder|job-b|10|1000\nCALL|sum-b|sum-b|job-a|40|4000\nCALL|vec-c|vec-c|job-c|7|0\nEND\n');
  assert.equal(r.status, 0);
  assert.match(r.line, LINE);
  assert.match(r.line, /^CHECK local-model-share ok · local calls\/tokens, 7 days: sort-a 100%\/100% of 100\/10000, sum-b 100%\/100% of 40\/4000, vec-c 100%\/- of 7\/0, at \d\d:\d\d · /);
});

test('local-model-share: a fallback to a credit provider lowers both shares but is not paid', () => {
  const r = lms('CALL|sort-a|sort-a|job-a|75|3000\nCALL|sort-a|nebius/tier-fast|job-a|20|6000\nCALL|sort-a|bedrock/tier-micro|job-b|5|1000\nEND\n');
  assert.match(r.line, /^CHECK local-model-share ok · .*sort-a 75%\/30% of 100\/10000/);
});

test('local-model-share: paid work on a mechanical alias is red, naming key→alias with calls and tokens', () => {
  let r = lms('CALL|sort-a|sort-a|job-a|9|900\nCALL|sort-a|anthropic/claude-model|job-b|1|1800\nCALL|sum-b|sum-b|job-a|4|400\nEND\n');
  assert.equal(r.status, 0);
  assert.match(r.line, LINE);
  assert.match(r.line, /^CHECK local-model-share fail · paid calls on a mechanical alias: job-b→sort-a ×1 calls, 1800 tokens paid; /);
  assert.match(r.line, /sort-a 90%\/33% of 10\/2700/);
  // one key on two aliases, two keys on one, and a paid alias reached through another alias: each pair summed once
  r = lms('CALL|sum-b|foundry/big-model|job-a|2|50\nCALL|sum-b|review-d|job-a|3|70\nCALL|sort-a|claude-x|job-a|1|5\nCALL|sum-b|foundry/big-model|job-b|1|9\nEND\n');
  assert.match(r.line, /^CHECK local-model-share fail · paid calls on a mechanical alias: job-a→sum-b ×5 calls, 120 tokens paid; job-a→sort-a ×1 calls, 5 tokens paid; job-b→sum-b ×1 calls, 9 tokens paid; /);
  r = lms('CALL|sum-b|review-d|job-a|3|70\nCALL|sum-b|sum-b|job-a|1|30\nEND\n');   // through review-d: counted, paid
  assert.match(r.line, /^CHECK local-model-share fail · paid calls on a mechanical alias: job-a→sum-b ×3 calls, 70 tokens paid; .*sum-b 25%\/30% of 4\/100/);
});

test('local-model-share: a call with no key alias is named "(no alias)", not dropped', () => {
  const r = lms('CALL|sum-b|foundry/big-model||2|50\nEND\n');
  assert.match(r.line, /^CHECK local-model-share fail · paid calls on a mechanical alias: \(no alias\)→sum-b ×2 calls, 50 tokens paid; /);
});

test('local-model-share: a mechanical alias with no calls says so; non-mechanical aliases are not listed', () => {
  const r = lms('CALL|sort-a|sort-a|job-a|3|30\nCALL|review-d|review-d|job-a|50|500\nCALL|claude-x|claude-x|job-b|9|90\nEND\n');
  assert.match(r.line, /^CHECK local-model-share ok · .*sort-a 100%\/100% of 3\/30, sum-b no calls, vec-c no calls/);
  assert.doesNotMatch(r.line, /review-d|claude-x/);
});

test('local-model-share: a deployment the routing cannot place warns, named', () => {
  const r = lms('CALL|sort-a|mystery-model|job-a|4|40\nCALL|sort-a|sort-a|job-a|4|60\nEND\n');
  assert.match(r.line, /^CHECK local-model-share warn · served by a deployment of unknown provider: sort-a→mystery-model ×4; /);
  assert.match(r.line, /sort-a 50%\/60% of 8\/100/);
});

test('local-model-share: large totals are shortened (k, M) in the shares; paid tokens stay exact', () => {
  const r = lms('CALL|sort-a|sort-a|job-a|99999|12345678\nCALL|sort-a|anthropic/claude-model|job-b|1|23456\nEND\n');
  assert.match(r.line, /job-b→sort-a ×1 calls, 23456 tokens paid/);
  assert.match(r.line, /sort-a 99%\/99% of 100k\/12M/);
});

test('local-model-share: the line stays within 300 bytes; the paid keys come first and the rest is counted, not cut mid-word', () => {
  const rows = []; for (let i = 0; i < 40; i++) rows.push(`CALL|sort-a|anthropic/claude-model|key-number-${String(i).padStart(2, '0')}|${i + 1}|${1000 * (i + 1)}`);
  const r = lms(rows.join('\n') + '\nEND\n');
  assert.ok(bytes(r.line) <= 300, `${bytes(r.line)} bytes: ${r.line}`);
  assert.match(r.line, LINE);
  assert.match(r.line, /^CHECK local-model-share fail · paid calls on a mechanical alias: key-number-00→sort-a ×1 calls, 1000 tokens paid; /);
  assert.match(r.line, / \+\d+ more/);
  const named = (r.line.match(/key-number-\d\d→/g) || []).length; const more = Number(r.line.match(/ \+(\d+) more/)[1]);
  assert.equal(named + more, 40, r.line);
  assert.match(r.line, / · next /);
});

test('local-model-share: five mechanical aliases with long names and large totals all fit when nothing is paid', () => {
  const names = ['alias-one-abc', 'alias-two-abc', 'alias-three-a', 'alias-four-ab', 'alias-five-ab'];
  const routing = 'aliases:\n' + names.map((n) => `  ${n}: {mechanical: true, chain: [local/box-a, nebius/tier-x]}`).join('\n') + '\n';
  const out = names.map((n) => `CALL|${n}|${n}|job-a|999999|987654321\nCALL|${n}|nebius/tier-x|job-a|1|1`).join('\n') + '\nEND\n';
  const r = lms(out, { routing });
  assert.ok(bytes(r.line) <= 300, `${bytes(r.line)} bytes: ${r.line}`);
  for (const n of names) assert.match(r.line, new RegExp(`${n} 99%/99% of 1000k/987M`), r.line);
  assert.doesNotMatch(r.line, /more/);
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
  const r = run('local-model-share.sh', { CHECK_LMS_ROUTING: rt, HOME: home, PATH: `${bin}:${process.env.PATH}`, ...env });
  let argv = []; try { argv = readFileSync(join(d, 'argv'), 'utf8').split('\n'); } catch { /* ssh never ran */ }
  return { ...r, argv };
}

test('local-model-share: the gateway host is read from its one-line file, and passed after -- to ssh', () => {
  const r = viaSsh({ hostFile: 'gw-host.example\n' });
  assert.match(r.line, /^CHECK local-model-share ok · .*sort-a 100%\/100% of 5\/50/);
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
  assert.match(q, /GROUP BY 2, 3, 4;/);
  // every column and metadata field it reads, from an allowlist: nothing that holds a key or its hash
  const cols = new Set([...q.matchAll(/\bs\.("?[A-Za-z_]+"?)/g)].map((m) => m[1].replace(/"/g, '')));
  assert.deepEqual([...cols].sort(), ['metadata', 'model_group', 'startTime', 'status', 'total_tokens']);
  const fields = new Set([...q.matchAll(/->> '([A-Za-z_]+)'/g)].map((m) => m[1]));
  assert.deepEqual([...fields].sort(), ['attempted_fallbacks', 'original_model_group', 'user_api_key_alias']);
  assert.doesNotMatch(q, /\b(api_key|hashed\w*|user_api_key_hash|token)\b|LiteLLM_VerificationToken/);
});

test('local-model-share: a | or newline cannot come from a name (the protocol is checked before any number is used)', () => {
  const r = lms('CALL|sort-a|sort-a|job-a|2|3|extra\nEND\n');
  assert.match(r.line, /fail · gateway database answered incompletely or malformed/);
});
