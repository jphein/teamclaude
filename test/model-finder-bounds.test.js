// Security scan 12-11 F5: the byte-level JSON finders keep bounded state whatever the body. A frame per '[' or '{'
// and a byte per key byte let one 64 MiB body hold gigabytes of heap; past MAX_SCAN_DEPTH containers are counted,
// and a key or value past MAX_TOKEN_BYTES stops accumulating and can never match.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AdvisorModelFinder, MAX_SCAN_DEPTH, MAX_TOKEN_BYTES, NestedFieldFinder, TopLevelFieldFinder,
  parseAdvisorModel, parseRequestEffort, parseRequestModel,
} from '../src/model.js';

const deep = (n, open = '[') => open.repeat(n);
const close = (n, c = ']') => c.repeat(n);

test('F5: a run of a million brackets leaves each finder at most MAX_SCAN_DEPTH frames', () => {
  const body = Buffer.from('{"advisor":0,"t":' + deep(1_000_000));
  const top = new TopLevelFieldFinder('model'); top.push(body);
  const nested = new NestedFieldFinder('output_config', 'effort'); nested.push(body);
  const adv = new AdvisorModelFinder(); adv.push(body);
  assert.ok(top.isObj.length <= MAX_SCAN_DEPTH, 'top-level: ' + top.isObj.length);
  assert.ok(nested.stack.length <= MAX_SCAN_DEPTH, 'nested: ' + nested.stack.length);
  assert.ok(adv.stack.length <= MAX_SCAN_DEPTH, 'advisor: ' + adv.stack.length);
  assert.equal(top.deep > 0 && nested.deep > 0 && adv.deep > 0, true, 'the rest is counted');
});

test('F5: a 100 KiB key or value keeps at most MAX_TOKEN_BYTES bytes', () => {
  const long = 'k'.repeat(100 * 1024);
  const top = new TopLevelFieldFinder('model'); top.push(Buffer.from('{"' + long));
  const nested = new NestedFieldFinder('output_config', 'effort'); nested.push(Buffer.from('{"' + long));
  const adv = new AdvisorModelFinder(); adv.push(Buffer.from('{"' + long));
  for (const f of [top, nested, adv]) assert.ok(f.buf.length <= MAX_TOKEN_BYTES, 'buf ' + f.buf.length);
});

test('F5: fields after containers deeper than the bound are still found, brackets in strings there ignored', () => {
  const n = MAX_SCAN_DEPTH + 40;
  const junk = deep(n) + '"]]]]}}}{{[["' + close(n);
  const body = '{"messages":' + junk + ',"tools":[{"name":"x","input_schema":' + deep(n, '{"a":') + '1' + close(n, '}') + '},'
    + '{"type":"advisor_20260301","model":"claude-opus-5-5"}],"output_config":{"effort":"high"},"model":"claude-fable-5"}';
  assert.equal(parseRequestModel(body), 'claude-fable-5');
  assert.equal(parseAdvisorModel(body), 'claude-opus-5-5');
  assert.equal(parseRequestEffort(body, 'anthropic'), 'high');
});

test('F5: overlong keys never match, and a following real key still does', () => {
  const body = '{"' + 'm'.repeat(MAX_TOKEN_BYTES + 10) + '":"no","model":"yes"}';
  assert.equal(parseRequestModel(body), 'yes');
  // a key that is the target followed by padding past the bound is not the target
  const padded = '{"model' + ' '.repeat(MAX_TOKEN_BYTES) + '":"no"}';
  assert.equal(parseRequestModel(padded), null);
  // the cut-off prefix of an overlong key is not that key, even when the prefix is the target itself
  const field = 'k'.repeat(MAX_TOKEN_BYTES);
  const f = new TopLevelFieldFinder(field);
  assert.equal(f.push(Buffer.from('{"' + field + 'k":"no"}')), null);
  assert.equal(new TopLevelFieldFinder(field).push(Buffer.from('{"' + field + '":"yes"}')), 'yes');
});

test('F5: a value longer than the bound reads as absent, not truncated', () => {
  assert.equal(parseRequestModel('{"model":"' + 'x'.repeat(MAX_TOKEN_BYTES + 1) + '"}'), null);
  assert.equal(parseRequestModel('{"model":"' + 'x'.repeat(MAX_TOKEN_BYTES) + '"}'), 'x'.repeat(MAX_TOKEN_BYTES));
  assert.equal(parseRequestEffort('{"output_config":{"effort":"' + 'h'.repeat(MAX_TOKEN_BYTES + 1) + '"}}', 'anthropic'), null);
  const adv = '{"tools":[{"type":"advisor_x","model":"' + 'm'.repeat(MAX_TOKEN_BYTES + 1) + '"}]}';
  assert.equal(parseAdvisorModel(adv), null);
});

test('F5: depth exactly at the bound behaves as before; one past is counted', () => {
  // root object + MAX_SCAN_DEPTH-1 arrays = MAX_SCAN_DEPTH frames: still stacked
  const atBound = '{"a":' + deep(MAX_SCAN_DEPTH - 1) + close(MAX_SCAN_DEPTH - 1) + ',"model":"m"}';
  const f = new TopLevelFieldFinder('model'); f.push(Buffer.from(atBound));
  assert.equal(f.value, 'm');
  const g = new TopLevelFieldFinder('model'); g.push(Buffer.from('{"a":' + deep(MAX_SCAN_DEPTH)));
  assert.equal(g.isObj.length, MAX_SCAN_DEPTH);
  assert.equal(g.deep, 1);
});

// xreview PR 142 r1 #4: an overlong bare scalar, and escapes split across chunks inside a counted-depth string
test('F5 r1: a bare scalar longer than the bound reads as absent', () => {
  const f = new TopLevelFieldFinder('stream');
  assert.equal(f.push(Buffer.from('{"stream":' + '1'.repeat(MAX_TOKEN_BYTES + 1) + ',"x":1}')), null);
  assert.ok(f.buf.length <= MAX_TOKEN_BYTES);
  assert.equal(new TopLevelFieldFinder('stream').push(Buffer.from('{"stream":true}')), 'true');
});

test('F5 r1: odd and even backslash runs split right before a quote inside a counted-depth string', () => {
  const n = MAX_SCAN_DEPTH + 5;
  for (const run of [1, 2, 3, 4]) {
    // the string holds `run` backslashes then a quote: odd escapes it (string continues), even closes it
    const inner = run % 2 === 1 ? '\\'.repeat(run) + '"]]]x' : '\\'.repeat(run);
    const body = '{"messages":' + deep(n) + '"' + inner + '"' + close(n) + ',"output_config":{"effort":"low"},'
      + '"tools":[{"type":"advisor_20260301","model":"adv-m"}],"model":"m"}';
    const buf = Buffer.from(body);
    const cut = buf.indexOf('\\'.repeat(run)) + run;   // split between the backslashes and the quote
    for (const mk of [() => new NestedFieldFinder('output_config', 'effort'), () => new TopLevelFieldFinder('model'), () => new AdvisorModelFinder()]) {
      const whole = mk(); whole.push(buf);
      const split = mk(); split.push(buf.subarray(0, cut)); split.push(buf.subarray(cut));
      assert.equal(split.value, whole.value, 'run ' + run + ': split equals whole');
    }
    const nested = new NestedFieldFinder('output_config', 'effort');
    nested.push(buf.subarray(0, cut)); nested.push(buf.subarray(cut));
    assert.equal(nested.value, 'low', 'run ' + run);
    const top = new TopLevelFieldFinder('model');
    top.push(buf.subarray(0, cut)); top.push(buf.subarray(cut));
    assert.equal(top.value, 'm', 'run ' + run);
    const adv = new AdvisorModelFinder();
    adv.push(buf.subarray(0, cut)); adv.push(buf.subarray(cut));
    assert.equal(adv.value, 'adv-m', 'run ' + run);
    const advWhole = new AdvisorModelFinder(); advWhole.push(buf);
    assert.equal(advWhole.value, 'adv-m', 'run ' + run + ' whole');
  }
});
