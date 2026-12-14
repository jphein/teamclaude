// Which local user holds the other end of a loopback TCP connection (security scan 12-11 F15).
//
// A loopback address says the caller is on this machine, not that it is the operator: on a host with other accounts
// (the VM has two; a NixOS service runs under its own user) any of them can reach 127.0.0.1:<port>. Both ends of a
// loopback connection are sockets of this kernel, so the client's end is listed in /proc/net/tcp (or tcp6) with the
// uid that owns it. The key-less exemption is kept for this user and root, who can read the config and its key anyway,
// and nobody else.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';

/**
 * A socket address as one comparable string: IPv4 as its IPv4-mapped IPv6 form, every IPv6 as a URL writes it.
 * @param {string} addr
 * @returns {string|null}
 */
export function addressKey(addr) {
  const a = String(addr || '').replace(/%.*$/, '');
  const v6 = net.isIPv4(a) ? `::ffff:${a}` : a;
  if (!net.isIPv6(v6)) return null;
  try { return new URL(`http://[${v6}]/`).hostname; } catch { return null; }
}

/**
 * Decode an address as /proc/net/tcp{,6} writes it: hex, in 32-bit words of host byte order.
 * @param {string} hex
 * @param {'LE'|'BE'} [endian]
 * @returns {string|null}  the address, as addressKey writes it
 */
export function decodeProcAddress(hex, endian = os.endianness()) {
  if (!/^[0-9A-Fa-f]+$/.test(hex) || (hex.length !== 8 && hex.length !== 32)) return null;
  const bytes = [];
  for (let w = 0; w < hex.length; w += 8) {
    const word = [0, 2, 4, 6].map(i => parseInt(hex.slice(w + i, w + i + 2), 16));
    bytes.push(...(endian === 'LE' ? word.reverse() : word));
  }
  if (bytes.length === 4) return addressKey(bytes.join('.'));
  const groups = [];
  for (let i = 0; i < 16; i += 2) groups.push(((bytes[i] << 8) | bytes[i + 1]).toString(16));
  return addressKey(groups.join(':'));
}

/**
 * The uid that owns the client's end of a TCP connection this process accepted on loopback, or null when it cannot be
 * told (no /proc/net/tcp on this platform, the connection already gone, a socket without addresses).
 * @param {{ remoteAddress?: string, remotePort?: number, localAddress?: string, localPort?: number }|null|undefined} socket  our end
 * @param {{ read?: (p: string) => string, endian?: 'LE'|'BE' }} [opts]  for tests
 * @returns {number|null}
 */
export function loopbackPeerUid(socket, { read = (p) => fs.readFileSync(p, 'utf8'), endian = os.endianness() } = {}) {
  const peer = addressKey(socket?.remoteAddress || '');
  const self = addressKey(socket?.localAddress || '');
  const peerPort = socket?.remotePort;
  const selfPort = socket?.localPort;
  if (!peer || !self || !peerPort || !selfPort) return null;
  for (const table of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let text;
    try { text = read(table); } catch { continue; }
    for (const line of text.split('\n').slice(1)) {
      // sl local_address rem_address st tx:rx tr:when retrnsmt uid timeout inode
      const f = line.trim().split(/\s+/);
      if (f.length < 8) continue;
      const [localHex, localPortHex] = f[1].split(':');
      const [remHex, remPortHex] = f[2].split(':');
      // The client's end: its local side is our remote, its remote side is our local.
      if (parseInt(localPortHex, 16) !== peerPort || parseInt(remPortHex, 16) !== selfPort) continue;
      if (decodeProcAddress(localHex, endian) !== peer || decodeProcAddress(remHex, endian) !== self) continue;
      const uid = Number(f[7]);
      if (Number.isInteger(uid)) return uid;
    }
  }
  return null;
}

/** @type {boolean|undefined} */
let procNetReadable;
/**
 * Whether this platform lists its sockets' owners in /proc/net/tcp. Read once.
 * @returns {boolean}
 */
export function canTellLoopbackPeer() {
  if (procNetReadable === undefined) {
    try { fs.accessSync('/proc/net/tcp', fs.constants.R_OK); procNetReadable = true; } catch { procNetReadable = false; }
  }
  return procNetReadable;
}

const verdicts = new WeakMap();

/**
 * Whether the client's end of a loopback connection belongs to this user or root. Where the platform cannot tell
 * (no /proc/net/tcp: macOS, Windows), the answer is yes, as before: the address alone, which docs/configuration.md
 * says. Where it can and the end is not found, no. Cached per connection, since a keep-alive socket's owner is fixed.
 * @param {any} socket  our end of the connection
 * @param {{ uid?: number, lookup?: typeof loopbackPeerUid, canTell?: () => boolean }} [opts]
 * @returns {boolean}
 */
export function loopbackPeerIsUs(socket, { uid = typeof process.getuid === 'function' ? process.getuid() : undefined, lookup = loopbackPeerUid, canTell = canTellLoopbackPeer } = {}) {
  if (uid === undefined || !canTell()) return true;
  if (socket && typeof socket === 'object' && verdicts.has(socket)) return verdicts.get(socket);
  const owner = lookup(socket);
  const ok = owner !== null && (owner === uid || owner === 0);
  if (socket && typeof socket === 'object') verdicts.set(socket, ok);
  return ok;
}
