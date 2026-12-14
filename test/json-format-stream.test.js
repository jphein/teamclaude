import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JsonStreamFormatter } from '../src/json-format-stream.js';

// Format a value by feeding it as one chunk.
function fmt(value) {
  const f = new JsonStreamFormatter();
  return f.push(Buffer.from(JSON.stringify(value)));
}

test('streaming format matches JSON.stringify(value, null, 2)', () => {
  const cases = [
    { a: 1, b: 'two', c: [1, 2, 3], d: { e: true, f: null } },
    [],
    {},
    { empty: {}, arr: [], nested: { x: [{ y: 1 }] } },
    { 'with spaces': 'and : colons, commas {}[] inside', n: -3.14e10 },
    'a bare string',
    42,
    [{ a: 1 }, { b: 2 }],
  ];
  for (const v of cases) {
    assert.equal(fmt(v), JSON.stringify(v, null, 2), `mismatch for ${JSON.stringify(v)}`);
  }
});

test('result is identical regardless of how the input is chunked', () => {
  const value = { metadata: { user_id: 'x', items: [1, 2, { deep: 'value, with comma' }] }, list: [true, false, null] };
  const full = JSON.stringify(value);
  const expected = JSON.stringify(value, null, 2);

  // Feed byte-by-byte — the hardest chunking (splits strings, escapes, tokens).
  const f = new JsonStreamFormatter();
  let out = '';
  for (const byte of Buffer.from(full)) out += f.push(Buffer.from([byte]));
  assert.equal(out, expected);
});

test('strings with braces/quotes/escapes are copied verbatim', () => {
  const value = { s: 'he said "{ , : }" and \\ backslash', t: 'tab\tnewline\n' };
  assert.equal(fmt(value), JSON.stringify(value, null, 2));
});

test('pre-existing whitespace in the input is normalized away', () => {
  const messy = '{  "a" :\n\t1 ,   "b":[ 2,3 ]  }';
  const f = new JsonStreamFormatter();
  assert.equal(f.push(Buffer.from(messy)), JSON.stringify({ a: 1, b: [2, 3] }, null, 2));
});

test('more closers than openers never throws (depth floors at zero)', () => {
  // The formatter sees whatever a client or upstream sent; on master this made
  // nl() throw a RangeError and failed the request the log was describing.
  const f = new JsonStreamFormatter();
  let out;
  assert.doesNotThrow(() => { out = f.push(Buffer.from('{"a":1}}}]')); });
  assert.equal(f.depth, 0);
  assert.match(out, /"a": 1/);
});

// security scan 12-11 F3: N nested openers cost about N^2 characters with an unbounded indent
test('deep nesting: output stays linear in the input (indent clamped at MAX_INDENT_DEPTH), depth still exact', async () => {
  const { MAX_INDENT_DEPTH } = await import('../src/json-format-stream.js');
  const n = 23_000;
  const body = '{"a":' + '['.repeat(n) + ']'.repeat(n) + '}';
  const out = new JsonStreamFormatter().push(Buffer.from(body));
  assert.ok(out.length <= body.length * (2 * MAX_INDENT_DEPTH + 3), `output ${out.length} for ${body.length} input bytes`);
  assert.ok(out.length < 5_000_000, 'a 46 KB body no longer writes hundreds of MB');
  assert.equal(out.replace(/[ \n]/g, ''), body, 'the same tokens: only whitespace was added (JSON.parse cannot take 23,000 levels)');
  // up to the clamp the format is JSON.stringify's exactly
  const shallow = { a: [[[{ b: [1, 2] }]]] };
  assert.equal(new JsonStreamFormatter().push(Buffer.from(JSON.stringify(shallow))), JSON.stringify(shallow, null, 2));
});
