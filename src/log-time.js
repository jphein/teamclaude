// The time on the server's own log lines.
//
// Under a supervisor that writes stdout to a plain file (OpenRC, launchd, a
// shell redirect) nothing dates a line, so an outage could not be placed in
// time from the log. A terminal shows lines as they come and the systemd
// journal dates each one itself, so neither gets a second time.

/**
 * @param {{ isTTY?: boolean, env?: Record<string, string | undefined> }} [opts]
 * @returns {boolean} whether whoever reads stdout would otherwise see no time
 */
export function wantsLogTime({ isTTY = !!process.stdout.isTTY, env = process.env } = {}) {
  return !isTTY && !env.JOURNAL_STREAM;
}

/**
 * Put the UTC time in front of every console.log, error and warn call. Install
 * it before anything else that wraps the console (the activity log, the routing
 * events), so those still read the line as it was written.
 *
 * @param {{ target?: Pick<Console, 'log' | 'error' | 'warn'>, now?: () => number }} [opts]
 * @returns {() => void} the undo
 */
export function stampConsole({ target = console, now = Date.now } = {}) {
  const original = { log: target.log, error: target.error, warn: target.warn };
  for (const level of /** @type {const} */ (['log', 'error', 'warn'])) {
    target[level] = (/** @type {unknown[]} */ ...args) => {
      const time = new Date(now()).toISOString();
      // Joined to a leading string, which may be a format string and has to stay the first argument.
      if (typeof args[0] === 'string') original[level].call(target, `${time} ${args[0]}`, ...args.slice(1));
      else original[level].call(target, time, ...args);
    };
  }
  return () => { Object.assign(target, original); };
}
