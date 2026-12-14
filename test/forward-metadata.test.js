// Security scan 12-11 F10: the cloud metadata endpoints outside 169.254/16 and fe80::/10 are forbidden forward
// targets in every spelling, while their neighbours (Tailscale's 100.100.100.100, other ULAs, ordinary NAT64) stay open.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { forbiddenAddressReason, forbiddenForwardReason, guardedLookup } from '../src/forward-target.js';
import { createProxyServer } from '../src/server.js';

test('F10: the metadata addresses are forbidden, however written', () => {
  for (const ip of [
    '100.100.100.200', '168.63.129.16', '192.0.0.192',
    '::ffff:100.100.100.200', '::ffff:a83f:8110', '::168.63.129.16',      // mapped, hex-mapped, compatible
    '64:ff9b::100.100.100.200', '64:ff9b::a9fe:a9fe', '64:ff9b::7f00:1',   // NAT64 to metadata, link-local, loopback
    'fd00:ec2::254', 'FD00:EC2::254', 'fd00:ec2:0:0::253', 'fd00:0ec2::123', 'fd00:ec2::254%eth0',
  ]) {
    assert.notEqual(forbiddenAddressReason(ip), null, ip);
  }
  assert.equal(forbiddenAddressReason('100.100.100.200'), 'cloud metadata');
  assert.equal(forbiddenAddressReason('fd00:ec2::254'), 'cloud metadata');
  assert.equal(forbiddenAddressReason('64:ff9b::a9fe:a9fe'), 'link-local');
  assert.match(forbiddenForwardReason('meta.example', '100.100.100.200'), /resolves to 100\.100\.100\.200, a cloud metadata address/);
  assert.match(forbiddenForwardReason('168.63.129.16'), /a cloud metadata address/);
});

test('F10: the neighbours stay open', () => {
  for (const ip of [
    '100.100.100.100', '100.100.100.201', '100.64.0.1', '168.63.129.17', '192.0.0.193', '192.0.0.1',
    'fd00:ec2:0:1::254', 'fd00:ec3::254', 'fd01:ec2::254', 'fd00::1',
    '64:ff9b::808:808',
  ]) {
    assert.equal(forbiddenAddressReason(ip), null, ip);
  }
});

test('F10: a name resolving to a metadata address is refused by the guarded lookup', async () => {
  const fake = (host, opts, cb) => cb(null, [{ address: '8.8.8.8', family: 4 }, { address: 'fd00:ec2::254', family: 6 }]);
  const err = await new Promise((resolve) => guardedLookup(null, { lookup: fake })('imds.example', { all: true }, (e) => resolve(e)));
  assert.ok(err, 'refused');
  assert.match(String(err.message), /cloud metadata/);
});

// ── xreview PR 147 r1: local-use NAT64 layouts, numeric IPv4 spellings, and refusal before any socket opens ──

test('F10: local-use NAT64 (64:ff9b:1::/48) is judged under every RFC 6052 layout from /48 on', () => {
  for (const ip of [
    '64:ff9b:1:a9fe:a9:fe00::',          // /48 layout: 169.254.169.254
    '64:ff9b:1:a9:fe:a9fe::',            // /56 layout only: 169.254.169.254 (u octet zero)
    '64:ff9b:1::1', '64:ff9b::1',        // /96 layout: 0.0.0.1, unspecified, judged in full
    '64:ff9b:1:0:64:6464:c800:0',        // /64 layout: 100.100.100.200
    '64:ff9b:1::a83f:8110',              // /96 layout: 168.63.129.16
    '64:ff9b:1::7f00:1',                 // /96 layout: loopback
    '64:ff9b:1::a9fe:a9fe',              // /96 layout: 169.254.169.254
  ]) {
    assert.notEqual(forbiddenAddressReason(ip), null, ip);
  }
  // Public translations under /96 and /48 stay open, though each reads 0.x under the other layout.
  for (const ip of ['64:ff9b:1::808:808', '64:ff9b:1:808:8:800::', '64:ff9b:2::7f00:1']) {
    assert.equal(forbiddenAddressReason(ip), null, ip);
  }
});

test('F10: numeric IPv4 spellings are resolved to their real address before the guard judges them', async () => {
  // Not a literal to net.isIP, so the name check passes them on; the resolver canonicalises (octal, hex, integer,
  // short forms) and the guarded lookup judges what it returns.
  const lookup = guardedLookup(null);
  for (const [host, re] of [['100.100.100.0310', /cloud metadata/], ['0177.0.0.1', /loopback/], ['2130706433', /loopback/],
    ['0x7f.1', /loopback/], ['0251.0376.0251.0376', /link-local/]]) {
    const err = await new Promise((resolve) => lookup(host, { all: true }, (e) => resolve(e)));
    assert.ok(err, host);
    assert.match(String(err.message), re, host);
  }
});

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
const noRouteManager = { getActiveAccount() { throw new Error('must not route'); }, getStatus() { return {}; } };

test('F10: numeric spellings of loopback are refused on the forward and CONNECT paths, and nothing is dialled', async () => {
  const trap = net.createServer((s) => s.destroy());
  let connections = 0;
  trap.on('connection', () => { connections++; });
  const trapPort = await listen(trap);
  const proxy = createProxyServer(noRouteManager, { proxy: {}, upstream: 'https://api.anthropic.com' }, {});
  const port = await listen(proxy);
  const spellings = ['0177.0.0.1', '2130706433', '0x7f.1', '127.1'];
  try {
    for (const h of spellings) {
      const status = await new Promise((resolve, reject) => {
        const rq = http.request({ host: '127.0.0.1', port, method: 'GET', path: `http://${h}:${trapPort}/x` }, (res) => { res.resume(); resolve(res.statusCode); });
        rq.on('error', reject); rq.end();
      });
      assert.notEqual(status, 200, 'forward ' + h);
      const line = await new Promise((resolve, reject) => {
        const raw = net.connect(port, '127.0.0.1');
        raw.once('error', reject);
        raw.once('connect', () => raw.write(`CONNECT ${h}:${trapPort} HTTP/1.1\r\nHost: ${h}:${trapPort}\r\n\r\n`));
        let buf = '';
        raw.on('data', (d) => { buf += d.toString('latin1'); if (buf.includes('\r\n\r\n')) { raw.destroy(); resolve(buf.split('\r\n')[0]); } });
        raw.on('close', () => resolve(buf.split('\r\n')[0] || 'closed'));
      });
      assert.doesNotMatch(line, / 200 /, 'CONNECT ' + h);
    }
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(connections, 0, 'no connection may reach the loopback trap');
  } finally {
    proxy.close(); trap.close();
  }
});
