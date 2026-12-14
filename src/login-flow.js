// Signing in from a terminal that may not be on the machine with the browser.
//
// Both OAuth logins (Claude's and Codex's) normally end the same way: the
// browser is sent back to a loopback listener with an authorization code. That
// only works when the browser runs on the machine the listener does. Over SSH
// it does not: xdg-open fails or opens a window nobody can see, and the
// laptop's browser cannot reach the remote 127.0.0.1. So a login here can also
// be finished by pasting what the browser was left holding, and the two ways
// race. The pieces both providers share live here: telling a remote terminal
// from a local one, opening a browser, the race itself, and the CLI's paste
// prompt.

import { spawn } from 'node:child_process';
import { lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';
import { envVar } from './brand.js';
import { sanitizeText } from './safe-text.js';

/** How long a CLI login waits for the browser or a paste before it gives up. */
export const LOGIN_TIMEOUT_MS = 120_000;

/** The TUI login panel's wait. Longer than the CLI's because the panel's usual
 *  case is the slow one: a link opened on another device, a sign-in there, and
 *  a code carried back by hand. Esc ends it sooner, and nothing but port 1455
 *  (Codex) is held meanwhile. */
export const PANEL_LOGIN_TIMEOUT_MS = 5 * 60_000;

/**
 * What a started sign-in needs from whoever shows it to a person: the TUI's
 * login panel, which owns the screen and the keyboard while it is open.
 *
 * @typedef {object} LoginPrompt
 * @property {'claude' | 'codex'} provider
 * @property {string} url  the link to show and copy; it works from any device
 * @property {boolean} remote  the terminal looks remote, so no browser was opened here
 * @property {boolean} listening  a loopback listener is waiting for the browser to come back by itself
 * @property {string | null} note  why that listener is not running, when it matters
 * @property {(text: string) => boolean} submit  a pasted answer: true when it settled the
 *   login, false when there was nothing to use; throws, with a message for the person,
 *   when the paste cannot be used
 */

/**
 * Whether this terminal looks like it is somewhere other than the user's
 * browser.
 *
 * An SSH session says so in its environment. A Linux box with no display
 * server has no browser to open even when nobody came in over SSH (a
 * container, a console login on a server). Neither test can see everything: a
 * server started by a service inside tmux and attached over SSH later carries
 * the environment it started with, not the attaching client's. That case is
 * what `TEAMCLAUDE_REMOTE` is for: `1` says remote whatever the environment
 * shows, `0` says local. Nothing relies on the answer alone. It decides
 * whether a browser is worth opening here (and, for Claude, the loopback
 * listener only that browser could reach); the TUI panel and a CLI login on a
 * terminal take a paste either way.
 *
 * @param {Record<string, string | undefined>} [env]
 * @param {string} [platform]
 */
export function isRemoteSession(env = process.env, platform = process.platform) {
  const forced = envVar('REMOTE', env);
  if (forced === '1') return true;
  if (forced === '0') return false;
  if (env.SSH_CONNECTION || env.SSH_TTY) return true;
  return platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY;
}

/**
 * Open `url` in the default browser, without waiting for it.
 *
 * Best effort and never in the way. Every caller also puts the URL in front of
 * the person, so a failure costs one console line (the TUI's activity pane, or
 * stderr) and never an exception. Detached with no stdio, so an opener that
 * falls back to a text browser cannot take the terminal, and one that hangs
 * cannot hold the sign-in up. No shell outside Windows, so nothing in the URL
 * can be read as shell syntax.
 *
 * @param {string} url
 */
export function openBrowser(url) {
  const o = opener();
  const href = checkedHref(url, o.report);
  if (href) launch(o, href);
}

/**
 * Open `url` in the default browser without putting it on the opener's
 * command line.
 *
 * Any account on the machine can read a process's arguments (`ps`,
 * /proc/<pid>/cmdline), and the opener and the browser it starts both carry
 * the link there. That matters for a link that is itself a credential:
 * callback.net's approval link carries the poll token that claims the sign-in
 * (security scan 12-11 F20). So the link goes into a page only this user can
 * read, in a directory only this user can enter, and the opener is handed the
 * page's path; the page sends the browser on to the link. A browser follows
 * that redirect itself; an opener or browser set up to hand http links to some
 * other program would put the link on that program's command line, which is
 * outside what this can control. A browser that cannot read the page (one
 * confined away from that directory) shows an error instead; the link is never
 * passed to the opener as a fallback, and the caller has put it on the screen.
 *
 * POSIX only. On Windows the file modes below do not make a file private (its
 * ACL is inherited), so nothing is opened there and the person opens the
 * printed link by hand.
 *
 * The page is needed only until the browser has read it, so it goes
 * `ttlMs` after it is opened (a minute), when the returned function is
 * called, or at a normal exit, whichever comes first. Signals are left alone:
 * the process ends on them as it always has, and a page left behind that way
 * stays readable by this user only and is swept by the next call once it is
 * older than the poll token's lifetime (STALE_PAGE_MS).
 *
 * Both happen only in a parent no other user can rename or replace entries in
 * (see safeParent); in any other, nothing is opened and the person opens the
 * printed link by hand.
 *
 * Best effort, like openBrowser: a failure costs a console line.
 *
 * @param {string} url
 * @param {{ dir?: string, ttlMs?: number }} [opts]  where the page's directory is made (default: privatePageDir()),
 *   and how long the page is kept (default PAGE_TTL_MS)
 * @returns {() => void}  removes the page; call it once the link has done its work (safe to call twice)
 */
export function openBrowserPrivately(url, { dir, ttlMs = PAGE_TTL_MS } = {}) {
  const o = opener();
  const href = checkedHref(url, o.report);
  if (!href) return () => {};
  if (o.win) {
    o.report('on Windows this link is not handed to a browser, as nothing here can keep it private');
    return () => {};
  }
  const parent = safeParent(dir ?? privatePageDir());
  if (!parent) {
    o.report('the link is not handed to a browser: the directory for its page is one other users can change');
    return () => {};
  }
  sweepStalePages(parent);
  let d = '';
  /** @type {NodeJS.Timeout | null} */
  let timer = null;
  const remove = () => {
    process.off('exit', remove);
    if (timer) { clearTimeout(timer); timer = null; }
    if (!d) return;
    const gone = d;
    d = '';
    try { rmSync(gone, { recursive: true, force: true }); } catch { /* best effort */ }
  };
  try {
    // mkdtemp makes the directory 0700 whatever the umask; the page is 0600.
    d = mkdtempSync(join(parent, PAGE_PREFIX));
    const page = join(d, 'open.html');
    writeFileSync(page, redirectPage(href), { mode: 0o600, flag: 'wx' });
    process.once('exit', remove);
    timer = setTimeout(remove, ttlMs);
    timer.unref();
    launch(o, pathToFileURL(page).href);
  } catch (err) {
    o.report(err instanceof Error ? err.message : String(err));
    remove();
  }
  return remove;
}

/**
 * `dir`'s real path when no other user can rename, remove or replace an entry anywhere along it, else null: every
 * directory from it up to / is owned by root or by this user, and is not writable by group or others unless it has
 * the sticky bit (as /tmp does, where only an entry's owner can rename or remove it). The page's directory is made
 * there, and leftovers are swept there, so nobody can slip their own directory in under our name, or swap a live
 * page in for a stale one between the sweep's check and its removal.
 * @param {string} dir
 * @returns {string|null}
 */
export function safeParent(dir) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  let real;
  try { real = realpathSync(dir); } catch { return null; }
  if (uid == null) return real;   // no uids (not POSIX); callers on Windows have returned already
  for (let p = real; ; p = dirname(p)) {
    let s;
    try { s = lstatSync(p); } catch { return null; }
    if (!s.isDirectory() || (s.uid !== 0 && s.uid !== uid)) return null;
    if ((s.mode & 0o022) !== 0 && (s.mode & 0o1000) === 0) return null;
    if (dirname(p) === p) return real;
  }
}

/** How long a page is kept: long enough for a browser to start and read it. */
export const PAGE_TTL_MS = 60_000;
/** A leftover page older than this holds a poll token past its lifetime (15 minutes) and is swept. */
export const STALE_PAGE_MS = 15 * 60_000;
const PAGE_PREFIX = 'teamclaude-open-';

/**
 * Remove this user's leftover page directories in `parent` older than STALE_PAGE_MS: ones a process that ended on a
 * signal left behind. Only directories named like ours and owned by this user; a link or anything else is left alone.
 * @param {string} parent @param {number} [now]
 */
export function sweepStalePages(parent, now = Date.now()) {
  // Only where no one else can swap an entry between the check below and the removal.
  const safe = safeParent(parent);
  if (!safe) return;
  parent = safe;
  let names;
  try { names = readdirSync(parent); } catch { return; }
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  for (const name of names) {
    if (!name.startsWith(PAGE_PREFIX)) continue;
    const path = join(parent, name);
    try {
      const st = lstatSync(path);
      if (!st.isDirectory() || (uid != null && st.uid !== uid) || now - st.mtimeMs < STALE_PAGE_MS) continue;
      rmSync(path, { recursive: true, force: true });
    } catch { /* gone already, or not ours to read */ }
  }
}

/**
 * Where openBrowserPrivately makes its page's directory: $XDG_RUNTIME_DIR when
 * it is a directory of this user's that no one else may enter, else the
 * system's temporary directory (the page's own directory is 0700 there).
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function privatePageDir(env = process.env) {
  const run = env.XDG_RUNTIME_DIR;
  if (run) {
    try {
      const s = statSync(run);
      const mine = typeof process.getuid !== 'function' || s.uid === process.getuid();
      if (s.isDirectory() && mine && (s.mode & 0o077) === 0) return run;
    } catch { /* not there: the temp dir */ }
  }
  return tmpdir();
}

/** @param {string} href  already re-serialized by checkedHref */
function redirectPage(href) {
  const attr = href.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/'/g, '&#39;');
  return '<!doctype html>\n<meta charset="utf-8">\n<meta name="referrer" content="no-referrer">\n'
    + `<meta http-equiv="refresh" content="0;url=${attr}">\n<title>TeamClaude sign-in</title>\n`
    + `<p><a href="${attr}" rel="noreferrer">Continue to sign in</a></p>\n`;
}

function opener() {
  const win = process.platform === 'win32';
  const cmd = process.platform === 'darwin' ? 'open' : win ? 'start' : 'xdg-open';
  const report = (/** @type {string} */ why) => console.error(`Could not open a browser (${cmd}): ${why}. Open the link by hand instead.`);
  return { win, cmd, report };
}

/**
 * The link re-serialized through URL, or null (reported) when it is not http(s).
 * The callback.net verification link comes from that server, not from us.
 * Re-serialized, a quote or space in it is percent-encoded and cannot break
 * out of cmd's quoting in launch(); anything but http(s) is refused.
 * @param {string} url @param {(why: string) => void} report
 */
function checkedHref(url, report) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error(`refusing a ${u.protocol} link`);
    return u.href;
  } catch (err) {
    report(err instanceof Error ? err.message : String(err));
    return null;
  }
}

/** @param {ReturnType<typeof opener>} o @param {string} target  an http(s) or file: URL */
function launch({ win, cmd, report }, target) {
  try {
    // `start` reads its first quoted argument as a window title, and cmd would
    // split an unquoted URL at `&`.
    const child = spawn(cmd, win ? ['""', `"${target}"`] : [target], { stdio: 'ignore', shell: win, detached: !win });
    child.on('error', err => report(err.message));
    child.on('exit', code => { if (code) report(`exit code ${code}`); });
    child.unref();
  } catch (err) {
    report(err instanceof Error ? err.message : String(err));
  }
}

/**
 * The two ways an authorization code comes back, raced: the loopback listener
 * the browser is redirected to, and a paste.
 *
 * The first to produce a usable value wins and `onSettle` runs once (it closes
 * the listener). A paste that cannot be used throws from `submit` and leaves
 * the race running, so a wrong paste costs a retry rather than the whole
 * sign-in. Cancelling through `signal` and the timeout both reject `result`.
 *
 * @template T
 * @param {object} opts
 * @param {Promise<T> | null} [opts.listener]  the browser's redirect; null when nothing is listening
 * @param {(text: string) => T | null} opts.parse  a paste as the same value: null when nothing
 *   was pasted, an exception when the paste cannot be used
 * @param {AbortSignal | null} [opts.signal]
 * @param {number} [opts.timeoutMs]  0 waits for ever
 * @param {() => void} [opts.onSettle]
 * @returns {{ result: Promise<T>, settled: Promise<void>, submit: (text: string) => boolean }}
 */
export function codeRace({ listener = null, parse, signal = null, timeoutMs = LOGIN_TIMEOUT_MS, onSettle = () => {} }) {
  /** @type {(value: T) => void} */
  let resolve = () => {};
  /** @type {(err: unknown) => void} */
  let reject = () => {};
  /** @type {Promise<T>} */
  const result = new Promise((res, rej) => { resolve = res; reject = rej; });
  let done = false;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;

  /** @param {() => void} settle */
  const finish = settle => {
    if (done) return;
    done = true;
    if (timer) clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    try { onSettle(); } finally { settle(); }
  };
  const onAbort = () => finish(() => reject(cancelReason(signal)));

  if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
    timer = setTimeout(() => finish(() => reject(new Error(`Login timed out after ${formatMinutes(timeoutMs)}`))), timeoutMs);
    // A CLI login is kept alive by its listener or its prompt, not by this.
    timer.unref?.();
  }
  listener?.then(value => finish(() => resolve(value)), err => finish(() => reject(err)));
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort, { once: true });

  /** @param {string} text */
  const submit = text => {
    if (done) return false;
    const value = parse(String(text ?? ''));
    if (value == null) return false;
    finish(() => resolve(value));
    return true;
  };
  // `settled` handles `result` itself, so a race nobody awaited cannot end the
  // process with an unhandled rejection when it later times out.
  const settled = result.then(() => {}, () => {});
  return { result, settled, submit };
}

/** An explicit abort reason is the message; a bare abort() is a cancel, named
 *  AbortError so a caller can tell the operator's own Esc from a failure.
 *  @param {AbortSignal | null} signal */
function cancelReason(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error && reason.name !== 'AbortError') return reason;
  const err = new Error('Login cancelled');
  err.name = 'AbortError';
  return err;
}

/** @param {number} ms */
function formatMinutes(ms) {
  const mins = ms / 60_000;
  if (mins < 1) return `${Math.round(ms / 1000)} seconds`;
  const n = Number.isInteger(mins) ? String(mins) : mins.toFixed(1);
  return `${n} minute${mins === 1 ? '' : 's'}`;
}

/**
 * Ask the terminal for a paste until one is taken or the race ends another way.
 *
 * A paste the flow cannot use is reported and asked for again. Ctrl-C, or the
 * end of input, calls `onEnd`: the caller turns that into a cancel, since a
 * login nobody can paste into and nobody is waiting on would otherwise sit out
 * its whole timeout.
 *
 * @param {object} opts
 * @param {(text: string) => boolean} opts.submit
 * @param {Promise<unknown>} opts.settled  the race is over (the prompt closes)
 * @param {string} opts.prompt
 * @param {() => void} opts.onEnd
 * @param {NodeJS.ReadableStream} [opts.input]
 * @param {NodeJS.WritableStream} [opts.output]
 */
export function pasteFromTerminal({ submit, settled, prompt, onEnd, input = process.stdin, output = process.stderr }) {
  const rl = createInterface({ input, output });
  let open = true;
  const close = () => {
    if (!open) return;
    open = false;
    rl.close();
  };
  rl.on('close', () => {
    if (!open) return;
    open = false;
    onEnd();
  });
  rl.on('SIGINT', () => { close(); onEnd(); });
  settled.then(close);
  const ask = () => {
    if (!open) return;
    rl.question(prompt, answer => {
      try {
        if (submit(answer)) { close(); return; }
      } catch (err) {
        // The reason can quote what the provider put in the redirect, and
        // that must not reach the terminal as escape sequences.
        output.write(`${sanitizeText(err instanceof Error ? err.message : err)}\n`);
      }
      ask();
    });
  };
  ask();
}
