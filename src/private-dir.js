// A directory only this user can change, for files that hold prompts and responses (security scan 12-11 F14).
//
// mkdir({ recursive: true }) accepts an existing directory of any owner and mode, so a log directory another local
// user made first (the docs once suggested /tmp/requests) let them plant symlinks or files at the names the logger
// writes: appends to the operator's own files (~/.bashrc), or the logs read by someone else. The directory itself has
// to be ours and 0700, and no other user may be able to redirect the path to it, then or later: the lookup is walked
// as the kernel walks it, every symlink hop followed, `..` taken physically, and every entry it passes through (a
// directory or a link) must be owned by this user or root, in a directory others cannot write to unless it is sticky
// (as /tmp is: there only an entry's owner can rename or delete it, and the owner is us or root).
import fs from 'node:fs';
import path from 'node:path';

const MAX_SYMLINK_HOPS = 40;

/**
 * Walk `p` one name at a time from the root as the kernel does: a symlink is followed and its target walked the same
 * way (every hop of a chain, relative targets against the link's own directory), and `..` steps back along the path
 * actually taken, never lexically. Every entry passed through must be owned by this user or root; every directory
 * looked up in must not be writable by others unless it is sticky. With `create`, a missing directory is made (0700)
 * there and then, and checked like any other before the walk goes into it, so nothing is ever made inside a directory
 * another user created in the meantime.
 * @param {string} p
 * @param {number} uid
 * @param {{ create?: boolean, lstat?: (p: string) => { uid: number, mode: number, isSymbolicLink: () => boolean, isDirectory: () => boolean }, readlink?: (p: string) => string, mkdir?: (p: string) => void, cwd?: string }} [opts]
 *   lstat/readlink/mkdir/cwd: the filesystem, for tests.
 * @returns {{ problem: string|null, physical: string }}  why another user could redirect the lookup (null when only
 *   this user or root can), and the path it reached, symlinks and `..` resolved
 */
export function walkPath(p, uid, { create = false, lstat = fs.lstatSync, readlink = (q) => fs.readlinkSync(q, 'utf8'), mkdir = (q) => fs.mkdirSync(q, { mode: 0o700 }), cwd = process.cwd() } = {}) {
  /** @type {string[]} */
  let todo = (p.startsWith('/') ? p : `${cwd}/${p}`).split('/');
  let cur = '/';
  const done = (/** @type {string|null} */ problem) => ({ problem, physical: cur });
  const root = dirProblem('/', lstat('/'), uid);
  if (root) return done(root);
  let hops = 0;
  while (todo.length) {
    const name = /** @type {string} */ (todo.shift());
    if (name === '' || name === '.') continue;
    if (name === '..') { cur = path.dirname(cur); continue; }
    const next = cur === '/' ? `/${name}` : `${cur}/${name}`;
    let st;
    try { st = lstat(next); } catch (err) {
      if (!create || /** @type {NodeJS.ErrnoException} */ (err).code !== 'ENOENT') throw err;
      // Made here, in `cur`, already checked; if someone else got there first, the checks below see whose it is.
      try { mkdir(next); } catch (e) { if (/** @type {NodeJS.ErrnoException} */ (e).code !== 'EEXIST') throw e; }
      st = lstat(next);
    }
    // `next` sits in `cur`, which only we, root, or (sticky) its entries' owners can change: so it must be ours or root's.
    if (st.uid !== uid && st.uid !== 0) return done(`${next} is owned by uid ${st.uid}`);
    if (st.isSymbolicLink()) {
      if (++hops > MAX_SYMLINK_HOPS) return done(`${p} passes through more than ${MAX_SYMLINK_HOPS} symlinks`);
      const target = readlink(next);
      if (target.startsWith('/')) cur = '/';
      todo = [...target.split('/'), ...todo];
      continue;
    }
    const problem = dirProblem(next, st, uid);
    if (problem) return done(problem);
    cur = next;
  }
  return done(null);
}

/**
 * Why another user could redirect a lookup of `p`, or null when nobody but this user or root can (walkPath).
 * @param {string} p
 * @param {number} uid
 * @param {Parameters<typeof walkPath>[2]} [opts]
 * @returns {string|null}
 */
export function pathProblem(p, uid, opts) {
  return walkPath(p, uid, opts).problem;
}

/**
 * Why a directory on the way would let another user replace what is below it, or null.
 * @param {string} where
 * @param {{ uid: number, mode: number, isDirectory: () => boolean }} st
 * @param {number} uid
 * @returns {string|null}
 */
function dirProblem(where, st, uid) {
  if (!st.isDirectory()) return `${where} is not a directory`;
  return ancestorProblem(st, uid) && `${where} ${ancestorProblem(st, uid)}`;
}

/**
 * Why a directory above a private one would let another user replace what is below it, or null when it would not:
 * owned by someone other than this user or root, or writable by others without the sticky bit.
 * @param {{ uid: number, mode: number }} st  its stat
 * @param {number} uid
 * @returns {string|null}
 */
export function ancestorProblem(st, uid) {
  if (st.uid !== uid && st.uid !== 0) return `is owned by uid ${st.uid}`;
  if ((st.mode & 0o022) !== 0 && (st.mode & 0o1000) === 0) return 'is writable by other users and not sticky';
  return null;
}

/**
 * Create `dir` 0700 if it is absent, then make sure it is a real directory (never a symlink) owned by this user and
 * set to 0700, with no other user able to redirect the path to it. The path above is walked (walkPath), missing
 * directories made one at a time as it goes, so nothing is made inside a directory someone else controls; the
 * directory itself is made in the physical parent, opened without following a symlink, and checked and tightened
 * through that descriptor, so it cannot be swapped between the check and the chmod. Throws, saying why, when the
 * directory cannot be made private. Returns the physical path, which is the one to write under: joining names onto
 * `dir` as written would take `..` lexically, and land somewhere the walk did not check.
 * @param {string} dir
 * @param {{ uid?: number }} [opts]  the user to require (default: this process's; none on a platform without uids)
 * @returns {string}
 */
export function ensurePrivateDir(dir, { uid = typeof process.getuid === 'function' ? process.getuid() : undefined } = {}) {
  if (uid === undefined) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const d = fs.lstatSync(dir);
    if (d.isSymbolicLink()) throw new Error(`${dir} is a symlink`);
    if (!d.isDirectory()) throw new Error(`${dir} is not a directory`);
    return dir;
  }
  const trimmed = dir.replace(/\/+$/, '') || '/';
  const leaf = trimmed.slice(trimmed.lastIndexOf('/') + 1);
  if (leaf === '' || leaf === '.' || leaf === '..') throw new Error(`${dir} does not name a directory of its own`);
  const parent = trimmed.includes('/') ? trimmed.slice(0, trimmed.lastIndexOf('/')) || '/' : '.';
  const { problem, physical } = walkPath(parent, uid, { create: true });
  if (problem) throw new Error(`${problem}, so another user could redirect ${dir}`);
  const target = physical === '/' ? `/${leaf}` : `${physical}/${leaf}`;
  try { fs.mkdirSync(target, { mode: 0o700 }); } catch (err) { if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'EEXIST') throw err; }
  let fd;
  try {
    fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  } catch (err) {
    // Linux answers ENOTDIR for a symlink under O_DIRECTORY | O_NOFOLLOW, other systems ELOOP.
    const code = /** @type {NodeJS.ErrnoException} */ (err).code;
    if (code !== 'ELOOP' && code !== 'ENOTDIR') throw err;
    throw new Error(`${dir} ${fs.lstatSync(target).isSymbolicLink() ? 'is a symlink' : 'is not a directory'}`);
  }
  try {
    const d = fs.fstatSync(fd);
    if (d.uid !== uid) throw new Error(`${dir} is owned by uid ${d.uid}, not this user (${uid})`);
    if ((d.mode & 0o777) !== 0o700) fs.fchmodSync(fd, 0o700);
  } finally {
    fs.closeSync(fd);
  }
  return target;
}

/**
 * Flags for a new log file (createWriteStream): 'ax' is O_WRONLY | O_APPEND | O_CREAT | O_EXCL, so the open never
 * takes an existing name. A planted file, FIFO or symlink there is refused with EEXIST (O_CREAT | O_EXCL does not
 * follow a symlink, by POSIX), instead of being written through, read by its planter, or blocking the open.
 */
export const NEW_LOG_FILE_FLAGS = 'ax';
