// Security scan 12-11 F11: the account_uuid patcher keeps frames only for the two levels metadata.user_id can live at,
// counts deeper nesting, and keeps at most MAX_KEY_BYTES of a key, while patching every body byte for byte as the
// unbounded patcher did (test/fixtures/account-uuid-rewrite-unbounded.js is that patcher, verbatim).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountUuidPatcher, patchAccountUuid } from '../src/account-uuid-rewrite.js';
import { AccountUuidPatcher as Unbounded } from './fixtures/account-uuid-rewrite-unbounded.js';

const NEW = '11111111-2222-3333-4444-555555555555';
const OLD = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const userId = JSON.stringify(JSON.stringify({ device_id: 'd', account_uuid: OLD, session_id: 's' }));

// A seeded generator of JSON-like bodies: real structure, near-miss keys, metadata at several depths, stray brackets
// and quotes inside strings, escapes, unbalanced closes, and truncation.
function rng(seed) { let x = seed >>> 0 || 1; return () => { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return (x >>> 0) / 2 ** 32; }; }
function body(r) {
  const pick = (a) => a[Math.floor(r() * a.length)];
  const keys = ['metadata', 'user_id', 'Metadata', 'user_i', 'user_id\\u0000', 'x', 'k'.repeat(70), 'meta\\"data', 'messages'];
  const val = (d) => {
    const c = r();
    if (d > 5 || c < 0.3) return pick(['1', 'true', 'null', '"s"', userId, '"[{"', '"a\\\\"', '"\\"]"']);
    if (c < 0.65) return '{' + Array.from({ length: Math.floor(r() * 4) }, () => `"${pick(keys)}":${val(d + 1)}`).join(',') + '}';
    return '[' + Array.from({ length: Math.floor(r() * 4) }, () => val(d + 1)).join(',') + ']';
  };
  let s = r() < 0.5 ? `{"model":"m","metadata":{"user_id":${userId}},"messages":${val(1)}}` : val(0);
  if (r() < 0.15) s = s.slice(0, Math.floor(r() * s.length));
  if (r() < 0.1) s = ']' + s;
  if (r() < 0.1) s = '['.repeat(Math.floor(r() * 6)) + s;
  return s;
}

test('F11: every generated body is patched byte for byte as the unbounded patcher did', () => {
  const r = rng(12_11);
  let patched = 0;
  for (let i = 0; i < 4000; i++) {
    const buf = Buffer.from(body(r), 'latin1');
    const a = new AccountUuidPatcher(NEW);
    const b = new Unbounded(NEW);
    // Feed in random chunk sizes to exercise state carried across push() calls.
    const outA = []; const outB = [];
    for (let off = 0; off < buf.length;) {
      const n = 1 + Math.floor(r() * 64);
      outA.push(a.push(buf.subarray(off, off + n))); outB.push(b.push(buf.subarray(off, off + n)));
      off += n;
    }
    assert.deepEqual(Buffer.concat(outA), Buffer.concat(outB), buf.toString('latin1').slice(0, 120));
    assert.equal(a.changed, b.changed);
    if (a.changed) patched++;
  }
  assert.ok(patched > 500, 'the corpus exercises the patch: ' + patched);
});

test('F11: millions of brackets leave at most two frames, and a long key keeps 64 bytes', () => {
  const p = new AccountUuidPatcher(NEW);
  p.push(Buffer.from('{"a":' + '['.repeat(5_000_000)));
  assert.ok(p.frames.length <= 2, 'frames ' + p.frames.length);
  assert.equal(p.depth, 5_000_001);
  const q = new AccountUuidPatcher(NEW);
  q.push(Buffer.from('{"' + 'k'.repeat(1_000_000)));
  assert.ok(q.keyBuf.length <= 64, 'keyBuf ' + q.keyBuf.length);
});

test('F11: the patch still lands after deep nesting elsewhere in the body', () => {
  const deep = '['.repeat(100_000) + ']'.repeat(100_000);
  const src = Buffer.from(`{"messages":${deep},"metadata":{"user_id":${userId}}}`);
  const out = patchAccountUuid(src, NEW).toString();
  assert.ok(out.includes(NEW) && !out.includes(OLD));
  const nested = Buffer.from(`{"x":{"metadata":{"user_id":${userId}}}}`);   // depth 3: never patched
  assert.equal(patchAccountUuid(nested, NEW), nested);
});

test('F11: structure below depth 2 never touches the depth-2 frame (a malformed body, compared with the unbounded patcher)', () => {
  // The comma inside the array must not mark the metadata object as awaiting a key: the unbounded patcher reads
  // "user_id" here as a value, so nothing is patched.
  for (const src of [
    '{"metadata":{"a":[1,2]"user_id":' + userId + '}}',
    '{"metadata":{"a":[{"b":1,"c":2}]"user_id":' + userId + '}}',
    '{"metadata":{"a":[[1,2]]"user_id":' + userId + '}}',
  ]) {
    const buf = Buffer.from(src);
    const a = new AccountUuidPatcher(NEW); const b = new Unbounded(NEW);
    assert.deepEqual(a.push(buf), b.push(buf), src.slice(0, 40));
    assert.equal(a.changed, b.changed, src.slice(0, 40));
  }
});
