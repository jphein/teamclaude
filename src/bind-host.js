// Where this process dials its own proxy: the numeric address the listening
// socket actually holds, never a hard-coded 127.0.0.1 and never the bind
// hostname re-resolved (security scan 12-11 F13). A server bound to one
// specific address leaves 127.0.0.1:<port> free for any local user to take;
// a hostname such as localhost can resolve to another family at dial time
// than at bind time; and an IPv6 wildcard listener may be IPv6-only. Whatever
// dials the wrong socket with the proxy key hands the key over.
import net from 'node:net';
import dns from 'node:dns/promises';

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
 * resolveClientDialHost to resolve or refuse.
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
 * clientDialHost, turned into the number a client command on this machine sends the proxy key (or Claude Code's
 * login) to. The client that receives the URL (Claude Code is a Bun binary) never resolves a name again, so it cannot
 * land on the other loopback family, or on another of the name's addresses, where a squatter may sit.
 *
 * An address bind is its own answer. `localhost` is resolved as server.listen resolved it (the first address
 * dns.lookup gives): its answer comes from root-owned configuration (/etc/hosts, nsswitch), which no local user can
 * move between the server's start and this command. Any other name is refused: its answer can change after the
 * server bound it, and nothing here can confirm which address the server holds, so no key goes to a guess (xreview
 * PR 151 r2). Set proxy.host or TEAMCLAUDE_HOST to the address instead.
 * @param {unknown} bound
 * @param {{ lookup?: (host: string) => Promise<{ address: string }> }} [opts]
 * @returns {Promise<string>}
 */
export async function resolveClientDialHost(bound, { lookup = (h) => dns.lookup(h) } = {}) {
  const host = clientDialHost(bound);
  if (net.isIP(host)) return host;
  if (host.toLowerCase() !== 'localhost') {
    throw new Error(`the proxy binds by the name ${host}; client commands send the proxy key only to an address, since which of a name's addresses the server holds cannot be confirmed: set proxy.host or TEAMCLAUDE_HOST to the address it binds`);
  }
  let address;
  try {
    ({ address } = await lookup(host));
  } catch (err) {
    throw new Error(`${host} does not resolve here (${/** @type {any} */ (err)?.code || err}); set proxy.host or TEAMCLAUDE_HOST to an address`);
  }
  const dial = dialAddress({ address });
  if (!dial) throw new Error(`${host} resolved to ${address}, which is not an address to dial`);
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
