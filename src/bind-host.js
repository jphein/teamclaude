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
 * clientDialHost, with a name resolved to the address the server took for it: server.listen(port, name) binds the
 * first address dns.lookup gives, so this asks the same question and dials the number. A name such as localhost can
 * otherwise reach the other loopback family at dial time (a squatter's port), and the client that dials it (Claude
 * Code is a Bun binary) need not resolve it the way Node did. A name that does not resolve is returned as written:
 * the dial then fails as it would have.
 * @param {unknown} bound
 * @param {(host: string) => Promise<{ address: string }>} [lookup]
 * @returns {Promise<string>}
 */
export async function resolveClientDialHost(bound, lookup = (h) => dns.lookup(h)) {
  const host = clientDialHost(bound);
  if (net.isIP(host)) return host;
  try {
    const { address } = await lookup(host);
    return dialAddress({ address }) ?? host;
  } catch {
    return host;
  }
}

/**
 * `host` as it goes into a URL's authority: an IPv6 literal in brackets.
 * @param {string} host
 * @returns {string}
 */
export function urlHost(host) {
  return net.isIPv6(host) ? `[${host}]` : host;
}
