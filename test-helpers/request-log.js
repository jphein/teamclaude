// Request-log helpers shared by the tests that read a log the proxy writes (Flow 26aca015).
//
// The request log is finished asynchronously after the client has its response, so a test that sleeps a fixed time
// and then reads the log races a loaded runner. slowRequestLogs() makes that race exact: every request log opened
// while it is on is held, as on a slow disk.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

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
