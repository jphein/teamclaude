// A process-wide budget for buffered request bodies (security scan 12-11 F19).
//
// The forward path buffers every request body (so it can be resent on another account after a 429), and so does the
// token relay. proxy.maxBodyBytes caps one body, but nothing capped how many buffer at once: N parallel uploads held
// N × 64 MiB, and the VM has under 1 GiB. Each request now takes its bytes from one shared budget as they arrive and
// gives them back when its response closes; one client (one authenticating key) may hold at most half of it, so a
// single tenant cannot starve the rest. Over either limit the request is answered 503 with Retry-After, not buffered.
// What is counted is each body as received, then as rewritten up front (resize). This limits the bodies held, not all
// the memory bodies use: the copies made while a body is assembled, decoded, parsed or rewritten, and an attempt's own
// rewritten copy, are not counted. The default, at most a quarter of the machine's memory, leaves the rest for those.
import os from 'node:os';

/** The default budget never exceeds this, and never a quarter of the machine's memory. */
export const DEFAULT_BODY_BUDGET_CAP = 256 * 1024 * 1024;
/** The share of the budget one client may hold. */
export const CLIENT_SHARE = 0.5;

/**
 * The budget in bytes, read from proxy.maxBufferedBodyBytes by the same rules as proxy.maxBodyBytes: a quoted number
 * counts, a blank string is unset, 0 opts out (Infinity).
 * @param {any} config
 * @param {number} [totalMem]
 * @returns {number}
 */
export function resolveBodyBudgetBytes(config, totalMem = os.totalmem()) {
  const raw = config?.proxy?.maxBufferedBodyBytes;
  const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
  if (n === 0) return Infinity;
  if (Number.isFinite(n) && n > 0) return n;
  return Math.min(DEFAULT_BODY_BUDGET_CAP, Math.floor(totalMem / 4));
}

/**
 * The shared counter.
 * @returns {{ take: (client: string|null, n: number, limit: number) => boolean, give: (client: string|null, n: number) => void, stats: () => { bytes: number, clients: number } }}
 */
export function createBodyBudget() {
  let total = 0;
  /** @type {Map<string|null, number>} */
  const byClient = new Map();
  return {
    take(client, n, limit) {
      const mine = byClient.get(client) ?? 0;
      // Counted even while the limit is off, so turning it on by a reload charges the bodies already held.
      if (limit !== Infinity && (total + n > limit || mine + n > Math.floor(limit * CLIENT_SHARE))) return false;
      total += n;
      byClient.set(client, mine + n);
      return true;
    },
    give(client, n) {
      if (!(n > 0)) return;
      total = Math.max(0, total - n);
      const left = (byClient.get(client) ?? 0) - n;
      if (left > 0) byClient.set(client, left); else byClient.delete(client);
    },
    stats() { return { bytes: total, clients: byClient.size }; },
  };
}

/**
 * One request's hold on the budget: take() as chunks arrive, resize() when a rewrite replaces the body, release() once
 * (idempotent) when the response closes.
 * @param {ReturnType<typeof createBodyBudget>} budget
 * @param {string|null} client
 * @param {() => number} limit  read on every take, so a reload applies to the next chunk
 */
export function holdFor(budget, client, limit) {
  let held = 0;
  let released = false;
  return {
    /** @param {number} n @returns {boolean} */
    take(n) {
      if (released) return false;
      if (!budget.take(client, n, limit())) return false;
      held += n;
      return true;
    },
    /**
     * Charge the body as it now stands: take the growth (false, taking nothing, when that would go over) or give back
     * the shrinkage.
     * @param {number} n
     * @returns {boolean}
     */
    resize(n) {
      if (released) return false;
      if (n > held) return this.take(n - held);
      budget.give(client, held - n);
      held = n;
      return true;
    },
    release() {
      if (released) return;
      released = true;
      budget.give(client, held);
      held = 0;
    },
    /** @returns {number} */
    held() { return held; },
  };
}

/** The proxy's one budget. */
export const bodyBudget = createBodyBudget();
