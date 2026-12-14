// Security scan 12-11 F10: the cloud metadata endpoints outside 169.254/16 and fe80::/10 are forbidden forward
// targets in every spelling, while their neighbours (Tailscale's 100.100.100.100, other ULAs, ordinary NAT64) stay open.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { forbiddenAddressReason, forbiddenForwardReason, guardedLookup } from '../src/forward-target.js';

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
    '64:ff9b::808:808', '64:ff9b:1::a9fe:a9fe',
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
