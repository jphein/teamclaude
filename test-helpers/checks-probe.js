// The proxy-probe kit of the CHECK tests: a canned per-host probe for proxy-wrapper.sh (pw), and a HOME with a
// wrapper and env.sh run through the real proxy-probe.sh against a local server (home, withServer, probe). Used by
// test/checks.test.js, test/checks-install.test.js and test/checks-install-rollback.test.js (row 52cff50c split).
import { spawnSync, execFile } from 'node:child_process';
import { writeFileSync, readFileSync, chmodSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { hostname } from 'node:os';
import { createHash } from 'node:crypto';
import { ROOT, C, dir, fresh, run } from './checks-harness.js';

export const SELF = spawnSync('hostname', ['-s'], { encoding: 'utf8' }).stdout.trim() || hostname();
export function pw(results) { // host -> probe line ('' = unreachable)
  const d = fresh(); const p = join(d, 'probe');
  writeFileSync(p, `#!/bin/sh\ncase "$1" in\n${Object.entries(results).map(([h, l]) => `  ${h}) ${l ? `echo '${l}'` : 'exit 255'} ;;`).join('\n')}\nesac\n`);
  chmodSync(p, 0o755);
  return run('proxy-wrapper.sh', { CHECK_HOSTS: Object.keys(results).join(' '), CHECK_PROBE: p });
}
export const OK = 'proxy=200 wrapper=refuses claude=0 direct=0';

export async function withServer(code, fn) {
  const srv = createServer((req, res) => { res.statusCode = code; res.end('{}'); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try { return await fn(srv.address().port); } finally { await new Promise((r) => srv.close(r)); }
}
export function home(wrapperSrc, envsh) {
  const h = fresh();
  mkdirSync(join(h, '.local', 'bin'), { recursive: true });
  writeFileSync(join(h, '.local', 'bin', 'claude'), '#!/bin/sh\nexit 0\n'); chmodSync(join(h, '.local', 'bin', 'claude'), 0o755);
  if (wrapperSrc) { mkdirSync(join(h, '.cargo', 'bin'), { recursive: true }); writeFileSync(join(h, '.cargo', 'bin', 'claude'), wrapperSrc); chmodSync(join(h, '.cargo', 'bin', 'claude'), 0o755); }
  if (envsh != null) { mkdirSync(join(h, '.config', 'claude-code'), { recursive: true }); writeFileSync(join(h, '.config', 'claude-code', 'env.sh'), envsh); }
  return h;
}
// async: a spawnSync would block this process's event loop, and the test server could never answer
export const sha = (text) => createHash('sha256').update(text).digest('hex');
const EMPTY_PROC = (() => { const d = join(dir, 'empty-proc'); mkdirSync(d, { recursive: true }); return d; })();
export const probe = (h, port, extra = {}, opts = {}) => new Promise((resolve, reject) => {
  execFile('bash', [join(C, 'proxy-probe.sh'), sha(NEW_WRAPPER)], { ...opts, env: { PATH: process.env.PATH, HOME: h, CHECK_PROXY_PORT: String(port), CHECK_PROC: EMPTY_PROC, CHECK_SS: '/bin/true', ...extra }, encoding: 'utf8', timeout: 60_000 },
    (err, stdout) => (err && err.code !== 0 ? reject(err) : resolve(stdout.trim())));
});
export const NEW_WRAPPER = readFileSync(join(ROOT, 'scripts', 'claude-wrapper.sh'), 'utf8');
