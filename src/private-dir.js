// A directory only this user can change, for files that hold prompts and responses (security scan 12-11 F14).
//
// mkdir({ recursive: true }) accepts an existing directory of any owner and mode, so a log directory another local
// user made first (the docs once suggested /tmp/requests) let them plant symlinks or files at the names the logger
// writes: appends to the operator's own files (~/.bashrc), or the logs read by someone else. The directory itself has
// to be ours and 0700, and nothing above it may let another user replace it after the check: every directory on the
// way down is owned by us or root, and one that others can write to is sticky (as /tmp is), where they cannot rename
// or delete what we own.
import fs from 'node:fs';
import path from 'node:path';

/**
 * Create `dir` 0700 if it is absent, then make sure it is a real directory (never a symlink) owned by this user, set
 * it to 0700, and check every directory above it. Throws, saying why, when the directory cannot be made private.
 * @param {string} dir
 * @param {{ uid?: number }} [opts]  the user to require (default: this process's; none on a platform without uids)
 */
export function ensurePrivateDir(dir, { uid = typeof process.getuid === 'function' ? process.getuid() : undefined } = {}) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const d = fs.lstatSync(dir);
  if (d.isSymbolicLink()) throw new Error(`${dir} is a symlink`);
  if (!d.isDirectory()) throw new Error(`${dir} is not a directory`);
  if (uid === undefined) return;
  if (d.uid !== uid) throw new Error(`${dir} is owned by uid ${d.uid}, not this user (${uid})`);
  if ((d.mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
  // The path as written and the path it resolves to: a symlink on the way (a /home link, say) is replaced in its
  // own parent, which the first walk checks; the directories it leads to are checked by the second.
  const seen = new Set();
  for (const start of [path.dirname(path.resolve(dir)), path.dirname(fs.realpathSync(dir))]) {
    for (let cur = start; !seen.has(cur); cur = path.dirname(cur)) {
      seen.add(cur);
      const problem = ancestorProblem(fs.statSync(cur), uid);
      if (problem) throw new Error(`${cur}, above ${dir}, ${problem}: they can replace ${dir}`);
    }
  }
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
 * Flags for a new log file (createWriteStream): 'ax' is O_WRONLY | O_APPEND | O_CREAT | O_EXCL, so the open never
 * takes an existing name. A planted file, FIFO or symlink there is refused with EEXIST (O_CREAT | O_EXCL does not
 * follow a symlink, by POSIX), instead of being written through, read by its planter, or blocking the open.
 */
export const NEW_LOG_FILE_FLAGS = 'ax';
