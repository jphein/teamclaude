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
 * An address (as addressKey writes it) as /proc/net/tcp{,6} would: { v4 } when it is IPv4 or IPv4-mapped (the form the
 * IPv4 table uses), and { v6 } always (the IPv6 table's form). Uppercase hex, 32-bit words in host byte order.
 * @param {string} key
 * @param {'LE'|'BE'} [endian]
 * @returns {{ v4: string|null, v6: string }|null}
 */
export function encodeProcAddress(key, endian = os.endianness()) {
  const text = String(key || '').replace(/^\[|\]$/g, '');
  if (!net.isIPv6(text)) return null;
  const [head, tail] = text.includes('::') ? text.split('::') : [text, null];
  const hs = head ? head.split(':') : [];
  const ts = tail === null ? [] : (tail ? tail.split(':') : []);
  const groups = tail === null ? hs : [...hs, ...Array(8 - hs.length - ts.length).fill('0'), ...ts];
  if (groups.length !== 8) return null;
  const bytes = groups.flatMap(g => { const n = parseInt(g, 16); return [n >> 8, n & 0xff]; });
  const word = (/** @type {number[]} */ b) => (endian === 'LE' ? [...b].reverse() : b).map(x => x.toString(16).padStart(2, '0')).join('').toUpperCase();
  const words = [0, 4, 8, 12].map(i => word(bytes.slice(i, i + 4)));
  const mapped = bytes.slice(0, 10).every(b => b === 0) && bytes[10] === 0xff && bytes[11] === 0xff;
  return { v4: mapped ? words[3] : null, v6: words.join('') };
}

/** @param {number} port */
const procPort = (port) => port.toString(16).toUpperCase().padStart(4, '0');

/** The most of each /proc/net table read: about 13,000 sockets. Past it the answer is "cannot tell" (refused). */
export const MAX_TABLE_BYTES = 2 * 1024 * 1024;

/**
 * Read a /proc file (whose size the kernel reports as 0) up to `max` bytes; null when it is longer.
 * @param {string} p
 * @param {number} [max]
 * @returns {string|null}
 */
export function readCapped(p, max = MAX_TABLE_BYTES) {
  const fd = fs.openSync(p, 'r');
  try {
    // One buffer for every read at the default cap (the reads are synchronous, so never two at once).
    const buf = max === MAX_TABLE_BYTES ? (tableBuffer ??= Buffer.alloc(max + 1)) : Buffer.alloc(max + 1);
    let n = 0;
    for (let got; n <= max && (got = fs.readSync(fd, buf, n, max + 1 - n, null)) > 0;) n += got;
    return n > max ? null : buf.toString('utf8', 0, n);
  } finally {
    fs.closeSync(fd);
  }
}

/** @type {Buffer|undefined} */
let tableBuffer;

const TCP_ESTABLISHED = '01';

/**
 * The uid that owns the client's end of a TCP connection this process accepted on loopback, or null when it cannot be
 * told: no /proc/net/tcp on this platform, a table past MAX_TABLE_BYTES, a socket without addresses, or no row for the
 * client's end that is ESTABLISHED and held open by a process (inode not 0). A closing or orphaned socket (a client
 * that sent its request and closed at once; TIME_WAIT) is listed with uid 0 whoever owned it, so its uid means nothing
 * and it is never read as root's (xreview PR 153 r1).
 * @param {{ remoteAddress?: string, remotePort?: number, localAddress?: string, localPort?: number }|null|undefined} socket  our end
 * @param {{ read?: (p: string) => string|null, endian?: 'LE'|'BE' }} [opts]  for tests
 * @returns {number|null}
 */
export function loopbackPeerUid(socket, { read = (p) => readCapped(p), endian = os.endianness() } = {}) {
  const peer = addressKey(socket?.remoteAddress || '');
  const self = addressKey(socket?.localAddress || '');
  const peerPort = socket?.remotePort;
  const selfPort = socket?.localPort;
  if (!peer || !self || !peerPort || !selfPort) return null;
  const p = encodeProcAddress(peer, endian);
  const s = encodeProcAddress(self, endian);
  if (!p || !s) return null;
  // The client's end: its local side is our remote, its remote side is our local. Its row is found by that text,
  // not by parsing every row, so a table another account has filled costs one native search.
  /** @type {Array<[string, string|null]>} */
  const wanted = [
    ['/proc/net/tcp', p.v4 && s.v4 ? ` ${p.v4}:${procPort(peerPort)} ${s.v4}:${procPort(selfPort)} ` : null],
    ['/proc/net/tcp6', ` ${p.v6}:${procPort(peerPort)} ${s.v6}:${procPort(selfPort)} `],
  ];
  for (const [table, needle] of wanted) {
    if (!needle) continue;
    let text;
    try { text = read(table); } catch { continue; }
    if (text === null) return null;
    for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
      const end = text.indexOf('\n', at);
      // sl local_address rem_address st tx:rx tr:when retrnsmt uid timeout inode
      const f = text.slice(text.lastIndexOf('\n', at) + 1, end === -1 ? undefined : end).trim().split(/\s+/);
      // Only a live socket a process holds: a closing or TIME_WAIT row (one may linger beside a new one) says uid 0.
      if (f.length < 10 || f[3] !== TCP_ESTABLISHED || f[9] === '0') continue;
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
let lookups = 0;
/**
 * How many table lookups this process has made: a caller with a key never causes one.
 * @returns {number}
 */
export function loopbackLookupCount() { return lookups; }

/**
 * A token bucket for table reads: each one is a scan of every TCP socket on the machine, run on the event loop, and
 * another local account can open fresh key-less connections as fast as it likes. Past the rate, a key-less loopback
 * caller is refused (it can present the key); callers with a key never reach the lookup.
 */
export const LOOKUP_BURST = 200;
export const LOOKUPS_PER_SECOND = 100;
/**
 * A bucket of `burst` tokens refilled at `perSecond`; take(now) spends one, or answers false when none is left. A clock
 * that steps back refills nothing.
 * @param {number} burst
 * @param {number} perSecond
 * @returns {(now?: number) => boolean}
 */
export function tokenBucket(burst, perSecond) {
  let tokens = burst;
  let refilledAt = -Infinity;
  return (now = Date.now()) => {
    const elapsed = refilledAt === -Infinity ? Infinity : Math.max(0, now - refilledAt);
    tokens = Math.min(burst, tokens + (elapsed / 1000) * perSecond);
    refilledAt = Math.max(refilledAt, now);
    if (tokens < 1) return false;
    tokens -= 1;
    return true;
  };
}
export const takeLookupToken = tokenBucket(LOOKUP_BURST, LOOKUPS_PER_SECOND);

/**
 * Whether the client's end of a loopback connection belongs to this user or root. Where the platform cannot tell
 * (no /proc/net/tcp: macOS, Windows), the answer is yes, as before: the address alone, which docs/configuration.md
 * says. Where it can and the end is not found, or the lookup is over its rate, no. A found owner is cached per
 * connection, since a keep-alive socket's owner is fixed; a "not found" is not, so a refusal for the rate is not kept.
 * @param {any} socket  our end of the connection
 * @param {{ uid?: number, lookup?: typeof loopbackPeerUid, canTell?: () => boolean, take?: () => boolean }} [opts]
 * @returns {boolean}
 */
export function loopbackPeerIsUs(socket, { uid = typeof process.getuid === 'function' ? process.getuid() : undefined, lookup = loopbackPeerUid, canTell = canTellLoopbackPeer, take = takeLookupToken } = {}) {
  if (uid === undefined || !canTell()) return true;
  if (socket && typeof socket === 'object' && verdicts.has(socket)) return verdicts.get(socket);
  if (!take()) return false;
  lookups++;
  const owner = lookup(socket);
  if (owner === null) return false;
  const ok = owner === uid || owner === 0;
  if (socket && typeof socket === 'object') verdicts.set(socket, ok);
  return ok;
}
