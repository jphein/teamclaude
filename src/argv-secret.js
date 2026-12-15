// Secrets that must not ride in argv (security scan 12-11 F34).
//
// A process's command line is /proc/<pid>/cmdline, which every local user can
// read unless /proc is mounted with hidepid: `ps -eo args` shows it for as long
// as the process runs. `import --json` used to take an account's OAuth access
// and refresh tokens there, and `--routing` / `routing <name> <url>` an egress
// proxy's user:pass. Two other spellings keep the value out of argv:
//
//   -          read it from stdin           (`teamclaude import --json - < creds.json`)
//   env:NAME   read it from the environment (`TC_ROUTING=… teamclaude routing a env:TC_ROUTING`)
//
// /proc/<pid>/environ is readable by the process's owner (and root) only.
// An inline value still works, so nothing that already calls these commands
// breaks; when it carries a credential, a warning names the safe spellings.

/** Largest stdin read accepted: a credentials document is a few KiB. */
export const MAX_STDIN_SECRET_BYTES = 1024 * 1024;

export class ArgvSecretError extends Error {}

/**
 * `env:NAME` → the variable's value. Anything else → null (not this spelling).
 * @param {string} value
 * @param {Record<string, string|undefined>} [env]
 * @returns {string|null}
 */
export function fromEnvSpelling(value, env = process.env) {
  const m = /^env:([A-Za-z_][A-Za-z0-9_]*)$/.exec(value);
  if (!m) return null;
  // Own string properties only: a plain object passed as `env` would otherwise answer env:toString (xreview PR 166 r1).
  const v = Object.prototype.hasOwnProperty.call(env, m[1]) ? env[m[1]] : undefined;
  if (typeof v !== 'string' || v === '') throw new ArgvSecretError(`environment variable ${m[1]} is not set`);
  return v;
}

/**
 * The whole of `stream` as UTF-8 text, bounded.
 * @param {AsyncIterable<Buffer|string> & { isTTY?: boolean }} [stream]
 * @param {number} [maxBytes]
 * @returns {Promise<string>}
 */
export async function readStdinText(stream = process.stdin, maxBytes = MAX_STDIN_SECRET_BYTES) {
  if (stream.isTTY) throw new ArgvSecretError('stdin is a terminal: pipe or redirect the value in (e.g. < creds.json)');
  /** @type {Buffer[]} */
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    size += buf.length;
    if (size > maxBytes) throw new ArgvSecretError(`stdin is larger than ${maxBytes} bytes`);
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * A secret-bearing CLI value: `-` reads stdin, `env:NAME` the environment, anything else is the value itself
 * (and `inline` says so, for the caller's warning).
 * @param {string} value
 * @param {{ env?: Record<string, string|undefined>, stdin?: AsyncIterable<Buffer|string> & { isTTY?: boolean } }} [io]
 * @returns {Promise<{ value: string, inline: boolean }>}
 */
export async function resolveSecretArg(value, { env = process.env, stdin = process.stdin } = {}) {
  if (value === '-') return { value: (await readStdinText(stdin)).trim(), inline: false };
  const fromEnv = fromEnvSpelling(value, env);
  if (fromEnv != null) return { value: fromEnv.trim(), inline: false };
  return { value, inline: true };
}

/**
 * Whether a proxy URL carries a user or password.
 * @param {string} value
 */
export function urlHasCredentials(value) {
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `http://${value}`);
    return !!(u.username || u.password);
  } catch {
    return /@/.test(value);
  }
}

/**
 * The warning an inline secret gets (stderr).
 * @param {string} flag e.g. `--json`
 * @param {string} [example] the safe spelling to suggest
 */
export function inlineSecretWarning(flag, example) {
  return `Warning: ${flag} on the command line is readable by other users on this host (ps, /proc/<pid>/cmdline) while this runs. `
    + `Pass it as ${example || `${flag} - (stdin) or ${flag} env:NAME`} instead.`;
}
