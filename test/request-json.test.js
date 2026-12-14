// Security scan 12-11 F6: request-body JSON is parsed only when its shape is bounded. A 64 MiB body of `{},{},...`
// parsed into ~22 million objects on every forward attempt; parseRequestJson refuses it after a scan that allocates
// nothing, and every request-path caller treats the refusal as "not JSON we can reason about".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { jsonShapeWithin, parseRequestJson, MAX_PARSE_VALUES, MAX_PARSE_DEPTH } from '../src/request-json.js';
import { sanitizeToolPairs } from '../src/tool-pair-sanitize.js';
import { refusesThreadContinue, requestThread, rewriteModel, stripBodyFields } from '../src/server.js';
import { bodyForFailover } from '../src/failover.js';
import { sanitizeContentBlocks } from '../src/content-block-sanitize.js';
import { sanitizeCacheControl } from '../src/cache-control-sanitize.js';

const flood = (n) => Buffer.from('{"messages":[' + Array(n).fill('{}').join(',') + '],"x":"tool_use"}');

test('F6: values and depth are counted, string contents are not', () => {
  assert.equal(jsonShapeWithin(Buffer.from('[1,2,3]'), { maxValues: 3 }), true);    // [ and two commas
  assert.equal(jsonShapeWithin(Buffer.from('[1,2,3,4]'), { maxValues: 3 }), false);
  assert.equal(jsonShapeWithin(Buffer.from('[[[]]]'), { maxDepth: 3 }), true);
  assert.equal(jsonShapeWithin(Buffer.from('[[[[]]]]'), { maxDepth: 3 }), false);
  const str = Buffer.from('["' + ',[{'.repeat(1000) + '\\"' + ',['.repeat(100) + '"]');
  assert.equal(jsonShapeWithin(str, { maxValues: 2, maxDepth: 2 }), true, 'brackets and commas inside a string, past an escaped quote');
  assert.equal(jsonShapeWithin(Buffer.from('["a\\\\",[[[[1]]]]]'), { maxDepth: 3 }), false, 'an even backslash run closes the string');
});

test('F6: a body over the limits is refused with a RangeError; one within parses as before', () => {
  assert.throws(() => parseRequestJson(flood(MAX_PARSE_VALUES + 5)), RangeError);
  assert.throws(() => parseRequestJson(Buffer.from('['.repeat(MAX_PARSE_DEPTH + 1) + ']'.repeat(MAX_PARSE_DEPTH + 1))), RangeError);
  assert.deepEqual(parseRequestJson(Buffer.from('{"a":[1,{"b":"c"}]}')), { a: [1, { b: 'c' }] });
  assert.deepEqual(parseRequestJson('{"s":1}'), { s: 1 });
  assert.throws(() => parseRequestJson(Buffer.from('{"a":')), SyntaxError);
});

test('F6: every call judges the bytes as they are now, not a verdict about the Buffer (xreview PR 143 r1)', () => {
  // approved, then rewritten in place past the limit: refused
  const b = Buffer.alloc(4 * (MAX_PARSE_VALUES + 10), 0x20);
  b.write('{}');
  assert.deepEqual(parseRequestJson(b), {});
  b.write('[' + '0,'.repeat(MAX_PARSE_VALUES + 2) + '0]');
  assert.throws(() => parseRequestJson(b), RangeError, 'approved -> over the limit');
  // refused, then rewritten into small valid JSON: parses
  b.fill(0x20); b.write('{"a":1}');
  assert.deepEqual(parseRequestJson(b), { a: 1 }, 'refused -> legitimate');
  // approved, then rewritten through an overlapping view: refused
  const c = Buffer.alloc(4 * (MAX_PARSE_VALUES + 10), 0x20);
  c.write('{}');
  assert.deepEqual(parseRequestJson(c), {});
  c.subarray(0).write('[' + '0,'.repeat(MAX_PARSE_VALUES + 2) + '0]');
  assert.throws(() => parseRequestJson(c), RangeError, 'mutated through a view');
});

// Each body below is one the caller WOULD change if it parsed it; padded past the value limit, it must come back
// untouched (the same Buffer), or absent.
const PAD = ',"pad":[' + Array(MAX_PARSE_VALUES + 5).fill('0').join(',') + ']}';
const padded = (obj) => Buffer.from(JSON.stringify(obj).slice(0, -1) + PAD);
const ORPHAN = { model: 'claude', messages: [
  { role: 'user', content: 'do the thing' },
  { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_a', name: 'a', input: {} }] },
] };
const ADDITION = { model: 'claude', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'tool_addition', tool: {} }] }] };
const SCOPED = { model: 'claude', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral', scope: 'global' } }] }] };
const M = '/v1/messages'; const CT = 'application/json';
const THIRD_PARTY = { type: 'apikey', apiKey: 'k', upstream: 'https://zen.example' };

test('F6: each exported request-path caller treats an over-shaped body as not JSON (untouched / absent)', () => {
  let b;
  b = padded(ORPHAN); assert.equal(sanitizeToolPairs(b, M, CT), b, 'tool-pair repair skipped');
  b = padded(ADDITION); assert.equal(sanitizeContentBlocks(b, M, CT, new Set(['tool_addition'])), b, 'content-block strip skipped');
  b = padded(SCOPED); assert.equal(sanitizeCacheControl(b, M, CT, new Set(['scope'])), b, 'cache_control strip skipped');
  b = padded({ x: 1, y: 2 }); assert.equal(stripBodyFields(b, ['x']), b);
  b = padded({ model: 'a' }); assert.equal(rewriteModel(b, { a: 'b' }), b);
  b = padded({ thread: { type: 'continue', previous_message_id: 'm1' } }); assert.equal(requestThread(b), null);
  assert.equal(refusesThreadContinue(b, THIRD_PARTY, M), false, 'no continue is read from it');
  b = padded({ model: 'claude', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] }); assert.equal(bodyForFailover(b, 'qwen'), null);
});

test('F6: the same bodies unpadded are changed, so the test above is not vacuous', () => {
  const j = (obj) => Buffer.from(JSON.stringify(obj));
  let b;
  b = j(ORPHAN); assert.notEqual(sanitizeToolPairs(b, M, CT), b);
  b = j(ADDITION); assert.notEqual(sanitizeContentBlocks(b, M, CT, new Set(['tool_addition'])), b);
  b = j(SCOPED); assert.notEqual(sanitizeCacheControl(b, M, CT, new Set(['scope'])), b);
  assert.equal(refusesThreadContinue(j({ thread: { type: 'continue', previous_message_id: 'm1' } }), THIRD_PARTY, M), true);
  assert.notEqual(bodyForFailover(j({ model: 'claude', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] }), 'qwen'), null);
});

test('F6: within the limits these callers behave as before', () => {
  assert.equal(rewriteModel(Buffer.from('{"model":"a"}'), { a: 'b' }).toString(), '{"model":"b"}');
  assert.equal(stripBodyFields(Buffer.from('{"x":1,"y":2}'), ['x']).toString(), '{"y":2}');
  assert.deepEqual(requestThread(Buffer.from('{"thread":{"type":"continue","previous_message_id":"m1"}}')), { continues: 'm1' });
});
