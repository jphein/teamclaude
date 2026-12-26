// Published Anthropic API list prices, USD per million tokens, for the API-key
// overflow's daily spend cap (overflow.dailyUsdCap). One table, read by nothing
// else. Each row: [input, output, cache write (5-minute), cache read].
//
// Input and output are the published first-party rates (as published on
// 2026-12-10). Cache writes are priced at 1.25x input, the 5-minute rate; cache
// reads at the published figure where one is stated, else 0.1x input. Where a
// model has a dearer long-prompt tier (Claude Haiku 5.5 past 100K tokens), the
// dearer tier is used. The cap is a ceiling on spend, so every rounding errs
// towards stopping early, and a model not listed is priced as the dearest row
// of its family, or of the whole table.

/** @type {Readonly<Record<string, readonly [number, number, number, number]>>} */
export const API_PRICES = Object.freeze({
  'claude-fable-5-2': [8, 40, 10, 0.2],
  'claude-mythos-5-2': [8, 40, 10, 0.2],
  'claude-fable-5-1': [10, 50, 12.5, 1],
  'claude-mythos-5-1': [10, 50, 12.5, 1],
  'claude-fable-5': [10, 50, 12.5, 1],
  'claude-mythos-5': [10, 50, 12.5, 1],
  'claude-opus-5-6': [4, 20, 5, 0.2],
  'claude-opus-5-5': [4, 20, 5, 0.2],
  'claude-opus-5': [5, 25, 6.25, 0.5],
  'claude-opus-4-8': [5, 25, 6.25, 0.5],
  'claude-opus-4-7': [5, 25, 6.25, 0.5],
  'claude-opus-4-6': [5, 25, 6.25, 0.5],
  'claude-sonnet-5-6': [2, 10, 2.5, 0.1],
  'claude-sonnet-5-5': [2, 10, 2.5, 0.1],
  'claude-sonnet-5': [2, 10, 2.5, 0.2],
  'claude-sonnet-4-6': [3, 15, 3.75, 0.3],
  'claude-haiku-5-5': [0.5, 2.5, 0.625, 0.05],
  'claude-haiku-4-5': [1, 5, 1.25, 0.1],
});

const FAMILIES = ['claude-fable', 'claude-mythos', 'claude-opus', 'claude-sonnet', 'claude-haiku'];

/**
 * The dearest row of `rows`, compared on every column.
 * @param {Array<readonly [number, number, number, number]>} rows
 * @returns {readonly [number, number, number, number]}
 */
function dearest(rows) {
  const top = (/** @type {0|1|2|3} */ i) => Math.max(...rows.map((r) => r[i]));
  return [top(0), top(1), top(2), top(3)];
}
const DEAREST = dearest(Object.values(API_PRICES));

/**
 * The price row for `model`: the exact id (a trailing "[1m]"-style context tag
 * ignored), else the dearest row of its family, else the dearest row of all.
 * @param {string|null|undefined} model
 */
export function priceFor(model) {
  const id = typeof model === 'string' ? model.replace(/\[[^\]]*\]$/, '').trim() : '';
  if (id && Object.prototype.hasOwnProperty.call(API_PRICES, id)) return API_PRICES[id];
  const fam = FAMILIES.find((f) => id.startsWith(f));
  if (fam) return dearest(Object.entries(API_PRICES).filter(([k]) => k.startsWith(fam)).map(([, r]) => r));
  return DEAREST;
}

/**
 * The list price in USD of one answer's usage.
 * @param {string|null|undefined} model @param {Record<string, unknown>|null|undefined} usage
 */
export function usdFor(model, usage) {
  if (!usage || typeof usage !== 'object') return 0;
  const n = (/** @type {unknown} */ v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  const [i, o, w, r] = priceFor(model);
  return (n(usage.input_tokens) * i + n(usage.output_tokens) * o + n(usage.cache_creation_input_tokens) * w + n(usage.cache_read_input_tokens) * r) / 1e6;
}
