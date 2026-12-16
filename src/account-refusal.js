// An account Anthropic has put on hold (upstream ef77a3c, #614; adapted, W3c).
//
// The token endpoint refuses the refresh of a held account with an OAuth error
// whose `error_description` is `account_on_hold`, under `invalid_grant` or
// `access_denied`, and an `error_uri` to appeal at. A re-login does not lift a
// hold, so status, the dashboard, MCP get_status and the client's error say
// "on hold" with the appeal link, not "needs a re-login".
//
// Fork: the hold is a NAME only. What happens to the token is unchanged (Sen
// 2026-12-15 09:09): under `invalid_grant` it is taken for dead, as every
// invalid_grant is; under `access_denied` it is kept, and its renewal paused
// as for any 4xx that does not refuse the grant (oauth.js isRefreshRejection).
// The account carries the hold beside `errorReason` (`account.hold`, status
// `accounts[].hold`), so `errorReason.code` keeps meaning what it did for the
// readers that key on it (the reauth-ask timer, the persisted rejection).
//
// Not ported from upstream's module: accountRefusal / isRefused /
// markRefused, which take an account out of rotation over a 400 or 403 the
// MESSAGES API answers (server.js forwardRequest). That changes serving, and
// is outside W3c's row.

import { safeLine } from './safe-text.js';

/** The OAuth `error_description` of a hold. */
export const ACCOUNT_ON_HOLD = 'account_on_hold';

/** Where to appeal when upstream names no usable link (as Claude Code does). */
export const DEFAULT_APPEAL_URL = 'https://claude.ai/restricted';

// A link is shown to the operator as upstream's, so only a plain https link on
// Anthropic's own hosts: no port or credentials, and not too long. Only its
// scheme, host and path are kept: a query or fragment is dropped, since an
// allowed host says nothing about what the rest of the URL carries (xreview
// r1 #1); the caller also refuses a path holding a token it sent. What is
// kept is checked character by character, and anything else fails closed to
// the default link:
//   - the host must be a plain DNS name, lowercase letters, digits and inner
//     hyphens in dot-separated labels of at most 63 (DNS_HOST), BEFORE the
//     suffix test: the URL parser lets a `"` into a host, so
//     `https://x".anthropic.com/` would pass the suffix alone (xreview r3 #1);
//   - the path must be letters, digits and / _ . - only, at most 200 of them
//     (PLAIN_PATH): no percent escape, since an encoded token compares unequal
//     to the token (r2 #1).
// So a kept link is made of [a-z0-9.-] in its host and [A-Za-z0-9/_.-] in its
// path, after `https://`, and of nothing else.
const DNS_HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const PLAIN_PATH = /^\/[A-Za-z0-9\/_.-]{0,200}$/;
const LINK_HOSTS = new Set(['claude.ai', 'platform.claude.com', 'portal.anthropic.com']);
const LINK_DOMAINS = ['claude.ai', 'anthropic.com'];

/**
 * `candidate` as a link to show the operator (scheme, host and path only), or
 * null when it is not one.
 * @param {unknown} candidate
 * @returns {string|null}
 */
export function anthropicLink(candidate) {
  if (typeof candidate !== 'string') return null;
  let url;
  try { url = new URL(candidate); } catch { return null; }
  const host = url.hostname;
  if (!DNS_HOST.test(host)) return null;
  const anthropic = LINK_HOSTS.has(host) || LINK_DOMAINS.some(d => host === d || host.endsWith(`.${d}`));
  const plain = url.protocol === 'https:' && !url.username && !url.password && !url.port && PLAIN_PATH.test(url.pathname);
  return anthropic && plain ? `https://${host}${url.pathname}` : null;
}

/**
 * The link to show for a hold, or the default one when it holds any of
 * `secrets` (the tokens that were sent): a path on an allowed host can still
 * carry one (xreview r1 #1).
 * @param {string} link
 * @param {Array<string|null|undefined>} secrets
 * @returns {string}
 */
export function appealLinkWithout(link, secrets) {
  const safe = anthropicLink(link);
  if (!safe) return DEFAULT_APPEAL_URL;
  // The link as shown and its path decoded: PLAIN_PATH already admits no
  // escape, and this is the second lock on it (xreview r2 #1). A path that
  // does not decode is refused too.
  /** @type {string} */
  let decoded;
  try { decoded = decodeURIComponent(new URL(safe).pathname); } catch { return DEFAULT_APPEAL_URL; }
  const holds = (/** @type {unknown} */ s) => typeof s === 'string' && s !== '' && (safe.includes(s) || decoded.includes(s));
  return secrets.some(holds) ? DEFAULT_APPEAL_URL : safe;
}

/**
 * `since` when it makes a valid Date, else `now`: a stored hold is read from
 * outside this process, and 1e300 is a finite number that no Date can hold
 * (toISOString throws; xreview r1 #2).
 * @param {unknown} since
 * @param {number} now
 * @returns {number}
 */
function validSince(since, now) {
  return typeof since === 'number' && Number.isFinite(new Date(since).getTime()) ? since : now;
}

/**
 * The appeal link of a token-endpoint refusal that says the account is on
 * hold, or null when it does not say so. `oauth` is the parsed OAuth error
 * (oauth.js oauthErrorOf, either shape).
 * @param {{ code: unknown, description: unknown, uri: unknown }|null|undefined} oauth
 * @returns {string|null}
 */
export function holdAppealUrl(oauth) {
  if (!oauth || (oauth.code !== 'invalid_grant' && oauth.code !== 'access_denied') || oauth.description !== ACCOUNT_ON_HOLD) return null;
  return anthropicLink(oauth.uri) ?? DEFAULT_APPEAL_URL;
}

/**
 * @typedef {{ code: 'account_on_hold', detail: string, link: string, since: number, grant: 'invalid_grant'|'access_denied' }} AccountHold
 * `grant`: the OAuth error it came under, which says what became of the token
 * (invalid_grant: dead, a sign-in is needed once the hold lifts; access_denied:
 * kept, and its renewal is tried again).
 */

/**
 * The hold an account carries, from the link its refusal gave.
 * @param {string} link
 * @param {'invalid_grant'|'access_denied'} grant
 * @param {number} [now]
 * @returns {AccountHold}
 */
export function accountHold(link, grant, now = Date.now()) {
  const since = validSince(now, Date.now());
  return { code: ACCOUNT_ON_HOLD, detail: `Your account is on hold and can't use Claude Code. View details or appeal: ${link}`, link, since, grant };
}

/**
 * A saved or reported hold, checked, or null when it is not one: the state
 * file and the status payload are read from outside this process.
 * @param {unknown} value
 * @returns {AccountHold|null}
 */
export function knownHold(value) {
  const h = /** @type {Record<string, any>|null} */ (value && typeof value === 'object' ? value : null);
  if (!h || h.code !== ACCOUNT_ON_HOLD) return null;
  const link = anthropicLink(h.link) ?? DEFAULT_APPEAL_URL;
  const grant = h.grant === 'access_denied' ? 'access_denied' : 'invalid_grant';
  return { ...accountHold(link, grant, validSince(h.since, Date.now())) };
}

/**
 * The words status and the client's error use for a held account.
 * @param {{ hold?: AccountHold|null, errorReason?: { remedy?: string }|null }} account
 * @returns {string|null}
 */
export function holdText(account) {
  const hold = knownHold(account?.hold);
  if (!hold) return null;
  const after = hold.grant === 'invalid_grant'
    ? `once it is lifted, run: ${safeLine(account.errorReason?.remedy || 'teamclaude login', 40)}`
    : 'its token is kept, and renewal is tried again';
  return `on hold upstream: ${safeLine(hold.detail, 200)} — ${after}`;
}
