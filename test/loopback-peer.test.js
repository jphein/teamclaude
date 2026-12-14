// Security scan 12-11 F15: a key-less loopback caller is the operator only when the kernel says its end of the
// connection belongs to this user (or root). Any local account can reach 127.0.0.1; on the VM there are two.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { addressKey, decodeProcAddress, loopbackPeerIsUs, loopbackPeerUid, readCapped, tokenBucket, LOOKUP_BURST, LOOKUPS_PER_SECOND, encodeProcAddress, loopbackLookupCount, MAX_TABLE_BYTES } from '../src/loopback-peer.js';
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

test('F15 r1: table reads are capped in size and in rate', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tc-f15-'));
  try {
    writeFileSync(join(dir, 'small'), 'x'.repeat(100));
    writeFileSync(join(dir, 'big'), 'x'.repeat(101));
    assert.equal(readCapped(join(dir, 'small'), 100), 'x'.repeat(100));
    assert.equal(readCapped(join(dir, 'big'), 100), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  // The bucket: a burst, then the rate.
  const take = tokenBucket(LOOKUP_BURST, LOOKUPS_PER_SECOND);
  const t0 = 1e12;
  let granted = 0;
  for (let i = 0; i < LOOKUP_BURST * 3; i++) if (take(t0)) granted++;
  assert.equal(granted, LOOKUP_BURST);
  assert.equal(take(t0 - 60_000), false, 'a clock stepping back refills nothing');
  assert.equal(take(t0 + 1000 / LOOKUPS_PER_SECOND), true, 'one more after one interval');
  assert.equal(take(t0 + 1000 / LOOKUPS_PER_SECOND), false);
  // Over the rate: refused, and the refusal is not kept for the connection.
  const s = {};
  const base = { uid: 1000, lookup: () => 1000, canTell: () => true };
  assert.equal(loopbackPeerIsUs(s, { ...base, take: () => false }), false);
  assert.equal(loopbackPeerIsUs(s, { ...base, take: () => true }), true);
});

test('F15: the exemption is this user\'s and root\'s; an unknown end is refused; a platform that cannot tell keeps the address', () => {
  const socket = () => ({});
  const is = (owner, opts = {}) => loopbackPeerIsUs(socket(), { uid: 1000, lookup: () => owner, canTell: () => true, ...opts });
  assert.equal(is(1000), true);
  assert.equal(is(0), true, 'root can read the config and its key anyway');
  assert.equal(is(1001), false);
  assert.equal(is(null), false, 'not found: refused');
  assert.equal(is(1001, { canTell: () => false }), true, 'no /proc/net/tcp: the address alone, as documented');
  // One lookup per connection.
  const s = {};
  let calls = 0;
  const opts = { uid: 1000, lookup: () => { calls++; return 1000; }, canTell: () => true };
  loopbackPeerIsUs(s, opts); loopbackPeerIsUs(s, opts);
  assert.equal(calls, 1);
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
