// Where this process dials its own proxy: the numeric address the listening
// socket actually holds, never a hard-coded 127.0.0.1 and never the bind
// hostname re-resolved (security scan 12-11 F13). A server bound to one
// specific address leaves 127.0.0.1:<port> free for any local user to take;
// a hostname such as localhost can resolve to another family at dial time
// than at bind time; and an IPv6 wildcard listener may be IPv6-only. Whatever
// dials the wrong socket with the proxy key hands the key over.
import net from 'node:net';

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
 * resolveClientDialHost to refuse.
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
 * clientDialHost, as the address a client command on this machine sends the proxy key (or Claude Code's login) to.
 * Only an address bind has one answer. A name, localhost included, is refused: which of its addresses the server
 * holds depends on how that process resolved it (address-order settings such as --dns-result-order, the Node
 * version, the resolver's configuration), and another process cannot confirm it, so no key goes to a guess where a
 * squatter may sit (xreview PR 151 r2, r3). Set proxy.host or TEAMCLAUDE_HOST to the address instead.
 * @param {unknown} bound
 * @returns {Promise<string>}
 */
export async function resolveClientDialHost(bound) {
  const host = clientDialHost(bound);
  if (net.isIP(host)) return host;
  throw new Error(`the proxy binds by the name ${host}; client commands send the proxy key only to an address, since which of a name's addresses the server holds cannot be confirmed: set proxy.host or TEAMCLAUDE_HOST to the address it binds (127.0.0.1 for localhost)`);
}

/**
 * `host` as it goes into a URL's authority: an IPv6 literal in brackets.
 * @param {string} host
 * @returns {string}
 */
export function urlHost(host) {
  return net.isIPv6(host) ? `[${host}]` : host;
}
