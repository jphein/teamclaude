import http from 'node:http';
import { validName as validAccountName } from './add-account.js';
import { failoverPolicy, failoverEligibility, bodyForFailover, prepareForClaude, countLocalTokens, estimateInputTokens, MIN_ANSWER_TOKENS, FailoverState, createFailoverRewriter, rewriteFailoverJson, FAILOVER_JSON_LIMIT } from './failover.js';
import { FableStats } from './fable-policy.js';
import { overflowPolicy, overflowAllowsClient, overflowAllowsModel, overflowModelFor, readOverflowKey, isOverflowPath, overflowHeaders, overflowFailure, plainJsonBody, UsageTap, RouteStats, API_ORIGIN, OVERFLOW_HEADER } from './api-overflow.js';
import { TunnelStats } from './tunnel-stats.js';
import { FAMILIES, familyPolicy, rewriteFamilyBody, familyModelIn, isFamilyModel, clientAllowed, FamilyStats, isFamilyRefusal, requestModelAsRead } from './family-policy.js';
import https from 'node:https';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createUiTicketStore } from './ui-ticket.js';
import { createSsoGate, stripFrontProxyHeaders } from './sso.js';
import { ssoForbiddenChanges, SSO_EDITABLE, SSO_EDITABLE_ACCOUNT } from './settings.js';
import { createWriteStream, writeSync } from 'node:fs';
import { ensurePrivateDir, NEW_LOG_FILE_FLAGS } from './private-dir.js';
import { readFile, readdir, stat, unlink } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { ensureCerts, createConnectHandler, mitmHosts, proxyAuthorizationAuth, describeCa } from './mitm.js';
import { resolveSigil } from './version-sigil.js';
import { loopbackPeerIsUs, settleLoopbackPeer } from './loopback-peer.js';
import { patchAccountUuid } from './account-uuid-rewrite.js';
import { sanitizeToolPairs } from './tool-pair-sanitize.js';
import { sanitizeCacheControl, cacheControlSubfieldsToStrip } from './cache-control-sanitize.js';
import { sanitizeContentBlocks, contentBlockTypesToStrip } from './content-block-sanitize.js';
import { parseRequestModel, parseAdvisorModel, isoOrNull, OPERATOR_CAP_REASONS } from './account-manager.js';
import { isTokenExpired } from './oauth.js';
import { TopLevelFieldFinder, modelFamily, modelGlobMatches, parseRequestEffort, parseRequestStream } from './model.js';
import { creditsRequiredRefusal } from './credits-required.js';
import { conversationDigest, pinKeyFor } from './conversation.js';
import { BodyWriter, truncationNote } from './request-log.js';
import { upstreamFetch, upstreamPoolStatus, readResponseBytes, resolveHeadersTimeout, inspectBody } from './upstream-fetch.js';
import { cachedLookup } from './dns-cache.js';
import { applyAuthHeaders, upstreamFor, rewritesBody, defaultHeadersTimeoutFor, providerForPath, providerForHost, interceptHostsFor, providerOf, isSubscriptionAccount, canServeProvider, DEFAULT_PROVIDER, PROVIDERS } from './provider.js';
import { tunnelTls } from './sx.js';
import { createEgressGuard } from './egress-guard.js';
import { isRoutingFailure, describeRouting } from './account-routing.js';
import { safeLine, terminalLine } from './safe-text.js';
import { upstreamErrorType, isJsonContentType } from './error-type.js';
import { bodyBudget, holdFor, resolveBodyBudgetBytes } from './body-budget.js';
import { forwardRefusal, guardedLookup, FORBIDDEN_FORWARD } from './forward-target.js';
import { renderDashboardHtml, dashboardCsp, injectUiHelpers, uiCsp } from './dashboard.js';
import { createUsageRecorder, resolveUsageDimensions, usageDimensionHeaderNames } from './client-usage.js';
import { responsesEventUsage, isResponsesBody, normalizeResponsesUsage } from './responses-usage.js';
import { classificationPath } from './classification-path.js';
import { resolveLogSource, resolveRestartMethod, startRestartCommand, tailFile, EXIT_FOR_RESTART } from './service-control.js';
import { serveManagementMcp } from './mcp-tools.js';
import { codexSpentWindows, isAccountWideCodexWindow } from './codex-quota.js';
import { atomicConfigUpdate } from './config.js';
import { removeAccountGuarded, RemovalError } from './account-removal.js';
import { ConfigOpError, QUOTA_BUCKETS, setAccountThreshold, setBucketThresholds, thresholdRatio, thresholdTable } from './config-ops.js';
import { envVar, legacyControlUrl } from './brand.js';
import { parseRequestJson } from './request-json.js';
import { createDrainState, DRAIN_RETRY_AFTER_SECONDS } from './drain.js';
import { CALLER_KINDS } from './routing-events.js';
import { getCallbackAuthPath } from './callback-auth.js';
import { refuseOffhost } from './offhost-refusal.js';
import { isIP } from 'node:net';
/** @typedef {import('./types.js').CodedError} CodedError */


export const HOP_BY_HOP_HEADERS = new Set([
  'host', 'connection', 'keep-alive', 'transfer-encoding',
  'te', 'trailer', 'upgrade', 'proxy-authorization', 'proxy-authenticate',
]);

// Headers added by a reverse proxy in front of teamclaude (Caddy, nginx,
// Envoy, Tailscale Serve). They describe the inbound hop to this proxy and are
// consumed here (e.g. isForwardedRequest); forwarding them upstream leaks the
// operator's internal hostname and client/LAN IP to external providers and
// undercuts per-account egress routing.
/** @param {string} name */
export function isProxyForwardedHeader(name) {
  return name.startsWith('x-forwarded-') || name === 'x-real-ip' || name === 'forwarded' || name === 'via';
}
// Path prefix for the deprecated URL-based account pin (superseded by TC_ACCT).
const PIN_PREFIX = '/tc-acct/';
// How long a failed /ui page read is held before the next attempt.
const UI_RETRY_MS = 60_000;
// How long one /teamclaude/restart blocks another (the process normally dies
// well inside it; if not, the restart did not happen and may be retried).
const RESTART_RETRY_MS = 30_000;

/**
 * Does the request path carry a dot-segment (`.` or `..`, in any percent-encoded
 * spelling, on either slash)?
 *
 * Every path classification in the listener — the Codex pool, the
 * client-credential relay, the `/tc-acct/` pin — is a prefix test, while the
 * path itself is forwarded verbatim and resolved elsewhere. So
 * `/backend-api/codex/../conversations` classifies as Codex and reaches
 * chatgpt.com as `/backend-api/conversations`, pooled token attached;
 * `/v1/messages/../../api/oauth/profile` does not start with `/api/oauth/`,
 * takes the pool path, and reaches the profile endpoint with a rotated token —
 * the exact thing the relay exists to prevent for the literal path. No client
 * of ours ever sends such a path; refusing the request is the whole fix.
 *
 * Read on the classification path, which is decoded once and has its
 * backslashes folded (the URL parser treats one as a slash for http(s), so
 * `new URL()` folds it on the way out too). `..%2f..%2f` and `..\..\` are
 * therefore the same request as `../../` here, as they are to whatever
 * resolves them — and splitting on `/` alone is enough, since no separator
 * survives classificationPath in any other spelling.
 */
export function hasDotSegment(url) {
  return classificationPath(url).split('/').some((s) => s === '.' || s === '..');
}
const INLINE_RETRY_AFTER_MAX_SECONDS = 15;
// How long the proxy will absorb a rate-limit 429's retry-after inline (waiting
// on the SAME account) before surfacing a 429 + retry-after to the client. A
// rate-limit 429 never rotates accounts (that just moves the burst); it pauses
// the account so concurrent requests wait, then retries the same account.
const RATE_LIMIT_ABSORB_MAX_SECONDS =
  Number(envVar('RATE_LIMIT_ABSORB_MAX_SECONDS')) || 60;
// How long to wait before the one retry of a headerless 429 — a 429 carrying no
// retry-after and no anthropic-ratelimit-* headers at all.
//
// Observed over a 32-minute window on a live fleet: these land about once every
// 8 minutes on Fable traffic and never on any other model; they follow the
// request onto whichever account the failover hop moves it to; consecutive
// refusals arrive 0.6-0.8s apart; and the client's own retry, after the 2m 38s
// backoff Claude Code applies, usually succeeds.
//
// 2s is chosen against those numbers rather than measured from them — nothing
// observed says how long the limit actually lasts. It sits above the 0.6-0.8s
// the hop already re-asked across and was refused, and far below the backoff the
// client would otherwise serve out. That is the entire argument for it, which is
// why it is an env var: TEAMCLAUDE_HEADERLESS_429_RETRY_DELAY_MS.
//
// One delay, not a ladder: the limit's window is unknown, and a second guess at
// it would cost the client the wait without evidence that it helps. So the worst
// case is the retry being refused too, and the client getting the 429 it gets
// today about 2s later.
const DEFAULT_HEADERLESS_429_RETRY_DELAY_MS = 2000;

/**
 * The wait before a headerless 429 is re-asked, in ms — or 0 for "do not retry".
 *
 * 0 is a setting, not a missing value: an operator who would rather have the
 * 429 at once than have the transient absorbed needs a way to say so, and a
 * delay of nothing is the natural spelling. Unset, empty, negative or
 * unparseable all mean the default, so a typo cannot switch the retry off.
 *
 * @returns {number}
 */
function resolveHeaderless429RetryDelayMs() {
  const raw = envVar('HEADERLESS_429_RETRY_DELAY_MS');
  if (raw == null || raw.trim() === '') return DEFAULT_HEADERLESS_429_RETRY_DELAY_MS;
  const env = Number(raw);
  if (env === 0) return 0;
  return env > 0 ? env : DEFAULT_HEADERLESS_429_RETRY_DELAY_MS;
}
const OAUTH_ENTITLEMENT_ERROR_CODE = 'oauth_not_allowed_for_organization';
const OAUTH_VERIFICATION_ERROR_CODE = 'verification_required';
// A token missing a scope the endpoint needs (see isOAuthScopeInsufficient).
const OAUTH_SCOPE_ERROR_CODE = 'oauth_scope_insufficient';
const ERROR_BODY_INSPECTION_LIMIT = 64 * 1024;
// How long an idle keep-alive connection is held open.
//
// Node's default is 5s, but a client's connection pool may hold the same socket
// far longer, and whoever closes first wins: when the server does, the client
// finds out only by writing to a socket that is already gone, which surfaces as
// a request that fails in ~130ms with no upstream involvement. The Codex
// sidecar is such a client — reqwest's pool_idle_timeout defaults to 90s and it
// never overrides it — so outlive the longest pool and let the client always be
// the one to close. headersTimeout bounds an in-progress request's headers, not
// the idle gap between them (measured), so it is deliberately left alone.
export const KEEP_ALIVE_TIMEOUT_MS = 120_000;

// The `unavailableReason` verdicts a redeemed Codex reset credit actually
// clears, and therefore the only ones worth spending one over. A redemption
// re-reads the account's quota and drops its rate-limit hold, which answers
// exactly these two; every other reason survives it untouched — an operator's
// own decision (disabled, capped), a credential or policy problem (error,
// entitlement), or an eligibility rule (route) that no quota window governs.
const RESET_CLEARS = new Set(['quota', 'throttled']);
// The same for a banked Claude usage-limit reset, which also clears the windows
// behind upstream's own `rejected` verdict.
const CLAUDE_RESET_CLEARS = new Set(['quota', 'throttled', 'upstream-rejected']);

/**
 * The structured `error.details.error_code` of an upstream error body, or null.
 * @param {Uint8Array} body
 */
function upstreamErrorCode(body) {
  try {
    return JSON.parse(Buffer.from(body).toString('utf8'))?.error?.details?.error_code ?? null;
  } catch {
    return null;
  }
}

/** Classify only the structured organization-policy denial observed upstream.
 * Message text and generic permission errors are deliberately not enough. */
export function isOAuthEntitlementDenied(body) {
  return upstreamErrorCode(body) === OAUTH_ENTITLEMENT_ERROR_CODE;
}

/** A 403 about the token's scopes, not the account: a `claude setup-token`
 * token carries user:inference only, and Claude Code's bootstrap, settings and
 * connector-registry calls need user:profile, so every such account draws one.
 * @param {Uint8Array} body */
export function isOAuthScopeInsufficient(body) {
  return upstreamErrorCode(body) === OAUTH_SCOPE_ERROR_CODE;
}

/** A 401 about the token's scopes, not the credential: "OAuth token lacks a
 * scope this endpoint accepts". Upstream gives that one as `error.reason`,
 * not in `error.details` (#795); the 403's `error.details.error_code` is
 * accepted too, so either shape is read the same.
 * @param {Uint8Array} body */
export function isOAuthScope401(body) {
  try {
    const error = JSON.parse(Buffer.from(body).toString('utf8'))?.error;
    return error?.reason === OAUTH_SCOPE_ERROR_CODE || error?.details?.error_code === OAUTH_SCOPE_ERROR_CODE;
  } catch {
    return false;
  }
}

/** The account-level identity-verification hold: a 403 whose token is valid and
 * which names the portal the operator must visit. `null` for any other 403, so
 * the generic credential-refusal path keeps its wording (upstream c17f0e7).
 * @param {any} body  the raw 403 body, as readErrorBody returns it
 * @returns {{ url: string|null }|null}
 */
export function oauthVerificationHold(body) {
  try {
    const details = JSON.parse(Buffer.from(body).toString('utf8'))?.error?.details;
    if (details?.error_code !== OAUTH_VERIFICATION_ERROR_CODE) return null;
    // An alternate upstream is configurable, and this URL reaches the log and
    // the client's 502: keep it only when it is a well-formed https link.
    let url = null;
    if (typeof details.remediation_url === 'string') {
      try {
        const parsed = new URL(details.remediation_url);
        if (parsed.protocol === 'https:') url = parsed.href;
      } catch { /* not a URL */ }
    }
    return { url };
  } catch {
    return null;
  }
}

/** Upstream's own message for a refusal, bounded for the status payload.
 * @param {Buffer} body */
function upstreamErrorMessage(body) {
  try {
    const message = JSON.parse(Buffer.from(body).toString('utf8'))?.error?.message;
    return typeof message === 'string' ? safeLine(message, 200) || null : null;
  } catch {
    return null;
  }
}

// The activity line's and the ledger's name for an upstream error (W3e, ec8c975):
// only for a non-2xx JSON answer the proxy already holds whole, at most
// ERROR_BODY_INSPECTION_LIMIT bytes, and only its plain `error.type` word
// (src/error-type.js). It reads `body` and never changes it, so what the client
// gets is untouched. Every terminal branch that relays such a buffered body
// calls this one guard (xreview r1 #2: the family-403 branch did not).
/** @param {any} ctx @param {number} status @param {Uint8Array|null|undefined} body @param {string|null|undefined} contentType */
function noteErrorType(ctx, status, body, contentType) {
  if (status >= 400 && body && body.byteLength <= ERROR_BODY_INSPECTION_LIMIT && isJsonContentType(contentType)) {
    ctx.errorType = upstreamErrorType(body);
  }
}

/**
 * The upstream response headers a client is given: not the connection-specific
 * ones (most would make writeHead throw, behind the MITM's h2 server above all;
 * see CONNECTION_SPECIFIC_HEADERS), not our own correlation header (set before
 * this head by the listener: an upstream copy would win the merge), not the
 * encoding and length (fetch may decompress), and not the per-org billing state
 * when stripOverageHeaders is on (see isOverageHeader). One rule for the relay
 * and for an answer held and relayed later (W3x, upstream a10aab7).
 * @param {Headers} headers
 * @param {Record<string, any>} ctx
 * @returns {Record<string, string>}
 */
function relayableHeaders(headers, ctx) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [key, value] of headers.entries()) {
    if (CONNECTION_SPECIFIC_HEADERS.has(key) || key === CORRELATION_HEADER) continue;
    if (key === 'content-encoding' || key === 'content-length') continue;
    if (ctx.stripOverage === true && isOverageHeader(key)) continue;
    out[key] = value;
  }
  return out;
}

/** The operator's name for the family a usage-credits hold is about.
 * @param {string} model */
function creditsLabel(model) {
  const family = modelFamily(model);
  return family === 'other' ? safeLine(model, 64) : family.charAt(0).toUpperCase() + family.slice(1);
}

/**
 * Relay a held usage-credits refusal (upstream's own 429) to the client whose
 * request drew it: every account that could take the request sits out the
 * model's family, so no wait or reset here serves it sooner.
 * @param {import('node:http').ServerResponse} res
 * @param {Record<string, any>} ctx
 * @param {{ status: number, headers: Record<string, string>, body: Uint8Array|null, contentType: string|null }} answer
 */
function respondCreditsRequired(res, ctx, answer) {
  ctx.status = answer.status;
  ctx.delivered = true;   // upstream's answer, relayed: see answeredStatus
  ctx.account = ctx.account || '(usage credits required)';
  noteErrorType(ctx, answer.status, answer.body, answer.contentType);
  if (res.headersSent || clientGone(res)) return;
  res.writeHead(answer.status, answer.headers);
  res.end(answer.body ?? '');
}

/**
 * Whether `account` may take the one re-check a pool held for usage credits
 * sends: its provider's, not paused, and with the holds set aside nothing else
 * keeps it out. Asked when the re-check is chosen and again after admission,
 * since another request can pause or throttle it while this one waits (W3x r1).
 * @param {import('./account-manager.js').AccountManager} am
 * @param {Record<string, any>} account
 * @param {Record<string, any>} ctx
 */
function canRecheckFamily(am, account, ctx) {
  if (!canServeProvider(account, ctx.provider || DEFAULT_PROVIDER) || am.isPaused(account.index)) return false;
  return am.unavailableReason(account, ctx.model, ctx.advisorModel, { ignoreFamilyHold: true }) == null;
}

// Error payloads are normally tiny, but an alternate upstream is configurable.
// Bound the diagnostic read so a hostile chunked 403 cannot make the proxy buffer
// an arbitrary response merely to decide whether it should quarantine an account.
async function readErrorBody(body, limit = ERROR_BODY_INSPECTION_LIMIT) {
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, length);
      length += value.byteLength;
      if (length > limit) {
        await reader.cancel();
        return null;
      }
      chunks.push(Buffer.from(value));
    }
  } catch {
    await reader.cancel().catch(() => {});
    return null;
  } finally {
    reader.releaseLock();
  }
}

// Response header names that are connection-specific, dropped from the
// upstream's response on every path that copies its headers to the client
// (relayUpgrade's 101 head aside, where connection and upgrade are the
// answer). They describe the hop to the upstream, not the one to the client,
// and most of them also make the client response's writeHead throw.
// Measured on Node 24: Http2ServerResponse.writeHead (the MITM's h2 server)
// throws on keep-alive, transfer-encoding, upgrade, proxy-connection and
// http2-settings, on te with any value but "trailers", and on connection:
// trailers; any other connection value it drops itself, with a warning. The
// h1 writeHead throws on trailer for any answer it does not send chunked (one
// with no body: a 204, a 304, an answer to HEAD; one with a Content-Length;
// any answer to an HTTP/1.0 client), so trailer is load-bearing on h1 too.
// Only te: trailers is dropped for hygiene alone, as HOP_BY_HOP_HEADERS drops
// te on the request side.
const CONNECTION_SPECIFIC_HEADERS = new Set([
  'connection', 'keep-alive', 'transfer-encoding', 'upgrade',
  'proxy-connection', 'te', 'trailer', 'http2-settings',
]);

// Response headers describing the SERVING organization's billing state:
// whether extra usage (overage) is enabled, why it is not, whether it is in
// use, and what the org could upgrade to. A pool whose accounts belong to
// several organizations returns these for whichever org served the response,
// and Claude Code caches them as if they described the user's own org. After a
// response from an org with extra usage disabled, the client can report "no
// usage credits", block a model the pool still has plan quota for, or show a
// consent dialog offering to enable paid overage on the wrong org.
//
// With `stripOverageHeaders: true` in the config, only this family
// (anthropic-ratelimit-unified-overage-* and
// anthropic-ratelimit-unified-upgrade-paths) is removed, and only from the
// client-bound copy. The plan-quota headers (5h, 7d and 7d_oi status,
// utilization and reset, the overall status, representative-claim, fallback)
// are not this switch's: on the pooled path they reach the client as the
// pool's verdict while a seat is live (poolUnifiedHeaders below), and
// unchanged otherwise and on the relay paths. updateQuota receives
// the unfiltered headers either way and does not persist the overage family.
// The default (false) passes everything through unchanged.
// relayHttpForward (absolute-form relay) is filtered too, for consistency:
// Claude Code reaches Anthropic via CONNECT, so in practice it does not carry
// these headers.
const OVERAGE_HEADER_PREFIX = 'anthropic-ratelimit-unified-overage-';
const OVERAGE_HEADER_NAMES = new Set(['anthropic-ratelimit-unified-upgrade-paths']);

/**
 * @param {string} name
 * @returns {boolean}
 */
export function isOverageHeader(name) {
  const lk = String(name).toLowerCase();
  return lk.startsWith(OVERAGE_HEADER_PREFIX) || OVERAGE_HEADER_NAMES.has(lk);
}

// The POOL's verdict, not the serving seat's. Claude Code walls a session from
// the anthropic-ratelimit-unified-* headers of whichever seat served it: one
// seat near the end of its 5h window makes the client print "Usage limit
// reached · resets <time>" (or its grace and cut-off notices) while other seats
// can still serve. So whenever the request's model family has a live seat
// (AccountManager.liveSeatsForModel), the client-bound copy of a successful
// response says `anthropic-ratelimit-unified-status: allowed` and carries none
// of the per-seat names below. At zero live seats it is a real wall and the
// upstream headers pass unchanged; an error response (4xx/5xx) always passes
// unchanged, and so does a hard-pinned request (/tc-acct/, TC_ACCT, `switch
// --session`), which rotation cannot move. No config: this is the fleet rule. updateQuota has already read
// the unfiltered set by the time the client copy is built.
//
// The names upstream sends for one seat's plan quota. updateQuota reads the
// overall status, and each window's (5h, 7d, 7d_oi) status, utilization and
// reset. The rest are what the client reads for its own limit notices: the
// overall reset, a window's surpassed-threshold, representative-claim,
// fallback, fallback-percentage and a warning. Utilization is dropped too: the
// client derives its own "approaching the limit" warning from it. Any other
// name of the per-seat shape (a window this list does not name yet, such as a
// new family's 7d bucket) is dropped by isPoolDroppedHeader's shape rule. The
// overage family is not touched here; stripOverageHeaders governs it.
export const POOL_DROPPED_UNIFIED_HEADERS = Object.freeze([
  'anthropic-ratelimit-unified-reset',
  ...['5h', '7d', '7d_oi'].flatMap((w) => ['status', 'utilization', 'reset', 'surpassed-threshold']
    .map((f) => `anthropic-ratelimit-unified-${w}-${f}`)),
  'anthropic-ratelimit-unified-representative-claim',
  'anthropic-ratelimit-unified-fallback',
  'anthropic-ratelimit-unified-fallback-percentage',
  'anthropic-ratelimit-unified-warning',
]);
const POOL_STATUS_HEADER = 'anthropic-ratelimit-unified-status';
const UNIFIED_PREFIX = 'anthropic-ratelimit-unified-';

/**
 * A per-seat plan-quota header: a listed name, or any unified header other than
 * the overall status and the overage family.
 * @param {string} name
 * @returns {boolean}
 */
function isPoolDroppedHeader(name) {
  const lk = String(name).toLowerCase();
  return lk.startsWith(UNIFIED_PREFIX) && lk !== POOL_STATUS_HEADER && !isOverageHeader(lk);
}

/**
 * The client-bound headers with the pool's verdict in place of the seat's: the
 * overall status `allowed`, every per-seat quota header dropped, the rest kept.
 * A response with no unified quota header is returned as it is. Never modifies
 * its argument.
 * @param {Record<string, string>} headers
 * @returns {Record<string, string>}
 */
export function poolUnifiedHeaders(headers) {
  const names = Object.keys(headers);
  if (!names.some((k) => { const lk = k.toLowerCase(); return lk === POOL_STATUS_HEADER || isPoolDroppedHeader(lk); })) return { ...headers };
  /** @type {Record<string, string>} */
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    const lk = k.toLowerCase();
    if (lk === POOL_STATUS_HEADER || isPoolDroppedHeader(lk)) continue;
    out[k] = v;
  }
  out[POOL_STATUS_HEADER] = 'allowed';
  return out;
}

// Read off the shared config object (like eventLogging) when a request is
// dispatched, so a reload applies to subsequent requests without a restart; a
// request already in flight keeps the value it was dispatched with. Off
// unless explicitly enabled.
/**
 * @param {unknown} config
 * @returns {boolean}
 */
export function shouldStripOverageHeaders(config) {
  return /** @type {{ stripOverageHeaders?: unknown } | null | undefined} */ (config)?.stripOverageHeaders === true;
}

// A third-party backend sends no `anthropic-ratelimit-unified-*` headers, so
// Claude Code never learns its quota. With `synthesizeQuotaHeaders: true` the
// windows the probe read (backend-quota.js) are stated in the client-bound
// copy, in the shape Claude Code parses: a 0-1 utilization and an epoch-second
// reset per window. A window without a future reset is left out, because
// Claude Code drops it, and a monthly window has no header Claude Code reads.
// Off unless explicitly enabled: Claude Code words its limit warnings for
// Anthropic plans.
const SYNTHESIZED_WINDOWS = /** @type {const} */ ([['fiveHour', '5h'], ['weekly', '7d']]);

/**
 * @param {Record<string, { utilization: number, resetAt: number|null }>|null|undefined} windows
 * @param {number} [now]
 * @returns {Record<string, string>}
 */
export function backendQuotaHeaders(windows, now = Date.now()) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [key, name] of SYNTHESIZED_WINDOWS) {
    const w = windows?.[key];
    if (!w || !Number.isFinite(w.utilization) || !(Number(w.resetAt) > now)) continue;
    out[`anthropic-ratelimit-unified-${name}-utilization`] = String(w.utilization);
    out[`anthropic-ratelimit-unified-${name}-reset`] = String(Math.floor(Number(w.resetAt) / 1000));
  }
  if (Object.keys(out).length) out['anthropic-ratelimit-unified-status'] = 'allowed';
  return out;
}

/**
 * @param {unknown} config
 * @returns {boolean}
 */
export function shouldSynthesizeQuotaHeaders(config) {
  return /** @type {{ synthesizeQuotaHeaders?: unknown } | null | undefined} */ (config)?.synthesizeQuotaHeaders === true;
}

/**
 * The client-header flags a reload copies off the disk config, both sampled
 * per request through the two functions above.
 *
 * @param {unknown} diskConfig
 */
export function reloadedHeaderFlags(diskConfig) {
  return {
    stripOverageHeaders: shouldStripOverageHeaders(diskConfig),
    synthesizeQuotaHeaders: shouldSynthesizeQuotaHeaders(diskConfig),
  };
}

// Constant-time proxy-API-key comparison (both the HTTP gate and the CONNECT
// gate use it). Returns false on any type/length mismatch without leaking timing.
export function safeKeyEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

// True if a socket's remote address is loopback — the proxy-key gate exempts
// localhost on both the HTTP and CONNECT paths.
export function isLoopbackAddr(addr) {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

// Directory of this module — used to locate the bundled web dashboard.
const __dirname = dirname(fileURLToPath(import.meta.url));

// Collect a request body into a string (control endpoints send small JSON).
async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks).toString('utf-8');
}

// Terse JSON responder for the /teamclaude/* control endpoints.
function json(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

// Headers a forwarding proxy adds to name the caller it forwards for. Any of
// them on a loopback-sourced request says the socket's peer is a proxy on this
// host, not the caller.
const FORWARDED_HEADERS = ['x-forwarded-for', 'x-real-ip', 'forwarded'];

/** Whether the request carries a forwarding proxy's mark. */
export function isForwardedRequest(headers) {
  return FORWARDED_HEADERS.some(h => headers?.[h] != null && headers[h] !== '');
}

/**
 * Whether a key-less caller is admitted on the strength of its address alone.
 * All three gates — HTTP, CONNECT and the WebSocket upgrade — ask this one
 * question, so they cannot drift apart.
 *
 * The exemption is trying to answer "is this caller on this machine", and the
 * socket address stops answering that as soon as anything forwards. The
 * ordinary way this proxy is deployed on a public name is nginx or Caddy
 * terminating TLS in front of a listener bound to 127.0.0.1 — and then every
 * caller on the internet is loopback-sourced, the key gate never runs, and an
 * anonymous POST /v1/messages spends the fleet's quota (#324). The browser
 * checks that sit behind this one (Origin, Host) do not catch it: curl sends
 * neither, and the Host header is written by the operator's own reverse proxy,
 * so it reports the proxy's configuration rather than the request's provenance.
 *
 * Two answers, cheapest first:
 *   - A request carrying a forwarding header (X-Forwarded-For, X-Real-IP,
 *     Forwarded) is refused the exemption. Costs nothing to configure and fails
 *     closed on exactly the deployments that are exposed; a reverse proxy set
 *     up to send none of them is the case the setting below is for.
 *   - `proxy.trustLoopback: false` switches the exemption off outright. The CLI
 *     presents the proxy key on every call of its own, so a local install keeps
 *     working with it; documented as required behind a reverse proxy.
 *
 * And a loopback address says the caller is on this machine, not that it is
 * the operator: any local account can connect to 127.0.0.1 (security scan
 * 12-11 F15). Where the kernel says who holds the other end (/proc/net/tcp),
 * the exemption is this user's and root's alone (loopback-peer.js); elsewhere
 * it stays the address, as documented.
 * @param {Record<string, any>|undefined} headers
 * @param {{ remoteAddress?: string, remotePort?: number, localAddress?: string, localPort?: number }|null|undefined} socket  our end of the caller's connection
 * @param {Record<string, any>|undefined} proxyConfig
 * @returns {boolean}
 */
export function loopbackExempt(headers, socket, proxyConfig) {
  if (proxyConfig?.trustLoopback === false) return false;
  if (!isLoopbackAddr(socket?.remoteAddress)) return false;
  if (isForwardedRequest(headers)) return false;
  return loopbackPeerIsUs(socket);
}

/**
 * What a gate awaits before it may ask loopbackExempt: who holds the caller's end is read from the machine's TCP table
 * on the thread pool (loopback-peer.js), and loopbackExempt answers only from what that found. Null when there is
 * nothing to wait for: a key decided, the exemption cannot apply (trustLoopback off, not loopback, forwarded), or the
 * connection is already judged. A caller that does not wait is answered "not us" (F15).
 * @param {Record<string, any>|undefined} headers
 * @param {any} socket  our end of the caller's connection
 * @param {Record<string, any>|undefined} proxyConfig
 * @param {boolean} keyDecided  a configured key was presented and is valid
 * @returns {Promise<void>|null}
 */
export function loopbackSettling(headers, socket, proxyConfig, keyDecided) {
  if (keyDecided) return null;
  if (proxyConfig?.trustLoopback === false) return null;
  if (!isLoopbackAddr(socket?.remoteAddress)) return null;
  if (isForwardedRequest(headers)) return null;
  return settleLoopbackPeer(socket);
}

/**
 * Whether `key` is a configured key that the key gate accepts: with no key configured at all, nothing is.
 * @param {Record<string, any>|undefined} proxyConfig
 * @param {unknown} key  the header as received
 * @returns {boolean}
 */
export function configuredKeyPresented(proxyConfig, key) {
  if (typeof key !== 'string') return false;
  return !resolveClientAuth(proxyConfig, undefined).ok && resolveClientAuth(proxyConfig, key).ok;
}

/**
 * Why the MCP endpoint refuses a request when the config holds no key at all,
 * or null when it may be served. With a key configured this is always null:
 * the key gate has already decided.
 *
 * Without one the key gate admits everybody, which is tolerable for forwarding
 * on a private network and is not for tools that remove accounts. So the
 * caller has to be on this machine, by the same test the loopback exemption
 * uses — a loopback peer, no forwarding header, and `trustLoopback` not
 * switched off. The Host check alone does not say that: it is there for
 * browsers, and on a non-loopback bind anything that is not a browser can
 * simply send `Host: localhost`. It is still asked, because a page rebound to
 * 127.0.0.1 does arrive from loopback.
 * @param {import('node:http').IncomingHttpHeaders} headers
 * @param {{ remoteAddress?: string, remotePort?: number, localAddress?: string, localPort?: number }|null|undefined} socket  our end of the caller's connection
 * @param {Record<string, any>|undefined} proxyConfig
 * @param {string|null} [boundHost]  the address the server bound, when it is not `proxyConfig.host`
 * @returns {string|null}
 */
export function keylessMcpRefusal(headers, socket, proxyConfig, boundHost = null) {
  if (!resolveClientAuth(proxyConfig, undefined).ok) return null;
  if (!loopbackExempt(headers, socket, proxyConfig)) {
    return 'request refused: with no proxy key configured the MCP endpoint serves only this machine; set proxy.apiKey to reach it from elsewhere';
  }
  // The address actually bound, when the caller knows it (TEAMCLAUDE_HOST can
  // differ from proxy.host — see createProxyServer's `bindHost`).
  if (!isLocalHostHeader(headers.host ?? headers[':authority'], boundHost || proxyConfig?.host)) {
    return 'request refused: the Host header does not name this proxy';
  }
  return null;
}

/**
 * Which identity a presented key authenticates as, checked against the shared
 * `proxy.apiKey` and every `proxy.clientKeys` entry ({ name, key }).
 *
 * Returns { ok, client }: ok=false → reject; `client` is the matching entry's
 * name (per-client usage is booked against it), or null for the shared key —
 * the shared key predates client identities and stays unattributed rather than
 * inventing one. With no keys configured at all the gate is open (unchanged
 * behavior), also unattributed.
 *
 * Client keys are checked first so a clientKeys entry that duplicates the
 * shared key still yields its name. Every candidate uses the constant-time
 * compare; the key count is operator-controlled and small, so scanning all of
 * them leaks nothing useful.
 */
// Config arrays already checked for shape, so the warnings below fire once per
// loaded list (a reload hands over a new array) rather than once per request.
const checkedClientKeys = new WeakSet();
// A clientKeys `scope`: absent (or "full") is every API route; "inference" is
// the data plane only. Any other value cannot be read as "full", so it is
// treated as "inference": a typo narrows a key, and the entry stays usable.
// Dropping it instead would empty the list, and an empty list admits everyone.
/** @param {unknown} scope */
function knownClientKeyScope(scope) {
  return scope === undefined || scope === 'full' || scope === 'inference';
}

/** @param {unknown} scope */
function inferenceOnlyScope(scope) {
  return scope !== undefined && scope !== 'full';
}

function usableClientKeys(clientKeys) {
  if (!checkedClientKeys.has(clientKeys)) {
    checkedClientKeys.add(clientKeys);
    const seen = new Set();
    for (const entry of clientKeys) {
      const name = typeof entry?.name === 'string' ? entry.name.trim() : '';
      if (!name || !entry?.key) {
        console.error('[TeamClaude] proxy.clientKeys: an entry without a name and a key is ignored (usage is attributed by name)');
      } else {
        if (!knownClientKeyScope(entry.scope)) {
          console.error(`[TeamClaude] proxy.clientKeys: "${name}" has an unrecognised scope and is treated as inference-only; use "inference", "full", or leave scope out`);
        }
        if (seen.has(name)) {
          console.error(`[TeamClaude] proxy.clientKeys: duplicate name "${name}" — its keys share one usage counter`);
        }
      }
      seen.add(name);
    }
  }
  return clientKeys.filter(e => typeof e?.name === 'string' && e.name.trim() && e.key);
}

// Scoped keys (proxy.scopedKeys: [{ name, key, allow: ["GET /teamclaude/quota", ...] }]): a key that
// opens ONLY the routes it lists, and only from this set: reads of the quota and the reset rows, and the
// one-seat reset spend. Built for the plan's Seats tile Reset button (Sen 2026-11-16): the plan holds a key
// that can spend a reset on a seat it names and read the numbers, and nothing else (no model API, no
// CONNECT, no settings). Anything else in `allow` is ignored.
// Not /teamclaude/status: it carries operator detail (accounts, client names) the tile does not need.
export const SCOPED_ROUTES = new Set(['GET /teamclaude/quota', 'GET /teamclaude/resets', 'POST /teamclaude/resets/redeem']);
const SCOPED_KEY_MIN = 24;

/**
 * The scoped key `presented` matches: its name and the routes it may reach. Null when none does.
 * @param {any} proxyConfig @param {unknown} presented
 * @returns {{ name: string, allow: Set<string> }|null}
 */
export function scopedKeyFor(proxyConfig, presented) {
  const list = Array.isArray(proxyConfig?.scopedKeys) ? proxyConfig.scopedKeys : [];
  if (typeof presented !== 'string' || !presented) return null;
  for (const e of list) {
    const name = typeof e?.name === 'string' ? e.name.trim() : '';
    if (!name || typeof e?.key !== 'string' || e.key.length < SCOPED_KEY_MIN) continue;
    if (safeKeyEqual(presented, e.key)) {
      const allow = new Set((Array.isArray(e.allow) ? e.allow : []).filter((/** @type {unknown} */ r) => typeof r === 'string' && SCOPED_ROUTES.has(r)));
      return { name, allow };
    }
  }
  return null;
}

/**
 * The identity a presented key authenticates as. `scope` is present only as
 * "inference", for a clientKeys entry whose scope is anything other than
 * absent or "full"; every other success has no scope field, so the result for
 * existing keys is unchanged.
 */
export function resolveClientAuth(proxyConfig, presented) {
  // A scoped key is never a full credential, whatever entry point asks (CONNECT, WebSocket upgrade,
  // Proxy-Authorization), even if the same string were also configured as a client or shared key.
  if (scopedKeyFor(proxyConfig, presented)) return { ok: false, client: null };
  const shared = proxyConfig?.apiKey;
  const clientKeys = Array.isArray(proxyConfig?.clientKeys) ? usableClientKeys(proxyConfig.clientKeys) : [];
  if (!shared && clientKeys.length === 0) return { ok: true, client: null };
  for (const entry of clientKeys) {
    if (safeKeyEqual(presented, entry.key)) {
      if (inferenceOnlyScope(entry.scope)) return { ok: true, client: entry.name.trim(), scope: 'inference' };
      return { ok: true, client: entry.name.trim() };
    }
  }
  if (shared && safeKeyEqual(presented, shared)) return { ok: true, client: null };
  return { ok: false, client: null };
}

/** The per-family rationing counters shared through hooks (fable kept under its old name). @param {any} hooks @returns {Record<string, FamilyStats>} */
function familyStatsOn(hooks) {
  hooks.fableStats ||= new FableStats();
  hooks.mythosStats ||= new FamilyStats();
  return { fable: hooks.fableStats, mythos: hooks.mythosStats };
}

/** One family's rationing state for the status endpoint. @param {any} config @param {string} family @param {FamilyStats} stats */
function familyStatus(config, family, stats) {
  const fp = familyPolicy(config, family);
  return { enabled: fp.enabled, allow: [...fp.allow], model: fp.model, fallbackOnCapacity: fp.fallbackOnCapacity, ...stats.snapshot(), byClient24h: stats.byClient24h() };
}

// Control-plane writes that change the config file, with the refusal a
// caller holding a client key (rather than the operator's proxy.apiKey) gets.
// See the check in createProxyServer for why a tenant may not reach these.
const CLIENT_KEY_REFUSED_PATHS = new Map([
  ['/teamclaude/threshold', 'a client key cannot change settings'],
  ['/teamclaude/priority', 'a client key cannot change accounts'],
  ['/teamclaude/disable', 'a client key cannot change accounts'],
  // Not a config write, but it names a session and moves it: one tenant must
  // not be able to put another tenant's session on an account of its choosing.
  ['/teamclaude/session-pin', 'a client key cannot pin sessions'],
  // It moves EVERY request onto one seat, a seat kept out of rotation included: the operator's call alone.
  ['/teamclaude/seat', 'a client key cannot override the seat'],
  // Fork routes (Oracle, 2026-10-21): every lane on a host holds a client key
  // (familiar's forwarder injects one), so a tenant must not be able to take an
  // account out of rotation or restart the service. Reauth stays open to client
  // keys: it needs a browser OAuth sign-in plus the identity check to change
  // anything.
  ['/teamclaude/account', 'a client key cannot change accounts'],
  ['/teamclaude/restart', 'a client key cannot restart the service'],
  // Drain stops new traffic for the whole proxy, which is the operator's call (upstream 96e1255).
  ['/teamclaude/drain', 'a client key cannot drain the proxy'],
  ['/teamclaude/undrain', 'a client key cannot drain the proxy'],
  // Spends a banked reset: irreversible, and the operator's call alone.
  ['/teamclaude/resets/redeem', 'a client key cannot spend a banked reset'],
  // Add account (review, 2026-10-25): unlike Reauth there is no identity to
  // check a new seat against, so a tenant could add a Claude account it controls
  // and have other tenants' prompts routed through it. The code and cancel
  // routes belong to the operator's pending sign-in, so they are refused too.
  ['/teamclaude/add-account', 'a client key cannot add accounts'],
  ['/teamclaude/add-account/code', 'a client key cannot add accounts'],
  ['/teamclaude/add-account/cancel', 'a client key cannot add accounts'],
  // A /ui ticket hands over the key that minted it; only the operator's key
  // is worth carrying into the dashboard (desktop launcher, 2026-10-25).
  ['/teamclaude/ui-ticket', 'a client key cannot mint dashboard tickets'],
]);

// What a dashboard SSO sign-in may not do although it is the operator
// (Oracle, 2026-10-26): its proof rests on the front proxy and the hop to
// Authelia, so the controls that would hand a stranger the fleet — a new seat
// its own prompts route through, the key itself — still need the key. In
// the settings route it may change only the operational knobs in
// settings.js SSO_EDITABLE (ssoForbiddenChanges).
const SSO_REFUSED_PATHS = new Map([
  ['/teamclaude/add-account', 'adding an account needs the proxy key (use the desktop launcher)'],
  ['/teamclaude/add-account/code', 'adding an account needs the proxy key (use the desktop launcher)'],
  ['/teamclaude/add-account/cancel', 'adding an account needs the proxy key (use the desktop launcher)'],
  ['/teamclaude/ui-ticket', 'a dashboard ticket carries a key; an SSO sign-in has none'],
  ['/teamclaude/resets/redeem', 'spending a banked reset needs the proxy key, not the SSO sign-in'],
]);

/** Who a reauth session belongs to: a client key by name, else the operator (shared key, loopback, SSO). @param {any} req */
function reauthOwner(req) {
  return req?.tcClient ? `client:${req.tcClient}` : 'operator';
}

/** How a request's log line names its client key, so an outage can be tied to a host. @param {string | null | undefined} client */
function ofClient(client) {
  return ` · client ${client ? `"${safeLine(client, 64)}"` : '(shared key)'}`;
}

/** How a control-plane log line names its caller. @param {any} req */
function viaWhom(req) {
  if (req?.tcScoped) {
    const device = req.headers?.['x-teamclaude-device'];
    const d = typeof device === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(device) ? ` (device "${device}")` : '';
    return `via key "${safeLine(req.tcScoped, 40)}"${d}`;
  }
  if (req?.tcSso) return `via SSO as "${safeLine(req.tcSso, 64)}"`;
  if (req?.tcClient) return `via client key "${safeLine(req.tcClient, 64)}"`;
  return 'via UI';
}

// GET routes a client key is refused (Flow aa3b789d): the service log names every client's sign-ins and requests,
// so one tenant reading it reads the others'. Filtering it to the asking client's own lines would mean guessing,
// line by line, which client a free-text line belongs to, and a line that names no client (a seat's sign-in) could
// not be placed. So the log is the operator's alone.
const CLIENT_KEY_REFUSED_READS = new Map([
  ['/teamclaude/logs', 'a client key cannot read the service log (it names every client); use the proxy key (proxy.apiKey)'],
]);

// What an inference-scoped key is refused: every route under the control
// prefixes. The wildcard is what callerView reports for it.
const INFERENCE_REFUSED_PATHS = ['/teamclaude/*'];

// Whether a classified path belongs to the control plane, under either prefix.
// Both the 404 catch-all and the inference-scope refusal ask this of
// classificationPath(req.url), so an encoded spelling or the /teamrouter alias
// is judged the same way everywhere.
/** @param {string} path */
function isControlPath(path) {
  return path === '/teamclaude' || path.startsWith('/teamclaude/')
    || path === '/teamrouter' || path.startsWith('/teamrouter/');
}

/**
 * The caller of /teamclaude/status as the control plane sees it, so the
 * dashboard can hide the controls this key would be refused instead of letting
 * the operator find out by clicking. `refused` is read from the refusal map
 * above, so the page and the gate cannot disagree. A key-less loopback caller
 * and the shared proxy.apiKey are the operator; only a client key is refused.
 *
 * An inference-scoped key is refused every control route, so its `refused` is
 * the one wildcard entry for the whole /teamclaude/ prefix rather than a list
 * that could fall behind the routes.
 *
 * @param {string|null|undefined} client  the client-key name, or null
 * @param {string|null} [sso]  the user a dashboard SSO sign-in named (sso.js), when that admitted the request
 * @param {string|null|undefined} [scope]  the key's scope from resolveClientAuth
 * @returns {{ kind: 'operator'|'client', client: string|null, refused: string[], sso?: string, scope?: 'inference' }}
 */
export function callerView(client, sso = null, scope = undefined) {
  if (sso) return { kind: 'operator', client: null, refused: [...SSO_REFUSED_PATHS.keys()], sso };
  if (!client) return { kind: 'operator', client: null, refused: [] };
  if (scope === 'inference') return { kind: 'client', client, scope, refused: [...INFERENCE_REFUSED_PATHS] };
  return { kind: 'client', client, refused: [...CLIENT_KEY_REFUSED_PATHS.keys(), ...CLIENT_KEY_REFUSED_READS.keys()] };
}

/**
 * @param {any} accountManager
 * @param {any} config
 * @param {any} [hooks]
 * @param {any} [sx]
 * @param {any} [clientUsage]
 * @param {any} [dimensionUsage]
 * @param {{ bindHost?: string|null, requestLedger?: import('./request-ledger.js').RequestLedger|null, drain?: import('./drain.js').DrainState|null, dialLookup?: Function }} [opts]  `bindHost`: the address the caller
 *   binds, when it is not `config.proxy.host` (TEAMCLAUDE_HOST overrides it). The
 *   DNS-rebinding Host check accepts that address as naming this machine; given
 *   only the config value, a server bound off-box through the env var refused a
 *   key-less caller naming the very address it listens on (#423). `drain`: the
 *   operator drain state (drain.js); a server built without one keeps its own. `dialLookup`: the
 *   DNS lookup MITM blind tunnels dial with (default: the shared cache, dns-cache.js); tests hand
 *   in one that resolves their stand-in hosts.
 */
export function createProxyServer(accountManager, config, hooks = {}, sx = null, clientUsage = null, dimensionUsage = null, { bindHost = null, requestLedger = null, drain: sharedDrain = null, dialLookup = undefined } = {}) {
  // Checked here as well as by the CLI: whatever starts a listener, it is made here.
  refuseOffhost({ args: process.argv.slice(2), env: process.env, config, syncFile: getCallbackAuthPath() });
  const boundHost = () => bindHost || config.proxy?.host;
  // POST /teamclaude/drain flips it; the plain, TLS and MITM listeners all check and count against it.
  const drain = sharedDrain ?? createDrainState();
  const upstream = config.upstream || 'https://api.anthropic.com';
  // Rationing counters for the dashboard (family-policy.js): one object per
  // family on hooks, so every listener built from them (plain, MITM, h2) counts
  // into it.
  const familyStats = familyStatsOn(hooks);
  const failoverState = /** @type {any} */ (hooks).failoverState ||= new FailoverState();
  // Requests and tokens by route, pool vs API-key overflow (api-overflow.js), shared like failoverState.
  const routeStats = /** @type {any} */ (hooks).routeStats ||= new RouteStats();
  // Blind third-party tunnels per client, open now and at peak (tunnel-stats.js).
  const tunnelStats = /** @type {any} */ (hooks).tunnelStats ||= new TunnelStats();
  const holdMs = (config.holdSeconds || 0) * 1000;

  // The log directory is made up front and synchronously, so a path that
  // cannot be a directory (a file sitting there, no permission) is reported
  // ONCE here and logging is switched off — instead of the server looking
  // healthy while every request discovers the failure on its own. Never fatal:
  // a broken log directory is no reason to refuse traffic. The files hold full
  // prompts and responses, so the directory has to be private: ours, 0700, and
  // not replaceable by another user from above (private-dir.js, scan F14). One
  // that is not is refused, with the reason, rather than written into.
  let logDir = config.logDir || null;
  if (logDir) {
    try {
      logDir = ensurePrivateDir(logDir);  // the physical path, the one the walk checked
    } catch (err) {
      console.error(`[TeamClaude] Request logging disabled: cannot use logDir ${logDir}: ${err.message}`);
      logDir = null;
    }
  }

  // The /ui page, read once and shared by every request (concurrent first
  // requests included). A failed read is held for UI_RETRY_MS: the route is
  // unauthenticated, so a missing file must not turn each request into a disk
  // read and a log line.
  /** @type {Promise<{ html: string, csp: string }> | null} */
  let uiPagePromise = null;
  // One-time /ui tickets (the desktop launcher's way in; see ui-ticket.js).
  const uiTickets = /** @type {any} */ (hooks).uiTickets || createUiTicketStore();
  // Dashboard SSO through the front proxy (sso.js).
  const ssoUser = createSsoGate();
  // The MITM CA this process actually serves, once it has loaded its chain
  // (null until the first intercepted CONNECT): after a CA rotation, the
  // operator's check that the restarted proxy serves the new one.
  /** @type {ReturnType<typeof describeCa>} */
  let servedMitmCa = null;
  const loadUiPage = () => {
    if (!uiPagePromise) {
      const p = readFile(/** @type {any} */ (hooks).uiPagePath || join(__dirname, 'web', 'index.html'), 'utf-8')
        .then((raw) => { const html = injectUiHelpers(raw); return { html, csp: uiCsp(html) }; });
      uiPagePromise = p;
      p.catch((/** @type {any} */ err) => {
        console.error(`[TeamClaude] /ui page unavailable (next attempt in ${UI_RETRY_MS / 1000}s):`, err?.message);
        setTimeout(() => { if (uiPagePromise === p) uiPagePromise = null; }, UI_RETRY_MS).unref?.();
      });
    }
    return uiPagePromise;
  };
  let restartInFlight = false;   // one /teamclaude/restart at a time
  let journalctlBroken = false; // set once journalctl is found missing (stops the stream's reconnect spin)
  let logStreams = 0;           // concurrent /teamclaude/logs subprocesses, capped below
  // Bytes a log reader may leave unread before it is dropped (a hook lowers it in tests).
  const logMaxBuffered = /** @type {any} */ (hooks).logStreamMaxBuffered ?? 1024 * 1024;

  // Activity feed: a ring buffer of recent lifecycle/control events plus the set
  // of SSE subscribers. Lives here (not in the TUI) so the browser dashboard
  // shows live traffic even when the process is a TTY-less daemon.
  const activityBuf = [];
  const activityClients = new Set();
  // Subscribers are capped (security scan 12-11 F22): without it, any key holder
  // could open thousands of streams, stop reading, and make every event buffer
  // once per stream. At most this many in all, and this many per caller (a
  // client key; the operator's key, SSO and key-less loopback are one caller).
  // A stalled reader is dropped once it is this far behind (checked after each
  // write, replay included): an event is a few hundred bytes, so one this far
  // back is not coming back. A drop threshold, not an exact memory ceiling: a
  // write can overshoot it by one event before the reader goes.
  const activityMaxSubscribers = /** @type {any} */ (hooks).activityMaxSubscribers ?? 32;
  const activityMaxPerCaller = /** @type {any} */ (hooks).activityMaxPerCaller ?? 8;
  const activityMaxBuffered = /** @type {any} */ (hooks).activityMaxBuffered ?? 256 * 1024;
  /** @type {Map<string, number>} */
  const activityByCaller = new Map();
  const reqStartTimes = new Map();
  function emitActivity(event) {
    const e = { ...event, ts: Date.now() };
    activityBuf.push(e);
    if (activityBuf.length > 500) activityBuf.shift();
    const msg = `data: ${JSON.stringify(e)}\n\n`;
    for (const sub of activityClients) {
      // Same rules as the log stream: never write to a finished response, and
      // drop a subscriber that has stopped reading instead of buffering for it.
      if (sub.writableEnded || sub.destroyed) { activityClients.delete(sub); continue; }
      // Destroyed either way, so its 'close' gives the caller's slot back.
      try { sub.write(msg); } catch { activityClients.delete(sub); sub.destroy(); continue; }
      if (sub.writableLength > activityMaxBuffered) { activityClients.delete(sub); sub.destroy(); }
    }
  }

  // Feed the activity stream from the request lifecycle, on top of whatever the
  // TUI registered. The base HTTP forwarder and the MITM CONNECT forwarder each
  // mint their OWN reqId sequence (1,2,3,…), so we namespace the activity id per
  // channel ('h'/'m') to keep the shared buffer's ids collision-free. This is the
  // one injection point that reaches the lifecycle without touching forwardRequest.
  function channelHooks(tag) {
    const key = (id) => tag + id;
    return {
      ...hooks,
      onRequestStart: (id, info) => {
        const k = key(id);
        reqStartTimes.set(k, Date.now());
        // onRequestEnd (which deletes the entry) runs in a finally, but only once
        // a request reaches the forward try-block; a client that drops mid-body
        // aborts earlier, so cap the map to bound that slow leak.
        if (reqStartTimes.size > 1024) reqStartTimes.delete(reqStartTimes.keys().next().value);
        emitActivity({ type: 'req_start', id: k, method: info?.method, path: info?.path });
        hooks.onRequestStart?.(id, info);
      },
      onRequestRouted: (id, info) => {
        emitActivity({ type: 'req_routed', id: key(id), account: info?.account });
        hooks.onRequestRouted?.(id, info);
      },
      onRequestEnd: (id, info) => {
        const k = key(id);
        const started = reqStartTimes.get(k);
        reqStartTimes.delete(k);
        emitActivity({
          type: 'req_end', id: k, method: info?.method, path: info?.path,
          account: info?.account, status: info?.status, ms: started ? Date.now() - started : null,
        });
        hooks.onRequestEnd?.(id, info);
      },
    };
  }

  // The realm-sigil version document, resolved once now: the checkout's HEAD as
  // the server starts, so a later `git pull` without a restart cannot change it.
  const sigilDoc = (/** @type {any} */ (hooks).resolveSigil || resolveSigil)().catch(() => null);

  const requestHandler = async (req, res) => {
    try {
      // The control plane answers to its new name as well (issue #72): a URL
      // under /teamrouter/ is rewritten to /teamclaude/ once, here, so every
      // route below keeps matching the one spelling it always has. Only the
      // proxy's own prefix is touched; nothing forwarded upstream starts with it.
      const legacyUrl = legacyControlUrl(req.url);
      if (legacyUrl) req.url = legacyUrl;

      // GET /api/version — the realm-sigil version document (CHECK sigil-coverage,
      // realmwatch #493), served BEFORE the auth gate. It discloses, on purpose,
      // the product and the checkout's commit (see version-sigil.js for the
      // contract), nothing about the accounts, the host or the process. Exact
      // path, no query, GET only; this listener's URL is origin-form here (an
      // absolute-form URL never equals the literal), and MITM traffic is served by
      // createProxyRequestListener, which has no such route.
      if (req.method === 'GET' && req.url === '/api/version') {
        const doc = await sigilDoc;
        if (!doc) { json(res, 503, { error: 'version unavailable' }); return; }
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        res.end(JSON.stringify(doc));
        return;
      }

      // Dashboard page — served BEFORE the auth gate on purpose. The page is a
      // static asset containing no data: everything it shows comes from
      // /teamclaude/status, which stays behind the gate and is fetched by the
      // page's own script with the key. A browser address bar cannot send
      // x-api-key, so gating the asset would just 401 every remote browser
      // without protecting anything.
      if (req.method === 'GET' && req.url === '/teamclaude/dashboard') {
        // The page keeps the proxy key in localStorage; the policy is what
        // stops any script but its own from ever running next to it.
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Security-Policy': dashboardCsp(),
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(renderDashboardHtml());
        return;
      }

      // GET /ui — the full single-page dashboard, served BEFORE the auth gate
      // for the same reason as the page above: it is a static asset with no
      // data in it (src/web/index.html plus the shared helpers), and its script
      // fetches every byte it shows from the gated /teamclaude/* endpoints with
      // the key it keeps in localStorage. Gated, a remote browser could never
      // load it at all. Same headers as the dashboard; uiCsp() says why /ui
      // needs one allowance more. Cached with its policy after the first read.
      // Exact paths only, plus exactly one query: the desktop launcher's
      // ?ticket=<token>. Missing it here, that address fell through to the gate
      // — a 401 for a remote browser, and for key-less loopback a forward
      // upstream carrying the live ticket (Oracle, 2026-10-25). Any other query
      // still meets the gate.
      const [uiPath, uiQuery] = req.method === 'GET' ? (req.url || '').split(/\?(.*)/s, 2) : [''];
      const uiQueryOk = uiQuery === undefined || /^ticket=[A-Za-z0-9_-]{16,128}$/.test(uiQuery);
      if (uiQueryOk && (uiPath === '/ui' || uiPath === '/ui/' || uiPath === '/ui/index.html')) {
        try {
          const uiPage = await loadUiPage();
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'Content-Security-Policy': uiPage.csp,
            'X-Content-Type-Options': 'nosniff',
            // The address can carry a one-time ticket for an instant before the
            // page drops it; nothing the page links to should ever see it.
            'Referrer-Policy': 'no-referrer',
          });
          res.end(uiPage.html);
        } catch {
          // Unauthenticated callers reach this branch, so it does no work of
          // its own: loadUiPage logs the reason (a file path) once per attempt
          // and holds the failure for UI_RETRY_MS.
          json(res, 500, { error: 'dashboard page unavailable; see the proxy log' });
        }
        return;
      }

      // POST /teamclaude/ui-ticket/redeem — the one control route served BEFORE
      // the auth gate: the page holding a ticket has no key yet, and the ticket
      // is the credential (256 random bits, single use, 60 s; see ui-ticket.js).
      // Skipping the gate means doing its cross-origin check here: only the
      // dashboard page itself, or a client sending no Origin at all, may redeem.
      if (req.method === 'POST' && req.url === '/teamclaude/ui-ticket/redeem') {
        if (!isSameOriginControlRequest(req)) { json(res, 403, { ok: false, error: 'cross-origin request refused' }); return; }
        let ticket;
        try { ({ ticket } = JSON.parse((await readControlBody(req, 1024)) || '{}')); } catch { json(res, 400, { ok: false, error: 'expected {"ticket": "…"}' }); return; }
        const key = uiTickets.redeem(ticket);
        if (key == null) { json(res, 404, { ok: false, error: 'no such ticket, or it was already used or expired' }); return; }
        console.log('[TeamClaude] Dashboard ticket redeemed — /ui is signed in');
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: true, key }));
        return;
      }

      // Auth check — skip for localhost connections. `config.proxy` is read per
      // request (not captured at creation) so a reload that edits clientKeys
      // applies to a running server, matching how eventLogging/blockedModels
      // are read live further down the pipeline.
      const clientKey = req.headers['x-api-key'];
      // Who holds a key-less loopback caller's end is read off the event loop, before any gate below asks; a caller
      // with a configured key never causes the read (F15).
      const settling = loopbackSettling(req.headers, req.socket, config.proxy, configuredKeyPresented(config.proxy, clientKey));
      if (settling) await settling;
      /** @type {boolean|undefined} */
      let isLocalAnswer;
      const isLocal = () => (isLocalAnswer ??= loopbackExempt(req.headers, req.socket, config.proxy));
      // A valid key decides on its own. Without one, a dashboard SSO sign-in
      // relayed by the front proxy (sso.js: its address, TLS, the hop secret,
      // an allowed user, sent by the dashboard page itself) stands in as the
      // operator — on /teamclaude/* only. The front proxy's headers are then
      // dropped, so nothing below can relay them.
      // A scoped key opens the routes it lists and nothing else, before any other route is reached.
      const scoped = scopedKeyFor(config.proxy, clientKey);
      if (scoped) {
        const route = `${req.method} ${String(req.url || '').split('?')[0]}`;
        if (!scoped.allow.has(route)) {
          json(res, 403, { ok: false, error: `the "${safeLine(scoped.name, 40)}" key cannot reach ${safeLine(route, 80)}` });
          return;
        }
        /** @type {any} */ (req).tcScoped = scoped.name;
      }
      let keyAuth = scoped ? { ok: true, client: null } : resolveClientAuth(config.proxy, clientKey);
      // A plain-HTTP forward request (absolute-form URL: HTTP_PROXY) carries its
      // key the way a CONNECT does, in Proxy-Authorization — the only place an
      // HTTP_PROXY=http://<key>@host URL can put it. Accepted for that form
      // only, and that form goes nowhere but relayHttpForward below (the same
      // test dispatches it, before any control or credential route); the header
      // is hop-by-hop and never relayed.
      if (!keyAuth.ok && /^https?:\/\//i.test(req.url || '') && req.headers['proxy-authorization']) {
        const viaProxyAuth = proxyAuthorizationAuth(req.headers, config.proxy);
        if (viaProxyAuth.ok) keyAuth = viaProxyAuth;
      }
      // Never on a path with dot-segments: the SSO scope is a prefix test, and
      // such a path means one thing here and another wherever it is resolved.
      const sso = keyAuth.ok || hasDotSegment(req.url) ? null : ssoUser(req, config.proxy);
      stripFrontProxyHeaders(req.headers);
      req.tcSso = sso;
      const auth = sso ? { ok: true, client: null } : keyAuth;
      if (!auth.ok && !isLocal()) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          type: 'error',
          error: { type: 'authentication_error', message: 'Invalid proxy API key' },
        }));
        return;
      }
      // Client identity for per-client usage. A loopback caller that presented
      // a valid client key is attributed like any other; loopback without one
      // passed only via the exemption and stays unattributed.
      req.tcClient = auth.ok ? auth.client : null;

      // Control-plane mutations are refused when the request was issued by a web
      // page. The gate above exempts loopback from the API key, so without this
      // any site the operator happens to visit can POST here cross-origin: a
      // `fetch(..., {mode:'no-cors', body})` with a text/plain content type is a
      // CORS "simple request", so no preflight is sent and the request lands.
      // The page cannot read the reply, but the side effect is the point —
      // forcing the whole fleet onto one named account is a targeted quota
      // drain, and reload is reachable the same way.
      //
      // Origin (and Sec-Fetch-Site) are set by the browser and cannot be
      // forged from page JavaScript, while curl and the CLI send neither — so
      // this costs legitimate callers nothing. Deliberately not a content-type
      // requirement, which would also close the hole but would break the
      // documented `curl -X POST .../teamclaude/reload` that sends no body.
      const crossOrigin = !isSameOriginControlRequest(req);
      if (crossOrigin && req.method === 'POST' && (req.url || '').startsWith('/teamclaude/')) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: false,
          error: 'cross-origin request refused: the control plane is not reachable from a web page',
        }));
        return;
      }

      // An inference-scoped client key (proxy.clientKeys[].scope) is one of the
      // operator's own agents or machines that should reach the model API and
      // nothing else, so every control route is refused to it, before anything
      // runs. Classified like the 404 catch-all below, so an encoded spelling or
      // the /teamrouter alias is refused too. The dashboard page is served above
      // the gate, and the data plane is not a control route, so both stay open.
      if (auth.scope === 'inference' && isControlPath(classificationPath(req.url || ''))) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'a client key scoped to inference cannot reach the control plane' }));
        return;
      }

      // A client key (proxy.clientKeys) names a tenant of the proxy, not its
      // operator: it may spend quota under its own name, read status and nudge
      // the running fleet (switch, reload — runtime-only and older than client
      // keys), but not rewrite what the config file says. The switch threshold
      // is a SETTING governing every account, and one tenant must not be able
      // to retire the whole fleet for the others; the account controls decide
      // which accounts rotation may reach at all. The shared proxy.apiKey and
      // the key-exempt loopback caller are the operator and stay allowed.
      // Refused here, before the body is read, so a request that will not be
      // honoured is never parsed.
      const clientKeyRefusal = req.method === 'POST' ? CLIENT_KEY_REFUSED_PATHS.get(req.url || '') : undefined;
      if (req.tcClient && clientKeyRefusal) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: clientKeyRefusal }));
        return;
      }
      // And the reads a tenant must not make (the service log), on the path the route itself matches (the alias is
      // already rewritten above); a query string does not change which route it is.
      const clientKeyReadRefusal = req.method === 'GET' ? CLIENT_KEY_REFUSED_READS.get((req.url || '').split('?')[0]) : undefined;
      if (req.tcClient && clientKeyReadRefusal) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: clientKeyReadRefusal }));
        return;
      }
      const ssoRefusal = sso && req.method === 'POST' ? SSO_REFUSED_PATHS.get(req.url || '') : undefined;
      if (ssoRefusal) { json(res, 403, { ok: false, error: ssoRefusal }); return; }

      // Forward-proxy request (HTTP_PROXY): an absolute-form URL is a tool
      // proxying plain HTTP to some host. Account logic is only for hosts we
      // manage (the Anthropic upstream, which is HTTPS-only and never arrives
      // this way); forward anything else transparently instead of hijacking it.
      // Dispatched BEFORE the loopback-only checks below: a page cannot make a
      // browser emit an absolute-form request line, the relay injects no fleet
      // credential, and its Host header names the TARGET, not this proxy.
      if (/^https?:\/\//i.test(req.url || '')) { relayHttpForward(req, res, shouldStripOverageHeaders(config), config.proxy); return; }

      // A request admitted ONLY by the loopback exemption — no valid key — is
      // held to two more conditions. Both target the same actor: a web page in
      // the operator's browser, whose requests are loopback-sourced too. A
      // caller that presented a valid key has proven itself and skips both.
      // With no key configured at all, the key gate admits every caller, a
      // rebound page included, so nobody has proven anything: the same two
      // conditions hold, the Host one for a loopback caller (security scan
      // 12-11 F16). On a LAN bind with no key, the LAN is trusted by that
      // choice, but not every page its users' browsers open: a LAN caller's
      // Host must name this machine directly (isDirectHostHeader).
      const openGate = auth.ok && !sso && !(/** @type {any} */ (req).tcScoped) && resolveClientAuth(config.proxy, undefined).ok;
      if (!auth.ok || openGate) {
        // Cross-origin, for every method and path this time. The control-plane
        // gate above covers its mutations, but the same no-cors trick reaches
        // POST /v1/messages, where the proxy injects a fleet credential (a quota
        // drain, with prompt content booked to the operator), and a GET of
        // /teamclaude/status is unreadable to the page only for as long as no
        // CORS header ever leaks. Same browser-set headers, same zero cost to
        // curl, the CLI and Node clients, which send neither.
        if (crossOrigin) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            type: 'error',
            error: { type: 'permission_error', message: 'cross-origin request refused: a web page cannot use the proxy without a key' },
          }));
          return;
        }
        // DNS rebinding. A page at attacker.example whose name flips to
        // 127.0.0.1 sends requests that are loopback-sourced AND same-origin as
        // far as the browser can tell, and it can read the answers. What it
        // cannot forge is the Host header, which the browser derives from its
        // own URL bar — so a key-less loopback request must name this machine.
        // A LAN caller of a key-less LAN bind is held to it too (row 502d9a2f, xreview PR 154 r2): a page in a LAN
        // user's browser whose name is rebound to the LAN address is a LAN caller, and a same-origin GET carries no
        // Origin. Its Host must name this machine directly (isDirectHostHeader): an address, a loopback name or the bind.
        const hostHeader = req.headers.host ?? req.headers[':authority'];
        const hostNamesUs = (!auth.ok || isLoopbackAddr(req.socket?.remoteAddress))
          ? isLocalHostHeader(hostHeader, boundHost())
          : isDirectHostHeader(hostHeader, boundHost());
        if (!hostNamesUs) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            type: 'error',
            error: { type: 'permission_error', message: 'request refused: the Host header does not name this proxy' },
          }));
          return;
        }
      }

      // Status endpoint
      if (req.method === 'GET' && req.url === '/teamclaude/status') {
        const status = accountManager.getStatus({ sessionDetail: config.proxy?.sessionDetail === true });
        const extra = hooks.getStatusExtra?.() || {};
        res.writeHead(200, { 'Content-Type': 'application/json' });
        // Counters only: how full the upstream admission gate is (see
        // upstream-fetch.js), never which origins or requests.
        const fable = familyStatus(config, 'fable', familyStats.fable);
        const mythos = familyStatus(config, 'mythos', familyStats.mythos);
        const failover = failoverState.snapshot(failoverPolicy(config));
        res.end(JSON.stringify({ ...extra, ...status, caller: callerView(req.tcClient, sso, auth.scope), fable, mythos, failover, overflow: routeStats.snapshot(overflowPolicy(config)), tunnels: tunnelStats.snapshot(), upstreamPool: upstreamPoolStatus(), mitm: { servedCa: servedMitmCa }, drain: drain.status() }, null, 2));
        return;
      }

      // Recent routing decisions as JSON (fork, src/routing-events.js): seat
      // switches, rebalances, 5h window starts and ends, the stagger's touches.
      // Same auth as status, which already shows every seat by name; read-only.
      // ?since=<ISO>&kind=<kind>&limit=<n>
      // A client key gets no line that can name a caller (CALLER_KINDS: another client's key, an SSO user), dropped
      // before ?kind and ?limit (Flow aa3b789d, oracle r1 on #245); the operator gets every kind.
      if (req.method === 'GET' && (req.url === '/teamclaude/events' || req.url?.startsWith('/teamclaude/events?'))) {
        const ev = /** @type {any} */ (hooks).routingEvents;
        if (!ev) { json(res, 501, { error: 'routing events not available' }); return; }
        const q = new URL(req.url, 'http://x').searchParams;
        const limit = q.has('limit') ? Number(q.get('limit')) : undefined;
        const exclude = req.tcClient ? CALLER_KINDS : null;
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ events: ev.list({ since: q.get('since'), kind: q.get('kind'), limit, exclude }), max: ev.max }, null, 2));
        return;
      }

      // The local-failover signal alone, for whoever shares the local model's
      // slot (HA warms Ember's prompt cache there and must skip while teamclaude
      // is serving from it). Same auth as status; carries no account details.
      if (req.method === 'GET' && req.url === '/teamclaude/failover') {
        const f = failoverState.snapshot(failoverPolicy(config));
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ local_failover_active: f.enabled && (f.active || f.inFlight > 0), inFlight: f.inFlight, since: f.since, lastAt: f.lastAt }));
        return;
      }

      // Tier-weighted fleet quota for lightweight consumers such as a shell or
      // Claude Code status line. Unlike /teamclaude/status this omits routing,
      // usage counters and server diagnostics, and never reaches upstream.
      if (req.method === 'GET' && req.url === '/teamclaude/quota') {
        const extra = hooks.getQuotaExtra?.() || {};
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ...accountManager.getQuotaSummary(), ...extra, overflow: routeStats.snapshot(overflowPolicy(config)) }, null, 2));
        return;
      }

      // Banked resets and windows per seat (src/seat-resets.js). READ-ONLY: it never spends a reset;
      // ?probe=1 refreshes the reading (one zero-spend usage request per seat, at most once per 10
      // minutes), ?dryRun=1 adds the opt-in redeem rule's verdict per seat and logs it.
      if (req.method === 'GET' && (req.url === '/teamclaude/resets' || req.url?.startsWith('/teamclaude/resets?'))) {
        const h = /** @type {any} */ (hooks);
        if (!h.getSeatResets) { json(res, 501, { error: 'resets not supported' }); return; }
        const q = new URL(req.url, 'http://x').searchParams;
        try {
          json(res, 200, await h.getSeatResets({ probe: q.get('probe') === '1', dryRun: q.get('dryRun') === '1' }));
        } catch (/** @type {any} */ err) {
          console.error('[TeamClaude] Seat resets failed:', err?.message || err);
          json(res, 500, { error: 'seat resets failed; see the proxy log' });
        }
        return;
      }

      // Spend ONE banked reset on ONE named seat (src/claude-resets.js redeemNamed): the operator's
      // `teamclaude resets redeem <seat>`. Irreversible, so admin only, as for saving settings: the
      // shared proxy key, or a key-less same-origin caller on this host. Client keys and SSO are refused
      // above, before the body is read. Body: {"seat": "<name>", "dryRun": true|false}; a dry run reads
      // the seat's status and stops before the claim.
      if (req.method === 'POST' && req.url === '/teamclaude/resets/redeem') {
        const h = /** @type {any} */ (hooks);
        if (!h.redeemSeatReset) { json(res, 501, { ok: false, error: 'redeem not supported' }); return; }
        const keysConfigured = !resolveClientAuth(config.proxy, undefined).ok;
        const admin = !sso && (keysConfigured && auth.ok
          ? auth.client == null
          : isLocal() && isSameOriginControlRequest(req) && isLocalHostHeader(req.headers.host ?? req.headers[':authority'], config.proxy?.host));
        if (!admin) { json(res, 403, { ok: false, error: 'spending a banked reset needs the shared proxy key' }); return; }
        /** @type {any} */
        let body;
        try { body = JSON.parse((await readControlBody(req, 4096)) || '{}'); } catch { json(res, 400, { ok: false, error: 'body must be JSON' }); return; }
        if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.seat !== 'string' || !body.seat || body.seat.length > 128) { json(res, 400, { ok: false, error: 'name one seat: {"seat": "<name>"}' }); return; }
        if (Object.hasOwn(body, 'dryRun') && typeof body.dryRun !== 'boolean') { json(res, 400, { ok: false, error: 'dryRun must be true or false' }); return; }
        if (Object.hasOwn(body, 'fiveHour') && typeof body.fiveHour !== 'boolean') { json(res, 400, { ok: false, error: 'fiveHour must be true or false' }); return; }
        if (Object.hasOwn(body, 'breakHold') && typeof body.breakHold !== 'boolean') { json(res, 400, { ok: false, error: 'breakHold must be true or false' }); return; }
        // Breaking the fleet hold is the operator's word on the command line (the shared key), never a
        // scoped key's (the plan's Reset button).
        if (body.breakHold === true && /** @type {any} */ (req).tcScoped) { json(res, 403, { ok: false, error: 'a scoped key cannot break the reset hold' }); return; }
        // A scoped key (the plan's Reset button) must repeat the seat to spend: a replayed or blind POST
        // with only a seat name cannot.
        if (/** @type {any} */ (req).tcScoped && body.dryRun !== true && body.confirm !== body.seat) { json(res, 400, { ok: false, error: 'a scoped key must repeat the seat in "confirm" to spend' }); return; }
        try {
          const r = await h.redeemSeatReset({ seat: body.seat, dryRun: body.dryRun === true, fiveHour: body.fiveHour === true, breakHold: body.breakHold === true, via: viaWhom(req) });
          json(res, 200, { ok: true, ...r });
        } catch (/** @type {any} */ err) {
          console.error('[TeamClaude] Seat reset redeem failed:', err?.message || err);
          json(res, 500, { ok: false, error: 'redeem failed; see the proxy log' });
        }
        return;
      }

      // Reload endpoint — re-sync accounts from config without a restart. This
      // is the headless equivalent of pressing 'R' in the TUI. Local control
      // only (no upstream calls); the auth gate above already applies.
      if (req.method === 'POST' && req.url === '/teamclaude/reload') {
        if (!hooks.reload) {
          res.writeHead(501, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'reload not supported' }));
          return;
        }
        try {
          const { added = 0, removed = 0 } = await hooks.reload() || {};
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, added, removed }));
        } catch (err) {
          // The reason belongs in the log, not the reply: a reload failure
          // names config paths and account details, and this endpoint is
          // reachable by anyone holding a client key.
          console.error('[TeamClaude] Reload failed:', err.message);
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'reload failed; see the proxy log' }));
        }
        return;
      }

      // ── Settings: every config key, for the dashboard's Settings view.
      //    GET is open to any authenticated caller — secrets are masked by
      //    settings.js and never leave the server. POST is admin-only: several
      //    keys (upstream, upstreamProxy, an account's upstream, the restart
      //    command, logDir) decide where tokens go or what program runs, so a
      //    per-client key — handed to every machine in the fleet — may read
      //    them but not change them. Admin = the shared proxy key, or a
      //    key-less caller on this host that is same-origin and names this
      //    host in its Host header. The last two are checked HERE, not left to
      //    the key-less block above: with no key configured at all, auth.ok is
      //    true for everyone and that block never runs — and a DNS-rebinding
      //    page that could save accounts[].upstream would receive OAuth tokens.
      if (req.url === '/teamclaude/settings' && (req.method === 'GET' || req.method === 'POST')) {
        const sh = /** @type {any} */ (hooks);
        if (!sh.getSettings || !sh.saveSettings) { json(res, 501, { error: 'settings not supported' }); return; }
        const keysConfigured = !resolveClientAuth(config.proxy, undefined).ok;
        const admin = keysConfigured && auth.ok
          ? auth.client == null
          : isLocal() && isSameOriginControlRequest(req) && isLocalHostHeader(req.headers.host ?? req.headers[':authority'], config.proxy?.host);
        if (req.method === 'GET') {
          try { json(res, 200, { ...(await sh.getSettings()), canEdit: admin, ...(sso ? { ssoEditable: [...SSO_EDITABLE], ssoEditableAccount: [...SSO_EDITABLE_ACCOUNT] } : {}) }); }
          catch (err) { console.error('[TeamClaude] Settings read failed:', /** @type {Error} */ (err).message); json(res, 500, { error: 'settings unavailable; see the proxy log' }); }
          return;
        }
        if (!admin) { json(res, 403, { error: 'saving settings needs the shared proxy key (or the dashboard opened on the proxy\'s own host); a client key can only view them' }); return; }
        let changes;
        try { changes = JSON.parse((await readControlBody(req, 1024 * 1024)) || '{}'); } catch { json(res, 400, { error: 'body must be JSON (at most 1 MiB)' }); return; }
        const forbidden = sso ? ssoForbiddenChanges(changes) : [];
        if (forbidden.length) { json(res, 403, { ok: false, problems: forbidden.map((k) => `${k}: changing this needs the proxy key, not the SSO sign-in`) }); return; }
        try {
          const result = await sh.saveSettings(changes);
          console.log(`[TeamClaude] Settings saved ${viaWhom(req)}: ${[...result.applied, ...result.needsRestart].join(', ') || 'no changes'}`);
          emitActivity({ type: 'settings', applied: result.applied, needsRestart: result.needsRestart });
          json(res, 200, { ok: true, ...result });
        } catch (caught) {
          const err = /** @type {any} */ (caught);
          if (Array.isArray(err.problems)) { json(res, 400, { ok: false, problems: err.problems }); return; }
          console.error('[TeamClaude] Settings save failed:', err.message);
          json(res, 500, { ok: false, error: 'save failed; see the proxy log' });
        }
        return;
      }

      // ── Web dashboard controls (the /ui page itself is served above the
      //    gate; everything it calls is below it) ─────────────────────────

      // POST /teamclaude/account — one change to one account, named by `name`:
      //   {disabled}  enable/disable (live + persisted, so a restart doesn't
      //               undo it; re-enable also clears a stuck error state);
      //   {threshold: {bucket, percent|null}}  the account's own switch
      //               threshold for one bucket, null = follow the fleet again
      //               (config file under its lock, then a reload applies it);
      //   {remove: true, confirm: <name>}  unlink: the path the MCP
      //               remove_account tool takes (live drop, tombstone, entry and
      //               credentials gone from the config file). `confirm` repeats
      //               the name, so a stray or replayed body cannot remove one.
      if (req.method === 'POST' && req.url === '/teamclaude/account') {
        /** @type {any} */ let body;
        try { body = JSON.parse((await readControlBody(req)) || '{}') ?? {}; } catch { json(res, 400, { error: 'body must be JSON' }); return; }
        const { name } = body;
        const asked = ['disabled', 'threshold', 'remove'].filter(k => body[k] !== undefined);
        if (asked.length !== 1) { json(res, 400, { error: 'give exactly one of disabled, threshold or remove' }); return; }
        // A dashboard SSO sign-in may not add a seat (SSO_REFUSED_PATHS), so it
        // may not take one away either: what it removed it could not restore.
        if (asked[0] === 'remove' && /** @type {any} */ (req).tcSso) { json(res, 403, { error: 'unlinking an account needs the proxy key (use the desktop launcher)' }); return; }
        const idx = accountManager.accounts.findIndex(a => a.name === name);
        if (typeof name !== 'string' || idx < 0) { json(res, 404, { error: `account "${name}" not found` }); return; }
        if (accountManager.accounts[idx]._removing) { json(res, 409, { error: `"${name}" is being unlinked` }); return; }

        if (asked[0] === 'threshold') {
          const t = body.threshold;
          if (!t || typeof t !== 'object' || Array.isArray(t)) { json(res, 400, { error: 'threshold is {bucket, percent}; percent null follows the fleet' }); return; }
          if (!hooks.reload) { json(res, 501, { error: 'threshold change not supported' }); return; }
          // Bound to the entry this card shows by its id, not resolved again by
          // name: a rename on disk meanwhile must not move the write onto
          // another account (xreview, 2026-11-01).
          const id = accountManager.accounts[idx].id;
          if (!id) { json(res, 409, { error: `"${name}" has no entry id in the config file; reload and try again` }); return; }
          let result;
          try {
            await atomicConfigUpdate((/** @type {Record<string, any>} */ c) => { result = setAccountThreshold(c, name, { id, bucket: t.bucket, percent: t.percent === undefined ? NaN : t.percent }); });
          } catch (err) {
            const bad = err instanceof ConfigOpError;
            console.error(`[TeamClaude] Threshold change for "${name}" failed:`, /** @type {Error} */ (err).message);
            json(res, bad ? 400 : 500, { error: bad ? /** @type {Error} */ (err).message : 'threshold change failed; see the proxy log' });
            return;
          }
          try { await hooks.reload(); } catch (err) {
            console.error('[TeamClaude] Reload after an account threshold change failed:', /** @type {Error} */ (err).message);
            json(res, 500, { error: 'saved to the config file, but the reload failed; see the proxy log' });
            return;
          }
          const r = /** @type {any} */ (result);
          console.log(`[TeamClaude] Account "${name}" ${t.bucket} threshold ${t.percent === null ? 'follows the fleet' : `set to ${t.percent}%`} ${viaWhom(req)}`);
          emitActivity({ type: 'account-threshold', name, bucket: t.bucket, percent: t.percent, switchThreshold: r.switchThreshold });
          json(res, 200, { name, ...r });
          return;
        }

        if (asked[0] === 'remove') {
          if (body.remove !== true || body.confirm !== name) { json(res, 400, { error: 'unlinking needs remove: true and confirm set to the account name' }); return; }
          // The shared removal (account-removal.js): refused while requests run
          // or the entry is unpaired; the file first, the live fleet after.
          let found = false;
          try {
            await removeAccountGuarded({
              accountManager, config, index: idx,
              persist: (entryId) => atomicConfigUpdate((/** @type {Record<string, any>} */ disk) => {
                const before = Array.isArray(disk.accounts) ? disk.accounts.length : 0;
                disk.accounts = (disk.accounts || []).filter((/** @type {any} */ a) => a?.id !== entryId);
                found = disk.accounts.length < before;
              }),
              restore: (entry, at) => atomicConfigUpdate((/** @type {Record<string, any>} */ disk) => {
                disk.accounts = Array.isArray(disk.accounts) ? disk.accounts : [];
                if (!disk.accounts.some((/** @type {any} */ a) => a?.id === entry.id)) disk.accounts.splice(Math.min(at, disk.accounts.length), 0, entry);
              }),
            });
          } catch (err) {
            const e = /** @type {any} */ (err);
            if (!(err instanceof RemovalError)) throw err;
            if (e.status === 500) console.error(`[TeamClaude] Saving the removal of "${name}" failed:`, e.cause?.message);
            json(res, e.status, { error: e.status === 500 ? e.message + '; see the proxy log' : e.message });
            return;
          }
          console.log(`[TeamClaude] Account "${name}" unlinked ${viaWhom(req)}`);
          emitActivity({ type: 'account-removed', name });
          json(res, 200, { name, removed: true, persisted: found });
          return;
        }

        const { disabled } = body;
        try {
          accountManager.setDisabled(idx, !!disabled);
          await hooks.persistAccountDisabled?.(name, !!disabled);
          console.log(`[TeamClaude] Account "${name}" ${disabled ? 'disabled' : 'enabled'} ${viaWhom(req)}`);
          emitActivity({ type: 'account', name, disabled: !!disabled });
          json(res, 200, { name, disabled: !!disabled });
        } catch (err) { json(res, 400, { error: /** @type {Error} */ (err).message }); }
        return;
      }

      // ── Reauth: browser-driven OAuth re-login for an existing account.
      //    POST /teamclaude/reauth starts a PKCE session; completion races the
      //    localhost callback against a pasted code (…/code); GET polls. ──
      if (req.url === '/teamclaude/reauth' && req.method === 'GET') {
        if (!hooks.reauth) { json(res, 501, { error: 'reauth not supported' }); return; }
        json(res, 200, hooks.reauth.status());
        return;
      }
      if (req.method === 'POST' && req.url === '/teamclaude/reauth') {
        if (!hooks.reauth) { json(res, 501, { error: 'reauth not supported' }); return; }
        try {
          const { name } = JSON.parse((await readControlBody(req)) || '{}');
          if (!name) { json(res, 400, { error: 'Missing "name"' }); return; }
          // Strict for anyone but the key-holding operator: an entry with no
          // stored identity would accept any sign-in (security review, 2026-10-26).
          const { authUrl } = await hooks.reauth.start(name, { strict: !!(req.tcClient || req.tcSso), owner: reauthOwner(req), via: viaWhom(req) });
          console.log(`[TeamClaude] Reauth started for "${name}" ${viaWhom(req)}`);
          emitActivity({ type: 'reauth', name });
          json(res, 200, { ok: true, authUrl });
        } catch (err) { json(res, err.status || 500, { error: err.message }); }
        return;
      }
      if (req.method === 'POST' && req.url === '/teamclaude/reauth/code') {
        if (!hooks.reauth) { json(res, 501, { error: 'reauth not supported' }); return; }
        try {
          const { code } = JSON.parse((await readControlBody(req)) || '{}');
          json(res, 200, await hooks.reauth.submitCode(code, { owner: reauthOwner(req), via: viaWhom(req) }));
        } catch (err) { json(res, err.status || 500, { error: err.message }); }
        return;
      }
      if (req.method === 'POST' && req.url === '/teamclaude/reauth/cancel') {
        if (!hooks.reauth) { json(res, 501, { error: 'reauth not supported' }); return; }
        try { hooks.reauth.cancel({ owner: reauthOwner(req) }); } catch (err) { const e = /** @type {any} */ (err); json(res, e.status || 500, { error: e.message }); return; }
        json(res, 200, hooks.reauth.status());
        return;
      }

      // POST /teamclaude/ui-ticket — mint a one-time ticket that carries the
      // presented key into /ui (the desktop launcher). Client keys are refused
      // above; a key-less loopback caller has no key to hand over.
      if (req.method === 'POST' && req.url === '/teamclaude/ui-ticket') {
        // With no keys configured every caller is "authenticated" and the page
        // needs no key at all: nothing to hand over, and no slots to fill.
        const keysConfigured = !resolveClientAuth(config.proxy, undefined).ok;
        if (!keysConfigured || !keyAuth.ok || typeof clientKey !== 'string') { json(res, 400, { ok: false, error: 'present the key the dashboard should use (x-api-key)' }); return; }
        const ticket = uiTickets.mint(clientKey);
        if (!ticket) { json(res, 429, { ok: false, error: 'too many unredeemed tickets; try again in a minute' }); return; }
        console.log('[TeamClaude] Dashboard ticket issued (launcher)');
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: true, ticket, expiresInMs: 60_000 }));
        return;
      }

      // ── Add account: browser-driven OAuth sign-in for a NEW account. Same
      //    shape as reauth (start / code / cancel / GET poll); the save goes
      //    through the CLI login's upsert, so the name comes from the profile
      //    unless the dashboard passed one. ──
      if (req.url === '/teamclaude/add-account' && req.method === 'GET') {
        if (!hooks.addAccount) { json(res, 501, { error: 'add-account not supported' }); return; }
        json(res, 200, hooks.addAccount.status());
        return;
      }
      if (req.method === 'POST' && req.url === '/teamclaude/add-account') {
        if (!hooks.addAccount) { json(res, 501, { error: 'add-account not supported' }); return; }
        try {
          const { name } = JSON.parse((await readControlBody(req)) || '{}');
          if (name != null && typeof name !== 'string') { json(res, 400, { error: '"name" must be a string' }); return; }
          // Logged below and written to the config: one plain line or nothing.
          if (name && !validAccountName(name.trim())) { json(res, 400, { error: 'a name is at most 128 characters, without control characters' }); return; }
          const { authUrl } = await hooks.addAccount.start({ name, via: viaWhom(req) });
          console.log(`[TeamClaude] Add account started ${viaWhom(req)}${name ? ` as "${name}"` : ''}`);
          emitActivity({ type: 'add-account', name: name || null });
          json(res, 200, { ok: true, authUrl });
        } catch (err) { const e = /** @type {{ status?: number, message: string }} */ (err); json(res, e.status || 500, { error: e.message }); }
        return;
      }
      if (req.method === 'POST' && req.url === '/teamclaude/add-account/code') {
        if (!hooks.addAccount) { json(res, 501, { error: 'add-account not supported' }); return; }
        try {
          const { code } = JSON.parse((await readControlBody(req)) || '{}');
          json(res, 200, await hooks.addAccount.submitCode(code, { via: viaWhom(req) }));
        } catch (err) { const e = /** @type {{ status?: number, message: string }} */ (err); json(res, e.status || 500, { error: e.message }); }
        return;
      }
      if (req.method === 'POST' && req.url === '/teamclaude/add-account/cancel') {
        if (!hooks.addAccount) { json(res, 501, { error: 'add-account not supported' }); return; }
        hooks.addAccount.cancel();
        json(res, 200, hooks.addAccount.status());
        return;
      }

      // GET /teamclaude/activity — SSE stream of request lifecycle + control
      // events. Replays recent terminal events so a fresh page isn't blank.
      if (req.method === 'GET' && req.url === '/teamclaude/activity') {
        const caller = req.tcClient ? `client:${req.tcClient}` : 'operator';
        const mine = activityByCaller.get(caller) ?? 0;
        if (activityClients.size >= activityMaxSubscribers || mine >= activityMaxPerCaller) {
          res.setHeader('Retry-After', '30');
          json(res, 503, { error: activityClients.size >= activityMaxSubscribers ? 'too many activity streams are open' : 'this key has too many activity streams open' });
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' });
        res.flushHeaders();   // open now, even with nothing to replay
        // Counted, and the release registered, before anything is written: every way out below ends in 'close'.
        activityClients.add(res);
        activityByCaller.set(caller, mine + 1);
        let counted = true;
        // Uncounted once, whichever way it ends (the client goes, or a stalled reader is dropped).
        res.once('close', () => {
          activityClients.delete(res);
          if (!counted) return;
          counted = false;
          const n = (activityByCaller.get(caller) ?? 1) - 1;
          if (n > 0) activityByCaller.set(caller, n); else activityByCaller.delete(caller);
        });
        const replay = new Set(['req_end', 'switched', 'threshold']);
        for (const e of activityBuf.filter(ev => replay.has(ev.type)).slice(-100)) {
          // The replay obeys the same drop threshold as live events.
          let ok = true;
          try { res.write(`data: ${JSON.stringify(e)}\n\n`); } catch { ok = false; }
          if (!ok || res.writableLength > activityMaxBuffered) { activityClients.delete(res); res.destroy(); return; }
        }
        return;
      }

      // GET /teamclaude/logs — SSE tail of this service's log: journald by
      // default, or a file (`service.logs: { file }`) on a host without
      // systemd. See service-control.js.
      if (req.method === 'GET' && req.url === '/teamclaude/logs') {
        // 501 is the page's "stop for good" answer (its stream reader, like
        // EventSource before it, gives up instead of respawning journalctl
        // every few seconds on a host that lacks it).
        const source = resolveLogSource(config);
        if (source.kind === 'off') { json(res, 501, { error: `logs unavailable: ${source.reason}` }); return; }
        if (source.kind === 'journald' && journalctlBroken) {
          json(res, 501, { error: 'logs unavailable: journalctl is not installed here; set service.logs to { "file": "<path>" }' });
          return;
        }
        if (logStreams >= 4) { json(res, 503, { error: 'too many concurrent log streams' }); return; }
        logStreams++;
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' });
        if (source.kind === 'file') {
          let closed = false;
          let stop = () => {};
          const done = () => { if (closed) return; closed = true; logStreams--; stop(); };
          // Every write goes through here: nothing reaches a response that has
          // ended or been destroyed (a write after end is an uncaught error that
          // would take the whole proxy down).
          const send = (/** @type {string} */ text) => {
            if (closed || res.writableEnded || res.destroyed) return;
            res.write(`data: ${JSON.stringify(text)}\n\n`);
            // A reader that has fallen this far behind (the bound is on top of
            // the kernel's socket buffers, so it has read nothing for a long
            // while) is dropped rather than buffered for: the tail stops with
            // it, the socket and its queued bytes are let go, and the page
            // reconnects and starts again from the tail.
            if (res.writableLength > logMaxBuffered) { done(); res.destroy(); }
          };
          stop = tailFile(source.path, {
            onLine: send,
            // Said once in the stream itself, so the page shows why it is empty.
            onError: (err) => send(`[TeamClaude] cannot read ${source.path}: ${err?.code || err?.message}`),
          });
          // tailFile calls back only after its first await, but should a
          // callback ever run before it returns and drop the reader, the real
          // stop() must still run.
          if (closed) stop();
          req.on('close', done);
          res.on('close', done);
          return;
        }
        // stderr ignored so a chatty journalctl can't block on an unread pipe.
        const child = spawn('journalctl',
          ['--user', '-u', 'teamclaude.service', '-n', '100', '-f', '--no-pager', '--output=short-iso'],
          { stdio: ['ignore', 'pipe', 'ignore'] });
        child.stdout.on('data', chunk => {
          if (res.writableEnded || res.destroyed) return;
          for (const line of chunk.toString().split('\n')) {
            // Honor backpressure: if the socket buffer is full, pause the tail
            // until it drains so a slow/stalled reader can't balloon RSS.
            if (line.trim() && !res.write(`data: ${JSON.stringify(line)}\n\n`)) child.stdout.pause();
          }
        });
        res.on('drain', () => child.stdout.resume());
        child.on('error', () => { journalctlBroken = true; if (!res.writableEnded) res.end(); });
        // 'close', not 'exit': exit can come before the last stdout chunk.
        child.on('close', () => { if (!res.writableEnded) res.end(); });
        let closed = false;
        const done = () => { if (closed) return; closed = true; logStreams--; child.kill(); };
        req.on('close', done);
        res.on('close', done);
        return;
      }

      // Drain for maintenance (drain.js, upstream 96e1255). While draining, the forwarding listener
      // refuses NEW requests with a 503 and lets the ones in flight finish. The control plane stays
      // open, so the operator can undrain. Local control only: the auth and cross-origin gates above
      // apply, and a client key is refused by CLIENT_KEY_REFUSED_PATHS. Nothing is written to the
      // config, so a restart clears it. Not the restart drain (SIGTERM, drainSeconds).
      if (req.method === 'POST' && (req.url === '/teamclaude/drain' || req.url === '/teamclaude/undrain')) {
        const wantDrain = req.url === '/teamclaude/drain';
        const wasDraining = drain.isDraining();
        if (wantDrain) drain.start();
        else drain.stop();
        if (wantDrain && !wasDraining) {
          console.log(`[TeamClaude] Draining ${viaWhom(req)}: new requests get 503 until /teamclaude/undrain (${drain.status().inFlight} in flight)`);
        } else if (!wantDrain && wasDraining) {
          console.log(`[TeamClaude] Drain lifted ${viaWhom(req)}: accepting new requests`);
        }
        json(res, 200, { ok: true, ...drain.status() });
        return;
      }

      // POST /teamclaude/restart — restart the service the way `service.restart`
      // says (default: the systemd user unit). Answers 200 only once the
      // restart is actually under way; a host that cannot do it gets 501 with
      // the setting that fixes it, instead of a "restarting" that never happens.
      if (req.method === 'POST' && req.url === '/teamclaude/restart') {
        const method = resolveRestartMethod(config);
        if (method.kind === 'off') { json(res, 501, { restarting: false, error: `restart unavailable: ${method.reason}` }); return; }
        // One restart at a time: repeated clicks (or a looping client) must
        // not fan out into a process per request.
        if (restartInFlight) { json(res, 409, { restarting: true, error: 'a restart is already under way' }); return; }
        restartInFlight = true;
        // The process normally dies under it; if it is still here a while
        // later the restart did not happen, so allow another try.
        setTimeout(() => { restartInFlight = false; }, RESTART_RETRY_MS).unref?.();
        if (method.kind === 'exit') {
          console.log(`[TeamClaude] Restart requested ${viaWhom(req)}: exiting with status ${EXIT_FOR_RESTART} for the supervisor to restart`);
          json(res, 200, { restarting: true });
          res.on('finish', () => setTimeout(() => (/** @type {any} */ (hooks).exitProcess || process.exit)(EXIT_FOR_RESTART), 250));
          return;
        }
        const started = await startRestartCommand(method.argv, { spawnFn: /** @type {any} */ (hooks).spawnFn });
        if (!started.ok) {
          restartInFlight = false;
          console.error(`[TeamClaude] Restart ${viaWhom(req)} failed: ${started.error}`);
          json(res, started.status || 500, { restarting: false, error: started.error });
          return;
        }
        json(res, 200, { restarting: true });
        return;
      }

      // Account controls — the web equivalent of `teamclaude priority` and
      // `teamclaude disable` / `enable`. Local control only (no upstream
      // calls); the auth and cross-origin gates above already apply, and the
      // hook writes through atomicConfigUpdate so a refusal leaves the file
      // untouched. Both answer with the account as it now stands, because a
      // relative move ('first'/'last') picks a number the caller did not send.
      if (req.method === 'POST' && (req.url === '/teamclaude/priority' || req.url === '/teamclaude/disable')) {
        const isPriority = req.url === '/teamclaude/priority';
        const hook = isPriority ? hooks.setAccountPriority : hooks.setAccountDisabled;
        if (!hook) {
          res.writeHead(501, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: `${isPriority ? 'priority' : 'enable/disable'} not supported` }));
          return;
        }
        // Checked before the write, not after: a change that lands on disk but
        // never takes effect in the running server is the worst of both, and
        // a server with no reload hook has nothing to make it take effect.
        if (!hooks.reload) {
          res.writeHead(501, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'reload not supported' }));
          return;
        }
        let body;
        try {
          // `?? {}`: JSON.parse('null') is a value, and `.account` of it throws.
          body = JSON.parse(await readControlBody(req) || '{}') ?? {};
        } catch (err) {
          const tooLarge = /** @type {Error} */ (err).message === 'body too large';
          res.writeHead(tooLarge ? 413 : 400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: tooLarge ? 'request body too large' : 'invalid request body' }));
          return;
        }
        if (typeof body.account !== 'string' || !body.account.trim()) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'missing "account"' }));
          return;
        }
        try {
          const result = isPriority
            ? await hook(body.account.trim(), { priority: body.priority, place: body.place, orgFilter: body.org })
            : await hook(body.account.trim(), body.disabled, { orgFilter: body.org });
          // The write is on disk; the reload is what makes it live. Same
          // split as the MCP changeSetting tool: a reload failure is reported
          // as such, not as a refused change, because the file did change.
          try {
            await hooks.reload();
          } catch (err) {
            console.error('[TeamClaude] Reload after an account change failed:', /** @type {Error} */ (err).message);
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'saved to the config file, but the reload failed; see the proxy log' }));
            return;
          }
          // Leave a trace where the manual switch already leaves one: on a
          // headless deployment this endpoint is the only way the change
          // happens, and an account leaving rotation should never be silent.
          console.log(`[TeamClaude] ${isPriority
            ? `Set priority of "${result.name}" to ${result.priority}`
            : `${result.disabled ? 'Disabled' : 'Enabled'} account "${result.name}"`} (control endpoint)`);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, ...result }));
        } catch (err) {
          // A ConfigOpError is the caller's own input (unknown or ambiguous
          // account, bad priority) and is safe to echo; anything else is ours.
          const known = err instanceof ConfigOpError;
          const message = /** @type {Error} */ (err).message;
          if (!known) console.error('[TeamClaude] Account control failed:', message);
          res.writeHead(known ? 400 : 500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: known ? message : 'account change failed; see the proxy log' }));
        }
        return;
      }

      // One-shot quota probe — the web equivalent of the TUI's `p` key. It is
      // zero-spend and only available when the running server has a prober.
      if (req.method === 'POST' && req.url === '/teamclaude/probe') {
        if (!hooks.probeQuota) {
          res.writeHead(501, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'quota probe not supported' }));
          return;
        }
        try {
          // How many OAuth accounts were eligible, so the dashboard can say
          // "probed N account(s)".
          const probed = accountManager.accounts.filter(a => a.type === 'oauth' && a.credential).length;
          await hooks.probeQuota();
          emitActivity({ type: 'probe', value: probed });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, probed }));
        } catch (err) {
          console.error('[TeamClaude] Quota probe failed:', err.message);
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'quota probe failed; see the proxy log' }));
        }
        return;
      }

      // Switch endpoint — make one account the preferred one, the headless
      // equivalent of picking it with 's' in the TUI. Both do the same single
      // thing: move currentIndex. That is a preference, and a weak one: _select
      // abandons it as soon as the account is unavailable, and also whenever any
      // available account carries a strictly lower priority value. So the answer
      // reports whether the choice will actually take effect rather than only
      // that it was recorded. Body:
      // {"account": "<name|email|accountUuid|accountUuid/orgUuid|orgUuid>"}.
      // Local control only (no upstream calls); the auth gate above applies.
      if (req.method === 'POST' && req.url === '/teamclaude/switch') {
        const names = () => (accountManager.accounts || []).map(a => a.name);
        let target;
        try {
          const raw = await readControlBody(req);
          target = JSON.parse(raw || '{}')?.account;
        } catch (err) {
          // Say which of the two it was, but never echo the parser's own message
          // back to a caller — that is our internals, not their input.
          const tooLarge = err.message === 'body too large';
          res.writeHead(tooLarge ? 413 : 400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: tooLarge ? 'request body too large' : 'invalid request body' }));
          return;
        }
        if (typeof target !== 'string' || !target.trim()) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'missing "account"', accounts: names() }));
          return;
        }
        const index = resolveAccountPin(accountManager, target);
        if (index == null) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: `no such account "${target}"`, accounts: names() }));
          return;
        }
        accountManager.setCurrentAccount(index);
        const name = accountManager.accounts[index].name;
        emitActivity({ type: 'switched', account: name });
        // Recording the choice and the choice taking effect are two different
        // things: selection skips an account it cannot use on the very next
        // request, so a bare "ok" would be a lie for a disabled or spent target.
        // The switch still happens (that is the TUI's behaviour) and the answer
        // says whether traffic will follow it.
        const { eligible, reason } = accountManager.eligibility(index);
        // Leave a trace where every other account change already leaves one: the
        // TUI swaps console.log for its activity pane and headless mode tees it
        // to the activity log, so this one line covers both. Without it a manual
        // switch is the only account change that happens invisibly — on exactly
        // the background-service deployment this endpoint exists for.
        console.log(`[TeamClaude] Switched to account "${name}" (manual)`
          + (eligible ? '' : ` — ${reason}, so rotation will not use it`));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, account: name, eligible, ...(reason ? { reason } : {}) }));
        return;
      }

      // Seat override (row 3b5541e3; JP 2026-11-29 "teamclaude needs a change token button"): put EVERY request on one
      // named seat for a while, the admin seat included, then let rotation resume. Body {"account": "<name>",
      // "minutes": 1-720 (default 60)} sets it; {"clear": true} ends it. Stronger than /teamclaude/switch (which moves
      // a cursor rotation abandons at once), so it is the operator's alone: a client key is refused above, and a
      // scoped key cannot reach it. The answer says whether it is in effect now, and why not.
      if (req.method === 'POST' && req.url === '/teamclaude/seat') {
        const names = () => (accountManager.accounts || []).map((/** @type {any} */ a) => a.name);
        /** @type {any} */
        let body;
        try {
          body = JSON.parse((await readControlBody(req)) || '{}');
        } catch (/** @type {any} */ err) {
          const tooLarge = err?.message === 'body too large';
          json(res, tooLarge ? 413 : 400, { ok: false, error: tooLarge ? 'request body too large' : 'invalid request body' });
          return;
        }
        if (body?.clear === true) {
          const had = accountManager.clearSeatOverride();
          if (had) { console.log('[TeamClaude] Seat override cleared (manual); rotation resumes'); emitActivity({ type: 'seat-override', account: null }); }
          json(res, 200, { ok: true, cleared: had });
          return;
        }
        const target = body?.account;
        if (typeof target !== 'string' || !target.trim()) { json(res, 400, { ok: false, error: 'missing "account" (or {"clear": true})', accounts: names() }); return; }
        const minutes = body.minutes === undefined ? 60 : body.minutes;
        const index = resolveAccountPin(accountManager, target);
        // a fixed error: the submitted selector is never reflected (in the reply, the log or the CLI), only the known names
        if (index == null) { json(res, 404, { ok: false, error: 'no such account', accounts: names() }); return; }
        const set = accountManager.setSeatOverride(index, minutes, req.tcClient ? `client:${req.tcClient}` : (sso ? `sso:${sso}` : 'operator'));
        if (!set.ok) { json(res, 400, { ok: false, error: set.reason }); return; }
        const state = accountManager.seatOverrideState();
        console.log(`[TeamClaude] Seat override: every request goes to "${set.account}" until ${set.until} (manual)`
          + (state?.inEffect ? '' : ` — not in effect now: ${state?.reason}, so rotation carries requests until it can serve`));
        emitActivity({ type: 'seat-override', account: set.account });
        json(res, 200, { ok: true, account: set.account, until: set.until, inEffect: !!state?.inEffect, ...(state?.reason ? { reason: state.reason } : {}) });
        return;
      }

      // Session pin — move ONE client session onto a named account, leaving the
      // rest of the fleet where it is (`teamclaude switch <account> --session`,
      // issue #543). Body: {"sessionId": "<x-claude-code-session-id>",
      // "account": "<as for /switch>" | null}; null clears the pin. Runtime
      // only, like /switch: it lives in the manager and dies with the process.
      // The answer says whether the proxy has seen the session, because a pin on
      // an id no request carries pins nothing, and the CLI says so.
      if (req.method === 'POST' && req.url === '/teamclaude/session-pin') {
        const names = () => (accountManager.accounts || []).map((/** @type {any} */ a) => a.name);
        let body;
        try {
          body = JSON.parse((await readControlBody(req)) || '{}');
        } catch (/** @type {any} */ err) {
          const tooLarge = err.message === 'body too large';
          res.writeHead(tooLarge ? 413 : 400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: tooLarge ? 'request body too large' : 'invalid request body' }));
          return;
        }
        const sessionId = body?.sessionId;
        if (typeof sessionId !== 'string' || !SESSION_ID_SHAPE.test(sessionId)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'missing or malformed "sessionId"' }));
          return;
        }
        const target = body.account;
        if (target !== null && (typeof target !== 'string' || !target.trim())) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'missing "account" (null clears the pin)', accounts: names() }));
          return;
        }
        const seen = accountManager.sessionTracker.knowsSession(sessionId);
        const shown = sessionId.slice(0, 8);
        if (target === null) {
          const cleared = accountManager.sessionPins.set(sessionId, null);
          if (cleared) console.log(`[TeamClaude] Session ${shown} unpinned (manual)`);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, sessionId, account: null, cleared, seen }));
          return;
        }
        const index = resolveAccountPin(accountManager, target);
        if (index == null) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: `no such account "${target}"`, accounts: names() }));
          return;
        }
        // The name, not the index: see session-pins.js.
        const name = accountManager.accounts[index].name;
        accountManager.sessionPins.set(sessionId, name);
        const { eligible, reason } = accountManager.eligibility(index);
        console.log(`[TeamClaude] Session ${shown} pinned to account "${name}" (manual)`
          + (eligible ? '' : ` — ${reason}, so its requests will fail until that changes`));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, sessionId, account: name, seen, eligible, ...(reason ? { reason } : {}) }));
        return;
      }

      // Threshold endpoint — the utilization at which rotation leaves an
      // account, the web equivalent of `teamclaude threshold <1-100>` and of the
      // set_threshold MCP tool. Unlike /switch, which only moves currentIndex in
      // the running manager, this is a SETTING: it goes through the config file
      // under its lock and a reload applies it, so it survives a restart and
      // does not clobber a concurrent writer (changeSetting in mcp-tools.js
      // takes the same two steps for the same reason).
      // Body: {"percent": <1-100>}. Local control only; the gates above apply,
      // including the cross-origin refusal — the dashboard's own fetch is
      // same-origin, so it passes while another site's no-cors POST does not —
      // and the client-key refusal, since this is a setting and not a nudge.
      if (req.method === 'POST' && req.url === '/teamclaude/threshold') {
        // Body: {"percent"} sets the default bucket; {"bucket", "percent"} sets
        // one bucket (the dashboard's 5h and 7d sliders), where a null percent
        // drops that bucket's override. Neither form touches another bucket:
        // with two sliders, a save from one must not wipe what the other set
        // (dashboard limits, 2026-11-01; the endpoint used to go through
        // setThreshold, which replaces the whole table).
        let body;
        try {
          const raw = await readControlBody(req);
          body = JSON.parse(raw || '{}') ?? {};
        } catch (err) {
          const message = /** @type {Error} */ (err).message;
          const tooLarge = message === 'body too large';
          res.writeHead(tooLarge ? 413 : 400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: tooLarge ? 'request body too large' : 'invalid request body' }));
          return;
        }
        const bucket = body.bucket === undefined ? 'default' : body.bucket;
        const percent = body.percent;
        if (bucket !== 'default' && !QUOTA_BUCKETS.includes(bucket)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: `bucket must be one of: default, ${QUOTA_BUCKETS.join(', ')}` }));
          return;
        }
        // What counts as a percentage is the shared rule's to say (1–100, kept
        // to tenths); restating the range here would let the two drift. Checked
        // before the write so a bad number never takes the config lock. Null
        // drops a bucket's override; the default has nothing to fall back to.
        if (!(percent === null && bucket !== 'default') && thresholdRatio(percent) === null) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'percent must be a number from 1 to 100' }));
          return;
        }
        // Without a reload hook the setting could be saved but never applied:
        // the file would claim a number the running fleet ignored until the
        // next restart. Refused up front, as /probe refuses without a prober,
        // rather than written and then reported as half-done.
        if (!hooks.reload) {
          res.writeHead(501, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'threshold change not supported' }));
          return;
        }
        let saved;
        try {
          const disk = await atomicConfigUpdate((/** @type {Record<string, any>} */ c) => { setBucketThresholds(c, [[bucket, percent]]); });
          saved = disk.switchThreshold;
        } catch (err) {
          const message = /** @type {Error} */ (err).message;
          // A ConfigOpError is the caller's input being refused and says so in
          // words meant for them; anything else is ours and goes to the log.
          const bad = err instanceof ConfigOpError;
          console.error('[TeamClaude] Threshold change failed:', message);
          res.writeHead(bad ? 400 : 500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: bad ? message : 'threshold change failed; see the proxy log' }));
          return;
        }
        // Saved is not applied: rotation reads the threshold off the manager,
        // which a reload refreshes (reloadAccounts in index.js assigns
        // switchThreshold onto it). Without this the file would claim a number
        // the running fleet ignored until the next restart.
        try {
          await hooks.reload();
        } catch (err) {
          const message = /** @type {Error} */ (err).message;
          console.error('[TeamClaude] Reload after a threshold change failed:', message);
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'saved to the config file, but the reload failed; see the proxy log' }));
          return;
        }
        // The same trace a manual switch leaves, and for the same reason: on the
        // background-service deployment this endpoint exists for, a threshold
        // that quietly retires an account would otherwise change nothing visible.
        const table = thresholdTable(saved);
        const said = percent === null ? 'follows the default again' : `set to ${Math.round(table[bucket] * 1000) / 10}%`;
        console.log(`[TeamClaude] Switch threshold${bucket === 'default' ? '' : ` (${bucket})`} ${said} ${viaWhom(req)}`);
        emitActivity({ type: 'threshold', bucket, value: percent === null ? null : table[bucket], switchThreshold: table.default, switchThresholds: typeof saved === 'object' ? saved : null });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        // `switchThreshold` stays the default as a number (what the endpoint
        // has always answered); the table rides beside it, as in /status.
        res.end(JSON.stringify({ ok: true, bucket, switchThreshold: table.default, switchThresholds: typeof saved === 'object' ? saved : null, dropped: [] }));
        return;
      }

      // MCP management endpoint — the tool-shaped face of this control plane,
      // off unless proxy.mcp says otherwise. The gates above are the same ones
      // the other /teamclaude/ routes pass, with one addition: a config with no
      // key at all admits every caller as authenticated, from any address and
      // without the rebinding check on key-less loopback requests — so
      // keylessMcpRefusal asks both here.
      // A trailing slash and a query string are matched too: this URL is typed
      // into a client by hand, and a near miss would fall through to the
      // forwarder below with a fleet credential attached.
      if (/^\/teamclaude\/mcp\/?(\?|$)/.test(req.url || '')) {
        const refusal = keylessMcpRefusal(req.headers, req.socket, config.proxy, boundHost());
        if (refusal) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: refusal }));
          return;
        }
        await serveManagementMcp(req, res, { accountManager, config, hooks, client: req.tcClient, readBody: readControlBody });
        return;
      }

      // Every control route above matches an exact method and path, so a typo —
      // or just the wrong verb, `GET /teamclaude/reload` — fell through to the
      // forwarder: the request went upstream under a fleet account's credential
      // and the client got THAT server's 404 (#420). The prefix is ours, so
      // whatever under it no route claimed is answered here. Read on the
      // classification path like every other prefix test; `/tc-acct/` and an
      // absolute-form proxy URL do not start with it and are untouched.
      const controlPath = classificationPath(req.url);
      // Both prefixes: an encoded spelling of the new one (`/%74eamrouter/`)
      // escapes the rewrite above and must not reach the forwarder either.
      if (isControlPath(controlPath)) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unknown teamclaude control route (check the path and the method)' }));
        return;
      }
      // A dashboard sign-in never reaches the forwarder, whatever the path
      // turned out to be: it carries no key and must spend no quota.
      if (/** @type {any} */ (req).tcSso) { json(res, 404, { error: 'not a dashboard route' }); return; }

      return forward(req, res);
    } catch (err) {
      reportFailure('[TeamClaude] Unhandled error:', err);
      // The window above throws for real: `getStatusExtra` is a hook the
      // application installs, and reload/switch reach the account manager.
      answerUnhandled(res);
    }
  };

  // Resolved per call, not captured. This server is built before `tui.start()`
  // replaces `console.error` with the activity log, so handing a collaborator
  // the function object binds the pre-TUI console — and everything the two
  // below report (egress holds, CONNECT refusals, tunnel and MITM failures)
  // happens at request time, long after the swap, on a terminal the alternate
  // screen has already covered.
  const logLine = (/** @type {string} */ line) => console.error(line);

  // Opt-in egress pin: null unless config.egress.pin is set, and then shared by
  // the base listener and the MITM one so both honour the same hold.
  const egress = createEgressGuard(config, logLine);
  const forward = createProxyRequestListener({ accountManager, upstream, logDir, hooks: channelHooks('h'), sx, holdMs, config, egress, clientUsage, dimensionUsage, requestLedger, drain });
  const server = http.createServer(requestHandler);
  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;

  // What bounds a directory of one-shot dumps is deleting the expired ones, not
  // rotating a growing file. Swept once at startup, because a backlog is usually
  // already sitting behind the restart that enables this, then on a timer. The
  // interval is unref'd so it never holds the process open.
  if (logDir) {
    const sweep = () => {
      // The message names the setting that stops it: the proxy self-updates, so
      // the first sweep can arrive with a release the operator never read about.
      const hours = resolveLogRetentionHours(config);
      return sweepRequestLogs(logDir, hours)
        .then((n) => {
          if (n) console.log(`[TeamClaude] Removed ${n} expired request log(s) from ${logDir} (logRetentionHours=${hours}, set 0 to keep them)`);
        })
        .catch(() => {});
    };
    sweep();
    const sweepTimer = setInterval(sweep, LOG_SWEEP_INTERVAL_MS);
    sweepTimer.unref();
    server.on('close', () => clearInterval(sweepTimer));
  }

  // Forward-proxy support (always on, so multiple claude instances can use
  // either ANTHROPIC_BASE_URL or HTTPS_PROXY against the same server). A CONNECT
  // to the upstream host is a transparent MITM relay (rewrite only auth); the
  // test host is answered locally; anything else is blind-tunneled. Certs are
  // minted lazily on the first intercepted CONNECT.
  // Every host the leaf must cover, not just the Anthropic upstream: a Codex
  // account is reached on chatgpt.com, and MITM cannot intercept a host its
  // certificate does not name.
  // Taken here, when the proxy starts (upstream b266547); the leaf is read for it at the first intercepted
  // CONNECT, and every terminating server presents that one. Re-minted for a host that an account added later
  // needs, it would come with a new CA (see ensureCerts), so it stays as read, and the connect handler checks a
  // host off this list against the names on it.
  const mitmHostList = mitmHosts(config);
  let certsPromise = null;
  const ensureLeaf = async () => {
    // Reset the memo on failure so a transient cert error doesn't wedge the MITM
    // path permanently (a cached rejected promise would re-throw on every CONNECT).
    certsPromise ||= ensureCerts(mitmHostList).catch((err) => { certsPromise = null; throw err; });
    const c = await certsPromise;
    servedMitmCa ||= describeCa(c.caCertPem);
    return { key: c.leafKeyPem, cert: c.leafCertPem };
  };
  server.on('connect', createConnectHandler({ config, accountManager, ensureLeaf, leafHosts: mitmHostList, logDir, hooks: channelHooks('m'), log: logLine, sx, egress, clientUsage, dimensionUsage, tunnelStats, requestLedger, drain, dialLookup }));
  // Remote Control's real-time channel is a WebSocket, not a request/response
  // call — Node fires 'upgrade' for that handshake, never 'request', so it
  // needs its own listener (base-URL routing path; the MITM path wires the
  // same relayUpgrade onto its own terminating server in mitm.js).
  // Guarded like requestHandler and the connect handler are: this process
  // exits on any uncaught throw (see crash-log.js), and a listener handed a raw
  // socket has nothing else standing between a bad handshake and that exit.
  server.on('upgrade', (req, socket, head) => onUpgrade(req, socket, head, false));
  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:stream').Duplex} socket
   * @param {Buffer} head
   * @param {boolean} settled  who holds a key-less loopback caller's end has been read
   */
  function onUpgrade(req, socket, head, settled) {
    try {
      // Who holds a key-less loopback caller's end is read off the event loop first (F15); the handshake waits for
      // it, and comes back here, inside this guard, once it is known.
      const settling = settled ? null : loopbackSettling(req.headers, socket, config.proxy, configuredKeyPresented(config.proxy, req.headers['x-api-key']));
      if (settling) {
        settling.then(() => { if (!socket.destroyed) onUpgrade(req, socket, head, true); });
        return;
      }
      // The upgrade handshake never reaches requestHandler, so it does not
      // inherit the key gate above — it has to ask for itself. Without this a
      // WebSocket handshake is an unauthenticated relay to `upstream`: the
      // handshake carries no pooled credential (relayUpgrade forwards the
      // client's own headers), so it is not a way to spend the fleet's quota,
      // but it is a way to reach the upstream on this host's address and
      // bandwidth. A deployment on a public hostname hands that to anyone.
      const auth = resolveUpgradeAuth(req, socket, config.proxy, boundHost());
      // SSO never opens a WebSocket; its headers are not relayed either.
      stripFrontProxyHeaders(req.headers);
      if (!auth.ok) {
        // Logged as well as answered: a WebSocket client discards the status
        // line, so the 401 alone leaves an operator with a channel that is
        // silently dead — the same shape as the outage this gate could cause if
        // a client turns out not to send the key.
        console.log(`[TeamClaude] WebSocket upgrade refused (no proxy key) from ${safeLine(/** @type {import('node:net').Socket} */ (socket)?.remoteAddress || 'unknown')} for ${safeLine(req.url)}`);
        try { socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); } catch { /* already gone */ }
        socket.destroy();
        return;
      }
      // The identity the gate resolved rides along, as it does on the request
      // path (req.tcClient): a handshake authenticated with a client key is
      // attributed to that client, or it is a channel the operator cannot see
      // under `clients` at all (#325).
      relayUpgrade(req, socket, head, upstream, sx, { client: auth.client, clientUsage, stripOverage: shouldStripOverageHeaders(config), strip: usageDimensionHeaderNames(config.proxy) });
    } catch (err) {
      console.error(`[TeamClaude] WebSocket upgrade handler failed for ${safeLine(req?.url)}: ${err?.message || err}`);
      try { socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); } catch { /* already gone */ }
      socket.destroy();
    }
  }

  return server;
}

/**
 * Whether a control-plane POST did NOT come from a web page.
 *
 * Both headers are browser-set and unforgeable from page JavaScript:
 *   - `Sec-Fetch-Site` is the explicit answer where it exists (Chrome, Safari,
 *     Firefox). Anything but `same-origin` / `none` is a page reaching across.
 *   - `Origin` is the fallback for browsers that send no Sec-Fetch-Site. Its
 *     mere presence on a POST to a local control endpoint means a page issued
 *     it; matching it against our own host would mean guessing which of
 *     localhost / 127.0.0.1 / [::1] / a LAN address the caller used, so the
 *     Origin-only fallback admits no page at all.
 *
 * The dashboard's switch button is a browser-issued same-origin call and is
 * admitted by the Sec-Fetch-Site branch alone. A browser that sends Origin
 * without Sec-Fetch-Site (or a proxy that strips it) lands in the fallback
 * and is refused — deliberately: widening the fallback to guess our own host
 * is the trade this comment declines.
 *
 * Non-browser callers (curl, the CLI, `teamclaude attach`) send neither and are
 * unaffected.
 */
export function isSameOriginControlRequest(req) {
  const site = req.headers['sec-fetch-site'];
  if (site) return site === 'same-origin' || site === 'none';
  return !req.headers.origin;
}

// Names a browser can reach this machine by. `::ffff:127.0.0.1` is how a
// dual-stack listener reports loopback and is accepted for symmetry with
// isLoopbackAddr, though no browser writes it in a URL.
// Held as a URL writes them (canonicalHostname): ::ffff:127.0.0.1 is ::ffff:7f00:1 in a Host header.
const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1', '::ffff:127.0.0.1', '::ffff:7f00:1']);
// Binding to a wildcard says nothing about what name reaches us, so it does
// not widen the set.
const WILDCARD_BINDS = new Set(['0.0.0.0', '::', '']);

// The hostname part of a Host header (or a bind address): port stripped, IPv6
// brackets removed, lowercased. null when the value cannot be one.
function hostnameOf(host) {
  const h = String(host).trim().toLowerCase();
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    return end < 0 ? null : h.slice(1, end);
  }
  // A bare IPv6 address (how config.proxy.host spells one) has several colons
  // and no port to strip; a `name:port` has exactly one.
  const colon = h.indexOf(':');
  if (colon >= 0 && h.indexOf(':', colon + 1) >= 0) return h;
  return colon >= 0 ? h.slice(0, colon) : h;
}

/**
 * Whether a request's Host header names this proxy, for the DNS-rebinding
 * check on key-less loopback requests.
 *
 * Accepted: localhost, 127.0.0.1, ::1 (bracketed or not), and the address the
 * proxy is bound to (`config.proxy.host`) unless that is a wildcard. Port and
 * case are ignored.
 *
 * A MISSING Host header is accepted. Only an HTTP/1.0 client can omit it (Node
 * rejects an HTTP/1.1 request without one before this code runs), and no
 * browser speaks HTTP/1.0 — while a hand-rolled local tool might. Refusing it
 * would break that tool without closing anything.
 * @param {string|string[]|undefined|null} host
 * @param {string|null} [bindHost]
 */
export function isLocalHostHeader(host, bindHost = null) {
  if (host == null || host === '') return true;
  const name = canonicalHostname(hostnameOf(host));
  if (name == null) return false;
  if (LOCAL_HOSTNAMES.has(name)) return true;
  const raw = typeof bindHost === 'string' ? hostnameOf(bindHost) : null;
  if (raw == null || WILDCARD_BINDS.has(raw)) return false;
  return canonicalHostname(raw) === name;
}

/**
 * Whether a LAN caller's Host header names this machine directly, for the DNS-rebinding check on a key-less LAN bind
 * (row 502d9a2f, xreview PR 154 r2).
 *
 * Rebinding needs a domain name: the page's own, which the attacker points at this machine's address once the page
 * has loaded, so the browser's Host header keeps naming the attacker. An IP address has no DNS answer to change, so a
 * Host that is one (in any spelling a URL accepts) never comes from a rebound page; nor does a loopback name. Of DNS
 * names only the bind address is accepted, because the operator chose it (as isLocalHostHeader accepts it); this
 * machine's own hostname is NOT, since nothing proves who answers for it (xreview PR 175 r1). Any other name is
 * refused: a key-less LAN bind reached by a DNS name needs a key (proxy.apiKey) instead.
 *
 * A MISSING Host is accepted, as by isLocalHostHeader.
 * @param {string|string[]|undefined|null} host
 * @param {string|null} [bindHost]
 */
export function isDirectHostHeader(host, bindHost = null) {
  if (isLocalHostHeader(host, bindHost)) return true;
  const name = canonicalHostname(hostnameOf(String(host)));
  if (name == null || name === '') return false;
  // An IPv6 zone id ('%') is text no URL accepts, so canonicalHostname kept it raw: no browser sends one. Refused.
  return !name.includes('%') && isIP(name) !== 0;
}

/**
 * A hostname as a URL serializes it, so a client's Host header and the configured bind compare equal however each
 * spells the address: a URL writes ::ffff:127.0.0.2 as ::ffff:7f00:2 and FD7A::0001 as fd7a::1 (security scan 12-11
 * F13: clients now dial the bind by number). null stays null; a value no URL accepts is kept as it is.
 * @param {string|null} h
 * @returns {string|null}
 */
function canonicalHostname(h) {
  if (h == null) return null;
  try {
    return new URL(`http://${h.includes(':') ? `[${h}]` : h}/`).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return h;
  }
}

// Read a control-endpoint body as text. Capped, unlike the proxied request path:
// these endpoints carry a couple of fields, so anything larger is a mistake or an
// attack and buffering it whole would be the wrong answer either way.
async function readControlBody(req, limit = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('body too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Resolve an account pin to an index, or null.
 *
 * Accepted forms, first match wins:
 *   - `accountUuid/orgUuid` — fully qualified, the only form that distinguishes
 *     one person's accounts across several orgs
 *   - `accountUuid`
 *   - `orgUuid`
 *   - the display name (`email` or `email (Org)`), or the bare email
 *
 * UUIDs are the identity to use for anything scripted or long-lived: display
 * names are rewritten in place when an email gains a second org (see
 * accountsCommand), so a name is a convenience, not an identifier.
 *
 * The rotation index is deliberately NOT accepted. It is array position, so
 * deleting an account would silently repoint every later pin at a DIFFERENT
 * account — a wrong-account misroute rather than an honest failure.
 */
/**
 * The form an account pin is compared in: trimmed and lower-cased. resolveAccountPin compares only this form, so a
 * token and its normalizePin resolve to the same account under every account list.
 * @param {unknown} s
 * @returns {string}
 */
export function normalizePin(s) {
  return String(s || '').trim().toLowerCase();
}

export function resolveAccountPin(accountManager, token) {
  const accounts = accountManager.accounts || [];
  const norm = normalizePin;
  const t = norm(token);
  if (!t) return null;

  const at = (pick) => accounts.findIndex(a => norm(pick(a)) === t);
  const qualified = accounts.findIndex(a => a.accountUuid && a.orgUuid
    && `${norm(a.accountUuid)}/${norm(a.orgUuid)}` === t);

  for (const i of [
    qualified,
    at(a => a.accountUuid),
    at(a => a.orgUuid),
    at(a => a.name),
    at(a => (a.name || '').split(' (')[0]), // display name minus the org suffix
  ]) if (i >= 0) return i;

  return null;
}

/**
 * What actually went wrong on a failed connect, as a string worth printing.
 *
 * Node's happy-eyeballs dialer (`autoSelectFamily`, on by default across the
 * versions this package supports; `package.json` declares `node >=20`, measured
 * here on 24) reports a connect where every address failed as an AggregateError.
 * Node builds that error with an empty `message`; the per-address reasons are in
 * `.errors`. Any multi-address host reaches this, and the upstream is one, so
 * `err.message` prints nothing for the failure operators most need to read.
 *
 * Looked for one level down as well, because `TEAMCLAUDE_UPSTREAM_GLOBAL_FETCH`
 * routes through global fetch, which wraps the same failure in a TypeError whose
 * own message is the equally unhelpful "fetch failed".
 *
 * The `err.message` fallback is required: with `autoSelectFamily` off, and on
 * every single-address failure, the reason arrives as a plain Error in
 * `message`. It also covers a wrapper whose `.cause` carries no reasons.
 */
export function describeConnectError(err) {
  const reasons = (e) => (Array.isArray(e?.errors) ? e.errors.map(c => c?.message).filter(Boolean) : []);
  const own = reasons(err);
  // A wrapper with a non-aggregated cause (global fetch's TypeError('fetch
  // failed') around a single-address connect error) still says only 'fetch
  // failed' by itself; the cause's message is the reason.
  const text = (own.length ? own : reasons(err?.cause)).join('; ') || err?.cause?.message || err?.message;
  // Only ever printed (console.error, the tunnel log), and the text can be a
  // proxy's own CONNECT status line (Flow a25c397e F38): one line, no escapes.
  return text == null ? text : terminalLine(text, { replacement: ' ' });
}

// Paths that must reach upstream with the client's own credential (never a
// rotated account token): the Remote Control channel and attachment transfers.
// teamclaude applies its account logic (rotation, exhaustion, token injection)
// ONLY to hosts it manages — the Anthropic upstream. Anything else must be
// forwarded transparently, never hijacked into "all accounts exhausted". For
// HTTPS this is already true (the CONNECT tunnel in mitm.js blind-relays
// non-upstream hosts). This is the plain-HTTP counterpart: a tool honoring
// HTTP_PROXY sends an ABSOLUTE-form request (`GET http://host/path`), which
// otherwise gets misrouted to Anthropic. Blind-relay it to its target with the
// client's own headers — no account selection, no token injection,
// content-encoding passed through (a transparent forward proxy). Anthropic is
// HTTPS-only, so in practice this only ever sees third-party hosts.
//
// "The client's own headers" excludes the credentials the client presented to
// THIS proxy (forwardHeaders below): those authenticate to us, and relaying
// them would hand the proxy key to whichever third-party host the request names.
export function relayHttpForward(req, res, stripOverage = false, /** @type {Record<string, any>|null} */ proxyConfig = null) {
  let target;
  try { target = new URL(req.url); } catch {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Malformed forward-proxy URL' } }));
    return;
  }
  // Credentials in the URL (`http://user:pass@host/`): http.request would turn
  // them into an Authorization header for the target. RFC 9110 §4.2.4: a sender
  // must not generate userinfo, and a recipient should treat it as an error —
  // so refuse rather than relay a credential nobody meant to send this way.
  // The reply names neither part.
  if (target.username || target.password) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Forward-proxy URL must not carry credentials (user:password@); send them as a header' } }));
    return;
  }
  // Destination policy, same as the CONNECT tunnel's (forward-target.js): a
  // relay may not target this machine's loopback, the unspecified address, or
  // link-local. `GET http://127.0.0.1:<our port>/teamclaude/status` would
  // otherwise arrive at our own listener from a loopback socket and pass the
  // API-key gate as a local caller. Refused by literal name here; the guarded
  // lookup below refuses by resolved address, so a DNS alias for 127.0.0.1 does
  // not get past either. Launched clients carry NO_PROXY for loopback, so no
  // legitimate request is lost.
  const hostname = target.hostname.replace(/^\[|\]$/g, '');
  const refuse = (why) => {
    console.error(`[TeamClaude] HTTP forward to ${target.host} refused: ${why}`);
    if (res.headersSent) { res.destroy(); return; }
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'permission_error', message: `Forward to ${target.host} refused: ${why}` } }));
  };
  const refused = forwardRefusal(hostname, null, req.socket);
  if (refused) { refuse(refused); return; }

  const transport = target.protocol === 'http:' ? http : https;
  const headers = forwardHeaders(req.headers, proxyConfig);

  const upstreamReq = transport.request(target, { method: req.method, headers, lookup: guardedLookup(req.socket) }, (upstreamRes) => {
    const responseHeaders = {};
    for (const [key, value] of Object.entries(upstreamRes.headers)) {
      if (CONNECTION_SPECIFIC_HEADERS.has(key)) continue;
      if (stripOverage && isOverageHeader(key)) continue;
      responseHeaders[key] = value;
    }
    res.writeHead(upstreamRes.statusCode, responseHeaders);
    upstreamRes.pipe(res);
  });
  upstreamReq.on('error', (/** @type {CodedError} */ err) => {
    if (err.code === FORBIDDEN_FORWARD) { refuse(err.message); return; }
    console.error(`[TeamClaude] HTTP forward to ${target.host} failed:`, describeConnectError(err));
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'proxy_error', message: 'Upstream unreachable' } }));
    }
  });
  res.on('close', () => upstreamReq.destroy());
  if (['GET', 'HEAD'].includes(req.method)) upstreamReq.end();
  else req.pipe(upstreamReq);
}

/**
 * The proxy's own keys: proxy.apiKey and every usable client key. Only entries auth
 * would accept (usableClientKeys): an unusable one (no name, say) is not a key of
 * ours, and a one-letter value from it would otherwise match header names like x-api-key.
 * @param {any} proxyConfig
 * @returns {string[]}
 */
function proxyKeysOf(proxyConfig) {
  return [proxyConfig?.apiKey, ...(Array.isArray(proxyConfig?.clientKeys) ? usableClientKeys(proxyConfig.clientKeys).map((/** @type {any} */ e) => e?.key) : [])]
    .filter((k) => typeof k === 'string' && k.length > 0);
}

/**
 * Whether a header value carries one of `keys`: in plain text or in a decoded
 * `Basic <payload>` (base64 or base64url). Any element of an array value condemns
 * the whole header.
 * @param {unknown} value
 * @param {string[]} keys
 */
function carriesAnyKey(value, keys) {
  if (keys.length === 0) return false;
  /** @param {string} s */
  const decodedBasics = (s) => [...s.matchAll(/basic\s+([A-Za-z0-9+/_=-]+)/gi)]
    .map((m) => Buffer.from(m[1], 'base64').toString('utf8'));
  const values = Array.isArray(value) ? value : [value];
  return values.some((one) => {
    const s = String(one ?? '');
    return [s, ...decodedBasics(s)].some((text) => keys.some((k) => text.includes(k)));
  });
}

/**
 * Whether an `authorization` value presents one of `keys` as its credential: a Bearer token
 * equal to a key, or a Basic user or password equal to one. Exact, not a substring test, so a
 * client login that merely contains a short key's letters is still the client's.
 * @param {unknown} value
 * @param {string[]} keys
 */
function presentsProxyKey(value, keys) {
  if (keys.length === 0) return false;
  const values = Array.isArray(value) ? value : [value];
  return values.some((one) => {
    const s = String(one ?? '').trim();
    const bearer = s.match(/^Bearer\s+(\S+)$/i);
    if (bearer) return keys.some((k) => safeKeyEqual(bearer[1], k));
    const basic = s.match(/^Basic\s+([A-Za-z0-9+/_=-]+)$/i);
    if (!basic) return false;
    const decoded = Buffer.from(basic[1], 'base64').toString('utf8');
    const i = decoded.indexOf(':');
    const parts = i < 0 ? [decoded] : [decoded.slice(0, i), decoded.slice(i + 1)];
    return parts.some((part) => keys.some((k) => safeKeyEqual(part, k)));
  });
}

/**
 * The headers a plain-HTTP forward sends to its third-party target.
 *
 * Dropped: hop-by-hop and proxy-control headers (`host` is reset from the
 * target), and every credential that authenticates to this proxy rather than
 * to the target:
 *   - `x-api-key`: always. On this path it is the proxy key the gate just
 *     checked (a remote caller cannot reach here without one). A loopback tool
 *     with an x-api-key of its own for a plain-HTTP third party loses it — an
 *     accepted compatibility cost: the proxy cannot tell the two apart by name,
 *     and a missing header is a visible failure at worst while the leak was a
 *     silent one. Plain-HTTP APIs keyed by x-api-key are not supported through
 *     HTTP_PROXY.
 *   - `proxy-authorization`: always (the CONNECT gate's channel; in
 *     HOP_BY_HOP_HEADERS).
 *   - ANY header whose name or value contains one of this proxy's keys — in plain text
 *     (`Bearer <key>`, `Token <key>`, a Digest `username="<key>"`, a custom
 *     header) or inside a `Basic` payload once decoded — and in any element of
 *     an array value. Containment rather than matching known credential forms,
 *     because no list of forms is complete. Keys are long random strings, so a
 *     target credential that happens to contain one is not a real case; any
 *     header without a key in it — the client's own credential for the target
 *     included — passes through, as a transparent forward proxy should.
 *   - headers the client's `Connection` header nominates (hop-by-hop by
 *     definition), and the operator's usage-dimension label headers (they
 *     name what the proxy accounts by; a target that reads a header of the
 *     same name does not get it through this proxy — the operator chose it).
 * Nothing is ever added: no account credential is injected on this path.
 *
 * Scope: this stops a proxy key the client sent in the clear (in a header's
 * name or value, or in a Basic payload) from being passed on. It does not stop
 * an admitted caller who deliberately re-encodes a key (plain base64,
 * percent-encoding) to send it on: that caller is choosing to disclose it, and
 * no header filter can recognise every encoding. The substring check is not
 * constant-time; it runs only for admitted callers, and the keys are long
 * random strings, so timing it gives no practical way to recover another key.
 *
 * @param {import('node:http').IncomingHttpHeaders} incoming
 * @param {any} proxyConfig
 * @returns {import('node:http').OutgoingHttpHeaders}
 */
export function forwardHeaders(incoming, proxyConfig) {
  const keys = proxyKeysOf(proxyConfig);
  /** @param {unknown} value */
  const carriesProxyKey = (value) => carriesAnyKey(value, keys);
  // Headers the client's own Connection header nominates are hop-by-hop too.
  const nominated = new Set(String(incoming?.connection ?? '').split(',').map((t) => t.trim().toLowerCase()).filter(Boolean));
  // The operator's usage-dimension labels (project, branch, …) are for this
  // proxy's accounting; the Anthropic path strips them too (ctx.stripHeaders).
  const labels = usageDimensionHeaderNames(proxyConfig);
  /** @type {import('node:http').OutgoingHttpHeaders} */
  const headers = {};
  for (const [key, value] of Object.entries(incoming || {})) {
    const lk = key.toLowerCase();
    if (lk.startsWith(':') || HOP_BY_HOP_HEADERS.has(lk) || isProxyForwardedHeader(lk) || lk === 'proxy-connection' || nominated.has(lk) || labels.has(lk)) continue;
    // x-api-key is not dropped by name: an unrelated application's own key
    // must still reach its API (upstream, 2026-10). One of OUR keys in it — or
    // anywhere — is caught by carriesProxyKey below.
    // Names arrive lowercased (Node normalises them) while keys are mixed-case
    // base64url, so a name is compared case-insensitively; values are not.
    if (carriesProxyKey(value) || keys.some((k) => lk.includes(k.toLowerCase()))) continue;
    headers[key] = value;
  }
  return headers;
}

// Paths relayed with the CLIENT's own credential, never a rotated account token.
// Everything under /api/oauth/ is the client's identity/control plane — profile
// ("who am I"), file uploads, and whatever Claude Code adds next — not inference.
// Injecting a fleet token here makes Claude Code believe it IS the rotated
// account: the cached oauthAccount profile gets overwritten with a stranger's
// identity, the Claude-in-Chrome extension refuses to pair ("token belongs to a
// different account than the one you're logged in as"), Remote Control binds to
// the wrong account, and artifacts get published under it. Observed on a live
// fleet; the whole prefix is the fix, not a growing allowlist of sub-paths.
// Artifacts (deploy, read, list, comments) are served under /api/frame/*, owned
// by the client's user like the identity plane above; a rotated account's token
// sees them as not found. The Artifact tool's MCP server, /api/artifacts/mcp,
// answers for the same user: rotated, each call listed another account's.
//
// The claude.ai connector list (/v1/mcp_servers) is the same plane. Claude Code
// calls each listed connector on mcp-proxy.anthropic.com, a host this proxy
// blind-tunnels, so those calls always carry the client's own credential. A
// list fetched under a rotated account names THAT account's connector ids, and
// mcp-proxy answers each one "Server not found" under the client's login: the
// session starts without its claude.ai connectors whenever rotation is off the
// client's own account.
//
// The Remote Control bridge is the same plane under other prefixes. Since
// Claude Code 2.1.287 `claude remote-control` honours HTTPS_PROXY
// (anthropics/claude-code#97352), so its control calls arrive here too:
// /v1/environments/* registers the machine, polls it for work, acks and
// heartbeats that work, reconnects and takes the machine offline;
// /v1/sessions creates the sessions it serves and /v1/sessions/* drives them;
// /v2/session_ingress/* and /v2/ccr-sessions/* are the session-scoped
// endpoints those sessions use (MCP servers among them). Under a rotated token
// the machine was registered under whichever account rotation picked, a
// different org on each restart, and creating the session then answered 404.
// The work poll drew a 401 from every account in turn: its bearer is the
// environment secret that registration returned, not an OAuth token, so a
// fleet token in its place can only be refused (ack and heartbeat carry the
// work's session-ingress token the same way). Observed on a live fleet: 1286
// "token rejected" lines in the 4h after the 2.1.287 update, against 31 in
// the 24h before. The two /v1 prefixes also serve the public Managed Agents
// API, whose environments and sessions belong to the organization that
// created them, so rotation could not serve those across a multi-org pool
// either.
//
// The privacy consents and pages are the client login's as well (upstream
// 8703af7 #803, e487303 #847; fork upstream-sync W2a, 2026-12-15). Claude Code
// asks in the background whether a privacy checkup is due
// (GET /v1/privacy-consents/checkup) and can POST /v1/privacy-consents/check and
// PUT /v1/privacy-consents: all of it concerns the person signed in to that
// client. Rotated, the answer was another account's, and a PUT changed a fleet
// seat's consent; an inference-only token asking draws 401 and took the seat
// out of rotation. /v1/pages/* is owned by the client's user the same way.
//
// Trusted-device enrollment must use the same login as Remote Control (upstream
// fb40aed #673): a pooled token enrolls the device under a different account,
// so the bridge rejects it even after the client signs in again (observed with
// CC 2.1.322). An account pin does not apply to it either.
//
// Each entry ends in '/', so it stops at a segment boundary: `/v1/sessions/`
// does not take `/v1/sessionsX`. The entry without that slash, the collection
// itself, matches as well, since a session is created with a bare
// POST /v1/sessions (classificationPath has already dropped any `?beta=true`).
const CLIENT_CREDENTIAL_PATHS = ['/api/auth/trusted_devices/', '/v1/code/', '/api/oauth/','/api/frame/', '/api/artifacts/', '/v1/pages/', '/v1/privacy-consents/', '/v1/mcp_servers/', '/v1/environments/', '/v1/sessions/', '/v2/session_ingress/', '/v2/ccr-sessions/',
  // WebFetch's domain check (upstream f17ea4f #661): anonymous, so relayed as sent, never on a pooled seat.
  '/api/web/domain_info/'];

// Claude Code's bootstrap, policy limits, privacy (grove) and fast-mode (penguin) settings,
// feature-flag evaluation and the MCP registry belong to the client login as well (upstream
// 5040639 #635): inference-only upstreams do not serve them, and a rotated answer is another
// seat's. Fork: relayed on the client's credential only when the client sent its own Bearer.
// A no-login lane host (a placeholder API key, no login of its own) has nothing to relay them
// on, so those calls keep the pooled seat that answers them today instead of leaving with no
// credential at all.
const CLIENT_CONTROL_PATHS = [
  '/api/claude_cli/', '/api/claude_code/policy_limits/', '/api/claude_code_grove/', '/api/claude_code_penguin_mode/',
  '/api/eval/', '/api/eval-authed/', '/mcp-registry/v0/servers/',
];

/**
 * Whether a classified path is on the client's own identity plane: below an
 * entry of CLIENT_CREDENTIAL_PATHS, or the collection that entry names.
 * @param {string} path
 */
function isClientCredentialPath(path) {
  return CLIENT_CREDENTIAL_PATHS.some((p) => path.startsWith(p) || path === p.slice(0, -1));
}

/**
 * Whether a classified path is one of Claude Code's own control-plane calls (CLIENT_CONTROL_PATHS),
 * matched the same way as the identity plane.
 * @param {string} path
 */
function isClientControlPath(path) {
  return CLIENT_CONTROL_PATHS.some((p) => path.startsWith(p) || path === p.slice(0, -1));
}

/**
 * Whether the client sent a login of its own to relay on: a Bearer that is not one of
 * the proxy's own keys (a client whose auth token is the proxy key has no login here).
 * @param {any} req @param {any} [proxyConfig]
 */
function hasOwnBearer(req, proxyConfig = null) {
  const auth = req.headers?.authorization;
  return /^Bearer \S/i.test(String(auth || '')) && !presentsProxyKey(auth, proxyKeysOf(proxyConfig));
}

/**
 * The control-plane calls a client with no login of its own may still have answered by a
 * pooled seat (fork, W2f): reads only. GET and HEAD anywhere on CLIENT_CONTROL_PATHS, and the
 * feature-flag evaluation, which Claude Code sends as a POST but which only reads flags. A
 * write (a settings PUT or POST under grove or penguin mode, say) is never made on a seat's
 * behalf: without the client's own login it goes out as sent, with no credential, as upstream does.
 * @param {string|undefined} method @param {string} path
 */
function pooledControlRead(method, path) {
  if (method === 'GET' || method === 'HEAD') return true;
  return method === 'POST' && ['/api/eval/', '/api/eval-authed/'].some((p) => path.startsWith(p) || path === p.slice(0, -1));
}

/**
 * The authority a request was addressed to, as the client wrote it: the
 * `:authority` pseudo-header under HTTP/2 (the compat layer exposes it as
 * `req.authority`, falling back to `host`), the Host header under HTTP/1.
 * Under a terminated MITM tunnel that is the CONNECT target as the client sees
 * it; on the base listener it is this proxy's own address.
 * @param {any} req
 * @returns {string|undefined}
 */
export function requestAuthority(req) {
  return req?.authority || req?.headers?.host || req?.headers?.[':authority'];
}

/**
 * The hostname inside an authority (`chatgpt.com:443`, `CHATGPT.COM.`), or null.
 * @param {unknown} authority
 */
function hostOfAuthority(authority) {
  if (typeof authority !== 'string' || !authority) return null;
  // Lower-cased by the parser; a trailing dot is the same name, as in a CONNECT.
  try { return new URL(`http://${authority}`).hostname.replace(/\.$/, '') || null; } catch { return null; }
}

/**
 * Where a request that arrived on ANOTHER provider's intercepted host, but is
 * not that provider's inference, is relayed with the client's own credential —
 * or null when the request is ours to route.
 *
 * MITM terminates every intercepted host on one server, and the request path
 * routes by its PATH alone (providerForPath): `/backend-api/codex/*` is Codex,
 * everything else is Anthropic. That left every other request a Codex client
 * makes on chatgpt.com — codex-cli 0.156's workspace discovery
 * (`/backend-api/wham/accounts/check`), its plugin, MCP and settings calls —
 * classified as Anthropic and sent to api.anthropic.com with a pooled Claude
 * token, which answered 404; 0.156 refuses to start on that (#492). None of
 * it is inference, and all of it belongs to the client's own ChatGPT login, so
 * it goes to the host the client asked for, headers intact, the way
 * `/v1/oauth/token` is relayed raw.
 *
 * The origin is the one that provider's accounts are reached at: the provider
 * default (https://chatgpt.com) unless an account overrides `upstream`, in
 * which case that gateway stands in for the host and gets the lot. Only a host
 * this config intercepts qualifies — the rule hostMode applies to the CONNECT —
 * and never the default provider's, whose traffic is routed as it always was.
 *
 * @param {{ authority: string|undefined, url: string|undefined, config: any, accounts?: any[] }} opts
 * @returns {string|null}
 */
export function clientPassthroughOrigin({ authority, url, config, accounts = [] }) {
  const host = hostOfAuthority(authority);
  if (!host) return null;
  const provider = providerForHost(host);
  if (!provider || provider === DEFAULT_PROVIDER) return null;
  if (!interceptHostsFor(config?.accounts || []).includes(host)) return null;
  if (providerForPath(url || '/') === provider) return null;
  const sample = accounts.find((a) => providerOf(a) === provider) || null;
  return upstreamFor(sample || { provider }, null);
}

// Claude Code's session id is a UUID, but other clients tag sessions too, so
// the shape is a conservative charset rather than the UUID grammar: wide enough
// that a non-UUID client keeps its session tracking, tight enough that nothing
// odd gets in. The value becomes a Map key in the session tracker (the length
// cap is what bounds that map per client) and a column in the TUI, where Node's
// header parser would otherwise let C1 control bytes through untouched.
const SESSION_ID_SHAPE = /^[A-Za-z0-9._-]{1,128}$/;

/** The session id a request carries, or null when the header is absent or
 *  malformed — a malformed one is treated as no session, not rejected.
 *
 *  Claude Code sends `x-claude-code-session-id`, the Codex CLI `session-id`.
 *  Reading only the first left every Codex request untagged, so
 *  `distributeSessions` had nothing to place and a Codex pool stayed on one
 *  account until the switch threshold. The specific header wins when both are
 *  present: `session-id` is generic enough for a proxy in front to set. */
export function clientSessionId(headers) {
  const raw = headers['x-claude-code-session-id'] ?? headers['session-id'];
  return typeof raw === 'string' && SESSION_ID_SHAPE.test(raw) ? raw : null;
}

/**
 * Build the core proxy request listener — buffer the body, then forward with
 * account selection + retry (forwardRequest). Shared by the base HTTP server and
 * the MITM's terminating h2/h1 server, so both get identical buffering, model-
 * aware routing, and retry-on-quota behavior. Control endpoints (status/reload)
 * and the proxy-API-key gate live in the base server's wrapper, not here.
 */
/**
 * The activity callbacks this listener reports through, all optional. The rest
 * of the hooks object (reload, probeQuota, ...) passes through untyped. The
 * text in each `info` comes from the client, so a consumer sanitises what it
 * draws.
 *
 * onRequestModel runs up to twice for one request: with the model as soon as it
 * is peeked from the stream, then with the model and effort once the whole body
 * is in, when the request set an effort. onRequestEnd's info carries the same
 * `model` and `effort`, null or absent where the request ended before either
 * was read.
 *
 * @typedef {{
 *   onRequestStart?: (id: number, info: Record<string, any>) => void,
 *   onRequestModel?: (id: number, info: { model: string|null, effort?: string|null }) => void,
 *   onRequestRouted?: (id: number, info: Record<string, any>) => void,
 *   onRequestEnd?: (id: number, info: Record<string, any>) => void,
 * } & Record<string, any>} ActivityHooks
 */
// The header a caller reads its own request id from, and the one the proxy echoes
// back on every response from the forwarding listener. The echoed value is the
// caller's when it is a plain token, and a fresh UUID otherwise. It is for
// correlation only: never identity, never a dedup key, never a routing input.
export const CORRELATION_HEADER = 'x-teamclaude-request-id';
const CALLER_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * @param {Record<string, any>|null|undefined} headers
 * @returns {string}
 */
export function callerRequestId(headers) {
  // Node joins a repeated header with ", ", so a duplicate fails the pattern on
  // its own. The typeof check covers any value that is not a single string.
  const value = headers?.['x-request-id'];
  return typeof value === 'string' && CALLER_REQUEST_ID.test(value) ? value : randomUUID();
}

// Shared by every listener in the process, not kept per listener: the activity
// hooks key their rows by this id, and the MITM builds one listener per cached
// (pin, client) server, so a per-listener counter would hand out the same id to
// two requests that are in flight at once.
let lastRequestId = 0;

/**
 * @param {Object} opts
 * @param {Object} opts.accountManager
 * @param {string} opts.upstream
 * @param {string|null} [opts.logDir]
 * @param {ActivityHooks} [opts.hooks]
 * @param {Object|null} [opts.sx]
 * @param {number} [opts.holdMs]
 * @param {Object} [opts.config]  the live config object; read per request, never copied
 * @param {string|null} [opts.forcedPin]
 * @param {Object|null} [opts.egress]
 * @param {Object|null} [opts.clientUsage]
 * @param {string|null} [opts.forcedClient]
 * @param {Object|null} [opts.dimensionUsage]
 * @param {import('./request-ledger.js').RequestLedger|null} [opts.requestLedger] one durable record per finished request (row ea2a3877)
 * @param {import('./drain.js').DrainState|null} [opts.drain]  the shared operator drain state (drain.js); a listener made without one keeps its own, which never drains
 */
export function createProxyRequestListener({ accountManager, upstream, logDir = null, hooks = {}, sx = null, holdMs = 0, config = {}, forcedPin = null, egress = null, clientUsage = null, forcedClient = null, dimensionUsage = null, requestLedger = null, drain = null }) {
  const drainState = drain ?? createDrainState();
  // Shared with createProxyServer's status endpoint through hooks; a listener
  // built on its own (tests, embedders) keeps a private one.
  const familyStats = familyStatsOn(hooks);
  const failoverState = /** @type {any} */ (hooks).failoverState ||= new FailoverState();
  const routeStats = /** @type {any} */ (hooks).routeStats ||= new RouteStats();
  warnOverflowUncapped(config);
  // The API origin the overflow key goes to: a constant; a code hook (tests) may point it at a stub, configuration never.
  // The test seam only; otherwise overflow.baseUrl or the API origin decides (serveFromApi).
  const overflowOrigin = typeof (/** @type {any} */ (hooks).apiOverflowOrigin) === 'string' ? /** @type {any} */ (hooks).apiOverflowOrigin : null;
  return async (req, res) => {
    // Set before anything else, so every response from this listener carries the
    // id, the refusals below included. setHeader rather than an object in a later
    // writeHead: Node merges it into that head. A response's own x-request-id is a
    // different header and is left alone.
    const callerId = callerRequestId(req.headers);
    res.setHeader(CORRELATION_HEADER, callerId);
    // The activity entry this request opened, while it is still open. Every
    // consumer holds the row until it is told the request ended, so exactly one
    // path must close it. Each closing site clears this first, which is how the
    // outer catch tells an entry it still has to account for from one that is
    // already closed.
    let openEntry = null;
    // Set once this request is admitted past the drain gate; released in the finally below.
    /** @type {(() => void)|null} */
    let leaveDrain = null;
    try {
      // Refused before any path-prefix classification below, so each of those
      // sees the path upstream will see (see hasDotSegment). Logged like the
      // unknown-pin 404: an operator should see a client probing the boundary.
      // Only the origin form (`/path`) reaches an upstream. Every upstream URL
      // below is the upstream origin with req.url appended, so a target such as
      // `*@evil.example/v1/messages` (which Node's parser accepts) would make
      // the account's credential travel to evil.example (security scan F1).
      if (!isOriginForm(req.url)) {
        const reqId = ++lastRequestId;
        const sessionId = req.headers['x-claude-code-session-id'] || null;
        hooks.onRequestEnd?.(reqId, { callerRequestId: callerId, method: req.method, path: safeLine(req.url), account: '(refused: request target is not a path)', status: 400, model: null, sessionId, pinned: false });
        console.error(`[TeamClaude] refused a request target that is not a path: ${JSON.stringify(safeLine(req.url, 128))}`);
        res.writeHead(400, { 'Content-Type': 'application/json', 'x-should-retry': 'false' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Request target must be a path beginning with a single /' } }));
        recordEarlyOutcome(accountManager, { sessionId }, req.url, true);
        return;
      }
      if (hasDotSegment(req.url)) {
        const reqId = ++lastRequestId;
        const sessionId = req.headers['x-claude-code-session-id'] || null;
        hooks.onRequestEnd?.(reqId, { callerRequestId: callerId, method: req.method, path: safeLine(req.url), account: '(refused: dot-segment in path)', status: 400, model: null, sessionId, pinned: false });
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Request path must not contain dot-segments' } }));
        recordEarlyOutcome(accountManager, { sessionId }, req.url, true);
        return;
      }

      // Claude Code's telemetry (`/api/event_logging/*`) is high-volume noise in
      // the activity log. `config.eventLogging` (read live so the TUI toggle takes
      // effect immediately): 'show' forwards + displays; 'hide' (default) forwards
      // but suppresses the activity entry; 'block' answers 200 locally without
      // forwarding (no upstream round-trip, no account/token spent).
      const eventLogging = config?.eventLogging || 'hide';
      const isEventLog = (req.url || '').startsWith('/api/event_logging');
      if (isEventLog && eventLogging === 'block') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }
      const hideActivity = isEventLog && eventLogging !== 'show';
      // Operator drain (drain.js). Checked before anything is taken or waited on, so a refused
      // request costs no account and no egress hold. An admitted request is counted from here until
      // this listener returns, on every path. The answer carries Connection: close, except on
      // HTTP/2, which forbids that header.
      if (drainState.isDraining()) {
        /** @type {Record<string, string>} */
        const headers = { 'Content-Type': 'application/json', 'retry-after': String(DRAIN_RETRY_AFTER_SECONDS) };
        if ((req.httpVersionMajor ?? 1) < 2) headers.connection = 'close';
        res.writeHead(503, headers);
        res.end(JSON.stringify({
          type: 'error',
          error: {
            type: 'overloaded_error',
            message: 'The proxy is draining (maintenance). Retry shortly.',
            details: { error_code: 'draining' },
          },
        }));
        return;
      }
      leaveDrain = drainState.enter();
      // Egress pin (opt-in): with the exit IP off the pinned one — a VPN that
      // dropped — hold rather than send. Upstream answers a request from an
      // unexpected region with a 403 that Claude Code reports as a dead session,
      // so sending it costs a re-login while waiting costs latency. Checked here
      // rather than per-account: it is a property of the connection, and this is
      // the one path every request takes, MITM included.
      if (egress?.enabled()) {
        const state = await egress.waitUntilPinned({ isAborted: () => clientGone(res) });
        if (clientGone(res)) return;
        if (!state.ok) {
          recordEarlyOutcome(accountManager, { sessionId: clientSessionId(req.headers) }, req.url, false);
          res.writeHead(503, { 'Content-Type': 'application/json', 'retry-after': '30' });
          res.end(JSON.stringify({
            type: 'error',
            error: {
              type: 'proxy_error',
              message: `Egress is ${state.ip || 'unknown'}, not the pinned ${state.expected.join(', ')} — not sending this request. Check the VPN.`,
            },
          }));
          return;
        }
      }
      // Client token refresh: pass through untouched (the proxy manages its own
      // tokens via ensureTokenFresh; rewriting client refreshes would conflict).
      if (req.method === 'POST' && req.url === '/v1/oauth/token') { await relayRaw(req, res, upstream, sx, resolveMaxBodyBytes(config), shouldStripOverageHeaders(config), bodyHold(req, res, req.tcClient ?? forcedClient ?? null, config), usageDimensionHeaderNames(/** @type {any} */ (config).proxy)); return; }
      // Account pin: a request to `/tc-acct/<name-or-index>/...` (e.g. via
      // ANTHROPIC_BASE_URL=http://host:port/tc-acct/deepseek) is forced onto that
      // one account, bypassing rotation. Used by the keep-warm scheduler and for
      // manual per-account testing. The prefix is stripped before forwarding.
      let pinnedIndex = null;
      // What a pin that names no account is answered (the 404s below), kept for
      // the whole request: the account it names can be removed while the
      // request waits, and forwardRequest then answers the pin the same way.
      /** @type {{ label: string, message: string }|null} */
      let unknownPin = null;
      // DEPRECATED: the path-prefix pin. Superseded by TC_ACCT, which works in
      // MITM mode too (this form cannot — inside a CONNECT tunnel the path is
      // the real upstream one). Kept for the warmer and for direct API callers.
      // One segment only, so the fully-qualified `accountUuid/orgUuid` form is
      // not expressible here; use TC_ACCT for that.
      const url = req.url || '';
      const afterPrefix = url.startsWith(PIN_PREFIX) ? url.slice(PIN_PREFIX.length) : null;
      // The token runs to the next '/', which also begins the real request path.
      const tokenEnd = afterPrefix == null ? -1 : afterPrefix.indexOf('/');
      if (tokenEnd > 0) {
        // The escaping of this segment is the CLIENT's, so a malformed one
        // ("/tc-acct/%/v1/messages") makes decodeURIComponent throw URIError.
        // That is an ordinary bad request, not an internal error: decode
        // defensively and fall through to the unknown-pin 404 below, which is
        // what a pin nobody can resolve already means. An undecodable token is
        // reported as it arrived, since there is no decoded form to name.
        const raw = afterPrefix.slice(0, tokenEnd);
        let token = null;
        try { token = decodeURIComponent(raw); } catch { token = null; }
        pinnedIndex = token == null ? null : resolveAccountPin(accountManager, token);
        // Client-supplied and already percent-decoded, so this is the one
        // value on the path that can carry raw control bytes.
        const shown = safeLine(token ?? raw);
        unknownPin = { label: shown, message: `Unknown account pin "${shown}"` };
        if (pinnedIndex == null) {
          const reqId = ++lastRequestId;
          const sessionId = clientSessionId(req.headers);
          if (!hideActivity) hooks.onRequestEnd?.(reqId, { callerRequestId: callerId, method: req.method, path: req.url, account: `(unknown pin: "${unknownPin.label}")`, status: 404, model: null, sessionId, pinned: false });
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: unknownPin.message } }));
          recordEarlyOutcome(accountManager, { sessionId }, req.url, true);
          return;
        }
        req.url = afterPrefix.slice(tokenEnd);
      }

      // Remote Control (/v1/code/*) is bound to the session's paired claude.ai
      // identity — forward with the client's OWN credential (streamed), never a
      // rotated account token, which would 403 the worker event stream.
      // Attachment transfers (/api/oauth/files/*, /api/oauth/file_upload) are
      // likewise account-bound: files uploaded from claude.ai belong to the
      // paired identity, so fetching them with a rotated token 403s and Claude
      // Code silently drops the image from the message. The Remote Control
      // bridge's environments and sessions are bound to the client's login the
      // same way (see CLIENT_CREDENTIAL_PATHS).
      //
      // Below the pin strip, so this reads the path that will actually be sent,
      // and on its classification form: `/%61pi/oauth/…`, `/api/oauth%2fprofile`,
      // `/api\oauth\profile` and `/tc-acct/<acct>/api/oauth/profile` all leave
      // here as the identity plane, so all of them take the relay. A pinned
      // account's token is a rotated token like any other — the pin says which
      // account serves INFERENCE, and no version of it should put a fleet
      // identity on /api/oauth/*. Above the strip this test still saw the
      // prefix and matched nothing, while `provider` further down is built from
      // the stripped url: the two disagreed about the same request.
      //
      // Still ABOVE the TC_ACCT branch below, which does not touch req.url —
      // moving past it would turn an unknown TC_ACCT pin on an identity-plane
      // request into a 404 that it does not return today.
      // A request on another provider's intercepted host that is not that
      // provider's inference — a Codex client's workspace, plugin and settings
      // calls on chatgpt.com — belongs to the client's own login there, not to
      // either pool, and goes to that host as sent (#492). Before the identity
      // plane below, which is Anthropic's.
      const passthrough = clientPassthroughOrigin({ authority: requestAuthority(req), url: req.url, config, accounts: /** @type {any} */ (accountManager).accounts });
      // Both relays drop the usage-dimension headers, as relayRaw above and the
      // forward path below do: on those paths the operator's labels stay here.
      // relayHttpForward, which in practice sees only third-party hosts (it
      // does not check for an http:// configured upstream), keeps them.
      if (passthrough) { await relayStream(req, res, passthrough, sx, shouldStripOverageHeaders(config), /** @type {any} */ (config).proxy, usageDimensionHeaderNames(/** @type {any} */ (config).proxy)); return; }

      const classifiedPath = classificationPath(req.url);
      // A control-plane call goes on the client's own login when it sent one; without one, only a
      // read may still be answered by a pooled seat (pooledControlRead), and anything else goes
      // out as sent, with no credential, as upstream sends every one of them.
      const controlRelay = isClientControlPath(classifiedPath)
        && (hasOwnBearer(req, /** @type {any} */ (config).proxy) || !pooledControlRead(req.method, classifiedPath));
      if (isClientCredentialPath(classifiedPath) || controlRelay) { await relayStream(req, res, upstream, sx, shouldStripOverageHeaders(config), /** @type {any} */ (config).proxy, usageDimensionHeaderNames(/** @type {any} */ (config).proxy)); return; }

      // MITM-mode pin. A CONNECT carrying `Proxy-Authorization: Basic <acct>:…`
      // has no URL to hang a `/tc-acct/` prefix on — the path inside the tunnel
      // is the real Anthropic one — so the pin arrives as a listener bound to
      // that account (see createConnectHandler). Resolved per request rather
      // than at CONNECT time: a hot reload can renumber accounts while a tunnel
      // is open, and a name outliving an index is the safer half of that race.
      if (pinnedIndex == null && forcedPin != null) {
        pinnedIndex = resolveAccountPin(accountManager, forcedPin);
        unknownPin = { label: safeLine(forcedPin), message: `Unknown account pin "${forcedPin}" (from TC_ACCT)` };
        if (pinnedIndex == null) {
          const reqId = ++lastRequestId;
          const sessionId = clientSessionId(req.headers);
          if (!hideActivity) hooks.onRequestEnd?.(reqId, { callerRequestId: callerId, method: req.method, path: req.url, account: `(unknown pin: "${unknownPin.label}")`, status: 404, model: null, sessionId, pinned: false });
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: unknownPin.message } }));
          recordEarlyOutcome(accountManager, { sessionId }, req.url, true);
          return;
        }
      }

      // Operator session pin (`teamclaude switch --session`, issue #543): the
      // same hard pin, set at runtime for one session instead of at launch. A
      // launch pin above wins, being the more specific choice for this client.
      // Resolved by name per request for the same reason as TC_ACCT, and an
      // account that has since gone answers the same honest 404 rather than
      // quietly routing the session somewhere the operator did not choose.
      if (pinnedIndex == null) {
        const sessionId = clientSessionId(req.headers);
        const sessionPin = /** @type {any} */ (accountManager).sessionPins?.get(sessionId) ?? null;
        if (sessionPin != null) {
          pinnedIndex = resolveAccountPin(accountManager, sessionPin);
          unknownPin = { label: safeLine(sessionPin), message: `Unknown account pin "${sessionPin}" (session pin; clear it with: teamclaude switch --session --clear)` };
          if (pinnedIndex == null) {
            const reqId = ++lastRequestId;
            if (!hideActivity) hooks.onRequestEnd?.(reqId, { callerRequestId: callerId, method: req.method, path: req.url, account: `(unknown pin: "${unknownPin.label}")`, status: 404, model: null, sessionId, pinned: false });
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: unknownPin.message } }));
            recordEarlyOutcome(accountManager, { sessionId }, req.url, true);
            return;
          }
        }
      }

      // From here the pin is held as the account itself, not its place in the
      // list. The request waits from here on (for its body, then in
      // forwardRequest for a refresh, upstream or a hold), and an account
      // removed meanwhile renumbers the rest in place (removeAccount): an index
      // resolved above would then name whichever account slid into it.
      const pinnedAccount = pinnedIndex == null ? null : /** @type {any} */ (accountManager).accounts[pinnedIndex];

      const reqId = ++lastRequestId;
      // Claude Code tags each session's requests with this header (present on
      // /v1/messages and count_tokens). Read from headers up front so it drives
      // session-aware routing (issue #109) and colors the TUI activity stream.
      const sessionId = clientSessionId(req.headers);
      if (!hideActivity) {
        // Marked open BEFORE the hook runs. The shipped TUI hook registers its
        // row and then renders, and the render can rethrow, so a hook that
        // throws part way through has already opened a row that something must
        // close. The cost of this order is one spurious close if the hook threw
        // before registering anything, which every consumer already tolerates.
        openEntry = { reqId, sessionId };
        hooks.onRequestStart?.(reqId, { callerRequestId: callerId, method: req.method, path: req.url, sessionId, pinned: pinnedIndex != null, client: req.tcClient ?? forcedClient ?? null });
      }

      // Buffer request body (needed to resend on a different account after a 429).
      // Peek the top-level `model` field incrementally as chunks arrive so the
      // TUI can show it the instant it appears in the stream — usually the first
      // frame — rather than waiting for the whole body and the request to finish.
      const bodyChunks = [];
      const modelFinder = new TopLevelFieldFinder('model');
      const maxBodyBytes = resolveMaxBodyBytes(config);
      // Every buffering request draws on one shared budget (security scan 12-11 F19): the cap above bounds one body,
      // this bounds them all, and one client's share of them. Given back when the response closes.
      const hold = bodyHold(req, res, req.tcClient ?? forcedClient ?? null, config);
      let bodyBytes = 0;
      for await (const chunk of req) {
        bodyBytes += chunk.length;
        // Buffering is what makes retry possible, and also what lets one client
        // hold as much memory as it cares to send. Past the cap, stop reading
        // and say so; the request is torn down once the answer is out.
        if (bodyBytes > maxBodyBytes) {
          await refuseOversizedBody(req, res);
          openEntry = null;   // this path owns the close below; the outer catch must not repeat it
          if (!hideActivity) hooks.onRequestEnd?.(reqId, { callerRequestId: callerId, method: req.method, path: req.url, account: '(too large)', status: 413, model: modelFinder.done ? modelFinder.value : null, sessionId, pinned: pinnedIndex != null });
          return;
        }
        if (!hold.take(chunk.length)) {
          await refuseBodyBudget(req, res);
          openEntry = null;   // as above: this path owns the close
          if (!hideActivity) hooks.onRequestEnd?.(reqId, { callerRequestId: callerId, method: req.method, path: req.url, account: '(busy)', status: 503, model: modelFinder.done ? modelFinder.value : null, sessionId, pinned: pinnedIndex != null });
          return;
        }
        bodyChunks.push(chunk);
        if (!modelFinder.done) {
          const found = modelFinder.push(chunk);
          if (found && !hideActivity) hooks.onRequestModel?.(reqId, { model: found });
        }
      }
      /** @type {Buffer} */
      let body = Buffer.concat(bodyChunks);
      bodyChunks.length = 0;   // the chunks are copied: keep one body, not two (F19)

      let model = modelFinder.done ? modelFinder.value : parseRequestModel(body);
      // The model every decision below is made on (routes, family buckets,
      // caps, rationing) must be the one upstream reads (security scan 12-11
      // F21). The streaming finder reads raw bytes and the first key; a JSON
      // parser decodes escapes and keeps the last key. So a body whose model
      // could be read two ways is refused, and a compressed body is judged by
      // its decoded model, not by the finder's view of the compressed bytes.
      {
        const asRead = requestModelAsRead(body, req.headers['content-encoding'], Math.min(resolveMaxBodyBytes(config), 2 ** 31 - 1));
        if (asRead.ambiguity) {
          const undecodable = asRead.ambiguity === 'undecodable';
          const why = asRead.ambiguity === 'repeated' ? 'names its top-level "model" field more than once'
            : asRead.ambiguity === 'escaped-key' ? 'spells its top-level "model" key with an escape'
              : 'writes its top-level "model" value with an escape';
          const status = undecodable ? 415 : 400;
          const message = undecodable
            ? 'teamclaude could not decode this request body (an unsupported Content-Encoding, a corrupt one, or larger than the proxy limit once decoded), so it cannot tell which model the request asks for.'
            : `teamclaude refuses a request body that ${why}: the proxy and the API could read two different models from it.`;
          if (!res.headersSent) {
            res.writeHead(status, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message } }));
          }
          recordEarlyOutcome(accountManager, { sessionId }, req.url, true);
          openEntry = null;
          if (!hideActivity) hooks.onRequestEnd?.(reqId, { callerRequestId: callerId, method: req.method, path: req.url, account: undecodable ? '(undecodable body)' : '(ambiguous model)', status, model: null, sessionId, pinned: pinnedIndex != null });
          return;
        }
        // From here a compressed body's model is the decoded one, never the finder's reading of compressed bytes.
        if (asRead.decoded) model = asRead.model;
      }
      // An advisor request (Claude Code's advisor tool) carries a SECOND model
      // nested in tools[]; the advisor sub-inference runs on the selected
      // account, so selection must be eligible for it too (issue #98).
      let advisorModel = parseAdvisorModel(body);

      // Model-family rationing (family-policy.js): Mythos, then Fable — ahead
      // of the blocklist so a rationed request is judged as the model it will
      // be sent as. A client not on <family>.allow has every model of that
      // family in its body rewritten to <family>.model (never refused); an
      // allowed client falls back the same way when no account can serve the
      // family right now. Mythos runs first because its fallback may be a Fable
      // model, which Fable's list must then judge. The identity is the
      // authenticating key only. forwardRequest re-applies each rewrite to the
      // exact bytes of every upstream attempt (families[f].forbidden), after
      // every other rewrite.
      const familyClient = req.tcClient ?? forcedClient ?? null;
      const familyCap = Math.min(resolveMaxBodyBytes(config), 2 ** 31 - 1);
      let familyDropEncoding = false;
      /** @type {Record<string, { policy: any, allowedClient: boolean, forbidden: string|null, capacityFallback: string|null, fellBack: boolean, stats: FamilyStats }>} */
      const families = {};
      for (const def of FAMILIES) {
        const fam = def.name;
        const fp = familyPolicy(config, fam);
        /** @type {{ policy: any, allowedClient: boolean, forbidden: string|null, capacityFallback: string|null, fellBack: boolean, stats: FamilyStats }} */
        const st = { policy: fp, allowedClient: fp.enabled && clientAllowed(fp, familyClient), forbidden: null, capacityFallback: null, fellBack: false, stats: familyStats[fam] };
        families[fam] = st;
        if (!fp.enabled) continue;
        const allowed = st.allowedClient;
        // The decoded body's own say, not only the streaming top-level finder:
        // a compressed, escaped or nested request for the family counts as one.
        // An earlier family's rewrite already dropped the encoding when it
        // decoded the body, so the client's header no longer describes it.
        const enc = familyDropEncoding ? null : req.headers['content-encoding'];
        let fallback = false;
        if (allowed) {
          const streamed = isFamilyModel(fam, model) || isFamilyModel(fam, advisorModel);
          const decoded = streamed ? null : familyModelIn(fam, body, enc, familyCap, req.headers['content-type']);
          if (!streamed && decoded == null) continue;   // an allowed client not asking for the family
          // Availability is asked for the model actually requested: an id found
          // only after decoding (gzip, an escape, nesting) stands in for the
          // streamed one, which was null or not of this family.
          const checkModel = decoded ?? model;
          const am = /** @type {any} */ (accountManager);
          // Fall back only when the family is what cannot be served: if no
          // account can take the fallback model either, the normal no-account
          // answer stands (a fleet-wide throttle is not "out of Fable").
          fallback = !am.accounts.some((/** @type {any} */ a) => am._isAvailable(a, checkModel, advisorModel))
            && am.accounts.some((/** @type {any} */ a) => am._isAvailable(a, fp.model, null));
          if (!fallback) { if (fp.fallbackOnCapacity) st.capacityFallback = fp.model; continue; }
        }
        // A client not on the list: every request is inspected and rewritten
        // (an uninspectable body is refused), and the final gate stays armed
        // even when this body names no family model — a later rewrite (an
        // account modelMap) must not produce one either.
        const out = rewriteFamilyBody(fam, body, fp.model, enc, familyCap, req.headers['content-type']);
        if (out.refuse) {
          if (!res.headersSent) {
            res.writeHead(415, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: `teamclaude could not inspect this request body for its ${def.label} policy (an unsupported Content-Encoding, larger than the proxy limit once decoded, nested too deeply, or not valid JSON).` } }));
          }
          recordEarlyOutcome(accountManager, { sessionId }, req.url, true);
          openEntry = null;
          /** @type {any} */ (hooks).onRequestEnd?.(reqId, { callerRequestId: callerId, method: req.method, path: req.url, account: `(${fam} policy)`, status: 415, model, sessionId });
          return;
        }
        if (out.changed) {
          body = out.body;
          // A decoded or rewritten body is charged as it now stands (F19).
          if (!hold.resize(body.length)) {
            await refuseBodyBudget(req, res);
            recordEarlyOutcome(accountManager, { sessionId }, req.url, true);
            openEntry = null;
            if (!hideActivity) hooks.onRequestEnd?.(reqId, { callerRequestId: callerId, method: req.method, path: req.url, account: '(busy)', status: 503, model, sessionId, pinned: pinnedIndex != null });
            return;
          }
          if (out.dropEncoding) familyDropEncoding = true;
          model = parseRequestModel(body) ?? model;
          advisorModel = parseAdvisorModel(body);
        }
        if (out.found) {
          const kind = allowed ? 'fallback' : 'rewrite';
          const reason = allowed ? `no account has ${def.label} allowance left` : `not on ${fam}.allow`;
          st.stats.record(kind, { client: familyClient, from: out.found, to: fp.model, reason });
          console.log(`[TeamClaude] ${def.label} ${allowed ? 'fallback' : 'rewritten'}: ${safeLine(out.found, 64)} → ${safeLine(fp.model, 64)} for ${familyClient ? `"${safeLine(familyClient, 64)}"` : '(shared key)'} — ${reason}`);
        }
        // Once committed to the fallback — rationed or fallen back — no later
        // rewrite (an account modelMap included) may turn it back into this family.
        st.forbidden = fp.model;
      }

      // Local-model failover (failover.js): a session a local model answered is
      // repaired before Claude sees it again (unsigned thinking removed; thinking
      // off for a turn whose last assistant tool_use came from the local model).
      // Only sessions failover actually served — every other body is untouched.
      const failover = failoverPolicy(config);
      const overflow = overflowPolicy(config);
      const reqEncoding = String(req.headers['content-encoding'] ?? 'identity').trim().toLowerCase();
      if (failover.enabled && (reqEncoding === 'identity' || reqEncoding === '') && failoverState.servedLocally(sessionId)) {
        const fixed = prepareForClaude(body, (id) => failoverState.localToolIds.has(id));
        if (fixed.changed) {
          body = fixed.body;
          // Charged as it now stands (F19, xreview PR 156 r2): removing blocks
          // usually shrinks it, but re-serializing can grow what is left (1e20
          // becomes 100000000000000000000).
          if (!hold.resize(body.length)) {
            await refuseBodyBudget(req, res);
            recordEarlyOutcome(accountManager, { sessionId }, req.url, true);
            openEntry = null;
            if (!hideActivity) hooks.onRequestEnd?.(reqId, { callerRequestId: callerId, method: req.method, path: req.url, account: '(busy)', status: 503, model, sessionId, pinned: pinnedIndex != null });
            return;
          }
          if (fixed.droppedThinking) console.log('[TeamClaude] Failover repair: thinking off for this turn (the last assistant tool_use came from the local model and has no thinking block)');
        }
      }

      // What session-aware routing pins on. The session id names the CLIENT
      // session, which is one id for a Claude Code session AND every subagent it
      // launches; the conversation within it is what owns a prompt cache, so it
      // is what a pin has to follow (see conversation.js). The session id is
      // kept beside it, unnarrowed, for everything that reports rather than
      // routes: the activity log, the TUI's session column, the per-session
      // readout. Degrades to the session id when the body names no conversation.
      // Only when there is a session to narrow: with no session id there is no
      // pin either way, and digesting would walk a body for an answer nobody reads.
      // And only for an Anthropic request: the path already says which provider
      // this is, and a Codex Responses body carries `input`/`instructions` and
      // no `messages`, so the walk could only ever come back empty-handed — after
      // reading as far into a multi-megabyte body as its bound allows.
      const provider = providerForPath(req.url);
      const { conversation, pinKey, onMessage } = sessionId && provider === DEFAULT_PROVIDER
        ? placeConversation(accountManager, body, sessionId)
        : { conversation: null, pinKey: pinKeyFor(sessionId, null), onMessage: null };

      // The reasoning effort the client asked for, for the activity view only:
      // nothing routes on it. Read from the whole body rather than peeked from
      // the stream like the model, since nothing needs it before the forward.
      // Reported here, ahead of the forward, so the live row shows it for the
      // whole wait.
      const effort = parseRequestEffort(body, provider);
      if (effort && !hideActivity) hooks.onRequestModel?.(reqId, { model, effort });

      // Model blocklist (issue #116): reject a request for a blocked model right
      // here instead of forwarding it. A model no account can serve (e.g. Fable
      // once it left base plans) otherwise gets rate-limited upstream and hangs
      // the pipeline; a fast, non-retryable 400 lets the client move on. Read
      // live from the shared config so the TUI editor takes effect immediately.
      const blockedBy = model ? (config?.blockedModels || []).find((p) => modelGlobMatches(p, model)) : null;
      if (blockedBy) {
        if (!res.headersSent) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: `Model "${model}" is blocked by teamclaude (matched "${blockedBy}").` } }));
        }
        recordEarlyOutcome(accountManager, { pinKey }, req.url, true);
        openEntry = null;   // this path owns the close below; the outer catch must not repeat it
        hooks.onRequestEnd?.(reqId, { callerRequestId: callerId, method: req.method, path: req.url, account: '(blocked)', status: 400, model, effort, sessionId });
        return;
      }

      // Per-client attribution: the base server stamps req.tcClient from the
      // key that authenticated; the MITM terminating server has no per-request
      // key (auth happened at CONNECT time) and carries it as forcedClient
      // instead — the same split as the account pin. onUsage lets the usage
      // extraction deep in the response path book tokens against the client
      // without threading the name through every layer.
      //
      // Usage dimensions (proxy.usageDimensions) ride the same hook: each
      // configured header the caller sent becomes one more counter the response
      // tokens are booked against, so one CI key can still be split by project.
      const client = req.tcClient ?? forcedClient ?? null;

      const usageDimensions = resolveUsageDimensions(config.proxy, req.headers);
      const usageRecorder = createUsageRecorder({ client, clientUsage, dimensions: usageDimensions, dimensionUsage });
      usageRecorder.recordRequest();

      // The dimension headers are ours, not upstream's: they exist to label
      // traffic for this proxy. Forwarding them would leak an operator's
      // internal project and branch names to Anthropic for no benefit, so they
      // are dropped with the other proxy-control headers.
      const stripHeaders = usageDimensionHeaderNames(config.proxy);

      // stripOverage and synthesizeQuota are sampled once here, at dispatch:
      // retries and holds of this request keep them, and a reload applies to
      // subsequent requests. `tried` and `reauthed` collect accounts, not
      // indices (indicesOf).
      const ctx = { startedAt: Date.now(), tokens: /** @type {Record<string, number>|null} */ (null), onTokens: /** @type {(u: Record<string, any>) => void} */ ((u) => addTokens(ctx, u)), account: null, callerRequestId: callerId, status: null, attempt: 0, proxyConfig: /** @type {any} */ (config).proxy, tried: new Set(), reauthed: new Set(), failover, failoverState, overflow, routeStats, overflowOrigin, route: /** @type {string|null} */ (null), families, familyDropEncoding, familyCap, sessionId, model, advisorModel, streamRequested: parseRequestStream(body), fleetMessageThreads: config?.messageThreads === true, pinnedIndex, pinnedAccount, unknownPin, provider, holdBudgetMs: holdMs, pinKey, onMessage, client, delivered: false, abandoned: false, apiBilled: false, onUsage: usageRecorder.onUsage, stripHeaders, stripOverage: shouldStripOverageHeaders(config), synthesizeQuota: shouldSynthesizeQuotaHeaders(config), logLevel: resolveLogLevel(config), logMaxBodyBytes: resolveLogMaxBodyBytes(config), errorType: /** @type {string|null} */ (null) };
      // Hold the session "in flight" across the WHOLE request (incl. retries and
      // a multi-minute streaming completion) so it stays counted as active and
      // never expires mid-request.
      accountManager.beginSession(pinKey, {
        client,
        // The key is the conversation; these name it for the readout, which
        // groups by the session an operator recognises and needs the
        // conversation to tell one of its agents from another.
        sessionId,
        conversation,
        dimensions: Object.fromEntries(usageDimensions.map(d => [d.name, d.key])),
      });
      // Everything forwardRequest waits on — the upstream admission queue, the
      // upstream request itself, a quota-hold or rate-limit timer, a silent SSE
      // read — is cancelled the moment the client goes away, so a departed
      // client keeps neither an upstream slot nor a timer alive. Two closes are
      // NOT departures and must never abort: the 'close' that follows a normal
      // res.end() (writableEnded), and the one the proxy causes itself when it
      // destroys the socket on a dead stream (ctx.proxyClosed) — that is the
      // worst failure, not "the user left".
      const requestAbort = new AbortController();
      const onRequestClose = () => { if (!res.writableEnded && !ctx.proxyClosed) requestAbort.abort(clientGoneError()); };
      ctx.signal = requestAbort.signal;
      res.once('close', onRequestClose);
      if (clientGone(res)) onRequestClose();
      try {
        await forwardRequest(req, res, body, accountManager, upstream, 0, hooks, reqId, ctx, logDir, sx);
      } catch (err) {
        ctx.status = ctx.status || 502;
        // Same rule as the two outer catches: a recovery path does not report
        // through a console that may be the thing that failed. Here it also
        // decides which error gets reported at all, since a throw from the
        // report would carry the render failure outward in place of this one.
        reportFailure('[TeamClaude] Unhandled error:', err);
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ type: 'error', error: { type: 'proxy_error', message: 'Internal proxy error' } }));
        }
      } finally {
        res.off('close', onRequestClose);
        // The signal fires only for a departure (see above), so this is the
        // status of a row whose client will never read anything. It says
        // nothing about abandonment: that is still marked where it is observed.
        if (requestAbort.signal.aborted) ctx.status = 499;
        // null = record nothing: the client walked away (neither an answer nor a
        // starvation), or this was not a completion at all. Abandonment is
        // observed where it happens, never inferred here: the proxy destroys the
        // socket itself on a dead stream, so a clientGone check at this point
        // would reclassify the worst failure as "the user left".
        accountManager.endSession(pinKey,
          !isCompletionPath(classificationPath(req.url)) ? null : (ctx.delivered ? true : (ctx.abandoned ? null : false)));
        // Cleared BEFORE the hook, because the hook can throw: leaving the entry
        // marked open would send the outer catch to call that same throwing hook
        // a second time for one request.
        openEntry = null;
        // Pool vs API-key overflow share (api-overflow.js): one count per answered completion, by the route that served it.
        // A stand-in answer (failover) is neither; it has its own counters.
        // An API answer counts however it ended (serveFromApi sets apiBilled on a 2xx it answered, delivered or not): a
        // dropped or cut stream was billed too, and the daily cap reads this count.
        if (isCompletionPath(classificationPath(req.url)) && ctx.route === 'api') {
          if (ctx.apiBilled) routeStats.record('api', ctx.tokens, ctx.model ?? null);
        } else if (isCompletionPath(classificationPath(req.url)) && ctx.delivered && typeof ctx.status === 'number' && ctx.status >= 200 && ctx.status < 300) {
          const seat = /** @type {unknown} */ (ctx.account);
          if (typeof seat === 'string' && seat && !seat.startsWith('(')) routeStats.record('pool', ctx.tokens);
        }
        // The request ledger (row ea2a3877): one durable record per finished request, written BEFORE the activity
        // hook (which can throw) and guarded, so a failing ledger costs the request nothing.
        if (requestLedger && !hideActivity) {
          try {
            requestLedger.record({ seat: ctx.account, client, session: sessionId, model: ctx.model, method: req.method,
              path: classificationPath(req.url), status: ctx.status, ms: Date.now() - ctx.startedAt, usage: ctx.tokens, errorType: ctx.errorType });
          } catch (ledgerErr) {
            reportFailure('[TeamClaude] request ledger failed:', ledgerErr);
          }
        }
        if (!hideActivity) hooks.onRequestEnd?.(reqId, { callerRequestId: callerId, method: req.method, path: req.url, account: ctx.account, status: ctx.status, model: ctx.model, effort, sessionId, pinned: ctx.pinnedIndex != null, client, attempts: ctx.attempt || 0, errorType: ctx.errorType });
      }
    } catch (err) {
      // A client that hangs up mid-upload (Ctrl+C in Claude Code) is not a
      // failure: Node rejects the body read with its own 'aborted' reset. One
      // line says so; a stack under "Unhandled error" made watchers chase it as
      // a bug (seven on the VM, 2026-10-20/21). Everything else still reports.
      if (isClientAbort(err)) {
        try {
          console.log(`[TeamClaude] Client disconnected before sending its whole request (${safeLine(String(req.method), 10)} ${safeLine(String(req.url), 80)})${ofClient(req.tcClient)}`);
        } catch { /* a broken console must not stop the recovery below */ }
      } else {
        reportFailure('[TeamClaude] Unhandled error:', err);
      }
      // Close the activity entry. Only the inner path has a `finally`, so a
      // throw above it opens a row that nothing else will ever close, and every
      // consumer holds an open row indefinitely: the TUI keeps it in `active`
      // and never idles its animation, a headless consumer's in-flight count
      // grows by one. `for await (const chunk of req)` rejects when a client
      // cancels mid-body, which Ctrl+C in Claude Code does, on a daemon that
      // runs for weeks.
      if (openEntry) {
        // 499 when nothing was sent and nothing will be, either because the
        // client is gone or because the response is past the point of saying
        // anything; 502 is what the answer below is about to write.
        const status = res.headersSent || clientGone(res) ? 499 : 502;
        const entry = openEntry;
        openEntry = null;
        // Guarded, because the throw that landed here may be this hook. Escaping
        // this catch means escaping an async request listener with nothing above
        // it, which is an unhandled rejection, and crash-log.js turns that into
        // exit(1). A broken activity hook must not take the daemon down, and it
        // must not cost the socket its answer below either.
        try {
          hooks.onRequestEnd?.(entry.reqId, {
            callerRequestId: callerId,
            method: req.method, path: req.url, account: null, status,
            model: null, sessionId: entry.sessionId, pinned: false,
          });
        } catch (hookErr) {
          reportFailure('[TeamClaude] activity hook failed while closing a request:', hookErr);
        }
      }
      // The code above the inner try (the egress hold, the pin parsing, body
      // buffering, the activity hooks) runs outside the 502 that guards
      // forwardRequest, and the inner `finally` calls onRequestEnd after the
      // response has streamed.
      answerUnhandled(res);
    } finally {
      leaveDrain?.();
    }
  };
}

/**
 * Report a failure without depending on the console to survive it.
 *
 * Under the TUI the console is the TUI: `console.error` appends to the activity
 * log and repaints, so a render that throws makes `console.error` throw. That
 * matters because these reports are the FIRST statement of the paths that
 * recover from a throw, and the throw being recovered from is often the same
 * broken render. An unguarded report there skips the whole recovery.
 *
 * Falls back to stderr rather than swallowing, so a render bug still leaves a
 * diagnostic. The TUI already does this when its own activity stream fails.
 *
 * `writeSync` rather than `process.stderr.write`, because the fallback has to
 * fail the way this function promises to. A closed stderr makes the stream
 * surface EPIPE asynchronously, as an error event no `try` around the call can
 * see, and this daemon treats an uncaught EPIPE as fatal. `writeSync` throws
 * where it is called, so the catch below is real.
 */
/** Node's own error for a request whose client went away mid-body
 * (`abortIncoming`: an ECONNRESET with the message "aborted"). @param {any} err */
export function isClientAbort(err) {
  return err?.code === 'ECONNRESET' && err?.message === 'aborted';
}

function reportFailure(...args) {
  try {
    console.error(...args);
  } catch {
    try {
      writeSync(2, `${args.map(a => a?.stack || String(a)).join(' ')}\n`);
    } catch { /* nothing left to report with */ }
  }
}

// A status the client can act on: upstream said something about THIS request.
// A 4xx IS an answer — it tells the client something true about what it sent,
// and a session getting legitimate 400s is working, not starving. An ordinary
// 429 is a refusal to answer (an explicit x-should-retry: false is handled at
// the relay), and a 5xx is a failure to.
function answeredStatus(status) {
  // 401 is excluded on purpose. It is about the credential the PROXY injected,
  // which the client never sees and cannot act on — a fleet whose keys have all
  // been rotated out answers 401 to everything, forever, and that is the
  // canonical starving session rather than an answered one.
  return status < 500 && status !== 429 && status !== 401;
}

// Only a completion is something a session can starve for. Claude Code sends
// `count_tokens` under the SAME session id as the completions it is sizing up,
// and that endpoint keeps working when completions do not — so counting it
// would let a healthy trickle reset the streak of a session that is getting
// nothing. Measured before this guard: ten failed completions interleaved with
// their count_tokens calls reported a streak of one.
function isCompletionPath(url) {
  const path = String(url || '').split('?')[0];
  return path.endsWith('/v1/messages') || path.endsWith('/responses');
}

// Outcomes for the exits that return BEFORE beginSession. They never open an
// in-flight hold, so they cannot use the ctx flags, and must not go through
// endSession either: its endRequest would release a hold this request never
// took — another request's, if the session has one in flight. But a session
// that is answered promptly (a blocked model, an unknown pin) must still clear
// a stale streak, and one the proxy refuses to send at all (egress unpinned)
// must still count as getting nothing.
//
// Which record it lands on depends on how far the request got. Past the body
// there is a pin key naming the one conversation that asked, and the outcome is
// that conversation's. Before the body there is only a session id — the
// conversation is named by bytes nobody has read yet — so every live
// conversation of that session takes it, which is what those exits are actually
// saying: an egress that is not up is not up for any of them.
/**
 * @param {any} accountManager
 * @param {{ pinKey?: string|null, sessionId?: string|null }} names
 * @param {string} url
 * @param {boolean} usable
 */
function recordEarlyOutcome(accountManager, { pinKey = null, sessionId = null }, url, usable) {
  // On the classification path, like every other decision here: `\v1\messages`
  // goes out as `/v1/messages` and is a completion for the streak too (#377).
  if (!isCompletionPath(classificationPath(url))) return;
  if (pinKey) accountManager.recordOutcome(pinKey, usable);
  else if (sessionId) accountManager.recordOutcomeForSession(sessionId, usable);
}

/**
 * Has the client gone away?
 *
 * `res.destroyed` answers that on the base HTTP/1 listener and not on the MITM
 * one: `Http2ServerResponse` has no `destroyed` property at all, so the read is
 * `undefined` and the question is answered "no" for every h2 request, on the
 * path that carries most of the traffic. The h2 equivalent lives on the
 * underlying stream.
 *
 * Asked wherever the answer decides whether to spend something the client will
 * never receive. On the retry ladder that is an upstream call and a slice of an
 * account's weekly quota per rung, which is the opposite of what rotation is
 * for. In practice the ladder is cut short by the abort probe handed to
 * `admit()`, which is polled while a request waits for a concurrency slot; the
 * reads on the individual rungs are the backstop for a request that never
 * waited.
 *
 * In `streamResponse` the cost is the handler itself. Writing to a cancelled
 * stream returns false, and the backpressure wait below then listens for a
 * `drain` or a `close` that has already happened and will not happen again, so
 * the handler never returns and its activity entry never closes.
 */
// The reason a request's AbortSignal carries when the client went away. Every
// wait in forwardRequest either resolves to a clientGone check or rejects with
// this, and the catch recognises it by code.
function clientGoneError() {
  const err = /** @type {CodedError} */ (new Error('client disconnected'));
  err.code = 'TEAMCLAUDE_CLIENT_GONE';
  return err;
}

// A quota-hold / rate-limit sleep that a departed client does not sit out: the
// timer is cleared the moment the request's signal aborts, so the request (and
// its buffered body) is not retained for a retry nobody is waiting for.
function waitForRetry(ms, signal) {
  return new Promise(resolve => {
    if (signal?.aborted) { resolve(); return; }
    const finish = () => { clearTimeout(timer); signal?.removeEventListener('abort', finish); resolve(); };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener('abort', finish, { once: true });
  });
}

// Before a hold or an inline wait retries the request, forget the failures that
// waiting can cure (rate limits, exhaustion, transient faults): they put an
// account in ctx.tried for this request only. An account upstream refused (a
// 401, a 403, or a 400 that refuses the account) or whose token could not be
// renewed stays excluded, since waiting changes neither. An account that is
// still unavailable by its own state is skipped by selection regardless.
/**
 * @param {Record<string, any>} ctx
 */
function forgetRecoverableFailures(ctx) {
  for (const account of [...ctx.tried]) {
    // By account (recordRefusal): a same-named account that was only out of
    // quota is exactly what the wait is for.
    if (ctx.refusedAccounts?.has(account) || ctx.unrenewedAccounts?.has(account)) continue;
    ctx.tried.delete(account);
  }
}

// ctx.tried, ctx.rolledOff and ctx.reauthed hold the accounts themselves, not
// their places in the list: a removal renumbers the fleet in place while a
// request waits (on upstream, a token refresh, a hold), and an index taken
// before the wait then names whichever account slid into it (removeAccount).
// Selection and the hops take indices, so those of `tried` and `rolledOff` are
// read off the accounts here, at the moment the manager is asked; `reauthed` is
// only ever asked whether it holds an account. An account that has left reads
// -1, which names none. It stays in the set, as its old index did before the
// accounts were held: selection also reads the set's size (only a first
// attempt, which excludes nothing, speaks for the fleet), and a request that
// tried an account since removed is still past its first attempt.
// (Upstream 51eeb84.)
/**
 * @param {Iterable<Record<string, any>>} accounts
 * @returns {Set<number>}
 */
function indicesOf(accounts) {
  return new Set(Array.from(accounts, a => a.index));
}

// Upstream refused this account's credential, or the account itself: a 400 that
// refuses the account, a 401, a 403. The no-account branch needs to tell "every
// account was refused" (fail fast, nothing to wait for) from "this one was,
// others are just out of quota" (still worth holding for a reset).
//
// Refusals are recorded as the accounts themselves, and so are tokens that could
// not be renewed (ctx.unrenewedAccounts), because names are not unique
// (account-id.test.js keeps two entries of one name). Matched by name, a
// same-named account that is merely out of quota counted as refused or
// unrenewed: the request got the hard error instead of the quota answer or the
// hold, and after a hold that account was never tried again. So every decision
// reads the accounts, and the 502 describes each one by its own record (its
// status, its verification hold, its refusal or failed renewal). The names
// (ctx.credentialRejected, ctx.unrenewed) are only printed.
/**
 * @param {Record<string, any>} ctx
 * @param {Record<string, any>} account
 * @param {number} status
 */
function recordRefusal(ctx, account, status) {
  (ctx.refusedAccounts ??= new Set()).add(account);
  (ctx.credentialRejected ??= new Set()).add(account.name);
  (ctx.rejectedStatus ??= new Map()).set(account, status);
}

function clientGone(res) {
  return !!res.destroyed || !!res.stream?.destroyed;
}

/**
 * The last response an outer catch can send. Three states:
 *
 *   - Nothing written yet: send a 502. Guarded on headersSent, because a second
 *     writeHead raises ERR_HTTP_HEADERS_SENT from inside the catch.
 *   - Headers sent, body unfinished: destroy. There is no status left to send,
 *     and end() would present the truncated bytes as a complete reply.
 *   - Response already ended: leave it alone, the client has its answer.
 *
 * `forwardRequest`'s own catch already carries the same pair of arms.
 */
function answerUnhandled(res) {
  if (!res.headersSent && !clientGone(res)) {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'proxy_error', message: 'Internal proxy error' } }));
  } else if (!res.writableEnded) {
    res.destroy();
  }
}

// Per-request https.Agent tunneled through sx.org — one-shot (no keep-alive
// reuse, matching upstream-fetch.js's proxiedFetch), so a fresh sx tunnel is
// dialed for this connection only.
function sxAgent(sx, targetHost) {
  const proxy = sx.getProxy();
  const agent = new https.Agent({ keepAlive: false });
  agent.createConnection = (_options, cb) => {
    tunnelTls({ proxy, targetHost, targetPort: 443, tlsOptions: sx.tlsOptions || {} })
      .then((sock) => cb(null, sock))
      .catch((err) => cb(err, null));
    return undefined;
  };
  return agent;
}

/**
 * The client's request headers as they go upstream on its OWN credential.
 * @param {import('node:http').IncomingHttpHeaders} reqHeaders
 * @param {Set<string>|null} [strip] further names to drop (usage dimensions)
 * @param {any} [proxyConfig] the proxy section, whose keys never leave (fork, W2f r1)
 */
function clientCredentialHeaders(reqHeaders, strip = null, proxyConfig = null) {
  const keys = proxyKeysOf(proxyConfig);
  /** @type {import('node:http').OutgoingHttpHeaders} */
  const headers = {};
  for (const [key, value] of Object.entries(reqHeaders)) {
    const lk = key.toLowerCase();
    if (lk.startsWith(':') || HOP_BY_HOP_HEADERS.has(lk) || isProxyForwardedHeader(lk) || lk === 'accept-encoding') continue;
    // The client's identity on this path is its bearer; x-api-key is how it
    // authenticated to THIS proxy, so relaying it would hand the operator's
    // proxy key to upstream.
    if (lk === 'x-api-key') continue;
    // Nor an `authorization` that presents one of the proxy's keys: a client that set
    // its auth token to the proxy key (base-URL mode, admitted on loopback) sends it
    // there, and this path relays that header as the client's own.
    if (lk === 'authorization' && presentsProxyKey(value, keys)) continue;
    if (strip?.has(lk)) continue;
    headers[key] = value;
  }
  return headers;
}

/**
 * Relay a request to upstream with the client's OWN headers intact (including
 * its authorization) — used for Remote Control (/v1/code/*), whose event
 * stream is a long-poll: the client keeps the request open indefinitely and
 * the upstream may withhold response headers for minutes between events. No
 * buffering, no timeout, no reconstruction — just pipe bytes both ways as they
 * arrive, exactly like a transparent proxy would.
 * @param {any} req @param {any} res @param {string} upstream @param {any} sx
 * @param {boolean} [stripOverage] @param {any} [proxyConfig] the proxy section, whose keys never leave
 * @param {Set<string>|null} [strip] request headers to drop (usage dimensions)
 */
export function relayStream(req, res, upstream, sx, stripOverage = false, proxyConfig = null, strip = null) {
  const target = upgradeTarget(upstream, req.url);
  if (!target) { refuseOffOrigin(req, res); return; }
  const headers = clientCredentialHeaders(req.headers, strip, proxyConfig);

  const useProxy = !!(sx?.useByDefault() && sx.isProvisioned());
  const agent = useProxy ? sxAgent(sx, target.hostname) : undefined;
  const transport = target.protocol === 'http:' ? http : https;

  // No proxy agent → the global agent, whose bare dns.lookup turns a brief
  // resolver stall into EAI_AGAIN and a dropped Remote Control session (2026-10-22:
  // ×4 on the VM in 3 h). cachedLookup serves the last answer through it, as the
  // pooled upstream agents do (upstream-fetch.js).
  const upstreamReq = transport.request(target, { method: req.method, headers, agent, ...(agent ? {} : { lookup: cachedLookup }) }, (upstreamRes) => {
    const responseHeaders = {};
    for (const [key, value] of Object.entries(upstreamRes.headers)) {
      if (CONNECTION_SPECIFIC_HEADERS.has(key) || key === 'content-encoding' || key === 'content-length') continue;
      if (key === CORRELATION_HEADER) continue;
      if (stripOverage && isOverageHeader(key)) continue;
      responseHeaders[key] = value;
    }
    res.writeHead(upstreamRes.statusCode, responseHeaders);
    upstreamRes.pipe(res);
    // pipe() only propagates 'end'. If the upstream leg dies mid-response
    // (network blip, upstream restart), upstreamRes emits 'aborted'/'error'
    // and the pipe just stops — the client's long-poll stays open forever and
    // the CLI keeps waiting on a channel that can no longer deliver events.
    // Destroying res closes the client socket, which is the one signal its
    // reconnect logic reacts to.
    upstreamRes.on('aborted', () => res.destroy());
    upstreamRes.on('error', () => res.destroy());
  });

  upstreamReq.on('error', (err) => {
    console.error('[TeamClaude] Remote Control relay error:', describeConnectError(err));
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'proxy_error', message: 'Upstream unreachable' } }));
    } else {
      // Headers already went out (the long-poll was live), so a 502 body can't
      // be written anymore. Close the client socket instead of leaving it
      // half-dead: seen in production as a `socket hang up` logged here while
      // the CLI's Remote Control stream silently waited on it for 45+ minutes.
      res.destroy();
    }
  });
  // Client disconnected (e.g. Claude Code closed the channel): tear down the
  // upstream side too instead of leaking an open connection.
  res.on('close', () => upstreamReq.destroy());

  if (['GET', 'HEAD'].includes(req.method)) upstreamReq.end();
  else req.pipe(upstreamReq);
}

/**
 * The key gate for a WebSocket upgrade, in the shape of the CONNECT one.
 *
 * Separate from `resolveClientAuth` only because the answer depends on the
 * socket's address as well as the header, and separate from the request path
 * because `server.on('upgrade')` is a different event that no part of
 * `requestHandler` runs for.
 *
 * `x-api-key` only. A browser cannot set that header on a WebSocket
 * handshake, so a browser client cannot authenticate here — deliberately.
 * The obvious alternative, reading the key out of `Sec-WebSocket-Protocol`,
 * is worse than not supporting browsers: relayUpgrade forwards that header to
 * the upstream (it strips `x-api-key`, which is the whole reason the
 * handshake carries no operator credential today), the offer list is
 * attacker-sized so it turns one guess per connection into thousands, and the
 * proxy cannot honour the negotiation anyway because it relays the handshake
 * rather than answering it.
 */
export function resolveUpgradeAuth(req, socket, proxyConfig, boundHost = null) {
  const auth = resolveClientAuth(proxyConfig, req?.headers?.['x-api-key']);
  // With no key configured the key gate admits everybody, a rebound page
  // included (security scan 12-11 F16): every caller is then held to the
  // Origin check, and a loopback caller to the Host one too, as on the
  // request path. A LAN bind with no key trusts the LAN, not the pages its
  // users' browsers open. Nothing the proxy serves opens a WebSocket, so a
  // handshake carrying any Origin but this machine's loopback names is a
  // page's, and is refused: matching Host and Origin prove nothing, since a
  // rebound name (attacker.example → the LAN address) sends both.
  const open = auth.ok && resolveClientAuth(proxyConfig, undefined).ok;
  if (auth.ok && !open) return auth;
  const loopback = isLoopbackAddr(socket?.remoteAddress);
  const refused = { ok: false, client: null };
  // Loopback is exempt from the key requirement, exactly as the HTTP and
  // CONNECT gates are — with the request path's two conditions on top, for
  // the same actor: a web page in the operator's browser. A page can open a
  // WebSocket to 127.0.0.1 with no CORS check at all, and its handshake is
  // loopback-sourced too. What it cannot forge is `Origin`, which a browser
  // sets on every handshake and a CLI never sends, nor `Host`, which a
  // rebound name (attacker.example → 127.0.0.1) leaves naming the attacker.
  if (!open && !loopbackExempt(req?.headers, socket, proxyConfig)) return auth;
  const bindHost = boundHost || proxyConfig?.host;
  const origin = req?.headers?.origin;
  if (origin) {
    let originHost;
    try { originHost = new URL(origin).host; } catch { return refused; }
    if (!isLocalHostHeader(originHost, bindHost)) return refused;
  }
  // A LAN caller of a key-less LAN bind names this machine directly, as on the request path (row 502d9a2f). A
  // browser's handshake always carries Origin and is refused above; this holds the Host for every other caller too.
  const hostNamesUs = (!open || loopback) ? isLocalHostHeader(req?.headers?.host, bindHost) : isDirectHostHeader(req?.headers?.host, bindHost);
  if (!hostNamesUs) return refused;
  return { ok: true, client: null };
}

/**
 * Relay a WebSocket upgrade (e.g. Remote Control's real-time
 * `/v1/session_ingress/ws/*` channel) to upstream with the client's own
 * headers intact. An HTTP server never emits 'request' for an Upgrade
 * handshake — only 'upgrade', with a raw socket instead of a response object —
 * so this needs its own relay rather than going through relayStream/res.
 * Reuses Node's http(s) client, which already knows how to speak the Upgrade
 * handshake (emits its own 'upgrade' event on a 101); once that fires it's
 * just two raw sockets spliced together.
 */
/**
 * The URL a WebSocket upgrade for `url` is relayed to on `upstream`, or null
 * when it cannot be — an answer, never a throw.
 *
 * This was `new URL(upstream + req.url)`. With an upstream that carries a port
 * (`http://127.0.0.1:4000`, or a redundant `:443`) and a request target that
 * is not a plain path — the absolute form `GET http://x/ HTTP/1.1`, ordinary
 * proxy traffic — the concatenation ran straight on from the port digits and
 * `new URL()` threw. The upgrade listener was the one entry point with no
 * try/catch around it, so the throw was an uncaughtException and the daemon
 * exited: one crafted handshake, every session gone (#340).
 *
 * Only the origin form is relayed, and the result is pinned to the upstream's
 * origin: resolving the target against the upstream as a base would turn
 * `http://x/` or `//evil.example/p` into a relay to that host instead. The
 * concatenation itself is kept for an origin-form path, because an upstream
 * may carry a path prefix of its own (`https://gateway.example/anthropic`)
 * that resolution would discard.
 */
/**
 * @param {unknown} url a request target as received
 * @returns {boolean}
 */
export function isOriginForm(url) {
  // Origin form: a single leading slash. `//host` is scheme-relative, and the
  // URL parser reads a backslash as a slash for http(s), so `/\host` is too.
  return typeof url === 'string' && /^\/(?![\/\\])/.test(url);
}

// Also the check every relay and forwardRequest make before sending: the URL
// they send to must keep the upstream's origin (security scan F1).
export function upgradeTarget(upstream, url) {
  if (!isOriginForm(url)) return null;
  let base, target;
  try {
    base = new URL(upstream);
    target = new URL(`${upstream}${url}`);
  } catch { return null; }
  if (target.origin !== base.origin) return null;
  return target;
}

export function relayUpgrade(req, socket, head, upstream, sx, { client = null, clientUsage = null, log = console.log, stripOverage = false, strip = /** @type {Set<string>|null} */ (null) } = {}) {
  const target = upgradeTarget(upstream, req.url);
  if (!target) {
    log(`[TeamClaude] WebSocket upgrade refused: request target ${JSON.stringify(safeLine(req.url, 128))} is not a path on the upstream`);
    try { socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); } catch { /* already gone */ }
    socket.destroy();
    return;
  }
  // The channel's log lines, prefixed `[name]` like a request line when a
  // client key authenticated the handshake, so an operator reading per-client
  // activity sees the channel beside the requests. Booked only once upstream
  // accepts: a handshake it refuses opened nothing.
  const tag = client ? `[${safeLine(client, 64)}] ` : '';
  const path = safeLine(req.url);
  /** @type {import('node:http').OutgoingHttpHeaders} */
  const headers = {};
  for (const [key, value] of Object.entries(req.headers)) {
    const lk = key.toLowerCase();
    // Unlike relayStream, do NOT strip 'upgrade'/'connection' here — they ARE
    // the handshake. Only 'host' (the client transport reconstructs it from
    // `target`), h2 pseudo-headers, the proxy's own x-api-key (the client's
    // credential to us, not to upstream) and the usage-dimension headers in
    // `strip` (the operator's labels, as on the request paths) are dropped.
    if (lk.startsWith(':') || lk === 'host' || lk === 'x-api-key' || isProxyForwardedHeader(lk)) continue;
    // The handshake's own names are exempt even when configured as a
    // dimension, so the handshake reaches upstream as the client sent it:
    // without connection or upgrade a Node upstream sees a plain request, not
    // an upgrade, and the sec-websocket-* headers are the handshake's own key,
    // version and offers.
    if (strip?.has(lk) && lk !== 'connection' && lk !== 'upgrade' && !lk.startsWith('sec-websocket-')) continue;
    headers[key] = value;
  }

  const useProxy = !!(sx?.useByDefault() && sx.isProvisioned());
  const agent = useProxy ? sxAgent(sx, target.hostname) : undefined;
  // One module's signature stands for both: the options this call passes are
  // the same for http and https, and a union of the two `request` overload sets
  // is not callable as such.
  const transport = /** @type {typeof https} */ (target.protocol === 'http:' ? http : https);

  const upstreamReq = transport.request(target, { method: req.method, headers, agent });

  upstreamReq.on('upgrade', (upstreamRes, upstreamSocket, upstreamHead) => {
    const headerLines = Object.entries(upstreamRes.headers)
      .filter(([k]) => !(stripOverage && isOverageHeader(k)))
      .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : v}`);
    // Lines joined, one terminator: an empty header set must not leave a blank
    // line inside (or an extra CRLF after) the response head.
    socket.write([`HTTP/1.1 ${upstreamRes.statusCode} ${upstreamRes.statusMessage}`, ...headerLines].join('\r\n') + '\r\n\r\n');
    if (upstreamHead?.length) socket.write(upstreamHead);
    if (head?.length) upstreamSocket.write(head);
    socket.pipe(upstreamSocket);
    upstreamSocket.pipe(socket);
    clientUsage?.record(client, { connections: 1 });
    const opened = Date.now();
    log(`[TeamClaude] ${tag}WebSocket ${path} connected`);
    socket.once('close', () => log(`[TeamClaude] ${tag}WebSocket ${path} closed (${((Date.now() - opened) / 1000).toFixed(1)}s)`));
    // An upgraded socket defaults to half-open: the peer's FIN only ends the
    // READABLE side ('end'), it does NOT destroy the socket or fire 'close' —
    // so without this, one side hanging up (dropped wifi, killed CLI) leaves
    // the other socket open forever. destroy() is idempotent, so reacting to
    // both 'end' and 'close' on each side is a safe, redundant backstop.
    socket.on('end', () => upstreamSocket.destroy());
    upstreamSocket.on('end', () => socket.destroy());
    socket.on('close', () => upstreamSocket.destroy());
    upstreamSocket.on('close', () => socket.destroy());
    // The 101 detaches this socket from upstreamReq, so the request's 'error'
    // listener no longer covers it. A link that flaps mid-session then raises
    // 'error' (write EPIPE / read ECONNRESET) on a socket nobody listens to,
    // which Node escalates to an uncaught exception — one dropped WebSocket
    // would kill the proxy for every other session. Close the pair instead.
    upstreamSocket.on('error', () => socket.destroy());
  });

  // Upstream answered with a plain response instead of the 101: the handshake
  // was refused (an expired credential, an unknown session). Without this the
  // client socket hung with no answer until it timed out, and nothing was
  // logged. Relay the status so the client sees the refusal it was given.
  upstreamReq.on('response', (upstreamRes) => {
    log(`[TeamClaude] ${tag}WebSocket ${path} refused by upstream (${upstreamRes.statusCode})`);
    const headerLines = Object.entries(upstreamRes.headers)
      .filter(([k]) => !CONNECTION_SPECIFIC_HEADERS.has(k.toLowerCase()) && k.toLowerCase() !== 'content-length')
      .filter(([k]) => !(stripOverage && isOverageHeader(k)))
      .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : v}`);
    try {
      socket.write([`HTTP/1.1 ${upstreamRes.statusCode} ${upstreamRes.statusMessage}`, ...headerLines, 'Connection: close'].join('\r\n') + '\r\n\r\n');
    } catch { /* already gone */ }
    upstreamRes.resume();
    socket.destroy();
  });

  upstreamReq.on('error', (err) => {
    console.error('[TeamClaude] Remote Control WebSocket relay error:', describeConnectError(err));
    socket.destroy();
  });
  socket.on('error', () => upstreamReq.destroy());

  upstreamReq.end();
}

/**
 * Refuse a request whose body ran past the buffering cap.
 *
 * The 413 goes out first and the request is torn down only once it has been
 * flushed. The order matters: destroying first races the answer off the
 * socket, while merely ending the response makes Node drain (read and discard)
 * the rest of the body, which is exactly the traffic the cap exists to stop.
 * 'close' is raced against the flush so a client that has already gone away
 * cannot hold the handler open waiting for a 'finish' that never comes.
 * Mid-stream (headers already out) there is no status left to send.
 */
/**
 * A 400 for a request whose upstream URL would leave the upstream's origin (security scan F1).
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 */
function refuseOffOrigin(req, res) {
  console.error(`[TeamClaude] refused: request target ${JSON.stringify(safeLine(req.url, 128))} does not stay on the upstream`);
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(400, { 'Content-Type': 'application/json', 'x-should-retry': 'false' });
  res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Request target must be a path on the upstream' } }));
}

/**
 * This request's hold on the shared body budget, given back when its response closes (however it closes).
 * @param {any} req
 * @param {any} res
 * @param {string|null} client  the authenticating key's name; null for the shared key and key-less callers
 * @param {any} config
 */
function bodyHold(req, res, client, config) {
  const hold = holdFor(bodyBudget, client, () => resolveBodyBudgetBytes(config));
  res.once('close', () => hold.release());
  return hold;
}

/** @type {Map<string|null, number>} */
const bodyBudgetNoted = new Map();

/**
 * Over the shared body budget: answer 503 with Retry-After (an overloaded_error, which clients retry) and stop
 * reading. Logged once a minute per client.
 * @param {any} req
 * @param {any} res
 */
async function refuseBodyBudget(req, res) {
  const client = req.tcClient ?? null;
  const now = Date.now();
  if (now - (bodyBudgetNoted.get(client) ?? 0) >= 60_000) {
    bodyBudgetNoted.set(client, now);
    const { bytes, clients } = bodyBudget.stats();
    console.error(`[TeamClaude] Request body refused (503): the buffered-body budget is spent (${bytes} bytes held by ${clients} client${clients === 1 ? '' : 's'}; client ${safeLine(String(client ?? '(shared key)'))})`);
  }
  if (!res.headersSent) {
    res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '1' });
    await new Promise((resolve) => {
      res.once('close', resolve);
      res.end(JSON.stringify({
        type: 'error',
        error: { type: 'overloaded_error', message: 'The proxy is holding as many request bodies as it may; retry shortly' },
      }), resolve);
    });
  }
  req.destroy();
}

async function refuseOversizedBody(req, res) {
  if (!res.headersSent) {
    res.writeHead(413, { 'Content-Type': 'application/json' });
    await new Promise((resolve) => {
      res.once('close', resolve);
      res.end(JSON.stringify({
        type: 'error',
        error: { type: 'invalid_request_error', message: 'Request body too large' },
      }), resolve);
    });
  }
  req.destroy();
}

/**
 * Relay a request to upstream on the client's own terms: no pooled account
 * credentials are injected and the body goes through unchanged, with only
 * content-type, accept and user-agent forwarded (one of them configured as a
 * usage dimension in `strip` counts as not sent). On the way back the
 * connection-specific and stale framing headers (transfer-encoding,
 * connection, content-encoding, content-length) are dropped, and so is the
 * per-org billing family when `stripOverage` is set (see isOverageHeader).
 * @param {ReturnType<typeof holdFor>|null} [hold]  this request's hold on the shared body budget (security scan F19)
 * @param {Set<string>|null} [strip] request headers to drop (usage dimensions)
 */
export async function relayRaw(req, res, upstream, sx, maxBodyBytes = DEFAULT_MAX_BODY_BYTES, stripOverage = false, hold = null, strip = /** @type {Set<string>|null} */ (null)) {
  if (!upgradeTarget(upstream, req.url)) { refuseOffOrigin(req, res); return; }
  const bodyChunks = [];
  let bodyBytes = 0;
  for await (const chunk of req) {
    bodyBytes += chunk.length;
    // Same cap and the same shared budget as the forward path: this buffers
    // too, and a token exchange is a few hundred bytes.
    if (bodyBytes > maxBodyBytes) { await refuseOversizedBody(req, res); return; }
    if (hold && !hold.take(chunk.length)) { await refuseBodyBudget(req, res); return; }
    bodyChunks.push(chunk);
  }
  const body = Buffer.concat(bodyChunks);
  bodyChunks.length = 0;   // copied: keep one body, not two (F19)

  // A usage-dimension header is the operator's label, consumed here: one
  // configured on any of the three names below is read as not sent, so the
  // default goes upstream in its place.
  const sent = (/** @type {string} */ name) => (strip?.has(name) ? undefined : req.headers[name]);
  try {
    const upstreamRes = await upstreamFetch(`${upstream}${req.url}`, {
      method: req.method,
      headers: {
        'content-type': sent('content-type') || 'application/json',
        'accept': sent('accept') || 'application/json',
        'user-agent': sent('user-agent') || 'node',
      },
      body: body.length > 0 ? body : undefined,
    }, sx, sx?.useByDefault());

    // bounded (scan F7); decoded as fetch's text() does (a leading BOM dropped; xreview PR 144 r1)
    const responseBody = new TextDecoder().decode(await readResponseBytes(upstreamRes, undefined, { method: req.method, idleMs: resolveBodyIdleTimeout() }));
    const responseHeaders = {};
    for (const [key, value] of upstreamRes.headers.entries()) {
      // `.text()` already decompressed the body, so drop content-encoding and
      // the now-stale content-length (both refer to the compressed bytes) — else
      // a gzip'd upstream response reaches the client mis-framed / truncated.
      // All of the connection-specific set, not just transfer-encoding and
      // connection: this path serves /v1/oauth/token on the MITM's h2 server
      // too, where writeHead throws on most of them (and an upstream that is
      // itself a Node server sends `Keep-Alive` by default), and over h1
      // writeHead throws on trailer for any answer it does not send chunked:
      // one with no body (a 204, a 304, an answer to HEAD), one with a
      // Content-Length, any answer to an HTTP/1.0 client.
      if (CONNECTION_SPECIFIC_HEADERS.has(key) || key === 'content-encoding' || key === 'content-length') continue;
      if (key === CORRELATION_HEADER) continue;
      if (stripOverage && isOverageHeader(key)) continue;
      responseHeaders[key] = value;
    }
    res.writeHead(upstreamRes.status, responseHeaders);
    res.end(responseBody);
  } catch (err) {
    console.error('[TeamClaude] Raw relay error:', describeConnectError(err));
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'proxy_error', message: 'Upstream unreachable' } }));
    }
  }
}


function logTimestamp() {
  const d = new Date();
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

// How much of each request the `logDir` log records. 'body' is what the logger
// has always done; 'headers' drops both body sections, which is the difference
// between a kilobyte and a megabyte per request.
const LOG_LEVELS = new Set(['off', 'headers', 'body']);
const DEFAULT_LOG_LEVEL = 'body';

export function resolveLogLevel(config) {
  const level = config?.logLevel;
  return LOG_LEVELS.has(level) ? level : DEFAULT_LOG_LEVEL;
}

// Bodies are what make the log large, and a cap bounds nothing unless it
// actually applies: at 256 KiB the kept head and tail are each larger than
// anyone reads by eye, while a request log stops scaling with the context the
// request carried. 0 opts out, as with the other bounding settings.
const DEFAULT_LOG_MAX_BODY_BYTES = 262_144;

export function resolveLogMaxBodyBytes(config) {
  const raw = config?.logMaxBodyBytes;
  // A quoted number in hand-edited JSON is a common slip, so read it. A blank
  // string is not a number and means "unset", which must reach the default:
  // Number('') is 0, and 0 here would be the unbounded logging this bounds.
  // Number() on null or true would likewise read as 0 and 1 rather than junk.
  const max = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
  if (max === 0) return 0;
  return Number.isFinite(max) && max > 0 ? max : DEFAULT_LOG_MAX_BODY_BYTES;
}

// Cap on a buffered request body. The forward path buffers the whole body so
// it can be resent on another account after a 429; without a cap, one client
// holds as much of the proxy's memory as it cares to send. 64 MiB sits
// comfortably above the largest legitimate request — a 1M-token context is a
// few MiB of text, and the API bounds inline images and PDFs well below this —
// so nothing real is refused. `proxy.maxBodyBytes` overrides it; 0 opts out.
export const DEFAULT_MAX_BODY_BYTES = 64 * 1024 * 1024;

export function resolveMaxBodyBytes(config) {
  const raw = config?.proxy?.maxBodyBytes;
  // Same reading rules as resolveLogMaxBodyBytes: a quoted number counts, a
  // blank string means unset, and 0 is the explicit opt-out.
  const max = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
  if (max === 0) return Infinity;
  return Number.isFinite(max) && max > 0 ? max : DEFAULT_MAX_BODY_BYTES;
}

// The names openRequestLog writes, and nothing else. Deletion keys off this
// pattern rather than off mtime so a file the logger did not create cannot
// match: the directory is one the operator named, and may hold anything.
const LOG_FILE_RE = /^(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})\.(\d{3})_\d{5,}\.log$/;
const LOG_SWEEP_INTERVAL_MS = 10 * 60_000;
const DEFAULT_LOG_RETENTION_HOURS = 72;

export function resolveLogRetentionHours(config) {
  const raw = config?.logRetentionHours;
  // Strings only, and it matters most here: this is the setting that deletes.
  // A quoted "0" must mean "keep everything" rather than falling back to the
  // default and deleting, and a quoted "720" must not silently become 72. A
  // blank string means "unset" and reaches the default, since Number('') is 0.
  // Number() on null or true would instead read as 0 and 1.
  const hours = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
  if (hours === 0) return 0;
  return Number.isFinite(hours) && hours > 0 ? hours : DEFAULT_LOG_RETENTION_HOURS;
}

/**
 * Delete expired request logs from `logDir`, returning how many were removed.
 *
 * Candidates come from the filename, which openRequestLog stamps in local time,
 * so the scan costs one readdir and no stat for everything it skips — it has to
 * stay cheap over a directory holding tens of thousands of files. Anything that
 * is not a file, not name-matched, or inside a subdirectory is left alone.
 *
 * Only names already past the cutoff are stat'd, and mtime has to agree before
 * the unlink. The name's clock is local, so a machine that changes timezone (a
 * laptop does it by itself) can age a file by hours; mtime is absolute. Every
 * disagreement between the two therefore keeps the file, which is the bias this
 * operation needs — including for a file still being appended to, whose mtime
 * is fresh however old its name looks.
 */
export async function sweepRequestLogs(logDir, retentionHours, now = Date.now()) {
  if (!(retentionHours > 0)) return 0;
  const cutoff = now - retentionHours * 3600_000;
  let entries;
  try {
    entries = await readdir(logDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const m = LOG_FILE_RE.exec(entry.name);
    if (!m) continue;
    const started = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], +m[7]).getTime();
    // Negated so anything not definitively older than the cutoff is skipped.
    // The pattern admits only digits and Date rolls every such combination into
    // a real time, so this cannot be indeterminate today; the shape keeps the
    // bias toward skipping if the pattern is ever loosened.
    if (!(started < cutoff)) continue;
    const path = join(logDir, entry.name);
    try {
      const { mtimeMs } = await stat(path);
      if (!(mtimeMs < cutoff)) continue;
    } catch {
      continue;
    }
    try {
      await unlink(path);
      removed++;
    } catch { /* already gone, or a concurrent sweep won the race */ }
  }
  return removed;
}

// A per-request log that streams to disk as the request/response flow, instead
// of buffering the whole body in memory and writing once at the end. The file
// is opened on first write; header sections are written verbatim and bodies are
// streamed through BodyWriter (JSON pretty-printed on the fly, SSE/other raw),
// so even a ~1M-token response costs only the current chunk.
// Process-wide sequence for log file names. The per-request id is per
// listener (the base server and each MITM pin server count from zero), so two
// listeners could open the same "<ms-timestamp>_<id>" name in one millisecond
// and interleave two requests in one file. A single counter cannot collide.
let logFileSeq = 0;

function openRequestLog(logDir, _reqId, { level = DEFAULT_LOG_LEVEL, maxBodyBytes = DEFAULT_LOG_MAX_BODY_BYTES } = {}) {
  const filename = `${logTimestamp()}_${String(++logFileSeq).padStart(5, '0')}.log`;
  // 0600: the file holds the full request and response bodies. Always a new file (O_EXCL, O_NOFOLLOW): a name that
  // already exists, as a planted file, symlink or FIFO, is refused and this log abandoned (scan F14).
  const ws = createWriteStream(join(logDir, filename), { flags: NEW_LOG_FILE_FLAGS, mode: 0o600 });
  let ended = false;
  let failed = false;
  // Whether the last write was queued rather than flushed. The streaming path
  // asks drain() so a disk that cannot keep up with upstream pauses the relay
  // instead of the body piling up in the stream's buffer — the "only the
  // current chunk in memory" promise has to hold for the socket underneath the
  // formatter too.
  let backlogged = false;
  const fail = (err) => {
    if (failed) return;
    failed = true;
    console.error(`[TeamClaude] Request log ${filename} abandoned: ${err.message}`);
  };
  ws.on('error', fail);
  const write = (s) => {
    if (ended || failed || !s) return;
    backlogged = !ws.write(Buffer.from(String(s), 'latin1'));
  };
  // Logging must never fail the request it describes. The formatter runs on
  // whatever bytes the client or upstream produced, so a throw here is a log
  // problem, not a request problem: record it once and go on relaying.
  const guarded = (fn) => { try { return fn(); } catch (err) { fail(err); return undefined; } };
  const drain = () => {
    if (!backlogged || ended || failed || ws.destroyed) return null;
    return new Promise((resolve) => {
      const done = () => { ws.off('drain', done); ws.off('close', done); ws.off('error', done); backlogged = false; resolve(); };
      ws.once('drain', done);
      ws.once('close', done);
      ws.once('error', done);
    });
  };
  return {
    write,
    // Stream a complete body buffer under a section header.
    body(label, buf, contentType) { guarded(() => this._body(label, buf, contentType)); },
    _body(label, buf, contentType) {
      if (level === 'headers') return;
      if (!buf || !buf.length) { write(`\n\n=== ${label} ===\n(empty)`); return; }
      if (maxBodyBytes > 0) {
        // A complete body is already held whole, so keeping its tail costs no
        // extra memory — and the tail is where the newest message and the latest
        // tool result sit, which is usually what the log was opened for.
        const half = Math.max(1, Math.floor(maxBodyBytes / 2));
        const dropped = buf.length - 2 * half;
        if (dropped > 0) {
          // The tail goes in raw. Replaying it through the head's formatter would
          // carry that formatter's depth and in-string state across the gap: the
          // indentation would be wrong, and once the tail's closing brackets
          // outnumber the depth it throws on a negative repeat count.
          const head = new BodyWriter(write, label, contentType || '');
          head.chunk(buf.subarray(0, half));
          head.end();
          write(`\n${truncationNote(dropped)}\n`);
          write(buf.subarray(buf.length - half).toString('latin1'));
          return;
        }
      }
      const whole = new BodyWriter(write, label, contentType || '');
      whole.chunk(buf);
      whole.end();
    },
    // A BodyWriter to append chunks incrementally (e.g. an SSE response), or
    // null when the level records no bodies — streamResponse takes either.
    bodyWriter(label, contentType) {
      if (level === 'headers') return null;
      const bw = new BodyWriter(write, label, contentType || '', maxBodyBytes);
      return {
        chunk: (buf) => guarded(() => bw.chunk(buf)),
        end: () => guarded(() => bw.end()),
        drain,
      };
    },
    end() { if (!ended) { ended = true; if (!failed) ws.end('\n'); else ws.destroy(); } },
  };
}

function formatHeaders(headers) {
  if (headers.entries) {
    return [...headers.entries()].map(([k, v]) => `  ${k}: ${v}`).join('\n');
  }
  return Object.entries(headers).map(([k, v]) => `  ${k}: ${v}`).join('\n');
}

// Failures that say nothing about the ACCOUNT, only about the socket. Retrying
// can succeed where failing over cannot, and closing fast lets Node evict the
// dead socket so the client's retry reconnects cleanly. EPIPE joins the set as
// the write-side sibling of ECONNRESET.
//
// ECONNREFUSED sits here despite being arguably a property of the host. It is
// already unconditionally transient, so making it conditional converts every gap
// in that condition into a regression instead of leaving an unfixed case. One
// such gap was measurable before the other-host scan gated on selection's own
// eligibility predicate: a disabled account carrying its own `upstream` was
// never selected, never entered `ctx.tried`, and satisfied the condition
// indefinitely — a four-account fleet spent three accounts on a refused
// connection and answered rate_limit_error. That instance is closed; keeping
// ECONNREFUSED unconditional means any future gap stays a non-regression.
const SOCKET_TRANSIENT = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
  'TEAMCLAUDE_HEADERS_TIMEOUT', 'TEAMCLAUDE_BODY_TIMEOUT',
]);

// Failures that are a property of the HOST being dialled: name resolution and
// routing. The hostname has no per-account component, so every account produces
// the same failure, and walking the fleet spends an upstream call per account to
// learn the same thing. The client is then told its quota is exhausted because a
// name would not resolve.
//
// Conditional, because an account may name its own `upstream` for a third-party
// backend. Where an untried account would dial a different host, this failure
// says nothing about that one, and failing over is correct.
const HOST_TRANSIENT = new Set(['ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'ENETDOWN']);

/**
 * Every error code a failure carries: its own, its `cause`'s, and its
 * children's. Node's global fetch puts the real error on `cause`, and the
 * happy-eyeballs dialer reports an all-addresses-failed connect as an
 * AggregateError that may carry no top-level code at all, with the reason
 * recorded once per address.
 */
function errorCodes(err) {
  const codes = [err?.code, err?.cause?.code];
  for (const child of err?.errors || []) codes.push(child?.code);
  for (const child of err?.cause?.errors || []) codes.push(child?.code);
  return codes.filter(Boolean);
}

/**
 * Should this upstream failure close the connection for the client to retry,
 * instead of being failed over to the next account?
 *
 * `otherHostAvailable` states whether an untried account would dial a different
 * host, which is what makes a host-scoped failure worth failing over. Exported
 * for its own tests.
 */
export function isTransientUpstreamError(err, { otherHostAvailable = false } = {}) {
  if (!(err instanceof Error)) return false;
  // The account's OWN routing proxy could not be reached. Read before the
  // socket codes, which the failure also carries (on `cause`) and which say
  // the opposite: an ECONNREFUSED is "the same for every account" only when it
  // comes from the host they all dial. From one account's proxy it describes
  // that account alone, the next account leaves by another path, and nothing
  // of the request has been sent, so failing over is both safe and the fix.
  // Closing for the client to retry would hand the retry to the same account.
  if (isRoutingFailure(err)) return false;
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return true;
  const codes = errorCodes(err);
  if (codes.some(c => SOCKET_TRANSIENT.has(c))) return true;
  if (codes.some(c => HOST_TRANSIENT.has(c))) return !otherHostAvailable;
  // Read last, and only once no code has been found. Node's global fetch, which
  // `TEAMCLAUDE_UPSTREAM_GLOBAL_FETCH` selects, reports every failure with this
  // message and the real error on `.cause`; checking it earlier would answer for
  // the whole transport before the codes above were consulted, so a host-scoped
  // failure there would never reach its conditional arm.
  if (typeof err.message === 'string' && err.message.includes('fetch failed')) return true;
  return false;
}

/**
 * Resolve when `res` drains, closes or errors, or `signal` aborts — whichever
 * comes first — removing every listener it added.
 * @param {any} res @param {AbortSignal} signal
 */
function waitForDrain(res, signal) {
  return new Promise((resolve) => {
    const done = () => {
      res.off('drain', done); res.off('close', done); res.off('error', done);
      signal.removeEventListener('abort', done);
      resolve(undefined);
    };
    res.on('drain', done); res.on('close', done); res.on('error', done);
    if (signal.aborted) done(); else signal.addEventListener('abort', done, { once: true });
  });
}

/**
 * The answer for a Claude-only client (failover.claudeOnly) when no Claude seat can serve: a 503
 * overloaded_error, which Claude Code retries with backoff, never the 429 it reads as a usage limit
 * (and never the local stand-in). Retry-After is capped at 30 s so the client keeps asking while a
 * reset or another seat comes back; the message keeps the real wait.
 * @param {any} res @param {any} ctx @param {number} retryAfter @param {string} message
 */
function claudeOnlyUnavailable(res, ctx, retryAfter, message) {
  ctx.status = 503;
  if (res.headersSent) return;
  res.writeHead(503, { 'Content-Type': 'application/json', 'retry-after': String(Math.max(1, Math.min(30, Math.ceil(retryAfter) || 10))) });
  res.end(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: `No Claude seat can serve this client right now (Claude-only: no stand-in). ${message}` } }));
}

/** Whether this request's client is on failover.claudeOnly (named as fable.allow names it). @param {any} ctx */
function claudeOnlyClient(ctx) {
  return !!ctx.failover?.claudeOnly?.includes(ctx.client || '(shared key)');
}

/**
 * Fail over when the WHOLE fleet cannot serve this request (not merely this
 * request's tried set) and the guards in failover.js allow it. `immediate`
 * skips the hysteresis wait: the caller already knows this is not a blip (a
 * long retry-after with nowhere to hop). Returns true when the local model
 * answered (the response is written); false leaves today's handling in place.
 * @param {any} req @param {any} res @param {Buffer} body @param {any} ctx @param {any} accountManager
 * @param {{ immediate: boolean }} opts
 */
async function maybeFailover(req, res, body, ctx, accountManager, { immediate }) {
  if (!ctx.failover?.enabled || !ctx.failoverState || res.headersSent) return false;
  const am = accountManager;
  // A paused account (a long retry-after just landed) is not one that can serve.
  if (am.accounts.some((/** @type {any} */ a) => am._isAvailable(a, ctx.model, ctx.advisorModel) && !am.isPaused?.(a.index))) return false;
  const unservableMs = ctx.failoverState.noteUnservable(Math.max(2 * ctx.failover.afterSeconds * 1000, 60_000));
  const live = am.getStatus().accounts.filter((/** @type {any} */ a) => !a.disabled);
  // Nothing to wait for unless some account is merely throttled (a transient):
  // out of quota, exhausted, capped, rejected or errored all mean a long outage.
  const allQuota = live.length > 0 && live.every((/** @type {any} */ a) => a.unavailable && a.unavailable !== 'throttled');
  let maxTokens;
  try { maxTokens = parseRequestJson(body).max_tokens; } catch { /* not JSON: eligibility refuses it */ }
  const el = failoverEligibility({
    policy: ctx.failover, state: ctx.failoverState, method: req.method, url: req.url, provider: ctx.provider,
    pinned: ctx.pinnedIndex != null, allQuota: allQuota || immediate, unservableMs, bodyBytes: body.length, maxTokens: Number(maxTokens) || 0,
    contentEncoding: /** @type {string|undefined} */ (req.headers['content-encoding']) ?? null,
    client: ctx.client ?? null,
    userAgent: /** @type {string|undefined} */ (req.headers['user-agent']) ?? null,
    // Presence, not value: an empty header is still the marker (xreview round 2).
    claudeCodeSession: /** @type {string|string[]|undefined} */ (req.headers['x-claude-code-session-id']) ?? null,
  });
  if (!el.ok) {
    if (Date.now() - (ctx.failoverState.lastSkipLogAt || 0) > 30_000) {
      ctx.failoverState.lastSkipLogAt = Date.now();
      console.log(`[TeamClaude] No account can serve; failover not used: ${"why" in el ? el.why : ""}`);
    }
    return false;
  }
  return serveFromFailover(req, res, body, ctx);
}

/**
 * Seats that could serve THIS request now: the verdict live_seats counts (unavailableReason == null), over the
 * Claude seats, for this request's model (and advisor model). Asked per request, so a seat that comes back wins the
 * next request. One exception to live_seats: a seat that answered THIS request a rate-limit 429 whose retry-after is
 * past the inline-absorb cap (`notLive`, the request's own record) is not one that can serve it. The 429 path pauses
 * it for at most that cap and never marks it throttled, so selection still offers it and live_seats still counts it:
 * counting it here would answer 429 for up to an hour with the key unused. A short retry-after (a burst limit of a few
 * seconds) is no wall: the seat still counts, and the request takes today's path.
 * @param {any} am @param {string|null|undefined} model @param {string|null|undefined} [advisorModel]
 * @param {Set<any>|null} [notLive]
 */
export function liveSeatsFor(am, model, advisorModel = null, notLive = null, capsAreWalls = false) {
  let live = 0;
  for (const a of am.accounts || []) {
    if (!canServeProvider(a, DEFAULT_PROVIDER)) continue;
    if (notLive?.has(a)) continue;
    const why = am.unavailableReason(a, model || null, advisorModel || null);
    // A seat stopped ONLY by the operator's cap (maxUsage, maxSpend) is a decision not to spend there, not an empty
    // pool: it holds the overflow back unless includeCapped. A capped seat that its own quota (or any other reason)
    // also stops is a wall whatever the cap says, so it is asked again with the cap set aside. An unknown reading
    // still reads available there, so such a seat stays live (no overflow on a guess).
    if (why == null) live++;
    else if (!capsAreWalls && OPERATOR_CAP_REASONS.has(why)
      && am.unavailableReason(a, model || null, advisorModel || null, { ignoreCap: true }) == null) live++;
  }
  return live;
}

/** Configs already warned about (once per loaded config, so a reload that still lacks it warns again). */
const overflowCapWarned = new WeakSet();
/** @param {any} config */
function warnOverflowUncapped(config) {
  if (!config || typeof config !== 'object' || overflowCapWarned.has(config)) return;
  overflowCapWarned.add(config);
  const p = overflowPolicy(config);
  if (p.enabled && p.dailyUsdCap == null) {
    console.error('[TeamClaude] WARNING: API overflow is on and overflow.dailyUsdCap is not set: nothing limits what the overflow key spends in a day');
  }
  if (p.disabledReason) console.error(`[TeamClaude] WARNING: API overflow is OFF: ${safeLine(p.disabledReason, 200)}`);
}

/**
 * API-key overflow (api-overflow.js): when no Claude seat can serve this request (live seats for it = 0), send it
 * to the Anthropic API on the configured key. Returns true when the response was written (the API's answer,
 * success or a 4xx about this request); false leaves today's handling (the stand-in, a hold, the 429) in place.
 * @param {any} req @param {any} res @param {Buffer} body @param {any} ctx @param {any} am
 */
async function maybeApiOverflow(req, res, body, ctx, am) {
  const p = ctx.overflow;
  if (!p?.enabled || res.headersSent || clientGone(res)) return false;
  if ((ctx.provider || DEFAULT_PROVIDER) !== DEFAULT_PROVIDER || ctx.pinnedIndex != null) return false;
  if (!isOverflowPath(req.method, req.url) || !overflowAllowsClient(p, ctx.client) || !overflowAllowsModel(p, ctx.model)) return false;
  // overflow.modelMap: the model to send, or null for no overflow (an unmapped model, and Fable or Mythos always).
  const sendModel = overflowModelFor(p, ctx.model);
  if (sendModel == null) return false;
  if (liveSeatsFor(am, ctx.model, ctx.advisorModel, ctx.longLimited, p.includeCapped) > 0) return false;
  const st = ctx.routeStats;
  if (p.dailyUsdCap != null && st && st.todayApiUsd() >= p.dailyUsdCap) {
    if (st.cappedLoggedDay !== st.day) {
      st.cappedLoggedDay = st.day;
      console.error(`[TeamClaude] API overflow: overflow.dailyUsdCap reached ($${st.todayApiUsd().toFixed(2)} of $${p.dailyUsdCap} today at list price); no overflow until midnight, requests take the usual path`);
    }
    return false;
  }
  const k = readOverflowKey(p.keyFile);
  if ('why' in k) {
    if (st) { st.apiFailed++; st.lastRefusal = k.why; }
    if (!st || st.shouldLog(`refused:${k.why}`)) console.error(`[TeamClaude] API overflow refused: ${safeLine(k.why, 200)}; the request takes the usual path`);
    return false;
  }
  let sendBody = body;
  if (p.modelMap != null && sendModel !== ctx.model) {
    // The body names the alias instead. Only a plain JSON body can be rewritten; anything else takes the usual path.
    let msg = null;
    try { msg = plainJsonBody(body) ? JSON.parse(body.toString('utf8')) : null; } catch { msg = null; }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      if (!st || st.shouldLog('unmappable-body')) console.error('[TeamClaude] API overflow: the request body is not plain JSON, so overflow.modelMap cannot rename its model; the request takes the usual path');
      return false;
    }
    sendBody = Buffer.from(JSON.stringify({ ...msg, model: sendModel }));
    ctx.overflowRewritten = true;
  }
  ctx.overflowSendModel = sendModel;
  return serveFromApi(req, res, sendBody, ctx, k.key);
}

/**
 * Relay one request to the API on the key. Before any header goes to the client, a failure of the key or the API
 * (unreachable, 401/403/429/5xx) returns false, writing nothing. Any other status is relayed as it came, body and
 * all. Once headers are out it always returns true: a stream that fails midway is cut, never answered twice.
 * @param {any} req @param {any} res @param {Buffer} body @param {any} ctx @param {string} key
 */
async function serveFromApi(req, res, body, ctx, key) {
  const st = ctx.routeStats;
  const base = ctx.overflow?.baseUrl ?? null;
  const target = `${ctx.overflowOrigin || base || API_ORIGIN}${req.url}`;
  let r;
  try {
    // redirect: 'error': the key goes to the configured upstream only, never to where a redirect points.
    const decoded = (!!ctx.familyDropEncoding || !!ctx.overflowRewritten) && plainJsonBody(body);
    r = await fetch(target, { method: 'POST', headers: overflowHeaders(req.headers, key, { decoded, bearer: base != null }), body: /** @type {any} */ (body), signal: ctx.signal, redirect: 'error' });
  } catch (err) {
    // The client left while the fetch waited for the API's headers (round 3 B3 of #227): for a plain request that is
    // the whole generation. The body was on its way, so the API may bill it: count it as an API request at the body's
    // size estimate, as a 2xx cut before any usage is (the daily cap reads it), and stop (nobody is left to answer).
    // An abort before the body went out is counted too, erring on the cap's side. An API that refuses or cannot be
    // reached, the client still there, is not counted and the request takes the usual path.
    if (ctx.signal?.aborted) {
      ctx.route = 'api'; ctx.account = '(api overflow)'; ctx.apiBilled = true;
      ctx.onTokens?.({ input_tokens: estimateInputTokens(body?.length ?? 0) });
      if (!st || st.shouldLog('dropped-before-headers')) console.error('[TeamClaude] API overflow: the client left before the API answered; counted at the request body\'s size estimate');
      return true;
    }
    if (st) st.apiFailed++;
    if (!st || st.shouldLog('unreachable')) console.error(`[TeamClaude] API overflow: the API could not be reached (${safeLine(String(/** @type {any} */ (err).cause?.code || /** @type {any} */ (err).cause?.message || /** @type {Error} */ (err).message || 'error'), 80)}); the request takes the usual path`);
    return false;
  }
  // A 400 or 402 may say the key is out of credit, and a gateway's 422 or 429 that its budget is spent: read its
  // (small) body to tell, and relay it as read when it does not.
  /** @type {string|null} */
  let errText = null;
  if (r.status === 400 || r.status === 402 || r.status === 422 || r.status === 429) errText = await readBounded(r, 64 * 1024, ctx.signal || AbortSignal.timeout(30_000)).catch(() => null);
  const failure = overflowFailure(r.status, errText ?? '');
  if (failure || (errText == null && (r.status === 400 || r.status === 402 || r.status === 422 || r.status === 429))) {
    if (errText == null) await r.body?.cancel().catch(() => {});
    const credit = failure?.kind === 'credit';
    if (st) { st.apiFailed++; st.lastRefusal = credit ? `the overflow key is out of credit (the API answered ${r.status})` : `the API answered ${r.status}`; }
    // Status (and the error type) only: an error body can echo the request.
    if (!st || st.shouldLog(`status:${r.status}:${credit}`)) {
      console.error(credit
        ? `[TeamClaude] API overflow: the overflow key is out of credit (the API answered ${r.status}); the request takes the usual path`
        : `[TeamClaude] API overflow: the API answered ${r.status}; the request takes the usual path`);
    }
    return false;
  }
  const contentType = r.headers.get('content-type') || 'application/json';
  const streamed = /text\/event-stream/i.test(contentType);
  /** @type {Record<string, string>} */
  const headers = { 'Content-Type': contentType, [OVERFLOW_HEADER]: 'api', 'Cache-Control': 'no-cache' };
  const rid = r.headers.get('request-id');
  if (rid) headers['request-id'] = rid;
  ctx.route = 'api'; ctx.status = r.status; ctx.account = '(api overflow)';
  const who = ctx.client ? `"${safeLine(ctx.client, 64)}"` : '(shared key)';
  console.log(`[TeamClaude] API OVERFLOW: no Claude seat can serve — sent to the API on the overflow key for ${who} (${safeLine(String(ctx.model || 'model?'), 64)}${ctx.overflowSendModel && ctx.overflowSendModel !== ctx.model ? ` as ${safeLine(String(ctx.overflowSendModel), 64)}` : ''}), answered ${r.status}`);
  res.writeHead(r.status, headers);
  const tap = new UsageTap();
  const decoder = new TextDecoder();
  let whole = '';
  // A 2xx answer is billed upstream however it ends (delivered, dropped by the client, cut midway), so its usage is
  // counted on every one of those paths: what the tap has read so far, and the request body's size estimate for the
  // input when the tap read none (no message_start yet), never 0 (the daily cap reads it). Once per request.
  const settleUsage = () => {
    if (ctx.apiBilled || r.status < 200 || r.status >= 300) return;
    ctx.apiBilled = true;
    const u = tap.usage();
    if (!(u.input_tokens > 0 || u.cache_read_input_tokens > 0 || u.cache_creation_input_tokens > 0)) {
      u.input_tokens = estimateInputTokens(body?.length ?? 0);
    }
    ctx.onTokens?.(u);
  };
  try {
    if (errText != null) {
      tap.takeJson(errText);
      if (!clientGone(res)) res.write(errText);
    } else if (r.body) {
      for await (const chunk of r.body) {
        if (clientGone(res)) { ctx.abandoned = true; break; }
        const text = decoder.decode(chunk, { stream: true });
        if (streamed) tap.pushSse(text); else if (whole.length < 8 * 1024 * 1024) whole += text;
        if (!res.write(chunk)) {
          await waitForDrain(res, ctx.signal || AbortSignal.timeout(600_000));
          if (clientGone(res)) { ctx.abandoned = true; break; }
        }
      }
    }
    const tail = decoder.decode();
    if (streamed) tap.pushSse(tail + '\n'); else tap.takeJson(whole + tail);
    if (!res.writableEnded && !clientGone(res)) res.end();
    if (!ctx.abandoned) ctx.delivered = true;
    settleUsage();
  } catch (err) {
    settleUsage(); // a 2xx cut midway, or dropped by the client (the request signal), was billed too
    ctx.status = 502;
    console.error(`[TeamClaude] API overflow: the stream failed midway (${safeLine(String(/** @type {any} */ (err).cause?.code || /** @type {any} */ (err).cause?.message || /** @type {Error} */ (err).message || 'error'), 80)}); closing the response`);
    res.destroy();
  } finally {
    if (ctx.abandoned) await r.body?.cancel().catch(() => {});
  }
  return true;
}

/**
 * A response body as text, or null past `limit` bytes (the body is cancelled).
 * @param {Response} r @param {number} limit @param {AbortSignal} signal
 */
async function readBounded(r, limit, signal) {
  if (!r.body) return '';
  const decoder = new TextDecoder();
  let text = ''; let bytes = 0;
  for await (const chunk of r.body) {
    if (signal.aborted) throw new Error('timed out reading the local answer');
    bytes += chunk.length;
    if (bytes > limit) { await r.body.cancel().catch(() => {}); return null; }
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

/**
 * Serve one request from the local failover model. Returns false — having
 * written nothing — when the local server cannot be reached or answers with an
 * error, so the caller falls back to today's 429 (a client is better served by
 * "retry later" than by a local model's own error). Once headers are sent it
 * always returns true: a stream that fails midway is cut, never followed by a
 * second response.
 * @param {any} req @param {any} res @param {Buffer} body @param {any} ctx
 */
async function serveFromFailover(req, res, body, ctx) {
  const p = ctx.failover; const st = ctx.failoverState;
  st.inFlight++;   // before any await: eligibility's capacity check stays race-free
  try {
    const signals = [AbortSignal.timeout(p.timeoutSeconds * 1000)];
    if (ctx.signal) signals.push(ctx.signal);
    const signal = AbortSignal.any(signals);
    // The local tokenizer's count where it answers; the byte estimate otherwise.
    const counted = await countLocalTokens(p, body.toString('utf8'), signal);
    const inputTokens = counted ?? estimateInputTokens(body.length) + p.templateTokens;
    if (inputTokens > p.maxPromptTokens) {
      // One line per rejection, with the size, so what is turned away is visible.
      console.log(`[TeamClaude] Failover not used: prompt ~${inputTokens} tokens (${counted != null ? 'local count' : 'byte estimate'}) exceeds failover.maxPromptTokens (${p.maxPromptTokens}); answering 429`);
      return false;
    }
    if (inputTokens > p.contextTokens - MIN_ANSWER_TOKENS) {
      console.log(`[TeamClaude] Failover not used: ~${inputTokens} input tokens (${counted != null ? 'local count' : 'byte estimate'}) leaves no room in the local window (${p.contextTokens})`);
      return false;
    }
    const out = bodyForFailover(body, p.model, p.contextTokens, inputTokens);
    if (!out) return false;
    /** @type {Record<string, string>} */
    const headers = { 'content-type': 'application/json', 'anthropic-version': String(req.headers['anthropic-version'] || '2023-06-01') };
    if (req.headers.accept) headers.accept = String(req.headers.accept);
    if (p.apiKey) { headers['x-api-key'] = p.apiKey; headers.authorization = `Bearer ${p.apiKey}`; }
    let r;
    try {
      // redirect: 'error' — the conversation and the key go to the configured
      // server only, never to wherever a redirect points.
      r = await fetch(`${p.url}/v1/messages`, { method: 'POST', headers, body: /** @type {any} */ (out), signal, redirect: 'error' });
    } catch (err) {
      st.refused++;
      console.error(`[TeamClaude] Failover: the local model could not be reached (${safeLine(String(/** @type {any} */ (err).cause?.code || /** @type {any} */ (err).cause?.message || /** @type {Error} */ (err).message || 'error'), 80)})`);
      return false;
    }
    if (!r.ok) {
      await r.body?.cancel().catch(() => {});
      st.refused++;
      // Status only: the local server's error text can echo the request.
      console.error(`[TeamClaude] Failover: the local model answered ${r.status}; answering 429 instead`);
      return false;
    }
    const contentType = r.headers.get('content-type') || 'application/json';
    const streamed = /text\/event-stream/i.test(contentType);
    // A whole (non-SSE) answer is read and checked BEFORE any header goes out:
    // one that is not a usable message becomes the usual 429, so nothing
    // without the warning ever reaches the client.
    let whole = null;
    if (!streamed) {
      const text = await readBounded(r, FAILOVER_JSON_LIMIT, signal).catch(() => null);
      whole = text == null ? null : rewriteFailoverJson(p.model, text);
      // Recorded either way, as the stream path does: the fail-back repair keys
      // on the ids the local model wrote, whatever reached the client.
      if (text != null) st.noteLocalToolIds(text);
      if (whole == null) {
        st.refused++;
        console.error(`[TeamClaude] Failover: the local model's answer was not a usable message (${safeLine(contentType, 60)}); answering 429 instead`);
        return false;
      }
    }
    st.served++; st.lastAt = Date.now(); st.lastClient = ctx.client ?? null;
    st.noteServedSession(ctx.sessionId);
    ctx.status = 200; ctx.account = `(failover: ${p.model})`; ctx.model = p.model;
    const who = ctx.client ? `"${safeLine(ctx.client, 64)}"` : '(shared key)';
    console.log(`[TeamClaude] FAILOVER: no Claude account can serve — served by local model "${safeLine(p.model, 64)}" for ${who}${ctx.families?.fable?.allowedClient ? ' (a Fable-allowed client: JP\'s own session is on the local model)' : ''}`);
    res.writeHead(200, {
      // A whole answer was rebuilt as JSON here, whatever the local server called it.
      'Content-Type': whole != null ? 'application/json' : contentType,
      'x-teamclaude-failover': `local/${p.model}`,
      'Cache-Control': 'no-cache',
    });
    if (whole != null) {
      res.end(whole);
      ctx.delivered = true;
      return true;
    }
    // Every streamed stand-in answer says what it is before anything else (see
    // createFailoverRewriter): the warning block, the relabelled model, and no
    // tool call the client could run.
    const rewriter = createFailoverRewriter(p.model);
    // The local model's tool_use ids, recorded so a later fail-back repair acts
    // only on turns it really wrote (it gets no tools now, and a call it makes
    // anyway reaches the client as text; kept for older conversations).
    // Bounded; decoding is per chunk.
    const decoder = new TextDecoder();
    let seen = '';
    try {
      if (r.body) {
        for await (const chunk of r.body) {
          if (clientGone(res)) { ctx.abandoned = true; break; }
          const text = decoder.decode(chunk, { stream: true });
          if (seen.length < 8 * 1024 * 1024) seen += text;
          const out = rewriter.push(text);
          // Backpressure: a slow client must not make this buffer the whole
          // answer — and a client that stops reading must not hold the slot
          // past the timeout.
          if (out && !res.write(out)) {
            await waitForDrain(res, signal);
            if (signal.aborted) throw new Error('the client stopped reading until the timeout');
          }
        }
      }
      const tail = rewriter.push(decoder.decode()) + rewriter.end();
      if (tail && !clientGone(res)) res.write(tail);
      st.noteLocalToolIds(seen);
      if (!res.writableEnded && !clientGone(res)) res.end();
      if (!ctx.abandoned) ctx.delivered = true;   // a served session, not a starved one
    } catch (err) {
      // Headers are out: cut the response rather than write a second one.
      ctx.status = 502;
      console.error(`[TeamClaude] Failover: the local stream failed midway (${safeLine(String(/** @type {any} */ (err).cause?.code || /** @type {any} */ (err).cause?.message || /** @type {Error} */ (err).message || 'error'), 80)}); closing the response`);
      res.destroy();
    } finally {
      if (ctx.abandoned) await r.body?.cancel().catch(() => {});
    }
    return true;
  } finally {
    st.inFlight--;
  }
}

/**
 * The accounts this request could ever have landed on, disabled ones included.
 *
 * Both halves of the exhaustion answer — how many accounts ran out, and how long
 * until one of them is back — used to be read off the whole fleet. On a mixed
 * fleet that is the wrong pool twice over: a Codex request has no claim on the
 * Anthropic subscriptions beside it, so neither their capacity nor their reset
 * windows say anything about why it was refused.
 *
 * Eligibility here is only the two gates a request cannot argue with, the ones
 * that hold however rotation goes: the provider partition (a Claude Max token
 * and a ChatGPT token are each issued to one app and cannot be spent by the
 * other) and the route/ownership rule that decides which accounts a model id may
 * use at all. Everything else selection weighs — quota, throttles, priority,
 * session affinity — is a reason an eligible account is unavailable RIGHT NOW,
 * which is the very thing the caller is measuring; folding those in would leave
 * an empty set and nothing to measure.
 *
 * Disabled accounts stay in, because the message counts them separately: they
 * are the aside that says the fleet is smaller than the config looks.
 *
 * @param {import('./account-manager.js').AccountManager} accountManager
 * @param {string|null|undefined} model
 * @param {string|undefined} provider
 * @returns {Record<string, any>[]}
 */
export function candidateAccounts(accountManager, model, provider) {
  return (accountManager.accounts || []).filter(a =>
    canServeProvider(a, provider || DEFAULT_PROVIDER) && accountManager._routeAllows(a, model));
}

/**
 * A wait in seconds, written the way a person would say it.
 *
 * The retry-after is now the real window, which can be days, and "resets in
 * 259200s" makes the operator do the division before they learn whether to get
 * a coffee or go home. Short waits stay in seconds, since that is the unit the
 * header beside the message carries and the two are easy to match up by eye.
 * Everything longer is rounded UP to the unit shown, so the text never promises
 * capacity sooner than the header does.
 *
 * Not `formatDuration` from status-renderer.js: that one is private to the
 * status view, packs its units together ("2d3h") for a narrow column, and
 * leaves seconds at one minute. This is a sentence, not a column.
 *
 * @param {number} seconds
 * @returns {string}
 */
export function formatWait(seconds) {
  if (seconds < 120) return `${seconds}s`;
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 24 * 60) {
    const rest = minutes % 60;
    const hours = Math.floor(minutes / 60);
    return rest ? `${hours}h ${rest}m` : `${hours}h`;
  }
  // Past a day the minutes are noise, so they are folded up into the hour.
  const hours = Math.ceil(minutes / 60);
  const rest = hours % 24;
  const days = Math.floor(hours / 24);
  return rest ? `${days}d ${rest}h` : `${days}d`;
}

// How many credential-dead accounts the synthetic 429 names before it says
// "and N more". The sentence is read in a client's one-line error, not a report.
const EXHAUSTED_MESSAGE_MAX_NAMES = 3;

/**
 * The message behind the synthetic 429, when no account can serve the request.
 *
 * The old wording — `All N accounts exhausted. Retry in 60s.` — was wrong in
 * three ways at once, and each one pushed the operator somewhere unhelpful
 * (#168):
 *
 *   - N counted every configured account, including ones the operator had
 *     disabled. An account deliberately out of rotation is not capacity that
 *     ran out.
 *   - it never named the model, so a family-specific refusal (Fable spent,
 *     Opus fine) read as the whole proxy being out of capacity.
 *   - "exhausted" reads terminal while "retry in 60s" reads transient, so the
 *     operator retried by hand instead of looking at what was actually blocked.
 *
 * Counts only the accounts that were candidates, names the model when the
 * request carried one, and says plainly that the wait is until a window resets.
 *
 * "Candidates" was the word but not the behaviour: the count went on filtering
 * the whole fleet by `disabled` alone, so a Codex request with three accounts to
 * its name reported all twelve as being at their quota — nine of them Anthropic
 * accounts it could never have used, and an operator reading that goes looking
 * for a fleet-wide outage. The set now arrives from the caller, already narrowed
 * (`candidateAccounts`), and is the same set the retry-after beside it was
 * measured from, so the number and the wait cannot disagree about who was even
 * asked.
 *
 * That wording was then wrong a different way (#407). One account at a real
 * family quota, another with headroom but in `error` — typically
 * `invalid_grant`, after a Claude Code `/login` elsewhere rotated the refresh
 * token — and the proxy rightly skips both, yet the client read "all 2 accounts
 * are at their quota or rate limit". The TUI went on showing the errored
 * account's quota bars with room in them, so the operator waited out a reset
 * that was never going to help, when the fix was `teamclaude login`.
 *
 * Blockers are told apart by the next step they call for, and there are three:
 * log in again, fix the account's routing proxy, or wait. A dead credential is read off `status === 'error'`
 * directly rather than through `unavailableReason`, for two reasons. It is
 * exactly the test `computeRetryAfter` uses to leave an account's clocks out of
 * the wait, so the accounts named here and the accounts the wait ignores are
 * one set by construction. And `unavailableReason` reports a budget cap or an
 * entitlement cooldown ahead of `error`, which would file a dead token under
 * "wait for the reset" whenever the two coincide. Everything that is not a dead
 * credential — quota, throttle, upstream rejection, a cap, and an OAuth
 * entitlement denial, which is an org-policy 403 on a timed cooldown and not
 * something a new login repairs — stays in the quota/rate-limit group.
 *
 * An account inside its routing cooldown (its own proxy could not be reached)
 * is the third: no quota is resetting, so "Quota resets in 28s" over a proxy
 * that is down would send the operator to the wrong screen.
 *
 * @param {Record<string, any>[]} candidates
 * @param {string|null|undefined} model
 * @param {number} retryAfter
 * @returns {string}
 */
export function exhaustedMessage(candidates, model, retryAfter) {
  const eligible = candidates.filter(a => !a.disabled);
  const disabled = candidates.length - eligible.length;

  const scope = model ? ` for ${model}` : '';
  // No eligible account is not exhaustion. Nothing is going to reset, so a wait
  // is the wrong advice and "all 0 accounts are at their quota" is the wrong
  // sentence: either the operator disabled the ones that qualify, or none
  // qualifies at all — a route's account list crossed with the provider
  // partition, which leaves a route that looks healthy in `teamclaude status`
  // and can serve nothing.
  if (!eligible.length) {
    return disabled
      ? `No account can serve this request${scope}: every account eligible for it is disabled (${disabled}).`
      : `No account can serve this request${scope}: no configured account is eligible for it — check the model's route and which provider its accounts belong to.`;
  }
  const aside = disabled ? ` (${disabled} more disabled)` : '';
  const when = retryAfter > 0
    ? ` Quota resets in ${formatWait(retryAfter)}.`
    : ' Retry shortly.';

  const dead = eligible.filter(a => a.status === 'error');
  // An account on hold is in error too, but a re-login does not bring it back (W3c, ef77a3c).
  const held = dead.filter(a => a.hold);
  const relogin = dead.filter(a => !a.hold);
  const now = Date.now();
  const unreachable = eligible.filter(a => a.status !== 'error' && a.routingFailedUntil > now);
  if (!dead.length && !unreachable.length) {
    const pool = eligible.length === 1 ? '1 account' : `${eligible.length} accounts`;
    return `No account can serve this request${scope}: all ${pool}${aside} are at their quota or rate limit.${when}`;
  }

  // Named, because "one of your accounts" sends the operator off to the status
  // view to learn which. Capped, because this text lands in a client's error
  // line and a fleet that lost every token at once would fill it. Sanitised,
  // because an account name comes out of an OAuth payload and is not ours.
  const named = (/** @type {Record<string, any>[]} */ list) => {
    const shown = list.slice(0, EXHAUSTED_MESSAGE_MAX_NAMES).map(a => `"${safeLine(a.name, 64)}"`).join(', ');
    const unnamed = Math.max(0, list.length - EXHAUSTED_MESSAGE_MAX_NAMES);
    return `${list.length === 1 ? 'account' : 'accounts'} ${shown}${unnamed ? ` and ${unnamed} more` : ''}`;
  };
  const blockers = [];
  if (relogin.length) blockers.push(`${named(relogin)} ${relogin.length === 1 ? 'needs' : 'need'} re-login (run: teamclaude login)`);
  if (held.length) blockers.push(`${named(held)} ${held.length === 1 ? 'is' : 'are'} on hold upstream (see: teamclaude status)`);
  if (unreachable.length) {
    blockers.push(`${named(unreachable)} cannot reach ${unreachable.length === 1 ? 'its' : 'their'} routing proxy (see: teamclaude routing <name>)`);
  }

  // Every account that could take this request is blocked by something a wait
  // does not fix. No reset clause: no window is being waited on, and the
  // retry-after the caller worked out is only the interval it falls back to.
  const waiting = eligible.length - dead.length - unreachable.length;
  if (!waiting) {
    return `No account can serve this request${scope}: ${blockers.join('; ')}, and no other account is eligible for it.${aside}`;
  }

  const rest = waiting === 1
    ? '1 account is at its quota or rate limit'
    : `${waiting} accounts are at their quota or rate limit`;
  return `No account can serve this request${scope}: ${blockers.join('; ')}; ${rest}.${when}${aside}`;
}

/**
 * The machine-readable half of the all-exhausted refusal, read beside
 * `exhaustedMessage`. Both the refusal and an upstream rate limit reach the
 * client as `rate_limit_error`, so `error_code` is how a client tells them
 * apart without parsing the sentence.
 *
 * - No account is eligible at all (the branch `exhaustedMessage` words as "No
 *   account can serve"): `no_eligible_account`, a configuration problem, with
 *   `resets_at` null.
 * - Otherwise `pool_exhausted`. `resets_at` is the real reset clock behind the
 *   retry-after, as `retryWait` reports it, and null when that wait is the
 *   untimed fallback (a dead credential, an untimed block): no reset is known,
 *   and naming the fallback would send a reader to a reset that does not exist.
 *
 * @param {Record<string, any>[]} candidates
 * @param {number} retryAfter
 * @param {number|null} resetAt absolute epoch ms of the real reset, or null
 * @returns {{ error_code: string, retry_after_seconds: number, resets_at: string | null }}
 */
export function exhaustedDetails(candidates, retryAfter, resetAt) {
  if (!candidates.some(a => !a.disabled)) {
    return { error_code: 'no_eligible_account', retry_after_seconds: retryAfter, resets_at: null };
  }
  return {
    error_code: 'pool_exhausted',
    retry_after_seconds: retryAfter,
    resets_at: resetAt == null ? null : isoOrNull(resetAt),
  };
}

// ── A refusal reported inside a 200 stream ───────────────────────────────────
//
// Every failover in forwardRequest keys on the upstream status, and the
// Responses API does not always use one: it answers 200, opens the SSE stream,
// and then reports "the selected model is at capacity" as an event in the body
// before any output. Measured on a five-account Codex pool, that was every
// refusal the pool saw — 937 × 200 and not one status-shaped failure — so the
// proxy relayed each one as an answer, on an account that may have been the
// only one refusing. The head of the stream is therefore read BEFORE its
// headers go out to the client: nothing has been written at that point, so the
// request is still retryable.

// The lifecycle events a Responses stream emits before it has committed to any
// output. While only these have been seen the stream is undecided and the peek
// keeps reading; the first event that is not one of them decides it.
//
// `response.metadata` is one of them: the ChatGPT backend sends it (moderation
// metadata, no output) between `response.in_progress` and the refusal, so a
// peek that let it decide released every refused stream as an answer and the
// hop never ran. On a stream that answers it arrives after the first delta,
// which has decided the peek by then.
const SSE_UNCOMMITTED_EVENTS = new Set(['response.created', 'response.queued', 'response.in_progress', 'response.metadata']);

/**
 * The failure codes that name the provider or the account rather than the
 * request. A stream whose first decisive event is a `response.failed` or
 * `error` carrying one of these takes one hop to a sibling. Any other code
 * (`invalid_prompt`, `invalid_request`, a content filter, ...) would be refused
 * identically by every account, so it is relayed and no sibling is spent.
 *
 * - `server_is_overloaded` — the Responses API's "selected model is at
 *   capacity", the case this exists for.
 * - `server_error` — the Responses API's own 5xx, reported in-band.
 * - `rate_limit_exceeded` — a throttle that arrived after the 200.
 * - `overloaded_error` — Anthropic's `error.type` for a 529 reported inside a
 *   stream that had already opened.
 */
export const STREAM_FAILURE_CODES = new Set(['server_is_overloaded', 'server_error', 'rate_limit_exceeded', 'overloaded_error']);

// The in-band failures that would have been a 5xx or a 429 as a status - the
// provider's, not the request's - so a stream that reports one delivered
// nothing (see the relay). Wider than the hop set above, which decides routing
// and stays as it is: Anthropic also reports `api_error` (500),
// `timeout_error` (504) and `rate_limit_error` (429) inside a stream that has
// opened.
const PROVIDER_FAILURE_CODES = new Set([...STREAM_FAILURE_CODES, 'api_error', 'timeout_error', 'rate_limit_error']);

// How much of a stream the peek may hold before releasing it undecided. The
// Codex lifecycle envelopes echo the whole request back, instructions included,
// so `response.created` alone can run to tens of KiB.
const DEFAULT_STREAM_PEEK_BUDGET_BYTES = 256 * 1024;
// How long the peek may hold the headers back. A slow first token is not a
// failure, and a stream that says nothing is released rather than waited on.
const DEFAULT_STREAM_PEEK_HOLD_MS = 10_000;

/**
 * The peek's two bounds. Read per call like the body idle timeout, so a test
 * can shrink them through TEAMCLAUDE_STREAM_PEEK_BUDGET_BYTES and
 * TEAMCLAUDE_STREAM_PEEK_HOLD_MS without reloading the module. Unset, empty or
 * non-positive means the default.
 * @returns {{ budgetBytes: number, holdMs: number }}
 */
export function resolveStreamPeekBounds() {
  const budget = Number(envVar('STREAM_PEEK_BUDGET_BYTES'));
  const hold = Number(envVar('STREAM_PEEK_HOLD_MS'));
  return {
    budgetBytes: budget > 0 ? budget : DEFAULT_STREAM_PEEK_BUDGET_BYTES,
    holdMs: hold > 0 ? hold : DEFAULT_STREAM_PEEK_HOLD_MS,
  };
}

// What the wall clock resolves to when it beats a read.
const STREAM_PEEK_TIMED_OUT = Symbol('stream peek timed out');

/**
 * The failure code a stream event reports, or null when it reports none.
 *
 * Three spellings: `response.failed` carries it under `response.error.code`;
 * the Responses API's `error` event carries it at the top level (`code`), or
 * nested under `error.code` on some backends; an Anthropic `error` event names
 * it by `error.type`.
 * @param {any} data
 * @returns {string|null}
 */
function streamFailureCode(data) {
  const code = data.response?.error?.code ?? data.error?.code ?? data.code ?? data.error?.type;
  return typeof code === 'string' ? code : null;
}

/**
 * @typedef {object} PeekedStream
 * @property {string|null} failureCode the code that decided a hop, or null to release
 * @property {ReadableStream<Uint8Array>} body the bytes already read, then the rest of the same stream
 * @property {() => Promise<void>} cancel drop the stream without relaying it
 */

/**
 * Read the head of an SSE body before its headers reach the client and say
 * whether it reports its own failure.
 *
 * Reads until the first event that is not a lifecycle envelope, or until
 * `budgetBytes` are held or `holdMs` has passed, whichever comes first. The
 * verdict is the failure code when that event is a `response.failed` or
 * `error` naming one of STREAM_FAILURE_CODES, and null for everything else: a
 * delta (output is committed, and there is no retry behind committed output),
 * a request-fault error, an Anthropic `message_start`, a stream that ended,
 * either bound, a read error. Order decides this, not presence.
 *
 * Events are found by the same line scanner the usage parser uses and judged
 * on the parsed event's `type` alone: the lifecycle envelopes echo the whole
 * request back, so text inside `instructions` must never be able to look like
 * an event.
 *
 * The returned body replays what was read and then continues the same stream,
 * so a released peek costs the client nothing. A read the wall clock abandoned
 * is still pending on the reader, and the chunk it resolves with is real: the
 * replay awaits it before reading again rather than dropping it.
 *
 * @param {ReadableStream<Uint8Array>} stream
 * @param {{ budgetBytes?: number, holdMs?: number }} [bounds] defaults from resolveStreamPeekBounds
 * @returns {Promise<PeekedStream>}
 */
export async function peekStreamFailure(stream, bounds = {}) {
  const defaults = resolveStreamPeekBounds();
  const budgetBytes = bounds.budgetBytes ?? defaults.budgetBytes;
  const holdMs = bounds.holdMs ?? defaults.holdMs;
  const reader = stream.getReader();
  /** @type {Uint8Array[]} */
  const chunks = [];
  /** @type {Promise<ReadableStreamReadResult<Uint8Array>>|null} */
  let pending = null;
  let ended = false;
  let held = 0;
  // Mutated by the scanner's callback below, so an object rather than a
  // reassigned binding: the checker cannot see a closure's assignments.
  /** @type {{ decided: boolean, failureCode: string|null }} */
  const verdict = { decided: false, failureCode: null };
  const decoder = new TextDecoder();
  const scanner = createSseLineScanner((/** @type {string} */ line) => {
    if (verdict.decided) return;
    const payload = sseDataPayload(line);
    if (payload == null) return;
    /** @type {any} */
    let data;
    try { data = JSON.parse(payload); } catch { verdict.decided = true; return; }
    const type = typeof data?.type === 'string' ? data.type : '';
    if (SSE_UNCOMMITTED_EVENTS.has(type)) return;
    const code = type === 'response.failed' || type === 'error' ? streamFailureCode(data) : null;
    verdict.decided = true;
    verdict.failureCode = code && STREAM_FAILURE_CODES.has(code) ? code : null;
  });

  const deadline = Date.now() + holdMs;
  try {
    while (!verdict.decided && !ended && held < budgetBytes) {
      const left = deadline - Date.now();
      if (left <= 0) break;
      const read = pending ?? reader.read();
      // Kept if the clock wins below, for the replay to consume first. Its
      // rejection is observed there — or nowhere, once the peek is cancelled.
      read.catch(() => {});
      pending = read;
      /** @type {ReturnType<typeof setTimeout>|undefined} */
      let timer;
      const clock = new Promise((resolve) => { timer = setTimeout(() => resolve(STREAM_PEEK_TIMED_OUT), left); });
      const next = await Promise.race([read, clock]).finally(() => clearTimeout(timer));
      if (next === STREAM_PEEK_TIMED_OUT) break;
      pending = null;
      if (next.done) { ended = true; break; }
      chunks.push(next.value);
      held += next.value.byteLength;
      scanner.push(decoder.decode(next.value, { stream: true }));
    }
  } catch {
    // A read that failed mid-peek: release. The replay's next read reports the
    // same failure to streamResponse, which handles it as it always has.
    pending = null;
  }

  return {
    failureCode: verdict.failureCode,
    body: new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        if (ended) controller.close();
      },
      async pull(controller) {
        const read = pending ?? reader.read();
        pending = null;
        const { done, value } = await read;
        if (done) controller.close();
        else controller.enqueue(value);
      },
      cancel(reason) { return reader.cancel(reason); },
    }),
    cancel: () => reader.cancel().catch(() => {}),
  };
}

/**
 * Whether a re-login is what brings an account back: it still holds the
 * refresh token the token endpoint refused (the dead-token guard in
 * AccountManager.ensureTokenFresh). A failed renewal's status alone does not
 * say so, since a 400, 401 or 403 that was not the endpoint's own refusal
 * leaves the token in place (oauth.js isRefreshRejection; upstream 38fa86d).
 * Nor does it bring back an account on hold (account-refusal.js; ef77a3c, W3c),
 * whatever became of its token.
 * @param {Record<string, any>|undefined} account
 */
function fixedByReLogin(account) {
  return !account?.hold && !!account?._deadRefreshToken && account._deadRefreshToken === account.refreshToken;
}

/**
 * The advice for an account a re-login brings back: its own login command, as
 * status names it (errorReason.remedy, `teamclaude login --codex` for a Codex
 * account), else `teamclaude login`.
 * @param {Record<string, any>} account
 */
function reLoginAdvice(account) {
  return `Re-add it with: ${account.errorReason?.remedy || 'teamclaude login'}`;
}

/**
 * Why each refused account failed, for the client. An account whose last token
 * refresh failed (and none has succeeded since) was refused because its token
 * could not be renewed, and that reason is named — the coordinator's (the store's
 * lock denied) or the token endpoint's (a 429). A re-login does not touch either,
 * so it is advised only when the endpoint rejected the refresh token itself, and
 * for a refusal with no failed renewal behind it, with the status upstream
 * actually answered. Each account is described by its own record
 * (recordRefusal), never by the first account of its name.
 * @param {Set<Record<string, any>>} refused  the refused accounts
 * @param {Map<Record<string, any>, number>|undefined} statuses  the status each one got
 * @param {Map<Record<string, any>, string|null>|undefined} holds  the
 *   identity-verification portal each held account pointed at
 */
function refusalMessage(refused, statuses, holds) {
  const parts = [...refused].map((account) => {
    const name = account.name;
    // A verification hold is neither a dead credential nor a quota window: the
    // token is valid, so "re-add it" sends the operator the wrong way, and the
    // portal link is the only actionable thing upstream tells us.
    if (holds?.has(account)) {
      const url = holds.get(account);
      return `upstream requires identity verification for account "${name}", whose credential itself is valid, so re-adding it will not help${url ? ` — complete it at ${url}` : ''}`;
    }
    // On hold upstream: its words and the appeal link say what to do (W3c).
    if (account.hold) return `upstream has put account "${name}" on hold: ${safeLine(account.hold.detail, 200)}`;
    const failure = account._lastRefreshFailure;
    // A refresh token the endpoint rejected IS fixed by a re-login; say so then.
    if (failure) return `the token of "${name}" could not be renewed: ${failure.reason}${fixedByReLogin(account) ? `. ${reLoginAdvice(account)}` : ''}`;
    return `upstream refused the credential for account "${name}" (${statuses?.get(account) ?? 403}). Check the account, then re-add it with: teamclaude login`;
  });
  // Two accounts of one name with the same story are told once.
  const text = [...new Set(parts)].join('; ');
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

/**
 * The answer to a pin whose account has been removed while the request waited:
 * the one the listener gives a pin that names no account (ctx.unknownPin, the
 * 404 of the pin's form). Waiting brings the account back no more than it does
 * there, and no other account may serve the pin. (Upstream 51eeb84.)
 * @param {import('node:http').ServerResponse} res
 * @param {Record<string, any>} ctx
 */
function respondPinGone(res, ctx) {
  ctx.status = 404;
  ctx.account = `(unknown pin: "${ctx.unknownPin.label}")`;
  if (clientGone(res)) { ctx.abandoned = true; return; }
  if (res.headersSent) return;
  ctx.delivered = true;   // an answer, as the listener's own 404 is
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: ctx.unknownPin.message } }));
}

/**
 * The answer when the accounts a request reached all held an expired token that
 * could not be renewed. 503 with a short Retry-After: the renewal may go through
 * on the next request (the lock freed, the token endpoint back). Never a 401 or
 * a 403 — the client's own credential is fine.
 * @param {import('node:http').ServerResponse} res
 * @param {Record<string, any>} ctx
 */
function respondUnrenewed(res, ctx) {
  const names = [...ctx.unrenewed].map((/** @type {string} */ n) => `"${safeLine(n, 64)}"`).join(', ');
  // The accounts themselves (recordRefusal), not the first account of a name.
  /** @type {Record<string, any>[]} */
  const accounts = [...(ctx.unrenewedAccounts ?? [])];
  // Each renewal's own failure, as refusalMessage names it: the store's lock
  // denied, or the token endpoint's answer.
  const failures = accounts.map((a) => a._lastRefreshFailure).filter(Boolean);
  const reasons = failures.map(f => f.reason);
  // A refresh token the endpoint refused IS fixed by a re-login; say so then,
  // and only then (a firewall's 403 keeps the token: upstream 38fa86d).
  const dead = accounts.find(fixedByReLogin);
  const relogin = dead ? ` ${reLoginAdvice(dead)}` : '';
  ctx.status = 503;
  ctx.account = `(${[...ctx.unrenewed].join(', ')} not renewed)`;
  if (!res.headersSent) {
    res.writeHead(503, { 'Content-Type': 'application/json', 'retry-after': '30' });
    res.end(JSON.stringify({
      type: 'error',
      error: { type: 'overloaded_error', message: `No account served this request: the token of ${names} has expired and could not be renewed${reasons.length ? ` (${reasons.join('; ')})` : ''}.${relogin || ' Retry shortly.'}` },
    }));
  }
}


/**
 * Serve an allowed client's family request as that family's fallback model,
 * once per family per request: on 529 (`capacity`, only when the family's
 * fallbackOnCapacity is on) or when the last account that could serve it
 * refused the family (`refused`). Families in policy order, so a Mythos
 * fallback to Fable is still judged by Fable on the next attempt. Returns true
 * when it took over the request.
 * @param {any} req @param {any} res @param {Buffer} body @param {any} accountManager @param {string} upstream
 * @param {number} retryCount @param {any} hooks @param {any} reqId @param {any} ctx @param {string|null} logDir
 * @param {any} sx @param {any} route @param {any} account @param {any} upstreamRes
 * @param {'capacity'|'refused'} kind @param {string|null} [onlyFamily] the refused family, for `refused`
 */
async function familyFallback(req, res, body, accountManager, upstream, retryCount, hooks, reqId, ctx, logDir, sx, route, account, upstreamRes, kind, onlyFamily = null) {
  const am = /** @type {any} */ (accountManager);
  for (const def of FAMILIES) {
    if (onlyFamily && def.name !== onlyFamily) continue;
    const st = ctx.families?.[def.name];
    if (!st || !st.policy.enabled || !st.allowedClient || st.fellBack) continue;
    // capacityFallback is set up front only for an allowed client whose body
    // asks for this family (decoded, so a gzip body counts too).
    let target = kind === 'capacity' ? st.capacityFallback : st.policy.model;
    if (!target) continue;
    // The fallback may land in a LATER family (Mythos → Fable): apply that
    // family's own rules now — a client it does not allow, or a family no
    // account can serve, goes straight on to that family's fallback — and arm
    // its 529 fallback, which its up-front pass never saw a reason to set.
    for (const later of FAMILIES.slice(FAMILIES.indexOf(def) + 1)) {
      const ls = ctx.families?.[later.name];
      if (!ls?.policy.enabled || !isFamilyModel(later.name, target)) continue;
      if (!ls.allowedClient || !am.accounts.some((/** @type {any} */ a) => am._isAvailable(a, target, null))) {
        ls.forbidden = ls.policy.model;
        target = ls.policy.model;
      } else if (ls.policy.fallbackOnCapacity) {
        ls.capacityFallback = ls.policy.model;
      }
    }
    if (!am.accounts.some((/** @type {any} */ a) => am._isAvailable(a, target, null))) continue;
    const out = rewriteFamilyBody(def.name, body, target, ctx.familyDropEncoding ? null : req.headers['content-encoding'], ctx.familyCap, req.headers['content-type']);
    if (!out.changed || out.refuse) continue;
    if (out.dropEncoding) ctx.familyDropEncoding = true;
    await upstreamRes?.body?.cancel();
    // An account that refused only the family can serve the fallback model.
    for (const a of ctx.familyRefusedTried ?? []) ctx.tried.delete(a);
    const from = String(out.found ?? ctx.model);
    st.fellBack = true;
    st.forbidden = target;   // and it stays the fallback on every later attempt
    if (isFamilyModel(def.name, ctx.model)) ctx.model = target;
    if (isFamilyModel(def.name, ctx.advisorModel)) ctx.advisorModel = target;
    const why = kind === 'capacity' ? `${def.label} at capacity (529)` : `${def.label} refused by every account that could serve it`;
    st.stats.record('fallback', { client: ctx.client ?? null, from, to: target, reason: why });
    const tail = kind === 'capacity' ? `upstream 529 on "${account.name}"` : why;
    console.log(`[TeamClaude] ${def.label} fallback: ${safeLine(from, 64)} → ${safeLine(target, 64)} for ${ctx.client ? `"${safeLine(ctx.client, 64)}"` : '(shared key)'} — ${tail}`);
    if (clientGone(res)) { ctx.abandoned = true; return true; }
    await forwardRequest(req, res, out.body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, route);
    return true;
  }
  return false;
}

/**
 * A GET the pooled token was not scoped for, sent once on the client's own
 * credential (the scope branch of forwardRequest). It takes the forward path's
 * transport, not relayStream's: the admission gate, the fleet upstream proxy,
 * this attempt's sx route and the default headers deadline all apply, since
 * this is an ordinary request and not a Remote Control long-poll. The body is
 * buffered the way the forward path buffers a non-streaming answer.
 * @param {any} req
 * @param {any} res
 * @param {string} upstream
 * @param {any} sx
 * @param {boolean} route
 * @param {Record<string, any>} ctx
 */
async function relayOnClientCredential(req, res, upstream, sx, route, ctx) {
  try {
    const target = upgradeTarget(upstream, req.url);
    if (!target) { ctx.status = 400; refuseOffOrigin(req, res); return; }
    // One more upstream send of this request, counted like every other (f3babcc).
    ctx.attempt = (ctx.attempt || 0) + 1;
    // And, like every other send, no error type from an earlier one (W3e r1 #5).
    ctx.errorType = null;
    const upstreamRes = await upstreamFetch(target.href, {
      method: 'GET',
      headers: clientCredentialHeaders(req.headers, ctx.stripHeaders, ctx.proxyConfig),
      signal: ctx.signal,
      redirect: 'manual',
    }, sx, route);
    /** @type {Record<string, string>} */
    const responseHeaders = {};
    for (const [key, value] of upstreamRes.headers.entries()) {
      if (CONNECTION_SPECIFIC_HEADERS.has(key) || key === 'content-encoding' || key === 'content-length') continue;
      // The listener already set this request's correlation id; upstream's must not replace it.
      if (key === CORRELATION_HEADER) continue;
      if (ctx.stripOverage === true && isOverageHeader(key)) continue;
      responseHeaders[key] = value;
    }
    const buf = await readResponseBytes(upstreamRes, undefined, { method: req.method, idleMs: resolveBodyIdleTimeout() });   // bounded (scan F7) and timed (607ecd2)
    ctx.status = upstreamRes.status;
    // This branch also relays a whole buffered body, so it names the error type
    // the same way (W3e xreview r2 #1); `buf` is only read.
    noteErrorType(ctx, upstreamRes.status, buf, upstreamRes.headers.get('content-type'));
    res.writeHead(upstreamRes.status, responseHeaders);
    res.end(buf);
  } catch (err) {
    const code = /** @type {{ code?: string }|null} */ (err)?.code;
    if (code === 'TEAMCLAUDE_CLIENT_GONE') { ctx.abandoned = true; ctx.status = 499; return; }
    const overloaded = code === 'TEAMCLAUDE_UPSTREAM_OVERLOADED';
    console.error(`[TeamClaude] Client-credential relay error: ${describeConnectError(err)}${ofClient(ctx.client)}`);
    ctx.status = overloaded ? 503 : 502;
    if (!res.headersSent && !clientGone(res)) {
      res.writeHead(ctx.status, overloaded
        ? { 'Content-Type': 'application/json', 'Retry-After': '1' }
        : { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(overloaded
        ? { type: 'error', error: { type: 'overloaded_error', message: 'Proxy upstream queue is full; retry shortly.' } }
        : { type: 'error', error: { type: 'proxy_error', message: 'Upstream unreachable' } }));
    }
  }
}

// The order in which responses' headers came back, per account (W3x xreview r3
// #1). An inspected 429 stores its quota only after its body is read, so a
// response whose headers came back LATER on the same account can store first;
// the inspected one must not then put its older verdict over that newer one.
// Each response takes a number when its headers arrive (observeQuotaHeaders);
// a store commits only when no response observed after it has stored
// (commitQuota). Keyed by the account object itself, not its index (W3x
// xreview r4 #2): removing an account renumbers the rest, and a response in
// flight across that must keep its own account's order, not meet the order of
// whichever account held its index before. A WeakMap: an account that is gone
// takes its counters with it. A response with no rate-limit headers states no
// verdict and takes no part in the order (r4 #1; storeQuota).
/** @type {WeakMap<object, { seen: number, stored: number }>} */
const quotaOrder = new WeakMap();

/**
 * This response's place in its account's header-observation order.
 * @param {object} account
 */
function observeQuotaHeaders(account) {
  const entry = quotaOrder.get(account) || { seen: 0, stored: 0 };
  entry.seen += 1;
  quotaOrder.set(account, entry);
  return entry.seen;
}

/**
 * Run `store` unless a response observed after `seq` on this account has
 * already stored its quota, or the account is no longer registered (r4 #2:
 * `store` stores at the account's CURRENT index); then `seq` is the newest
 * stored. False when skipped.
 * @param {{ accounts: object[] }} am
 * @param {object} account
 * @param {number} seq
 * @param {() => void} store
 */
function commitQuota(am, account, seq, store) {
  if (!am.accounts.includes(account)) return false;
  const entry = quotaOrder.get(account);
  if (entry && entry.stored > seq) return false;
  store();
  if (entry) entry.stored = Math.max(entry.stored, seq);
  return true;
}

export async function forwardRequest(req, res, body, accountManager, upstream, retryCount, hooks, reqId, ctx, logDir, sx, useSx) {
  const maxRetries = accountManager.accounts.length;
  // Draining for a restart (src/drain.js): open streams finish, a NEW request is turned away with a
  // retryable 503 so the client retries against the next process. Only a request's first attempt: a
  // retry inside a request that was already admitted is part of an open exchange.
  if (/** @type {any} */ (accountManager).draining && !retryCount && !res.headersSent) {
    res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '2', Connection: 'close' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'teamclaude is restarting; retry in a moment' } }));
    return;
  }
  // This function is exported, so a caller may hand us a ctx built elsewhere.
  // The 401 path reads ctx.reauthed on every response; default it here rather
  // than trusting every construction site to include it.
  ctx.reauthed ??= new Set();
  // Same reason: a ctx built by an external caller carries no log settings.
  ctx.logLevel ??= DEFAULT_LOG_LEVEL;
  ctx.logMaxBodyBytes ??= DEFAULT_LOG_MAX_BODY_BYTES;
  // Whether THIS attempt dials via sx.org. Undefined on the first call → derive
  // from the default policy ('always' routes; 'off'/'429' start direct).
  const route = useSx === undefined ? !!(sx?.useByDefault()) : useSx;

  // Taken before the walk, which can move the observation, and a request cannot
  // confirm the stay its own selection began. A pinned request bypasses
  // selection, so it consults no observation and is no evidence about a rest.
  // A failover hop names its destination up front (ctx.hopTo, set by the 429,
  // 5xx and stream-failure hops below and by the retry that stays on the
  // account a hop landed on) and is one attempt long: consumed here so the
  // attempt after it, if any, selects normally. Like a pin it bypasses
  // selection, so it is no evidence about a rest either.
  // The destination is the account itself, and the 5xx and stream-failure hops
  // pick it before a wait (discarding the failed body, reading the stream's
  // first events): an account removed meanwhile reads index -1
  // (removeAccount). The hop is still a detour, so it is picked again the same
  // way: under this request's own exclusions, and never onto an account inside
  // its own 429 pause, as at the hop sites below. With nowhere left the request
  // ends as one with no account does. Selecting normally would walk the fleet
  // cursor off the account the detour went around (#286). (Upstream 51eeb84.)
  //
  // The one re-check a pool held for usage credits sends (W3x) is carried the
  // same way, as ctx.creditsRecheckTo, and is this attempt's `creditsRecheck`.
  // It is terminal (upstream a10aab7's re-check mode, W3x r1 #4): exactly one
  // upstream send. Every attempt after it selects no account, a hop's
  // destination included, so the request ends in the no-account branch with
  // the pool's answer, whatever the re-check drew and whichever account came
  // free meanwhile. A re-check target removed meanwhile is not replaced.
  const recheckTo = ctx.creditsRecheckTo ?? null;
  const creditsRecheck = recheckTo != null;
  const hop = recheckTo ?? ctx.hopTo ?? null;
  ctx.creditsRecheckTo = ctx.hopTo = null;
  let hopTo = hop;
  if (creditsRecheck && hop.index < 0) hopTo = null;
  else if (hop != null && hop.index < 0) {
    const again = accountManager.pickAlternate(indicesOf([...ctx.tried, ...(ctx.rolledOff || [])]), ctx.model, ctx.advisorModel, ctx.provider);
    hopTo = again && !accountManager.isPaused(again.index) ? again : null;
    console.log(hopTo
      ? `[TeamClaude] "${safeLine(hop.name, 64)}" was removed before the hop reached it — failing over once to "${safeLine(hopTo.name, 64)}" instead`
      : `[TeamClaude] "${safeLine(hop.name, 64)}" was removed before the hop reached it — no other account can take it now`);
  }
  const restingGen = ctx.pinnedIndex == null && hop == null
    ? accountManager.observedGeneration(ctx.pinKey, ctx.model)
    : null;

  // Select account, skipping any already tried (and failed) this request.
  // The model scopes availability so a Fable-exhausted account is skipped only
  // for Fable requests (it still serves other models).
  // A pinned request (via /tc-acct/<name>) forces one exact account and never
  // rotates or fails over: once that account has been tried, `account` is null
  // and the caller gets the exhausted response rather than leaking to another.
  // A cap outranks the pin. Rotation checks it through unavailableReason, but a
  // pinned request never reaches that walk, and a budget a pin can spend past is
  // not a budget. The request gets the exhausted response, exactly as it would
  // for an already-tried pin — it still never leaks to another account.
  // The pin is held as the account (ctx.pinnedAccount), since one removed while
  // this request waited renumbers the rest in place; its index is read again
  // here, for this attempt. It is -1 once the pinned account itself has left,
  // and the pin then names no account: it is answered at once as the listener
  // answers such a pin, with the unknown-pin 404 (respondPinGone). The same
  // check follows two of the attempt's three waits below: its token refresh and
  // its admission. The third, the per-origin socket queue upstreamFetch waits
  // in, is not followed by one. (Upstream 51eeb84.)
  if (ctx.pinnedAccount) ctx.pinnedIndex = ctx.pinnedAccount.index;
  if (ctx.pinnedIndex != null && ctx.pinnedIndex < 0) return respondPinGone(res, ctx);
  const pinned = ctx.pinnedIndex != null && !ctx.tried.has(accountManager.accounts[ctx.pinnedIndex])
    ? accountManager.accounts[ctx.pinnedIndex]
    : null;
  // What this attempt's selection decided beyond which account it returned.
  // Carried on ctx rather than read straight back, because the failover hops
  // below run after an upstream round trip.
  const selection = {};
  // A pin bypasses selection entirely, so the provider partition has to be
  // enforced here too — otherwise TC_ACCT aimed at a Claude subscription would
  // serve a Codex request from it, sending an OpenAI-shaped body to
  // api.anthropic.com with a Claude token. Subscriptions only: an API-key
  // account is metered capacity with no tie to a caller, so a pin to one stands.
  const pinnedWrongProvider = pinned
    && isSubscriptionAccount(pinned)
    && providerOf(pinned) !== (ctx.provider || DEFAULT_PROVIDER);
  // The hop's destination was picked by pickAlternate against this request's
  // own exclusions, and is taken as-is: re-selecting here would walk the fleet
  // cursor onto it, which is exactly the move a detour must not make (#286).
  const account = ctx.creditsRechecked && !creditsRecheck ? null
    : hop != null
    ? hopTo
    : ctx.pinnedIndex != null
      ? (pinned && !pinnedWrongProvider && !accountManager.capBars(pinned, ctx.model, ctx.advisorModel, { pinned: true }) ? pinned : null)
      : accountManager.getActiveAccount(
        indicesOf(ctx.tried), ctx.model, ctx.advisorModel, ctx.pinKey, ctx.provider, selection,
      );
  // Accounts a rollover deliberately routed this request away from. Request-
  // scoped: the decision belongs to the request, not to one attempt of it.
  if (selection.rolledOff) {
    ctx.rolledOff ??= new Set();
    for (const i of selection.rolledOff) ctx.rolledOff.add(accountManager.accounts[i]);
  }
  if (pinnedWrongProvider && !res.headersSent && !clientGone(res)) {
    // Named plainly: a pin that cannot serve is a configuration mistake, and the
    // exhausted-account response would send the operator looking at quota.
    ctx.status = 400;
    ctx.delivered = true;   // a configuration mistake, answered plainly
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      type: 'error',
      error: {
        type: 'invalid_request_error',
        message: `Pinned account "${pinned.name}" is a ${providerOf(pinned)} subscription and cannot serve a ${ctx.provider} request.`,
      },
    }));
    return;
  }
  if (!account) {
    // "Every account" in the unrenewed and refused answers below: each account
    // a new request could be placed on (its provider and route, not disabled).
    // Counting the whole fleet kept both answers from firing while any account
    // sat disabled, or on another provider or route (upstream f20abf7; the
    // fork has no cordons, so upstream's cordon keep is not counted here).
    const counted = new Set((ctx.pinnedIndex != null
      ? [accountManager.accounts[ctx.pinnedIndex]].filter(Boolean)
      : candidateAccounts(accountManager, ctx.model, ctx.provider)).filter(a => !a.disabled));
    // Every account this request reached held an expired token that could not be
    // renewed, and nothing else was tried: say that, not a refusal or a quota.
    // Matched by account (recordRefusal).
    // After a usage-credits re-check (terminal) the answer is the pool's own
    // 429 below: none of the verdicts between here and there, no reset, no
    // hold and no inline wait (W3x r1 #4).
    const unrenewed = ctx.unrenewedAccounts;
    if (!ctx.creditsRechecked && unrenewed?.size && [...ctx.tried].every(a => unrenewed.has(a))
        && (ctx.pinnedIndex != null || (counted.size > 0 && [...counted].every(a => ctx.tried.has(a))))) {
      return respondUnrenewed(res, ctx);
    }
    // Every candidate was refused by upstream (403). Waiting will not help — the
    // account needs attention, not a retry — so say so plainly rather than
    // reporting a rate limit. Not a 403 either: the client's own credential is
    // fine, and a 403 would make it drop its login over someone else's problem.
    //
    // Only when the refusals are the WHOLE story, though. If some accounts were
    // refused and others are merely out of quota, a reset will still serve this
    // request — so fall through to the retry-after/hold path below rather than
    // failing fast on the strength of one bad credential. Reporting 502 there
    // would turn a recoverable exhaustion into a hard error, and silently skip
    // the holdSeconds wait an unattended run depends on. Counted by account
    // (recordRefusal).
    const refused = ctx.refusedAccounts;
    const allRefused = refused?.size > 0 && (ctx.pinnedIndex != null
      ? refused.has(accountManager.accounts[ctx.pinnedIndex])
      : counted.size > 0 && [...counted].every(a => refused.has(a)));
    if (!ctx.creditsRechecked && allRefused) {
      const rejected = ctx.credentialRejected;
      const names = [...rejected].map(n => `"${n}"`).join(', ');
      // By account too: an entitlement denial and a plain refusal on two
      // accounts of one name are not "every account returned entitlement denial".
      const denied = ctx.entitlementDeniedAccounts;
      const allEntitlementDenied = denied?.size === refused.size
        && [...refused].every(a => denied.has(a));
      let message;
      if (allEntitlementDenied && ctx.pinnedIndex != null) {
        message = `No account served this request. The pinned account ${names} returned OAuth entitlement denial (${OAUTH_ENTITLEMENT_ERROR_CODE}). An explicit pin targets that account exactly; choose a different eligible account or change its organization's OAuth policy.`;
      } else if (allEntitlementDenied) {
        message = `No account served this request. Every account this request could use returned OAuth entitlement denial (${OAUTH_ENTITLEMENT_ERROR_CODE}): ${names}. TeamClaude temporarily removed them from automatic rotation; retry after the cooldown or pin a different eligible account.`;
      } else {
        message = refusalMessage(refused, ctx.rejectedStatus, ctx.verificationHold);
      }
      ctx.status = 502;
      ctx.account = `(${[...rejected].join(', ')} refused)`;
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          type: 'error',
          error: { type: 'proxy_error', message },
        }));
      }
      return;
    }
    // Every account that could take this request sits out the model's family
    // for usage credits (W3x, upstream a10aab7 by behaviour), counting the ones
    // that refused this very request. No wait or reset serves it sooner, so:
    //   - a refusal this request drew is relayed as upstream gave it;
    //   - otherwise ONE held, otherwise healthy account is asked again (the
    //     hold that ends first), so the client gets upstream's own current
    //     answer, and a plan that serves the family again ends its hold;
    //   - with neither, the 429 below goes out at once (no long hold, no
    //     inline wait: nothing will free within them), its retry-after naming
    //     the soonest hold's end (blockingResets).
    // Any other reason on any counted account (a spent window, a throttle) is
    // not this wall: the request takes the ordinary path below.
    const familyWall = ctx.pinnedIndex == null && counted.size > 0
      && [...counted].every(a => ctx.creditsRefused?.has(a) || accountManager._familyHeld(a, ctx.model, ctx.advisorModel));
    if (familyWall && !ctx.creditsRechecked && ctx.creditsRefusal) return respondCreditsRequired(res, ctx, ctx.creditsRefusal);
    if (familyWall && !ctx.creditsRechecked) {
      const now = Date.now();
      let recheck = null;
      let soonest = Infinity;
      for (const a of counted) {
        if (ctx.tried.has(a) || ctx.rolledOff?.has(a) || !canRecheckFamily(accountManager, a, ctx)) continue;
        const ends = Math.min(...[ctx.model, ctx.advisorModel].map(m => accountManager.familyHold(a, m, now)?.until ?? Infinity));
        if (ends < soonest) { soonest = ends; recheck = a; }
      }
      if (recheck) {
        ctx.creditsRechecked = true;
        ctx.creditsRecheckTo = recheck;
        console.log(`[TeamClaude] Every account sits out ${creditsLabel(ctx.model || ctx.advisorModel || '')} for usage credits — asking "${safeLine(recheck.name, 64)}" again for this request`);
        return forwardRequest(req, res, body, accountManager, upstream, retryCount, hooks, reqId, ctx, logDir, sx, route);
      }
    }

    // A pinned request concerns exactly one account: don't compute a fleet-wide
    // retry-after or sleep on other accounts' windows — return immediately.
    if (ctx.pinnedIndex != null) {
      ctx.status = 429;
      ctx.account = '(pinned account unavailable)';
      if (!res.headersSent) {
        res.writeHead(429, { 'Content-Type': 'application/json', 'retry-after': '5' });
        res.end(JSON.stringify({
          type: 'error',
          error: { type: 'rate_limit_error', message: 'Pinned account is unavailable (rate-limited, errored, or already tried). Retry shortly.' },
        }));
      }
      return;
    }
    ctx.status = 429;
    ctx.account = '(none available)';

    // A Codex pool that is dry because its weekly windows are spent is the one
    // exhaustion here that a free reset credit can undo — and THIS is where it
    // has to be offered. On a fully spent pool selection refuses the request
    // before an account is chosen, so nothing is ever sent and nothing comes
    // back 429: hooking the refusal states the policy's own precondition
    // ("every Codex account is out") directly, rather than inferring it from a
    // rejection that never arrives.
    //
    // Only the accounts a redemption would actually return to service: an
    // operator's own decision (disabled, capped) and a structural refusal
    // (entitlement, an error state needing a re-login) survive a cleared quota
    // window, and an account this request has already tried stays excluded from
    // the re-selection below whatever its windows then say. A credit spent on
    // any of those buys this request nothing.
    //
    // A dry Claude pool is offered the same way, to the Claude redeemer, for a
    // banked usage-limit reset — which also answers upstream's own `rejected`
    // verdict, since a reset clears exactly the windows that verdict is about.
    const resetProvider = ctx.provider || DEFAULT_PROVIDER;
    const redeemHook = resetProvider === 'codex' ? hooks.redeemCodexResetForPool
      : resetProvider === DEFAULT_PROVIDER ? hooks.redeemClaudeResetForPool : null;
    const clears = resetProvider === 'codex' ? RESET_CLEARS : CLAUDE_RESET_CLEARS;
    // The request's offer: every account the re-selection below could pick for
    // this request — the provider's own, not already tried, Anthropic's (not a
    // third-party backend), and one the request's model route allows (that also
    // covers the per-account `models` claim). `accountManager.accounts` holds no
    // removed account.
    const offer = redeemHook && !ctx.creditsRechecked && !ctx.resetRedeemTried
      ? accountManager.accounts.filter((/** @type {Record<string, any>} */ a) =>
        providerOf(a) === resetProvider && !ctx.tried.has(a)
        // A third-party backend is an Anthropic-shaped account with no Anthropic
        // reset to spend; Codex rows never carry one, so the test is Claude's alone.
        && !(resetProvider === DEFAULT_PROVIDER && a.upstream)
        // unavailableReason names `quota` ahead of `route`, so an account the
        // request's model route excludes would read as resettable, and its reset
        // could be spent while the request still got a 429 (upstream d230e1d).
        && (!ctx.model || accountManager._routeAllows(a, ctx.model)))
      : [];
    const resettable = offer.filter((/** @type {Record<string, any>} */ a) => clears.has(accountManager.unavailableReason(a, ctx.model) ?? ''));
    if (resettable.length) {
      // Once per request, whatever it decides: a redemption that reports success
      // but leaves the account unselectable (upstream not yet caught up with its
      // own reset) must cost this request one re-selection, not a loop of them.
      ctx.resetRedeemTried = true;
      let redeemed = false;
      try {
        // The Claude redeemer gets the whole offer, not just the resettable
        // part: before spending it must prove every seat that could serve this
        // request dry on fresh data, a capped one included (a fresh reading can
        // lift a usage or money cap), and it keeps reset eligibility to itself
        // (W3r xreview r6). The Codex redeemer keeps its resettable offer.
        const r = await redeemHook?.(resetProvider === DEFAULT_PROVIDER ? offer : resettable, { model: ctx.model ?? null });
        // `available`: a fresh read showed an account can serve this request after
        // all (its held reading had gone stale), so nothing was spent; select again.
        redeemed = !!r?.redeemed || !!r?.available;
      } catch { /* a failed redemption must leave the refusal exactly as it was */ }
      if (redeemed) {
        // No upstream attempt was made, so this costs no retry from the budget:
        // re-select against the account whose windows were just cleared.
        if (clientGone(res)) { ctx.abandoned = true; return; }
        return forwardRequest(req, res, body, accountManager, upstream, retryCount, hooks, reqId, ctx, logDir, sx, route);
      }
    }

    // Local-model failover: ahead of holding or answering 429, so agents
    // degrade instead of stopping; AFTER the banked-reset offer above, so a
    // reset that brings a Claude seat back always wins over the stand-in. A
    // request that arrives while another request's redemption is in flight
    // waits for that same attempt (maybeRedeemForPool returns it) and is
    // re-dispatched when it lands. 2026-11-16 12:26: the stand-in answered
    // Squire in the same second a reset brought claude6 back, because the
    // failover was tried first. Guards and reasons live in failover.js.
    //
    // Not on a usage-credits wall, and not after the terminal re-check (W3x r2
    // #2): every seat that could serve sits the family out, so the answer is
    // the pool's 429 below at once, as promised above, never a stand-in turn.
    // API-key overflow (api-overflow.js) before the stand-in: Claude on a key beats a local model. Also on a
    // family wall: a family no seat serves is exactly what the key is for.
    if (await maybeApiOverflow(req, res, body, ctx, accountManager)) return;
    if (!familyWall && !ctx.creditsRechecked
        && await maybeFailover(req, res, body, ctx, accountManager, { immediate: !!ctx.failoverImmediate })) return;

    // Measured once and used twice: the accounts the message counts and the
    // windows the retry-after is read from have to be the same accounts, or the
    // two halves of one sentence contradict each other.
    const candidates = candidateAccounts(accountManager, ctx.model, ctx.provider);
    const wait = retryWait(accountManager, candidates, ctx.model, ctx.advisorModel);
    const retryAfter = wait.seconds;

    // Long-hold mode: hold the HTTP connection and poll until an account
    // recovers or the budget (holdSeconds) runs out. Claude Code waits for
    // the first response byte, so this is transparent to the client as long
    // as API_TIMEOUT_MS on the Claude Code side is large enough.
    if (!familyWall && !ctx.creditsRechecked && ctx.holdBudgetMs > 0) {
      // Cap the per-poll sleep to 60s so a newly-available account (e.g. one
      // manually enabled or whose quota reset early) is picked up within a
      // minute instead of sleeping the full retryAfter (often 3600s).
      const waitMs = Math.min(retryAfter * 1000, ctx.holdBudgetMs, 60_000);
      ctx.holdBudgetMs -= waitMs;
      console.log(`[TeamClaude] All accounts exhausted — holding connection, retry in ${Math.ceil(waitMs / 1000)}s (${Math.ceil(ctx.holdBudgetMs / 1000)}s budget left)`);
      await waitForRetry(waitMs, ctx.signal);
      if (clientGone(res)) { ctx.abandoned = true; return; }
      forgetRecoverableFailures(ctx);
      // A hold is a new attempt, not one more failover: the hops spent before
      // it are not spent on the retry, or a retry still answered 429 would be
      // returned with the budget unspent. The hold budget bounds the loop.
      return forwardRequest(req, res, body, accountManager, upstream, 0, hooks, reqId, ctx, logDir, sx, route);
    }

    const exhaustedRetries = ctx.exhaustedRetries || 0;
    if (!familyWall && !ctx.creditsRechecked && exhaustedRetries < 1 && retryAfter <= INLINE_RETRY_AFTER_MAX_SECONDS) {
      ctx.exhaustedRetries = exhaustedRetries + 1;
      console.log(`[TeamClaude] All accounts exhausted — waiting ${retryAfter}s before retry`);
      await waitForRetry(retryAfter * 1000, ctx.signal);
      if (clientGone(res)) { ctx.abandoned = true; return; }
      forgetRecoverableFailures(ctx);
      return forwardRequest(req, res, body, accountManager, upstream, retryCount, hooks, reqId, ctx, logDir, sx, route);
    }
    if (claudeOnlyClient(ctx)) { claudeOnlyUnavailable(res, ctx, retryAfter, exhaustedMessage(candidates, ctx.model, retryAfter)); return; }
    res.writeHead(429, {
      'Content-Type': 'application/json',
      'retry-after': String(retryAfter),
    });
    res.end(JSON.stringify({
      type: 'error',
      error: {
        type: 'rate_limit_error',
        message: exhaustedMessage(candidates, ctx.model, retryAfter),
        details: exhaustedDetails(candidates, retryAfter, wait.resetAt),
      },
    }));
    return;
  }

  // Track which account handles this request
  ctx.account = account.name;
  // Pin this conversation to the serving account for the model's weekly bucket
  // (for affinity) and keep it "active" in the running-sessions readout. Passive
  // when distribution is off.
  accountManager.recordSession(ctx.pinKey, account.index, ctx.model);
  hooks.onRequestRouted?.(reqId, { account: account.name });

  // Refresh OAuth token if needed
  await accountManager.ensureTokenFresh(account.index);
  // A pinned account removed during the refresh is a pin that names no account,
  // as at the top of the attempt: answered here, before its token is looked at,
  // and so before anything is sent. An unpinned request is selected again
  // instead, with the account that left among those it has tried: nothing was
  // sent, so the retry budget is not spent. (Upstream 51eeb84.)
  if (account.index < 0) {
    if (ctx.pinnedIndex != null) return respondPinGone(res, ctx);
    ctx.tried.add(account);
    return forwardRequest(req, res, body, accountManager, upstream, retryCount, hooks, reqId, ctx, logDir, sx, route);
  }
  if (account.status === 'error' && retryCount < maxRetries) {
    ctx.tried.add(account);
    return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, route);
  }
  // The token has expired and the refresh did not replace it: the coordinator
  // stood down (another install renewing, the store's lock not to be had) or the
  // token endpoint failed for now. Upstream will not take it, so it is not sent:
  // its 401 would force a refresh that fails the same way, and the retry would
  // send it again. The account sits this request out.
  if (account.type === 'oauth' && account.refreshToken && !account.upstream && isTokenExpired(account.expiresAt)) {
    // By account (recordRefusal); the name is only printed.
    (ctx.unrenewedAccounts ??= new Set()).add(account);
    (ctx.unrenewed ??= new Set()).add(account.name);
    ctx.tried.add(account);
    console.error(`[TeamClaude] Account "${safeLine(account.name, 64)}": token expired and not renewed; not sending it upstream${ofClient(ctx.client)}`);
    if (ctx.pinnedIndex == null && retryCount < maxRetries) {
      return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, route);
    }
    return respondUnrenewed(res, ctx);
  }
  // The refresh just found this account's routing proxy down (it arms the
  // cooldown). The forward would leave by the same proxy and fail the same
  // way, up to a full connect timeout later, so move on now. A pin still
  // targets exactly the account it names.
  if (ctx.pinnedIndex == null && retryCount < maxRetries && accountManager.isRoutingDown(account.index)) {
    ctx.tried.add(account);
    return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, route);
  }

  // Build upstream request headers
  /** @type {import('node:http').OutgoingHttpHeaders} */
  const headers = {};
  for (const [key, value] of Object.entries(req.headers)) {
    const lk = key.toLowerCase();
    // HTTP/2 pseudo-headers (:method, :path, :authority, :scheme) live in
    // req.headers on the h2 server path; fetch rejects `:`-prefixed names.
    if (lk.startsWith(':')) continue;
    if (HOP_BY_HOP_HEADERS.has(lk) || isProxyForwardedHeader(lk)) continue;
    // Both credential headers are dropped, not just the one the account will
    // set: applyAuthHeaders overwrites `authorization` only for bearer-token
    // accounts, so on an API-key account the CLIENT's own
    // `Authorization: Bearer <its Anthropic OAuth token>` would otherwise ride
    // along untouched — to whatever host that account's `upstream` names.
    if (lk === 'x-api-key' || lk === 'authorization') continue;
    // Strip accept-encoding: Node fetch auto-decompresses, which would
    // mismatch the Content-Encoding header we forward to the client
    if (lk === 'accept-encoding') continue;
    // Headers configured as usage dimensions are addressed to this proxy and
    // carry the operator's own labels (project, branch, team). They are
    // consumed here, so they do not travel upstream.
    if (ctx.stripHeaders?.has(lk)) continue;
    headers[key] = value;
  }

  // Credential presentation is provider-specific: Anthropic OAuth and Codex
  // both use a bearer token, Anthropic API keys use x-api-key, and Codex also
  // needs ChatGPT-Account-Id to scope the token to one account.
  // The URL is checked before the credential is attached: it must keep the
  // account upstream's origin, or the credential would go to another host
  // (security scan F1). The listener already refuses such targets; this holds
  // for any other caller too. The concatenated string is still what is sent,
  // so a path prefix on the upstream keeps working.
  const upstreamUrl = `${upstreamFor(account, upstream)}${req.url}`;
  if (!upgradeTarget(upstreamFor(account, upstream), req.url)) {
    ctx.status = 400;
    ctx.delivered = true;
    refuseOffOrigin(req, res);
    return;
  }

  applyAuthHeaders(headers, account);
  const method = req.method;

  // An upstream that keeps no thread state would receive only this turn's delta
  // and answer it as the whole conversation. Refusing makes the client resend
  // the full history (see refusesThreadContinue). Placed before admit() so the
  // early return holds no concurrency slot, and after recordSession so the
  // resend that follows lands on this same account and reuses its cache.
  if (refusesThreadContinue(body, account, req.url, upstream, ctx.fleetMessageThreads) && !res.headersSent && !clientGone(res)) {
    ctx.status = 400;
    ctx.delivered = true;   // a 4xx IS an answer — see answeredStatus
    // Said once per account: the client stops sending threads for that model
    // after the first refusal, so a line per refusal would be a line per model,
    // not per turn — and an operator watching tokens rise needs to find this.
    // The flag lives on the account so a reload clears it with the setting it
    // reports on (see syncAccountsFromDisk).
    if (!account.threadRefusalReported) {
      account.threadRefusalReported = true;
      console.error(`[TeamClaude] ${safeLine(account.name, 64)}: refusing message-thread continues (this upstream keeps no thread state; set "messageThreads": true ${account.upstream ? 'on the account' : 'at the top level of the config'} if it does)`);
    }
    res.writeHead(400, { 'Content-Type': 'application/json', 'x-should-retry': 'false' });
    res.end(JSON.stringify({
      type: 'error',
      error: {
        type: 'invalid_request_error',
        message: 'thread: this upstream does not keep thread state; resend the conversation',
        // Read by the client as "stop threading this model for the session"
        // rather than "retry this one turn", which is the difference between
        // one refusal and one per turn.
        details: { error_code: 'thread_unsupported_request' },
      },
    }));
    return;
  }

  // Every rewrite below runs inside rewriteRequestBody (exported for tests);
  // Content-Length is refreshed below because the body can shrink.
  let sendBody = rewriteRequestBody(body, account, req.url, req.headers['content-type']);
  // Family policy, final gate: the exact bytes this attempt sends, after every
  // other rewrite (a modelMap that maps TO Fable or Mythos included), on every
  // retry. Same order as the up-front pass: Mythos's fallback may be Fable.
  for (const def of FAMILIES) {
    const target = ctx.families?.[def.name]?.forbidden;
    if (!target) continue;
    const g = rewriteFamilyBody(def.name, sendBody, target, ctx.familyDropEncoding ? null : req.headers['content-encoding'], ctx.familyCap, req.headers['content-type']);
    if (g.refuse) throw new Error(`${def.label} policy: undecodable request body`);
    if (g.changed) { sendBody = g.body; if (g.dropEncoding) ctx.familyDropEncoding = true; }
  }
  if (ctx.familyDropEncoding) for (const k of Object.keys(headers)) if (k.toLowerCase() === 'content-encoding') delete headers[k];
  // If the body changed length (sanitize, model rewrite, or field strip), update
  // Content-Length so the upstream doesn't receive a mismatched framing and
  // truncate or stall.
  // Also whenever the client sent a length at all: the body handed to this
  // function may itself be a rewrite of what the client framed (Fable
  // rationing, its 529 fallback), so the client's header can be stale here too.
  if (sendBody !== body || headers['content-length'] != null) headers['content-length'] = String(sendBody.length);

  // Streaming request log, opened lazily on the first terminal outcome (a
  // pure-429-then-retry attempt writes no file, matching prior behavior). The
  // request head+body are written once, just before the response is logged.
  let log = null;
  let reqLogged = false;
  // This call's upstream attempt, set where it is sent (see below).
  let attempt = 0;
  const getLog = () => (logDir && ctx.logLevel !== 'off'
    ? (log ||= openRequestLog(logDir, reqId, { level: ctx.logLevel, maxBodyBytes: ctx.logMaxBodyBytes }))
    : null);
  const logRequestHead = () => {
    const l = getLog();
    if (!l || reqLogged) return;
    reqLogged = true;
    const safeHeaders = { ...headers };
    if (safeHeaders['x-api-key']) safeHeaders['x-api-key'] = String(safeHeaders['x-api-key']).slice(0, 15) + '...';
    if (safeHeaders['authorization']) safeHeaders['authorization'] = String(safeHeaders['authorization']).slice(0, 20) + '...';
    // Each attempt writes its own log, so the header is what ties a file to its
    // request and says which hop of it this was. The caller id is client input.
    const caller = ctx.callerRequestId ? safeLine(ctx.callerRequestId) : '-';
    l.write(`=== REQUEST (account: ${account.name}, retry: ${retryCount}, attempt: ${attempt}, request: ${reqId}, caller: ${caller}) ===\n${method} ${upstreamUrl}\n${formatHeaders(safeHeaders)}`);
    // The body that went upstream, not the one the client sent: they differ
    // exactly when the proxy rewrote it (tool-pair sanitising, account_uuid,
    // modelMap, cache_control strip), which is the first thing to check when
    // upstream rejects it.
    if (sendBody !== body) l.write(`\n(body rewritten by the proxy before sending: ${body.length} → ${sendBody.length} bytes; the upstream copy follows)`);
    if (sendBody.length > 0) l.body('REQUEST BODY', sendBody, req.headers['content-type']);
  };

  let activityOpened = false;
  try {
    // Storm control: pace requests onto a freshly-switched account so a failover
    // burst doesn't slam it all at once and cascade (issue #84). The slot is held
    // only until the response headers arrive — long enough to stagger the burst,
    // then released so streaming bodies don't tie up concurrency. Fail-open: a
    // client that disconnects while waiting just drops out.
    // admit() returns false only when isAborted() fires, and isAborted IS
    // clientGone — so this is a pure abandonment exit. It fires while an account
    // is paused or ramping, which is exactly when clients give up, so leaving it
    // unmarked clustered false positives where the signal is read hardest.
    if (!await accountManager.admit(account.index, () => clientGone(res))) { ctx.abandoned = true; return; }
    // And one removed during the wait for admission, before anything is sent.
    // admit() stops waiting the moment it sees the account has left, and takes
    // no slot then. A slot it took just before the removal stays counted on
    // that account, which admission never reads once it has left, so there is
    // nothing to give back (release, by index, would find no account). An
    // unpinned request does not send on the account that left either: admit()
    // let it through at once, past the pause and the ramp it was waiting on,
    // so every request queued there would go out together on a credential
    // the operator has just removed. It is selected again, as above.
    // (Upstream 51eeb84.)
    if (account.index < 0) {
      if (ctx.pinnedIndex != null) return respondPinGone(res, ctx);
      ctx.tried.add(account);
      return forwardRequest(req, res, body, accountManager, upstream, retryCount, hooks, reqId, ctx, logDir, sx, route);
    }
    accountManager.beginActivity(account.index);
    activityOpened = true;
    // This request may have selected the account before another in-flight request
    // observed an entitlement denial. Re-check after admission, when the queued
    // request is about to send, so the cooldown also drains that preselected
    // backlog. Explicit caller pins still target exactly the requested account.
    if (ctx.pinnedIndex == null && retryCount < maxRetries && accountManager.isEntitlementDenied(account.index)) {
      accountManager.release(account.index, { successful: false });
      ctx.tried.add(account);
      return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, route);
    }
    // Same for a cap: a reading that arrived while this request waited can have
    // put the account at its maxUsage, and a cap is zero requests past it. Not
    // a retry — nothing was sent — so the budget is not spent; `tried` grows by
    // one account each time, which bounds the re-selection. A pin re-enters
    // its own check and is refused there.
    // A family held for usage credits (W3x) bars here too, a hold another
    // request armed while this one waited included; a pin and the one re-check
    // a fully held pool sends are let through. The re-check is held to the
    // health it was chosen for again, here after admission (W3x r1 #4): one
    // that went unhealthy meanwhile is not sent, and the request ends with the
    // pool's answer.
    if (accountManager.capBars(account, ctx.model, ctx.advisorModel,
      { pinned: ctx.pinnedIndex != null, ignoreFamilyHold: creditsRecheck })
        || (creditsRecheck && !canRecheckFamily(accountManager, account, ctx))) {
      accountManager.release(account.index, { successful: false });
      ctx.tried.add(account);
      return forwardRequest(req, res, body, accountManager, upstream, retryCount, hooks, reqId, ctx, logDir, sx, route);
    }
    // One attempt per upstream send, counted here: after admission, so a queued
    // wait is not an attempt, and past every refusal above that sends nothing. A
    // failover, a 429 retry and a stream-failure hop each pass through here again.
    attempt = ctx.attempt = (ctx.attempt || 0) + 1;
    // The line names the answer the request ends with, so an earlier attempt's
    // error type never stands in for a later one's (W3e, ec8c975).
    ctx.errorType = null;
    /** @type {any} */
    let upstreamRes;
    let admittedLoad = 0;
    // This request's place in dispatch order: only a request sent AFTER a rate-limit hold was armed is
    // proof that the hold no longer binds (see clearRateLimited).
    const sentSeq = accountManager.nextDispatchSeq();
    const entitlementEpoch = account.entitlementEpoch;
    // The usage-credits hold epoch this request is sent under (W3x): only a
    // request sent after a hold was armed may end it (clearFamilyRefused).
    const familyHoldEpoch = account.familyHoldEpoch || 0;
    try {
      upstreamRes = await upstreamFetch(upstreamUrl, {
        method,
        headers,
        // Cancels the admission wait and the request itself when the client
        // goes away (see the listener's AbortController).
        signal: ctx.signal,
        // This account's own egress proxy, when the operator pinned one
        // (accounts[].routing): every attempt for the account — this one, and
        // any failover that lands back on it — leaves through that proxy, and
        // sx's per-attempt policy does not apply to it. Null for every other
        // account, where the fleet path is unchanged.
        routing: account.routing || null,
        // How long the head may stay silent before the socket is called dead,
        // when the operator has set no override. It is the account's provider
        // that knows: Codex reasons with the head held open, so its first byte
        // arrives minutes in and a two-minute deadline would cut a healthy
        // request — and the client would only re-send and reason again.
        defaultHeadersTimeoutMs: defaultHeadersTimeoutFor(account),
        body: ['GET', 'HEAD'].includes(method) ? undefined : sendBody,
        redirect: 'manual',
      }, sx, route);
    } finally {
      admittedLoad = accountManager.release(account.index,
        { successful: !!upstreamRes && upstreamRes.status < 400 }) || 0;
    }

    // Extract rate limit headers. Anthropic states its quota under
    // `anthropic-ratelimit-*` and Codex under `x-codex-*`; `updateQuota` picks
    // the parser by provider, so keeping only Anthropic's prefix handed a Codex
    // account an empty object and its quota never landed.
    // Its place in the account's header-observation order, taken now that its
    // headers are here (W3x xreview r3 #1; commitQuota).
    const quotaSeq = observeQuotaHeaders(account);
    /** @type {Record<string, string>} */
    const rateLimitHeaders = {};
    for (const [key, value] of upstreamRes.headers.entries()) {
      if (key.startsWith('anthropic-ratelimit-') || key.startsWith('x-codex-')) {
        rateLimitHeaders[key] = value;
      }
    }
    // A spent quota window is still the account's verdict whatever
    // x-should-retry says: that 429 is the one rotation exists for, so it keeps
    // the quota path below. Only the windows that path acts on count; an
    // overage status of `rejected` is the normal state of a subscription
    // without extra usage and says nothing about this request.
    const quotaWindowRejected = ['5h', '7d', '7d_oi'].some(w => rateLimitHeaders[`anthropic-ratelimit-unified-${w}-status`] === 'rejected')
      || codexSpentWindows(rateLimitHeaders).length > 0;
    const nonRetryable429 = upstreamRes.status === 429 && !quotaWindowRejected
      && upstreamRes.headers.get('x-should-retry')?.trim().toLowerCase() === 'false';
    // A JSON 429 that names no spent window is read below before anything is
    // decided (W3x r1 #3). Its quota is stored only once the body is known not
    // to be a usage-credits verdict (W3x r2 #1): that verdict is about one
    // family or one request, and a bare `unified-status: rejected` stored with
    // it would bar the account for every other family too.
    const inspect429 = upstreamRes.status === 429 && !quotaWindowRejected && !res.headersSent
      && typeof upstreamRes.body?.getReader === 'function'
      && isJsonContentType(upstreamRes.headers.get('content-type'));
    // This refusal is about the request, even if it carries incidental quota
    // headers. Do not store those headers as an account-wide quota verdict.
    // A store, immediate or deferred by the inspection below, never overwrites
    // a verdict stored from a response whose headers came back later on this
    // account (W3x xreview r3 #1): it is skipped, and the newer one stands.
    // A response with no rate-limit headers states no verdict, so it stores
    // what updateQuota keeps besides one (the model seen) and takes no part in
    // that order: it never outranks a real verdict still being read (r4 #1).
    const storeQuota = () => {
      if (nonRetryable429) return;
      const store = () => accountManager.updateQuota(account.index, rateLimitHeaders, ctx.model, { requestId: reqId, httpStatus: upstreamRes.status });
      if (Object.keys(rateLimitHeaders).length === 0) store();
      else commitQuota(accountManager, account, quotaSeq, store);
    };
    if (!inspect429) storeQuota();

    // Any response at all came back through the account's routing proxy.
    accountManager.clearRoutingFailed(account.index);

    // And a response that is not an error is proof its API key works: the 401
    // cooldown and the count behind its length start over (#473). Only that —
    // a 429 or a 5xx says nothing about the key either way.
    if (upstreamRes.status < 400) accountManager.clearCredentialRejected(account.index);

    // Any non-429 response is live proof a rate-limit hold no longer binds —
    // this is what lets a revalidation probe (a throttled account selected by
    // _selectProbe) clear its own hold and return the fleet to service.
    if (upstreamRes.status !== 429) accountManager.clearRateLimited(account.index, { sentSeq });
    // An account answered successfully: the fleet can serve, failover's clock resets.
    if (upstreamRes.status < 400) ctx.failoverState?.noteServable();

    // "Usage credits are required for this model." (W3x, upstream a10aab7 by
    // behaviour): a no-retry 429 saying this account's plan does not include
    // the model's family, or its included allowance is spent. That is about
    // the account and that family only, so the account sits the family out
    // (24 h / 1 h, AccountManager.markFamilyRefused: every selection path then
    // skips it for that family and only that family) and the request fails
    // over: the client never sees the 429 while another account can serve it.
    // With no account left that is not sitting the family out, the no-account
    // branch relays this refusal as upstream gave it. A pin never fails over,
    // and the one re-check is terminal: their clients get the answer at once.
    //
    // Every JSON 429 is read, whatever x-should-retry says (W3x r1 #3, as
    // upstream): the code and the "required for this model" wording are what
    // make the verdict, and upstream sends it with no retry header, with
    // rate-limit headers that reject nothing, or with a bare unified
    // rejection. A 429 that names a spent window (quotaWindowRejected) keeps
    // the quota path, whatever its body says. A credits refusal about an option
    // the request asked for ('request') is relayed as it came.
    //
    // The read is bounded and timed (W3x r1 #1, #2; inspectBody): it stops at
    // ERROR_BODY_INSPECTION_LIMIT and hands every byte on, the read ones and
    // the rest of the stream, to the paths below; a body silent for the
    // body-idle deadline is cancelled, and a read that fails or times out
    // throws into the transport-failure handling below (catch), never an empty
    // answer with upstream's status.
    // Only a body that is a stream is read: a response with none (or a
    // stand-in without a reader) keeps the paths below as it came.
    if (inspect429) {
      /** @type {Awaited<ReturnType<typeof inspectBody>>} */
      let inspected;
      try {
        inspected = await inspectBody(upstreamRes.body, ERROR_BODY_INSPECTION_LIMIT, resolveBodyIdleTimeout());
      } catch (err) {
        storeQuota();   // no verdict was read: the headers stand as they always did
        throw err;
      }
      const responseBody = inspected.bytes;
      const credits = creditsRequiredRefusal(upstreamRes.status, responseBody);
      // Any usage-credits verdict, the family's or the request's, keeps the
      // headers off the account (W3x r2 #1); anything else stores them now.
      if (!credits) storeQuota();
      const answerOf = () => ({
        status: upstreamRes.status,
        headers: relayableHeaders(upstreamRes.headers, ctx),
        body: responseBody,
        contentType: upstreamRes.headers.get('content-type'),
      });
      if (credits === 'request' && (!nonRetryable429 || creditsRecheck)) {
        ctx.account = account.name;
        logRequestHead();
        return respondCreditsRequired(res, ctx, answerOf());
      }
      if (credits && credits !== 'request') {
        const refused = credits.model ?? ctx.model ?? null;
        const until = refused ? accountManager.markFamilyRefused(account.index, refused, { reason: credits.reason }) : null;
        const label = creditsLabel(refused || '');
        console.log(`[TeamClaude] 429 on "${safeLine(account.name, 64)}" — ${label} needs usage credits (${credits.reason})`
          + (until ? `; out of rotation for ${label} until ${new Date(until).toISOString()}` : ''));
        const answer = answerOf();
        ctx.account = account.name;
        if (ctx.pinnedIndex != null || creditsRecheck || retryCount >= maxRetries) {
          logRequestHead();
          return respondCreditsRequired(res, ctx, answer);
        }
        ctx.creditsRefusal = answer;
        (ctx.creditsRefused ??= new Set()).add(account);
        ctx.tried.add(account);
        if (clientGone(res)) { ctx.abandoned = true; return; }
        return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, route);
      }
      // Not a family verdict: every byte, the inspected ones and the rest of
      // the stream, goes on to the paths below.
      // (A web ReadableStream is a BodyInit; the DOM and Node stream types differ.)
      upstreamRes = new globalThis.Response(/** @type {BodyInit|null} */ (/** @type {unknown} */ (inspected.body)), { status: upstreamRes.status, headers: upstreamRes.headers });
    }

    // Other 429s retain their established classification: quota rejection
    // rotates, while a transient throttle pauses and retries.
    // An explicit no-retry response reaches the normal relay untouched instead.
    if (upstreamRes.status === 429 && !nonRetryable429) {
      // Clamp Retry-After to a sane window: missing/invalid falls back to 60s,
      // and out-of-range values are bounded to [1, 300]. A negative value would
      // otherwise bypass the wait cap — setTimeout returns immediately and a
      // pause/hold would be armed in the past.
      const retryAfterHeader = upstreamRes.headers.get('retry-after');
      let retryAfter = parseInt(retryAfterHeader, 10);
      if (Number.isNaN(retryAfter)) retryAfter = 60;
      // A 429 that says nothing about the account — no retry-after, no
      // anthropic-ratelimit-* — is about the REQUEST: a model id upstream
      // refuses, a shape it will not take. Neither of the account-level
      // responses below applies to it. Pausing the account made every other
      // session on it wait out a fabricated 60s for one client's bad model id,
      // and the inline wait then held that client for the same 60s per attempt;
      // together they turned one request's problem into a fleet-wide stall
      // (#288). A throttle, by contrast, always carries the headers.
      const requestScoped = retryAfterHeader == null && Object.keys(rateLimitHeaders).length === 0;
      // The body is diagnostic for a request-scoped refusal (it names the
      // reason) and noise otherwise.
      let refusal = '';
      if (requestScoped) {
        const raw = await readErrorBody(upstreamRes.body).catch(() => null);
        try { refusal = raw ? String(JSON.parse(raw.toString('utf8'))?.error?.message || '') : ''; } catch { refusal = ''; }
      } else {
        await upstreamRes.body?.cancel();
      }

      // Durable quota exhaustion vs. a transient rate limit. A "rejected" unified
      // status means a quota bucket is spent, so waiting and retrying the SAME
      // account is futile — switch to another account now (updateQuota above
      // already recorded the spent bucket's utilization from the headers).
      const rl = rateLimitHeaders;
      // A spent Codex window says the same thing as a rejected unified status,
      // in the only vocabulary that backend has: a used-percent at its limit.
      // Read through the same parser the quota sweep uses, so every family is
      // covered — a subscription states its only 5-hour window inside a NAMED
      // one. Without this a Codex 429 read as a transient throttle, so the
      // account was never held: the pause lapsed, selection handed the spent
      // subscription straight back, and the next request paid another refusal.
      const spentCodexWindows = codexSpentWindows(rl);
      // Only the account-wide windows are a general rejection. A named family's
      // weekly bucket is model-scoped, like Anthropic's `7d_oi`: the account
      // still serves every other model, so parking it would take a healthy
      // account out of rotation for all of them. And nothing gates selection on
      // the recorded model buckets, so once the hold lapsed the account would be
      // picked again, refuse again and be parked again, for as long as that one
      // bucket stayed spent.
      const codexAccountSpent = spentCodexWindows.some(isAccountWideCodexWindow);
      const generalRejected = rl['anthropic-ratelimit-unified-5h-status'] === 'rejected'
        || rl['anthropic-ratelimit-unified-7d-status'] === 'rejected'
        || codexAccountSpent;
      const fableRejected = rl['anthropic-ratelimit-unified-7d_oi-status'] === 'rejected' && !generalRejected;
      const codexFamilyRejected = spentCodexWindows.length > 0 && !generalRejected;
      if ((generalRejected || fableRejected || codexFamilyRejected) && (creditsRecheck || retryCount < maxRetries)) {
        // A Fable-only rejection leaves the account fine for other models, so we
        // do NOT throttle it globally — the recorded Fable utilization makes
        // selection skip it for Fable requests only. A general rejection spends a
        // shared bucket, so hold the whole account for its reset window.
        if (fableRejected) {
          console.log(`[TeamClaude] Fable weekly exhausted on "${account.name}" — switching account for this Fable request`);
        } else if (codexFamilyRejected) {
          // The same shape as the Fable case: this request moves to another
          // account and the account itself is left alone. Unlike Fable, selection
          // does not yet skip the account for this model family afterwards, so a
          // later request for it pays one refusal here before it rotates.
          console.log(`[TeamClaude] ${safeLine(spentCodexWindows.join(', '), 80)} spent on "${account.name}" — switching account for this request`);
        } else {
          const hold = Math.min(Math.max(retryAfter, 1), 3600);
          // Name the spent window when the headers said which: "which one" is
          // the first thing an operator asks of a rejection, and a 5-hour
          // window reads very differently from a weekly one. A model-scoped
          // label carries upstream's own text, so it goes through safeLine.
          const spent = spentCodexWindows.length
            ? ` (${safeLine(spentCodexWindows.join(', '), 80)} spent)` : '';
          // The hold is capped at an hour; a spent window that resets later keeps
          // the account out past it through the quota gate, so name that (#641).
          const nowS = Date.now() / 1000;
          /** @type {string[]} */
          const outlasts = [];
          for (const [label, key] of [['5h', '5h'], ['weekly', '7d']]) {
            const reset = Number(rl[`anthropic-ratelimit-unified-${key}-reset`]);
            if (rl[`anthropic-ratelimit-unified-${key}-status`] !== 'rejected' || !Number.isFinite(reset)) continue;
            if (reset - nowS > hold + 60) outlasts.push(`${label} window resets in ${formatWait(Math.ceil(reset - nowS))}`);
          }
          const later = outlasts.length ? ` (${outlasts.join(', ')})` : '';
          console.log(`[TeamClaude] Quota rejection (429) on "${account.name}"${spent} — throttling ${hold}s${later} and switching account`);
          accountManager.markRateLimited(account.index, hold);
        }
        ctx.tried.add(account);
        if (clientGone(res)) { ctx.abandoned = true; return; }
        return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, route);
      }

      retryAfter = Math.min(Math.max(retryAfter, 1), 300);

      // sx.org failover: 429s are IP-based, so retry via the proxy's egress IP.
      // 'always' is already on sx; '429' switches direct→sx now and skips the
      // wait (a fresh IP isn't throttled). Also arm the sticky window for MITM.
      //
      // None of which holds for an account with its own routing. It leaves
      // through its own proxy on every attempt (upstreamFetch ranks `routing`
      // above sx), so this 429 was earned by ITS exit address and says nothing
      // about the host's: an "sx retry" would re-send at once, with no wait,
      // through the very proxy that was just refused, and arming the sticky
      // window would push every other account onto metered sx.org over a
      // limit none of them share. `route` is carried forward unchanged, since
      // a later attempt may land on an account that does use sx.
      const routed = !!account.routing;
      const nextUseSx = routed ? route : !!(sx?.useOn429());
      const switchingToSx = nextUseSx && !route;
      // The sticky window routes every new MITM tunnel through sx.org for a
      // while, which is metered. A request-scoped 429 is not an IP limit, so it
      // does not arm it; the one-shot sx retry below still runs, in case an
      // IP-scoped limit ever presents without headers.
      if (!requestScoped && !routed) sx?.noteRateLimited(retryAfter);

      // This is a rate-limit 429 (per-minute throttle), NOT quota exhaustion —
      // quota rejection is handled above and is the only thing that rotates.
      // Do NOT switch accounts here: moving the burst to the next account just
      // throttles it too (thundering herd, #84) and discards this account's KV
      // cache. Instead PAUSE this account so concurrent requests wait in admit()
      // (capped, then released through a fresh ramp) instead of piling on, and
      // retry the SAME account. The pause never marks the account throttled, so
      // selection keeps choosing it.
      // Not for a request-scoped 429: the account is fine, and the pause is
      // exactly the fleet-wide stall #288 describes.
      if (!requestScoped) {
        accountManager.pauseAccount(account.index,
          Math.min(retryAfter, RATE_LIMIT_ABSORB_MAX_SECONDS), admittedLoad);
      }

      // A re-check keeps the pause but neither waits nor sends again: the
      // request ends with the pool's answer (W3x r1 #4, upstream a10aab7).
      if (creditsRecheck) {
        ctx.tried.add(account);
        if (clientGone(res)) { ctx.abandoned = true; return; }
        return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, route);
      }

      // ONE bounded failover hop to an idle sibling (#137, #165, #156).
      //
      // #84's argument against rotating on a rate-limit 429 is that moving a
      // shared burst to the next account just throttles that one too and throws
      // away this account's KV cache. That holds under load. It does not hold
      // when a sibling is sitting idle, which is the case every reporter hit: a
      // three-account fleet stalling for 60s at a time on one throttled account
      // while another was at 9% weekly.
      //
      // So the hop is deliberately not a rotation policy: at most once per
      // request, never onto an account already tried, and never onto one inside
      // its own 429 pause — pauseAccount does not mark an account throttled, so
      // selection would otherwise happily hand back an account that is itself
      // waiting out a 429.
      //
      // The budget is one hop for a specific reason. If the SECOND account is
      // rate-limited too, the limit is almost certainly scoped to the egress IP
      // rather than to either account: every account leaves from the same
      // address, which is the premise the sx.org path below is built on. Hopping
      // further would prove nothing and pay a cold cache each time. After the
      // hop ctx.rateLimitHopped is set, this branch does not run again for this
      // request, and the sx fresh-IP retry and the inline wait take over —
      // which is the right response to an IP-scoped limit.
      //
      // Never for a pinned request (TC_ACCT, /tc-acct/, a session pin): a pin
      // names the one account the client asked for, and docs/routing.md
      // promises it never fails over - a rate limit is handled as for any pin
      // to one account, below. The billing walk along a pin's list is separate
      // (advancePinPastBilling) and unaffected.
      if (ctx.pinnedIndex == null && !ctx.rateLimitHopped && retryCount < maxRetries) {
        // ctx.rolledOff as well as tried: an account a rollover moved this
        // request off was never sent a request, so it is not in `tried`, and
        // hopping back onto it would reverse that decision one step later.
        // pickAlternate, not getActiveAccount: the hop detours THIS request and
        // must leave the fleet cursor where it is (#286).
        const alt = accountManager.pickAlternate(
          indicesOf([...ctx.tried, ...(ctx.rolledOff || []), account]),
          ctx.model, ctx.advisorModel, ctx.provider,
        );
        if (alt && !accountManager.isPaused(alt.index)) {
          ctx.rateLimitHopped = true;
          // Whether the two accounts leave from one address: what the
          // "IP-scoped" reading of a second 429 below rests on.
          ctx.rateLimitHopSharedExit = !routed && !alt.routing;
          ctx.hopTo = alt;
          ctx.tried.add(account);
          console.log(`[TeamClaude] Rate-limit 429 on "${account.name}" — failing over once to idle account "${alt.name}"`);
          if (clientGone(res)) { ctx.abandoned = true; return; }
          return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, route);
        }
      } else if (ctx.rateLimitHopped && requestScoped) {
        // Second headerless 429, on a different account: it followed the
        // request. Nothing here is about either account.
        //
        // That does not make it permanent. Measured on a live fleet: these land
        // about once every 8 minutes on Fable traffic, from four different
        // starting accounts, and the client's own retry usually succeeds — so
        // most are a transient the fleet cannot route around, not a model id
        // upstream refuses. Returning it straight away is what left Claude Code
        // sitting on "will retry in 2m 38s", with nothing in the session
        // transcript to explain the pause.
        //
        // So take one short retry first, on THIS account. Not on a third one:
        // the limit is scoped to neither account, so another hop would pay a
        // cold prompt cache to learn what the first hop already established —
        // the same argument that bounds the hop budget above. ctx.hopTo keeps
        // the attempt on the account it landed on and off the fleet cursor
        // (#286), and `route` keeps its egress, since the wait is the only
        // variable being tested. A fresh IP is a different hypothesis and the sx
        // retry below still owns it: when it is armed it goes first, for free,
        // and this retry takes the attempt after it.
        //
        // ctx.requestScopedRetried is the SAME flag the no-sibling retry below
        // sets: one headerless-429 wait per request, whichever of the two spends
        // it. A request that finds no sibling, retries, and only then finds one
        // to hop onto reaches both sites, and two flags would let it wait twice.
        //
        // Every provider gets it. The wait is one delay of a couple of seconds,
        // once per request and inside the retry budget — far shorter than the
        // inline absorb and the exhaustion hold, which hold every caller alike.
        // A delay of 0 (TEAMCLAUDE_HEADERLESS_429_RETRY_DELAY_MS=0) turns the
        // retry off and the 429 goes back at once.
        const retryDelayMs = resolveHeaderless429RetryDelayMs();
        if (retryDelayMs > 0 && !ctx.requestScopedRetried && !switchingToSx && retryCount < maxRetries
          && !res.headersSent && !clientGone(res) && !ctx.signal?.aborted) {
          // Once per request: a retry that is refused too has made the point.
          ctx.requestScopedRetried = true;
          console.log(`[TeamClaude] 429 followed the request onto "${account.name}" with no rate-limit headers — retrying it once on the same account in ${retryDelayMs}ms`
            + (refusal ? ` (${safeLine(refusal)})` : ''));
          await waitForRetry(retryDelayMs, ctx.signal);
          if (clientGone(res)) { ctx.abandoned = true; return; }
          // An account removed during the wait (index -1, removeAccount) takes
          // its retry with it. Not onto a third account, as above: the refusal
          // it gave goes back to the client below. (Upstream 51eeb84.)
          if (account.index >= 0) {
            ctx.hopTo = account;
            return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, route);
          }
          console.log(`[TeamClaude] "${safeLine(account.name, 64)}" was removed during the wait — no retry`);
        }
        console.log(`[TeamClaude] 429 followed the request onto "${account.name}" with no rate-limit headers — it is about the request, not the accounts; returning it to the client`
          + (refusal ? ` (${safeLine(refusal)})` : ''));
      } else if (ctx.rateLimitHopped) {
        // Second 429 this request, on a different account. Say so once: the
        // operator chasing "why is my fleet throttled" is looking for exactly
        // this, and it points at the egress IP rather than at the accounts.
        console.log(ctx.rateLimitHopSharedExit
          ? '[TeamClaude] Second account rate-limited too — the limit looks IP-scoped, not per-account'
            + (sx?.useOn429() ? '' : ' (sx.org mode "429" would retry from a fresh egress IP)')
          // Per-account routing gave the two different exits, so one address
          // being limited is the one thing this cannot be.
          : '[TeamClaude] Second account rate-limited too. They leave through different exits (per-account routing), so this is not one IP-scoped limit');
      }

      // sx fresh-IP retry (still the same account) takes precedence over waiting.
      // Bounded by retryCount like the inline-wait path below, so a persistently
      // 429ing upstream can't loop forever through sx.
      if (switchingToSx && retryCount < maxRetries) {
        console.log(`[TeamClaude] 429 on "${account.name}" — retrying via sx.org (fresh egress IP)`);
        if (clientGone(res)) { ctx.abandoned = true; return; }
        return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, nextUseSx);
      }

      // A request-scoped 429 goes back to the client now. The hop above (and
      // the sx retry, for the IP-scoped case that might present the same way)
      // has had its chance; a second account saying the same thing about the
      // same request is the answer, and waiting a fabricated 60s to hear it a
      // third time is the other half of #288. With no sibling to hop to, one
      // short retry covers a momentary blip, and then it is the client's turn.
      if (requestScoped) {
        // The same number as the post-hop retry above, and the same one-wait
        // budget: one phenomenon, one delay, one env var to move both — and 0
        // switches this retry off along with that one.
        const retryDelayMs = resolveHeaderless429RetryDelayMs();
        if (retryDelayMs > 0 && !ctx.rateLimitHopped && !ctx.requestScopedRetried && retryCount < maxRetries) {
          ctx.requestScopedRetried = true;
          console.log(`[TeamClaude] 429 with no rate-limit headers on "${account.name}" — retrying once in ${retryDelayMs}ms${refusal ? ` (${safeLine(refusal)})` : ''}`);
          await waitForRetry(retryDelayMs, ctx.signal);
          if (clientGone(res)) { ctx.abandoned = true; return; }
          return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, nextUseSx);
        }
        ctx.status = 429;
        if (!res.headersSent && !clientGone(res)) {
          // No retry-after: upstream gave none, and inventing one would tell the
          // client to wait for a limit that does not exist. Its own backoff applies.
          res.writeHead(429, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: refusal || 'Upstream refused this request (429) without rate-limit headers.' } }));
        }
        return;
      }

      // Absorb short waits inline on the same account — the client never sees the
      // 429. Bounded by retryCount (maxRetries = account count) so a persistently
      // rate-limited account can't loop forever tying up the connection.
      if (retryAfter <= RATE_LIMIT_ABSORB_MAX_SECONDS && retryCount < maxRetries) {
        console.log(`[TeamClaude] Rate-limit 429 on "${account.name}" — waiting ${retryAfter}s, retrying same account (no switch)`);
        await waitForRetry(retryAfter * 1000, ctx.signal);
        if (clientGone(res)) { ctx.abandoned = true; return; }
        return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, nextUseSx);
      }

      // Longer retry-after (or retries exhausted): don't hold the connection and
      // don't rotate — surface the 429 with retry-after so the client backs off.
      // The pause above keeps other requests off this account meanwhile.
      // With failover on and no other account able to serve, a long retry-after
      // is the fleet being out, not a blip: answer from the local model now.
      // Short retries that merely ran out keep the hysteresis wait.
      // With no other account able to serve, the dry-pool path offers a banked reset first and only then
      // the stand-in (2026-11-16 12:26): send this request there once, keeping the "fleet is out, not a
      // blip" verdict for its failover decision.
      if (ctx.pinnedIndex == null && !ctx.resetRedeemTried && retryCount < maxRetries
        && (ctx.provider || DEFAULT_PROVIDER) === DEFAULT_PROVIDER && hooks.redeemClaudeResetForPool
        && !accountManager.accounts.some((/** @type {any} */ a) => accountManager._isAvailable(a, ctx.model, ctx.advisorModel) && !accountManager.isPaused?.(a.index))) {
        ctx.failoverImmediate = retryAfter > RATE_LIMIT_ABSORB_MAX_SECONDS;
        return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, nextUseSx);
      }
      // A long retry-after takes this seat out of the overflow's live count for the rest of THIS request (liveSeatsFor).
      if (retryAfter > RATE_LIMIT_ABSORB_MAX_SECONDS) (ctx.longLimited ||= new Set()).add(account);
      if (await maybeApiOverflow(req, res, body, ctx, accountManager)) return;
      if (await maybeFailover(req, res, body, ctx, accountManager, { immediate: retryAfter > RATE_LIMIT_ABSORB_MAX_SECONDS })) return;
      console.log(`[TeamClaude] Rate-limit 429 on "${account.name}" — retry-after ${retryAfter}s over inline cap; returning 429 to client (no switch)`);
      ctx.status = 429;
      if (claudeOnlyClient(ctx) && !res.headersSent && !clientGone(res)) { claudeOnlyUnavailable(res, ctx, retryAfter, `Rate limited; retry in ${retryAfter}s.`); return; }
      if (!res.headersSent && !clientGone(res)) {
        res.writeHead(429, { 'Content-Type': 'application/json', 'retry-after': String(retryAfter) });
        res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: `Rate limited; retry in ${retryAfter}s.` } }));
      }
      return;
    }

    // A 401 means the credential we injected was rejected. For an OAuth account
    // that usually means the access token was revoked BEFORE its clock expiry —
    // something else refreshed the same token family, so upstream reports it
    // revoked while it still looks fresh locally. ensureTokenFresh's expiry
    // check cannot see that (it only compares the clock), so the account would
    // otherwise keep serving a dead token until the token aged out, and every
    // request in between would surface a 401 to the client with no recovery.
    // Force one refresh and retry. If the refresh is itself rejected the refresh
    // token is dead too: ensureTokenFresh marks the account errored, and the
    // retry's status check rotates to another account. Bounded to one re-auth
    // per account per request, so a genuinely dead credential surfaces the 401
    // instead of looping.
    // Upstream 5xx — 529 "Overloaded" above all (#156). This is the provider
    // saying it cannot serve right now, not anything about this account'"'"'s quota,
    // so surfacing it to the client turns a provider-side transient into a
    // client-visible failure — and Claude Code'"'"'s own retry loop then re-piles the
    // same load onto the same account.
    //
    // One hop, on the same budget and for the same reason as the 429 path above:
    // if a second account is overloaded too, it is the provider that is
    // overloaded, not the account, and walking the fleet would just spend every
    // account'"'"'s cache discovering that. After the hop the response goes to the
    // client as it does today, with its own retry-after intact.
    // A family at capacity (529) for an allowed client: serve it as the
    // fallback model instead of the error, once per request (JP: "and ii for
    // sure"). Ahead of the generic 5xx hop, which would only try the same
    // model again on another account.
    if (upstreamRes.status === 529 && !res.headersSent && !creditsRecheck) {
      const fell = await familyFallback(req, res, body, accountManager, upstream, retryCount, hooks, reqId, ctx, logDir, sx, route, account, upstreamRes, 'capacity');
      if (fell) return;
    }
    // A re-check's 5xx ends the request with the pool's answer, no hop (W3x r1 #4).
    if (creditsRecheck && upstreamRes.status >= 500 && !res.headersSent) {
      await upstreamRes.body?.cancel();
      ctx.tried.add(account);
      if (clientGone(res)) { ctx.abandoned = true; return; }
      return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, route);
    }
    // Never for a pinned request, as for the 429 hop above.
    if (ctx.pinnedIndex == null && upstreamRes.status >= 500 && !res.headersSent && !ctx.serverErrorHopped && retryCount < maxRetries) {
      // Same exclusion as the 429 hop, and the same cursor-preserving pick.
      const alt = accountManager.pickAlternate(
        indicesOf([...ctx.tried, ...(ctx.rolledOff || []), account]),
        ctx.model, ctx.advisorModel, ctx.provider,
      );
      if (alt && !accountManager.isPaused(alt.index)) {
        await upstreamRes.body?.cancel();
        ctx.serverErrorHopped = true;
        ctx.hopTo = alt;
        ctx.tried.add(account);
        console.log(`[TeamClaude] Upstream ${upstreamRes.status} on "${account.name}" — failing over once to "${alt.name}"${ofClient(ctx.client)}`);
        if (clientGone(res)) { ctx.abandoned = true; return; }
        return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, route);
      }
    }

    // A model this account cannot serve (family-policy.js isFamilyRefusal): a
    // 403 permission_error that names the model, on a Mythos or Fable request.
    // It benches THAT exact model on this account — never the family, so a
    // made-up id cannot take a real one out, and never the account-wide
    // entitlement cooldown below, which would stop it serving Opus too — and
    // the request moves on: to another account that can serve it, else (for a
    // client allowed the family, with rationing on) to the family's fallback
    // model, else the refusal goes to the client as it came.
    if (upstreamRes.status === 403 && !res.headersSent) {
      // The family models this attempt actually SENT (after the account's
      // modelMap and every gate), main and advisor, plus what the client asked.
      const sentIds = [...new Set([parseRequestModel(sendBody), parseAdvisorModel(sendBody), ctx.model, ctx.advisorModel])]
        .filter((m) => typeof m === 'string' && FAMILIES.some((d) => isFamilyModel(d.name, m)))
        .sort((x, y) => String(y).length - String(x).length);   // the most specific id first
      if (sentIds.length) {
        const responseBody = await readErrorBody(upstreamRes.body).catch(() => null);
        // The refused model is the one upstream NAMES — so a Fable advisor's
        // refusal never benches the Mythos main model, or the other way round.
        // An organisation-policy refusal is about the account, not the model:
        // it keeps its own path (the entitlement cooldown) below.
        const famModel = isOAuthEntitlementDenied(responseBody) ? null
          : sentIds.find((m) => isFamilyRefusal(upstreamRes.status, responseBody, m)) ?? null;
        const fam = famModel ? FAMILIES.find((d) => isFamilyModel(d.name, famModel)) : null;
        if (fam && famModel) {
          const until = /** @type {any} */ (accountManager).markModelDenied(account.index, famModel);
          ctx.tried.add(account);
          // Tried for THIS family only: a fallback to another model may use it.
          (ctx.familyRefusedTried ??= new Set()).add(account);
          console.log(`[TeamClaude] ${fam.label} model ${safeLine(famModel, 64)} refused on "${account.name}" (403) — skipping it for that model until ${new Date(until).toISOString()}`);
          const am = /** @type {any} */ (accountManager);
          const another = am.accounts.some((/** @type {any} */ a) => !ctx.tried.has(a) && am._isAvailable(a, ctx.model, ctx.advisorModel));
          if (another && retryCount < maxRetries) {
            if (clientGone(res)) { ctx.abandoned = true; return; }
            return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, route);
          }
          const fell = await familyFallback(req, res, body, accountManager, upstream, retryCount, hooks, reqId, ctx, logDir, sx, route, account, null, 'refused', fam.name);
          if (fell) return;
          // Nothing to move to: the client gets upstream's own answer.
          logRequestHead();
          ctx.status = upstreamRes.status;
          noteErrorType(ctx, upstreamRes.status, responseBody, upstreamRes.headers.get('content-type'));
          res.writeHead(upstreamRes.status, { 'Content-Type': 'application/json' });
          res.end(responseBody ?? '');
          return;
        }
        // Not a model refusal: hand the already-read body to the 403 path below.
        upstreamRes = new globalThis.Response(responseBody, { status: upstreamRes.status, headers: upstreamRes.headers });
      }
    }

    // A 403 ("Request not allowed") is upstream refusing THIS account outright —
    // not a stale token a refresh could fix, and not anything the client sent.
    // The client never sees the credential we inject, so it cannot act on the
    // rejection; Claude Code reads a 403 as "your session is dead", drops its
    // own login and asks for a re-login over an account problem it has no part
    // in. Skip the account for the rest of this request and fail over. With no
    // account left, the no-account branch reports a proxy error instead.
    if (upstreamRes.status === 403 && !res.headersSent) {
      const responseBody = await readErrorBody(upstreamRes.body);
      // Except a scope 403: the account is fine, its token just cannot reach
      // this endpoint. A `claude setup-token` token is inference-only, so
      // Claude Code's bootstrap, settings and connector-registry calls draw one
      // on every such account. Failing over walked the whole fleet for each of
      // them and moved the shared cursor every time, taking running sessions
      // off the account they were on. Those calls are the client's own, like
      // the identity plane, so they go out once more on the client's own
      // credential. GET only: those calls are, and a completion never is, so
      // the client's login is never spent on inference. A pin keeps its
      // account for every request, as before.
      if (req.method === 'GET' && ctx.pinnedIndex == null
          && account.type === 'oauth' && providerOf(account) === DEFAULT_PROVIDER && !account.upstream
          && responseBody != null && isOAuthScopeInsufficient(responseBody)
          && hasOwnBearer(req, ctx.proxyConfig)) {
        ctx.account = '(client credential)';
        await relayOnClientCredential(req, res, upstream, sx, route, ctx);
        return;
      }
      const entitlementDenied = account.type === 'oauth'
        && responseBody != null
        && isOAuthEntitlementDenied(responseBody);
      const deniedUntil = entitlementDenied
        ? accountManager.markEntitlementDenied(account.index, { detail: upstreamErrorMessage(responseBody), epoch: entitlementEpoch })
        : null;
      const verification = account.type === 'oauth' && responseBody != null
        ? oauthVerificationHold(responseBody)
        : null;
      if (verification) (ctx.verificationHold ??= new Map()).set(account, verification.url);
      recordRefusal(ctx, account, 403);
      if (entitlementDenied) (ctx.entitlementDeniedAccounts ??= new Set()).add(account);
      ctx.tried.add(account);
      const denials = account.entitlementDenial?.count || 0;
      const cooldown = deniedUntil
        ? `; OAuth entitlement cooldown until ${new Date(deniedUntil).toISOString()}${denials > 1 ? `, ${denials} in a row` : ''}`
        : '';
      console.error(verification
        ? `[TeamClaude] 403 on "${account.name}"; upstream requires identity verification, so the credential is valid and re-login will not help${verification.url ? ` — complete it at ${verification.url}` : ''}`
        : `[TeamClaude] 403 on "${account.name}"; upstream refused the account credential${cooldown}`);
      return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, route);
    }

    // On a re-check the token is refreshed for later requests and not sent
    // again: the attempt after it is terminal (W3x r1 #4).
    if (upstreamRes.status === 401 && account.type === 'oauth' && account.refreshToken
        && (creditsRecheck || retryCount < maxRetries) && !ctx.reauthed.has(account)) {
      ctx.reauthed.add(account);
      await upstreamRes.body?.cancel();
      console.log(`[TeamClaude] 401 on "${account.name}" — token rejected; forcing refresh${creditsRecheck ? '' : ' and retrying'}`);
      await accountManager.ensureTokenFresh(account.index, true);
      if (clientGone(res)) { ctx.abandoned = true; return; }
      return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, route);
    }

    // A 401 the branch above did not take, or one that came BACK after it. The
    // re-auth is gated on a stored refresh token, so an OAuth account without
    // one, and every API-key account, had no 401 handler at all: the answer was
    // relayed, the account stayed `active`, and the next request picked it
    // again — measured as 4,124 consecutive 401s from one account over twenty
    // hours while three healthy siblings served none of them (#412). Like the
    // 403 above, the client must not see it: Claude Code reads a 401 as its own
    // login having died. So the account is skipped for this request and the
    // request fails over. It also leaves rotation when nothing here can
    // repair it: an OAuth account with no refresh token to try, for good, and an
    // API key for a cooldown that lengthens while it keeps being rejected — a
    // gateway answers 401 with a good key when its own upstream is down (#473;
    // see markCredentialRejected).
    // An account that DOES hold one only fails over. Its second 401 can be stale
    // news — the forced refresh is suppressed for a short floor after a
    // successful one (the refresh-storm guard), so the retry may have gone out
    // on the same token — and a later request gets to try the refresh again.
    //
    // Except a scope 401 ("OAuth token lacks a scope this endpoint accepts",
    // `error.reason: oauth_scope_insufficient`). It says the token cannot reach
    // this endpoint, not that the token is dead: an inference-only long-lived
    // token draws one on a client call such as /v1/privacy-consents/checkup,
    // and the same call on every other such account draws the same answer.
    // Taking each account out of rotation for it emptied the whole pool on one
    // background request, every six hours (#795). So the account stays in
    // rotation and the request does not walk the fleet. An unpinned GET goes
    // out once more on the client's own credential, as a scope 403 does (see
    // the 403 branch above); anything else gets the 401 as upstream sent it,
    // since no other account would answer it differently.
    //
    // The body is read, bounded, for that check and so the log can say why
    // upstream refused: without it a token benched here leaves nothing to tell
    // a dead token from a refusal about something else.
    if (upstreamRes.status === 401 && !res.headersSent) {
      const responseBody = await readErrorBody(upstreamRes.body);
      const upstreamMessage = responseBody != null ? upstreamErrorMessage(responseBody) : null;
      const said = upstreamMessage ? ` (upstream: ${upstreamMessage})` : '';
      // Fork (W2f r1): a native Anthropic login only. Another provider's or a backend's 401
      // keeps its own handling, whatever its body says.
      if (account.type === 'oauth' && providerOf(account) === DEFAULT_PROVIDER && !account.upstream
          && responseBody != null && isOAuthScope401(responseBody)) {
        console.error(`[TeamClaude] 401 on "${safeLine(account.name, 64)}" for ${safeLine(String(req.url || '').split('?')[0], 120)}: its token lacks a scope this endpoint accepts; the account stays in rotation${said}`);
        if (req.method === 'GET' && ctx.pinnedIndex == null && hasOwnBearer(req, ctx.proxyConfig)) {
          ctx.account = '(client credential)';
          await relayOnClientCredential(req, res, upstream, sx, route, ctx);
          return;
        }
        // Relayed below like any other answer, from the bytes already read.
        upstreamRes = new globalThis.Response(responseBody, { status: upstreamRes.status, headers: upstreamRes.headers });
      } else {
        if (account.type !== 'oauth' || !account.refreshToken) {
          accountManager.markCredentialRejected(account.index, account.type !== 'oauth'
            ? 'upstream rejected its API key (401)'
            : 'upstream rejected its token (401) and it has no refresh token');
        }
        recordRefusal(ctx, account, 401);
        ctx.tried.add(account);
        console.error(`[TeamClaude] 401 on "${safeLine(account.name, 64)}"; failing over to another account${said}`);
        if (clientGone(res)) { ctx.abandoned = true; return; }
        return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, route);
      }
    }

    // The ChatGPT backend answers a Codex Responses stream with no Content-Type
    // at all (issue #456). Keyed on the header alone, such a reply took the
    // buffered branch: the client saw nothing until the turn was over, and the
    // usage booking, which lives on the streaming branch, never ran. A headerless
    // success to a request that asked for a stream is relayed as one, and told
    // so (when the response headers are built below), since the client keys on
    // the same header. Computed here, before the peek, because the peek keys on
    // the same reading — a headerless Codex stream is exactly where the
    // in-band refusal arrives — and reused by the relay after it.
    let contentType = upstreamRes.headers.get('content-type') || '';
    const streamAssumed = !contentType && upstreamRes.status < 400 && ctx.streamRequested;
    if (streamAssumed) contentType = 'text/event-stream';
    const isStreaming = contentType.includes('text/event-stream');
    // The body the relay reads: the upstream's own, or, after a released peek,
    // the same bytes replayed ahead of the rest of the same stream.
    let upstreamBody = upstreamRes.body;

    // The 5xx hop above never sees "the selected model is at capacity": the
    // Responses API answers it with a 200, opens the stream, and reports the
    // refusal as an event in the body before any output (see peekStreamFailure).
    // Same hop, same budget, same reason — a second account refusing the same
    // way is the provider talking, not the account — keyed on the first
    // decisive event instead of the status. The sibling is picked first so a
    // request with nowhere to hop to is never held for nothing. Never for a
    // pinned request, as for the 429 hop above.
    if (!creditsRecheck && ctx.pinnedIndex == null && isStreaming && upstreamRes.status < 400 && upstreamBody && !res.headersSent
        && !ctx.streamFailureHopped && retryCount < maxRetries) {
      const alt = accountManager.pickAlternate(
        indicesOf([...ctx.tried, ...(ctx.rolledOff || []), account]),
        ctx.model, ctx.advisorModel, ctx.provider,
      );
      if (alt && !accountManager.isPaused(alt.index)) {
        const peeked = await peekStreamFailure(upstreamBody);
        upstreamBody = peeked.body;
        if (peeked.failureCode && !accountManager.isPaused(alt.index)) {
          await peeked.cancel();
          ctx.streamFailureHopped = true;
          ctx.hopTo = alt;
          ctx.tried.add(account);
          console.log(`[TeamClaude] Stream failed inside a ${upstreamRes.status} on "${account.name}" (${peeked.failureCode}) — failing over once to "${alt.name}"${ofClient(ctx.client)}`);
          if (clientGone(res)) { ctx.abandoned = true; return; }
          return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, route);
        }
        // The hold was real time, and the client may have left during it.
        if (clientGone(res)) { await peeked.cancel(); ctx.abandoned = true; return; }
      }
    }

    // Log the request head (once) followed by the response headers, streaming
    // to disk from here on.
    logRequestHead();
    getLog()?.write(`\n\n=== RESPONSE ${upstreamRes.status} ===\n${formatHeaders(upstreamRes.headers)}`);

    ctx.status = upstreamRes.status;
    // A request-specific refusal is an answer, not a starving session.
    const deliveredStatus = nonRetryable429 || answeredStatus(upstreamRes.status);

    // Build response headers (see relayableHeaders). updateQuota above already
    // saw the full header set.
    let responseHeaders = relayableHeaders(upstreamRes.headers, ctx);
    // The pool's verdict, not this seat's (see poolUnifiedHeaders): while the
    // request's family has a live seat, the client is told `allowed` with no
    // per-seat reset or warning. Counted only when a unified header is present,
    // and after updateQuota above, so this seat's own response is in the count.
    // A hard pin (/tc-acct/, TC_ACCT, `switch --session`) is left alone: rotation
    // cannot move it, so its seat's own limit is the true one for it.
    if (upstreamRes.status < 400
        && ctx.pinnedIndex == null
        && Object.keys(responseHeaders).some((k) => k === POOL_STATUS_HEADER || isPoolDroppedHeader(k))
        && accountManager.liveSeatsForModel(ctx.model) > 0) {
      responseHeaders = poolUnifiedHeaders(responseHeaders);
    }

    // A headerless stream is told it is one (see `streamAssumed` above).
    if (streamAssumed) responseHeaders['content-type'] = contentType;

    // A backend's probed windows, stated for the client only (see
    // backendQuotaHeaders): updateQuota above already ran on the upstream's
    // own headers, and an upstream that states its own unified quota is left
    // alone rather than mixed with ours. An error response gets nothing: its
    // `status: allowed` would be a verdict the proxy never made.
    if (ctx.synthesizeQuota === true && upstreamRes.status < 400
        && !Object.keys(rateLimitHeaders).some(k => k.startsWith('anthropic-ratelimit-unified-'))) {
      Object.assign(responseHeaders, backendQuotaHeaders(account.quota?.backend?.windows));
    }

    res.writeHead(upstreamRes.status, responseHeaders);

    // The catch block's retry is guarded by `!res.headersSent`, so a stay
    // confirmed once the headers are out has no retry behind it.
    if (upstreamRes.status < 400) {
      accountManager.confirmStay(account, restingGen, ctx.pinKey, ctx.provider);
    }

    if (!upstreamBody) {
      const l = getLog();
      if (l) { l.body('RESPONSE BODY', null); l.end(); }
      res.end();
      ctx.delivered = deliveredStatus;
      return;
    }

    // A 200 stream that reported its own failure (streamResponse): relayed
    // whole, but not a completion.
    /** @type {string|null} */
    let streamFailed = null;
    if (isStreaming) {
      // Stream each chunk straight to the log as it is relayed — never hold the
      // whole (potentially ~1M-token) SSE body in memory.
      const l = getLog();
      const bw = l ? l.bodyWriter('RESPONSE BODY (streamed)', contentType) : null;
      try {
        ({ failed: streamFailed } = await streamResponse(upstreamBody, res, account, accountManager, bw, ctx.onUsage, ctx.pinKey, ctx.model, ctx.onMessage, ctx.onTokens));
        // Reached only when the stream completed. A stream that dies upstream
        // throws out of streamResponse, so it never marks itself delivered —
        // which is the failure the token counters cannot see, since a stream
        // that emitted message_start has already recorded a usage report.
        if (clientGone(res)) ctx.abandoned = true;
        // A provider-side failure the stream reported (PROVIDER_FAILURE_CODES) is
        // the 5xx or 429 it would have been as a status (answeredStatus): nothing
        // came back, and the session tracker counts it so. A request fault the
        // stream reported is still an answer, as a 4xx is.
        else ctx.delivered = deliveredStatus && !(streamFailed != null && PROVIDER_FAILURE_CODES.has(streamFailed));
      } finally {
        // Also on the failure path: without the note a capped body reads as a
        // stream that simply stopped, which is the other thing that happens here.
        bw?.end();
      }
      l?.end();
    } else {
      const buf = await readResponseBytes(upstreamRes, undefined, { method: req.method, idleMs: resolveHeldAnswerIdleTimeout(account) });   // bounded (scan F7) and timed (607ecd2); a native fetch Response too
      // The error body is already in hand here, so naming its type for the
      // activity line costs one bounded parse and touches nothing the client
      // gets: the status and headers are out already (noteErrorType). A stream
      // is never buffered for this.
      noteErrorType(ctx, upstreamRes.status, buf, contentType);
      extractUsageFromBody(buf, account.index, accountManager, ctx.onUsage, ctx.pinKey, ctx.model, ctx.onMessage, ctx.onTokens);
      const l = getLog();
      if (l) { l.body('RESPONSE BODY', buf, contentType); l.end(); }
      res.end(buf);
      ctx.delivered = deliveredStatus;
    }
    // An entitlement denial needs more than a 2xx header: a completion, not a
    // side endpoint or a redirect, delivered whole - and not a stream that
    // reported its own failure, of any kind. Such a stream reaches the relay
    // whenever the peek above does not hop on it, among them: a pin (the peek
    // is skipped), no sibling, a code not worth a hop, a failure after the
    // first event, the stream relayed after the one hop, a peek bound running
    // out. Short of the pin, which hopped before this change, each of those
    // used to clear the denial: a pinned account's live cooldown, and for any
    // request the escalation count of a cooldown that had run out. Counted
    // conservatively, even after output: the cooldown then ends on its own step.
    if (ctx.delivered && streamFailed == null && upstreamRes.status >= 200 && upstreamRes.status < 300
        && isCompletionPath(classificationPath(req.url))) {
      accountManager.clearEntitlementDenied(account, entitlementEpoch);
      accountManager.clearFamilyRefused(account, ctx.model, familyHoldEpoch);
      accountManager.clearFamilyRefused(account, ctx.advisorModel, familyHoldEpoch);
    }
  } catch (err) {
    // Two of the things that can throw here are not upstream errors at all:
    // the client left (the request's signal cancelled a wait or the request
    // itself), and the proxy's own upstream admission gate turned the request
    // away. Both still go through the log block below, so the request-log
    // file is closed on every exit from this catch — they are only classified
    // after it.
    const clientLeft = err?.code === 'TEAMCLAUDE_CLIENT_GONE';
    const overloaded = err?.code === 'TEAMCLAUDE_UPSTREAM_OVERLOADED';
    // The account's own routing proxy, not the upstream: hold the account out
    // of rotation briefly so the requests behind this one do not each pay the
    // same connect failure, and fail this one over below (isTransientUpstreamError).
    const routingFailed = isRoutingFailure(err);
    if (clientLeft) console.log(`[TeamClaude] Client disconnected while waiting on "${account.name}" — upstream request cancelled${ofClient(ctx.client)}`);
    else if (overloaded) console.error(`[TeamClaude] Upstream admission queue full (${describeConnectError(err)}) — 503 to the client, no account rotation${ofClient(ctx.client)}`);
    else if (routingFailed) {
      const until = accountManager.markRoutingFailed(account.index);
      const hold = until ? `; out of rotation for ${Math.max(1, Math.round((until - Date.now()) / 1000))}s` : '';
      // err.message, not describeConnectError: that prefers the cause, which
      // is the bare socket error and does not say a routing proxy was involved.
      console.error(`[TeamClaude] Routing proxy failed for account "${safeLine(account.name, 64)}" (${describeRouting(account.routing) || 'routing'}): ${safeLine(err instanceof Error ? err.message : String(err), 300)}${hold}${ofClient(ctx.client)}`);
    } else console.error(`[TeamClaude] Upstream error (account "${account.name}"): ${describeConnectError(err)}${ofClient(ctx.client)}`);

    logRequestHead();
    const l = getLog();
    if (l) { l.write(`\n\n=== ERROR ===\n${err.stack || err.message}`); l.end(); }

    if (clientLeft) {
      // Observed here, so marked here: neither an answer nor a starvation.
      ctx.abandoned = true;
      ctx.status = 499;
      return;
    }
    if (overloaded) {
      // Local saturation is not an account error: no failover (every account
      // shares the same origin gate, and another attempt only adds load), no
      // sidelining, and the row is not attributed to the account it never
      // reached. A 503 with Retry-After lets the client back off briefly.
      ctx.status = 503;
      ctx.account = '(upstream queue full)';
      if (!res.headersSent && !clientGone(res)) {
        res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '1' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Proxy upstream queue is full; retry shortly.' } }));
      }
      return;
    }

    // Would failing over dial anywhere else? Only an untried account pointing at
    // a different `upstream` makes that true, and it is what decides whether a
    // name-resolution failure is worth retrying elsewhere.
    //
    // "Anywhere else" means an account that could actually serve THIS request:
    // selection gates on routes and the disabled flag, so a different-host
    // account this request can never legally route to gives failover nothing to
    // reach. The check reuses the manager's own eligibility predicate rather
    // than restating route logic — and deliberately not getActiveAccount, which
    // can arm the probe cooldown as a side effect. Hosts are compared by
    // hostname, so a port or path difference does not masquerade as a second
    // host.
    //
    // A pinned request never fails over at all: once the pinned account has
    // been tried, selection returns null and the caller sends the informative
    // pinned-unavailable 429. Counting a pin as "somewhere else to go" keeps a
    // host failure on that path instead of a bare reset.
    //
    // The advisor model is deliberately NOT part of the eligibility check:
    // when no account satisfies both models, getActiveAccount degrades to
    // executor-only routing, so failover reaches every executor-eligible
    // account. Gating on the advisor here would call a reachable healthy host
    // "nowhere to go" and reset a request that selection would have served.
    // The scan is deliberately blind to the probe fallback (a soft-exhausted
    // other-host account it rejects could still be probed) — conservative, and
    // self-healing: probes from other requests refresh the stale quota.
    // A re-check that failed in transport ends with the pool's answer, as any
    // other failed re-check does (W3x r1 #4).
    if (creditsRecheck && !res.headersSent) {
      ctx.tried.add(account);
      return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, route);
    }

    const hostOf = (u) => { try { return new URL(u).hostname; } catch { return u; } };
    const thisHost = hostOf(account.upstream || upstream);
    const otherHostAvailable = ctx.pinnedIndex != null || accountManager.accounts.some(a =>
      a.index !== account.index && !ctx.tried.has(a) &&
      hostOf(a.upstream || upstream) !== thisHost &&
      accountManager._isAvailable(a, ctx.model));
    const isTransient = isTransientUpstreamError(err, { otherHostAvailable });

    // Transient network errors (including a stale-socket headers/body timeout):
    // close the connection and let the client retry. Failing over to another
    // account would not help (the poisoned fetch pool is process-wide), but the
    // fast failure lets Node evict the dead socket so the retry reconnects
    // cleanly. If headers were already sent (a mid-stream body timeout), destroy
    // is the only option — the client sees a broken response and retries.
    if (isTransient) {
      ctx.proxyClosed = true;
      res.destroy();
      return;
    }

    // Any other thrown error is a transport/stream failure, NOT proof the
    // account's credentials are bad — a bad credential comes back as a 401
    // *response*, never a throw. So don't sideline the account (that would drop
    // a healthy account from rotation until a credential change). Instead skip
    // it for the rest of THIS request only and fail over to another account.
    if (retryCount < maxRetries && !res.headersSent) {
      ctx.tried.add(account);
      return forwardRequest(req, res, body, accountManager, upstream, retryCount + 1, hooks, reqId, ctx, logDir, sx, route);
    }
    ctx.status = 502;

    if (!res.headersSent) {
      // Generic on purpose, as relayStream's 502 already is: the described
      // error names the resolved upstream hosts and ports (per-account
      // upstreams included), which is the operator's business — it went to
      // the log above — and not the client's.
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        type: 'error',
        error: { type: 'proxy_error', message: 'Upstream error; see the proxy log' },
      }));
    } else if (!res.writableEnded) {
      // Error after headers were already sent (mid-stream) and it wasn't
      // classified transient: we can't send a status or fail over, and
      // streamResponse deliberately skipped res.end(). Destroy so the client
      // sees a broken response and retries instead of hanging on an open socket.
      ctx.proxyClosed = true;
      res.destroy();
    }
  } finally {
    // Outside-spend attribution counts this account as busy from dispatch until
    // the response has fully ended, streams included (#475).
    if (activityOpened) accountManager.endActivity(account.index);
  }
}

// Idle deadline for the RESPONSE BODY, complementing the headers timeout in
// upstream-fetch.js. The headers guard only covers time-to-first-byte; once
// headers arrive it is disarmed, so a network drop AFTER the stream starts would
// otherwise hang the read forever (the SSE completion just goes silent mid-way).
// This watchdog resets on every chunk, so a long but healthy stream is never
// cut — it fires only when the socket produces nothing for the whole window,
// converting a mid-stream hang into a fast failure that evicts the dead socket
// (reader.cancel destroys the underlying connection on both the direct-fetch and
// the sx-tunnel path, since both hand back a web ReadableStream). It times the
// reads of a body being relayed (streamResponse) or held whole
// (readResponseBytes' idleMs; the forward path's hold may wait longer, see
// resolveHeldAnswerIdleTimeout). Override with TEAMCLAUDE_UPSTREAM_BODY_TIMEOUT_MS.
const DEFAULT_BODY_IDLE_TIMEOUT_MS = 120_000;

// The longest delay setTimeout keeps: it holds the delay in a signed 32-bit
// integer and fires one past it after 1 ms, which cut every body at once under
// a setting meant to disable the deadline in practice. So a larger setting is
// read as this (about 24.8 days). Upstream 607ecd2.
const MAX_TIMER_MS = 2 ** 31 - 1;

export function resolveBodyIdleTimeout() {
  const env = Number(envVar('UPSTREAM_BODY_TIMEOUT_MS'));
  return env > 0 ? Math.min(env, MAX_TIMER_MS) : DEFAULT_BODY_IDLE_TIMEOUT_MS;
}

/**
 * How long the forward path's held answer may stay silent (upstream 607ecd2):
 * the longer of the body-idle deadline and the head deadline the same request
 * was given (the operator's TEAMCLAUDE_UPSTREAM_HEADERS_TIMEOUT_MS, else the
 * account provider's default). A `stream:false` completion is silent for as
 * long as the model generates, and a backend may spend that silence after its
 * head instead of before it; the head deadline is what the operator already
 * allows a generation to take in silence. The token-refresh passthrough and the
 * client-credential retry keep the plain body-idle deadline.
 * @param {Record<string, any>} account
 * @returns {number}
 */
export function resolveHeldAnswerIdleTimeout(account) {
  const head = resolveHeadersTimeout(null, defaultHeadersTimeoutFor(account));
  return Math.min(Math.max(resolveBodyIdleTimeout(), head), MAX_TIMER_MS);
}

// Race a single reader.read() against an inactivity deadline. Resolves to the
// read result, or rejects with a transient TEAMCLAUDE_BODY_TIMEOUT if no chunk
// arrives within `ms`. The pending read is abandoned on timeout; the caller
// cancels the reader (evicting the socket) in its finally block.
export function readWithIdleTimeout(reader, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = /** @type {CodedError} */ (new Error(`upstream stream idle for ${ms}ms`));
      err.code = 'TEAMCLAUDE_BODY_TIMEOUT';
      reject(err);
    }, ms);
    timer.unref?.();
  });
  const read = reader.read();
  // If the timeout wins the race, `read` is abandoned; swallow any later
  // rejection so it can't surface as an unhandledRejection.
  read.catch(() => {});
  return Promise.race([read, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Stream an SSE response to the client, parsing usage data along the way.
 *
 * `account` is the serving account itself, not its index. A stream can run for
 * minutes, an account removed meanwhile renumbers the rest in place
 * (removeAccount), and an index taken when the stream began would then book its
 * figures to whichever account slid into the slot. Each figure is booked by the
 * index the account has when it arrives: -1 once it has left, which books
 * nothing to any account. (Upstream 51eeb84.)
 *
 * Resolves to what the stream said about itself: `failed` names the first
 * `error` or `response.failed` event it carried (its code, or the event type
 * when it names none), and is null for a stream that reported no failure. A
 * 200 whose body reports its own failure was relayed whole but completed
 * nothing, and the caller's success bookkeeping needs to know the difference.
 * @param {((usage: Record<string, any>) => void)|null} [onTokens] handed the merged usage booked, for the request ledger
 * @returns {Promise<{ failed: string|null }>}
 */
export async function streamResponse(webStream, res, account, accountManager, bodyWriter, onUsage = null, pinKey = null, model = null, onMessage = null, onTokens = null) {
  const reader = webStream.getReader();
  // A client that leaves while upstream is silent must not hold the pending
  // read — and with it the upstream socket and its admission permit — until
  // the idle watchdog fires: the clientGone check below runs only after a
  // chunk. Cancelling the reader settles the pending read as done, and the
  // loop exits through the same clientGone break. Optional-chained because
  // tests drive this with a bare Writable.
  const onClose = () => { reader.cancel().catch(() => {}); };
  res.once?.('close', onClose);
  if (clientGone(res)) onClose();
  const idleMs = resolveBodyIdleTimeout();
  const decoder = new TextDecoder();
  let errored = false;
  // The message's usage, merged across its two reports and recorded once below.
  const merged = {};
  // A Responses turn settles both sides on ONE terminal event, so this stream
  // remembers that it did — the incremental counters would book the turn again
  // if a second terminal event arrived. See parseSSEDataLine.
  const responsesTurn = { settled: false };
  /** @type {{ failed: string|null }} */
  const outcome = { failed: null };
  const usage = createSseLineScanner(line => parseSSEDataLine(line, account, accountManager, onUsage, merged, responsesTurn, onMessage, outcome));

  try {
    while (true) {
      const { done, value } = await readWithIdleTimeout(reader, idleMs);
      if (done) break;

      // Client disconnected — stop reading from upstream
      if (clientGone(res)) break;

      // Forward chunk immediately
      const ok = res.write(value);
      // A write the client's socket had to queue is waited out below, but the
      // wait is armed here, before the log's: 'drain' fires once, and one that
      // fired while the relay waited on the log left nothing to wake it, so with
      // a request log on the relay stopped for good at the first chunk that
      // filled the socket (upstream 607ecd2). Both listeners go when either
      // fires: otherwise the un-fired one (usually 'close') stays attached and
      // accumulates one leaked listener per backpressure cycle over a long SSE
      // stream to a slow client.
      const clientDrained = ok ? null : new Promise(resolve => {
        const done = () => { res.off('drain', done); res.off('close', done); resolve(undefined); };
        res.once('drain', done);
        res.once('close', done);
      });

      // Append to the log as it streams (no whole-body buffering)
      if (bodyWriter) bodyWriter.chunk(Buffer.from(value));
      // ...and let the log's disk keep up: a write the file stream had to queue
      // pauses the relay until it drains, so a slow disk bounds memory instead
      // of the stream's buffer absorbing the body. Resolves on error/close too.
      const logPending = bodyWriter?.drain?.();
      if (logPending) await logPending;

      // Parse the SSE data lines for usage tracking, as they arrive. The relay
      // above is done with the chunk by now; this reads it and retains at most
      // one bounded partial line, never the response.
      usage.push(decoder.decode(value, { stream: true }));

      // Handle backpressure — also bail out if client disconnects,
      // because 'drain' will never fire on a destroyed socket
      if (clientDrained) {
        await clientDrained;
        if (clientGone(res)) break;
      }
    }

    // A final data line without a trailing newline.
    usage.push(decoder.decode());
    usage.flush();
  } catch (err) {
    // A mid-stream idle timeout (or any read error) means the upstream went
    // silent after headers. Rethrow to the caller's transient handler, which
    // destroys the client connection so the truncated stream is NOT ended
    // cleanly (a clean res.end() would look like a complete response and
    // suppress the client's retry). reader.cancel() in finally evicts the socket.
    errored = true;
    throw err;
  } finally {
    res.off?.('close', onClose);
    // Record the message once, on every exit path. A stream that died after
    // `message_start` still spent the input it reported, so the merge is written
    // even when no `message_delta` ever arrived. An empty merge is written
    // nowhere rather than written as zeroes: plenty of streams carry no usage at
    // all (a ping and some text deltas, or an upstream error after the headers),
    // and recording those would report an observation that never happened.
    if (Object.keys(merged).length) {
      accountManager.recordTokenUsage(account.index, pinKey, model, merged);
      onTokens?.(merged);
    }
    // Cancel upstream reader to stop consuming data nobody needs (and, on the
    // timeout path, to destroy the dead socket so the pool drops it).
    reader.cancel().catch(() => {});
    if (!errored && !res.writableEnded) res.end();
  }
  return outcome;
}

// The longest line the usage scanner will hold while waiting for its newline.
// A real Anthropic SSE line is a single JSON event of at most a few kilobytes,
// so this sits three orders of magnitude above anything legitimate.
export const SSE_MAX_LINE_CHARS = 1 << 20;

/**
 * A line scanner for the usage parser: `push(text)` hands every complete line
 * to `onLine` as it arrives and retains only the trailing partial one; `flush()`
 * delivers that partial at end of stream.
 *
 * The parser used to accumulate the whole response into one string and drain
 * it on the `\n\n` event boundary. An upstream that sends
 * `text/event-stream` and never a blank line — a stuck or garbage stream, a
 * misbehaving third-party backend — therefore grew that string for the whole
 * response, re-split on every chunk, until V8 aborted the process on its heap
 * limit: uncatchable, and it took every account and every session down with
 * it (#341). The relay never needed the buffer; only the accounting did, and
 * the accounting reads single lines.
 *
 * So the retained state is one line, and even that is bounded: a partial line
 * that outgrows `maxChars` is dropped, and the rest of that line is discarded
 * up to its newline. Only that line's usage figure is lost, which the caller
 * already tolerates; the bytes themselves were relayed before they came here.
 */
export function createSseLineScanner(onLine, maxChars = SSE_MAX_LINE_CHARS) {
  let partial = '';
  let dropping = false; // inside a line already judged too long
  return {
    push(text) {
      let start = 0;
      for (;;) {
        const nl = text.indexOf('\n', start);
        if (nl < 0) break;
        if (!dropping) {
          const line = partial + text.slice(start, nl);
          if (line.length <= maxChars) onLine(line);
        }
        partial = '';
        dropping = false;
        start = nl + 1;
      }
      if (dropping) return;
      partial += text.slice(start);
      if (partial.length > maxChars) { partial = ''; dropping = true; }
    },
    flush() {
      if (!dropping && partial.trim()) onLine(partial);
      partial = '';
      dropping = false;
    },
    /** Characters currently retained, for tests that pin the bound. */
    pending() { return partial.length; },
  };
}

// A streaming response reports its usage twice. `message_start` carries the
// input side, including the two cache fields, with an output figure that is only
// a placeholder. `message_delta` then reports figures that are cumulative for
// the whole message, so every field it carries supersedes the earlier one rather
// than adding to it.
//
// The two counters therefore consume the stream differently. `updateUsage` is
// incremental, so it takes each side at the event that settles it: input at
// `message_start`, output at `message_delta`. `merged` instead accumulates the
// message's final figures for a single `recordTokenUsage` once the stream is
// over. One record per message is what makes double counting unrepresentable
// rather than merely avoided.
//
// A Responses stream (the Codex path) instead reports once, at the end, and in
// OpenAI's own vocabulary — so it is rewritten into Anthropic's disjoint shape
// before it reaches either counter (src/responses-usage.js explains why the two
// disagree). It rides this function rather than a parser of its own because the
// line is ALREADY parsed here: the branch costs a Set lookup on a string, not a
// second pass over the stream. Nothing else would be cheap — a Responses stream
// is mostly text deltas, and the settled figures arrive on one event near the end
// with no header or marker to find it by.
//
/**
 * The value of an SSE `data:` line, or null for any other line. The space after
 * the colon is optional in the SSE format and only one is stripped: Anthropic
 * writes `data: {…}`, but an Anthropic-compatible backend may write `data:{…}`
 * (Kimi does), and its usage and in-band failures must read the same.
 * Exported for tests.
 * @param {string} line
 * @returns {string|null}
 */
export function sseDataPayload(line) {
  if (!line.startsWith('data:')) return null;
  return line.charCodeAt(5) === 32 ? line.slice(6) : line.slice(5);
}

// Reads one `data:` line. Both dialects carry exactly one per event, so a line
// is an event for this purpose, and the scanner above never has to hold more.
/**
 * @param {string} line
 * @param {Record<string, any>} account  the serving account; its index is read at each booking (streamResponse)
 * @param {any} accountManager
 * @param {((inputTokens: number, outputTokens: number) => void)|null} [onUsage]
 * @param {Record<string, any>|null} [merged]
 * @param {{settled: boolean}|null} [responsesTurn] this stream's "already booked" flag
 * @param {((messageId: string) => void)|null} [onMessage] told the id `message_start` names
 * @param {{failed: string|null}|null} [outcome] this stream's first reported failure, set once
 */
function parseSSEDataLine(line, account, accountManager, onUsage = null, merged = null, responsesTurn = null, onMessage = null, outcome = null) {
  const payload = sseDataPayload(line);
  if (payload == null) return;

  try {
    const data = JSON.parse(payload);
    // Either dialect's own failure report, kept apart from the hop decision
    // (peekStreamFailure): any failure counts here, not only the codes worth a
    // hop, and wherever in the stream it arrives.
    if (outcome && outcome.failed == null && (data.type === 'error' || data.type === 'response.failed')) {
      outcome.failed = streamFailureCode(data) ?? data.type;
    }
    if (data.type === 'message_start' && typeof data.message?.id === 'string') onMessage?.(data.message.id);
    if (data.type === 'message_start' && data.message?.usage) {
      accountManager.updateUsage(account.index, data.message.usage.input_tokens, 0);
      onUsage?.(data.message.usage.input_tokens || 0, 0);
      if (merged) Object.assign(merged, data.message.usage);
    } else if (data.type === 'message_delta' && data.usage) {
      accountManager.updateUsage(account.index, 0, data.usage.output_tokens);
      onUsage?.(0, data.usage.output_tokens || 0);
      if (merged) Object.assign(merged, data.usage);
    } else if (!responsesTurn?.settled) {
      // Both sides settle at once here, so unlike the Anthropic branches above
      // this is a single incremental update rather than one per side — and it
      // runs for the FIRST terminal event only. The event names bound what may
      // report, not how often: a backend that re-sent `response.completed`, or a
      // relay that replayed the tail of the stream, would otherwise add the
      // whole turn to the account and per-client counters a second time.
      const usage = responsesEventUsage(data);
      if (usage) {
        if (responsesTurn) responsesTurn.settled = true;
        accountManager.updateUsage(account.index, usage.input_tokens, usage.output_tokens);
        onUsage?.(usage.input_tokens, usage.output_tokens);
        if (merged) Object.assign(merged, usage);
      }
    }
  } catch {
    // not valid JSON, skip
  }
}

/**
 * Add one message's usage (the object recordTokenUsage books) to the request's own sum, for the request ledger. A
 * request normally books one message; a sum rather than a replace keeps every message a retried request booked.
 * @param {{ tokens: Record<string, number>|null }} ctx
 * @param {Record<string, any>} usage
 */
export function addTokens(ctx, usage) {
  if (!usage || typeof usage !== 'object') return;
  const t = ctx.tokens || (ctx.tokens = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
  for (const k of /** @type {const} */ (['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'])) {
    const v = usage[k];
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) t[k] += v;
  }
}

/**
 * @param {Buffer} buffer
 * @param {number} accountIndex
 * @param {any} accountManager
 * @param {((inputTokens: number, outputTokens: number) => void)|null} [onUsage]
 * @param {string|null} [pinKey]
 * @param {string|null} [model]
 * @param {((messageId: string) => void)|null} [onMessage] told the id of the message the body is
 * @param {((usage: Record<string, any>) => void)|null} [onTokens] handed the usage booked, for the request ledger
 */
function extractUsageFromBody(buffer, accountIndex, accountManager, onUsage = null, pinKey = null, model = null, onMessage = null, onTokens = null) {
  try {
    const json = JSON.parse(buffer.toString());
    if (json?.type === 'message' && typeof json.id === 'string') onMessage?.(json.id);
    if (json.usage) {
      // A buffered Responses body reports under the same two field NAMES with a
      // different meaning, so reading it as Anthropic's would book the cached
      // prefix as fresh input and never book it as a cache read at all. The
      // discriminator picks the reading, and it picks once: a body that is NOT a
      // Responses one falls through to the reading this had before, unchanged,
      // while a body that is one but whose figures do not survive the normaliser
      // (a negative, a NaN, nothing at all) books nothing. Falling back there
      // would book exactly the number the normaliser exists to stop.
      const usage = isResponsesBody(json) ? normalizeResponsesUsage(json.usage) : json.usage;
      if (!usage) return;
      accountManager.updateUsage(accountIndex, usage.input_tokens, usage.output_tokens);
      onUsage?.(usage.input_tokens || 0, usage.output_tokens || 0);
      accountManager.recordTokenUsage(accountIndex, pinKey, model, usage);
      onTokens?.(usage);
    }
  } catch {
    // not JSON or no usage
  }
}

// Apply every request-body rewrite for the account about to serve it, in
// forward order. Pure (buffer in, buffer out) and exported for tests —
// forwardRequest only threads the result into Content-Length and the log.
// Each step is a no-op returning the same Buffer when it has nothing to do,
// so untouched bodies keep their exact bytes.
export function rewriteRequestBody(body, account, url, contentType) {
  let sendBody = body;
  // The rewrites below are Anthropic-shaped and must not touch another
  // provider's payload: a Responses API body has no metadata.user_id to patch
  // and no Anthropic tool-pairing rule to repair, so running them would at
  // best waste a pass and at worst corrupt a valid request.
  if (rewritesBody(account)) {
    // Strip orphaned tool_use / tool_result blocks so a client that compacted or
    // interrupted a turn can't wedge the session with Anthropic's non-retryable
    // 400 ("tool_use ids were found without tool_result blocks").
    sendBody = sanitizeToolPairs(sendBody, url, contentType);
    // Align the body's account_uuid (in metadata.user_id) with the account whose
    // token we're injecting (same-length patch; no-op if absent).
    if (account.accountUuid) sendBody = patchAccountUuid(sendBody, account.accountUuid);
    // Block types a strict upstream rejects (`tool_addition` once a tool appears
    // mid-conversation) stay in the history, so one of them fails every later
    // turn too. Opt-in: `stripRequestFields: ["content.tool_addition"]`. Runs
    // before the cache_control pass because it can move a breakpoint onto a
    // block that stays, and that breakpoint still needs its subfields stripped.
    const blockTypes = contentBlockTypesToStrip(account.stripRequestFields);
    if (blockTypes.size) sendBody = sanitizeContentBlocks(sendBody, url, contentType, blockTypes);
    // Some strict Anthropic-compatible upstreams reject `cache_control`
    // subfields Claude Code sends (`scope`; `ttl: "1h"` on a few) with a
    // non-retryable 400, breaking EVERY request once such an account is
    // selected. Opt-in per account, like every other rewrite keyed on
    // `upstream`: `stripRequestFields: ["cache_control.scope"]`. A first-party
    // relay that honours every subfield loses nothing by default.
    const ccSubfields = cacheControlSubfieldsToStrip(account.stripRequestFields);
    if (ccSubfields.size) sendBody = sanitizeCacheControl(sendBody, url, contentType, ccSubfields);
  }
  // Rewrite the model name for accounts that target a different upstream (e.g.
  // GLM), which uses different model identifiers than Anthropic.
  if (account.modelMap) sendBody = rewriteModel(sendBody, account.modelMap);
  // Third-party upstreams (e.g. OpenCode Zen, GLM) implement the Anthropic
  // message API but reject fields Claude Code legitimately sends — observed:
  // `context_management` -> 400 "Extra inputs are not permitted", which breaks
  // EVERY request once such an account is selected. Drop the configured
  // top-level fields for those accounts only (the `cache_control.<sub>` entries
  // were consumed above); Anthropic accounts are untouched.
  const topLevel = Array.isArray(account.stripRequestFields)
    ? account.stripRequestFields.filter(f => typeof f === 'string' && !f.includes('.')) : [];
  if (topLevel.length) sendBody = stripBodyFields(sendBody, topLevel);
  return sendBody;
}

// A continue must carry both of these exact JSON substrings, so a Buffer scan
// skips the parse for any body missing either. Necessary, not sufficient: a
// create whose message text is the word "continue" carries both as well and
// gets parsed for nothing. The parse below is what decides.
const THREAD_MARKER = Buffer.from('"thread"');
const CONTINUE_MARKER = Buffer.from('"continue"');

/**
 * The conversation an Anthropic request belongs to, the key it pins on, and,
 * for a request in a message thread, how to remember the message answering it.
 *
 * A message-thread continue carries only the turn's delta, so its first message
 * is not the conversation's opening: digesting it filed every turn as a new
 * conversation, routed wherever a new one goes and away from the account holding
 * the thread, which Anthropic answers with 404 `thread_not_found`. A continue
 * belongs to the conversation that produced the message it follows, and one that
 * cannot be traced names no conversation and pins by session, like any body
 * without an opening.
 *
 * @param {any} accountManager
 * @param {Buffer} body
 * @param {string} sessionId
 * @returns {{ conversation: string|null, pinKey: string|null, onMessage: ((messageId: string) => void)|null }}
 */
function placeConversation(accountManager, body, sessionId) {
  const thread = requestThread(body);
  const conversation = thread?.continues
    ? accountManager.threadOwner(sessionId, thread.continues)?.conversation ?? null
    : conversationDigest(body);
  const pinKey = pinKeyFor(sessionId, conversation);
  // What a later continue will name: the id of the message answering this one.
  const onMessage = thread && pinKey
    ? (/** @type {string} */ id) => accountManager.recordThreadMessage(pinKey, id, thread.continues)
    : null;
  return { conversation, pinKey, onMessage };
}

/**
 * The message thread a request takes part in: null when its body names none,
 * else `continues`, the id of the message a continue follows (null for a
 * create). Read from the markers alone unless the body could be a continue, so a
 * create, which carries the whole conversation, is never parsed for it. A body
 * that merely mentions `"thread"` reads as a create; the cost is one message id
 * remembered for a conversation that never continues it.
 *
 * Exported for tests.
 *
 * @param {Buffer|null|undefined} body
 * @returns {{ continues: string|null }|null}
 */
export function requestThread(body) {
  if (!Buffer.isBuffer(body) || !body.includes(THREAD_MARKER)) return null;
  if (!body.includes(CONTINUE_MARKER)) return { continues: null };
  try {
    const thread = parseRequestJson(body)?.thread;
    if (!thread || typeof thread !== 'object') return null;
    const continues = thread.type === 'continue' && typeof thread.previous_message_id === 'string';
    return { continues: continues ? thread.previous_message_id : null };
  } catch {
    return null;
  }
}

/**
 * Whether an `upstream` names Anthropic itself — a region pin or a mirror rather
 * than a different backend. Those reach the real thread store, so refusing their
 * continues would be overhead the operator has to discover and opt out of by
 * hand. The HOST decides: a third-party API serving the Anthropic shape does it
 * under its own host, usually with a path prefix.
 *
 * @param {unknown} upstream
 */
function pointsAtAnthropic(upstream) {
  try {
    return new URL(String(upstream)).hostname === new URL(PROVIDERS.anthropic.upstream).hostname;
  } catch {
    return false; // unparseable is not evidence of a thread store
  }
}

/**
 * Whether a request must be refused instead of forwarded, because it continues
 * an Anthropic message thread on an upstream that keeps no thread state.
 *
 * Claude Code stores the conversation on Anthropic's side once a thread exists:
 * the first /v1/messages body carries thread:{type:"create"} with the whole
 * messages array, later ones thread:{type:"continue"} with only the new delta.
 * A third-party upstream ignores the unknown field and answers the delta alone,
 * so from the second turn on the model no longer sees the conversation — with
 * no error anywhere. Anthropic itself answers 400 when a thread cannot be
 * continued, and the client reacts by resending the whole conversation, so
 * refusing here is what puts the upstream back on a complete one.
 *
 * The body carries `details.error_code: "thread_unsupported_request"`, which the
 * client reads as "this model keeps no thread state": it resends the turn in
 * full and then drops the `thread` field entirely for the rest of the session,
 * so the refusals are counted per agent and model rather than per turn, and cost
 * no tokens. A relay that does reach Anthropic keeps working threads and opts
 * out with `messageThreads: true`.
 *
 * Exported for tests.
 *
 * @param {Buffer|null|undefined} body fully-buffered request body
 * @param {Record<string, any>|null|undefined} account the account about to serve it
 * @param {string|undefined} url req.url
 * @param {string|null} [configuredUpstream] the fleet's global `upstream`, for an account without its own
 * @param {boolean} [fleetKeepsThreads] the top-level `messageThreads`: the global upstream keeps thread state
 * @returns {boolean}
 */
export function refusesThreadContinue(body, account, url, configuredUpstream = null, fleetKeepsThreads = false) {
  if (!account || !rewritesBody(account)) return false;
  if (account.messageThreads) return false;
  // An account without an upstream of its own goes wherever the fleet points
  // (the global `upstream`), and a fleet sent to a third party has the same
  // problem as one account sent there (#379). The top-level `messageThreads`
  // is the fleet-wide counterpart of the per-account flag for that case.
  if (!account.upstream && fleetKeepsThreads) return false;
  if (!Buffer.isBuffer(body) || body.length === 0) return false;
  // Only a completion continues a thread. count_tokens carries a body of the
  // same shape, and a refusal there is unrecoverable — there is no conversation
  // to resend for a token count. Classified on the folded, once-decoded path
  // like every other refusal here: `\v1\messages` is what this process itself
  // will send as `/v1/messages`, so the test has to read it the same way.
  if (!isCompletionPath(classificationPath(url))) return false;
  if (!body.includes(THREAD_MARKER) || !body.includes(CONTINUE_MARKER)) return false;
  // Last of the cheap gates because it parses two URLs: by here the request is
  // already known to be a completion whose body could carry a continue. The
  // effective upstream, so a fleet on a third-party global `upstream` is
  // covered too; the default is Anthropic's own host, which is exempt.
  if (pointsAtAnthropic(upstreamFor(account, configuredUpstream))) return false;
  try {
    return parseRequestJson(body)?.thread?.type === 'continue';
  } catch {
    return false; // not JSON we can reason about — never break it
  }
}

// Remove top-level fields from a JSON request body (see stripRequestFields).
// Returns the original buffer when nothing changed or the body isn't JSON, so
// non-messages endpoints pass through untouched. Exported for tests.
export function stripBodyFields(body, fields) {
  try {
    const obj = parseRequestJson(body);
    let changed = false;
    for (const f of fields) {
      if (Object.prototype.hasOwnProperty.call(obj, f)) { delete obj[f]; changed = true; }
    }
    if (changed) return Buffer.from(JSON.stringify(obj), 'utf8');
  } catch { /* not JSON — pass through unchanged */ }
  return body;
}

// Rewrite the `model` field in a JSON request body using a per-account map.
// Returns the original buffer unchanged if the model isn't in the map or the
// body isn't valid JSON, so non-messages endpoints pass through safely.
// Exported for tests.
export function rewriteModel(body, modelMap) {
  try {
    const obj = parseRequestJson(body);
    // Own keys only: the map is a plain object, so a model named
    // "constructor" or "toString" would otherwise look up a prototype
    // function, which JSON.stringify then drops — the request goes upstream
    // with no model at all.
    if (typeof obj.model === 'string' && Object.hasOwn(modelMap, obj.model) && typeof modelMap[obj.model] === 'string') {
      obj.model = modelMap[obj.model];
      return Buffer.from(JSON.stringify(obj), 'utf8');
    }
  } catch { /* not JSON — pass through unchanged */ }
  return body;
}

/**
 * The resets that are actually holding `account` back, each read off the window
 * that imposes it.
 *
 * The quota half is `_isNearQuota`'s gate — its checks, in its order, against
 * the same `switchThreshold` — with one addition: every check hands back the
 * reset belonging to the window it just tripped on. A bucket that is not
 * blocking has no business naming the moment this request becomes servable
 * again.
 *
 * Timestamps come back in whatever form the account holds them — epoch millis on
 * the holds and the unified windows, a date string on `resetsAt`, which is kept
 * as the header spelled it. `new Date` takes either, and the caller drops
 * anything that will not parse or has already passed.
 *
 * @param {import('./account-manager.js').AccountManager} accountManager
 * @param {Record<string, any>} account
 * @param {string|null|undefined} model
 * @param {string|null|undefined} [advisorModel]
 * @returns {any[]}
 */
function blockingResets(accountManager, account, model, advisorModel = null) {
  const q = account.quota || {};
  /** @type {any[]} */
  const resets = [account.rateLimitedUntil, account.entitlementDeniedUntil, account.routingFailedUntil,
    account.credentialRejectedUntil,
    // A usage-credits hold on the model's or the advisor's family (W3x).
    accountManager.familyHold(account, model ?? null)?.until, accountManager.familyHold(account, advisorModel ?? null)?.until];

  // Each threshold is the one that applies to this account (its own
  // `switchThreshold` where it sets one), as the gate reads it: an account held
  // at a threshold below the fleet's is held to that window's reset too.
  if (q.unified5h != null && q.unified5h >= accountManager.thresholdFor('unified5h', account)) {
    resets.push(q.unified5hReset);
  }

  // The weekly gate, asked of `_governingWeekly` so the question is
  // `_isNearQuota`'s verbatim, then resolved to a time by the buckets that gate
  // is a maximum over: the one metering this model's family, the shared one its
  // spend also meters into, and — for a family with no dedicated bucket — the
  // scoped bucket upstream reports for it. EVERY bucket at or over the threshold
  // contributes, because the account only frees when the LAST of them rolls.
  // `modelRoutingLine` derives its recovery time by the same rule, for the same
  // reason: naming the family reset beside a block the shared weekly produced
  // tells the operator a week-long wait clears tomorrow.
  const bucket = accountManager._weeklyBucketFor(model);
  const weeklyThreshold = accountManager.thresholdFor(bucket, account);
  const weekly = accountManager._governingWeekly(account, model);
  if (weekly != null && weekly >= weeklyThreshold) {
    if (q[bucket] != null && q[bucket] >= weeklyThreshold) resets.push(q[`${bucket}Reset`]);
    if (bucket !== 'unified7d' && q.unified7d != null && q.unified7d >= weeklyThreshold) {
      resets.push(q.unified7dReset);
    }
    const scoped = bucket === 'unified7d' ? accountManager._scopedWeekly(account, model) : null;
    if (scoped?.utilization != null && scoped.utilization >= weeklyThreshold) resets.push(scoped.resetAt);
  }

  // `resetsAt` is the tokens/requests clock (it is set from those headers), so
  // it answers for those two gates and only while one of them binds. An API-key
  // account throttled for a minute with most of its tokens left is not held
  // until its next refill.
  const tokens = q.tokensLimit != null && q.tokensRemaining != null
    ? 1 - q.tokensRemaining / q.tokensLimit : null;
  const requests = q.requestsLimit != null && q.requestsRemaining != null
    ? 1 - q.requestsRemaining / q.requestsLimit : null;
  if ((tokens != null && tokens >= accountManager.thresholdFor('tokens', account))
      || (requests != null && requests >= accountManager.thresholdFor('requests', account))) {
    resets.push(q.resetsAt);
  }

  // A usage cap (`accounts[].maxUsage`) holds the account out as a threshold
  // does, and can bind below every threshold: each window at its cap names its
  // reset, since the account frees only when the last of them rolls. A cap of
  // 0 never lifts, so it names none.
  /** @param {string} key @param {unknown} used */
  const capped = (key, used) => {
    const cap = accountManager.capFor(key, account);
    return cap != null && cap > 0 && typeof used === 'number' && used >= cap;
  };
  if (capped('unified5h', q.unified5h)) resets.push(q.unified5hReset);
  if (capped('unified7d', q.unified7d)) resets.push(q.unified7dReset);
  if (bucket !== 'unified7d' && capped(bucket, q[bucket])) resets.push(q[`${bucket}Reset`]);

  return resets;
}

// What a block with no clock is worth: the interval the synthetic 429 always
// fell back to, short enough that a transient fault is retried promptly.
const UNTIMED_RETRY_AFTER_SECONDS = 60;

/**
 * Whether a cap of 0 holds `account` out of every request for `model`: one on
 * a shared window (unified5h, unified7d) or on the family bucket the model is
 * metered in. An advisor's family is not asked: an advisor the account cannot
 * serve is set aside, and the request itself still goes.
 * @param {any} accountManager
 * @param {Record<string, any>} account
 * @param {string|null|undefined} model
 */
function zeroCapHolds(accountManager, account, model) {
  for (const key of new Set(['unified5h', 'unified7d', accountManager._weeklyBucketFor(model ?? null)])) {
    const cap = accountManager.capFor(key, account);
    if (cap != null && cap <= 0) return true;
  }
  return false;
}

/**
 * How long before this request is worth sending again: the seconds that become
 * the synthetic 429's `retry-after`, which Claude Code obeys to the letter.
 *
 * It used to read three fields per account, and on a fleet of subscriptions all
 * three are routinely null — `quota.resetsAt` is set from the tokens/requests
 * headers an API key returns, and a subscription is metered by the unified
 * windows instead. So an account sitting at `unified7d` 1.00 with three days to
 * go looked like an account that knew nothing, every account did, and the
 * function fell through to its 60s default. The client honoured that default
 * forever: one silent retry a minute, a spinner, and no error ever reaching the
 * operator.
 *
 * Two rules keep the number honest.
 *
 * A window may only speak for a block it is imposing (`blockingResets`). A
 * 5-hour bucket at 12% that happens to refresh in four minutes is not why the
 * request was refused, and letting it answer would put the client back in the
 * one-minute loop wearing a different number.
 *
 * An account is blocked until the LAST of its blocks clears, so its own clocks
 * are taken at their maximum, while the fleet recovers when the FIRST account
 * does, so accounts are taken at their minimum. Mixing those up is how this
 * failure survives a half-fix: a spent subscription is usually throttled as
 * well, for the hour the 429 path clamps a relayed `retry-after` to, and reading
 * the sooner of the two would advertise an hour on a window with three days left
 * on it.
 *
 * A candidate that is out of this request with NO clock still bounds the wait,
 * at the old 60s default. Plenty of refusals carry no timestamp: an account this
 * very request already tried and lost to a socket error, an upstream `rejected`
 * verdict, an `exhausted` status, an operator cap, an advisor's spent bucket.
 * Such an account may well serve the next attempt, so letting it contribute
 * nothing hands the answer to whichever neighbour does have a clock — one
 * account spent for three days beside a healthy one that just dropped a
 * connection told the client to come back in three days, where it used to say a
 * minute. Only accounts that will not come back on their own are left out: the
 * disabled, and those in an error state waiting on a re-login. (An entitlement
 * quarantine always has a clock, so it answers with that.) With nobody left to
 * ask, the answer is still 60s.
 *
 * Deliberately uncapped: the truthful value is the whole point, and a ceiling
 * would rebuild the silent loop at whatever interval the ceiling was. Nothing
 * downstream sleeps on it unbounded — the hold path clamps its own poll to 60s
 * and the inline retry only fires under INLINE_RETRY_AFTER_MAX_SECONDS, both of
 * which a multi-day value simply steps past. Exported for tests.
 *
 * @param {import('./account-manager.js').AccountManager} accountManager
 * @param {Record<string, any>[]} candidates
 * @param {string|null|undefined} [model]
 * @returns {number}
 */
export function computeRetryAfter(accountManager, candidates, model = null) {
  return retryWait(accountManager, candidates, model).seconds;
}

/**
 * The wait `computeRetryAfter` answers with, and the real reset clock behind
 * it. `seconds` is that answer. `resetAt` is the absolute epoch ms at which the
 * soonest account's own timed block lapses, or null when that soonest wait is
 * the untimed fallback (or there was no candidate to ask). Both come from one
 * loop, so the seconds and the clock always name the same account.
 *
 * @param {import('./account-manager.js').AccountManager} accountManager
 * @param {Record<string, any>[]} candidates
 * @param {string|null|undefined} [model]
 * @param {string|null|undefined} [advisorModel]
 * @returns {{ seconds: number, resetAt: number | null }}
 */
export function retryWait(accountManager, candidates, model = null, advisorModel = null) {
  const now = Date.now();
  let soonest = Infinity;
  let soonestResetAt = null;
  for (const acct of candidates) {
    if (acct.disabled || acct.status === 'error') continue;
    // A cap of 0 never lifts, so the account frees at no reset: it is left
    // out as a disabled one is, or a reset it names (a threshold's), or the
    // untimed minute it would otherwise fall back to, would be offered as the
    // pool's wait (fork, W3y xreview r1 #3).
    if (zeroCapHolds(accountManager, acct, model)) continue;
    let blockedFor = 0;
    for (const reset of blockingResets(accountManager, acct, model, advisorModel)) {
      const ms = new Date(reset).getTime() - now;
      // Skips what will not parse (NaN fails both comparisons) and what has
      // already lapsed: a hold that expired is not a hold.
      if (ms > 0 && ms > blockedFor) blockedFor = ms;
    }
    // No live clock means blocked by something untimed, which is worth a retry
    // at the default interval rather than being silent in the minimum.
    const timed = blockedFor > 0;
    if (!timed) blockedFor = UNTIMED_RETRY_AFTER_SECONDS * 1000;
    if (blockedFor < soonest) {
      soonest = blockedFor;
      soonestResetAt = timed ? now + blockedFor : null;
    }
  }
  if (soonest === Infinity) return { seconds: UNTIMED_RETRY_AFTER_SECONDS, resetAt: null };
  return { seconds: Math.max(1, Math.ceil(soonest / 1000)), resetAt: soonestResetAt };
}
