#!/usr/bin/env node
// Refuses an upstream commit that comes in unpinned or unread (CLAUDE.md "Rules"; Flow 17c0f9a5). PR #246 had
// upstream's moving master as its head, so every new upstream commit entered it before anyone had read it.
//
// usage: node scripts/upstream-sync-check.mjs [base] [head]     (origin/master, HEAD)
// Exit 0: no upstream commit comes in, or each is pinned and read. 1: refused. 2: cannot be told (never a pass).
//
// An upstream commit is one that does not descend from the fork's first own commit. That needs no network, and holds
// for any upstream branch, a rewritten one included. Each one in base..head must be
//   pinned: an ancestor of, or the same as, an upstream sha that a record pins, on a line of its own:
//             Pinned upstream sha: <40 hex>
//   read:   named in a record by its sha (7 characters or more).
// A record is docs/UPSTREAM-SYNC-<date>.md as committed at the head, and no upstream commit coming in may have touched
// it: upstream does not vouch for itself. The head must be the fork's own commit, so never upstream's branch.
//
// What it cannot see: a cherry-pick or a squash of upstream code is a new commit of the fork's, read in its own PR;
// nor whether the reading was done well. Only shas are printed: upstream's commit text is outside input.
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// "Add manual switch, threshold control, and web dashboard (#1)", 2026-05-22: every later commit of the fork's
// descends from it, and nothing of upstream's does.
const FORK_ROOT = 'ebef30074194d9236f32249610aa2dc8c4254d57';
const RECORD = /^docs\/UPSTREAM-SYNC-\d{4}-\d{2}-\d{2}\.md$/;

/**
 * @param {{ cwd?: string, base?: string, head?: string, root?: string }} [options]
 * @returns {{ status: 0 | 1 | 2, lines: string[] }}
 */
export function checkUpstreamSync({ cwd = process.cwd(), base = 'origin/master', head = 'HEAD', root = FORK_ROOT } = {}) {
  /** @param {string[]} args */
  const run = (...args) => spawnSync('git', ['--no-replace-objects', ...args], { cwd, encoding: 'utf8', maxBuffer: 1 << 28 });
  /** @param {string[]} args */
  const git = (...args) => {
    const r = run(...args);
    if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${(r.stderr || String(r.error ?? '')).trim().split('\n')[0]}`);
    return r.stdout;
  };
  /** @param {string[]} args */
  const shas = (...args) => git('rev-list', ...args).split('\n').filter(Boolean);
  /** @param {string} ref */
  const resolve = (ref) => {
    const r = run('rev-parse', '-q', '--verify', '--end-of-options', `${ref}^{commit}`);
    if (r.status !== 0) throw new Error(`unknown commit: ${ref}`);
    return r.stdout.trim();
  };
  /** @param {string[]} list */
  const show = (list) => list.slice(0, 20).map((s) => `  ${s.slice(0, 12)}`).concat(list.length > 20 ? [`  and ${list.length - 20} more`] : []);

  try {
    if (git('rev-parse', '--is-shallow-repository').trim() !== 'false') throw new Error('this clone is shallow: fetch the full history');
    const b = resolve(base), h = resolve(head);
    if (run('merge-base', '--is-ancestor', root, b).status !== 0) throw new Error(`the base ${base} is not the fork's: it does not descend from ${root.slice(0, 12)}`);

    const range = shas(h, `^${b}`);
    const own = new Set([root, ...shas('--ancestry-path', `${root}..${h}`)]);
    const upstream = range.filter((s) => !own.has(s));
    if (!upstream.length) return { status: 0, lines: [`no upstream commit in the ${range.length} that come in`] };
    const incoming = new Set(upstream);
    if (incoming.has(h)) return { status: 1, lines: ['the head is an upstream commit: merge a pinned, read upstream sha on a branch of the fork instead'] };

    /** @type {Set<string>} */
    const pinned = new Set();
    /** @type {string[]} */
    const names = [];
    /** @type {string[]} */
    const records = [];
    for (const path of git('ls-tree', '-z', '--name-only', h, 'docs/').split('\0').filter((p) => RECORD.test(p))) {
      if (shas('--full-history', h, `^${b}`, '--', path).some((s) => incoming.has(s))) continue;
      const text = git('cat-file', 'blob', `${h}:${path}`);
      const pins = [...text.matchAll(/^Pinned upstream sha: ([0-9a-f]{40})$/gm)].map((m) => m[1]).filter((s) => incoming.has(s));
      if (!pins.length) continue;
      records.push(path);
      for (const s of shas(...pins, `^${b}`)) pinned.add(s);
      names.push(...(text.match(/(?<![0-9A-Za-z])[0-9a-f]{7,40}(?![0-9A-Za-z])/g) ?? []));
    }
    const loose = upstream.filter((s) => !pinned.has(s));
    if (loose.length) return { status: 1, lines: [`${loose.length} of ${upstream.length} upstream commits are not under a pinned upstream sha (docs/UPSTREAM-SYNC-<date>.md, "Pinned upstream sha: <40 hex>"):`, ...show(loose)] };
    const unread = upstream.filter((s) => !names.some((n) => s.startsWith(n)));
    if (unread.length) return { status: 1, lines: [`${unread.length} of ${upstream.length} upstream commits are not named in ${records.join(', ')}, so nobody has said they were read:`, ...show(unread)] };
    return { status: 0, lines: [`${upstream.length} upstream commits come in, each pinned and named in ${records.join(', ')}`] };
  } catch (err) {
    return { status: 2, lines: [`cannot tell: ${err instanceof Error ? err.message : err}`] };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { status, lines } = checkUpstreamSync({ base: process.argv[2], head: process.argv[3] });
  (status ? console.error : console.log)(`upstream-sync-check: ${lines.join('\n')}`);
  process.exit(status);
}
