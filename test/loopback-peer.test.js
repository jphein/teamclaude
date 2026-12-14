// Security scan 12-11 F15: a key-less loopback caller is the operator only when the kernel says its end of the
// connection belongs to this user (or root). Any local account can reach 127.0.0.1; on the VM there are two.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { addressKey, decodeProcAddress, loopbackPeerIsUs, loopbackPeerUid } from '../src/loopback-peer.js';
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

/** Run a key-less POST /v1/messages from another local account (nobody), if this machine lets us; null if not. */
function asNobody(port) {
  const script = `const r=require('http').request({host:'127.0.0.1',port:${port},path:'/v1/messages',method:'POST',headers:{'content-type':'application/json'}},s=>{console.log(s.statusCode);s.resume()});r.on('error',e=>{console.log('ERR',e.code)});r.end('{"model":"claude-opus-5","max_tokens":8,"messages":[{"role":"user","content":"hi"}]}')`;
  return new Promise(resolve => {
    execFile('sudo', ['-n', '-u', 'nobody', process.execPath, '-e', script], { timeout: 15_000 }, (err, stdout) => {
      resolve(err ? null : stdout.trim());
    });
  });
}

function canRunAsNobody() {
  return new Promise(resolve => {
    if (!existsSync('/proc/net/tcp') || process.getuid?.() === 65534) { resolve(false); return; }
    execFile('sudo', ['-n', '-u', 'nobody', process.execPath, '-e', 'process.stdout.write(String(process.getuid()))'], { timeout: 10_000 }, (err, stdout) => {
      resolve(!err && stdout.trim() === '65534');
    });
  });
}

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
