import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { ledgerRoute, ledgerMethod, createRequestLedger, requestLedgerFrom } from '../src/request-ledger.js';

// Flow row ea2a3877 (Sen 2026-12-02 20:15, from PR 120's review): the usage ledger samples the proxy's cumulative
// counters every 5 minutes, so a request that starts and ends between two samples, or one that ends just before a
// restart wipes the in-memory counters, cannot be told apart from the rest. The proxy now writes ONE durable record
// per finished request (seat, client, session id, model, status, tokens in/out/cache) to a JSONL file on its own disk,
// written synchronously at completion: a restart loses no finished request.

const tmpdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tc-ledger-'));
const lines = (file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
const at = (iso) => () => new Date(iso);
const REC = { seat: 'claude3', client: 'katana', session: 'sess-1', model: 'claude-opus-5-5', method: 'POST', path: '/v1/messages', status: 200, ms: 1234,
  usage: { input_tokens: 12, output_tokens: 500, cache_read_input_tokens: 4000, cache_creation_input_tokens: 300 } };

test('one record is one JSON line in requests-<UTC day>.jsonl, every field named', () => {
  const dir = tmpdir();
  const l = createRequestLedger({ dir, now: at('2026-12-11T07:30:00.000Z') });
  l.record(REC);
  l.close();
  const file = path.join(dir, 'requests-2026-12-11.jsonl');
  assert.ok(fs.existsSync(file), 'no file for the UTC day of the record');
  const got = lines(file);
  assert.equal(got.length, 1);
  assert.deepEqual(got[0], { t: '2026-12-11T07:30:00.000Z', seat: 'claude3', client: 'katana', session: 'sess-1',
    model: 'claude-opus-5-5', method: 'POST', route: '/v1/messages', status: 200, ms: 1234, in: 12, out: 500, cache_read: 4000, cache_creation: 300 });
});

test('ROUTE: the record keeps a route label, never path text: known API words stay, every other segment is :x', () => {
  const cases = [
    ['/v1/messages', '/v1/messages'],
    ['/v1/messages/count_tokens', '/v1/messages/count_tokens'],
    ['/api/oauth/usage', '/api/oauth/usage'],
    ['/v1/messages/batches/msgbatch_01ABCDEF', '/v1/messages/batches/:x'],
    ['/reset/SECRET_TOKEN_LEDGER01', '/:x/:x'],
    ['/users/alice@example.com', '/users/:x'],
    ['/api/key/sk-ant-LEDGERKEY01', '/api/:x/:x'],
    ['/v1/messages?api_key=LEDGERSECRET01', '/v1/:x'],          // an encoded ? decoded once is part of a segment
    ['/v1/messages#frag', '/v1/:x'],
    ['/v1/messages\n"status":500', '/v1/:x'],
    ['/v1/', '/v1/'],
    ['/', '/'],
    ['v1/messages', ':x'],
    ['/a/b/c/d/e/f/g/h/i/j/k/l/m/n', '/:x/:x/:x/:x/:x/:x/:x/:x/:x/:x/:x/:x/…'],
    ['/V1/Messages', '/:x/:x'],
    ['/v1//messages/', '/v1//messages/'],                         // empty segments are kept as the route's shape
    ['/v1/messages\r\nx', '/v1/:x'],
  ];
  for (const [p, want] of cases) assert.equal(ledgerRoute(p), want, p);
  assert.equal(ledgerRoute(7), null);
  assert.equal(ledgerRoute(undefined), null);
  assert.equal(ledgerRoute('/' + 'messages/'.repeat(50)).length <= 200, true);
});

test('ROUTE: the method is one of the HTTP methods or OTHER; not a string is null', () => {
  for (const m of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']) assert.equal(ledgerMethod(m), m);
  assert.equal(ledgerMethod('PROPFIND'), 'OTHER');
  assert.equal(ledgerMethod('post'), 'OTHER');
  assert.equal(ledgerMethod('SECRETMETHOD01'), 'OTHER');
  assert.equal(ledgerMethod(7), null);
});

test('ROUTE: record() writes the label, whatever the caller passes as path', () => {
  const dir = tmpdir();
  const l = createRequestLedger({ dir, now: at('2026-12-11T07:30:00.000Z') });
  l.record({ ...REC, method: 7, path: { p: '/x' } });
  l.record({ ...REC, method: 'BREW', path: '/reset/SECRET_TOKEN_LEDGER02' });
  l.close();
  const raw = fs.readFileSync(path.join(dir, 'requests-2026-12-11.jsonl'), 'utf8');
  const got = lines(path.join(dir, 'requests-2026-12-11.jsonl'));
  assert.equal(got[0].method, null);
  assert.equal(got[0].route, null);
  assert.equal(got[1].method, 'OTHER');
  assert.equal(got[1].route, '/:x/:x');
  assert.ok(!raw.includes('SECRET_TOKEN_LEDGER02') && !raw.includes('BREW'));
  assert.ok(!('path' in got[0]), 'no path field: the route is the only form');
});

test('the file is 0600 and its directory 0700 (sessions and client names are not for every local user)', () => {
  const dir = path.join(tmpdir(), 'nested', 'requests');
  const l = createRequestLedger({ dir, now: at('2026-12-11T07:30:00.000Z') });
  l.record(REC);
  l.close();
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(dir, 'requests-2026-12-11.jsonl')).mode & 0o777, 0o600);
});

test('records append, and a new ledger on the same directory (a restart) keeps what was written', () => {
  const dir = tmpdir();
  const a = createRequestLedger({ dir, now: at('2026-12-11T07:30:00.000Z') });
  a.record(REC);
  a.record({ ...REC, session: 'sess-2' });
  // no close(): a process that dies keeps every line already handed to the kernel
  const b = createRequestLedger({ dir, now: at('2026-12-11T07:31:00.000Z') });
  b.record({ ...REC, session: 'sess-3' });
  b.close();
  assert.deepEqual(lines(path.join(dir, 'requests-2026-12-11.jsonl')).map(r => r.session), ['sess-1', 'sess-2', 'sess-3']);
});

test('the day rolls over at UTC midnight into a new file; files past keepDays are pruned, nothing else is touched', () => {
  const dir = tmpdir();
  for (const d of ['2026-11-01', '2026-12-01', '2026-12-09']) fs.writeFileSync(path.join(dir, `requests-${d}.jsonl`), '{}\n');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'keep me');
  fs.writeFileSync(path.join(dir, 'requests-garbage.jsonl'), 'keep me too');
  let now = new Date('2026-12-10T23:59:59.000Z');
  const l = createRequestLedger({ dir, keepDays: 7, now: () => now });
  l.record(REC);
  now = new Date('2026-12-11T00:00:01.000Z');
  l.record({ ...REC, session: 'after-midnight' });
  l.close();
  assert.deepEqual(lines(path.join(dir, 'requests-2026-12-10.jsonl')).map(r => r.session), ['sess-1']);
  assert.deepEqual(lines(path.join(dir, 'requests-2026-12-11.jsonl')).map(r => r.session), ['after-midnight']);
  const left = fs.readdirSync(dir).sort();
  assert.deepEqual(left, ['notes.txt', 'requests-2026-12-09.jsonl', 'requests-2026-12-10.jsonl', 'requests-2026-12-11.jsonl', 'requests-garbage.jsonl'],
    'only the dated files older than keepDays go');
});

test('odd values: tokens that are not finite non-negative numbers are 0, long strings are cut, absent ones are null', () => {
  const dir = tmpdir();
  const l = createRequestLedger({ dir, now: at('2026-12-11T07:30:00.000Z') });
  l.record({ seat: 'x'.repeat(1000), client: undefined, session: 42, model: null, status: 'nope', ms: -5,
    usage: { input_tokens: NaN, output_tokens: -3, cache_read_input_tokens: '7', cache_creation_input_tokens: Infinity } });
  l.record({ seat: 'a' });
  l.close();
  const [r, s] = lines(path.join(dir, 'requests-2026-12-11.jsonl'));
  assert.equal(r.seat.length, 200);
  assert.equal(r.client, null);
  assert.equal(r.session, null, 'a session id that is not a string is not written');
  assert.equal(r.model, null);
  assert.equal(r.status, null);
  assert.equal(r.ms, null);
  assert.deepEqual([r.in, r.out, r.cache_read, r.cache_creation], [0, 0, 0, 0]);
  assert.deepEqual([s.in, s.out, s.cache_read, s.cache_creation], [0, 0, 0, 0], 'no usage at all is zeros, not a crash');
});

test('a ledger that cannot write never throws; it counts the error and says so once', () => {
  const dir = tmpdir();
  const blocker = path.join(dir, 'is-a-file');
  fs.writeFileSync(blocker, 'x');
  const said = [];
  const l = createRequestLedger({ dir: blocker, now: at('2026-12-11T07:30:00.000Z'), log: (m) => said.push(m) });
  assert.doesNotThrow(() => { l.record(REC); l.record(REC); });
  assert.equal(l.stats().errors, 2);
  assert.equal(l.stats().written, 0);
  assert.equal(said.length, 1, 'the error is said once, not once per request');
  l.close();
});

test('the setting: absent is on beside the config; false is off; dir and keepDays are honoured; bad values say so and use the default', () => {
  const said = [];
  const log = (m) => said.push(m);
  assert.equal(requestLedgerFrom(false, '/etc/x/teamclaude.json', log), null);
  assert.equal(requestLedgerFrom(undefined, '/etc/x/teamclaude.json', log).stats().dir, '/etc/x/teamclaude-requests');
  const d = tmpdir();
  const l = requestLedgerFrom({ dir: d, keepDays: 3 }, '/etc/x/teamclaude.json', log);
  assert.equal(l.stats().dir, d);
  assert.equal(said.length, 0, 'good settings say nothing');
  assert.equal(requestLedgerFrom({ dir: 'relative/path' }, '/etc/x/teamclaude.json', log).stats().dir, '/etc/x/teamclaude-requests');
  assert.equal(requestLedgerFrom({ keepDays: 0 }, '/etc/x/teamclaude.json', log).stats().dir, '/etc/x/teamclaude-requests');
  assert.equal(requestLedgerFrom('yes', '/etc/x/teamclaude.json', log).stats().dir, '/etc/x/teamclaude-requests', 'a typo never turns it off');
  assert.equal(said.length, 3);
  // keepDays reaches the ledger: a 3-day ledger prunes a 5-day-old file
  fs.writeFileSync(path.join(d, 'requests-2026-12-05.jsonl'), '{}\n');
  const k = createRequestLedger({ dir: d, keepDays: 3, now: at('2026-12-11T01:00:00.000Z') });
  k.record(REC); k.close();
  assert.equal(fs.existsSync(path.join(d, 'requests-2026-12-05.jsonl')), false);
});

// ── round 1 of xreview (PR 132) ─────────────────────────────────────────────────────────────────────────────
test('R1: an EXISTING directory at 0755 and an existing dated file at 0644 are tightened to 0700 / 0600', () => {
  const dir = tmpdir();
  fs.chmodSync(dir, 0o755);
  const file = path.join(dir, 'requests-2026-12-11.jsonl');
  fs.writeFileSync(file, '', { mode: 0o644 });
  fs.chmodSync(file, 0o644);
  const l = createRequestLedger({ dir, now: at('2026-12-11T07:30:00.000Z') });
  l.record(REC); l.close();
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(lines(file).length, 1);
});

test('R1: a dated name that is a SYMLINK is refused, never followed; the target is untouched', () => {
  const dir = tmpdir();
  const outside = path.join(tmpdir(), 'elsewhere.txt');
  fs.writeFileSync(outside, 'precious\n');
  fs.symlinkSync(outside, path.join(dir, 'requests-2026-12-11.jsonl'));
  const said = [];
  const l = createRequestLedger({ dir, now: at('2026-12-11T07:30:00.000Z'), log: (m) => said.push(m) });
  l.record(REC); l.close();
  assert.equal(fs.readFileSync(outside, 'utf8'), 'precious\n', 'the append followed the symlink out of the directory');
  assert.equal(l.stats().errors, 1);
  assert.equal(said.length, 1);
});

test('R1: a ledger directory that is itself a symlink is refused', () => {
  const real = tmpdir();
  const link = path.join(tmpdir(), 'link');
  fs.symlinkSync(real, link);
  const l = createRequestLedger({ dir: link, now: at('2026-12-11T07:30:00.000Z'), log: () => {} });
  l.record(REC); l.close();
  assert.equal(l.stats().errors, 1);
  assert.deepEqual(fs.readdirSync(real), []);
});

test('R1: the day file deleted (or the directory removed) after a good record is noticed and reopened the same day', () => {
  const dir = tmpdir();
  const file = path.join(dir, 'requests-2026-12-11.jsonl');
  const l = createRequestLedger({ dir, recheckMs: 0, now: at('2026-12-11T07:30:00.000Z') });
  l.record(REC);
  fs.unlinkSync(file);
  l.record({ ...REC, session: 'after-delete' });
  assert.deepEqual(lines(file).map(r => r.session), ['after-delete'], 'the record went into the unlinked inode');
  fs.rmSync(dir, { recursive: true });
  l.record({ ...REC, session: 'after-rmdir' });
  l.close();
  assert.deepEqual(lines(file).map(r => r.session), ['after-rmdir']);
  assert.equal(l.stats().errors, 0);
});

test('R1: a day stops at maxDayBytes: further records are counted as dropped and said once, nothing half-written', () => {
  const dir = tmpdir();
  const said = [];
  const l = createRequestLedger({ dir, maxDayBytes: 600, now: at('2026-12-11T07:30:00.000Z'), log: (m) => said.push(m) });
  for (let i = 0; i < 10; i++) l.record(REC);
  l.close();
  const file = path.join(dir, 'requests-2026-12-11.jsonl');
  assert.ok(fs.statSync(file).size <= 600);
  assert.equal(lines(file).length + l.stats().dropped, 10, 'every record is either written whole or counted');
  assert.ok(l.stats().dropped > 0);
  assert.equal(said.length, 1);
});

test('R1: a logger that throws neither turns a good write into an error nor escapes record()', () => {
  const dir = tmpdir();
  const blocker = path.join(dir, 'is-a-file');
  fs.writeFileSync(blocker, 'x');
  const l = createRequestLedger({ dir: blocker, now: at('2026-12-11T07:30:00.000Z'), log: () => { throw new Error('console gone'); } });
  assert.doesNotThrow(() => l.record(REC));
  assert.equal(l.stats().errors, 1);
  const ok = createRequestLedger({ dir: tmpdir(), now: at('2026-12-11T07:30:00.000Z'), log: () => { throw new Error('console gone'); } });
  assert.doesNotThrow(() => ok.record(REC));
  assert.deepEqual([ok.stats().written, ok.stats().errors], [1, 0]);
  ok.close();
});

test('R1: hostile strings (newlines, quotes, a closing brace) stay inside one JSON line', () => {
  const dir = tmpdir();
  const l = createRequestLedger({ dir, now: at('2026-12-11T07:30:00.000Z') });
  l.record({ ...REC, session: 'a"\n}{"seat":"evil', model: 'm\r\nx' });
  l.close();
  const raw = fs.readFileSync(path.join(dir, 'requests-2026-12-11.jsonl'), 'utf8');
  assert.equal(raw.split('\n').filter(Boolean).length, 1);
  assert.equal(JSON.parse(raw).session, 'a"\n}{"seat":"evil');
});

// ── round 2 ────────────────────────────────────────────────────────────────────────────────────────────────────
test('R2: a dated name that is a FIFO is refused at once, never blocks (run in a child with a timeout: a hang cannot stall the runner)', () => {
  const dir = tmpdir();
  const fifo = path.join(dir, 'requests-2026-12-11.jsonl');
  const mk = spawnSync('mkfifo', [fifo]);
  if (mk.status !== 0) return;   // no mkfifo on this host: nothing to prove here
  const mod = new URL('../src/request-ledger.js', import.meta.url).href;
  const code = `import { createRequestLedger } from ${JSON.stringify(mod)};
    const l = createRequestLedger({ dir: ${JSON.stringify(dir)}, now: () => new Date('2026-12-11T07:30:00.000Z'), log: () => {} });
    l.record({ seat: 'a' }); console.log(JSON.stringify(l.stats()));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { timeout: 5000, encoding: 'utf8' });
  assert.equal(r.error?.code, undefined, 'the ledger blocked on the FIFO (the child was killed by the timeout)');
  const st = JSON.parse(r.stdout.trim());
  assert.deepEqual([st.written, st.errors], [0, 1]);
});

test('R2: a fragment left by a failed partial write is ended on reopen; the next record is a whole line of its own', () => {
  const dir = tmpdir();
  const file = path.join(dir, 'requests-2026-12-11.jsonl');
  fs.writeFileSync(file, '{"t":"2026-12-11T07:00:00.000Z","seat":"a"}\n{"t":"2026-12-11T07:01:00.000Z","se', { mode: 0o600 });
  const l = createRequestLedger({ dir, now: at('2026-12-11T07:30:00.000Z') });
  l.record({ ...REC, session: 'after-fragment' });
  l.close();
  const raw = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  assert.equal(raw.length, 3);
  assert.equal(JSON.parse(raw[2]).session, 'after-fragment', 'the record was glued onto the fragment');
  assert.throws(() => JSON.parse(raw[1]), 'the fragment stays one unreadable line, alone');
});

test('R3: the newline that ends a fragment must be written; a zero-byte write leaves the ledger failing, not gluing', () => {
  const dir = tmpdir();
  const file = path.join(dir, 'requests-2026-12-11.jsonl');
  fs.writeFileSync(file, '{"t":"x","se', { mode: 0o600 });
  const real = fs.writeSync;
  fs.writeSync = (fd, data, ...rest) => (data === '\n' ? 0 : real(fd, data, ...rest));
  const l = createRequestLedger({ dir, now: at('2026-12-11T07:30:00.000Z'), log: () => {} });
  try {
    l.record({ ...REC, session: 'while-broken' });
  } finally {
    fs.writeSync = real;
  }
  assert.equal(fs.readFileSync(file, 'utf8'), '{"t":"x","se', 'a record was glued onto the fragment');
  assert.deepEqual([l.stats().written, l.stats().errors], [0, 1]);
  l.record({ ...REC, session: 'recovered' });
  l.close();
  const raw = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  assert.equal(JSON.parse(raw[1]).session, 'recovered');
});

// ── the proxy writes it ────────────────────────────────────────────────────────────────────────────────────────────
const listen = (s) => new Promise(r => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const START = { input_tokens: 12, cache_read_input_tokens: 4000, cache_creation_input_tokens: 300, output_tokens: 2 };

async function through({ stream = true, path: reqPath = '/v1/messages', ledger, upstreamStatus = 200, body = null, onAm = null, headers = {}, hooks = {} } = {}) {
  const upstream = http.createServer(async (req, res) => {
    for await (const c of req) void c;
    if (upstreamStatus !== 200) {
      res.writeHead(upstreamStatus, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'no' } }));
      return;
    }
    if (!stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'message', id: 'msg_1', usage: { ...START, output_tokens: 77 } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const e of [{ type: 'message_start', message: { id: 'msg_1', usage: START } }, { type: 'message_delta', usage: { output_tokens: 500 } }, { type: 'message_stop' }]) {
      res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
      await new Promise(r => setTimeout(r, 2));
    }
    res.end();
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager([{ name: 'a', type: 'apikey', apiKey: 'k-a' }], 0.98);
  onAm?.(am);
  const proxy = createProxyServer(am, { proxy: {}, upstream: `http://127.0.0.1:${upstreamPort}` }, hooks, null, null, null, { requestLedger: ledger });
  const port = await listen(proxy);
  try {
    const status = await new Promise((resolve, reject) => {
      const rq = http.request({ host: '127.0.0.1', port, path: reqPath, method: 'POST',
        headers: { 'content-type': 'application/json', 'x-claude-code-session-id': 'sess-proxy', ...headers } },
      (res) => { res.on('data', () => {}); res.on('end', () => resolve(res.statusCode)); });
      rq.on('error', reject);
      rq.end(body ?? JSON.stringify({ model: 'claude-opus-5-5', stream, messages: [] }));
    });
    await new Promise(r => setTimeout(r, 80));
    return status;
  } finally {
    proxy.close();
    upstream.close();
  }
}

// Flow c72cd862 (Sen 2026-12-16): a banked-reset RULE attempt writes a row of its own to the same day file, with
// when it began and the pool's live_seats then, so the five-hour spends can be audited against a wall.
test('RULE: a reset-rule attempt is one row with kind reset_rule, beside the request rows, every field named', () => {
  const dir = tmpdir();
  const l = createRequestLedger({ dir, now: at('2026-12-16T14:02:12.000Z') });
  l.record(REC);
  l.recordResetRule({ at: '2026-12-16T14:02:11.123Z', seat: 'claude3', rule: 'five-hour', grant: 'g-1', verdict: 'redeemed', liveSeats: 0 });
  l.close();
  const got = lines(path.join(dir, 'requests-2026-12-16.jsonl'));
  assert.equal(got.length, 2);
  assert.equal('kind' in got[0], false, 'a request row has no kind');
  assert.deepEqual(got[1], { t: '2026-12-16T14:02:12.000Z', kind: 'reset_rule', at: '2026-12-16T14:02:11.123Z',
    seat: 'claude3', rule: 'five-hour', grant: 'g-1', verdict: 'redeemed', live_seats: 0 });
});

test('RULE: odd values are null, never free text: an unknown verdict, a non-ISO time, a count that is not a whole number', () => {
  const dir = tmpdir();
  const l = createRequestLedger({ dir, now: at('2026-12-16T14:02:12.000Z') });
  l.recordResetRule({ at: 'yesterday\nnoon', seat: 7, rule: 'expiry', grant: null, verdict: 'REDEEMED (ok)', liveSeats: 1.5 });
  l.recordResetRule({ at: '2026-12-16T14:02:11.123Z', seat: 'jp', rule: 'expiry', verdict: 'failed', liveSeats: -1 });
  for (const verdict of ['no_verdict', 'not_redeemed']) l.recordResetRule({ verdict, liveSeats: 3 });
  l.close();
  const got = lines(path.join(dir, 'requests-2026-12-16.jsonl'));
  assert.deepEqual(got[0], { t: '2026-12-16T14:02:12.000Z', kind: 'reset_rule', at: null, seat: null, rule: 'expiry', grant: null, verdict: null, live_seats: null });
  assert.equal(got[1].verdict, 'failed');
  assert.equal(got[1].live_seats, null);
  assert.deepEqual(got.slice(2).map(r => [r.verdict, r.live_seats]), [['no_verdict', 3], ['not_redeemed', 3]]);
});

test('RULE: a reset-rule row or a malformed record never throws into its caller; it is counted as an error', () => {
  const dir = tmpdir();
  const l = createRequestLedger({ dir, log: () => {} });
  assert.doesNotThrow(() => l.record(/** @type {any} */ (null)));
  assert.doesNotThrow(() => l.recordResetRule(/** @type {any} */ (null)));
  assert.equal(l.stats().errors, 2);
  l.close();
});

test('PROXY: a streaming turn writes one record with the seat, session, model, status and the merged usage', async () => {
  const dir = tmpdir();
  const ledger = createRequestLedger({ dir });
  assert.equal(await through({ ledger }), 200);
  ledger.close();
  const files = fs.readdirSync(dir);
  assert.equal(files.length, 1, 'no ledger file was written, so this proves nothing');
  const got = lines(path.join(dir, files[0]));
  assert.equal(got.length, 1, 'a turn is one record');
  const r = got[0];
  assert.equal(r.seat, 'a');
  assert.equal(r.session, 'sess-proxy');
  assert.equal(r.model, 'claude-opus-5-5');
  assert.equal(r.status, 200);
  assert.equal(r.client, null, 'loopback with no key is unattributed');
  assert.equal(r.method, 'POST');
  assert.equal(r.route, '/v1/messages', 'the record names the route it served (row 6addc194: no-model 200s are told apart by it)');
  assert.deepEqual([r.in, r.out, r.cache_read, r.cache_creation], [12, 500, 4000, 300],
    'the record must carry the MERGED message usage: input and cache from message_start, output from message_delta');
  assert.ok(Number.isInteger(r.ms) && r.ms >= 0, 'the duration is a whole number of ms');
  assert.ok(!Number.isNaN(Date.parse(r.t)));
});

test('PATH: a request that is not a completion is told apart by its path; the query string never reaches the ledger', async () => {
  const dir = tmpdir();
  const ledger = createRequestLedger({ dir });
  assert.equal(await through({ ledger, stream: false, path: '/v1/messages/count_tokens?beta=true&probe=LEDGERQUERY01' }), 200);
  ledger.close();
  const files = fs.readdirSync(dir);
  assert.equal(files.length, 1, 'no ledger file was written, so this proves nothing');
  const raw = fs.readFileSync(path.join(dir, files[0]), 'utf8');
  const r = JSON.parse(raw.trim());
  assert.equal(r.route, '/v1/messages/count_tokens');
  assert.ok(!raw.includes('LEDGERQUERY01'), 'a query string can carry anything; the ledger keeps the path only');
});

test('ROUTE: through the proxy, an encoded query, a token segment and an encoded line break stay out of the ledger', async () => {
  for (const reqPath of ['/v1/messages%3Fapi_key%3DLEDGERSECRET03', '/v1/messages/LEDGERSECRET04', '/v1/messages%0A%22status%22%3A500%2C%22x%22%3A%22LEDGERSECRET05',
    '/v1/messages%0D%0A%22status%22%3A500%2C%22x%22%3A%22LEDGERSECRET06', '/v1/messages%0DLEDGERSECRET07']) {
    const dir = tmpdir();
    const ledger = createRequestLedger({ dir });
    await through({ ledger, stream: false, path: reqPath });
    ledger.close();
    const files = fs.readdirSync(dir);
    assert.equal(files.length, 1, `${reqPath}: no ledger file was written, so this proves nothing`);
    const raw = fs.readFileSync(path.join(dir, files[0]), 'utf8');
    assert.equal(raw.split('\n').filter(Boolean).length, 1, `${reqPath}: exactly one physical record`);
    assert.ok(raw.endsWith('\n') && raw.indexOf('\n') === raw.length - 1, `${reqPath}: one terminating newline`);
    assert.ok(!raw.includes('\r'), `${reqPath}: no CR in the file`);
    const r = JSON.parse(raw.trim());
    assert.ok(!/LEDGERSECRET0[34567]/.test(raw), `${reqPath}: the ledger holds no path text (${r.route})`);
    assert.match(r.route, /^\/v1\/(messages\/)?:x$/);
    assert.ok(!('x' in r));
  }
});

test('PROXY: a buffered (non-streaming) answer writes its usage too', async () => {
  const dir = tmpdir();
  const ledger = createRequestLedger({ dir });
  assert.equal(await through({ ledger, stream: false }), 200);
  ledger.close();
  const [r] = lines(path.join(dir, fs.readdirSync(dir)[0]));
  assert.deepEqual([r.in, r.out, r.cache_read, r.cache_creation], [12, 77, 4000, 300]);
});

test('PROXY: an upstream error is recorded with its status and no tokens (a wall is visible on the ledger)', async () => {
  const dir = tmpdir();
  const ledger = createRequestLedger({ dir });
  assert.equal(await through({ ledger, upstreamStatus: 400 }), 400);
  ledger.close();
  const [r] = lines(path.join(dir, fs.readdirSync(dir)[0]));
  assert.equal(r.status, 400);
  assert.deepEqual([r.in, r.out, r.cache_read, r.cache_creation], [0, 0, 0, 0]);
});

test('PROXY: the telemetry event log (hidden from the activity feed) writes no record', async () => {
  const dir = tmpdir();
  const ledger = createRequestLedger({ dir });
  await through({ ledger, path: '/api/event_logging/batch', body: '{"events":[]}' });
  ledger.close();
  const files = fs.readdirSync(dir);
  assert.equal(files.length ? lines(path.join(dir, files[0])).length : 0, 0);
});

test('PROXY: a ledger whose record throws costs the request nothing', async () => {
  const ledger = { record() { throw new Error('disk on fire'); }, close() {}, stats() { return {}; } };
  const ended = [];
  assert.equal(await through({ ledger, hooks: { onRequestEnd: (id, info) => ended.push(info.status) } }), 200);
  // the response has already ended when the ledger runs, so the status alone cannot show a throw escaping: the
  // activity hook that runs AFTER the ledger must still have closed the request, once, with its real status
  assert.deepEqual(ended, [200], 'a throwing ledger skipped (or doubled) the activity hook');
});

test('PROXY: no ledger given (embedders, every older test): requests are served as before', async () => {
  assert.equal(await through({ ledger: null }), 200);
});

test('R1: the ledger totals equal what recordTokenUsage booked, for a stream and a buffered answer (every booking site feeds it)', async () => {
  for (const stream of [true, false]) {
    const dir = tmpdir();
    const ledger = createRequestLedger({ dir });
    const booked = { in: 0, out: 0, cache_read: 0, cache_creation: 0 };
    await through({ ledger, stream, onAm: (am) => {
      const orig = am.recordTokenUsage.bind(am);
      am.recordTokenUsage = (i, s, m, u) => { booked.in += u.input_tokens || 0; booked.out += u.output_tokens || 0;
        booked.cache_read += u.cache_read_input_tokens || 0; booked.cache_creation += u.cache_creation_input_tokens || 0; return orig(i, s, m, u); };
    } });
    ledger.close();
    const [r] = lines(path.join(dir, fs.readdirSync(dir)[0]));
    assert.ok(booked.in > 0, 'nothing was booked, so this proves nothing');
    assert.deepEqual({ in: r.in, out: r.out, cache_read: r.cache_read, cache_creation: r.cache_creation }, booked, `stream=${stream}`);
  }
});

test('R1: PRIVACY: the prompt text and the client\'s credentials never reach the ledger file', async () => {
  const dir = tmpdir();
  const ledger = createRequestLedger({ dir });
  const prompt = 'PROMPT-TEXT-7d1f the secret plan';
  await through({ ledger, headers: { authorization: 'Bearer sk-ant-LEDGERTESTKEY0001', 'x-api-key': 'sk-ant-LEDGERTESTKEY0002' },
    body: JSON.stringify({ model: 'claude-opus-5-5', stream: true, messages: [{ role: 'user', content: prompt }] }) });
  ledger.close();
  const raw = fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf8');
  assert.equal(raw.split('\n').filter(Boolean).length, 1, 'no record was written, so this proves nothing');
  for (const needle of ['PROMPT-TEXT-7d1f', 'LEDGERTESTKEY', 'Bearer', 'secret plan']) assert.ok(!raw.includes(needle), `${needle} reached the ledger`);
});
