// callback.net, refused.
//
// Upstream signs an install in to callback.net here and keeps the accounts'
// tokens in a store there (credential-sync.js). This fork sends nothing
// there (offhost-refusal.js), so the sign-in, its token and every call
// are gone. What is left is what the rest of the code asks: where the sign-in
// file would be, whether there is a sign-in (never), and a call, which throws
// before it touches the network. credential-sync.js therefore stays dormant,
// and a token refresh is a plain one.

import { getConfigPath } from './config.js';
import { CALLBACK_REFUSAL } from './offhost-refusal.js';

/** Where a sign-in would be kept: a sibling of the config. A server does not start while it exists. */
export function getCallbackAuthPath() {
  const cfg = getConfigPath();
  return cfg.endsWith('.json') ? cfg.replace(/\.json$/, '.callback.json') : `${cfg}.callback`;
}

/**
 * The stored sign-in: always none, whatever the file holds.
 * @returns {Promise<null>}
 */
export async function loadCallbackToken() {
  return null;
}

/**
 * A call to callback.net: always refused, and nothing is sent.
 * @param {string} _method
 * @param {string} _path
 * @param {Record<string, any>|null} [_params]
 * @param {any} [_opts]
 * @returns {Promise<any>}
 */
export async function callbackApi(_method, _path, _params = null, _opts = {}) {
  throw new Error(CALLBACK_REFUSAL);
}

/** The same call as the signed-in user, which there never is. */
export const callbackCall = callbackApi;
