// Security scan 12-11 F8: Proxy-Authorization is parsed without backtracking. The old regex took time quadratic in
// the header's inner whitespace, on an unauthenticated request, on the event loop.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { proxyAuthorizationAuth } from '../src/mitm.js';

const KEY = 'tc-test-key';
const CFG = { apiKey: KEY };
const b64 = (s) => Buffer.from(s).toString('base64');

// What the old regex accepted, as (scheme, credentials): the reference the new parse must agree with.
const OLD = /^\s*(basic|bearer)\s+(.+?)\s*$/i;

test('F8: the adversarial header is parsed in linear time', () => {
  const evil = 'Basic a' + ' '.repeat(16_000) + 'b';
  const t0 = process.hrtime.bigint();
  const r = proxyAuthorizationAuth({ 'proxy-authorization': evil }, CFG);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.equal(r.ok, false);
  assert.ok(ms < 50, 'took ' + ms + ' ms');
  const evil2 = 'Bearer ' + ' \t'.repeat(8000) + 'x' + ' '.repeat(8000) + 'y';
  const t1 = process.hrtime.bigint();
  proxyAuthorizationAuth({ 'proxy-authorization': evil2 }, CFG);
  assert.ok(Number(process.hrtime.bigint() - t1) / 1e6 < 50);
});

test('F8: every header the old parse accepted or refused gets the same answer', () => {
  const corpus = [
    'Bearer ' + KEY, 'bearer ' + KEY, 'BEARER\t' + KEY, '  Bearer   ' + KEY + '   ', 'Bearer ' + KEY + ' extra',
    'Basic ' + b64('x:' + KEY), 'basic ' + b64(KEY + ':'), 'Basic ' + b64(KEY), 'Basic  ' + b64('u:' + KEY) + '  ',
    'Basic ' + b64(KEY + ':wrong'), 'Basic ' + b64('a:b'), 'Bearer wrong', 'Bearer', 'Bearer ', 'Basic', 'Basic    ',
    'Digest ' + KEY, 'Bearer' + KEY, '', '   ', 'Bearer\n' + KEY, 'Bearer  ' + KEY, 'Bearer ' + KEY + ' ',
    '﻿Bearer ' + KEY, 'Bearer a b c', 'Basic ' + b64('x:' + KEY) + ' trailing',
  ];
  for (const h of corpus) {
    const m = OLD.exec(h);
    const got = proxyAuthorizationAuth({ 'proxy-authorization': h }, CFG);
    if (!m) { assert.equal(got.ok, false, JSON.stringify(h)); continue; }
    // the reference outcome: run the old credential handling on the old parse
    let want;
    if (m[1].toLowerCase() !== 'basic') want = m[2] === KEY;
    else {
      const dec = Buffer.from(m[2], 'base64').toString('utf8');
      const i = dec.indexOf(':');
      const user = i >= 0 ? dec.slice(0, i) : dec; const pass = i >= 0 ? dec.slice(i + 1) : '';
      want = (pass || user) === KEY || (!!pass && !!user && user === KEY);
    }
    assert.equal(got.ok, want, JSON.stringify(h));
  }
});

test('F8: no header, or not a string scheme, is refused', () => {
  assert.equal(proxyAuthorizationAuth({}, CFG).ok, false);
  assert.equal(proxyAuthorizationAuth(undefined, CFG).ok, false);
  assert.equal(proxyAuthorizationAuth({ 'proxy-authorization': 'Bearer ' + KEY }, CFG).ok, true);
});
