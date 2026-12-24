// Request-log helpers shared by the tests that read a log the proxy writes (Flow 26aca015).
//
// The request log is finished asynchronously after the client has its response, so a test that sleeps a fixed time
// and then reads the log races a loaded runner. slowRequestLogs() makes that race exact: every request log opened
// while it is on is held, as on a slow disk.
import assert from 'node:assert/strict';
import fs, { readdirSync, readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';

// Holds every request log (*.log) opened while it is on: its first write waits delayMs, and the writes after it
// queue behind that one. With { open: true } the file's open waits delayMs too, so not even the empty file is there
// yet. Test-only: fs.createWriteStream is wrapped, and syncBuiltinESMExports() carries the wrapper to every named
// import of it (src/server.js's among them). Returns the restore.
export function slowRequestLogs(delayMs, { open = false } = {}) {
  const orig = fs.createWriteStream;
  fs.createWriteStream = function (path, opts) {
    const ws = orig.call(this, path, opts);
    if (!String(path).endsWith('.log')) return ws;
    // a Writable reads _construct on the next tick, so replacing it here, at once, holds the open
    if (open && ws._construct) { const c = ws._construct; ws._construct = (cb) => setTimeout(() => c.call(ws, cb), delayMs); }
    let first = true;
    const hold = (fn) => (...a) => {
      if (!first) return fn.apply(ws, a);
      first = false; setTimeout(() => fn.apply(ws, a), delayMs);
    };
    ws._write = hold(ws._write);
    if (ws._writev) ws._writev = hold(ws._writev);
    return ws;
  };
  syncBuiltinESMExports();
  return () => { fs.createWriteStream = orig; syncBuiltinESMExports(); };
}

const logIn = (dir) => { try { return readdirSync(dir).find(f => f.endsWith('.log')); } catch (e) { if (e.code === 'ENOENT') return undefined; throw e; } };

// Read the single log file the proxy wrote for one request, polling (every 25 ms, up to timeoutMs) until the response
// section is there and the file has stopped growing, never after a fixed sleep (CI node 20 read an empty file once,
// PR #22; Flow 26aca015). strict: past the deadline, fail naming what was missing, instead of handing back whatever
// is there. A dir that is not there yet counts as no log file yet.
export async function settledLog(dir, timeoutMs = 5000, { strict = false } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = -1;
  for (;;) {
    const file = logIn(dir);
    const content = file ? readFileSync(join(dir, file), 'utf8') : '';
    if (content.includes('=== RESPONSE') && content.length === last) return content;
    last = content.length;
    if (Date.now() > deadline) {
      if (strict) {
        assert.fail(`the request log did not settle within ${timeoutMs} ms: ${file
          ? `${content.length} bytes, ${content.includes('=== RESPONSE') ? 'still growing' : 'no RESPONSE section yet'}`
          : 'no log file yet'}`);
      }
      return readOnlyLog(dir);
    }
    await new Promise(r => setTimeout(r, 25));
  }
}

export function readOnlyLog(dir) {
  const file = logIn(dir);
  assert.ok(file, 'a log file was written');
  return readFileSync(join(dir, file), 'utf8');
}
