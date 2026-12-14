// Security scan 12-11 F9: every spelling of one account's pin maps to one canonical pin, so the per-pin MITM server
// map stays bounded by accounts × client keys. Keyed by the raw token, ' alice', 'ALICE', 'alice' + 12 KB of spaces
// each minted and kept their own h2/TLS server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canonicalPin, resolveConnectPin } from '../src/mitm.js';
import { resolveAccountPin } from '../src/server.js';

const basic = (userpass) => 'Basic ' + Buffer.from(userpass).toString('base64');
const req = (user) => ({ headers: { 'proxy-authorization': basic(user + ':') } });

const am = {
  accounts: [
    { name: 'Alice (Acme)' },
    { name: 'bob', accountUuid: 'AAAA-1111', orgUuid: 'OOOO-2222' },
  ],
};

test('F9: case and padding variants of a name all pin the same canonical spelling', () => {
  const pins = new Set();
  for (const v of ['Alice (Acme)', 'alice (acme)', 'ALICE (ACME)', '  Alice (Acme)', 'Alice (Acme)' + ' '.repeat(12_000), 'alice', ' ALICE ']) {
    const { pin, error } = resolveConnectPin(req(v), am, null);
    assert.equal(error, null, JSON.stringify(v.slice(0, 20)));
    pins.add(pin);
  }
  assert.deepEqual([...pins], ['Alice (Acme)']);
});

test('F9: an account with both uuids pins as uuid/org whichever form named it', () => {
  const pins = new Set();
  for (const v of ['bob', 'BOB ', 'aaaa-1111', 'AAAA-1111', ' oooo-2222', 'aaaa-1111/oooo-2222', 'AAAA-1111/OOOO-2222  ']) {
    pins.add(resolveConnectPin(req(v), am, null).pin);
  }
  assert.deepEqual([...pins], ['AAAA-1111/OOOO-2222']);
});

test('F9: the canonical pin resolves back to the same account', () => {
  for (let i = 0; i < am.accounts.length; i++) {
    assert.equal(resolveAccountPin(am, canonicalPin(am.accounts[i])), i);
  }
  assert.equal(canonicalPin(null), null);
  assert.equal(canonicalPin({}), null);
});

test('F9: unknown pins are still refused, and keys in the username slot are still auth', () => {
  assert.equal(resolveConnectPin(req('nobody'), am, null).pin, null);
  assert.match(resolveConnectPin(req('nobody'), am, null).error, /Unknown account pin/);
  assert.deepEqual(resolveConnectPin(req('the-key'), am, 'the-key'), { pin: null, error: null });
});
