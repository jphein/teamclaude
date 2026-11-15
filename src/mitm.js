// MITM forward-proxy support: local cert lifecycle + terminating CONNECT proxy.
//
// When a claude instance is launched with HTTPS_PROXY pointed at teamclaude it
// sends `CONNECT api.anthropic.com:443`. Rather than byte-relaying the tunnel, we
// TERMINATE it with a real Node HTTP/2 server (allowHTTP1, so an h1 client works
// too) presenting our locally-minted leaf, then forward each request with a
// buffering, retrying client — the SAME path the base proxy uses
// (createProxyRequestListener). That gives per-request account selection, body
// account_uuid rewriting, and — critically — the ability to resend a request on a
// different account when one returns a quota 429, instead of surfacing it. A host
// routing table decides per-CONNECT behavior:
//   api.anthropic.com → terminate + forward,  www.example.org → local test server,
//   anything else      → blind tunnel (never to this machine — see forward-target.js).

import { readFile, writeFile, mkdir, unlink, stat, readdir, open } from 'node:fs/promises';
import { X509Certificate, createHash, createPublicKey, randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { constants as fsConstants, openSync, writeFileSync, closeSync, renameSync, unlinkSync, mkdirSync, rmSync, readFileSync, fsync } from 'node:fs';
import { spawn } from 'node:child_process';
import net from 'node:net';
import tls from 'node:tls';
import http2 from 'node:http2';
import { getConfigPath } from './config.js';
import { cachedLookup } from './dns-cache.js';
import { generateCertChain } from './x509.js';
import { createProxyRequestListener, resolveClientAuth, loopbackExempt, loopbackSettling, relayUpgrade, resolveAccountPin, normalizePin, describeConnectError, KEEP_ALIVE_TIMEOUT_MS, shouldStripOverageHeaders } from './server.js';

/** The most terminating h2/TLS servers the per-pin MITM map keeps (security scan 12-11 F9); the oldest goes first. */
export const MAX_MITM_SERVERS = 256;
import { interceptHostsFor, isNeverIntercepted, providerForPath, providerForHost, providerOf, isSubscriptionAccount, DEFAULT_PROVIDER } from './provider.js';
import { forwardRefusal, guardedLookup, FORBIDDEN_FORWARD } from './forward-target.js';
import { safeLine } from './safe-text.js';
import { TunnelStats, maxTunnelsPerClient } from './tunnel-stats.js';
import { usageDimensionHeaderNames } from './client-usage.js';
/** @typedef {import('./types.js').CodedError} CodedError */

const CA_CERT = 'teamclaude-ca.pem';
const LEAF_CERT = 'teamclaude-leaf.pem';
const LEAF_KEY = 'teamclaude-leaf.key';

// Each MITM chain's CA gets its own name (2026-10-27), as the listener CA's
// did in #19: a client trusting the old and the new CA side by side during a
// rotation must never meet two CAs of one name, which is how the 2026-10-08
// handshakes failed ("certificate signature failure").
export const MITM_CA_CN = 'TeamClaude MITM CA';
/** A fresh per-generation MITM CA name. */
export function mitmCaCn() {
  return `${MITM_CA_CN} ${randomBytes(6).toString('hex')}`;
}
// Every MITM CA in play during a rotation (live, staged, previous) and none of
// the listener's: what a client's NODE_EXTRA_CA_CERTS file holds.
export const MITM_TRUST = 'teamclaude-mitm-trust.pem';
// A rotation's staged (.next) and retired (.prev) chains sit beside the live one.
/** @param {'next'|'prev'} slot @param {string} name */
const slotName = (slot, name) => name.replace(/\.(pem|key)$/, `.${slot}.$1`);
/** @type {Record<'live'|'next'|'prev', string[]>} */
const SLOT_FILES = {
  live: [CA_CERT, LEAF_CERT, LEAF_KEY],
  next: [CA_CERT, LEAF_CERT, LEAF_KEY].map((n) => slotName('next', n)),
  prev: [CA_CERT, LEAF_CERT, LEAF_KEY].map((n) => slotName('prev', n)),
};

// A built-in host the MITM proxy always intercepts and answers itself (never
// forwarded upstream). Lets you verify the proxy + CA end-to-end with no
// credentials, e.g.:
//   curl --proxy http://localhost:3456 --cacert <ca.pem> https://www.example.org/
export const TEST_HOST = 'www.example.org';

const certDir = () => dirname(getConfigPath());
const fpath = (n) => join(certDir(), n);

/** Path to the CA cert clients should trust via NODE_EXTRA_CA_CERTS. */
export function caCertPath() {
  return fpath(CA_CERT);
}

/**
 * Whether a file is at `p`, following links: one that exists but cannot be read (or is empty) counts; a link
 * whose target is not there does not (a first publish cut short leaves such links: nothing). @param {string} p
 */
async function present(p) {
  try { await stat(p); return true; } catch (/** @type {any} */ e) { return e?.code !== 'ENOENT'; }
}

// THE SET THE PROXY SERVES IS PUBLISHED AS ONE (row be9d3488; the lead's ruling A, 2026-11-28 20:22). The proxy's
// chain lives in a generation directory (`teamclaude-mitm.g-<id>/`, all three files), named by the pointer file
// `teamclaude-mitm.current`. A new chain is staged in a new generation and switched in by ONE rename of the pointer,
// so a publish cut at any point leaves the proxy serving the old set (or, on a first publish, nothing), never a mix.
// The proxy reads its chain only from there. The three names beside them (teamclaude-ca.pem, -leaf.pem, -leaf.key)
// are regular-file COPIES for clients and backups: rewritten after the switch, each by temp+rename, and re-checked
// against the generation (and rewritten where they differ) every time the proxy loads its chain. All of it is plain
// files and directories under the config dir, as ubox0's VM backup reads it (vm-guest-ro.py refuses links).
// A config dir with no pointer is an older layout or a client host: there the three names are the stored chain.
const POINTER = 'teamclaude-mitm.current';
const GEN_PREFIX = 'teamclaude-mitm.g-';
const LIVE_NAMES = /** @type {const} */ ([LEAF_KEY, LEAF_CERT, CA_CERT]);
// Every change the publish makes on disk is ONE synchronous call made right after a lock check, with nothing between
// them (the lead's round 8 ruling): the check reads the holder's real state at that moment (chainLockLive), and no
// await can let the holder die between the check and the call. Awaits come only between such pairs (fsync, reads).
/** @type {(from: string, to: string) => void} */
let chainRename = renameSync;
/** Test seam: the (synchronous) rename the chain publish goes through (null restores fs.renameSync). @param {((from: string, to: string) => void)|null} fn */
export function _setChainRename(fn) { chainRename = fn ?? renameSync; }
/** @typedef {{ sync: () => Promise<void> }} Syncable */
/** @type {(fh: Syncable, path: string) => Promise<void>} */
let chainFsync = (fh) => fh.sync();
/** Test seam: the fsync the publish goes through, with the path it syncs (null restores the real fsync). @param {((fh: Syncable, path: string) => Promise<void>)|null} fn */
export function _setChainFsync(fn) { chainFsync = fn ?? ((fh) => fh.sync()); }
/** @type {((op: string, path: string) => void) | null} */
let chainTrace = null;
/** Test seam: told ('write', path) as each durable write begins, before its temp is opened (null: nothing). @param {((op: string, path: string) => void)|null} fn */
export function _setChainTrace(fn) { chainTrace = fn; }

/** A file descriptor as a Syncable. @param {number} fd @returns {Syncable} */
const fdSyncable = (fd) => ({ sync: () => new Promise((res, rej) => fsync(fd, (e) => (e ? rej(e) : res()))) });
/** Remove a temp of ours, only while the lock is still held: a lost lock removes nothing. @param {string} tmp */
function dropTemp(tmp) {
  if (!chainLockLive()) return;
  try { unlinkSync(tmp); } catch { /* gone */ }
}

/**
 * Write `data` to `path` DURABLY: a temp file written and fsynced, then renamed into place (through the publish's
 * rename). The caller fsyncs the directory once its renames are done (fsyncDir). @param {string} path
 * @param {string} data @param {number} mode
 */
async function publishWrite(path, data, mode) {
  const tmp = `${path}.tmp${process.pid}.${randomBytes(4).toString('hex')}`;
  chainTrace?.('write', path);
  assertChainLockHeld(); const fd = openSync(tmp, 'wx', mode);
  try {
    assertChainLockHeld(); writeFileSync(fd, data);
    await chainFsync(fdSyncable(fd), tmp);
  } catch (err) { closeSync(fd); dropTemp(tmp); throw err; }
  closeSync(fd);
  try { assertChainLockHeld(); chainRename(tmp, path); } catch (err) { dropTemp(tmp); throw err; }
}

/** fsync a directory, so the renames and creations in it survive a power cut. @param {string} dir */
async function fsyncDir(dir) {
  const fh = await open(dir, 'r');
  try {
    await chainFsync(fh, dir);
  } catch (/** @type {any} */ e) {
    // a filesystem that cannot fsync a directory (EINVAL) has no stronger barrier to offer
    if (e?.code !== 'EINVAL') throw e;
  } finally { await fh.close(); }
}

// ONE PUBLISHER AT A TIME (the lead's round 6 ruling): every load, publish, copy sync and prune of the served chain
// runs under flock(2) on the plain file `teamclaude-mitm.lock`, taken by util-linux flock(1) in a child process that
// holds it for the whole critical section, and under a queue inside this process. The kernel owns the lock and it dies
// with its holder: the child waits on its stdin, which closes on release or when this process dies. So there is no
// staleness, identity, sequence or guard logic here. A lock not won within the wait fails closed, and with no usable
// flock(1) (absent, or BusyBox's, which has no -w or -E) nothing is published, completed or pruned: no fallback lock.
const CHAIN_LOCK = 'teamclaude-mitm.lock';
const FLOCK_CONFLICT_EXIT = 75;   // flock -E: the exit code for "not won within -w", told apart from any other failure
let chainLockWaitMs = 30_000;
/** Test seam: how long a waiter waits for the chain lock before it fails closed (null restores 30 s). @param {number | null} ms */
export function _setChainLockWait(ms) { chainLockWaitMs = ms ?? 30_000; }
let flockBin = 'flock';
/** Test seam: the flock(1) to run (null restores `flock` from PATH). @param {string | null} p */
export function _setFlockBin(p) { flockBin = p ?? 'flock'; }
/** @type {Map<string, Promise<void>>} */
const chainLockQueues = new Map();

// The lock this process holds now (the queue makes it one at a time), or null. Every change to the chain checks it
// first (assertChainLockHeld) and the critical section aborts when it is lost, never continuing unlocked (the lead's
// round 7 ruling). The check reads the holder's REAL state at that moment, not only a flag an event handler sets on a
// later turn of the loop (round 8): the child's exit or signal as Node knows it, and /proc/<pid>/stat, where a holder
// that is gone, a zombie (its descriptors, so the lock, already closed) or a different process (its start time
// differs) has lost the lock even before Node has reaped it.
/** @typedef {{ lost: boolean, pid: number | undefined, start: string | null, child: import('node:child_process').ChildProcess }} ChainGuard */
/** @type {ChainGuard | null} */
let chainGuard = null;
const CHAIN_HANDSHAKE_GRACE_MS = 5_000;

/** A process's start time from /proc (clock ticks since boot), or null when it is gone, a zombie or unreadable. @param {number} pid */
function liveStartTime(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');   // f[0] is field 3 (state), f[19] field 22 (start time)
    if (f[0] === 'Z' || f[0] === 'X') return null;
    return /^\d+$/.test(f[19] || '') ? f[19] : null;
  } catch { return null; }
}
/** Whether the chain lock is held right now (outside the lock: true, nothing to lose). Synchronous. */
function chainLockLive() {
  const g = chainGuard;
  if (!g) return true;
  if (g.lost || g.child.exitCode !== null || g.child.signalCode !== null || g.pid == null) return false;
  return g.start !== null && liveStartTime(g.pid) === g.start;
}
/** Throw when the chain lock this process holds is lost. Outside the lock (no guard) it passes. */
function assertChainLockHeld() {
  if (!chainLockLive()) throw new Error('the MITM chain lock was lost (its flock holder exited); aborting before any further write');
}
/** Test seam: the pid of the flock(1) process holding the chain lock now, or undefined. */
export function _chainLockHolderPid() { return chainGuard?.pid; }
/** Test seam: whether the chain lock this process holds now has been lost, as the event handler records it. */
export function _chainLockLost() { return !!chainGuard?.lost; }

/**
 * Take the chain lock: resolves once flock(1) holds it, rejects when it is not won within the wait, flock(1) cannot be
 * run, or the handshake does not arrive within the wait plus a grace (the child is then killed). flock -o closes the
 * lock's descriptor in the shell it runs, so the lock lives exactly as long as the flock process: its exit, however it
 * comes, is the lock's end, and marks the guard lost.
 * @param {string} lockPath @returns {Promise<ChainGuard & { release: () => Promise<void> }>}
 */
function takeChainLock(lockPath) {
  const secs = String(chainLockWaitMs / 1000);
  const noFlock = (/** @type {string} */ why) => new Error(`no usable flock(1) (${why}): refusing to publish, complete or prune the MITM chain without its lock`);
  return new Promise((resolve, reject) => {
    /** @type {import('node:child_process').ChildProcessWithoutNullStreams} */
    let child;
    try {
      // `read` returns when stdin closes (release, or this process's death); only shell builtins, nothing on PATH
      child = spawn(flockBin, ['-o', '-x', '-w', secs, '-E', String(FLOCK_CONFLICT_EXIT), lockPath, '/bin/sh', '-c', 'echo held; read _'], { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (/** @type {any} */ e) { reject(noFlock(e?.code || e?.message)); return; }
    let out = ''; let err = ''; let settled = false;
    const exited = new Promise((r) => child.once('exit', r));
    /** @type {ChainGuard & { release: () => Promise<void> }} */
    const lock = { lost: false, pid: child.pid, start: null, child, release: async () => { child.stdin.end(); await exited; } };
    const fail = (/** @type {Error} */ e) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      child.stdin.end(); child.kill('SIGKILL');   // a late 'held' can never authorise a write: nothing listens for it
      reject(e);
    };
    const timer = setTimeout(() => fail(new Error(`the MITM chain lock ${lockPath}: no word from flock(1) within ${secs} s + ${CHAIN_HANDSHAKE_GRACE_MS / 1000} s; not touching the chain`)),
      chainLockWaitMs + CHAIN_HANDSHAKE_GRACE_MS);
    child.stdin.on('error', () => {});   // a child already gone: its exit says why
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (/** @type {any} */ e) => fail(noFlock(e?.code || e?.message)));
    child.stdout.on('data', (d) => {
      out += d;
      if (settled || !out.includes('held\n')) return;
      // the holder's identity, so a check can tell it alive from gone, a zombie or a reused pid; none readable: refuse
      lock.start = lock.pid == null ? null : liveStartTime(lock.pid);
      if (lock.start === null) { fail(new Error('the MITM chain lock: cannot read its flock holder in /proc, so its loss could not be seen; not touching the chain')); return; }
      settled = true; clearTimeout(timer);
      resolve(lock);
    });
    child.once('exit', (code) => {
      lock.lost = true;   // held or not, the lock is gone with its flock process
      if (code === FLOCK_CONFLICT_EXIT) fail(new Error(`the MITM chain lock ${lockPath} is still held after ${secs} s; not touching the chain`));
      else fail(noFlock(`exit ${code}${err.trim() ? `: ${safeLine(err.trim()).slice(0, 200)}` : ''}`));
    });
  });
}

/**
 * Make the lock file this user's alone before flock(1) opens it. flock(2) needs only a readable descriptor, so a lock
 * file another local user can read is one they can hold forever, and the proxy would then refuse every publish. So it
 * is created 0600 here, never through a link (O_NOFOLLOW), a wider mode is narrowed, and a lock file that is not a
 * regular file owned by this user is refused. @param {string} lockPath
 */
async function ownChainLockFile(lockPath) {
  const fh = await open(lockPath, fsConstants.O_RDWR | fsConstants.O_CREAT | fsConstants.O_NOFOLLOW, 0o600).catch((/** @type {any} */ e) => {
    throw new Error(`the MITM chain lock ${lockPath} cannot be opened as a plain file (${e?.code || e?.message}); not touching the chain`);
  });
  try {
    const s = await fh.stat();
    const uid = process.getuid?.();
    if (!s.isFile() || (uid != null && s.uid !== uid)) throw new Error(`the MITM chain lock ${lockPath} is not a plain file of this user's; not touching the chain`);
    if (s.mode & 0o077) await fh.chmod(0o600);
  } finally { await fh.close(); }
}

/**
 * Run `fn` holding the chain lock: queued inside this process, flock(2) across processes. Throws when the lock cannot
 * be won or flock(1) cannot be run; the lock is released whether `fn` resolves or throws.
 * @template T @param {() => Promise<T>} fn @returns {Promise<T>}
 */
function withChainLock(fn) {
  const dir = certDir();
  const lockPath = join(dir, CHAIN_LOCK);
  const run = async () => {
    await mkdir(dir, { recursive: true });
    await ownChainLockFile(lockPath);
    const lock = await takeChainLock(lockPath);
    chainGuard = lock;
    try { return await fn(); } finally { chainGuard = null; await lock.release(); }
  };
  const prev = chainLockQueues.get(lockPath) || Promise.resolve();
  const result = prev.then(run, run);
  chainLockQueues.set(lockPath, result.then(() => {}, () => {}));
  return result;
}

/**
 * Test seam: publish `chain` as the served set under the chain lock, as a rotation step's live write does.
 * @param {{ caCertPem: string, leafCertPem: string, leafKeyPem: string }} chain
 */
export function _publishChain(chain) { return withChainLock(() => publishChain(chain)); }

/**
 * Bound the generations (the lead's round 3 ruling): keep the one the pointer names, RE-READ HERE, and at most one
 * other, the newest; remove every other one, and every publish's temp file left in the config dir. Call under the
 * chain lock. A generation the pointer names is never removed.
 */
async function pruneGenerations() {
  const dir = certDir();
  const cur = (await readIf(fpath(POINTER)))?.trim() || null;
  const entries = await readdir(dir).catch(() => /** @type {string[]} */ ([]));
  const others = entries.filter((e) => e.startsWith(GEN_PREFIX) && e !== cur).sort().reverse();
  for (const e of others.slice(cur ? 1 : 0)) { assertChainLockHeld(); rmSync(join(dir, e), { recursive: true, force: true }); }
  for (const e of entries) {
    if (/^(teamclaude-(ca\.pem|leaf\.pem|leaf\.key)|teamclaude-mitm\.current)\.tmp\d+\./.test(e)) { assertChainLockHeld(); try { unlinkSync(join(dir, e)); } catch { /* gone */ } }
  }
}

/**
 * The stored chain: the generation the pointer names, or, with no pointer, the three names (an older layout, or a
 * client host's copy). `from` says which; `gen` is the generation's directory name.
 * @returns {Promise<{ from: 'generation'|'names', gen: string|null, caCertPem: string|null, leafCertPem: string|null, leafKeyPem: string|null }>}
 */
async function readStored() {
  const ptr = (await readIf(fpath(POINTER)))?.trim() ?? null;
  if (ptr != null || await present(fpath(POINTER))) {
    // only a plain generation name is followed: never a path out of the config dir
    const gen = ptr && ptr.startsWith(GEN_PREFIX) && /^[A-Za-z0-9._-]+$/.test(ptr) ? ptr : null;
    const [caCertPem, leafCertPem, leafKeyPem] = gen
      ? await Promise.all([CA_CERT, LEAF_CERT, LEAF_KEY].map((n) => readIf(join(certDir(), gen, n))))
      : [null, null, null];
    return { from: 'generation', gen, caCertPem, leafCertPem, leafKeyPem };
  }
  const [caCertPem, leafCertPem, leafKeyPem] = await Promise.all([readIf(fpath(CA_CERT)), readIf(fpath(LEAF_CERT)), readIf(fpath(LEAF_KEY))]);
  return { from: 'names', gen: null, caCertPem, leafCertPem, leafKeyPem };
}

/**
 * Make the three exported names equal the served chain: each one that differs is rewritten by temp+rename.
 * @param {{ caCertPem: string, leafCertPem: string, leafKeyPem: string }} chain
 * @returns {Promise<number>} how many names were rewritten
 */
async function syncCopies(chain) {
  const want = { [LEAF_KEY]: [chain.leafKeyPem, 0o600], [LEAF_CERT]: [chain.leafCertPem, 0o644], [CA_CERT]: [chain.caCertPem, 0o644] };
  let n = 0;
  for (const name of LIVE_NAMES) {
    const [body, mode] = /** @type {[string, number]} */ (want[name]);
    if ((await readIf(fpath(name))) !== body) { await publishWrite(fpath(name), body, mode); n++; }
  }
  if (n) await fsyncDir(certDir());
  return n;
}

/**
 * Publish `chain` as the set the proxy serves. Call under the chain lock. In order, each step durable before the next:
 * the generation's three files (each temp, fsync, rename), the generation directory and the config dir fsynced, THEN
 * the pointer (temp, fsync, rename: the one switch) and the config dir fsynced again; only then the copies and the
 * prune. A power cut before the switch leaves the old pointer on its old generation; after it, a pointer on a whole
 * generation, which the next load completes (copies, prune).
 * @param {{ caCertPem: string, leafCertPem: string, leafKeyPem: string }} chain
 */
async function publishChain(chain) {
  const dir = certDir();
  assertChainLockHeld(); mkdirSync(dir, { recursive: true });
  const gen = `${GEN_PREFIX}${Date.now().toString(36)}-${randomBytes(6).toString('hex')}`;
  try {
    assertChainLockHeld();
    mkdirSync(join(dir, gen), { mode: 0o755 });
    await publishWrite(join(dir, gen, LEAF_KEY), chain.leafKeyPem, 0o600);
    await publishWrite(join(dir, gen, LEAF_CERT), chain.leafCertPem, 0o644);
    await publishWrite(join(dir, gen, CA_CERT), chain.caCertPem, 0o644);
    await fsyncDir(join(dir, gen));
    await fsyncDir(dir);
    await publishWrite(fpath(POINTER), `${gen}\n`, 0o644);   // THE switch: the proxy now serves this generation
  } catch (err) {
    // a lost lock removes nothing: the staged generation, never named by the pointer, is the next holder's to prune
    if (chainLockLive()) { try { rmSync(join(dir, gen), { recursive: true, force: true }); } catch { /* gone */ } }
    throw err;
  }
  await fsyncDir(dir);
  await syncCopies(chain);
  await pruneGenerations();
}

async function readIf(p) {
  try { return await readFile(p, 'utf8'); } catch { return null; }
}

async function atomicWrite(path, data, mode) {
  // pid alone collides when two writes of one file overlap in this process
  // (two bundle refreshes); the random part keeps each rename its own.
  const tmp = `${path}.tmp${process.pid}.${randomBytes(4).toString('hex')}`;
  // inside the chain lock each change is checked first (outside it, the check passes)
  assertChainLockHeld(); writeFileSync(tmp, data, { mode, flag: 'wx' });
  try { assertChainLockHeld(); renameSync(tmp, path); } catch (err) { if (chainLockLive()) { try { unlinkSync(tmp); } catch { /* gone */ } } throw err; }
}

// A stored chain is reused only while it has this much life left. Without a
// date check an expired leaf or CA was reused forever: every handshake failed
// and nothing regenerated it, so the only cure was deleting the files by hand.
// Renewing early keeps a long-running server from crossing the line mid-flight.
const MIN_CERT_REMAINING_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * How a stored chain measures up for `hosts` at `now`. `signed` is whether the
 * leaf is signed by the CA at all; `shortfall` is null when the chain can be
 * reused as it is, else why it cannot: a host the leaf does not name, or less
 * than MIN_CERT_REMAINING_MS left on either cert. Exported for tests.
 * @param {string} caCertPem
 * @param {string} leafCertPem
 * @param {string[]} hosts
 * @returns {{ signed: boolean, shortfall: string|null }}
 */
export function chainShortfall(caCertPem, leafCertPem, hosts, now = Date.now()) {
  try {
    const ca = new X509Certificate(caCertPem);
    const leaf = new X509Certificate(leafCertPem);
    if (!leaf.verify(ca.publicKey)) return { signed: false, shortfall: 'is not signed by the stored CA' };
    // An IP literal is checked against the iPAddress SANs (Node normalises the
    // spelling); a name against the dNSName entries (fork, #19) by OpenSSL's own
    // matcher — not by splitting the displayed SAN string, where a quoted value
    // containing a comma could read as a name the cert does not carry (xreview,
    // 2026-10-27). Literal names only (no wildcards, no subject CN fallback);
    // case-insensitive, as DNS names are (RFC 4343), so a configured `Familiar`
    // against a leaf for `familiar` is covered rather than reissued.
    const missing = hosts.filter((h) => (net.isIP(h)
      ? leaf.checkIP(h) === undefined
      : leaf.checkHost(String(h), { subject: 'never', wildcards: false }) === undefined));
    if (missing.length) return { signed: true, shortfall: `does not name ${missing.join(', ')}` };
    for (const cert of [ca, leaf]) {
      const validTo = new Date(cert.validTo).getTime();
      if (!Number.isFinite(validTo) || validTo - now < MIN_CERT_REMAINING_MS) {
        const when = Number.isFinite(validTo) ? new Date(validTo).toISOString().slice(0, 10) : 'an unreadable date';
        return { signed: true, shortfall: `${validTo <= now ? 'expired' : 'expires'} on ${when}` };
      }
    }
    return { signed: true, shortfall: null };
  } catch {
    return { signed: false, shortfall: 'cannot be read' };
  }
}

/**
 * Whether a leaf names `host` (upstream b266547's leafDnsNames, on the fork's matcher): an IP literal against the
 * iPAddress SANs, a name against the dNSName entries by OpenSSL's own matcher, literal names only, case-insensitive,
 * as chainShortfall checks them.
 * @param {string|X509Certificate} leaf  PEM, or a parsed certificate
 * @param {string} host
 * @returns {boolean}
 */
export function leafNamesHost(leaf, host) {
  const cert = typeof leaf === 'string' ? new X509Certificate(leaf) : leaf;
  return net.isIP(host)
    ? cert.checkIP(host) !== undefined
    : cert.checkHost(String(host), { subject: 'never', wildcards: false }) !== undefined;
}

/**
 * Is the stored leaf signed by the stored CA, valid for every host in `hosts`,
 * and (both certs) good for at least MIN_CERT_REMAINING_MS past `now`?
 * Exported for tests.
 */
export function leafCovers(caCertPem, leafCertPem, hosts, now = Date.now()) {
  const { signed, shortfall } = chainShortfall(caCertPem, leafCertPem, hosts, now);
  return signed && !shortfall;
}

/**
 * Does `keyPem` belong to the certificate `certPem`? A crash between the
 * cert and key renames leaves a pair that verifies against its CA and covers
 * every host — and still cannot serve a single handshake
 * (ERR_OSSL_X509_KEY_VALUES_MISMATCH), on every restart, until someone deletes
 * the files by hand. Treated as stale so it regenerates instead. Exported for
 * tests.
 * @param {string} certPem @param {string} keyPem
 */
export function keyMatchesCert(certPem, keyPem) {
  try {
    const fromCert = new X509Certificate(certPem).publicKey.export({ type: 'spki', format: 'der' });
    const fromKey = createPublicKey(keyPem).export({ type: 'spki', format: 'der' });
    return Buffer.compare(fromCert, fromKey) === 0;
  } catch {
    return false;
  }
}

export const CA_BUNDLE = 'teamclaude-ca-bundle.pem';
export const LISTENER_CA = 'teamclaude-listener-ca.pem';

/**
 * Rewrite teamclaude-ca-bundle.pem (MITM CA + TLS-listener CA) in `dir`, when
 * the listener chain exists and the content differs. Called from BOTH chains'
 * regeneration paths: a bundle refreshed only at listener start went stale the
 * moment the MITM chain was minted or renewed later, and off-box clients
 * trusting it then failed their MITM handshakes.
 * @param {string} [dir]
 * @returns {Promise<string | null>} the bundle path, or null without a listener CA
 */
export async function refreshCaBundle(dir = certDir()) {
  // Every MITM CA in play — the live one, and during a rotation the staged or
  // the retired one too — so a client trusts both sides of a cutover.
  const [live, next, prev, listener] = await Promise.all([CA_CERT, SLOT_FILES.next[0], SLOT_FILES.prev[0], LISTENER_CA].map((n) => readIf(join(dir, n))));
  const mitm = [...new Set([live, next, prev].filter((p) => typeof p === 'string' && p).map((p) => /** @type {string} */ (p).trim() + '\n'))];
  if (mitm.length) {
    const trustPath = join(dir, MITM_TRUST);
    const trust = mitm.join('');
    if ((await readIf(trustPath)) !== trust) await atomicWrite(trustPath, trust, 0o644);
  }
  if (!listener) return null;
  const body = [...mitm, listener.trim() + '\n'].join('');
  const path = join(dir, CA_BUNDLE);
  if ((await readIf(path)) !== body) await atomicWrite(path, body, 0o644);
  return path;
}

/** The hosts a leaf must name: those given, deduplicated, plus the test host. @param {string|string[]} host */
function mitmHostSet(host) {
  const named = Array.isArray(host) ? host : [host];
  const hosts = [...new Set(named.filter(Boolean))];
  if (!hosts.includes(TEST_HOST)) hosts.push(TEST_HOST);
  return hosts;
}

/**
 * The CA a client should trust, for `teamclaude env` and `run`. READ-ONLY,
 * whatever the proxy port's state: it never mints, renews, writes, chmods or
 * renames (row be9d3488). On the proxy's host the CA is the one the running
 * proxy's leaf is signed by; on a client host it is the proxy's CA copied
 * there, with no leaf. `caPath` is the CA file's path even before a proxy has
 * written one (a client reads it at its own start); `present` says whether it
 * is there. `renewal` says why a stored chain this host serves is due (the
 * proxy renews it when it next starts), else null.
 * @param {string|string[]} host
 * @returns {Promise<{ caPath: string, present: boolean, renewal: string|null }>}
 */
export async function clientCa(host) {
  const [caCertPem, leafCertPem, leafKeyPem] = await Promise.all([
    readIf(fpath(CA_CERT)), readIf(fpath(LEAF_CERT)), readIf(fpath(LEAF_KEY)),
  ]);
  let renewal = null;
  if (caCertPem && leafCertPem && leafKeyPem && keyMatchesCert(leafCertPem, leafKeyPem)) {
    const { signed, shortfall } = chainShortfall(caCertPem, leafCertPem, mitmHostSet(host));
    if (signed) renewal = shortfall;
  }
  return { caPath: fpath(CA_CERT), present: !!caCertPem || await present(fpath(CA_CERT)), renewal };
}

/**
 * Ensure a CA cert + a leaf for `host` exist in the config dir, generating them
 * if missing/mismatched. The CA *private* key is never persisted — we regenerate
 * the whole chain when needed, so the only on-disk secret is the leaf key (0600),
 * which only authenticates as `host` to a process that already trusts our CA.
 *
 * Only the proxy calls this (its start and its first intercepted CONNECT).
 * Clients are handed the CA by `clientCa`, which never writes (row be9d3488).
 *
 * NEVER MINT OVER A CA THIS HOST CANNOT SERVE FROM. A regenerated chain always
 * comes with a new CA, since the old CA's key is gone, so minting replaces the
 * CA every client here trusts. That is right only for a chain this host serves:
 * a leaf key that is the pair of the leaf cert, the leaf signed by the stored
 * CA, falling short (expiring, or missing a host). Any other stored CA (no
 * leaf, a leaf without a usable key, a key that is not the leaf's pair, a leaf
 * another CA signed, a file that cannot be read) may be a proxy's CA copied to
 * this host. On 2026-11-20 `teamclaude env --mitm` on familiar minted over such
 * a copy, and every claude started there failed TLS for 8 h. So this throws,
 * naming the file; only a config dir with no CA at all gets a first chain.
 *
 * A config dir with a leaf file but no CA is refused the same way, and so is a
 * pointer whose generation is not a usable chain.
 *
 * The stored chain is the generation the pointer names (see publishChain); with
 * no pointer (an older layout, or a client host) it is the three names, and a
 * usable chain found there is adopted as the first generation as it is (same
 * CA). A chain served from a generation re-syncs the three exported copies
 * first, so a publish cut after its switch is completed by the next load.
 *
 * Returns { caPath, caCertPem, leafCertPem, leafKeyPem, renewal } (renewal: always null here).
 * @param {string|string[]} host
 */
export function ensureCerts(host) {
  return withChainLock(() => loadOrPublishChain(host));
}

/** ensureCerts, under the chain lock. @param {string|string[]} host */
async function loadOrPublishChain(host) {
  const hosts = mitmHostSet(host);
  const stored = await readStored();
  const { caCertPem, leafCertPem, leafKeyPem } = stored;
  const usable = !!(caCertPem && leafCertPem && leafKeyPem && keyMatchesCert(leafCertPem, leafKeyPem));
  const { signed, shortfall } = usable ? chainShortfall(caCertPem, leafCertPem, hosts) : { signed: false, shortfall: null };
  if (signed && !shortfall) {
    const chain = { caCertPem: /** @type {string} */ (caCertPem), leafCertPem: /** @type {string} */ (leafCertPem), leafKeyPem: /** @type {string} */ (leafKeyPem) };
    if (stored.from === 'names') await publishChain(chain);
    else {
      // a publish cut after its switch is completed here: the copies, then the prune
      if (await syncCopies(chain)) { assertChainLockHeld(); await refreshCaBundle().catch(() => {}); }
      await pruneGenerations();
    }
    return { caPath: fpath(CA_CERT), ...chain, renewal: null };
  }
  // Mid-rotation, a chain minted here would be one no client trusts and would
  // overwrite the live slot the rotation is moving: stop and say so instead.
  const inRotation = await Promise.all([...SLOT_FILES.next, ...SLOT_FILES.prev, ROTATION_JOURNAL].map((n) => readIf(fpath(n))));
  if (inRotation.some(Boolean)) {
    throw new Error('the live MITM chain cannot be served and a CA rotation is in progress — run `teamclaude certs rotate-mitm --status`, then finish the --commit or --rollback');
  }
  if (!signed && stored.from === 'generation') {
    throw new Error(`the MITM chain ${stored.gen ? join(certDir(), stored.gen) : '(no readable generation)'} named by ${fpath(POINTER)} is not a usable chain; refusing to mint over it (move ${fpath(POINTER)} and the generation aside)`);
  }
  if (!signed) {
    // Only a config dir with no chain file at all gets a first chain: a CA with no usable chain may be a proxy's CA
    // copied here, and a leaf with no CA is a stale or half-written chain. Either is named and left as it is.
    const [caThere, leafThere, keyThere] = await Promise.all([CA_CERT, LEAF_CERT, LEAF_KEY].map((n) => present(fpath(n))));
    if (caCertPem || caThere) {
      throw new Error(`the MITM CA at ${fpath(CA_CERT)} has no usable leaf key and chain here, so it may be a proxy's CA copied from another host; refusing to mint over it (move it aside to make this host a proxy)`);
    }
    const stale = [[leafThere, LEAF_CERT], [keyThere, LEAF_KEY]].filter(([there]) => there).map(([, n]) => fpath(/** @type {string} */ (n)));
    if (stale.length) {
      throw new Error(`no MITM CA at ${fpath(CA_CERT)}, but a leaf is here (${stale.join(', ')}): a stale or half-written chain; refusing to mint over it (move it aside)`);
    }
  }

  const chain = generateCertChain(hosts, { caCn: mitmCaCn() }); // caKeyPem intentionally discarded
  await publishChain({ caCertPem: chain.caCertPem, leafCertPem: chain.leafCertPem, leafKeyPem: String(chain.leafKeyPem) });
  assertChainLockHeld();
  await refreshCaBundle().catch(() => {});
  return {
    caPath: fpath(CA_CERT),
    caCertPem: chain.caCertPem,
    leafCertPem: chain.leafCertPem,
    leafKeyPem: chain.leafKeyPem,
    renewal: null,
  };
}

/**
 * One chain slot (live, next or prev) as stored, or null when any part is
 * missing. @param {'live'|'next'|'prev'} slot
 */
async function readSlot(slot) {
  // live is the set the proxy serves (the generation the pointer names; the three names in an older layout)
  const [caCertPem, leafCertPem, leafKeyPem] = slot === 'live'
    ? await readStored().then((s) => [s.caCertPem, s.leafCertPem, s.leafKeyPem])
    : await Promise.all(SLOT_FILES[slot].map((n) => readIf(fpath(n))));
  return caCertPem && leafCertPem && leafKeyPem ? { caCertPem, leafCertPem, leafKeyPem } : null;
}
/** @param {'live'|'next'|'prev'} slot @param {{ caCertPem: string, leafCertPem: string, leafKeyPem: string|Buffer }} c */
async function writeSlot(slot, c) {
  // live goes in as one set, as ensureCerts publishes it: a rotation step cut short never leaves a mixed live chain
  if (slot === 'live') return withChainLock(() => publishChain({ caCertPem: c.caCertPem, leafCertPem: c.leafCertPem, leafKeyPem: String(c.leafKeyPem) }));
  const [ca, leaf, key] = SLOT_FILES[slot];
  // Key first, as in ensureCerts: a crash between them leaves a pair
  // keyMatchesCert rejects rather than one that silently mismatches.
  await atomicWrite(fpath(key), c.leafKeyPem, 0o600);
  await atomicWrite(fpath(leaf), c.leafCertPem, 0o644);
  await atomicWrite(fpath(ca), c.caCertPem, 0o644);
}
/** @param {'next'|'prev'} slot */
async function clearSlot(slot) {
  // Only an already-missing file is fine; any other failure must stop the step
  // rather than report a half-deleted slot as done (xreview, 2026-10-27).
  for (const n of SLOT_FILES[slot]) {
    await unlink(fpath(n)).catch((/** @type {any} */ e) => { if (e?.code !== 'ENOENT') throw e; });
  }
}

// One rotation step at a time. Only the operator's `teamclaude certs` steps
// take it; the proxy never does, so a lock left by a step that died cannot
// stop the proxy from starting. It is never taken over automatically: a
// leftover lock is reported with the path to delete once no step is running
// (xreview round 3: automatic takeover cannot be made safe between processes).
const CERT_LOCK = 'teamclaude-certs.lock';
// A commit or rollback in progress: { op, from, to } (CA fingerprints). Written
// before the first change and removed after the last, so a retry knows exactly
// where it stopped rather than guessing from what the slots look like.
const ROTATION_JOURNAL = 'teamclaude-rotation.json';
/** @template T @param {() => Promise<T>} fn @returns {Promise<T>} */
async function withCertLock(fn) {
  await mkdir(certDir(), { recursive: true });
  const lock = fpath(CERT_LOCK);
  const token = `${process.pid}:${randomBytes(6).toString('hex')}`;
  try { await writeFile(lock, token, { flag: 'wx', mode: 0o600 }); } catch (e) {
    if (/** @type {any} */ (e)?.code !== 'EEXIST') throw e;
    throw new Error(`another certificate step is running, or one died holding ${lock}: if no \`teamclaude certs\` is running, delete that file and retry`);
  }
  try { return await fn(); } finally {
    if ((await readIf(lock)) === token) await unlink(lock).catch(() => {});
  }
}

/** The CA's subject CN and SHA-256 fingerprint, for the operator. @param {string|null|undefined} caCertPem */
export function describeCa(caCertPem) {
  if (!caCertPem) return null;
  try {
    const ca = new X509Certificate(caCertPem);
    return { cn: (/CN=([^\n]+)/.exec(ca.subject) || [])[1] || ca.subject, fingerprint256: ca.fingerprint256, validTo: ca.validTo };
  } catch { return null; }
}

/** Why a slot's chain cannot be served (null when it can). @param {{ caCertPem: string, leafCertPem: string, leafKeyPem: string }|null} c @param {string[]} hosts */
function slotProblem(c, hosts) {
  if (!c) return 'is missing';
  if (!keyMatchesCert(c.leafCertPem, c.leafKeyPem)) return 'has a key that is not its leaf\'s';
  const { signed, shortfall } = chainShortfall(c.caCertPem, c.leafCertPem, hosts);
  if (!signed) return 'has a leaf its CA did not sign';
  return shortfall ? `has a leaf that ${shortfall}` : null;
}

/** @param {string|string[]} host */
function rotationHosts(host) {
  const hosts = [...new Set((Array.isArray(host) ? host : [host]).filter(Boolean))];
  if (!hosts.includes(TEST_HOST)) hosts.push(TEST_HOST);
  return hosts;
}

/**
 * MITM CA rotation, in steps the operator runs (2026-10-27 plan:
 * docs/superpowers/specs/2026-10-27-mitm-ca-reissue.md). The proxy keeps
 * serving the live chain until it restarts; nothing here touches a running
 * proxy. Every step refreshes the bundle and MITM_TRUST, which hold every MITM
 * CA in play, so clients can trust both sides before the switch.
 *   stage    — mint a new chain (per-generation CA name) into the .next slot.
 *   commit   — live → .prev, .next → live: served from the next start.
 *   rollback — .prev → live, and the chain it replaces back to .next.
 *   finish   — forget .prev: clients STARTED from then on need only the live
 *              CA (running ones keep what they loaded).
 * Only stage runs with the proxy up (it writes the .next slot alone).
 * @param {'stage'|'commit'|'rollback'|'finish'|'status'} action
 * @param {string|string[]} host  the hosts the leaf must name (mitmHosts(config))
 * @param {{ proxyRunning?: boolean|null }} [opts]  whether a proxy is listening
 *   on this config's port (null: could not tell). commit, rollback and finish
 *   run only with the proxy stopped (false): nothing reads the chain while it
 *   changes, and no running proxy can be serving a CA they retire.
 * @returns {Promise<{ live: ReturnType<typeof describeCa>, next: ReturnType<typeof describeCa>, prev: ReturnType<typeof describeCa>, trustPath: string, note?: string }>}
 */
export async function rotateMitm(action, host, { proxyRunning = null } = {}) {
  const hosts = rotationHosts(host);
  const view = async () => {
    const [live, next, prev] = await Promise.all([readSlot('live'), readSlot('next'), readSlot('prev')]);
    return { live: describeCa(live?.caCertPem), next: describeCa(next?.caCertPem), prev: describeCa(prev?.caCertPem), trustPath: fpath(MITM_TRUST) };
  };
  if (action === 'status') return view();
  if (action !== 'stage' && proxyRunning !== false) {
    throw new Error(proxyRunning ? `stop the proxy first (--${action} changes or retires the chain it serves), then start it again after` : `cannot tell whether the proxy is running: stop it, then --${action}`);
  }
  return withCertLock(async () => {
    const [live, next, prev] = await Promise.all([readSlot('live'), readSlot('next'), readSlot('prev')]);
    /** @param {'next'|'prev'} slot */
    const partial = async (slot) => (await Promise.all(SLOT_FILES[slot].map((n) => readIf(fpath(n))))).some(Boolean);
    const ok = (/** @type {any} */ c) => !slotProblem(c, hosts);
    const same = (/** @type {any} */ a, /** @type {any} */ b) => !!a && !!b && a.caCertPem.trim() === b.caCertPem.trim();
    const fpOf = (/** @type {any} */ c) => (ok(c) ? describeCa(c.caCertPem)?.fingerprint256 : null);
    const journalPath = fpath(ROTATION_JOURNAL);
    const journal = await readIf(journalPath).then((t) => (t ? JSON.parse(t) : null));
    if (journal && journal.op !== action) throw new Error(`an interrupted --${journal.op} must be completed first: run --${journal.op} again`);
    // A recovery slot (.prev on commit, .next on rollback) is only ever written
    // from a live chain that validates, and never over a valid one; with the
    // journal, running a step again after a crash resumes where it stopped.
    if (action === 'stage') {
      if (ok(next)) { await refreshCaBundle(); return { ...(await view()), note: 'already staged' }; }
      await writeSlot('next', generateCertChain(hosts, { caCn: mitmCaCn() }));
    } else if (action === 'commit' || action === 'rollback') {
      // commit: live → .prev, .next → live.  rollback: live → .next, .prev → live.
      const [src, backup] = action === 'commit' ? ['next', 'prev'] : ['prev', 'next'];
      const slots = /** @type {Record<string, any>} */ ({ live, next, prev });
      let j = journal;
      if (!j) {
        if (!ok(slots[src])) throw new Error(action === 'commit' ? `nothing to commit: the staged chain ${slotProblem(next, hosts)} (run --stage first)` : `nothing to roll back to: the previous chain ${slotProblem(prev, hosts)}`);
        if (action === 'commit' && ok(prev) && ok(live) && !same(live, next)) throw new Error('the previous rotation is not finished: run --finish (or --rollback) before committing another');
        if (action === 'rollback' && ok(next) && ok(live) && !same(live, prev) && !same(live, next)) throw new Error('a chain is staged and the live one is neither it nor the previous one: check --status before rolling back');
        j = { op: action, from: same(live, slots[src]) ? null : fpOf(live), to: fpOf(slots[src]) };
        await atomicWrite(journalPath, JSON.stringify(j), 0o600);
      }
      // 1. The chain being replaced goes to the backup slot (unless it is there already).
      if (j.from && fpOf(slots[backup]) !== j.from) {
        if (fpOf(live) !== j.from) throw new Error(`cannot resume --${action}: the chain it was replacing (${j.from.slice(0, 23)}…) is neither live nor saved`);
        await writeSlot(/** @type {any} */ (backup), /** @type {any} */ (live));
      }
      // 2. The target chain goes live (unless it is live already).
      if (fpOf(live) !== j.to) {
        if (fpOf(slots[src]) !== j.to) throw new Error(`cannot resume --${action}: the chain it was installing (${j.to.slice(0, 23)}…) is gone`);
        await writeSlot('live', slots[src]);
      }
      // 3. The source slot is emptied, then the journal goes: done.
      await clearSlot(/** @type {any} */ (src));
      await unlink(journalPath).catch((/** @type {any} */ e) => { if (e?.code !== 'ENOENT') throw e; });
    } else if (action === 'finish') {
      // Anything staged — even an incomplete set — would stay in the trust files.
      if (await partial('next')) throw new Error('a chain is still staged: --commit it or remove it before --finish');
      const prevFiles = await Promise.all(SLOT_FILES.prev.map((n) => readIf(fpath(n))));
      if (!prevFiles.some(Boolean)) { await refreshCaBundle(); return { ...(await view()), note: 'nothing to finish (trust files refreshed)' }; }
      if (!ok(live)) throw new Error(`the live chain ${slotProblem(live, hosts)}: --rollback, not --finish`);
      // CA first and then the trust files, so an interrupted finish never
      // leaves the retired CA advertised; the leaf and key go last, and a
      // retry with only some of them left still completes.
      await unlink(fpath(SLOT_FILES.prev[0])).catch((/** @type {any} */ e) => { if (e?.code !== 'ENOENT') throw e; });
      await refreshCaBundle();
      await clearSlot('prev');
    } else {
      throw new Error(`unknown rotation step: ${action}`);
    }
    await refreshCaBundle();
    return view();
  });
}

/**
 * Is a proxy listening on any of `ports` at `bind` (this host for a wildcard
 * bind)? true when one accepts, false only when every one refuses, null
 * otherwise (timeout or another error). A diagnostic for the operator's
 * rotation steps — not an exclusion: see rotateMitm.
 * @param {{ bind?: string, ports: number[], timeoutMs?: number }} opts
 * @returns {Promise<boolean|null>}
 */
export async function probeProxyListening({ bind = '127.0.0.1', ports, timeoutMs = 2000 }) {
  const host = ['0.0.0.0', '::', ''].includes(String(bind)) ? '127.0.0.1' : String(bind);
  const probe = (/** @type {number} */ port) => new Promise((resolve) => {
    const sock = net.connect({ host, port }, () => { sock.destroy(); resolve(true); });
    sock.setTimeout(timeoutMs, () => { sock.destroy(); resolve(null); });
    sock.on('error', (e) => resolve(/** @type {any} */ (e)?.code === 'ECONNREFUSED' ? false : null));
  });
  const answers = await Promise.all(ports.map(probe));
  return answers.some((a) => a === true) ? true : answers.length && answers.every((a) => a === false) ? false : null;
}

function upstreamHostOf(config) {
  try { return new URL(config?.upstream || 'https://api.anthropic.com').hostname; }
  catch { return 'api.anthropic.com'; }
}

/** Every host the MITM leaf must be valid for, given this config. */
export function mitmHosts(config) {
  return [...new Set([upstreamHostOf(config), ...interceptHostsFor(config?.accounts || [])])];
}

/** Per-CONNECT behavior: 'rewrite' (intercept + token inject), 'test', or 'tunnel'. */
export function hostMode(host, config) {
  if (host === TEST_HOST) return 'test';
  // Explicitly never intercepted, even though it sits under a provider's domain
  // — checked before anything else so no later rule can claim it.
  if (isNeverIntercepted(host)) return 'tunnel';
  // In terminal-only mode the MITM must never terminate ChatGPT Desktop's
  // connection. Terminal Codex uses the explicit /backend-api/codex base URL;
  // this host-level bypass keeps Desktop's native auth and feature endpoints
  // outside TeamClaude entirely.
  if (config?.proxy?.terminalOnly === true && host === 'chatgpt.com') return 'tunnel';
  if (host === upstreamHostOf(config)) return 'rewrite';
  // A second provider's host, and only when an account actually uses that
  // provider. MITM is the mode that works without the client cooperating — a
  // CLI that honours only HTTPS_PROXY has no base URL to redirect — so refusing
  // to intercept here is the same as not supporting the provider at all.
  if (interceptHostsFor(config?.accounts || []).includes(host)) return 'rewrite';
  return 'tunnel';
}

/**
 * Parse a CONNECT request-target (authority-form, `host:port`) into
 * { host, port }, or null when it is not one we will dial.
 *
 * A naive `split(':')` got every awkward spelling wrong, and each one landed
 * on the blind tunnel: `[::1]:443` became host `[`; `:443` an empty host,
 * which Node dials as localhost; `API.ANTHROPIC.COM:443` and
 * `api.anthropic.com.:443` missed hostMode's exact match and were tunnelled
 * instead of intercepted. So the host goes through the URL parser (lowercase,
 * IDNA, character validation), a root dot is dropped, IPv6 brackets are
 * removed, and an empty host or an out-of-range port is refused. The port
 * defaults to 443 as before; authority-form nominally requires one, but
 * refusing its absence would break nothing and help nobody.
 */
export function parseConnectAuthority(target) {
  const m = /^(\[[^\]]*\]|[^:[\]/?#@\s]+)(?::(\d{1,5}))?$/.exec(String(target || ''));
  if (!m) return null;
  let host;
  try { host = new URL(`http://${m[1]}`).hostname; } catch { return null; }
  host = host.toLowerCase().replace(/\.$/, '');
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (!host) return null;
  const port = m[2] == null ? 443 : Number(m[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

/**
 * Where a WebSocket Upgrade that arrived inside a terminated tunnel is relayed.
 *
 * The terminating server is shared by every intercepted host — it is keyed by
 * pin and client, not by host — and the 'request' path routes each request by
 * its path (providerForPath). An Upgrade had no such routing: it went to the
 * configured upstream whatever host the client had tunnelled to, so a
 * WebSocket a Codex client opened against chatgpt.com was delivered, its own
 * Authorization header included, to api.anthropic.com. Route it by the Host
 * the client wrote instead, which under a terminated tunnel is the CONNECT
 * authority as the client sees it: the configured upstream (scheme and port
 * included) for its own host, https://<host> for another provider host this
 * config intercepts, and null — refuse, do not guess — for anything else. A
 * host this proxy never terminates cannot legitimately reach this listener, so
 * a request naming one is a spoofed or confused header, not traffic to route.
 */
export function upgradeUpstreamFor(hostHeader, config, upstream) {
  const host = parseConnectAuthority(hostHeader)?.host;
  if (!host) return null;
  if (host === upstreamHostOf(config)) return upstream;
  if (hostMode(host, config) === 'rewrite') return `https://${host}`;
  return null;
}

// Claude Code's own hosts outside the intercepted API (OAuth refresh and
// login, MCP proxy, updates) get this much room past the per-client cap, so a
// full bucket cannot fail a token refresh — bounded, so a runaway client
// cannot use the exemption to open unlimited tunnels either (security review,
// 2026-10-27).
const CAP_HEADROOM_HOST = /(^|\.)(anthropic\.com|claude\.ai|claude\.com)\.?$/i;
const CAP_HEADROOM = 32;

/**
 * Build a `connect` event handler implementing the terminating MITM described at
 * the top of this file.
 * @param {Object} opts
 * @param {Object} opts.config
 * @param {Object} opts.accountManager
 * @param {() => Promise<{ key: string, cert: string }>} opts.ensureLeaf  current leaf PEMs
 * @param {string|null} [opts.logDir]
 * @param {Object} [opts.hooks]
 * @param {(line: string) => void} [opts.log]
 * @param {Object|null} [opts.sx]
 * @param {Object|null} [opts.egress]
 * @param {Object|null} [opts.clientUsage]
 * @param {Object|null} [opts.dimensionUsage]
 * @param {import('./request-ledger.js').RequestLedger|null} [opts.requestLedger] handed to the terminating listener
 * @param {import('./tunnel-stats.js').TunnelStats|null} [opts.tunnelStats]  counts blind tunnels per client
 * @param {Function} [opts.dialLookup]  the DNS lookup a blind tunnel dials with (tests delay it)
 * @param {import('./drain.js').DrainState|null} [opts.drain]  the shared operator drain state (drain.js), handed to each MITM listener
 * @param {string[]|null} [opts.leafHosts]  hosts the leaf is known to name (upstream b266547); a host hostMode
 *   would intercept that is not among them is terminated only if the leaf `ensureLeaf` returns (the one every
 *   terminating server presents) names it, and otherwise tunnelled, or refused when its pin names an account of
 *   the host's provider or an API key with an upstream of its own (null: no check). `ensureLeaf` must resolve to
 *   the same leaf once it has resolved (createProxyServer's memo guarantees this).
 */
export function createConnectHandler({ config, accountManager, ensureLeaf, leafHosts = null, logDir = null, hooks = {}, log = () => {}, sx = null, egress = null, clientUsage = null, dimensionUsage = null, tunnelStats: givenStats = null, dialLookup = cachedLookup, requestLedger = null, drain = null }) {
  // The cap is enforced from these counts, so a handler built without shared
  // stats still keeps its own (one listener's worth) rather than none.
  const tunnelStats = givenStats || new TunnelStats();
  const upstream = config.upstream || 'https://api.anthropic.com';
  // A capped burst refuses many tunnels a second: one log line per client a minute.
  /** @type {Map<string, number>} */
  const capLogged = new Map();
  const logCapOnce = (/** @type {string} */ who, /** @type {() => void} */ emit) => {
    const now = Date.now();
    if (now - (capLogged.get(who) || 0) < 60_000) return;
    if (capLogged.size > 1000) capLogged.clear();
    capLogged.set(who, now);
    emit();
  };
  const holdMs = (config.holdSeconds || 0) * 1000;
  // Host and reason pairs already reported as tunnelled for want of a leaf that
  // names the host: once per host for a leaf that does not, and once per distinct
  // load error for one that could not be loaded.
  /** @type {Set<string>} */
  const unnamedReported = new Set();

  // One terminating h2/h1 server per pin, minted lazily on the first intercepted
  // CONNECT that needs it (key '' = unpinned, the common case).
  // TLS uses our leaf; ALPN negotiates h2 or http/1.1 (allowHTTP1) with whatever
  // the client offers. It emits 'request' for BOTH protocols, so `forward` — the
  // shared buffering/retrying proxy listener — handles them identically. Each
  // CONNECT feeds it the raw tunnel socket; the client keeps the tunnel open and
  // multiplexes many requests over it, each independently account-selected.
  //
  // Keying by pin is what carries a TC_ACCT pin from the CONNECT to the requests
  // inside the tunnel. The alternative — tagging the raw socket and reading it
  // back from the request — means digging through a TLSSocket and, under h2, a
  // Proxy over the session socket. A listener bound to the account is the same
  // information with none of that. The client identity from the CONNECT's
  // Proxy-Authorization rides the same mechanism (a listener bound to the
  // client), for the same reason. The pin is normalised (resolveConnectPin), so
  // for one account list a client reaches at most five keys per account (the
  // forms resolveAccountPin accepts); MAX_MITM_SERVERS bounds what reloads add
  // on top (security scan 12-11 F9). Dropping an entry closes nothing: tunnels
  // already handed to that server keep it alive until they end, and the next
  // CONNECT for the key mints a fresh one.
  // A server is also bound to the grant its CONNECTs were judged on (connectGrant: the Proxy-Authorization they
  // carried, the loopback exemption, or a gate with no key), and every request and upgrade in its tunnels is judged on
  // that grant again against the live config.proxy (security scan 12-11 F28). A reload that removes or changes the key,
  // turns trustLoopback off, or adds a key to an open gate ends the tunnels it no longer admits at their next request:
  // the connection is closed unanswered, and the client's next CONNECT is judged afresh (407 for a revoked key).
  const serverPromises = new Map();
  const getServer = (pin = '', /** @type {string|null} */ client = null, /** @type {ConnectGrant} */ grant = { kind: 'open' }) => {
    const mapKey = `${pin}\u0000${client || ''}\u0000${grantKey(grant)}`;
    let p = serverPromises.get(mapKey);
    if (p) return p;
    p = (async () => {
    const { key, cert } = await ensureLeaf();
    // ALPN. Remote Control's real-time channel is a WebSocket, and a WebSocket
    // over HTTP/2 needs RFC 8441 extended CONNECT, which Node does not offer
    // here — so a client that negotiates h2 has no way to open one and the
    // handshake is dropped with no error on either side. That is exactly the
    // reported symptom: the session syncs one way and messages from the phone
    // stay grey forever, while the desktop still reports bridge_state:
    // connected (#164).
    //
    // `mitm.http1Only` forces http/1.1 so the Upgrade reaches 'upgrade' below.
    // The cost is client→proxy multiplexing on a loopback hop, which is not
    // where throughput is won; upstream is already pooled HTTP/1.1 (#106).
    const http1Only = config.mitm?.http1Only === true;
    const srv = http2.createSecureServer({
      key, cert, allowHTTP1: true,
      ...(http1Only ? { ALPNProtocols: ['http/1.1'] } : {}),
    });
    // The same client pools sit in front of this server as the base listener,
    // so it holds an idle connection for the same time. Set on the h2 server,
    // which passes it to the internal HTTP/1 server that `allowHTTP1` clients
    // actually land on. Left unset, the two halves of one proxy disagree:
    // measured on node 24, the base listener advertises `Keep-Alive:
    // timeout=120` and this one advertises nothing at all, so the idle window
    // is whatever that runtime happens to default to (node 26: 5s).
    // @types/node does not declare keepAliveTimeout on Http2SecureServer, but
    // the runtime honours it for the HTTP/1 connections allowHTTP1 accepts —
    // asserted end-to-end through a real tunnel in mitm-integration.test.js,
    // so the cast is checked by a test rather than taken on trust.
    /** @type {any} */ (srv).keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
    // Node 24.6 adds this buffer when an HTTP/1 response finishes, but its
    // HTTP/2 server leaves it undefined; timeout + undefined would be NaN.
    /** @type {any} */ (srv).keepAliveTimeoutBuffer ??= 1_000;
    const listener = createProxyRequestListener({ accountManager, upstream, logDir, hooks, sx, holdMs, config, forcedPin: pin || null, egress, clientUsage, forcedClient: client, dimensionUsage, requestLedger, drain });
    /** Whether this server's grant still admits its tunnels; when not, the server leaves the map (F28). */
    const admitted = () => {
      if (grantHolds(grant, client, /** @type {any} */ (config).proxy)) return true;
      if (serverPromises.get(mapKey) === p) serverPromises.delete(mapKey);
      return false;
    };
    srv.on('request', (req, res) => {
      if (!admitted()) { endTunnel(req.socket, req.stream?.session, client, log); return; }
      listener(req, res);
    });
    // Remote Control's real-time channel is a WebSocket (Upgrade handshake),
    // which never fires 'request' — only 'upgrade', with a raw socket instead
    // of a response object (h1-only; falls back to blind h2 passthrough is not
    // needed since WS clients negotiate h1 for the handshake).
    // Guarded for the same reason the listener in server.js is: an uncaught
    // throw here exits the process (#340).
    srv.on('upgrade', (req, socket, head) => {
      try {
        if (!admitted()) { endTunnel(socket, null, client, log); return; }
        const target = upgradeUpstreamFor(req.headers.host, config, upstream);
        if (!target) {
          log(`[TeamClaude] MITM: refusing a WebSocket Upgrade for host ${JSON.stringify(safeLine(req.headers.host, 64))}, which this proxy does not intercept`);
          try { socket.write('HTTP/1.1 421 Misdirected Request\r\nConnection: close\r\n\r\n'); } catch { /* client already gone */ }
          socket.destroy();
          return;
        }
        // A provider's inference over a WebSocket — the Codex Responses channel
        // — cannot be pooled here: relayUpgrade carries the client's own headers,
        // so the turn would run on the client's login with nothing booked
        // against the fleet (#492: a 12,727-token turn, 0 booked). Refused with
        // a status the client reads as "no WebSocket here", so it falls back to
        // HTTPS, where the pool serves it. Anthropic's path is the Remote
        // Control channel, which is the client's own and still relayed.
        const wsProvider = providerForPath(req.url);
        if (wsProvider !== DEFAULT_PROVIDER) {
          log(`[TeamClaude] MITM: refusing a ${wsProvider} WebSocket for ${safeLine(req.url, 96)} — it would run on the client's own login, not the pool; the client falls back to HTTPS`);
          try { socket.write('HTTP/1.1 501 Not Implemented\r\nConnection: close\r\n\r\n'); } catch { /* client already gone */ }
          socket.destroy();
          return;
        }
        // The CONNECT's client identity is bound to this listener (see getServer),
        // so the channel is attributed the way the requests in the tunnel are.
        relayUpgrade(req, socket, head, target, sx, { client: /** @type {any} */ (client), clientUsage, log, stripOverage: shouldStripOverageHeaders(config), strip: usageDimensionHeaderNames(/** @type {any} */ (config).proxy) });
      } catch (err) {
        log(`[TeamClaude] MITM: WebSocket upgrade handler failed for ${safeLine(req?.url)}: ${err?.message || err}`);
        try { socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); } catch { /* client already gone */ }
        socket.destroy();
      }
    });
    // Make the h2-WebSocket dead end audible. Without this the only evidence is
    // a message that never arrives, which is what made #164 cost a day to
    // isolate rather than a minute.
    if (!http1Only) {
      srv.on('stream', (stream, headers) => {
        if (headers[':method'] === 'CONNECT' || headers[':protocol']) {
          log('[TeamClaude] A client tried to open a WebSocket over HTTP/2, which this proxy cannot relay. '
            + 'Remote Control will appear connected and silently deliver nothing. '
            + 'Set "mitm": { "http1Only": true } in the config to force HTTP/1.1 (see #164).');
        }
      });
    }
    srv.on('sessionError', (e) => log(`[TeamClaude] MITM session error: ${e.message}`));
    srv.on('clientError', (e, sock) => { try { sock.destroy(); } catch { /* already gone */ } });
    return srv;
    })().catch((err) => {
      // Don't let a transient cert/disk failure poison the memo forever: drop it
      // so the next intercepted CONNECT retries instead of re-awaiting a cached
      // rejection (which would leave the MITM path dead until a restart).
      serverPromises.delete(mapKey);
      throw err;
    });
    if (serverPromises.size >= MAX_MITM_SERVERS) serverPromises.delete(serverPromises.keys().next().value);
    serverPromises.set(mapKey, p);
    return p;
  };

  // Who holds a key-less loopback caller's end is read off the event loop first (F15); the CONNECT waits for it.
  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:net').Socket} clientSocket
   * @param {Buffer} head
   */
  const onConnect = (req, clientSocket, head) => {
    clientSocket.on('error', () => {});
    const settling = connectLoopbackSettling(req, clientSocket, /** @type {any} */ (config).proxy);
    if (settling) {
      settling.then(() => { if (!clientSocket.destroyed) onConnectJudged(req, clientSocket, head); })
        .catch(() => { clientSocket.destroy(); });
      return;
    }
    onConnectJudged(req, clientSocket, head);
  };
  const onConnectJudged = (req, clientSocket, head) => {

    // Auth gate — mirror the HTTP path: loopback is exempt, everything else must
    // present the proxy apiKey (or a clientKeys entry) via Proxy-Authorization.
    // Without this, a remote client can CONNECT api.anthropic.com and have a
    // rotated ACCOUNT TOKEN injected (token theft), or blind-tunnel to arbitrary
    // hosts (open relay / SSRF) — the HTTP path already blocks the equivalent
    // for remote clients. config.proxy is read per CONNECT so a reload that
    // edits clientKeys applies to a running server, matching the HTTP gate.
    const auth = resolveConnectAuth(req, clientSocket, config.proxy);
    if (!auth.ok) {
      try {
        clientSocket.write('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="teamclaude"\r\nConnection: close\r\n\r\n');
      } catch { /* client already gone */ }
      clientSocket.destroy();
      return;
    }

    const authority = parseConnectAuthority(req.url);
    if (!authority) {
      refuseRaw(clientSocket, '400 Bad Request');
      return;
    }
    const { host, port } = authority;
    const mode = hostMode(host, config);

    // A blind tunnel: every host hostMode does not claim, and a claimed one the
    // presented leaf does not name (see the rewrite path below, upstream b266547).
    // `onEstablished` runs once the destination policy has passed and the dial is up.
    const tunnel = (/** @type {(() => void)|null} */ onEstablished = null) => {
      // Destination policy (see forward-target.js): a tunnel may not reach
      // this machine's loopback, the unspecified address, or link-local — that
      // is how a remote client with only a low-trust key would reach our own
      // listener as a "local" caller, or a cloud metadata endpoint. Refused by
      // name here so the obvious case never dials; refused by resolved address
      // in the lookup below so a DNS alias for 127.0.0.1 does not get past.
      const refused = forwardRefusal(host, null, clientSocket);
      if (refused) {
        log(`[TeamClaude] CONNECT ${host}:${port} refused: ${refused}`);
        refuseRaw(clientSocket, '403 Forbidden');
        return;
      }
      // Until the upstream connects we still owe the client a CONNECT status
      // line. If we tore the socket down on an upstream failure without one,
      // the client reports "Proxy connection ended before receiving CONNECT
      // response" — so before the tunnel is live, surface failures as a real
      // proxy error status instead of a silent drop.
      // One client's burst must not use up the descriptors every other
      // connection needs, Claude's included (2026-10-21: 636 × EMFILE). Refused
      // before the dial, so a refused tunnel costs nothing but this socket.
      // 429 + Retry-After: a client that honours it backs off; read per
      // CONNECT, so a reload changes the cap at once.
      // Checked and counted with no await between, so concurrent CONNECTs
      // cannot all pass the check before any of them is counted.
      const cap = maxTunnelsPerClient(/** @type {any} */ (config).proxy);
      const limit = cap > 0 && CAP_HEADROOM_HOST.test(host) ? cap + CAP_HEADROOM : cap;
      if (cap > 0 && tunnelStats.active(auth.client) >= limit) {
        tunnelStats.refuse(auth.client);
        logCapOnce(TunnelStats.key(auth.client), () => log(`[TeamClaude] CONNECT ${host}:${port} refused for ${TunnelStats.key(auth.client)}: ${cap} blind tunnels already open (proxy.maxTunnelsPerClient)`));
        // end() flushes the status line; a client that never reads it loses the
        // socket after 5 s instead of keeping a descriptor the cap exists to save.
        try { clientSocket.end('HTTP/1.1 429 Too Many Requests\r\nRetry-After: 1\r\nConnection: close\r\n\r\n'); } catch { /* client already gone */ }
        setTimeout(() => clientSocket.destroy(), 5_000).unref?.();
        return;
      }
      let established = false, closed = false;
      // Counted from the dial, not the 200: a burst that never connects (the
      // EMFILE case) still holds a socket per attempt. Released exactly once by
      // teardown(), which every exit below goes through.
      const tunnelClosed = tunnelStats.open(auth.client);
      // Tear down BOTH sockets when either errors or closes, so a one-sided
      // failure can't leave the paired socket lingering (FD leak). The `closed`
      // guard makes it idempotent (error+close both fire) and ensures we write
      // at most one status line.
      const teardown = (statusLine) => {
        if (closed) return;
        closed = true;
        tunnelClosed();
        if (!established && statusLine) {
          try { clientSocket.write(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\n\r\n`); } catch { /* client already gone */ }
        }
        up.destroy(); clientSocket.destroy();
      };
      const up = net.connect({ port, host, lookup: guardedLookup(clientSocket, { lookup: /** @type {any} */ (dialLookup) }) }, () => {
        // The lookup already vetted every resolved address; this re-checks the
        // one actually connected (cheap, and independent of how the dial got
        // there). A tunnel back to our own listener — any local address, our
        // port — is a request loop with nothing legitimate behind it, whether
        // or not the address class would otherwise pass.
        const ownPort = clientSocket.server?.address?.()?.port;
        const refusedAfter = forwardRefusal(host, up.remoteAddress, clientSocket)
          || (up.remotePort === ownPort && up.localAddress === up.remoteAddress ? 'that is this proxy\'s own listener' : null);
        if (refusedAfter) {
          log(`[TeamClaude] CONNECT ${host}:${port} refused: ${refusedAfter}`);
          teardown('403 Forbidden');
          return;
        }
        established = true;
        onEstablished?.();
        clientSocket.off('data', holdEarly);
        clientSocket.off('end', earlyEnd);
        reply200Raw(clientSocket);
        if (head && head.length) up.write(head);
        for (const chunk of early) up.write(chunk);
        early.length = 0;
        up.pipe(clientSocket); clientSocket.pipe(up);
      });
      up.on('error', (/** @type {CodedError} */ err) => {
        if (err.code === FORBIDDEN_FORWARD) {
          log(`[TeamClaude] CONNECT ${host}:${port} refused: ${err.message}`);
          teardown('403 Forbidden');
          return;
        }
        if (!established) log(`[TeamClaude] tunnel ${host}:${port} failed: ${describeConnectError(err)}`);
        teardown('502 Bad Gateway');
      });
      // A FIN before the tunnel is live (no preceding 'error') is still a failed
      // dial from the client's view — surface a 502 rather than a silent drop.
      up.on('close', () => teardown('502 Bad Gateway'));
      clientSocket.on('close', () => teardown()); // client gone: nothing to write
      // Until the tunnel is live nothing reads the client socket, so a client
      // that gives up on a slow dial goes unnoticed and holds its slot (and two
      // descriptors) until the 30 s timeout (Oracle, 2026-10-27). Read it now:
      // its end tears down at once, and anything it pipelined is kept (64 KiB
      // at most, the CONNECT's own trailing bytes included) and replayed into
      // the tunnel once it opens. A FIN before the 200 is taken as giving up:
      // from here an abandoning client and one that half-closes after
      // pipelining its whole request look the same, and no TLS client does the
      // latter — so that one is refused, by design, rather than every
      // abandoned dial holding its slot.
      /** @type {Buffer[]} */
      const early = [];
      let earlyBytes = head ? head.length : 0; // what came with the CONNECT counts too
      const holdEarly = (/** @type {Buffer} */ chunk) => {
        earlyBytes += chunk.length;
        if (earlyBytes > 65_536) { teardown('413 Payload Too Large'); return; }
        early.push(chunk);
      };
      const earlyEnd = () => teardown();
      if (earlyBytes > 65_536) { teardown('413 Payload Too Large'); return; }
      clientSocket.on('data', holdEarly);
      clientSocket.on('end', earlyEnd);
      up.setTimeout(30_000, () => teardown('504 Gateway Timeout')); // bound a stalled connect/idle tunnel
    };

    if (mode === 'tunnel') {
      tunnel();
      return;
    }

    if (mode === 'test') {
      // The built-in test host is answered locally, never forwarded upstream.
      ensureLeaf().then(({ key, cert }) => {
        reply200Raw(clientSocket);
        serveTest(termClaude(clientSocket, head, key, cert, ['http/1.1']));
      }).catch((err) => { log(`[TeamClaude] MITM ${host}: ${err.message}`); reply502Raw(clientSocket); clientSocket.destroy(); });
      return;
    }

    // rewrite: terminate the tunnel and forward each request with buffering +
    // retry. Reply 200, hand the raw socket (ClientHello and all) to the h2/h1
    // server, which does TLS + protocol negotiation itself. If the terminating
    // server can't be minted (cert/disk/TLS-init failure) we haven't replied yet
    // — send a 502 so the client sees a real proxy error instead of "Proxy
    // connection ended before receiving CONNECT response".
    // Pin resolution is deliberately confined to `rewrite`. Clients send
    // Proxy-Authorization on EVERY CONNECT, including blind-tunneled third-party
    // hosts, where an account pin is meaningless — rejecting there would take
    // down unrelated traffic over a typo meant for Anthropic.
    const { pin, pins, error } = resolveConnectPin(req, accountManager, config.proxy);
    if (error) {
      log(`[TeamClaude] CONNECT ${host}: ${error}`);
      try {
        clientSocket.write(`HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="teamclaude"\r\nConnection: close\r\n\r\n`);
      } catch { /* client already gone */ }
      clientSocket.destroy();
      return;
    }

    const intercept = () => getServer(pin || '', auth.client, connectGrant(req, /** @type {any} */ (config).proxy)).then((srv) => {
      reply200Raw(clientSocket);
      if (head && head.length) clientSocket.unshift(head);
      srv.emit('connection', clientSocket);
    }).catch((err) => { log(`[TeamClaude] MITM ${host}: ${err.message}`); reply502Raw(clientSocket); clientSocket.destroy(); });

    // Upstream b266547 + 8d52fb0. hostMode reads the accounts live, so a reload
    // that adds the first account of another provider (a Codex account:
    // chatgpt.com) makes its host an intercepted one at once. The leaf is read
    // at the first intercepted CONNECT, for the hosts the accounts needed when
    // the proxy started (a stored chain that names more is reused), and every
    // terminating server presents that one leaf. A leaf naming another host
    // would come with a new CA (its key is never kept, see ensureCerts), which
    // every client launched before it refuses. So a host off that list is
    // terminated only if the leaf names it (the same OpenSSL matcher as
    // chainShortfall), since the client's handshake would fail on the name. If
    // it does not, or the leaf cannot be loaded at all, an unpinned CONNECT is
    // tunnelled until a restart renews the chain, or, when the leaf could not be
    // loaded, until it can be; the client runs on its own login, with nothing
    // pooled or booked. A CONNECT whose pin names an account of the host's
    // provider, or an API key with an upstream of its own, is refused with 503,
    // since this proxy cannot serve it until then: that pin asks for the pool,
    // and a tunnel would drop it unsaid. Any other pin is tunnelled, as it was
    // before the account was added. Which pin is refused is decided now, on the
    // account resolveConnectPin resolved it to, before ensureLeaf() is called:
    // a reload while the leaf loads can remove or rename the pinned account.
    // Decided before a terminating server is built, too, so a refusal builds none.
    if (leafHosts && !leafHosts.some((h) => String(h).toLowerCase() === String(host).toLowerCase())) {
      const provider = providerForHost(host);
      const pinWantsPool = pins.some((i) => {
        const account = /** @type {any} */ (accountManager).accounts[i];
        return providerOf(account) === provider || (!isSubscriptionAccount(account) && !!account?.upstream);
      });
      ensureLeaf()
        .then(({ cert }) => ({ named: leafNamesHost(cert, host), until: ', until the proxy restarts', why: 'the certificate this proxy presents does not name it' }))
        .catch((err) => ({ named: false, until: '', why: `this proxy's certificate could not be loaded (${safeLine(err?.message || err, 160)})` }))
        .then(({ named, until, why }) => {
          if (named) return intercept();
          if (pinWantsPool) {
            log(`[TeamClaude] CONNECT ${host} refused for pin ${redactToken(pin)}: it arrived naming an account of that host's provider or an API key with an upstream of its own, and ${why}; a tunnel would serve the pin outside the pool`);
            refuseRaw(clientSocket, '503 Service Unavailable');
            return;
          }
          // Said once the tunnel is up, so a dial the destination policy refuses
          // is not reported as a tunnel.
          tunnel(() => {
            const key = `${host}\u0000${why}`;
            if (unnamedReported.has(key)) return;
            unnamedReported.add(key);
            log(`[TeamClaude] MITM: tunnelling ${host} untouched, on the client's own login${until}: it arrived while an account added since the proxy started needed that host, and ${why}`);
          });
        })
        .catch((err) => { log(`[TeamClaude] MITM ${host}: ${err?.message || err}`); reply502Raw(clientSocket); clientSocket.destroy(); });
      return;
    }
    intercept();
  };
  /** How many terminating servers the per-pin map holds now. */
  onConnect.mitmServerCount = () => serverPromises.size;
  return onConnect;
}

// The Basic username from a CONNECT's `Proxy-Authorization`, or null. This is
// the only pin channel expressible in an HTTPS_PROXY URL, which is what
// `teamclaude run` has to work with in MITM mode (there is no request path to
// carry a `/tc-acct/` prefix — inside the tunnel the path is the real upstream
// one). Clients send this preemptively on every CONNECT.
export function connectPinToken(req) {
  const header = (req?.headers?.['proxy-authorization'] || '').trim();
  if (!header.toLowerCase().startsWith('basic ')) return null;
  const dec = Buffer.from(header.slice('basic '.length).trim(), 'base64').toString('utf8'); // "user:pass"
  const colon = dec.indexOf(':');
  return (colon >= 0 ? dec.slice(0, colon) : dec) || null;
}

/**
 * Resolve the account pin on a CONNECT, or a rejection reason.
 *
 * The username slot is overloaded: the documented remote form is
 * `--proxy http://<key>@host:port`, where it holds the proxy apiKey, not an
 * account. So the key wins over any account of the same name — an operator who
 * names an account after their proxy key gets auth, not a surprise pin.
 *
 * An unrecognized username is an ERROR rather than a silently ignored pin: a
 * typo'd account name that quietly served from the wrong account is exactly the
 * failure mode this feature exists to remove.
 *
 * `pins` is what the pin resolved to here (upstream 8d52fb0): the index of the
 * account it names (none without a pin; the fork's pin names one account), so
 * that what the CONNECT itself decides rests on the same resolution as its 407.
 *
 * @returns {{pin: string|null, pins: number[], error: string|null}}
 */
export function resolveConnectPin(req, accountManager, proxyConfig) {
  // Historically this took the bare apiKey string; accept both so existing
  // callers/tests keep working while the handler passes the full proxy config
  // (needed to recognize clientKeys entries in the username slot).
  const proxy = typeof proxyConfig === 'string' ? { apiKey: proxyConfig } : proxyConfig;
  const token = connectPinToken(req);
  if (!token) return { pin: null, pins: [], error: null };
  if (resolveClientAuth(proxy, token).ok && (proxy?.apiKey || proxy?.clientKeys?.length)) {
    return { pin: null, pins: [], error: null };
  }
  const index = resolveAccountPin(accountManager, token);
  if (index == null) {
    return { pin: null, pins: [], error: `Unknown account pin ${redactToken(token)}` };
  }
  // The normalised token, never the raw one (security scan 12-11 F9): resolveAccountPin compares only this form,
  // so it names the same account the raw token did, under every reload, while ' alice', 'ALICE' and 'alice' + 12 KB
  // of spaces share one cache key and one terminating server instead of minting one each.
  return { pin: normalizePin(token), pins: [index], error: null };
}

// An unrecognized CONNECT username reaches the log, and it is not necessarily a
// typo'd account name: HTTPS_PROXY=http://<secret>@host:port is the documented
// remote form, so a wrong key — or some other tool's credential inherited from
// the environment — would be written out verbatim. Enough to spot the typo
// (first two characters, length), stripped of anything that could forge a log
// line, and never the whole value.
function redactToken(token) {
  const s = String(token);
  return `"${safeLine(s.slice(0, 2), 2)}…" (${s.length} chars)`;
}

/** Line terminators: what `.` in a regex does not match. */
const LINE_TERMINATOR = /[\n\r\u2028\u2029]/;

/**
 * A Proxy-Authorization value as `/^\s*(basic|bearer)\s+(.+?)\s*$/i` reads it ({ scheme, credentials } for its two
 * groups, or null where it does not match), computed in linear time (security scan 12-11 F8). The regex itself ran
 * on this unauthenticated header in time quadratic in its inner whitespace: 'Basic a' + 16,000 spaces + 'b' is ~1e8
 * steps on the event loop. Its exact reading, case by case (xreview PR 145 r1):
 *  - leading whitespace, then the scheme, then at least one whitespace (none: no match);
 *  - the rest, trimmed, when it is not empty: the credentials, unless they hold a line terminator, which `.+?`
 *    cannot cross (no match);
 *  - the rest all whitespace: `\s+` gives back characters until `.+?` can take one, so the credentials are the last
 *    character at index 1 or later that is not a line terminator (none: no match).
 * @param {unknown} raw
 * @returns {{ scheme: string, credentials: string } | null}
 */
export function parseProxyAuthorization(raw) {
  const v = typeof raw === 'string' ? raw : String(raw || '');
  let i = 0;
  while (i < v.length && /\s/.test(v[i])) i++;
  const m = /^(basic|bearer)/i.exec(v.slice(i, i + 6));
  if (!m) return null;
  const rest = v.slice(i + m[1].length);
  const lead = rest.length - rest.trimStart().length;
  if (lead === 0) return null;
  const core = rest.trim();
  if (core) return LINE_TERMINATOR.test(core) ? null : { scheme: m[1], credentials: core };
  for (let k = rest.length - 1; k >= 1; k--) if (!LINE_TERMINATOR.test(rest[k])) return { scheme: m[1], credentials: rest[k] };
  return null;
}

/**
 * The client a `Proxy-Authorization` header authenticates as: Bearer <key>,
 * or Basic where the key is the username or the password (so
 * `--proxy http://<key>@host:port` works). { ok: false } when the header is
 * absent or names no key. Shared by the CONNECT gate and the HTTP gate's
 * absolute-form (plain-HTTP forward) requests.
 * @param {import('node:http').IncomingHttpHeaders|undefined} headers
 * @param {any} proxyConfig
 * @returns {{ ok: boolean, client: string|null }}
 */
export function proxyAuthorizationAuth(headers, proxyConfig) {
  const parsed = parseProxyAuthorization(headers?.['proxy-authorization']);
  if (!parsed) return { ok: false, client: null };
  if (parsed.scheme.toLowerCase() !== 'basic') return resolveClientAuth(proxyConfig, parsed.credentials);
  const dec = Buffer.from(parsed.credentials, 'base64').toString('utf8'); // "user:pass"
  const i = dec.indexOf(':');
  const user = i >= 0 ? dec.slice(0, i) : dec;
  const pass = i >= 0 ? dec.slice(i + 1) : '';
  // Try both slots: the documented remote form carries the key in either.
  let auth = resolveClientAuth(proxyConfig, pass || user);
  if (!auth.ok && pass && user) auth = resolveClientAuth(proxyConfig, user);
  return auth;
}

/**
 * Authorize a CONNECT and resolve which client identity it carries — the
 * CONNECT-side counterpart of server.js's resolveClientAuth, sharing its
 * semantics: no keys configured → open; loopback exempt (both unattributed);
 * otherwise the proxy apiKey or a clientKeys entry must be presented via
 * `Proxy-Authorization` (Bearer <key>, or Basic where the key is the username
 * or password — so `--proxy http://<key>@host:port` works).
 * Returns { ok, client }.
 * @returns {{ ok: boolean, client: string|null }}
 */
/**
 * What onConnect awaits before resolveConnectAuth may ask loopbackExempt: null when no key is configured (the gate is
 * open and never asks) or a configured key was presented.
 * @param {any} req
 * @param {any} socket
 * @param {Record<string, any>|undefined} proxyConfig
 * @returns {Promise<void>|null}
 */
export function connectLoopbackSettling(req, socket, proxyConfig) {
  const hasKeys = !!(proxyConfig?.apiKey || (Array.isArray(proxyConfig?.clientKeys) && proxyConfig.clientKeys.length));
  if (!hasKeys) return null;
  return loopbackSettling(req?.headers, socket, proxyConfig, proxyAuthorizationAuth(req?.headers, proxyConfig).ok);
}

export function resolveConnectAuth(req, socket, proxyConfig) {
  const hasKeys = !!(proxyConfig?.apiKey || (Array.isArray(proxyConfig?.clientKeys) && proxyConfig.clientKeys.length));
  if (!hasKeys) return { ok: true, client: null };
  const auth = proxyAuthorizationAuth(req?.headers, proxyConfig);
  // Loopback is exempt from the key requirement, but a valid key it DID present
  // still names it (matching the HTTP gate, where a local caller with a client
  // key is attributed like any other). Same exemption as the other two gates,
  // so a forwarded request or `trustLoopback: false` closes it here too.
  if (!auth.ok && loopbackExempt(req?.headers, socket, proxyConfig)) return { ok: true, client: null };
  return auth;
}

/**
 * What an admitted CONNECT was admitted on (security scan 12-11 F28): its Proxy-Authorization when that names a
 * configured key, else the loopback exemption, or 'open' when no key is configured at all. Called after
 * resolveConnectAuth said ok.
 * @typedef {{ kind: 'open' } | { kind: 'loopback' } | { kind: 'key', header: string }} ConnectGrant
 * @param {any} req
 * @param {Record<string, any>|undefined} proxyConfig
 * @returns {ConnectGrant}
 */
export function connectGrant(req, proxyConfig) {
  if (!hasConfiguredKeys(proxyConfig)) return { kind: 'open' };
  if (proxyAuthorizationAuth(req?.headers, proxyConfig).ok) return { kind: 'key', header: String(req.headers['proxy-authorization']) };
  return { kind: 'loopback' };
}

/**
 * Whether a tunnel admitted on `grant`, attributed to `client`, is still admitted by `proxyConfig` (F28): the same
 * header still names a key, for the same client; the loopback exemption still applies (the socket's owner, judged at
 * the CONNECT, does not change); an open gate is still open.
 * @param {ConnectGrant} grant
 * @param {string|null} client
 * @param {Record<string, any>|undefined} proxyConfig
 * @returns {boolean}
 */
export function grantHolds(grant, client, proxyConfig) {
  if (grant.kind === 'open') return !hasConfiguredKeys(proxyConfig);
  if (grant.kind === 'loopback') return !hasConfiguredKeys(proxyConfig) || proxyConfig?.trustLoopback !== false;
  if (!hasConfiguredKeys(proxyConfig)) return false;
  const auth = proxyAuthorizationAuth({ 'proxy-authorization': grant.header }, proxyConfig);
  return auth.ok && (auth.client ?? null) === (client ?? null);
}

/** @param {Record<string, any>|undefined} proxyConfig */
function hasConfiguredKeys(proxyConfig) {
  return !!(proxyConfig?.apiKey || (Array.isArray(proxyConfig?.clientKeys) && proxyConfig.clientKeys.length));
}

/**
 * The part of getServer's map key that names a grant: a key grant by a digest of its header, never the header.
 * @param {ConnectGrant} grant
 */
function grantKey(grant) {
  return grant.kind === 'key' ? `key:${createHash('sha256').update(grant.header).digest('hex')}` : grant.kind;
}

/** Sessions and sockets already ended for a lapsed grant: logged once each. */
const endedTunnels = new WeakSet();
/**
 * Close a tunnel whose grant lapsed, unanswered: an h2 session at once (every stream on it), an HTTP/1 connection's
 * socket. The client opens a new CONNECT, which is judged on the config as it is now.
 * @param {any} socket
 * @param {any} session
 * @param {string|null} client
 * @param {(msg: string) => void} log
 */
function endTunnel(socket, session, client, log) {
  const which = session || socket;
  if (which && !endedTunnels.has(which)) {
    endedTunnels.add(which);
    log(`[TeamClaude] MITM: closing a tunnel${client ? ` of client "${safeLine(client, 64)}"` : ''}: the key or exemption it was opened with no longer admits it`);
  }
  try { if (session) session.destroy(); else socket?.destroy(); } catch { /* already gone */ }
}

// Boolean back-compat wrapper (pre-clientKeys signature). Exported for tests.
export function connectAuthorized(req, socket, proxyApiKey) {
  return resolveConnectAuth(req, socket, { apiKey: proxyApiKey }).ok;
}

function reply200Raw(sock) { sock.write('HTTP/1.1 200 Connection Established\r\n\r\n'); }
function reply502Raw(sock) { refuseRaw(sock, '502 Bad Gateway'); }
// Answer a CONNECT with a final status line and close — the client never gets a tunnel.
function refuseRaw(sock, statusLine) {
  try { sock.write(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\n\r\n`); } catch { /* client already gone */ }
  sock.destroy();
}

// How long a client has to complete the TLS handshake on a locally-terminated
// tunnel, and how long the test host waits for a request. A raw TLSSocket has no
// handshakeTimeout of its own, so a client that CONNECTs and then sends nothing
// held a socket (and the tunnel behind it) open for ever.
const HANDSHAKE_TIMEOUT_MS = 30_000;

function termClaude(clientSocket, head, key, cert, alpn) {
  if (head && head.length) clientSocket.unshift(head);
  const t = new tls.TLSSocket(clientSocket, { isServer: true, key, cert, ALPNProtocols: alpn });
  t.on('error', () => t.destroy());
  // Scoped to the handshake only: an idle timer on a live session would cut a
  // long-lived connection that is legitimately quiet. Cleared on 'secure'.
  const timer = setTimeout(() => t.destroy(), HANDSHAKE_TIMEOUT_MS);
  t.once('secure', () => clearTimeout(timer));
  t.once('close', () => clearTimeout(timer));
  return t;
}

// Answer the built-in test host locally over h1 with a canned JSON response.
function serveTest(tlsSock) {
  // One request, one response: a peer that never sends the request is done.
  tlsSock.setTimeout(HANDSHAKE_TIMEOUT_MS, () => tlsSock.destroy());
  let buf = Buffer.alloc(0);
  const onData = (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    const idx = buf.indexOf('\r\n\r\n');
    if (idx < 0) { if (buf.length > 65536) tlsSock.destroy(); return; }
    tlsSock.removeListener('data', onData);
    const reqLine = buf.subarray(0, buf.indexOf('\r\n')).toString('latin1');
    const path = reqLine.split(' ')[1] || '/';
    const body = JSON.stringify({ teamclaude: 'mitm-proxy-ok', host: TEST_HOST, path });
    tlsSock.end(
      `HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`,
    );
  };
  tlsSock.on('data', onData);
  tlsSock.on('error', () => tlsSock.destroy());
}
