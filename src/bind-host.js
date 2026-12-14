// Where this process dials its own proxy: the numeric address the listening
// socket actually holds, never a hard-coded 127.0.0.1 and never the bind
// hostname re-resolved (security scan 12-11 F13). A server bound to one
// specific address leaves 127.0.0.1:<port> free for any local user to take;
// a hostname such as localhost can resolve to another family at dial time
// than at bind time; and an IPv6 wildcard listener may be IPv6-only. Whatever
// dials the wrong socket with the proxy key hands the key over.
import net from 'node:net';
import dns from 'node:dns/promises';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * The address to dial for a listening server, from its `server.address()`; null while it is not listening (or
 * listens on a pipe). A wildcard is not an address to dial: 0.0.0.0 is dialled as 127.0.0.1, and :: as ::1, which
 * the IPv6 wildcard owns whether or not it is IPv6-only.
 * @param {unknown} addr  `server.address()`
 * @returns {string|null}
 */
export function dialAddress(addr) {
  if (!addr || typeof addr !== 'object') return null;
  const a = /** @type {{ address?: unknown }} */ (addr).address;
  if (typeof a !== 'string' || !net.isIP(a)) return null;
  if (a === '0.0.0.0') return '127.0.0.1';
  if (a === '::') return '::1';
  return a;
}

/**
 * The host a client command on this machine dials for a proxy configured to bind `bound` (TEAMCLAUDE_HOST or
 * proxy.host), before any name is resolved: the client is another process, so the socket's own address is not at
 * hand. A wildcard as loopback of its own family: 0.0.0.0 (or nothing configured) as 127.0.0.1, :: as ::1, which an
 * IPv6 wildcard owns whether or not it is IPv6-only. A specific address as itself; a name as written, for
 * resolveClientDialHost to resolve.
 * @param {unknown} bound
 * @returns {string}
 */
export function clientDialHost(bound) {
  const b = String(bound ?? '').trim().replace(/^\[(.*)\]$/, '$1');
  if (b === '' || b === '0.0.0.0') return '127.0.0.1';
  if (b === '::') return '::1';
  return b;
}

/**
 * Where the running server records the address its socket holds: beside the config, so a second instance with its
 * own config keeps its own record, in the operator's own directory.
 * @param {string} configPath
 * @returns {string}
 */
export function listenRecordPath(configPath) {
  return join(dirname(configPath), 'teamclaude-listen.json');
}

/**
 * Record, once the server listens, the numeric address its socket holds, for client commands on this machine to
 * dial when the bind is a name (resolveClientDialHost). 0600, replaced whole by rename.
 * @param {string} file
 * @param {{ port: number, address: string }} rec
 */
export function writeListenRecord(file, { port, address }) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ pid: process.pid, port, address }) + '\n', { mode: 0o600 });
  renameSync(tmp, file);
}

/**
 * The running server's record for `port`, or null: no record, another port, not an address, or its process gone.
 * @param {string} file
 * @param {unknown} port
 * @returns {{ address: string }|null}
 */
export function readListenRecord(file, port) {
  let rec;
  try { rec = JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
  if (!rec || typeof rec !== 'object' || rec.port !== Number(port) || typeof rec.address !== 'string' || !net.isIP(rec.address)) return null;
  if (!Number.isInteger(rec.pid) || rec.pid <= 0) return null;
  try { process.kill(rec.pid, 0); } catch { return null; }
  return { address: rec.address };
}

/**
 * clientDialHost, with a name turned into a number before anything is sent: the client that receives the URL
 * (Claude Code is a Bun binary) never resolves it again, so it cannot land on the other loopback family or another
 * of the name's addresses, where a squatter may sit. The number is the running server's own record of its socket
 * when there is one (readListenRecord); otherwise the name's first address, which is what server.listen binds for a
 * name but can differ from it if the answer changed since. A name that does not resolve is refused, never handed on.
 * @param {unknown} bound
 * @param {{ lookup?: (host: string) => Promise<{ address: string }>, record?: { address: string }|null }} [opts]
 * @returns {Promise<string>}
 */
export async function resolveClientDialHost(bound, { lookup = (h) => dns.lookup(h), record = null } = {}) {
  const host = clientDialHost(bound);
  if (net.isIP(host)) return host;
  const recorded = record ? dialAddress(record) : null;
  if (recorded) return recorded;
  let address;
  try {
    ({ address } = await lookup(host));
  } catch (err) {
    throw new Error(`the proxy's bind host ${host} does not resolve (${/** @type {any} */ (err)?.code || err}); set proxy.host or TEAMCLAUDE_HOST to an address`);
  }
  const dial = dialAddress({ address });
  if (!dial) throw new Error(`the proxy's bind host ${host} resolved to ${address}, which is not an address to dial`);
  return dial;
}

/**
 * `host` as it goes into a URL's authority: an IPv6 literal in brackets.
 * @param {string} host
 * @returns {string}
 */
export function urlHost(host) {
  return net.isIPv6(host) ? `[${host}]` : host;
}
