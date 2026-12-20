// CHECK local-model-share (scripts/checks/local-model-share.sh; docs/CHECKS.md): for every mechanical alias in the
// gateway's routing, the share of last-7-day calls a local model served; red when any was served by a paid provider.
// Fixtures: a routing.yaml in the gateway's flow style and canned psql output (the CHECK_LMS_PSQL test input).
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

function lms(out, { rc = 0, routing = ROUTING, env = {} } = {}) {
  const d = fresh(); const p = join(d, 'psql'); const sql = join(d, 'sql'); const rt = join(d, 'routing.yaml');
  writeFileSync(join(d, 'out'), out);
  writeFileSync(rt, routing);
  writeFileSync(p, `#!/bin/sh\ncat > '${sql}'\ncat '${join(d, 'out')}'\nexit ${rc}\n`); chmodSync(p, 0o755);
  const r = run('local-model-share.sh', { CHECK_LMS_PSQL: p, CHECK_LMS_ROUTING: rt, ...env });
  let q = ''; try { q = readFileSync(sql, 'utf8'); } catch { /* the script may refuse before it asks */ }
  return { ...r, sql: q };
}

test('local-model-share: all-local mechanical calls are ok; the line names each alias, its local share and paid count', () => {
  const r = lms('CALL|sort-a|sort-a|90\nCALL|sort-a|local/box-coder|10\nCALL|sum-b|sum-b|40\nCALL|vec-c|vec-c|7\nEND\n');
  assert.equal(r.status, 0);
  assert.match(r.line, LINE);
  assert.match(r.line, /^CHECK local-model-share ok · mechanical aliases, last 7 days: sort-a local 100% of 100 \(paid 0\), sum-b local 100% of 40 \(paid 0\), vec-c local 100% of 7 \(paid 0\), at \d\d:\d\d · /);
});

test('local-model-share: a fallback to a credit provider lowers the share but is not paid', () => {
  const r = lms('CALL|sort-a|sort-a|75\nCALL|sort-a|nebius/tier-fast|20\nCALL|sort-a|bedrock/tier-micro|5\nEND\n');
  assert.match(r.line, /^CHECK local-model-share ok · .*sort-a local 75% of 100 \(paid 0\)/);
});

test('local-model-share: any mechanical call a paid provider served is red, naming alias, share and paid count', () => {
  let r = lms('CALL|sort-a|sort-a|9\nCALL|sort-a|anthropic/claude-model|1\nCALL|sum-b|sum-b|4\nEND\n');
  assert.equal(r.status, 0);
  assert.match(r.line, /^CHECK local-model-share fail · .*paid calls on a mechanical alias: sort-a ×1/);
  assert.match(r.line, /sort-a local 90% of 10 \(paid 1\)/);
  r = lms('CALL|sum-b|foundry/big-model|2\nEND\n');
  assert.match(r.line, /^CHECK local-model-share fail · .*sum-b ×2/);
  // served through another alias whose chain starts on a paid provider
  r = lms('CALL|sum-b|review-d|3\nEND\n');
  assert.match(r.line, /^CHECK local-model-share fail · .*sum-b local 0% of 3 \(paid 3\)/);
});

test('local-model-share: a mechanical alias with no calls says so; non-mechanical aliases are not listed', () => {
  const r = lms('CALL|sort-a|sort-a|3\nCALL|review-d|review-d|50\nCALL|claude-x|claude-x|9\nEND\n');
  assert.match(r.line, /^CHECK local-model-share ok · .*sort-a local 100% of 3 \(paid 0\), sum-b no calls, vec-c no calls/);
  assert.doesNotMatch(r.line, /review-d|claude-x/);
});

test('local-model-share: a deployment the routing cannot place warns, named', () => {
  const r = lms('CALL|sort-a|mystery-model|4\nCALL|sort-a|sort-a|4\nEND\n');
  assert.match(r.line, /^CHECK local-model-share warn · .*served by a deployment of unknown provider: sort-a→mystery-model ×4/);
  assert.match(r.line, /sort-a local 50% of 8 \(paid 0\)/);
});

test('local-model-share: an unreadable database, a cut-off or malformed answer, or no routing fails', () => {
  assert.match(lms('', { rc: 2 }).line, /^CHECK local-model-share fail · cannot read the gateway database/);
  assert.match(lms('CALL|sort-a|sort-a|3\n').line, /^CHECK local-model-share fail · gateway database answered incompletely or malformed/);
  assert.match(lms('CALL|sort-a|sort-a|x\nEND\n').line, /fail · gateway database answered incompletely or malformed/);
  assert.match(lms('CALL|sort-a|3\nEND\n').line, /fail · gateway database answered incompletely or malformed/);
  assert.match(lms('CALL|sort-a|sort-a|1234567890123456789\nEND\n').line, /fail · gateway database answered incompletely or malformed/);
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
  writeFileSync(join(bin, 'ssh'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${join(d, 'argv')}'\ncat >/dev/null\nprintf 'CALL|sort-a|sort-a|5\\nEND\\n'\n`);
  chmodSync(join(bin, 'ssh'), 0o755);
  const r = run('local-model-share.sh', { CHECK_LMS_ROUTING: rt, HOME: home, PATH: `${bin}:${process.env.PATH}`, ...env });
  let argv = []; try { argv = readFileSync(join(d, 'argv'), 'utf8').split('\n'); } catch { /* ssh never ran */ }
  return { ...r, argv };
}

test('local-model-share: the gateway host is read from its one-line file, and passed after -- to ssh', () => {
  const r = viaSsh({ hostFile: 'gw-host.example\n' });
  assert.match(r.line, /^CHECK local-model-share ok · .*sort-a local 100% of 5/);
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
  assert.doesNotMatch(q, /\b(INSERT|UPDATE|DELETE|DROP|ALTER|api_key|token)\b/i);
  assert.match(q, /SELECT 'END';\s*$/);
});

test('local-model-share: a | or newline cannot come from a name (the protocol is checked before any number is used)', () => {
  const r = lms('CALL|sort-a|sort-a|2|extra\nEND\n');
  assert.match(r.line, /fail · gateway database answered incompletely or malformed/);
});
