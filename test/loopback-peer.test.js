// Security scan 12-11 F15: a key-less loopback caller is the operator only when the kernel says its end of the
// connection belongs to this user (or root). Any local account can reach 127.0.0.1; on the VM there are two.
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { addressKey, decodeProcAddress, loopbackPeerIsUs, loopbackPeerUid, loopbackPeerUids, readCapped, readCappedAsync, readTablesAsync, createPeerJudge, SEARCH_SHARE, encodeProcAddress, loopbackLookupCount, loopbackPendingCount, loopbackJudgeStats, MAX_TABLE_BYTES } from '../src/loopback-peer.js';
import { allowLoopbackForward } from '../src/forward-target.js';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { loopbackSocket } from './helpers/loopback-socket.js';

test('F15: addresses as /proc/net/tcp writes them decode to the form a socket reports', () => {
  assert.equal(decodeProcAddress('0100007F', 'LE'), addressKey('127.0.0.1'));
  assert.equal(decodeProcAddress('7F000001', 'BE'), addressKey('127.0.0.1'));
  assert.equal(decodeProcAddress('0200007F', 'LE'), addressKey('127.0.0.2'));
  assert.equal(decodeProcAddress('00000000000000000000000001000000', 'LE'), addressKey('::1'));
  assert.equal(decodeProcAddress('00000000000000000000000000000001', 'BE'), addressKey('::1'));
  assert.equal(decodeProcAddress('0000000000000000FFFF00000100007F', 'LE'), addressKey('::ffff:127.0.0.1'));
  assert.equal(addressKey('::ffff:127.0.0.1'), addressKey('127.0.0.1'), 'IPv4 and its mapped form compare equal');
  for (const bad of ['', 'XYZ', '0100007', '0100007F00']) assert.equal(decodeProcAddress(bad, 'LE'), null, bad);
});

// Both ends of a loopback connection are listed: the server's (local :3456) and the client's (remote :3456). The
// client's is the one whose local side is our remote; the server's row is given another uid so a wrong match shows.
const TCP = [
  '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
  '   0: 0100007F:0D80 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1001        0 1 1 0000000000000000 100 0 0 10 0',
  '   1: 0100007F:0D80 0100007F:A001 01 00000000:00000000 00:00000000 00000000  1001        0 2 1 0000000000000000 20 4 30 10 -1',
  '   2: 0100007F:A001 0100007F:0D80 01 00000000:00000000 00:00000000 00000000  1000        0 3 1 0000000000000000 20 4 30 10 -1',
].join('\n');
const TCP6 = [
  '  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
  '   0: 0000000000000000FFFF00000100007F:A002 0000000000000000FFFF00000100007F:0D80 01 00000000:00000000 00:00000000 00000000     0        0 4 1',
].join('\n');
const read = (p) => ({ '/proc/net/tcp': TCP, '/proc/net/tcp6': TCP6 })[p];

test('F15: the uid read is the client end\'s, matched on both addresses and both ports', () => {
  const ours = { localAddress: '127.0.0.1', localPort: 0x0d80 };
  assert.equal(loopbackPeerUid({ ...ours, remoteAddress: '127.0.0.1', remotePort: 0xa001 }, { read, endian: 'LE' }), 1000);
  assert.equal(loopbackPeerUid({ localAddress: '::ffff:127.0.0.1', localPort: 0x0d80, remoteAddress: '::ffff:127.0.0.1', remotePort: 0xa002 }, { read, endian: 'LE' }), 0);
  assert.equal(loopbackPeerUid({ ...ours, remoteAddress: '127.0.0.1', remotePort: 0xa003 }, { read, endian: 'LE' }), null, 'no such connection');
  assert.equal(loopbackPeerUid({ ...ours, remoteAddress: '127.0.0.2', remotePort: 0xa001 }, { read, endian: 'LE' }), null, 'another address');
  assert.equal(loopbackPeerUid({ remoteAddress: '127.0.0.1' }, { read, endian: 'LE' }), null, 'no ports: nothing to match');
  assert.equal(loopbackPeerUid({ ...ours, remoteAddress: '127.0.0.1', remotePort: 0xa001 }, { read: () => { throw new Error('EACCES'); }, endian: 'LE' }), null);
});

test('F15 r1: a closing, orphaned or TIME_WAIT end is never read as root\'s', () => {
  const ours = { localAddress: '127.0.0.1', localPort: 0x0d80, remoteAddress: '127.0.0.1', remotePort: 0xa001 };
  const row = (st, uid, inode) => `   2: 0100007F:A001 0100007F:0D80 ${st} 00000000:00000000 00:00000000 00000000 ${uid}        0 ${inode} 1`;
  const head = TCP.split('\n')[0];
  const at = (st, uid, inode) => loopbackPeerUid(ours, { read: (q) => (q === '/proc/net/tcp' ? `${head}\n${row(st, uid, inode)}` : null), endian: 'LE' });
  assert.equal(at('01', 1000, 77), 1000, 'established and held open: its owner');
  assert.equal(at('01', 0, 77), 0, 'root\'s own live socket stays root\'s');
  assert.equal(at('06', 0, 0), null, 'TIME_WAIT');
  assert.equal(at('05', 0, 0), null, 'FIN_WAIT2, orphaned: the client sent and closed');
  assert.equal(at('04', 1000, 77), null, 'FIN_WAIT1');
  assert.equal(at('01', 0, 0), null, 'established but held by no process');
  assert.equal(loopbackPeerUid(ours, { read: () => null, endian: 'LE' }), null, 'a table past the cap: cannot tell');
});

test('F15 r1: table reads are capped in size, on the thread pool too', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tc-f15-'));
  try {
    writeFileSync(join(dir, 'small'), 'x'.repeat(100));
    writeFileSync(join(dir, 'big'), 'x'.repeat(101));
    assert.equal(readCapped(join(dir, 'small'), 100), 'x'.repeat(100));
    assert.equal(readCapped(join(dir, 'big'), 100), null);
    assert.equal(String(await readCappedAsync(join(dir, 'small'), 100)), 'x'.repeat(100));
    assert.equal(await readCappedAsync(join(dir, 'big'), 100), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  if (existsSync('/proc/net/tcp')) assert.match(String(await readCappedAsync('/proc/net/tcp')), /local_address/, 'a /proc file, whose size reads as 0');
});

/** A stand-in for our end of connection n (remote port 0xA000 + n), and the table row its client end would have. */
const end = (n) => ({ localAddress: '127.0.0.1', localPort: 0x0d80, remoteAddress: '127.0.0.1', remotePort: 0xa000 + n });
const rowFor = (n, uid, st = '01', inode = 77) => `  ${n}: 0100007F:${(0xa000 + n).toString(16).toUpperCase()} 0100007F:0D80 ${st} 00000000:00000000 00:00000000 00000000 ${uid}        0 ${inode} 1`;
const table = (rows) => `${TCP.split('\n')[0]}\n${rows.join('\n')}\n`;

test('F15 r3: the tables are read on the thread pool: the event loop turns while a read is in flight', { skip: !existsSync('/proc/net/tcp') }, async () => {
  let turned = false;
  setImmediate(() => { turned = true; });
  const tables = await readTablesAsync();
  assert.equal(turned, true, 'a read done on the loop would have finished before the loop turned');
  assert.match(String(tables['/proc/net/tcp']), /local_address/);
});

test('F15 r3: many connections are judged by one pass over each table, and nothing is answered before it', async () => {
  let reads = 0;
  const rows = [];
  for (let n = 1; n <= 50; n++) rows.push(rowFor(n, n % 2 ? 1000 : 1001));
  const judge = createPeerJudge({ uid: 1000, canTell: () => true, endian: 'LE', readTables: async () => { reads++; return { '/proc/net/tcp': table(rows), '/proc/net/tcp6': null }; } });
  const socks = rows.map((_, i) => end(i + 1));
  assert.equal(judge.isUs(socks[0]), false, 'not settled yet: not us');
  await Promise.all(socks.map(x => judge.settle(x)));
  assert.equal(reads, 1, 'one read for all fifty');
  assert.equal(judge.stats.passes, 1);
  for (let n = 1; n <= 50; n++) assert.equal(judge.isUs(socks[n - 1]), n % 2 === 1, `connection ${n}`);
  assert.equal(judge.settle(socks[0]), null, 'judged: nothing more to ask');
  assert.equal(judge.settle(socks[1]), null, 'another user\'s is judged too');
  // The batch matcher answers each socket alone as it does in a batch.
  const alone = loopbackPeerUids([end(3)], { read: (q) => (q === '/proc/net/tcp' ? table(rows) : null), endian: 'LE' });
  assert.equal(alone.get(end(3)), undefined, 'keyed by the object');
  assert.equal(loopbackPeerUid(end(3), { read: (q) => (q === '/proc/net/tcp' ? table(rows) : null), endian: 'LE' }), 1000);
});

test('F15 r3: passes are paced to keep the search within its share of the loop; callers wait, nobody is refused', async () => {
  let clock = 0;
  const judge = createPeerJudge({
    uid: 1000, canTell: () => true, endian: 'LE', minGapMs: 5,
    // Every reading of the clock moves it 10 ms on: the search between two readings "takes" 10 ms.
    now: () => (clock += 10),
    readTables: async () => ({ '/proc/net/tcp': table([rowFor(1, 1000), rowFor(2, 1000)]) }),
  });
  const [one, two] = [end(1), end(2)];
  await judge.settle(one);
  const t0 = performance.now();
  await judge.settle(two);
  const waited = performance.now() - t0;
  // Each pass reads the clock around taking the batch and around the rest of its loop work: 20 ms in all, which buys
  // 20 * (1 / share - 1) ms of rest before the next pass.
  const rest = 20 * (1 / SEARCH_SHARE - 1);
  assert.ok(waited >= rest - 60, `waited ${waited.toFixed(0)} ms; the pace asks about ${rest}`);
  assert.equal(judge.isUs(two), true, 'answered after the wait, not refused');
});

test('F15 r4: a connection that closes while it waits leaves the queue at once, and is never judged', { timeout: 30_000 }, async () => {
  let open;
  const held = new Promise(r => { open = r; });
  let reads = 0;
  // The read is held far past anything this test waits, so only a close can answer the waiters.
  const judge = createPeerJudge({ uid: process.getuid?.() ?? 1000, canTell: () => true, readTimeoutMs: 60_000, readTables: async () => { reads++; await held; return {}; } });
  const srv = net.createServer();
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const accepted = [];
  srv.on('connection', x => accepted.push(x));
  const clients = [];
  try {
  for (let i = 0; i < 200; i++) clients.push(await new Promise(r => { const c = net.connect(srv.address().port, '127.0.0.1', () => r(c)); }));
  while (accepted.length < 200) await new Promise(r => setImmediate(r));
  const waits = accepted.map(x => judge.settle(x));
  assert.equal(judge.pending(), 200);
  // The pass has taken them and its read is in flight (held): from here only a close can answer them.
  while (reads === 0) await new Promise(r => setImmediate(r));
  // Churn: every one of them goes away while the read is still held.
  const t0 = performance.now();
  for (const x of accepted) x.resetAndDestroy();
  for (const c of clients) c.resetAndDestroy();
  await Promise.all(waits);
  assert.ok(performance.now() - t0 < 1000, 'answered by their close, not by the read');
  assert.equal(judge.pending(), 0, 'nothing left queued while the read is still held');
  assert.equal(judge.settle(accepted[0]), null, 'a destroyed connection is not queued');
  open();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(judge.stats.judged, 0, 'none of them judged');
  assert.ok(reads <= 1);
  } finally {
    open();
    for (const x of accepted) x.destroy();
    for (const c of clients) c.destroy();
    srv.close();
  }
});

test('F15 r5: a connection destroyed before its pass, its close not yet seen, is answered by the pass and never judged', async () => {
  let reads = 0;
  const judge = createPeerJudge({ uid: 1000, canTell: () => true, endian: 'LE', minGapMs: 0,
    readTables: async () => { reads++; return { '/proc/net/tcp': table([rowFor(1, 1000), rowFor(2, 1000)]) }; } });
  // Emitters that never emit 'close': only the pass can let them go.
  const gone = Object.assign(new EventEmitter(), end(1), { destroyed: false });
  const live = Object.assign(new EventEmitter(), end(2), { destroyed: false });
  const waits = [judge.settle(gone), judge.settle(live)];
  gone.destroyed = true;
  const answered = await Promise.race([Promise.all(waits).then(() => true), new Promise(r => setTimeout(() => r(false), 2000))]);
  assert.ok(answered, 'both waiters answered by the pass');
  assert.equal(judge.pending(), 0, 'the destroyed one is not left queued');
  assert.equal(judge.isUs(gone), false, 'and is not judged');
  assert.equal(judge.isUs(live), true);
  assert.equal(judge.stats.judged, 1);
  assert.equal(reads, 1, 'one read for the pair');
});

test('F15 r4: a read that stalls is given up after its timeout, its waiters answered "not us"; the next read works', { timeout: 10_000 }, async () => {
  let stall = true;
  const judge = createPeerJudge({ uid: 1000, canTell: () => true, endian: 'LE', readTimeoutMs: 50, minGapMs: 0,
    readTables: () => (stall ? new Promise(() => {}) : Promise.resolve({ '/proc/net/tcp': table([rowFor(1, 1000)]) })) });
  const one = end(1);
  const t0 = performance.now();
  await judge.settle(one);
  assert.ok(performance.now() - t0 < 2000);
  assert.equal(judge.isUs(one), false);
  stall = false;
  await judge.settle(one);
  assert.equal(judge.isUs(one), true);
});

test('F15 r5: a pass looks at no more of the queue than its batch, however much is held open behind it', async () => {
  let looks = 0;
  /** A connection that counts every look at whether it is destroyed, and can be closed. */
  const counted = (n) => {
    const o = Object.assign(new EventEmitter(), end(n));
    Object.defineProperty(o, 'destroyed', { get() { looks++; return false; } });
    return o;
  };
  const rows = [];
  for (let n = 1; n <= 1000; n++) rows.push(rowFor(n, 1000));
  const judge = createPeerJudge({ uid: 1000, canTell: () => true, endian: 'LE', batchMax: 10, minGapMs: 200,
    readTables: async () => ({ '/proc/net/tcp': table(rows) }) });
  const socks = rows.map((_, i) => counted(i + 1));
  const waits = socks.map(x => judge.settle(x));
  looks = 0;
  // The first pass runs at once; the gap keeps the second away while this looks.
  await waits[9];
  assert.ok(looks <= 10, `the first pass looked at ${looks} connections`);
  assert.equal(judge.pending(), 990, 'the rest still wait, untouched');
  assert.ok(socks.slice(0, 10).every(x => judge.isUs(x)));
  // The backlog goes away: each close answers its waiter and leaves the queue.
  for (const x of socks.slice(10)) x.emit('close');
  await Promise.all(waits);
  assert.equal(judge.pending(), 0);
});

test('F15 r4: one pass judges at most its batch; the rest are judged by the next', async () => {
  let reads = 0;
  const rows = [];
  for (let n = 1; n <= 25; n++) rows.push(rowFor(n, 1000));
  const judge = createPeerJudge({ uid: 1000, canTell: () => true, endian: 'LE', batchMax: 10, minGapMs: 0, readTables: async () => { reads++; return { '/proc/net/tcp': table(rows) }; } });
  const socks = rows.map((_, i) => end(i + 1));
  await Promise.all(socks.map(x => judge.settle(x)));
  assert.equal(reads, 3);
  assert.ok(socks.every(x => judge.isUs(x)));
});

test('F15 r3: a read that fails answers "not us" and is not kept; a blind platform keeps the address', async () => {
  let fail = true;
  const judge = createPeerJudge({ uid: 1000, canTell: () => true, endian: 'LE', minGapMs: 0, readTables: async () => { if (fail) throw new Error('EMFILE'); return { '/proc/net/tcp': table([rowFor(1, 1000)]) }; } });
  const one = end(1);
  await judge.settle(one);
  assert.equal(judge.isUs(one), false);
  fail = false;
  const again = judge.settle(one);
  assert.ok(again, 'not kept: asked again');
  await again;
  assert.equal(judge.isUs(one), true);
  const blind = createPeerJudge({ uid: 1000, canTell: () => false });
  assert.equal(blind.settle(end(1)), null);
  assert.equal(blind.isUs(end(1)), true, 'no /proc/net/tcp: the address alone, as documented');
});
test('F15: the exemption is this user\'s and root\'s; an unknown end is refused; a platform that cannot tell keeps the address', async () => {
  const verdict = async (owner, row = owner === null ? [] : [rowFor(1, owner)]) => {
    const judge = createPeerJudge({ uid: 1000, canTell: () => true, endian: 'LE', readTables: async () => ({ '/proc/net/tcp': table(row) }) });
    const one = end(1);
    await judge.settle(one);
    return judge.isUs(one);
  };
  assert.equal(await verdict(1000), true);
  assert.equal(await verdict(0), true, 'root can read the config and its key anyway');
  assert.equal(await verdict(1001), false);
  assert.equal(await verdict(null), false, 'not found: refused');
  assert.equal(await verdict(0, [rowFor(1, 0, '06', 0)]), false, 'a TIME_WAIT row is not root\'s');
  // One lookup per connection.
  let reads = 0;
  const judge = createPeerJudge({ uid: 1000, canTell: () => true, endian: 'LE', readTables: async () => { reads++; return { '/proc/net/tcp': table([rowFor(1, 1000)]) }; } });
  const one = end(1);
  await judge.settle(one);
  assert.equal(judge.settle(one), null);
  assert.equal(reads, 1);
});
test('F15: on this machine the kernel names this process as the other end, on each loopback form', { skip: !existsSync('/proc/net/tcp') }, async () => {
  for (const [dial, bind] of [['127.0.0.1', '127.0.0.1'], ['::1', '::1'], ['127.0.0.1', '::']]) {
    const s = await loopbackSocket(dial, bind);
    try {
      assert.equal(loopbackPeerUid(s), process.getuid(), `${dial} -> ${bind}`);
      assert.equal(loopbackPeerIsUs(s), true);
    } finally { s.done(); }
  }
});

const listen = (s) => new Promise(r => s.listen(0, '127.0.0.1', () => r(s.address().port)));

const BODY = '{"model":"claude-opus-5","max_tokens":8,"messages":[{"role":"user","content":"hi"}]}';

/** Run `script` under node as another local account; resolves with its stdout, or null when it failed. */
function runAs(user, script) {
  return new Promise(resolve => {
    execFile('sudo', ['-n', '-u', user, process.execPath, '-e', script], { timeout: 15_000 }, (err, stdout) => resolve(err ? null : stdout.trim()));
  });
}

/** Whether this machine lets the test run node as `user` (passwordless sudo), and that user really is `uid`. */
async function canRunAs(user, uid) {
  if (!existsSync('/proc/net/tcp') || process.getuid?.() === uid) return false;
  return (await runAs(user, 'process.stdout.write(String(process.getuid()))')) === String(uid);
}

/** A key-less POST /v1/messages from another local account (nobody); its status, or null. */
function asNobody(port) {
  return runAs('nobody', `const r=require('http').request({host:'127.0.0.1',port:${port},path:'/v1/messages',method:'POST',headers:{'content-type':'application/json'}},s=>{console.log(s.statusCode);s.resume()});r.on('error',e=>{console.log('ERR',e.code)});r.end(${JSON.stringify(BODY)})`);
}
const canRunAsNobody = () => canRunAs('nobody', 65534);

test('F15: another local account gets 401 from loopback with no key; this user is still served; no credential spent for them', { timeout: 40_000 }, async (t) => {
  if (!await canRunAsNobody()) { t.skip('cannot run a process as another user here (sudo -n -u nobody)'); return; }
  const seen = [];
  const upstream = http.createServer(async (req, res) => {
    for await (const c of req) void c;
    seen.push(req.headers['x-api-key'] ?? null);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'message', content: [], usage: { input_tokens: 1, output_tokens: 1 } }));
  });
  const up = await listen(upstream);
  const am = new AccountManager([{ name: 'pooled', type: 'api_key', apiKey: 'sk-POOLED-SECRET' }], 0.98);
  const proxy = createProxyServer(am, { proxy: { apiKey: 'the-operator-key', host: '127.0.0.1' }, upstream: `http://127.0.0.1:${up}` });
  const port = await listen(proxy);
  try {
    assert.equal(await asNobody(port), '401', 'nobody, key-less from 127.0.0.1');
    assert.deepEqual(seen, [], 'the pooled credential never left for them');
    const ours = await new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port, path: '/v1/messages', method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => { res.resume(); resolve(res.statusCode); });
      r.on('error', reject);
      r.end(JSON.stringify({ model: 'claude-opus-5', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }));
    });
    assert.equal(ours, 200, 'this user, key-less from 127.0.0.1');
    assert.deepEqual(seen, ['sk-POOLED-SECRET']);
  } finally {
    proxy.close(); upstream.close();
  }
});

/** A proxy with one pooled account and an upstream that records the credential it was handed. */
async function pooledProxy() {
  const seen = [];
  const upstream = http.createServer(async (req, res) => {
    for await (const c of req) void c;
    seen.push(req.headers['x-api-key'] ?? null);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'message', content: [], usage: { input_tokens: 1, output_tokens: 1 } }));
  });
  const up = await listen(upstream);
  const am = new AccountManager([{ name: 'pooled', type: 'api_key', apiKey: 'sk-POOLED-SECRET' }], 0.98);
  const proxy = createProxyServer(am, { proxy: { apiKey: 'the-operator-key', host: '127.0.0.1' }, upstream: `http://127.0.0.1:${up}` });
  const port = await listen(proxy);
  // A WebSocket handshake is answered 101 and then echoed, so a test can see one pass through the proxy.
  upstream.on('upgrade', (req, socket) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    socket.on('data', d => socket.write(d));
  });
  return { seen, port, proxy, close: () => { proxy.close(); upstream.close(); } };
}

test('F15 r1: another account that sends its request and exits before the proxy reads it is not taken for root', { timeout: 40_000 }, async (t) => {
  if (!await canRunAsNobody()) { t.skip('cannot run a process as another user here (sudo -n -u nobody)'); return; }
  const p = await pooledProxy();
  // Hold every new connection unread until the client process is gone: its end is then orphaned (inode 0, listed
  // under uid 0) when the gate looks it up.
  const held = [];
  p.proxy.prependListener('connection', (s) => { s.pause(); held.push(s); });
  try {
    const request = `POST /v1/messages HTTP/1.1\r\nHost: 127.0.0.1:${p.port}\r\nContent-Type: application/json\r\nContent-Length: ${BODY.length}\r\n\r\n${BODY}`;
    const out = await runAs('nobody', `const s=require('net').connect(${p.port},'127.0.0.1',()=>{s.write(${JSON.stringify(request)},()=>{console.log('sent');process.exit(0)})})`);
    assert.equal(out, 'sent');
    assert.equal(held.length, 1);
    held[0].resume();
    await new Promise(r => setTimeout(r, 500));
    assert.deepEqual(p.seen, [], 'the pooled credential never left for a closed connection');
  } finally { p.close(); }
});

test('F15 r1: root, key-less from loopback, is still served', { timeout: 40_000 }, async (t) => {
  if (!await canRunAs('root', 0)) { t.skip('cannot run a process as root here (sudo -n -u root)'); return; }
  const p = await pooledProxy();
  try {
    const status = await runAs('root', `const r=require('http').request({host:'127.0.0.1',port:${p.port},path:'/v1/messages',method:'POST',headers:{'content-type':'application/json'}},s=>{console.log(s.statusCode);s.resume()});r.on('error',e=>{console.log('ERR',e.code)});r.end(${JSON.stringify(BODY)})`);
    assert.equal(status, '200');
    assert.deepEqual(p.seen, ['sk-POOLED-SECRET']);
  } finally { p.close(); }
});

test('F15 r1: an address encodes to the /proc form it decodes from', () => {
  for (const endian of ['LE', 'BE']) {
    for (const a of ['127.0.0.1', '127.0.0.2', '::1', '::ffff:127.0.0.1', 'fe80::1:2']) {
      const e = encodeProcAddress(addressKey(a), endian);
      assert.equal(decodeProcAddress(e.v6, endian), addressKey(a), `${a} ${endian} v6`);
      if (e.v4) assert.equal(decodeProcAddress(e.v4, endian), addressKey(a), `${a} ${endian} v4`);
    }
  }
  assert.equal(encodeProcAddress(addressKey('127.0.0.1'), 'LE').v4, '0100007F');
  assert.equal(encodeProcAddress(addressKey('::1'), 'LE').v4, null);
});

test('F15 r1: a table filled to the cap is searched quickly; one past it is not read at all', () => {
  const ours = { localAddress: '127.0.0.1', localPort: 0x0d80, remoteAddress: '127.0.0.1', remotePort: 0xa001 };
  const head = TCP.split('\n')[0];
  const filler = '   9: 0100007F:B000 0100007F:0D80 01 00000000:00000000 00:00000000 00000000  1001        0 9 1 0000000000000000 20 4 30 10 -1\n';
  const ourRow = '   2: 0100007F:A001 0100007F:0D80 01 00000000:00000000 00:00000000 00000000  1000        0 3 1\n';
  const body = filler.repeat(Math.floor((MAX_TABLE_BYTES - head.length - ourRow.length - 2) / filler.length));
  const full = `${head}\n${body}${ourRow}`;
  assert.ok(full.length <= MAX_TABLE_BYTES && full.length > MAX_TABLE_BYTES - filler.length * 2);
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < 20; i++) assert.equal(loopbackPeerUid(ours, { read: (q) => (q === '/proc/net/tcp' ? full : ''), endian: 'LE' }), 1000);
  const msEach = Number(process.hrtime.bigint() - t0) / 1e6 / 20;
  assert.ok(msEach < 25, `a full table took ${msEach.toFixed(1)} ms`);
});

test('F15 r1: a caller with the key never makes the proxy read the socket table', { skip: !existsSync('/proc/net/tcp'), timeout: 20_000 }, async () => {
  const p = await pooledProxy();
  try {
    const before = loopbackLookupCount();
    for (let i = 0; i < 5; i++) {
      const status = await new Promise((resolve, reject) => {
        const r = http.request({ host: '127.0.0.1', port: p.port, path: '/v1/messages', method: 'POST', agent: false, headers: { 'content-type': 'application/json', 'x-api-key': 'the-operator-key' } }, (res) => { res.resume(); resolve(res.statusCode); });
        r.on('error', reject);
        r.end(BODY);
      });
      assert.equal(status, 200);
    }
    assert.equal(loopbackLookupCount(), before, 'no lookup for keyed requests');
    // Positive control: a key-less one from here does look.
    await new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port: p.port, path: '/v1/messages', method: 'POST', agent: false, headers: { 'content-type': 'application/json' } }, (res) => { res.resume(); resolve(res.statusCode); });
      r.on('error', reject);
      r.end(BODY);
    });
    assert.equal(loopbackLookupCount(), before + 1);
  } finally { p.close(); }
});

test('F15 r3: with the real table filled by many connections, a burst of fresh key-less callers is all served and the loop stays free', { skip: !existsSync('/proc/net/tcp'), timeout: 90_000 }, async (t) => {
  // CI on r2 (a budget of blocking time that refused once spent): a busy machine refused the user's own clients.
  // Fill the table: 1,000 loopback connections (2,000 rows). They are reset, not closed, at the end: a close leaves a
  // TIME_WAIT row per connection for a minute, and runs back to back would push the table past MAX_TABLE_BYTES.
  if (readCapped('/proc/net/tcp') === null) { t.skip('this machine\'s table is already past MAX_TABLE_BYTES'); return; }
  const srv = net.createServer(() => {});
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const accepted = [];
  srv.on('connection', x => accepted.push(x));
  const clients = [];
  const p = await pooledProxy();
  const lag = monitorEventLoopDelay({ resolution: 5 });
  try {
    for (let i = 0; i < 1000; i++) {
      try {
        clients.push(await new Promise((res, rej) => { const c = net.connect(srv.address().port, '127.0.0.1', () => res(c)); c.on('error', rej); }));
      } catch (e) { if (e.code === 'EMFILE' || e.code === 'ENFILE') break; throw e; }
    }
    if (clients.length < 500) { t.skip(`only ${clients.length} connections fit under this descriptor limit`); return; }
    const before = loopbackLookupCount();
    lag.enable();
    // 120 key-less requests, each on a fresh connection, all at once.
    const statuses = await Promise.all(Array.from({ length: 120 }, () => new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port: p.port, path: '/v1/messages', method: 'POST', agent: false, headers: { 'content-type': 'application/json' } }, (res) => { res.resume(); resolve(res.statusCode); });
      r.on('error', reject);
      r.end(BODY);
    })));
    lag.disable();
    assert.deepEqual([...new Set(statuses)], [200], 'every one of this user\'s callers served');
    assert.equal(loopbackLookupCount() - before, 120, 'each judged once');
    const worst = lag.max / 1e6;
    assert.ok(worst < 250, `the loop stalled ${worst.toFixed(0)} ms at worst`);
  } finally {
    lag.disable();
    for (const c of clients) c.resetAndDestroy();
    for (const a of accepted) a.resetAndDestroy();
    srv.close();
    p.close();
  }
});

/** RFC 6455's sample handshake nonce, built from its text. */
const WS_NONCE = Buffer.from('the sample nonce').toString('base64');

/**
 * Send `head` on a raw connection to the proxy, read up to the end of its answer's head, then send `ping` and read
 * until it comes back. Resolves { status, echoed }; status '' when the proxy closed without answering.
 */
function throughProxy(port, head, ping = 'ping-F15') {
  return new Promise((resolve) => {
    const c = net.connect(port, '127.0.0.1', () => c.write(head));
    let buf = '';
    let status = null;
    const done = (echoed) => { c.destroy(); resolve({ status: status ?? buf.split('\r\n')[0], echoed }); };
    c.on('data', (d) => {
      buf += d;
      if (status === null && buf.includes('\r\n\r\n')) {
        status = buf.split('\r\n')[0];
        buf = buf.slice(buf.indexOf('\r\n\r\n') + 4);
        if (/ (200|101) /.test(status)) c.write(ping); else done(false);
      }
      if (status !== null && buf.includes(ping)) done(true);
    });
    c.on('error', () => done(false));
    c.on('close', () => done(false));
    setTimeout(() => done(false), 8000);
  });
}

test('F15 r4: the CONNECT and WebSocket gates wait for the verdict, then this user\'s key-less tunnel and upgrade carry traffic', { skip: !existsSync('/proc/net/tcp'), timeout: 30_000 }, async () => {
  const p = await pooledProxy();
  allowLoopbackForward(p.proxy);
  // Named localhost: the test upstream is http://127.0.0.1:…, and a CONNECT to the upstream's host is intercepted, not tunnelled.
  const echo = net.createServer(s => s.on('data', d => s.write(d)));
  const echoPort = await listen(echo);
  const ws = (extra = '') => `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${p.port}\r\n${extra}Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${WS_NONCE}\r\n\r\n`;
  try {
    const tunnel = await throughProxy(p.port, `CONNECT localhost:${echoPort} HTTP/1.1\r\nHost: localhost:${echoPort}\r\n\r\n`);
    assert.match(tunnel.status, /^HTTP\/1\.1 200 /, `CONNECT: ${tunnel.status}`);
    assert.equal(tunnel.echoed, true, 'bytes went through the tunnel and back');
    const upgrade = await throughProxy(p.port, ws());
    assert.match(upgrade.status, /^HTTP\/1\.1 101 /, `upgrade: ${upgrade.status}`);
    assert.equal(upgrade.echoed, true, 'bytes went through the upgraded connection and back');
    // Positive controls: the same two from a forwarded caller, which the exemption never covers, are refused.
    const fwd = await throughProxy(p.port, `CONNECT localhost:${echoPort} HTTP/1.1\r\nHost: localhost:${echoPort}\r\nX-Forwarded-For: 203.0.113.7\r\n\r\n`);
    assert.match(fwd.status, / 407 /);
    const fwdUp = await throughProxy(p.port, ws('X-Forwarded-For: 203.0.113.7\r\n'));
    assert.match(fwdUp.status, / 401 /);
  } finally { p.close(); echo.close(); }
});

test('F15 r4: under 3 s of sustained churn of fresh key-less connections, the judging keeps to its share of the loop and the queue drains', { skip: !existsSync('/proc/net/tcp'), timeout: 60_000 }, async () => {
  if (readCapped('/proc/net/tcp') === null) return;
  const p = await pooledProxy();
  const lag = monitorEventLoopDelay({ resolution: 5 });
  // A fresh connection that sends a key-less request and closes straight away; 20 of them at a time.
  const churnOne = () => new Promise((resolve) => {
    const r = http.request({ host: '127.0.0.1', port: p.port, path: '/v1/messages', method: 'POST', agent: false, headers: { 'content-type': 'application/json' } }, (res) => { res.resume(); resolve(); });
    r.on('error', () => resolve());
    r.end(BODY);
    setImmediate(() => { r.destroy(); resolve(); });
  });
  try {
    const before = loopbackJudgeStats();
    const start = performance.now();
    const until = start + 3000;
    let churned = 0;
    lag.enable();
    await Promise.all(Array.from({ length: 20 }, async () => { while (performance.now() < until) { await churnOne(); churned++; } }));
    lag.disable();
    const wall = performance.now() - start;
    for (let i = 0; i < 100 && loopbackPendingCount() > 0; i++) await new Promise(r => setTimeout(r, 20));
    const after = loopbackJudgeStats();
    const share = (after.loopMs - before.loopMs) / wall;
    assert.ok(churned > 200, `churned ${churned}`);
    assert.ok(after.passes > before.passes, 'the churn was judged (positive control)');
    assert.equal(loopbackPendingCount(), 0, 'nothing left queued');
    assert.ok(share <= SEARCH_SHARE * 2, `judging took ${(100 * share).toFixed(1)}% of the loop`);
    assert.ok(lag.max / 1e6 < 250, `the loop stalled ${(lag.max / 1e6).toFixed(0)} ms at worst`);
  } finally { lag.disable(); p.close(); }
});
