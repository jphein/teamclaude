// Opt-in background quota probe.
//
// DISABLED BY DEFAULT. When enabled (config.quotaProbeSeconds > 0), periodically
// reads an OAuth account's quota zero-spend /api/oauth/usage endpoint so idle
// accounts' utilization/reset stay fresh without waiting to rotate onto them.
// A sanctioned active-upstream feature (the other is the opt-in keep-warm
// scheduler, warmer.js); the proxy is otherwise passive. Unlike keep-warm, this
// probe reads a zero-spend endpoint and never consumes message quota.

import { fetchUsage } from './oauth.js';
import { fetchBackendQuota, hasBackendQuota } from './backend-quota.js';
import { providerOf, isClaudeSeat } from './provider.js';
import { fetchCodexUsage } from './codex-usage.js';
import { safeLine, withoutSecrets } from './safe-text.js';

// Node's timers take a 32-bit signed delay: anything above 2^31-1 ms is
// coerced to 1 ms, so an interval large enough to mean "practically never"
// would instead probe in a tight loop. The TUI and CLI accept any number of
// seconds, so the ceiling lives here where the timer is armed.
export const MAX_PROBE_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;

// How often an account's OAuth profile is read again once its plan is known. A
// plan that lapses shows there (see AccountManager.applyProfileData), and it
// changes far more rarely than quota does.
export const PROFILE_RECHECK_MS = 60 * 60 * 1000;
// How much of a failed profile read's reason the probe's status row carries.
export const PROFILE_ERROR_MAX = 200;

function clampInterval(ms) {
  return ms > 0 ? Math.min(ms, MAX_PROBE_INTERVAL_MS) : 0;
}

// Which accounts the probe reads, one rule per source. Exported so the status
// payload a server builds before its Prober exists states the same answer the
// Prober will (#512), instead of keeping a copy of the rule.
const isAnthropicProbeTarget = (/** @type {any} */ account) => isClaudeSeat(account) && !!account.credential;

const isCodexProbeTarget = (/** @type {any} */ account) => !!account && providerOf(account) === 'codex'
  && account.type === 'oauth' && !!account.credential && !!account.accountId && !account.upstream;

const isBackendProbeTarget = (/** @type {any} */ account) => !!account?.credential && hasBackendQuota(account);

/**
 * True when the quota probe has something to read for this account: an
 * Anthropic or Codex subscription, or a third-party backend that publishes a
 * quota of its own. Anything else reads `not-applicable` in the probe status.
 * @param {any} account
 * @returns {boolean}
 */
export function probeApplicable(account) {
  return isAnthropicProbeTarget(account) || isCodexProbeTarget(account) || isBackendProbeTarget(account);
}

export class Prober {
  // `log` resolves the console per call rather than capturing it. A default
  // parameter is evaluated when the constructor runs, and the server builds its
  // prober in the same tick as `server.listen()` — before the listen callback
  // reaches `tui.start()`, which swaps `console.log` for the activity log. The
  // notices below are produced later still, by a reload that changes the probe
  // interval, so a captured `console.log` would put them on a terminal the
  // alternate screen has already covered.
  //
  // `config` is the SHARED config object, not a snapshot: `probeDisabledAccounts`
  // is read off it per cycle, so a TUI toggle or a reload applies on the next
  // probe without a reschedule.
  constructor(accountManager, { intervalMs = 0, probeFn = fetchUsage, codexProbeFn = fetchCodexUsage, profileFn = null, profileIntervalMs = PROFILE_RECHECK_MS, backendFn = fetchBackendQuota, timeoutMs = 10_000, config = null, log = (/** @type {string} */ line) => console.log(line) } = {}) {
    this.am = accountManager;
    /** @type {{ probeDisabledAccounts?: boolean } | null} */
    this.config = config;
    this.intervalMs = clampInterval(intervalMs);
    this.probeFn = probeFn;
    this.codexProbeFn = codexProbeFn;
    this.profileFn = profileFn;
    this.profileIntervalMs = profileIntervalMs;
    // By account object: names are not unique.
    this.profileReadAt = new WeakMap();
    this.backendFn = backendFn;
    this.timeoutMs = timeoutMs;
    this.log = log;
    this.timer = null;
    // The cycle in flight (including the forced one queued behind it), or null.
    /** @type {Promise<void>|null} */
    this._run = null;
    // A forced probe asked for while a cycle ran: one forced cycle follows it.
    this._forceQueued = false;
    this.lastRunStartedAt = null;
    this.lastRunFinishedAt = null;
    this.nextRunAt = this.intervalMs > 0 ? Date.now() + this.intervalMs : null;
    this.accountStatus = new Map();
  }

  start() {
    if (this.intervalMs > 0) this.reschedule(this.intervalMs);
  }

  /** Change interval at runtime (0 = off). Probes once immediately when on. */
  reschedule(intervalMs) {
    const wasOn = this.intervalMs > 0 && this.timer;
    intervalMs = clampInterval(intervalMs);
    this.intervalMs = intervalMs;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }

    if (intervalMs > 0) {
      this.nextRunAt = Date.now() + intervalMs;
      // Immediate probe only on an off→on transition — not on every interval
      // change (mirrors warmer.js; avoids an extra burst when the interval is edited).
      if (!wasOn) this.probeAll().catch(() => {});
      this.timer = setInterval(() => this.probeAll().catch(() => {}), intervalMs);
      this.timer.unref?.();
      this.log(`[TeamClaude] Quota probe enabled (every ${Math.round(intervalMs / 1000)}s)`);
    } else if (wasOn) {
      this.nextRunAt = null;
      this.log('[TeamClaude] Quota probe disabled');
    }
  }

  stop() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    this.nextRunAt = null;
  }

  /**
   * Probe every OAuth account once. Overlapping cycles are skipped.
   *
   * `forceProfile` (an on-demand probe: the web probe button, POST
   * /teamclaude/probe, the MCP probe_quota tool) also re-reads each Anthropic
   * account's OAuth profile whatever the hourly recheck says. One that arrives
   * while a cycle is running queues a forced cycle after it, and the caller
   * waits for the whole drain, so "refresh complete" means the profile was read
   * (upstream acadf43, #827). Forced asks share one queued cycle, and every
   * caller shares one promise: with forced asks arriving faster than a cycle
   * takes, that promise stays pending for as many cycles as they keep coming.
   * A cycle that rejects ends the drain and rejects every caller waiting on it.
   * @param {{ forceProfile?: boolean }} [opts]
   * @returns {Promise<void>}
   */
  probeAll({ forceProfile = false } = {}) {
    if (this._run) {
      if (!forceProfile) return Promise.resolve();
      this._forceQueued = true;
      return this._run;
    }
    // `_cycles` awaits a cycle before it can finish, so `_run` is set here
    // before the drain's `finally` can clear it.
    const run = this._cycles(forceProfile);
    this._run = run;
    return run;
  }

  /**
   * The drain: the cycle asked for, then one forced cycle while a forced ask
   * came in during the last one.
   *
   * The last look at the queue and the move to idle are one synchronous step:
   * the `finally` clears `_run` in the same turn as the `while` test that ended
   * the loop. A forced ask therefore either lands before that test and gets its
   * cycle, or sees no `_run` and starts a drain of its own. Upstream clears
   * `_run` in a `.finally` on the returned promise, a microtask later, and a
   * forced ask in that gap is answered with no forced cycle (xreview W3m r1 #2;
   * a deliberate deviation from upstream).
   *
   * A cycle that rejects ends the drain: no cycle runs for a forced ask queued
   * behind it, its caller gets the rejection, and the queue is emptied so the
   * next call starts clean (r1 #3).
   * @param {boolean} forceProfile
   */
  async _cycles(forceProfile) {
    try {
      await this._cycle(forceProfile);
      while (this._forceQueued) {
        this._forceQueued = false;
        await this._cycle(true);
      }
    } finally {
      this._forceQueued = false;
      this._run = null;
    }
  }

  /** @param {boolean} forceProfile */
  async _cycle(forceProfile) {
    const cycleStartedAt = Date.now();
    this.lastRunStartedAt = cycleStartedAt;
    this.nextRunAt = this.intervalMs > 0 ? cycleStartedAt + this.intervalMs : null;
    try {
      const accounts = this.am.accounts.filter(account =>
        this._probeable(account) && (this._isProbeTarget(account) || this._isCodexProbeTarget(account) || this._isBackendTarget(account)));
      // Every account's task settles before the cycle ends, so a task that
      // rejects does not end the cycle (and the drain, and `running`) while its
      // siblings are still out. The first rejection is then passed on (r1 #3).
      const results = await Promise.allSettled(accounts.map(account => this.probeAccount(account, { forceProfile, cycleStartedAt })));
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    } finally {
      this.lastRunFinishedAt = Date.now();
    }
  }

  /**
   * Whether this account has Anthropic subscription usage to read.
   *
   * `/api/oauth/usage` is Anthropic's own endpoint, and its URL is fixed — a
   * third-party backend account (`upstream` set) carries a DIFFERENT provider's
   * key, which the probe would send to api.anthropic.com every cycle. That
   * leaks the key to a party it was never issued for, and the answer it gets
   * back (429) is recorded as a permanent probe error against an account that
   * is serving traffic perfectly well. The keep-warm scheduler already draws
   * this line (warmer.js `_isWarmTarget`); the probe did not.
   */
  _isProbeTarget(account) {
    return isAnthropicProbeTarget(account);
  }

  _isCodexProbeTarget(account) {
    return isCodexProbeTarget(account);
  }

  /** A third-party backend that publishes a quota of its own. The provider
   * module decides which; nothing in this file knows one by name. */
  _isBackendTarget(account) {
    return isBackendProbeTarget(account);
  }

  // Only accounts in rotation are probed. A probe forces a token refresh and
  // sends the access token upstream, and neither belongs to an account the
  // operator took out of service (`disabled`) or one whose refresh token upstream
  // has already rejected — refreshing it again only rotates the token family
  // once more, and its access token cannot be trusted either. The manager's
  // dead-token guard is keyed on the token value, so a re-login lifts this skip
  // on its own.
  //
  // `probeDisabledAccounts` lifts the first skip, and only that one: the
  // operator asked for a disabled account's quota to stay current while it is
  // out of rotation, and accepts the refresh that comes with it. A dead token
  // stays skipped either way. So does an access token upstream rejected with
  // nothing to refresh it: new tokens put the account back to 'active'.
  _probeable(account) {
    if (!account?.credential) return false;
    if (account.disabled && this.config?.probeDisabledAccounts !== true) return false;
    if (account._deadRefreshToken && account._deadRefreshToken === account.refreshToken) return false;
    if (account.status === 'error' && account.errorReason?.code === 'credential_rejected') return false;
    return true;
  }

  // A 401 on a token with no refresh token behind it: the same verdict a
  // request routed to it would reach, without waiting for one. An account that
  // holds a refresh token is left to the refresh.
  // The 401 is about the credential that was SENT: if a sign-in or an import
  // replaced it while the read was out, or the account was removed and another
  // now holds its index, the answer says nothing about what is there now, and
  // is dropped (xreview PR 179 r1).
  /** @param {Record<string, any>} account @param {any} reading @param {string} [sent] the credential the read went out with */
  _checkRejected(account, reading, sent = account.credential) {
    if (reading?.status !== 401 || account.refreshToken) return false;
    if (!this._stillHolds(account, sent)) return true;
    this.am.markCredentialRejected(account.index, 'upstream rejected its token (401) and it has no refresh token');
    return true;
  }

  /** Whether the account still holds `sent` and still sits at its index.
   * @param {Record<string, any>} account @param {string} sent */
  _stillHolds(account, sent) {
    const list = this.am.accounts;
    return account.credential === sent && (!Array.isArray(list) || list[account.index] === account);
  }

  /**
   * @param {Record<string, any>} account
   * @param {{ forceProfile?: boolean, cycleStartedAt?: number }} [opts]
   */
  async probeAccount(account, { forceProfile = false, cycleStartedAt = Date.now() } = {}) {
    const startedAt = Date.now();
    const profileOpts = { force: forceProfile, cycleStartedAt };
    this._recordAccount(account, { status: 'running', startedAt });
    // A third-party backend has no Anthropic usage to read; it publishes its own
    // figure, or none. Same schedule, same status row, different source.
    if (this._isBackendTarget(account)) return this._probeBackend(account, startedAt);
    if (this._isCodexProbeTarget(account)) return this._probeCodex(account, startedAt);
    try {
      await this.am.ensureTokenFresh(account.index);
      let sent = account.credential;
      let usage = await this._withTimeout(this.probeFn(sent, account.routing ?? null));
      if (usage?.status === 401 && this._stillHolds(account, sent)) {
        // Token rejected: force refresh and retry once. Not when the token
        // was replaced or the account removed while the read was out: the
        // forced refresh goes by index (xreview PR 179 r2).
        await this.am.ensureTokenFresh(account.index, true);
        sent = account.credential;
        usage = await this._withTimeout(this.probeFn(sent, account.routing ?? null));
      }

      if (!usage || usage.error) {
        // A refused usage read can be the lapsed plan itself, or a dead token
        // the usage endpoint answers 429 instead of 401; the profile says.
        if (usage && !this._checkRejected(account, usage, sent)) await this._readProfile(account, profileOpts);
        const finishedAt = Date.now();
        this._recordAccount(account, {
          status: usage?.error ? 'error' : 'timeout',
          error: usage?.error || 'probe timed out',
          startedAt,
          finishedAt,
          durationMs: finishedAt - startedAt,
        });
        return;
      }

      this.am.applyUsageData(account.index, usage);
      const profileError = await this._readProfile(account, profileOpts);
      const finishedAt = Date.now();
      this._recordAccount(account, {
        status: 'ok',
        error: profileError ? `profile: ${profileError}` : null,
        startedAt,
        finishedAt,
        durationMs: finishedAt - startedAt,
      });
    } catch (err) {
      const finishedAt = Date.now();
      this._recordAccount(account, {
        status: 'error',
        error: err?.message || String(err),
        startedAt,
        finishedAt,
        durationMs: finishedAt - startedAt,
      });
    }
  }

  /**
   * Read the account's OAuth profile when it is due, or when `force` says so.
   * Returns why the read failed, or null when it succeeded, was not due, or
   * its answer was about a token or account no longer there.
   *
   * The read is stamped with the cycle's start, not with when it finished, so
   * the time the usage read took does not push the hourly recheck a whole
   * probe interval late. Only a successful read is stamped: a failed or
   * timed-out one leaves the stamp as it was, so with no successful read
   * inside the interval it is tried again on the next cycle (upstream acadf43).
   * A timed-out read is not cancelled: `_withTimeout` only stops waiting.
   *
   * The reason goes into the probe's status row, which the dashboard and
   * GET /teamclaude/status show: an upstream error body is not ours, so control
   * characters and escapes become spaces, the token the read was sent with is
   * cut, and it is capped at PROFILE_ERROR_MAX (fork). Nothing else is removed:
   * an email, another credential or the token in another encoding in the
   * upstream's text stays (xreview W3m r1 #4).
   * @param {Record<string, any>} account
   * @param {{ force?: boolean, cycleStartedAt?: number }} [opts]
   * @returns {Promise<string|null>}
   */
  async _readProfile(account, { force = false, cycleStartedAt = Date.now() } = {}) {
    if (!this.profileFn) return null;
    const missingTier = !account.rateLimitTier && !account.seatTier
      && account.hasClaudeMax == null && account.hasClaudePro == null;
    if (!force && !missingTier && cycleStartedAt - (this.profileReadAt.get(account) ?? -Infinity) < this.profileIntervalMs) return null;
    const sent = account.credential;
    /** @type {any} */
    let profile;
    try {
      profile = await this._withTimeout(this.profileFn(sent, account.routing ?? null));
    } catch (err) {
      profile = { error: /** @type {any} */ (err)?.message || String(err) };
    }
    // An answer about a token the account no longer holds, or an account no
    // longer at its index, is not applied, a 401 included: a lapsed plan would
    // be noted against the new tokens, or land on the account that took the
    // index (xreview PR 179 r3). The stamp is cleared too, so the profile is
    // read again on the next probe (r4): a stamp from an earlier successful
    // read was about the old token, and kept it would let the next ordinary
    // cycle skip the new token's profile for up to an hour (W3m r1 #1).
    if (!this._stillHolds(account, sent)) {
      this.profileReadAt.delete(account);
      return null;
    }
    /** @param {unknown} why */
    const reason = (why) => safeLine(withoutSecrets(why, [sent]), PROFILE_ERROR_MAX);
    if (this._checkRejected(account, profile, sent)) return reason(profile.error || 'HTTP 401');
    if (!profile) return 'timed out';
    if (profile.error) return reason(profile.error);
    this.profileReadAt.set(account, cycleStartedAt);
    this.am.applyProfileData(account.index, profile);
    return null;
  }

  async _probeCodex(account, startedAt) {
    try {
      await this.am.ensureTokenFresh(account.index);
      let usage = await this._withTimeout(this.codexProbeFn(account));
      if (usage?.status === 401) {
        await this.am.ensureTokenFresh(account.index, true);
        usage = await this._withTimeout(this.codexProbeFn(account));
      }
      if (!usage || usage.error) {
        const finishedAt = Date.now();
        this._recordAccount(account, { status: usage?.error ? 'error' : 'timeout', error: usage?.error || 'probe timed out', startedAt, finishedAt, durationMs: finishedAt - startedAt });
        return;
      }
      this.am.applyCodexUsageData(account.index, usage);
      const finishedAt = Date.now();
      this._recordAccount(account, { status: 'ok', error: null, startedAt, finishedAt, durationMs: finishedAt - startedAt });
    } catch (err) {
      const finishedAt = Date.now();
      this._recordAccount(account, { status: 'error', error: err?.message || String(err), startedAt, finishedAt, durationMs: finishedAt - startedAt });
    }
  }

  /** Read one backend account's own quota through the provider module. */
  async _probeBackend(account, startedAt) {
    const reading = await this.backendFn(account, { timeoutMs: this.timeoutMs })
      .catch(err => ({ error: err?.message || String(err) }));
    const finishedAt = Date.now();
    const failure = reading && 'error' in reading ? reading.error : null;
    const failed = !reading || !!failure;
    if (!failed) this.am.applyBackendQuota(account.index, reading);
    this._recordAccount(account, {
      status: failed ? 'error' : 'ok',
      error: failed ? (failure || 'no reading') : null,
      startedAt, finishedAt, durationMs: finishedAt - startedAt,
    });
  }

  getStatus() {
    return {
      enabled: this.intervalMs > 0,
      intervalSeconds: Math.round(this.intervalMs / 1000),
      running: this._run !== null,
      lastRunStartedAt: iso(this.lastRunStartedAt),
      lastRunFinishedAt: iso(this.lastRunFinishedAt),
      nextRunAt: iso(this.nextRunAt),
      accounts: this.am.accounts.map(account => {
        const status = this.accountStatus.get(account.name);
        return {
          name: account.name,
          status: probeApplicable(account) ? (status?.status || 'never') : 'not-applicable',
          lastProbedAt: iso(status?.finishedAt),
          startedAt: iso(status?.startedAt),
          durationMs: status?.durationMs ?? null,
          error: status?.error || null,
        };
      }),
    };
  }

  _recordAccount(account, status) {
    this.accountStatus.set(account.name, {
      ...(this.accountStatus.get(account.name) || {}),
      ...status,
    });
  }

  // Stops waiting after timeoutMs and answers null; it does not cancel the
  // read. The request runs on in the background, bounded only by proxyFetch's
  // wait for the response head (DEFAULT_HEADERS_TIMEOUT_MS, 120 s, unless
  // overridden); a body read after the head has no deadline of its own. Its
  // answer is dropped, and the next cycle's read can overlap it (W3m r1 #5).
  _withTimeout(promise) {
    return Promise.race([
      promise,
      new Promise(resolve => {
        const t = setTimeout(() => resolve(null), this.timeoutMs);
        t.unref?.();
      }),
    ]);
  }
}

function iso(ts) {
  return ts ? new Date(ts).toISOString() : null;
}
