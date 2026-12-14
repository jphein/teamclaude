// Security scan 12-11 F12: modelGlobMatches answers exactly as the regex it replaces, in linear time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { modelGlobMatches } from '../src/model.js';

// The reference: the regex this replaces.
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const ref = (glob, model) => new RegExp('^' + glob.split('*').map(escapeRegExp).join('.*') + '$', 'i').test(model);

function rng(seed) { let x = seed >>> 0 || 1; return () => { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return (x >>> 0) / 2 ** 32; }; }

// Letters that fold in surprising ways under the i flag: ß and ﬀ upper-case to two units (no fold), ſ and K (Kelvin)
// upper-case into ASCII (no fold), ı/İ, µ to Μ, Greek sigma forms, a lone surrogate, and the line terminators.
const ALPHABET = ['a', 'A', 'b', 'f', 'F', 'k', 'K', 's', 'S', 'i', 'I', '-', '.', '5', 'ß', 'ẞ', 'ﬀ', 'ſ', 'K',
  'ı', 'İ', 'µ', 'Μ', 'σ', 'ς', 'Σ', '\ud83d', '\n', '\r', '\u2028', '\u2029', ' ', '(', '['];

test('F12: the same answer as the regex on generated globs and model ids', () => {
  const r = rng(1211);
  const word = (n) => Array.from({ length: n }, () => ALPHABET[Math.floor(r() * ALPHABET.length)]).join('');
  let matched = 0;
  for (let i = 0; i < 40_000; i++) {
    const parts = Array.from({ length: 1 + Math.floor(r() * 4) }, () => word(Math.floor(r() * 3)));
    const glob = parts.join('*'.repeat(1 + Math.floor(r() * 2)));
    // Models built from the glob's own pieces, so matches are common, then mutated.
    let model = parts.map((p) => p + word(Math.floor(r() * 3))).join('');
    if (r() < 0.3) model = word(Math.floor(r() * 8));
    if (r() < 0.2) model = model.toUpperCase();
    const want = ref(glob, model);
    assert.equal(modelGlobMatches(glob, model), want, JSON.stringify({ glob, model }));
    if (want) matched++;
  }
  assert.ok(matched > 4000, 'the corpus exercises matches: ' + matched);
});

test('F12: the operator globs in use answer as before', () => {
  for (const [glob, model, want] of [
    ['*fable*', 'claude-fable-5-2', true], ['*FABLE*', 'claude-fable-5-2', true], ['claude-opus-*', 'claude-opus-5-5', true],
    ['claude-opus-*', 'claude-sonnet-5-5', false], ['*', '', true], ['', '', true], ['', 'x', false], ['*fable*', 'fable\u2028', false],
    ['a*b*c', 'abc', true], ['a*b*c', 'ac', false], ['ab*ba', 'aba', false], ['*a*a*', 'aa', true],
    ['a*b*b', 'ab', false], ['a*bc*c', 'abc', false], ['*xy*y', 'xy', false],   // a middle piece may not reach into the tail
  ]) {
    assert.equal(modelGlobMatches(glob, model), want, glob + ' ' + JSON.stringify(model));
    assert.equal(ref(glob, model), want);
  }
  assert.equal(modelGlobMatches(1, 'x'), false);
  assert.equal(modelGlobMatches('*', null), false);
});

test('F12: the adversarial model id is answered at once (the regex takes seconds on it)', () => {
  const model = 'fable'.repeat(200_000) + '\u2028';
  const t0 = process.hrtime.bigint();
  for (const glob of ['*fable*', '*a*b*l*e*', 'fable*fable*fable*x']) assert.equal(modelGlobMatches(glob, model), false);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.ok(ms < 250, 'took ' + ms + ' ms');
});
