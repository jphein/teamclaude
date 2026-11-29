// The restart-proof harness of the vm-restart-idle tests: the REMOTE body of scripts/vm-restart-idle.sh run under
// BusyBox sh against a fake child record, /proc, :3456 listener table and a real local quota server. Used by
// test/vm-restart-idle-proof*.test.js (row 82e0cd1f split: each file stays well inside the 120 s per-file timeout).
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';

const script = readFileSync(new URL('../scripts/vm-restart-idle.sh', import.meta.url), 'utf8');
// ---------- after the restart: prove it (2026-11-15 outage: the old node outlived the restart, every
// new child died on "port in use" for 7.5 h, and this script had already printed "restarted").
// The body runs under BusyBox sh, as on the VM, against a fake OpenRC child record, a fake /proc, a fake
// :3456 listener table and a real local quota server.
export const remote = script.slice(script.indexOf("<<'REMOTE'\n") + 11, script.indexOf('\nREMOTE\n'));
export const BUSYBOX = ['/usr/bin/busybox', '/bin/busybox'].find(p => { try { readFileSync(p); return true; } catch { return false; } });
// The verify window (TC_VERIFY_WAIT, s). A failing proof waits it out, so the failure tests keep 3 s. A passing
// proof returns the moment it completes, so the success tests get WIDE at no cost: at load 15.6 (the #102 gate)
// no :3456 lookup fit in 3 s and a correct restart read "not verified" (row f9776f22).
export const WIDE = '20';

/**
 * @param {{ restart: string, quota?: number, delayMs?: number, idle?: string, before?: string, verifyWait?: string }} o
 *   restart: shell run as the "restart"; OLDGONE, NEWCHILD(pid,start[,state]) and LISTENER(pid) expand to fixture edits.
 *   verifyWait: TC_VERIFY_WAIT, default 3 (see WIDE).
 */
export async function restartRun(o) {
  const d = mkdtempSync(join(tmpdir(), 'tc-restart-'));
  const stat = (/** @type {string} */ pid, /** @type {string} */ start, state = 'S') =>
    `mkdir -p ${d}/proc/${pid}; echo "${pid} (node) ${state} ${Array.from({ length: 18 }, (_, i) => i + 4).join(' ')} ${start} 0" > ${d}/proc/${pid}/stat`;
  const expand = (/** @type {string} */ sh) => sh
    .replace(/NEWCHILD\((\d+),(\d+)(?:,([A-Z]))?\)/g, (_, p, st, state) => `${stat(p, st, state ?? 'S')}; echo ${p} > ${d}/child_pid`)
    .replace(/LISTENER\(([\d ]*)\)/g, (_, p) => `printf '%s\\n' ${p} > ${d}/listener`)
    .replace(/OLDGONE/g, `rm -rf ${d}/proc/4242`)
    .replaceAll('$D', d);
  // the quota server; with o.onRequest it first runs that fixture edit (e.g. a respawn while answering)
  let hits = 0;   // requests that reached the quota route: each is a real request the proxy answered
  const server = createServer((req, res) => {
    hits++;
    // the fixture edit is finished BEFORE the answer is sent (an unawaited edit raced the reply under
    // a loaded parallel suite: CI 2026-11-16, the respawn landed after the script had re-read the record)
    const edited = o.onRequest ? new Promise(r => spawn('sh', ['-c', expand(o.onRequest)]).on('exit', r)) : Promise.resolve();
    edited.then(() => setTimeout(() => { res.writeHead(o.quota ?? 200); res.end(o.body ?? '{}'); }, o.delayMs ?? 0));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = /** @type {any} */ (server.address()).port;
  try {
    const setup = spawn('sh', ['-c', expand(o.before ?? 'NEWCHILD(4242,100); LISTENER(4242)')]);
    await new Promise(r => setup.on('exit', r));
    return await new Promise(resolve => {
      const child = spawn(BUSYBOX ?? 'sh', BUSYBOX ? ['sh', '-s'] : ['-s'], {
        env: {
          PATH: process.env.PATH ?? '', HOME: d, WAIT: o.idle === 'false' ? '2' : '20', TC_IDLE_CMD: o.idle ?? 'true',
          TC_RESTART_CMD: expand(o.restart), TC_CHILD_FILE: `${d}/${o.childFile ?? 'child_pid'}`, TC_PROC: `${d}/proc`,
          TC_LISTENER_CMD: o.listenerCmd ? expand(o.listenerCmd) : `cat ${d}/listener`, TC_QUOTA_URL: `http://127.0.0.1:${port}/teamclaude/quota`,
          TC_VERIFY_WAIT: o.verifyWait ?? '3', TC_STEP: '1', ...(o.phase ? { PHASE: o.phase } : {}),
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let out = '', err = '';
      child.stdout.on('data', c => { out += c; });
      child.stderr.on('data', c => { err += c; });
      child.on('exit', code => resolve({ code, out, err, dir: d, hits }));
      child.stdin.end(remote);
    });
  } finally {
    server.close();
    server.closeAllConnections?.();
    // wait for the chmod itself, not a fixed 50 ms: a slow chmod left a 000 directory for rmSync
    await new Promise(r => spawn('chmod', ['-R', 'u+rwx', d]).on('exit', r));
    rmSync(d, { recursive: true, force: true });
  }
}

// Row 6ff2d7bb (CI 11-23 node 24, 11-24 node 20): under load the loop's last pass reached the lookup
// with 0 s left, which fails at once, and the reason named "listener lookup failed" over the [4242]
// every earlier pass had seen. Deterministic here: the lookup answers once, then always fails.
export const ONCE_THEN_FAIL = 'if [ -e $D/looked ]; then exit 1; fi; touch $D/looked; cat $D/listener';
