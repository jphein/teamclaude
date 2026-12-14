// Where to dial this machine's own proxy: the address the server bound, not a
// hard-coded 127.0.0.1 (security scan 12-11 F13). A server bound to one
// specific address leaves 127.0.0.1:<port> free for any local user to take,
// and whatever dials that port with the proxy key hands the key over. A
// wildcard bind (0.0.0.0, ::) is not an address to dial; it includes loopback,
// so loopback is dialled instead.
import net from 'node:net';

/**
 * The host to dial for a server bound to `bound`.
 * @param {unknown} bound  the bind host (config proxy.host, TEAMCLAUDE_HOST, or the default)
 * @returns {string}
 */
export function dialHost(bound) {
  const b = String(bound ?? '').trim().replace(/^\[(.*)\]$/, '$1');
  return (b === '' || b === '0.0.0.0' || b === '::') ? '127.0.0.1' : b;
}

/**
 * `host` as it goes into a URL's authority: an IPv6 literal in brackets.
 * @param {string} host
 * @returns {string}
 */
export function urlHost(host) {
  return net.isIPv6(host) ? `[${host}]` : host;
}
