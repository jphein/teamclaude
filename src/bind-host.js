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
 * `host` as it goes into a URL's authority: an IPv6 literal in brackets.
 * @param {string} host
 * @returns {string}
 */
export function urlHost(host) {
  return net.isIPv6(host) ? `[${host}]` : host;
}
