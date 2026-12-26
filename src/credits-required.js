// "Usage credits are required for this model." (W3x, port of upstream a10aab7
// by behaviour.)
//
// A plan that does not include a model family (Fable on a plan without it),
// or whose included allowance for the family is used up, answers a request
// for it with a 429 carrying `error.details.error_code: "credits_required"`
// and `x-should-retry: false`. It is about THIS account and THIS family:
// another account may serve the same request, and this one still serves the
// other families. The request path reads it here and fails the request over
// (server.js), and AccountManager.markFamilyRefused sits the account out of
// that family for a while.
//
// Not upstream's account-refusal.js / billing-error.js: the fork took neither
// (W2i left out markRefused), and only the 429 is classified here, the shape
// the brief names. A 400/402/403 carrying the same code keeps the path it has.

import { safeLine } from './safe-text.js';

/** Upstream's exact message for a plan-level credits refusal. */
export const CREDITS_REQUIRED_MESSAGE = 'Usage credits are required for this model.';

/**
 * Classify an upstream error body.
 *   - `{ model, reason, detail }`: the plan wants usage credits for the
 *     model's family; `reason` is 'allowance-spent' when upstream says the
 *     included allowance is used up, else 'not-in-plan'; `model` is the model
 *     upstream names, or null;
 *   - 'request': a credits refusal that is not about the plan and family
 *     (an option the request asked for), or one that does not say so plainly:
 *     relayed as it came, as before;
 *   - null: anything else.
 * Both the code and the "required for this model" wording are needed for a
 * family verdict: a named model alone does not tell a plan refusal from a paid
 * option (upstream's rule).
 * @param {number} status
 * @param {Uint8Array|null|undefined} body
 * @returns {{ model: string|null, reason: 'not-in-plan'|'allowance-spent', detail: string }|'request'|null}
 */
export function creditsRequiredRefusal(status, body) {
  if (status !== 429 || !body) return null;
  /** @type {any} */
  let parsed;
  try { parsed = JSON.parse(Buffer.from(body).toString('utf8')); } catch { return null; }
  const error = parsed?.error;
  if (!error || typeof error !== 'object') return null;
  const details = error.details && typeof error.details === 'object' ? error.details : null;
  const message = typeof error.message === 'string' ? error.message : '';
  const exact = message === CREDITS_REQUIRED_MESSAGE;
  if (details?.error_code !== 'credits_required') return exact ? 'request' : null;
  if (!/required for this model/i.test(message)) return 'request';
  const model = typeof details.model === 'string' && details.model.trim() ? details.model : null;
  return {
    model,
    reason: details.exhausted_included_allowance === true ? 'allowance-spent' : 'not-in-plan',
    detail: safeLine(message, 200) || CREDITS_REQUIRED_MESSAGE,
  };
}
