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
import { performance } from 'node:perf_hooks';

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
 * The uid that owns the client's end of each TCP connection this process accepted on loopback, or null where it cannot
 * be told: no /proc/net/tcp on this platform, a table past MAX_TABLE_BYTES, a socket without addresses, or no row for
 * the client's end that is ESTABLISHED and held open by a process (inode not 0). A closing or orphaned socket (a client
 * that sent its request and closed at once; TIME_WAIT) is listed with uid 0 whoever owned it, so its uid means nothing
 * and it is never read as root's (xreview PR 153 r1). Each table is read once and passed over once for the whole
 * batch, so judging many connections costs one walk, not one each.
 * @param {Array<{ remoteAddress?: string, remotePort?: number, localAddress?: string, localPort?: number }>} sockets  our ends
 * @param {{ read?: (p: string) => string|null, endian?: 'LE'|'BE' }} [opts]  read: a table's text, null past the cap; a throw skips it
 * @returns {Map<object, number|null>}
 */
export function loopbackPeerUids(sockets, { read = (p) => readCapped(p), endian = os.endianness() } = {}) {
  /** @type {Map<object, number|null>} */
  const out = new Map();
  /** @type {Record<string, Map<string, object[]>>} the client end's row text (" local rem "), per table */
  const wanted = { '/proc/net/tcp': new Map(), '/proc/net/tcp6': new Map() };
  const want = (/** @type {string} */ table, /** @type {string} */ key, /** @type {object} */ sock) => {
    const list = wanted[table].get(key);
    if (list) list.push(sock); else wanted[table].set(key, [sock]);
  };
  for (const socket of sockets) {
    out.set(socket, null);
    const peer = addressKey(socket?.remoteAddress || '');
    const self = addressKey(socket?.localAddress || '');
    const peerPort = socket?.remotePort;
    const selfPort = socket?.localPort;
    if (!peer || !self || !peerPort || !selfPort) continue;
    const p = encodeProcAddress(peer, endian);
    const s = encodeProcAddress(self, endian);
    if (!p || !s) continue;
    // The client's end: its local side is our remote, its remote side is our local.
    if (p.v4 && s.v4) want('/proc/net/tcp', ` ${p.v4}:${procPort(peerPort)} ${s.v4}:${procPort(selfPort)} `, socket);
    want('/proc/net/tcp6', ` ${p.v6}:${procPort(peerPort)} ${s.v6}:${procPort(selfPort)} `, socket);
  }
  /** @type {Set<object>} answered, or past the cap: no later table changes them */
  const settled = new Set();
  for (const table of ['/proc/net/tcp', '/proc/net/tcp6']) {
    const keys = wanted[table];
    if (!keys.size) continue;
    let text;
    try { text = read(table); } catch { continue; }
    if (text === null) { for (const list of keys.values()) for (const sock of list) settled.add(sock); continue; }
    // sl local_address rem_address st tx:rx tr:when retrnsmt uid timeout inode
    for (let at = text.indexOf('\n') + 1; at > 0 && at < text.length;) {
      const end = text.indexOf('\n', at);
      const line = text.slice(at, end === -1 ? undefined : end);
      at = end === -1 ? 0 : end + 1;
      const colon = line.indexOf(': ');
      if (colon === -1) continue;
      const s1 = line.indexOf(' ', colon + 2);
      const s2 = s1 === -1 ? -1 : line.indexOf(' ', s1 + 1);
      if (s2 === -1) continue;
      const list = keys.get(line.slice(colon + 1, s2 + 1));
      if (!list) continue;
      const f = line.trim().split(/\s+/);
      // Only a live socket a process holds: a closing or TIME_WAIT row (one may linger beside a new one) says uid 0.
      if (f.length < 10 || f[3] !== TCP_ESTABLISHED || f[9] === '0') continue;
      const uid = Number(f[7]);
      if (!Number.isInteger(uid)) continue;
      for (const sock of list) if (!settled.has(sock)) { out.set(sock, uid); settled.add(sock); }
    }
  }
  return out;
}

const TCP_LISTEN = '0A';

/**
 * Whether `key` (an address, or as addressKey writes it) is an address of this machine: loopback, or one of its interfaces'. A
 * connection to any other address cannot land on a socket here.
 * @param {string} key
 * @param {() => ReturnType<typeof os.networkInterfaces>} [interfaces]
 * @returns {boolean}
 */
export function isLocalAddress(key, interfaces = os.networkInterfaces) {
  const k = addressKey(String(key || '').replace(/^\[|\]$/g, ''));
  if (!k) return false;
  // 127.0.0.0/8 (as its mapped form, [::ffff:7fxx:xxxx]) and ::1
  if (k === '[::1]' || /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(k)) return true;
  for (const list of Object.values(interfaces() || {})) {
    for (const ifc of list || []) if (addressKey(ifc.address) === k) return true;
  }
  return false;
}

/**
 * Who holds the listening sockets a connection to host:port could land on (security scan 12-11 F23): the address
 * itself, or its family's wildcard (0.0.0.0, or :: which a dual-stack socket also takes IPv4 on). The client commands
 * hand the proxy key, and in base-URL mode Claude Code's own login, to this port in plain HTTP; when the proxy is down,
 * any local account can listen there. A wildcard row is counted even where a more specific socket would win, and an
 * IPv6 wildcard is counted for an IPv4 address whether or not it is IPv6-only (the table does not say): the answer
 * errs toward "someone else may hold it", so such a listener of another account refuses the command. It reads the
 * sockets of this network namespace only: a port published from a container shows the publisher's socket, not the
 * service behind it. A row that names the address but cannot be read whole makes the answer "cannot tell".
 * @param {string} host  a numeric address
 * @param {number} port
 * @param {{ read?: (p: string) => string|null, endian?: 'LE'|'BE', interfaces?: () => ReturnType<typeof os.networkInterfaces> }} [opts]
 *   read: a table's text, null past the cap; a throw means unreadable (a missing tcp6 is no IPv6, and skipped)
 * @returns {number[]|null}  the owners' uids, [] when nothing here listens there, null when it cannot be told
 */
export function listenerUids(host, port, { read = (p) => readCapped(p), endian = os.endianness(), interfaces = os.networkInterfaces } = {}) {
  const key = addressKey(host);
  if (!key || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (!isLocalAddress(key, interfaces)) return [];
  const enc = encodeProcAddress(key, endian);
  if (!enc) return null;
  const at = `:${procPort(port)}`;
  /** @type {Record<string, Set<string>>} the local_address fields that count, per table */
  const wanted = {
    '/proc/net/tcp': new Set(enc.v4 ? [enc.v4 + at, '00000000' + at] : []),
    '/proc/net/tcp6': new Set([enc.v6 + at, '0'.repeat(32) + at]),
  };
  /** @type {number[]} */
  const uids = [];
  for (const [table, fields] of Object.entries(wanted)) {
    if (!fields.size) continue;
    let text;
    try { text = read(table); } catch (err) {
      if (table === '/proc/net/tcp6' && /** @type {any} */ (err)?.code === 'ENOENT') continue;
      return null;
    }
    if (text === null) return null;
    for (const line of text.split('\n').slice(1)) {
      const f = line.trim().split(/\s+/);
      if (!fields.has(f[1])) continue;
      if (f.length < 10) return null;
      if (f[3] !== TCP_LISTEN) continue;
      const uid = Number(f[7]);
      if (!/^\d+$/.test(f[7]) || !Number.isSafeInteger(uid)) return null;
      uids.push(uid);
    }
  }
  return uids;
}

/**
 * What listenerUids' answer means for a client command about to send a credential (F23): 'ok' when every listener is
 * this user's or root's, or none listens and no connect has found one; 'other' (with their uids) when any is another
 * account's; 'unknown' when the table could not be read, or a connect found a listener the table no longer lists.
 * @param {number[]|null} uids
 * @param {number} me
 * @param {{ connected?: boolean }} [opts]
 * @returns {{ verdict: 'ok'|'other'|'unknown', others: number[] }}
 */
export function judgeListeners(uids, me, { connected = false } = {}) {
  if (!uids) return { verdict: 'unknown', others: [] };
  const others = [...new Set(uids.filter(u => u !== me && u !== 0))];
  if (others.length) return { verdict: 'other', others };
  if (!uids.length && connected) return { verdict: 'unknown', others: [] };
  return { verdict: 'ok', others: [] };
}

/**
 * loopbackPeerUids for one socket.
 * @param {{ remoteAddress?: string, remotePort?: number, localAddress?: string, localPort?: number }|null|undefined} socket  our end
 * @param {{ read?: (p: string) => string|null, endian?: 'LE'|'BE' }} [opts]
 * @returns {number|null}
 */
export function loopbackPeerUid(socket, opts) {
  if (!socket) return null;
  return loopbackPeerUids([socket], opts).get(socket) ?? null;
}

/**
 * readCapped on the thread pool: the kernel's walk of the table happens there, not on the event loop. Answers the bytes
 * (undecoded: the caller decodes them on its own clock), or null when the file is longer than `max`.
 * @param {string} p
 * @param {number} [max]
 * @returns {Promise<Buffer|null>}
 */
export async function readCappedAsync(p, max = MAX_TABLE_BYTES) {
  const fh = await fs.promises.open(p, 'r');
  try {
    const buf = Buffer.allocUnsafe(max + 1);
    let n = 0;
    for (;;) {
      if (n > max) break;
      const { bytesRead } = await fh.read(buf, n, max + 1 - n, null);
      if (bytesRead === 0) break;
      n += bytesRead;
    }
    return n > max ? null : buf.subarray(0, n);
  } finally {
    await fh.close();
  }
}

/**
 * Both tables, read one after the other on the thread pool: a table that cannot be read is left out (skipped), one past
 * the cap is null.
 * @returns {Promise<Record<string, Buffer|null>>}
 */
export async function readTablesAsync() {
  /** @type {Record<string, Buffer|null>} */
  const out = {};
  for (const table of ['/proc/net/tcp', '/proc/net/tcp6']) {
    try { out[table] = await readCappedAsync(table); } catch { /* unreadable: skipped */ }
  }
  return out;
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

/**
 * The share of the event loop the judging may take. The walk itself is on the thread pool; what stays on the loop is
 * taking the batch, decoding, one pass over each table (measured: about 5 ms for a full 2 MB table) and answering.
 * After each pass the next waits SEARCH_SHARE's worth of that (at least MIN_GAP_MS), so another local account that
 * floods the proxy with fresh key-less connections and fills the table makes key-less callers wait longer while the
 * judging keeps to its share of the loop: everyone waiting is answered by a pass, nobody is refused for the rate
 * (xreview PR 153 r2, and CI on its fix: a budget that refused let a busy machine refuse the user's own clients).
 */
export const SEARCH_SHARE = 0.05;
export const MIN_GAP_MS = 5;
/** The most connections one pass judges; the rest wait for the next, so one pass's loop work stays bounded. */
export const BATCH_MAX = 512;
/** A read of the tables that has not answered by then counts as failed: its waiters are answered "not us". */
export const READ_TIMEOUT_MS = 2000;

/**
 * Who holds the other end of loopback connections, judged off the event loop.
 * settle(socket): null when there is nothing to ask (the platform cannot tell, or the connection is already judged);
 * else a promise, never rejected, that resolves once the next pass over the tables has judged it.
 * isUs(socket): this user or root, from what settle found; a connection nobody settled, or whose end was not found, is
 * not (where the platform cannot tell: yes, the address alone, as docs/configuration.md says). A found owner is kept
 * per connection, since a keep-alive socket's owner is fixed; a "not found" is not.
 * The queue holds only live connections: one that closes while it waits leaves the queue and its waiters are answered
 * at once (xreview PR 153 r4), so it is bounded by the open connections, not by how many have come and gone. A pass
 * judges at most BATCH_MAX, and everything it does on the loop (taking the batch, decoding, searching, recording,
 * answering) is what the pace charges.
 * @param {{ uid?: number, canTell?: () => boolean, readTables?: () => Promise<Record<string, Buffer|string|null>>, endian?: 'LE'|'BE', now?: () => number, share?: number, minGapMs?: number, batchMax?: number, readTimeoutMs?: number }} [opts]  for tests
 */
export function createPeerJudge({
  uid = typeof process.getuid === 'function' ? process.getuid() : undefined,
  canTell = canTellLoopbackPeer,
  readTables = readTablesAsync,
  endian = os.endianness(),
  now = () => performance.now(),
  share = SEARCH_SHARE,
  minGapMs = MIN_GAP_MS,
  batchMax = BATCH_MAX,
  readTimeoutMs = READ_TIMEOUT_MS,
} = {}) {
  /** @type {WeakMap<object, boolean>} */
  const verdicts = new WeakMap();
  /** @type {Map<any, { done: Array<() => void>, onClose: () => void }>} */
  const waiting = new Map();
  /** Take `sock` out of the queue and answer whoever waits on it. @param {any} sock */
  const release = (sock) => {
    const entry = waiting.get(sock);
    if (!entry) return;
    waiting.delete(sock);
    if (typeof sock.removeListener === 'function') sock.removeListener('close', entry.onClose);
    for (const d of entry.done) d();
  };
  let running = false;
  /** @type {ReturnType<typeof setTimeout>|null} */
  let timer = null;
  let nextAt = -Infinity;
  const stats = { passes: 0, judged: 0, loopMs: 0 };
  const blind = () => uid === undefined || !canTell();

  const kick = () => {
    if (running || timer) return;
    timer = setTimeout(pass, Math.max(0, nextAt - now()));
  };
  const pass = async () => {
    timer = null;
    running = true;
    const taking = now();
    // At most batchMax queued entries are looked at: a backlog held open behind them costs this pass nothing. A
    // destroyed one met on the way is answered and dropped (its close would do the same).
    /** @type {any[]} */
    const batch = [];
    /** @type {any[]} */
    const gone = [];
    for (const sock of waiting.keys()) {
      if (batch.length + gone.length >= batchMax) break;
      (sock.destroyed ? gone : batch).push(sock);
    }
    for (const sock of gone) release(sock);
    const tookMs = now() - taking;
    /** @type {Record<string, Buffer|string|null>} */
    let raw = {};
    /** @type {ReturnType<typeof setTimeout>|undefined} */
    let readTimer;
    try {
      raw = await Promise.race([
        readTables(),
        new Promise((_, reject) => { readTimer = setTimeout(() => reject(new Error('read timed out')), readTimeoutMs); }),
      ]);
    } catch { /* nothing read in time: nobody found */ } finally { clearTimeout(readTimer); }
    const started = now();
    // A connection that closed while the read was out has already been answered and left the queue: not judged.
    const live = batch.filter(sock => waiting.has(sock));
    /** @type {Map<object, number|null>} */
    let owners = new Map();
    try {
      /** @type {Record<string, string|null>} */
      const texts = {};
      for (const [table, b] of Object.entries(raw)) texts[table] = b === null ? null : String(b);
      owners = loopbackPeerUids(live, {
        read: (t) => { if (!(t in texts)) throw new Error('unreadable'); return texts[t]; },
        endian,
      });
    } catch { /* nobody found */ }
    stats.passes++;
    stats.judged += live.length;
    for (const sock of live) {
      const owner = owners.get(sock) ?? null;
      if (owner !== null) verdicts.set(sock, owner === uid || owner === 0);
      release(sock);
    }
    const loopMs = tookMs + (now() - started);
    stats.loopMs += loopMs;
    nextAt = now() + Math.max(minGapMs, loopMs * (1 / share - 1));
    running = false;
    if (waiting.size) kick();
  };

  return {
    /** @param {any} socket @returns {Promise<void>|null} */
    settle(socket) {
      if (blind() || !socket || typeof socket !== 'object' || socket.destroyed || verdicts.has(socket)) return null;
      return new Promise((resolve) => {
        const entry = waiting.get(socket);
        if (entry) { entry.done.push(resolve); return; }
        const onClose = () => release(socket);
        waiting.set(socket, { done: [resolve], onClose });
        if (typeof socket.once === 'function') socket.once('close', onClose);
        kick();
      });
    },
    /** How many connections wait to be judged. @returns {number} */
    pending() { return waiting.size; },
    /** @param {any} socket @returns {boolean} */
    isUs(socket) {
      if (blind()) return true;
      return !!socket && typeof socket === 'object' && verdicts.get(socket) === true;
    },
    stats,
  };
}

const judge = createPeerJudge();

/**
 * Ask, off the event loop, who holds the client's end of this loopback connection (see createPeerJudge).
 * @param {any} socket  our end
 * @returns {Promise<void>|null}
 */
export function settleLoopbackPeer(socket) { return judge.settle(socket); }

/**
 * Whether the client's end of a loopback connection belongs to this user or root, as settleLoopbackPeer found it.
 * @param {any} socket  our end
 * @returns {boolean}
 */
export function loopbackPeerIsUs(socket) { return judge.isUs(socket); }

/**
 * How many connections this process has had judged: a caller with a key never causes one.
 * @returns {number}
 */
export function loopbackLookupCount() { return judge.stats.judged; }

/**
 * How many connections wait for a pass now.
 * @returns {number}
 */
export function loopbackPendingCount() { return judge.pending(); }

/**
 * This process's judging so far: passes, connections judged, and loop time spent on them (ms).
 * @returns {{ passes: number, judged: number, loopMs: number }}
 */
export function loopbackJudgeStats() { return { ...judge.stats }; }
