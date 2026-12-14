// Security scan 12-11 F13: keep-warm dials the address the server bound, never a hard-coded 127.0.0.1:<port> that a
// local user may hold when the server is bound to one specific address; the proxy key rides on that request.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { AccountManager } from '../src/account-manager.js';
import { Warmer } from '../src/warmer.js';
import { dialHost, urlHost } from '../src/bind-host.js';

const oauth = (name) => ({ name, type: 'oauth', accessToken: 't-' + name, refreshToken: 'r', expiresAt: Date.now() + 3600_000 });

test('F13: dialHost maps a wildcard bind to loopback and keeps a specific one', () => {
  for (const [bound, want] of [
    [undefined, '127.0.0.1'], ['', '127.0.0.1'], ['0.0.0.0', '127.0.0.1'], ['::', '127.0.0.1'], ['[::]', '127.0.0.1'], [' 0.0.0.0 ', '127.0.0.1'],
    ['127.0.0.1', '127.0.0.1'], ['10.0.6.145', '10.0.6.145'], ['100.64.1.2', '100.64.1.2'], ['::1', '::1'], ['[fd00::5]', 'fd00::5'], ['localhost', 'localhost'],
  ]) {
    assert.equal(dialHost(bound), want, String(bound));
  }
  assert.equal(urlHost('::1'), '[::1]');
  assert.equal(urlHost('fd00::5'), '[fd00::5]');
  assert.equal(urlHost('10.0.6.145'), '10.0.6.145');
});

test('F13: both transports address the bound host', () => {
  const am = new AccountManager([oauth('solo')], 0.98);
  for (const [host, base] of [
    [undefined, 'http://127.0.0.1:9999'], ['0.0.0.0', 'http://127.0.0.1:9999'], ['10.0.6.145', 'http://10.0.6.145:9999'], ['::1', 'http://[::1]:9999'],
  ]) {
    const w = new Warmer(am, { port: 9999, host, apiKey: 'k', log: () => {} });
    const acct = am.accounts[0];
    assert.equal(w._directSpec(acct).url, base + '/tc-acct/solo/v1/messages', String(host));
    assert.equal(w._pinnedBaseUrl(acct), base + '/tc-acct/solo', String(host));
  }
});

const listen = (server, host) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, host, () => resolve(server.address().port));
});
const listenOn = (server, port, host) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(port, host, () => resolve(undefined));
});

test('F13: with the server on a specific address, a squatter on 127.0.0.1:<port> never sees the key', async () => {
  const seen = { proxy: [], squatter: [] };
  const answer = (who) => (req, res) => { seen[who].push(req.headers['x-api-key']); req.resume(); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); };
  const proxy = http.createServer(answer('proxy'));
  const squatter = http.createServer(answer('squatter'));
  // 127.0.0.2 stands in for the LAN address the server is bound to; the squatter takes 127.0.0.1 on the same port.
  const port = await listen(proxy, '127.0.0.2');
  await listenOn(squatter, port, '127.0.0.1');
  try {
    const am = new AccountManager([oauth('solo')], 0.98);
    const w = new Warmer(am, { transport: 'direct', port, host: '127.0.0.2', apiKey: 'operator-key', log: () => {} });
    await w.warmAll();
    assert.deepEqual(seen.proxy, ['operator-key']);
    assert.deepEqual(seen.squatter, []);
  } finally {
    proxy.close(); squatter.close();
  }
});

test('F13: the server hands the warmer its bind host (src/index.js wiring)', () => {
  const src = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  const at = src.indexOf('new Warmer(accountManager, {');
  assert.ok(at > 0, 'the Warmer construction is where this test expects it');
  const block = src.slice(at, src.indexOf('});', at));
  assert.match(block, /\bhost: bindHost,/);
});
