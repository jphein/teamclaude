import { test } from 'node:test';
import assert from 'node:assert/strict';
import { API_PRICES, priceFor, usdFor } from '../src/api-prices.js';

// The overflow's daily spend cap prices each answer at the published per-model list
// price. One table; an unknown model is priced as the dearest row, so the cap errs early.

test('the table: per million tokens, input and output, for the current model ids', () => {
  assert.deepEqual(API_PRICES['claude-opus-5-5'].slice(0, 2), [4, 20]);
  assert.deepEqual(API_PRICES['claude-fable-5-2'].slice(0, 2), [8, 40]);
  assert.deepEqual(API_PRICES['claude-fable-5-1'].slice(0, 2), [10, 50]);
  assert.deepEqual(API_PRICES['claude-sonnet-5-5'].slice(0, 2), [2, 10]);
  assert.deepEqual(API_PRICES['claude-haiku-5-5'].slice(0, 2), [0.5, 2.5], 'the dearer long-prompt tier: the cap errs early');
  for (const [id, row] of Object.entries(API_PRICES)) {
    assert.equal(row.length, 4, id);
    for (const v of row) assert.ok(Number.isFinite(v) && v >= 0, id);
  }
});

test('priceFor: an exact id, a context suffix, a family prefix, else the dearest row', () => {
  assert.equal(priceFor('claude-opus-5-5'), API_PRICES['claude-opus-5-5']);
  assert.equal(priceFor('claude-opus-5-5[1m]'), API_PRICES['claude-opus-5-5']);
  const unknownOpus = priceFor('claude-opus-9-9');
  assert.deepEqual([...unknownOpus], [5, 25, 6.25, 0.5], 'an unlisted Opus is priced as the dearest listed Opus, not the dearest model');
  const dearest = Math.max(...Object.values(API_PRICES).map((r) => r[1]));
  assert.equal(priceFor('some-new-model')[1], dearest);
  assert.equal(priceFor(null)[1], dearest);
});

test('usdFor: input, output, cache write and cache read at their rates', () => {
  const [i, o, w, r] = API_PRICES['claude-opus-5-5'];
  const usd = usdFor('claude-opus-5-5', { input_tokens: 1_000_000, output_tokens: 1_000_000, cache_creation_input_tokens: 1_000_000, cache_read_input_tokens: 1_000_000 });
  assert.ok(Math.abs(usd - (i + o + w + r)) < 1e-9, String(usd));
  assert.ok(Math.abs(usdFor('claude-opus-5-5', { input_tokens: 100, output_tokens: 7 }) - (100 * 4 + 7 * 20) / 1e6) < 1e-12);
  assert.equal(usdFor('claude-opus-5-5', null), 0);
  assert.equal(usdFor('claude-opus-5-5', { input_tokens: -5, output_tokens: 'x' }), 0);
});
