// Opt-in "keep-warm" scheduler (issue #76).
//
// DISABLED BY DEFAULT. When enabled (config.warmupSeconds > 0), periodically
// starts the rolling 5-hour session window on idle accounts, so that when the
// active account runs out the next one is not stone cold.
//
// This is the SECOND sanctioned active-upstream feature (the quota probe is the
// first). It differs in an important way and is why it is strictly opt-in: the
// 5h timer only starts on *real usage*, so — unlike the zero-spend
// /api/oauth/usage probe — warming genuinely consumes a little quota (a few
// tokens, a slice of the 5h window, a touch of the weekly bucket) per account
// per window. To keep that cost minimal we warm an account only when its 5h
// window is not already running, and we use the cheapest model.
//
// Mechanism: one minimal message per eligible idle account, sent to THIS proxy
// with the account pinned via the `/tc-acct/<pin>` path prefix. Two transports:
//  - 'direct' (default): the warmer POSTs a one-token /v1/messages request to
//    the proxy itself. Nothing sits between us and the pin, so the request
//    provably reaches the intended account.
//  - 'claude': spawn a one-shot `claude --bare -p` with ANTHROPIC_BASE_URL set
//    to the pinned proxy URL (upstream's #76 design: byte-identical to real
//    Claude Code traffic). Fragile wherever `claude` is a wrapper that re-sources
//    its own provider env — on such a host the pin is silently dropped and the
//    "warm-up" lands on the CURRENT account (measured 2026-09-13: strace showed
//    the wrapper redirecting every spawn to the MITM proxy, base URL ignored).
//
// Triggers, independently switchable: an interval (warmupSeconds), a reset
// schedule (warmupSchedule), and "align" (warmOnExhaustion): sweep the cold
// accounts the moment ANY account starts a fresh 5h window or uses one up.
// Using accounts in sequence otherwise staggers their windows (each starts
// when rotation first reaches it); starting the rest the instant one starts —
// and again when one runs out — keeps every window on the same clock, so by
// the time the fleet is spent the first refresh is already close. A window
// that merely expired between those moments leaves an account cold until the
// next one; that is why the start of a window is a trigger and not only the
// end of one (2026-09-21: two accounts sat cold for 12 h with only the
// exhaustion trigger).

import { urlHost } from './bind-host.js';
import { spawn } from 'node:child_process';
import { encodePinComponent } from './claude-env.js';
import { safeLine } from './safe-text.js';

// Bare model names are Claude Code aliases; a raw /v1/messages call needs the
// full id. Anything not listed is passed through as an id.
const DIRECT_MODEL_IDS = {
  haiku: 'claude-haiku-4-5-20251001',
  sonnet: 'claude-sonnet-5',
  opus: 'claude-opus-5',
};
export function directModelId(model) {
  return DIRECT_MODEL_IDS[model] || model;
}
import { providerOf } from './provider.js';
import { refreshFailureText } from './safe-text.js';
import {
  ROLLING_NEAR_RESET_TOLERANCE_MS,
  ROLLING_POST_RESET_BUFFER_MS,
  resolveWarmupSchedule,
} from './warmup-schedule.js';

const SCHEDULE_TIMER_GRACE_MS = 60_000;

// What a stored schedule is: createRollingWarmupSchedule writes these four, a
// daily schedule the middle two, and resolveWarmupSchedule reads nothing else
// (W3w, upstream c046e14).
const SCHEDULE_FIELDS = ['mode', 'resetTime', 'timezone', 'anchorResetAt'];

// The warm-up is a `claude` run, so only an Anthropic subscription can take
// it: a third-party backend has no 5-hour window of Anthropic's, and the server
// refuses a Codex account outright. Nor can a subscription whose last reading
// stated a weekly window and no 5-hour one (an Ultra plan once Anthropic lifts
// its 5-hour limit): there is no timer to start, and with no reset ever
// recorded it would be a target on every cycle, spending quota each time. A
// 5-hour reading coming back sets the fact again (see noteSessionWindow in
// account-manager.js), and the account is warmed from then on.
export function warmApplicable(/** @type {any} */ account) {
  return account.type === 'oauth' && !account.upstream && providerOf(account) === 'anthropic'
    && account.quota?.sessionWindowStated !== false;
}

/**
 * The longest keep-warm interval (7 days, as the setting's max). Node replaces an interval past 2^31-1 ms (~24.8 days)
 * with 1 ms, which would run a sweep and log a line every millisecond (security scan 12-11 F32), so whatever reaches the
 * warmer (a hand-edited config, an older one) is clamped here as well; anything not a positive finite number is off.
 */
export const MAX_WARMUP_INTERVAL_MS = 7 * 24 * 3600 * 1000;
/** The shortest, as the setters' minimum: a hand-edited 1 ms would sweep every millisecond too (xreview PR 165 r1). */
export const MIN_WARMUP_INTERVAL_MS = 60 * 1000;

/** @param {unknown} ms @returns {number} */
export function clampWarmupInterval(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return 0;
  return Math.min(Math.max(ms, MIN_WARMUP_INTERVAL_MS), MAX_WARMUP_INTERVAL_MS);
}

export class Warmer {
  /**
   * @param {Object} accountManager
   * @param {Object} opts
   * @param {number} [opts.intervalMs]
   * @param {Object|null} [opts.schedule]
   * @param {boolean} [opts.onExhaustion]
   * @param {'direct'|'claude'} [opts.transport]
   * @param {typeof fetch} [opts.fetchFn]
   * @param {number} [opts.port]
   * @param {string|(() => string|null)} [opts.host] where the proxy listens: an address, or a function read at each
   *   warm-up (the server passes dialAddress(server.address()), bind-host.js); null means not listening yet
   * @param {string|null} [opts.apiKey]
   * @param {string} [opts.model]
   * @param {string} [opts.prompt]
   * @param {Function} [opts.spawnFn]
   * @param {number} [opts.timeoutMs]
   * @param {Function} [opts.log] defaults to a call-time `console.log` — see below
   * @param {Function} [opts.nowFn]
   * @param {Function} [opts.setTimeoutFn]
   * @param {Function} [opts.clearTimeoutFn]
   */
  constructor(accountManager, {
    intervalMs = 0,
    schedule = null,
    onExhaustion = false,
    transport = 'direct',
    port,
    host = '127.0.0.1',
    apiKey = null,
    model = 'haiku',
    prompt = 'hi',
    spawnFn = defaultSpawn,
    fetchFn = globalThis.fetch,
    timeoutMs = 120_000,
    // Resolves the console per call rather than capturing it. A default
    // parameter is evaluated when the constructor runs, and the server builds
    // its warmer in the same tick as `server.listen()` — before the listen
    // callback reaches `tui.start()`, which swaps `console.log` for the
    // activity log. Only an interval or schedule set at startup is announced
    // before that; a reload's reschedule and a sweep's deferral notice both
    // come afterwards, and a captured `console.log` would put them on a
    // terminal the alternate screen has already covered.
    log = (/** @type {string} */ line) => console.log(line),
    nowFn = Date.now,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
  } = {}) {
    this.am = accountManager;
    intervalMs = clampWarmupInterval(intervalMs);
    this.intervalMs = intervalMs;
    this.schedule = schedule;
    this.onExhaustion = onExhaustion;
    // Set while the stagger owns window starts; see warmAll.
    this.suspendSweeps = false;
    this.transport = transport === 'claude' ? 'claude' : 'direct';
    this.port = port;
    /** @type {() => string|null} */
    this.hostFn = typeof host === 'function' ? host : () => host;
    this.apiKey = apiKey;
    this.model = model;
    this.prompt = prompt;
    this.spawnFn = spawnFn;
    this.fetchFn = fetchFn;
    this.timeoutMs = timeoutMs;
    this.log = log;
    this.nowFn = nowFn;
    this.setTimeoutFn = setTimeoutFn;
    this.clearTimeoutFn = clearTimeoutFn;
    this.timer = null;
    this._stopped = false;
    this._scheduleGeneration = 0;
    this._running = false;
    this._runFinished = null;
    this._abort = null; // AbortController for the in-flight sweep (see warmAll/stop)
    this._deferredWarmups = new Map();
    this.lastRunStartedAt = null;
    this.lastRunFinishedAt = null;
    this.nextRunAt = intervalMs > 0 ? this.nowFn() + intervalMs : null;
    this.scheduleStatus = null;
    this.lastTrigger = null; // 'interval' | 'schedule' | 'exhaustion:<account>' | 'manual'
    this.accountStatus = new Map();
    this._unsubscribe = null;
  }

  start() {
    this._stopped = false;
    if (this.schedule) this.rescheduleSchedule(this.schedule);
    else if (this.intervalMs > 0) this.reschedule(this.intervalMs);
    // Always subscribe; the handler checks the flag at fire time so the mode
    // can be toggled live (setOnExhaustion) without re-wiring.
    const am = /** @type {any} */ (this.am);
    if (!this._unsubscribe && typeof am.on5hExhausted === 'function') {
      const offExhausted = am.on5hExhausted((/** @type {{ account: any }} */ { account }) => this._onExhausted(account));
      const offStarted = typeof am.on5hWindowStarted === 'function'
        ? am.on5hWindowStarted((/** @type {{ account: any }} */ { account }) => this._onWindowStarted(account))
        : () => {};
      this._unsubscribe = () => { offExhausted(); offStarted(); };
    }
  }

  /** Hand window starts to the stagger (or back). Taking over drops every
   *  pending rolling deferral: those were queued by automatic sweeps, and a
   *  later manual sweep must be able to queue its own. @param {boolean} on */
  setSuspendSweeps(on) {
    this.suspendSweeps = !!on;
    if (this.suspendSweeps) this._clearDeferredWarmups('the stagger took over window starts');
  }

  /** Turn the on-exhaustion trigger on/off at runtime. */
  setOnExhaustion(on) {
    on = !!on;
    if (on === this.onExhaustion) return;
    this.onExhaustion = on;
    this.log(`[TeamClaude] Keep-warm align (window start / exhaustion) ${on ? 'enabled' : 'disabled'}`);
  }

  /** @param {any} account */
  _onExhausted(account) {
    if (!this.onExhaustion || this._stopped) return;
    this.warmAll(`exhaustion:${account.name}`).catch(() => {});
  }

  /** @param {any} account */
  _onWindowStarted(account) {
    if (!this.onExhaustion || this._stopped) return;
    // A sweep's own warm-ups start windows too; while one is running, those
    // events are the sweep's doing, not a reason for another.
    if (this._running) return;
    this.warmAll(`window-start:${account.name}`).catch(() => {});
  }

  /** One journal line per sweep naming who is warmed and why the rest are not.
   *  Nothing is logged for a sweep with nobody to warm — the aligned steady
   *  state — except for an explicit (manual/interval/schedule) trigger. */
  /** @param {string} trigger @param {any[]} targets @param {number} now */
  _describeSweep(trigger, targets, now) {
    /** @type {string[]} */
    const skipped = [];
    for (const account of /** @type {any} */ (this.am).accounts) {
      if (targets.includes(account)) continue;
      if (account.type !== 'oauth' || !account.credential || account.upstream) continue;
      let why;
      if (account.disabled) why = 'disabled';
      else if (account.status === 'throttled') why = 'throttled';
      else if (account.status === 'error' || account.status === 'exhausted') why = account.status;
      else if (/** @type {any} */ (this.am).weekBarred?.(account)) why = 'weekly limit reached';
      else {
        const reset = Number(account.quota?.unified5hReset);
        why = Number.isFinite(reset) && reset > now ? `window running until ${new Date(reset).toLocaleTimeString()}` : 'not eligible';
      }
      skipped.push(`"${safeLine(account.name, 64)}" (${why})`);
    }
    // Account names are user-set and synced: each one bounded and one line, and
    // the trigger too (exhaustion:<name>, window-start:<name>) (W3w xreview r1 #2).
    const who = targets.length ? targets.map((/** @type {any} */ a) => `"${safeLine(a.name, 64)}"`).join(', ') : 'nobody';
    const rest = skipped.length ? `; leaving ${skipped.join(', ')}` : '';
    return `[TeamClaude] Keep-warm (${safeLine(trigger, 96)}): warming ${who}${rest}`;
  }

  /** Change interval at runtime (0 = off). Warms once immediately when turned on. */
  reschedule(intervalMs) {
    intervalMs = clampWarmupInterval(intervalMs);
    const wasOn = !this.schedule && this.intervalMs > 0 && this.timer;
    this._scheduleGeneration += 1;
    this._stopped = false;
    this.schedule = null;
    this.scheduleStatus = null;
    this.intervalMs = intervalMs;
    if (this.timer) { this.clearTimeoutFn(this.timer); this.timer = null; }
    this._clearDeferredWarmups('keep-warm reconfigured');
    this._abort?.abort();

    if (intervalMs > 0) {
      this.nextRunAt = this.nowFn() + intervalMs;
      // Immediate sweep only on an off→on transition. Re-running it on every
      // interval *change* would spend quota each time the interval is edited.
      if (!wasOn) this.warmAll('interval').catch(() => {});
      this.timer = setInterval(() => this.warmAll('interval').catch(() => {}), intervalMs);
      this.timer.unref?.();
      this.log(`[TeamClaude] Keep-warm enabled (every ${Math.round(intervalMs / 1000)}s)`);
    } else if (wasOn) {
      this.nextRunAt = null;
      this.log('[TeamClaude] Keep-warm disabled');
    }
  }

  /** Change to a reset-target schedule without replaying missed runs. */
  rescheduleSchedule(schedule) {
    const scheduleStatus = schedule ? resolveWarmupSchedule(schedule, this.nowFn()) : null;
    const generation = ++this._scheduleGeneration;
    this._stopped = false;
    this.intervalMs = 0;
    this.schedule = schedule;
    if (this.timer) { this.clearTimeoutFn(this.timer); this.timer = null; }
    this._clearDeferredWarmups('keep-warm reconfigured');
    this._abort?.abort();
    if (!schedule) {
      this.scheduleStatus = null;
      this.nextRunAt = null;
      return;
    }
    this._armSchedule(generation, scheduleStatus);
  }

  /** The schedule a config reload read (W3w, upstream c046e14). Every reload
   *  re-reads the whole file - after a priority, cordon, threshold or MCP
   *  setting change too - so one that left the schedule as it is must leave it
   *  running: rescheduling would abort the warm-up in flight, skip the rest of
   *  that sweep and drop the warm-ups it delayed, for a change that never
   *  touched keep-warm. A schedule that differs in any of its fields is armed as
   *  rescheduleSchedule does. Validated either way, so a reload never takes a
   *  schedule rescheduleSchedule would refuse.
   *  @param {Record<string, any>} schedule */
  reloadSchedule(schedule) {
    const current = /** @type {Record<string, any>|null} */ (this.schedule);
    if (current && SCHEDULE_FIELDS.every(field => (schedule[field] ?? null) === (current[field] ?? null))) {
      resolveWarmupSchedule(schedule, this.nowFn());
      return;
    }
    this.rescheduleSchedule(schedule);
  }

  _armSchedule(generation, scheduleStatus = null) {
    if (generation !== this._scheduleGeneration || this._stopped || !this.schedule) return;
    this.scheduleStatus = scheduleStatus || resolveWarmupSchedule(this.schedule, this.nowFn());
    this.nextRunAt = Date.parse(this.scheduleStatus.nextWarmupAt);
    const delay = Math.max(0, this.nextRunAt - this.nowFn());
    const intendedAt = this.nextRunAt;
    const timer = this.setTimeoutFn(async () => {
      if (generation !== this._scheduleGeneration || this._stopped || !this.schedule) return;
      if (this.timer === timer) this.timer = null;
      const firedAt = this.nowFn();
      if (firedAt < intendedAt || firedAt >= intendedAt + SCHEDULE_TIMER_GRACE_MS) {
        this._armSchedule(generation);
        return;
      }
      await this.warmAll('schedule');
      if (generation === this._scheduleGeneration && !this._stopped && this.schedule) {
        this._armSchedule(generation);
      }
    }, delay);
    this.timer = timer;
    this.timer.unref?.();
    this.log(`[TeamClaude] Keep-warm scheduled for ${this.scheduleStatus.nextWarmupAt}`);
  }

  stop() {
    this._scheduleGeneration += 1;
    this._stopped = true;
    this._unsubscribe?.();
    this._unsubscribe = null;
    if (this.timer) { this.clearTimeoutFn(this.timer); this.timer = null; }
    this._clearDeferredWarmups('keep-warm stopped');
    this.nextRunAt = null;
    // Cancel an in-flight sweep and kill any child it spawned, so shutdown /
    // `warmup off` doesn't block on a running warm-up or orphan a `claude`.
    this._abort?.abort();
  }

  /**
   * True when `account` is a healthy, idle Anthropic OAuth account whose 5h
   * window is NOT already running. We skip:
   *  - non-OAuth, third-party-backend and Codex accounts, and a subscription
   *    that meters no 5h window (see warmApplicable);
   *  - disabled / errored / exhausted / throttled accounts — warming them is
   *    pointless or would just 429;
   *  - accounts with a live 5h window — already warm, so warming again only burns
   *    quota for nothing.
   */
  _isWarmCandidate(account) {
    if (!warmApplicable(account) || !account.credential) return false;
    if (account.disabled) return false;
    if (account.status === 'error' || account.status === 'exhausted' || account.status === 'throttled') return false;
    // A seat whose week is spent (threshold or cap) is one rotation will not
    // send to, so warming it only buys a 429 and an hour's hold.
    if (/** @type {any} */ (this.am).weekBarred?.(account)) return false;
    return true;
  }

  _isWarmTarget(account, now = this.nowFn()) {
    return this._warmSkipReason(account, now) === null;
  }

  /** Why `account` is not a warm target now, or null when it is one (W3w,
   *  upstream c046e14). `now` times the 5h reset; the cooldown is asked on the
   *  account manager's clock (see below). The reasons are worded for the line
   *  that drops a delayed warm-up: an account is delayed only while it is
   *  eligible, so "no longer" holds there.
   *  @param {Record<string, any>} account
   *  @param {number} [now]
   *  @returns {string|null} */
  _warmSkipReason(account, now = this.nowFn()) {
    const am = /** @type {import('./account-manager.js').AccountManager} */ (this.am);
    // Not one removed from the fleet since it was picked: a removal leaves it at
    // index -1 (#187), and a sweep, a delayed warm-up or a stagger touch can
    // still hold it from a list read before. Its warm-up pin then names no
    // account, or resolves to another one (one sharing its accountUuid while its
    // orgUuid is not known yet, or one whose name, without its org suffix, is
    // its name), and the warm-up is spent there. This is the warmer's last
    // check, made again after the token refresh, just before the transport is
    // invoked: it holds for an account removed (or replaced, disabled, barred,
    // denied) BEFORE that point. The pin is resolved later, by the proxy, like
    // any other pinned request's, with no warm-up check of its own, so a change
    // between this check and that resolution is not covered (W3w xreview r1 #1).
    if (am.accounts[account.index] !== account) return 'account removed';
    if (!this._isWarmCandidate(account)) return 'no longer eligible';
    // Nor while the account sits out an entitlement cooldown (an OAuth policy
    // 403). A warm-up is pinned, so nothing in the listener holds it back, and
    // its refusal counts as a new denial: warming stepped the very cooldown it
    // ignored from 5 minutes to 15, then 60. Skipping costs that slot's warm-up
    // for the account - nothing retries it before the next slot - but a warm-up
    // the policy refuses warms nothing either. Checked here, when the warm-up
    // would be sent, not in _isWarmCandidate: a rolling slot still defers the
    // account past its reset, and the deferred warm-up asks again when it fires.
    // A routing cooldown is not checked: it lasts 30 seconds, a warm-up through a
    // proxy that has recovered succeeds, and one through a proxy still down fails
    // as the request that armed it did, arming it again for 30 seconds.
    // Asked on the account manager's clock, not this warmer's: the manager
    // writes the cooldown with Date.now(), rotation reads it with Date.now(),
    // and a read that finds it over clears it. Asked on an injected clock
    // running ahead, the warmer cleared a cooldown rotation still held and
    // sent the warm-up into it; on one running behind, it skipped an account
    // rotation had already taken back (upstream c046e14).
    if (am.isEntitlementDenied(account.index)) return 'entitlement cooldown';
    const reset = account.quota?.unified5hReset;
    if (reset && now < reset) return '5h window already running'; // a future reset ⇒ session already running
    return null;
  }

  /** Warm every eligible account once. Overlapping cycles are skipped. Sequential
   *  on purpose: one subprocess at a time keeps load and the quota burst gentle. */
  async warmAll(trigger = 'manual') {
    if (this._running) return;
    // The stagger (src/warm-stagger.js) decides when each seat's window starts;
    // an interval, schedule or align sweep would start them on its own clock.
    if (this.suspendSweeps && trigger !== 'manual') return;
    this.lastTrigger = trigger;
    const now = this.nowFn();
    const generation = this._scheduleGeneration;
    const targets = [];
    const deferred = [];
    for (const account of this.am.accounts) {
      if (!this._isWarmCandidate(account)) continue;
      const resetAt = Number(account.quota?.unified5hReset);
      const resetRemaining = resetAt - now;
      if (this.schedule?.mode === 'rolling'
        && Number.isFinite(resetAt)
        && resetRemaining > 0
        && resetRemaining <= ROLLING_NEAR_RESET_TOLERANCE_MS) {
        deferred.push({ account, runAt: resetAt + ROLLING_POST_RESET_BUFFER_MS });
      } else if (this._isWarmTarget(account, now)) {
        targets.push(account);
      }
    }

    const fromEvent = trigger.startsWith('exhaustion:') || trigger.startsWith('window-start:');
    if (targets.length || !fromEvent) this.log(this._describeSweep(trigger, targets, now));
    await this._warmTargets(targets, { generation, allowWhileSuspended: trigger === 'manual' });
    for (const item of deferred) {
      this._deferWarmAccount(item.account, item.runAt, generation, trigger === 'manual');
    }
  }

  async _warmTargets(targets, {
    generation = this._scheduleGeneration,
    waitForRunning = false,
    deadline = null,
    shouldContinue = () => true,
    // Manual sweeps and the stagger's own touches; every other caller stops
    // sending the moment the stagger takes over, even mid-sweep.
    allowWhileSuspended = false,
    // Optional: each account this call sent for, with what came of it, so a
    // caller learns what ITS call did rather than reading shared state.
    /** @type {{account: any, outcome: string}[]|null} */
    outcomes = null,
  } = {}) {
    while (this._running) {
      if (!waitForRunning) return false;
      await this._runFinished;
    }
    if (generation !== this._scheduleGeneration || this._stopped) return false;
    if (deadline !== null && this.nowFn() >= deadline) return false;
    this._running = true;
    /** @type {(value?: unknown) => void} */
    let finishRun = () => {};
    const runFinished = new Promise(resolve => { finishRun = resolve; });
    this._runFinished = runFinished;
    const abort = this._abort = new AbortController();
    this.lastRunStartedAt = Date.now();
    if (this.intervalMs > 0) this.nextRunAt = this.lastRunStartedAt + this.intervalMs;
    try {
      for (const account of targets) {
        const canContinue = () => generation === this._scheduleGeneration
          && !this._stopped
          && (deadline === null || this.nowFn() < deadline)
          && (allowWhileSuspended || !this.suspendSweeps)
          && shouldContinue();
        if (abort.signal.aborted || !canContinue()) break;
        const isStillEligible = () => this._isWarmTarget(account);
        if (!isStillEligible()) continue;
        let sent = false;
        const outcome = await this.warmAccount(
          account,
          abort.signal,
          canContinue,
          isStillEligible,
          () => { sent = true; },
        );
        outcomes?.push({ account, outcome, sent });
      }
      return true;
    } finally {
      this.lastRunFinishedAt = Date.now();
      this._running = false;
      if (this._abort === abort) this._abort = null;
      if (this._runFinished === runFinished) this._runFinished = null;
      finishRun();
    }
  }

  /** @param {any} account @param {number} runAt @param {number} generation @param {boolean} [manual] */
  _deferWarmAccount(account, runAt, generation, manual = false) {
    if (generation !== this._scheduleGeneration || this._stopped || this.schedule?.mode !== 'rolling') return;
    // A sweep that was mid-send when the stagger took over must not queue.
    if (this.suspendSweeps && !manual) return;
    if (this._deferredWarmups.has(account)) return;
    const delay = Math.max(0, runAt - this.nowFn());
    const timer = this.setTimeoutFn(async () => {
      if (this._deferredWarmups.get(account) === timer) this._deferredWarmups.delete(account);
      if (generation !== this._scheduleGeneration || this._stopped || this.schedule?.mode !== 'rolling') return;
      const remaining = runAt - this.nowFn();
      if (remaining > 0) {
        this._deferWarmAccount(account, runAt, generation, manual);
        return;
      }
      // The "delaying" line promised this warm-up, so each way it ends unsent
      // says why in the log (W3w, upstream c046e14): here, and when the run
      // stands down having sent nothing - behind another warm-up, during the
      // token refresh, or because the stagger took over meanwhile. The
      // reconfiguration or stop that moved the generation on cancelled this
      // timer and logged the drop already (_clearDeferredWarmups).
      const deadline = runAt + SCHEDULE_TIMER_GRACE_MS;
      const reason = this._deferredDropReason(account, generation, deadline, manual);
      if (reason) {
        this._logDroppedDeferral(account, reason);
        return;
      }
      /** @type {{account: any, outcome: string, sent: boolean}[]} */
      const outcomes = [];
      await this._warmTargets([account], {
        generation,
        waitForRunning: true,
        allowWhileSuspended: manual,
        deadline,
        outcomes: /** @type {any} */ (outcomes),
      });
      // Went out only if a transport was invoked: an outcome alone does not say
      // so, since a refresh that left the account in error, or a spawn spec that
      // could not be built, records a failure without sending anything (W3w
      // xreview r1 #3).
      const ran = outcomes.find(o => o.account === account);
      if (ran?.sent) return;
      this._logDroppedDeferral(account,
        this._deferredDropReason(account, generation, deadline, manual)
        || (ran && ran.outcome !== 'skipped' ? 'failed before sending; see its keep-warm status' : 'no longer a warm target'));
    }, delay);
    this._deferredWarmups.set(account, timer);
    timer.unref?.();
    this.log(`[TeamClaude] Keep-warm delaying "${safeLine(account.name, 64)}" until ${new Date(runAt).toISOString()} (5h reset within 2m)`);
  }

  /** Why a delayed warm-up of `account` cannot go out now, or null when it can.
   *  The checks _warmTargets and warmAccount stand down on, in their order, so
   *  after a run that stood down the first one failing is the one it stopped on.
   *  @param {Record<string, any>} account
   *  @param {number} generation  the schedule generation it was delayed under
   *  @param {number} deadline  the last moment it may still go out
   *  @param {boolean} [manual]  queued by a manual sweep, which the stagger does not stop
   *  @returns {string|null} */
  _deferredDropReason(account, generation, deadline, manual = false) {
    if (this._stopped) return 'keep-warm stopped';
    if (generation !== this._scheduleGeneration) return 'keep-warm reconfigured';
    if (this.nowFn() >= deadline) return `not sent by ${new Date(deadline).toISOString()}`;
    if (this.suspendSweeps && !manual) return 'the stagger took over window starts';
    return this._warmSkipReason(account);
  }

  /** One line per delayed warm-up that ends unsent. The name is the account's
   *  own (a user-set, synced value), so it is bounded and made one plain line.
   *  @param {Record<string, any>} account @param {string} reason */
  _logDroppedDeferral(account, reason) {
    this.log(`[TeamClaude] Keep-warm dropped the delayed warm-up of "${safeLine(account.name, 64)}" (${reason})`);
  }

  /** Cancel the delayed warm-ups, logging each as dropped for `reason`.
   *  @param {string} reason */
  _clearDeferredWarmups(reason) {
    for (const [account, timer] of this._deferredWarmups) {
      this.clearTimeoutFn(timer);
      this._logDroppedDeferral(account, reason);
    }
    this._deferredWarmups.clear();
  }

  /** `onSend` is called just before a transport is invoked: what tells a
   *  warm-up sent (successful or not) from one that ended before sending.
   *  @param {any} account @param {AbortSignal} [signal] @param {() => boolean} [shouldContinue]
   *  @param {() => boolean} [isStillEligible] @param {() => void} [onSend] */
  async warmAccount(account, signal, shouldContinue = () => true, isStillEligible = () => true, onSend = () => {}) {
    const startedAt = Date.now();
    const previousStatus = this.accountStatus.get(account.name);
    this._record(account, { status: 'running', startedAt });
    try {
      await this.am.ensureTokenFresh(account.index);
      if (signal?.aborted || !shouldContinue()) {
        if (previousStatus) this.accountStatus.set(account.name, previousStatus);
        else this.accountStatus.delete(account.name);
        return 'skipped';
      }
      if (account.status === 'error') {
        const finishedAt = Date.now();
        this._record(account, {
          status: 'error',
          error: 'token refresh rejected; re-login required',
          startedAt, finishedAt, durationMs: finishedAt - startedAt,
        });
        return 'error';
      }
      if (!isStillEligible()) {
        if (previousStatus) this.accountStatus.set(account.name, previousStatus);
        else this.accountStatus.delete(account.name);
        return 'skipped';
      }
      let error = null;
      if (this.transport === 'direct') {
        onSend();
        const status = await this._directWarm(account, signal);
        if (status < 200 || status >= 300) error = `HTTP ${status}`;
      } else {
        const spec = this._spawnSpec(account, signal);
        onSend();
        const code = await this.spawnFn(spec);
        if (code !== 0) error = `claude exited ${code}`;
      }
      const finishedAt = Date.now();
      this._record(account, {
        status: error ? 'error' : 'ok',
        error,
        startedAt, finishedAt, durationMs: finishedAt - startedAt,
      });
      return error ? `error: ${error}` : 'ok';
    } catch (err) {
      const finishedAt = Date.now();
      // Kept in status and logged by the caller: one bounded line with this
      // account's tokens cut, from a refresh's kept raw body when the error is
      // a refresh's (Flow 81ec0088). ensureTokenFresh does not throw its own
      // failures today; this holds if anything on this path ever does.
      // Every token on the account object: the credential, and an accessToken
      // that differs from it (xreview r1 #3).
      const failed = refreshFailureText(err, [account.refreshToken, account.credential, account.accessToken]);
      this._record(account, {
        status: 'error',
        error: failed,
        startedAt, finishedAt, durationMs: finishedAt - startedAt,
      });
      return `error: ${failed}`;
    }
  }

  /** Pinned proxy base URL for one account. One user can have accounts in
   *  several organizations, all sharing the same accountUuid: qualify it with
   *  orgUuid when possible so each warm-up reaches the intended subscription.
   *  The rotation index is NOT usable: it is array position, so removing an
   *  account would repoint this at a different one. Fall back to the display
   *  name when the uuid isn't known yet (e.g. before the first profile fetch). */
  _pinnedBaseUrl(account) {
    const identity = account.accountUuid && account.orgUuid
      ? `${account.accountUuid}/${account.orgUuid}`
      : account.accountUuid || account.name;
    // The address the listening socket holds (bind-host.js, security scan 12-11 F13): the key rides on this request,
    // and 127.0.0.1:<port> belongs to whoever took it when the server is bound elsewhere. Not listening yet: no
    // request at all (the throw is recorded as this account's warm-up error).
    const host = this.hostFn();
    if (!host) throw new Error('the proxy is not listening yet');
    return `http://${urlHost(host)}:${this.port}/tc-acct/${encodePinComponent(identity)}`;
  }

  /** The direct-transport request for one account. Pure so tests can assert
   *  the URL, headers and body without a network. */
  _directSpec(account) {
    return {
      url: `${this._pinnedBaseUrl(account)}/v1/messages`,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
        // The proxy strips this and substitutes the pinned account's token.
        'x-api-key': this.apiKey || 'tc-warm',
      },
      body: JSON.stringify({
        model: directModelId(this.model),
        max_tokens: 1,
        messages: [{ role: 'user', content: this.prompt }],
      }),
    };
  }

  /** POST the minimal message to the pinned proxy path. Resolves with the HTTP
   *  status; rejects on a network error, abort or timeout. Node's fetch ignores
   *  HTTP(S)_PROXY, so this always reaches our own listener, where it is bound. */
  async _directWarm(account, signal) {
    const spec = this._directSpec(account);
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const res = await this.fetchFn(spec.url, { method: spec.method, headers: spec.headers, body: spec.body, signal: combined });
    // Drain so the connection is released; the body itself is irrelevant.
    try { await res.text(); } catch { /* the status is what matters */ }
    return res.status;
  }

  /** The `claude` invocation for one account ('claude' transport). Pure so
   *  tests can assert the args and env without spawning anything. */
  _spawnSpec(account, signal) {
    const baseUrl = this._pinnedBaseUrl(account);
    return {
      command: 'claude',
      // `--bare -p`: minimal, non-interactive, auth strictly via ANTHROPIC_API_KEY
      // (which this proxy strips and replaces with the pinned account's token).
      args: ['-p', '--bare', '--model', this.model, '--output-format', 'text', this.prompt],
      env: {
        ...process.env,
        ANTHROPIC_BASE_URL: baseUrl,
        ANTHROPIC_API_KEY: this.apiKey || 'tc-warm',
      },
      timeoutMs: this.timeoutMs,
      signal, // aborts (and kills the child) when the warmer is stopped
    };
  }

  getStatus() {
    const schedule = this.scheduleStatus || null;
    return {
      enabled: !!this.schedule || this.intervalMs > 0 || this.onExhaustion,
      mode: this.schedule ? 'reset' : (this.intervalMs > 0 ? 'interval' : 'off'),
      intervalSeconds: Math.round(this.intervalMs / 1000),
      onExhaustion: this.onExhaustion,
      transport: this.transport,
      lastTrigger: this.lastTrigger,
      ...(schedule || {}),
      running: this._running,
      lastRunStartedAt: iso(this.lastRunStartedAt),
      lastRunFinishedAt: iso(this.lastRunFinishedAt),
      nextRunAt: iso(this.nextRunAt),
      accounts: this.am.accounts.map(account => {
        const status = this.accountStatus.get(account.name);
        const applicable = warmApplicable(account);
        return {
          name: account.name,
          status: applicable ? (status?.status || 'never') : 'not-applicable',
          lastWarmedAt: iso(status?.finishedAt),
          startedAt: iso(status?.startedAt),
          durationMs: status?.durationMs ?? null,
          error: status?.error || null,
        };
      }),
    };
  }

  _record(account, status) {
    this.accountStatus.set(account.name, {
      ...(this.accountStatus.get(account.name) || {}),
      ...status,
    });
  }
}

// Spawn a one-shot `claude`, resolving with its exit code (non-zero ⇒ recorded as
// an error) or rejecting if the binary can't launch (e.g. not on PATH) or the
// warm-up overruns its timeout. stdio is ignored: we only care that a request
// went through to start the timer.
function defaultSpawn({ command, args, env, timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('warm-up aborted')); return; }
    let child;
    try {
      // On Windows the `claude` on PATH is npm's .cmd shim, which a shell-less
      // spawn never resolves (it only tries .exe), so warming failed with ENOENT.
      // Same platform guard `teamclaude run` applies to its own spawnSync.
      child = spawn(command, args, { env, stdio: 'ignore', shell: process.platform === 'win32' });
    } catch (err) {
      reject(err);
      return;
    }
    const onAbort = () => child.kill('SIGKILL');
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`warm-up timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); };
    child.once('error', (err) => { cleanup(); reject(err); });
    child.once('exit', (code, sigName) => {
      cleanup();
      // A signal-killed child (OOM, external kill, our own abort) did NOT
      // complete a warm-up — report it as an error, not a success (code null).
      if (sigName) { reject(new Error(`claude terminated by ${sigName}`)); return; }
      resolve(code ?? 0);
    });
  });
}

function iso(ts) {
  return ts ? new Date(ts).toISOString() : null;
}
