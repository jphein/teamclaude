// Security scan 12-11 F8: Proxy-Authorization is parsed without backtracking. The old regex took time quadratic in
// the header's inner whitespace, on an unauthenticated request, on the event loop. parseProxyAuthorization must read
// every header exactly as that regex did: the same match or no match, and the same two groups.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseProxyAuthorization, proxyAuthorizationAuth } from '../src/mitm.js';

const KEY = 'tc-test-key';
const CFG = { apiKey: KEY };
const b64 = (s) => Buffer.from(s).toString('base64');

// The reference: the regex this replaces.
const OLD = /^\s*(basic|bearer)\s+(.+?)\s*$/i;
const ref = (h) => { const m = OLD.exec(h); return m ? { scheme: m[1], credentials: m[2] } : null; };

test('F8: the same groups as the old regex, on every combination of the risky pieces', () => {
  const lead = ['', ' ', '\t', '\n', ' \n', ' ', '﻿'];
  const scheme = ['Basic', 'bearer', 'BEARER', 'bAsIc', 'Digest', 'Basicx', 'beare'];
  const sep = ['', ' ', '  ', '\t', '\n', ' \n', '\n ', '\r\n', ' ', ' '];
  const cred = ['', 'abc', 'a b', 'a\nb', 'a\rb', 'a b', 'a b', ' ', '\n', ' \n', '\n ', '\t', 'x '];
  const trail = ['', ' ', '\n', ' \n', '\n ', ' ', '\t ', '\r\n'];
  let n = 0;
  for (const l of lead) for (const s of scheme) for (const p of sep) for (const c of cred) for (const t of trail) {
    const h = l + s + p + c + t;
    assert.deepEqual(parseProxyAuthorization(h), ref(h), JSON.stringify(h));
    n++;
  }
  assert.ok(n > 8000);
});

test('F8: base64 split by a line terminator is refused, as the old parse refused it (no auth regression)', () => {
  const token = b64(KEY);
  for (const lt of ['\n', '\r', ' ', ' ']) {
    const h = 'Basic ' + token.slice(0, 4) + lt + token.slice(4);
    assert.equal(ref(h), null);
    assert.equal(proxyAuthorizationAuth({ 'proxy-authorization': h }, CFG).ok, false, JSON.stringify(lt));
  }
  const bearer = 'Bearer ' + KEY.slice(0, 3) + '\n' + KEY.slice(3);
  assert.equal(proxyAuthorizationAuth({ 'proxy-authorization': bearer }, CFG).ok, false);
});

test('F8: authentication outcomes for the ordinary forms are unchanged', () => {
  const ok = (h) => proxyAuthorizationAuth({ 'proxy-authorization': h }, CFG).ok;
  assert.equal(ok('Bearer ' + KEY), true);
  assert.equal(ok('  bearer\t' + KEY + '  '), true);
  assert.equal(ok('Basic ' + b64('x:' + KEY)), true);
  assert.equal(ok('Basic ' + b64(KEY + ':')), true);
  assert.equal(ok('Basic ' + b64(KEY)), true);
  assert.equal(ok('Basic ' + b64(KEY + ':wrong')), true);   // user slot, as before
  assert.equal(ok('Bearer wrong'), false);
  assert.equal(ok('Digest ' + KEY), false);
  assert.equal(proxyAuthorizationAuth({}, CFG).ok, false);
  assert.equal(proxyAuthorizationAuth(undefined, CFG).ok, false);
});

test('F8: the adversarial headers do not stall (a generous smoke bound; linearity is by construction)', () => {
  for (const h of ['Basic a' + ' '.repeat(16_000) + 'b', 'Bearer ' + ' \t'.repeat(8000) + 'x' + ' '.repeat(8000) + 'y',
    'Basic' + ' '.repeat(16_000), 'Basic ' + ' '.repeat(8000) + '\n'.repeat(8000)]) {
    const t0 = process.hrtime.bigint();
    proxyAuthorizationAuth({ 'proxy-authorization': h }, CFG);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    assert.ok(ms < 500, 'took ' + ms + ' ms');
  }
});

test('F8: the parse stays fast where a quadratic one is unmistakable (64k inner whitespace, called directly)', () => {
  // The wire caps a header near 16 KiB; called directly the function can be given more, where quadratic backtracking
  // (~2e9 steps for the old regex) and a linear scan (~1e5) are seconds apart, not milliseconds.
  const h = 'Basic a' + ' '.repeat(64_000) + 'b';
  parseProxyAuthorization('Basic warm');
  const t0 = process.hrtime.bigint();
  const r = parseProxyAuthorization(h);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.deepEqual(r, { scheme: 'Basic', credentials: 'a' + ' '.repeat(64_000) + 'b' });
  assert.ok(ms < 250, 'took ' + ms + ' ms');
});
