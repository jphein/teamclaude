import { writeFileSync, renameSync, rmSync } from 'node:fs';

// Restart drain: on SIGTERM the proxy stops listening, lets every response already being delivered
// finish (a stream counts until its last byte: AccountManager.openStreams), turns new requests away
// with a retryable 503 (forwardRequest), and exits when nothing is open or the deadline passes.
// 2026-11-16: restarts cut live streams (Squire 08:35 "Connection lost mid-response") because shutdown
// closed every connection at once and the restart gate counted requests only until their headers.
//
// The deadline must stay below the service manager's TERM-to-KILL wait (OpenRC retry=TERM/<n>/KILL):
// drainSeconds defaults to 8 for the VM's TERM/10, and goes up only together with that wait.

export const DEFAULT_DRAIN_SECONDS = 8;

// The drain marker (ubox0 #127, 2026-11-16): the ubox0 watchdog restarts the service after two missed
// status probes, and a draining proxy no longer listens. While this file exists and is younger than
// 110 s the watchdog stands down. Its directory is created jp-owned by the VM's start_pre; on any host
// without that directory the marker is skipped quietly. Published atomically: a fresh temp file created
// exclusively (never opens a planted symlink or FIFO), then renamed over the marker path (rename replaces
// a symlink itself, never its target), so a failed write never leaves a marker that looks valid.
export const DRAIN_MARKER = '/var/lib/teamclaude/drain/draining';

/** @returns {boolean} true once the marker is in place @param {string} marker @param {(l: string) => void} log */
export function writeDrainMarker(marker, log) {
  const tmp = `${marker}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, `${process.pid} ${new Date().toISOString()}\n`, { flag: 'wx', mode: 0o644 });
    renameSync(tmp, marker);
    return true;
  } catch (e) {
    try { rmSync(tmp, { force: true }); } catch { /* nothing to clean */ }
    const code = /** @type {any} */ (e)?.code;
    if (code !== 'ENOENT') log(`[TeamClaude] Drain marker ${marker} not written (${code || 'error'}): the host watchdog may restart during this drain`);
    return false;
  }
}

/**
 * @param {{ am: { openStreams: () => number, draining?: boolean }, closeListeners: () => void, closeAll: () => void,
 *   drainMs: number, pollMs?: number, now?: () => number, sleep?: (ms: number) => Promise<void>, log?: (line: string) => void,
 *   marker?: string|null }} opts
 * @returns {Promise<{ drained: boolean, open: number, waitedMs: number }>}
 */
export async function drain({ am, closeListeners, closeAll, drainMs, pollMs = 250, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = console.log, marker = null }) {
  const start = now();
  am.draining = true;
  // written before the listeners close, so no watchdog probe can miss without the marker in place
  const marked = marker ? writeDrainMarker(marker, log) : false;
  try {
    return await drainBody({ am, closeListeners, closeAll, drainMs, pollMs, now, sleep, log, start });
  } finally {
    if (marked) { try { rmSync(/** @type {string} */ (marker), { force: true }); } catch { /* best effort */ } }
  }
}

/** @param {any} o */
async function drainBody({ am, closeListeners, closeAll, drainMs, pollMs, now, sleep, log, start }) {
  try { closeListeners(); } catch { /* already closed */ }
  let open = am.openStreams();
  if (open > 0) log(`[TeamClaude] Draining: ${open} open stream${open === 1 ? '' : 's'}, up to ${Math.round(drainMs / 1000)}s`);
  while (open > 0 && now() - start < drainMs) {
    await sleep(Math.max(1, Math.min(pollMs, drainMs - (now() - start))));
    open = am.openStreams();
  }
  const waitedMs = now() - start;
  if (open > 0) log(`[TeamClaude] Drain deadline: ${open} stream${open === 1 ? '' : 's'} still open after ${Math.round(waitedMs / 1000)}s; closing`);
  else if (waitedMs > 0) log(`[TeamClaude] Drained in ${(waitedMs / 1000).toFixed(1)}s`);
  try { closeAll(); } catch { /* already closed */ }
  return { drained: open === 0, open, waitedMs };
}

/** drainSeconds from the config: a non-negative number, else the default. @param {any} config */
export function drainMsFrom(config) {
  const raw = config?.drainSeconds;
  const s = typeof raw === 'number' ? raw : NaN; // unset, null or a string is the default, never 0
  return (Number.isFinite(s) && s >= 0 ? s : DEFAULT_DRAIN_SECONDS) * 1000;
}

// ── Operator drain (upstream 96e1255, #601) ─────────────────────────────────
// POST /teamclaude/drain and /teamclaude/undrain: the state behind them. Separate from the restart
// drain above (am.draining, set only on SIGTERM): this one is the operator's, the process keeps
// listening, and the control plane stays open so an undrain works.
//
// A draining proxy refuses NEW requests through the forwarding listener with a 503 and leaves the
// ones already in flight alone, so a long streaming answer finishes. It is not the upstream
// admission gate (admission-gate.js), which bounds how many upstream requests run at once; this one
// is about whether the proxy takes new work at all.
//
// What is counted: each request the forwarding listener admits, from the moment it is admitted
// until the listener is done with it. That covers MITM-intercepted requests too, since they run
// through the same listener. Not counted: blind CONNECT tunnels (passthrough), the WebSocket relay
// used by Remote Control, and absolute-form forward-proxy requests. None of those is refused either.
//
// Upstream's proxy.drainTimeoutSeconds (an opt-in SIGTERM wait on this count) is not taken: the
// fork's drainSeconds above already makes every SIGTERM wait for open streams, with the watchdog
// marker, under the VM's TERM-to-KILL window; a second key for the same window would conflict. Its
// waitForIdle went with it: nothing here waits on this count.

/**
 * @typedef {{ draining: boolean, since: string|null, inFlight: number }} DrainStatus
 */

// The Retry-After on a refused request: long enough that a client does not hammer a proxy that is
// draining, short enough that an undrain or a restart is picked up quickly.
export const DRAIN_RETRY_AFTER_SECONDS = 5;

// The `error.type` of a request refused while draining (the operator drain here, and the restart
// drain in server.js forwardRequest). Not `overloaded_error`: that is Anthropic's word for a model out
// of capacity, and Claude Code with a `fallbackModel` answers a few of those in a row by moving the
// conversation to that model ("Switched to ... due to high demand"). A proxy that is draining or
// restarting is no reason to change model, and the fallback model's request would be refused the
// same way. `api_error` 503s are retried on the model the turn asked for (upstream 18b2508).
export const DRAIN_ERROR_TYPE = 'api_error';

/** @typedef {ReturnType<typeof createDrainState>} DrainState */

/**
 * @returns {{
 *   isDraining: () => boolean,
 *   start: () => void,
 *   stop: () => void,
 *   status: () => DrainStatus,
 *   enter: () => () => void,
 * }}
 */
export function createDrainState() {
  let draining = false;
  /** @type {string|null} */
  let since = null;
  let inFlight = 0;

  return {
    isDraining: () => draining,

    // A second start keeps the first moment, so `since` says when the drain began.
    start() {
      if (draining) return;
      draining = true;
      since = new Date().toISOString();
    },

    stop() {
      draining = false;
      since = null;
    },

    status() {
      return { draining, since, inFlight };
    },

    // Counts one request. The returned release uncounts it, and only the first call does anything,
    // so a path that releases twice cannot drive the count below what is really in flight.
    enter() {
      inFlight++;
      let left = false;
      return () => {
        if (left) return;
        left = true;
        inFlight--;
      };
    },
  };
}
