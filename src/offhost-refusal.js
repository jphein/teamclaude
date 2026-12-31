// Nothing this proxy handles goes to anyone but the model providers it routes
// to: no prompt, no response, no account name, no hostname. That is this fork's rule, and here is
// where it is kept, in code rather than in a setting.
//
// Upstream has two features that send some of that to callback.net:
//   * `--log-upload` (KarpelesLab 11d7c9cb) ships the request logs, which hold
//     whole prompts and responses, labelled with the account and the hostname;
//   * the credential sync keeps the accounts' tokens in a store there.
// The first was never taken here, and the second's sign-in is gone
// (callback-auth.js). Asking for either stops the process: at argument parse
// for any command, and again before a listener is made (createProxyServer), so
// that an upstream sync cannot bring one back without a test turning red.
//
// Presence is enough, whatever the value: `=0` or an empty value is still a
// sign that someone expects the feature. Names are reported, never values.

import { lstatSync } from 'node:fs';
import { ENV_PREFIX, LEGACY_ENV_PREFIX } from './brand.js';

const RULE = 'This build sends no prompts, responses, account names or hostnames to anyone but the model providers it routes to';

export const CALLBACK_REFUSAL = `[TeamClaude] Refused: callback.net is not used here, not to sign in and not to sync. ${RULE}, and there is no setting that turns this off.`;

/** `--log-upload`, `logUpload`, `LOG_UPLOAD_DIR`: one name, whatever its case and separators. @param {string} name */
const isLogUpload = (name) => name.toLowerCase().replace(/[-_]/g, '').startsWith('logupload');

/** @param {string} name */
function isRefusedVariable(name) {
  const prefix = [ENV_PREFIX, LEGACY_ENV_PREFIX].find((p) => name.startsWith(p));
  if (!prefix) return false;
  const rest = name.slice(prefix.length);
  // What the upload reads its address from; the credential sync did too.
  return isLogUpload(rest) || rest === 'CALLBACK_API_BASE';
}

/** Every refused key in the config, as a dotted path. @param {unknown} value @param {string} [at] @returns {string[]} */
function refusedKeys(value, at = '') {
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, inner]) => [
    ...(!Array.isArray(value) && isLogUpload(key) ? [at + key] : []),
    ...refusedKeys(inner, `${at}${key}.`),
  ]);
}

/** Whether anything is at `path`, a dangling link included. What cannot be looked at counts as there. @param {string} path */
function present(path) {
  try {
    lstatSync(path);
    return true;
  } catch (/** @type {any} */ err) {
    return err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR';
  }
}

/**
 * What asks for something this fork refuses, one phrase each; empty when nothing does.
 *
 * @param {{ args?: string[], env?: NodeJS.ProcessEnv, config?: unknown, syncFile?: string|null }} what
 * @returns {string[]}
 */
export function offhostRequests({ args = [], env = {}, config = null, syncFile = null }) {
  return [
    ...args.filter((a) => a.startsWith('-')).map((a) => a.split('=')[0]).filter(isLogUpload).map((a) => `the option ${a}`),
    ...Object.keys(env).filter(isRefusedVariable).map((n) => `the environment variable ${n}`),
    ...refusedKeys(config).map((k) => `the config key ${k}`),
    ...(syncFile && present(syncFile) ? [`the callback.net sign-in file ${syncFile} (it is left as it is: remove it by hand)`] : []),
  ];
}

/**
 * Throws when anything asks for it. The message is complete: a caller that
 * exits prints it as it is.
 *
 * @param {Parameters<typeof offhostRequests>[0]} what
 */
export function refuseOffhost(what) {
  const found = offhostRequests(what);
  if (found.length) throw new Error(`[TeamClaude] Refusing to run: found ${found.join('; ')}. ${RULE}. Remove it and start again.`);
}
