// test-helpers/foreign-uid.js: the route by which F15 and F23 run a job as another local account. It tries a root
// tool first (`sudo -n <tool> ...`, which drops to the account itself) and then `sudo -n -u <account> node -e`, and
// skips with a reason when neither reaches the account. Here sudo is a stand-in on PATH that logs its argv; the tool
// is a stand-in that runs the helper's own scripts. Nothing here needs real sudo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync, writeFileSync, chmodSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpDirSync } from '../test-helpers/tmp.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const HELPER = join(HERE, '..', 'test-helpers', 'foreign-uid.js');
// Imported in each test, so that each row fails on its own when the helper is missing.
const load = () => import('../test-helpers/foreign-uid.js');

/** A directory with a logging sudo, a stand-in tool and a preload that fakes getuid(); the env to pass. */
function rig(t, { tool = true, toolUid = '65534', sudoU = false, fakeUid = '65534', toolAllowed = true } = {}) {
  const d = tmpDirSync(t, 'tc-foreign-uid-');
  const log = join(d, 'sudo.log');
  writeFileSync(log, '');
  writeFileSync(join(d, 'preload.cjs'), 'process.getuid = () => Number(process.env.FAKE_UID);\n');
  writeFileSync(join(d, 'sudo'), `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_SUDO_LOG"
[ "$1" = -n ] || exit 1; shift
if [ "$1" = -u ]; then
  [ "$FAKE_SUDO_U" = allow ] || { echo 'sudo: a password is required' >&2; exit 1; }
  shift 2; cmd=$1; shift
  exec "$cmd" -r "$FAKE_PRELOAD" "$@"
fi
[ "$FAKE_SUDO_TOOL" = allow ] || exit 1
exec "$@"
`);
  const toolPath = join(d, 'test-foreign-uid');
  if (tool) {
    writeFileSync(toolPath, `#!/bin/sh
case "$1" in
  probe) printf '%s' "$FAKE_TOOL_UID"; exit 0 ;;
  node) s=$("$NODE" --input-type=module -e "import { scripts } from '$HELPER'; process.stdout.write(scripts['$3'](\${4:-0}))") || exit 2; exec "$NODE" -e "$s" ;;
esac
exit 2
`);
    chmodSync(toolPath, 0o755);
  }
  chmodSync(join(d, 'sudo'), 0o755);
  const env = {
    ...process.env, PATH: `${d}:${process.env.PATH}`, FAKE_SUDO_LOG: log, FAKE_PRELOAD: join(d, 'preload.cjs'), FAKE_UID: fakeUid,
    FAKE_SUDO_U: sudoU ? 'allow' : 'deny', FAKE_SUDO_TOOL: toolAllowed ? 'allow' : 'deny', FAKE_TOOL_UID: toolUid,
    NODE: process.execPath, HELPER,
  };
  delete env.TEAMCLAUDE_FOREIGN_UID_TOOL;
  return { env, tool: toolPath, calls: () => readFileSync(log, 'utf8').split('\n').filter(Boolean) };
}

/** A local server that records each request's body; resolves with its port. */
async function sink(t) {
  const bodies = [];
  const s = http.createServer(async (req, res) => {
    let b = ''; for await (const c of req) b += c;
    bodies.push(b);
    res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}');
  });
  const port = await new Promise(r => s.listen(0, '127.0.0.1', () => r(s.address().port)));
  t.after(() => s.close());
  return { port, bodies };
}

test('foreign-uid: the root tool is tried first, by an exact argv with no -u, and wins when it answers the uid', async (t) => {
  const { foreignRunner } = await load();
  const r = rig(t, { sudoU: true });
  const run = await foreignRunner('nobody', { env: r.env, tool: r.tool });
  assert.equal(run.via, 'tool');
  assert.deepEqual(r.calls(), [`-n ${r.tool} probe nobody`]);
});

test('foreign-uid: with no tool installed, sudo -n -u nobody node is the fallback', async (t) => {
  const { foreignRunner } = await load();
  const r = rig(t, { tool: false, sudoU: true });
  const run = await foreignRunner('nobody', { env: r.env, tool: r.tool });
  assert.equal(run.via, 'sudo-u');
  assert.equal(r.calls().length, 1);
  assert.match(r.calls()[0], /^-n -u nobody \S+ -e process\.stdout\.write\(String\(process\.getuid\(\)\)\)$/);
});

test('foreign-uid: a tool that answers another uid is not taken; the fallback is then asked', async (t) => {
  const { foreignRunner } = await load();
  const r = rig(t, { toolUid: '1000', sudoU: true });
  const run = await foreignRunner('nobody', { env: r.env, tool: r.tool });
  assert.equal(run.via, 'sudo-u');
  assert.equal(r.calls().length, 2);
});

test('foreign-uid: neither route: no runner, and the reason names what each answered', async (t) => {
  const { foreignRunner } = await load();
  const r = rig(t, { toolAllowed: false });
  const run = await foreignRunner('nobody', { env: r.env, tool: r.tool });
  assert.equal(run.via, null);
  assert.match(run.reason, /cannot run a process as nobody \(uid 65534\) here/);
  assert.match(run.reason, /probe nobody answered nothing/);
  assert.match(run.reason, /sudo -n -u nobody node answered nothing/);
  const none = rig(t, { tool: false });
  const run2 = await foreignRunner('nobody', { env: none.env, tool: none.tool });
  assert.equal(run2.via, null);
  assert.match(run2.reason, /is not installed/);
});

test('foreign-uid: the fallback is not taken when its process is not really the account', async (t) => {
  const { foreignRunner } = await load();
  const r = rig(t, { tool: false, sudoU: true, fakeUid: '1001' });
  const run = await foreignRunner('nobody', { env: r.env, tool: r.tool });
  assert.equal(run.via, null);
  assert.match(run.reason, /answered "1001"/);
});

test('foreign-uid: root is probed for uid 0', async (t) => {
  const { foreignRunner } = await load();
  const r = rig(t, { toolUid: '0' });
  const run = await foreignRunner('root', { env: r.env, tool: r.tool });
  assert.equal(run.via, 'tool');
  assert.deepEqual(r.calls(), [`-n ${r.tool} probe root`]);
});

test('foreign-uid: TEAMCLAUDE_FOREIGN_UID_TOOL names the tool when no path is passed', async (t) => {
  const { foreignRunner } = await load();
  const r = rig(t);
  const run = await foreignRunner('nobody', { env: { ...r.env, TEAMCLAUDE_FOREIGN_UID_TOOL: r.tool } });
  assert.equal(run.via, 'tool');
  assert.deepEqual(r.calls(), [`-n ${r.tool} probe nobody`]);
});

test('foreign-uid: post through the tool sends only a verb and a port; the request arrives with the fixed body', async (t) => {
  const { foreignRunner, BODY } = await load();
  const r = rig(t);
  const s = await sink(t);
  const run = await foreignRunner('nobody', { env: r.env, tool: r.tool });
  assert.equal(await run.run('post', s.port), '200');
  assert.deepEqual(s.bodies, [BODY]);
  assert.equal(r.calls()[1], `-n ${r.tool} node nobody post ${s.port}`);
});

test('foreign-uid: post through the fallback runs the same script under node -e', async (t) => {
  const { foreignRunner, BODY, scripts } = await load();
  const r = rig(t, { tool: false, sudoU: true });
  const s = await sink(t);
  const run = await foreignRunner('nobody', { env: r.env, tool: r.tool });
  assert.equal(await run.run('post', s.port), '200');
  assert.deepEqual(s.bodies, [BODY]);
  assert.ok(r.calls()[1].endsWith(` -e ${scripts.post(s.port)}`), r.calls()[1]);
});

test('foreign-uid: send-exit writes the request and exits; the server still gets it', async (t) => {
  const { foreignRunner, BODY } = await load();
  const r = rig(t);
  const s = await sink(t);
  const run = await foreignRunner('nobody', { env: r.env, tool: r.tool });
  assert.equal(await run.run('send-exit', s.port), 'sent');
  for (let i = 0; i < 50 && s.bodies.length === 0; i++) await new Promise(res => setTimeout(res, 20));
  assert.deepEqual(s.bodies, [BODY]);
  assert.equal(r.calls()[1], `-n ${r.tool} node nobody send-exit ${s.port}`);
});

test('foreign-uid: listen through the tool reports its port and each request\'s key, and ends on SIGTERM', { timeout: 20_000 }, async (t) => {
  const { foreignRunner } = await load();
  const r = rig(t);
  const run = await foreignRunner('nobody', { env: r.env, tool: r.tool });
  const child = run.spawn('listen');
  let out = '';
  child.stdout.setEncoding('utf8');
  const port = await new Promise((resolve, reject) => {
    child.stdout.on('data', c => { out += c; const m = /PORT (\d+)/.exec(out); if (m) resolve(Number(m[1])); });
    child.on('exit', () => reject(new Error('listener exited')));
  });
  await new Promise((resolve, reject) => {
    const q = http.request({ host: '127.0.0.1', port, path: '/x', headers: { 'x-api-key': 'k-test' } }, res => { res.resume(); res.on('end', resolve); });
    q.on('error', reject); q.end();
  });
  const code = await new Promise(resolve => { child.on('exit', (c, sig) => resolve(sig ?? c)); child.kill('SIGTERM'); });
  assert.ok(code === 'SIGTERM' || code === 143 || code === 0, String(code));
  assert.match(out, /^SEEN k-test -$/m);
  assert.equal(r.calls()[1], `-n ${r.tool} node nobody listen`);
});

test('foreign-uid: a bad account, port or verb throws before any process starts', async (t) => {
  const { foreignRunner } = await load();
  const r = rig(t);
  await assert.rejects(foreignRunner('daemon', { env: r.env, tool: r.tool }), /nobody or root/);
  const run = await foreignRunner('nobody', { env: r.env, tool: r.tool });
  const before = r.calls().length;
  for (const p of [0, 80, 1023, 65536, 1.5, '3456', '1; true', null, undefined]) assert.throws(() => run.run('post', p), /a port is an integer 1024-65535/, String(p));
  assert.throws(() => run.run('probe'), /no verb/);
  assert.throws(() => run.run('listen'), /spawn\(\)/);
  assert.throws(() => run.spawn('post'), /listen as nobody only/);
  const root = await foreignRunner('root', { env: { ...r.env, FAKE_TOOL_UID: '0' }, tool: r.tool });
  assert.throws(() => root.run('send-exit', 4000), /nobody only/);
  assert.throws(() => root.spawn('listen'), /listen as nobody only/);
  assert.equal(r.calls().length, before + 1, 'only the root probe ran');
});

test('foreign-uid: F15 and F23 reach another account only through the helper, never by an inline sudo', () => {
  for (const f of ['loopback-peer.test.js', 'listener-owner.test.js']) {
    const src = readFileSync(join(HERE, f), 'utf8');
    assert.doesNotMatch(src, /['"]sudo['"]/, `${f} calls sudo itself`);
    assert.match(src, /from '\.\.\/test-helpers\/foreign-uid\.js'/, `${f} does not use the helper`);
  }
  assert.ok(existsSync(HELPER));
});
