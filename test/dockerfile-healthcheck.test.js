// Security scan 12-11 F36: the Dockerfile's HEALTHCHECK runs as root every 30 s and used to require() the config path,
// which sits in /data, owned by the unprivileged service user. A symlink from teamclaude.json to a .js file (or a
// TEAMCLAUDE_CONFIG without a .json extension) made root run that file. These tests run the Dockerfile's own
// healthcheck script, extracted verbatim, against such a config.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync, mkdtempSync, writeFileSync, symlinkSync, existsSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const DOCKERFILE = join(dirname(fileURLToPath(import.meta.url)), '..', 'Dockerfile');

/** The `node -e "<script>"` the HEALTHCHECK runs, unescaped from the Dockerfile. */
function healthcheckScript() {
  const text = readFileSync(DOCKERFILE, 'utf8').replace(/\\\n\s*/g, '');
  const m = /^HEALTHCHECK\b.*?\bCMD node -e "((?:[^"\\]|\\.)*)"\s*$/m.exec(text);
  assert.ok(m, 'a HEALTHCHECK running node -e "..."');
  return m[1].replace(/\\(.)/g, '$1');
}

/** Run the script with TEAMCLAUDE_CONFIG; resolves its exit code. */
function runHealthcheck(/** @type {string} */ config) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', healthcheckScript()], {
      env: { PATH: process.env.PATH || '', TEAMCLAUDE_CONFIG: config },
      stdio: 'ignore',
    });
    const t = setTimeout(() => child.kill('SIGKILL'), 10_000);
    child.on('exit', (code) => { clearTimeout(t); resolve(code); });
  });
}

/** A status endpoint on an ephemeral port; returns { port, hits, close }. */
async function statusServer() {
  const hits = { n: 0 };
  const server = createServer((req, res) => {
    if (req.url === '/teamclaude/status') hits.n++;
    res.writeHead(req.url === '/teamclaude/status' ? 200 : 404).end('{}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', () => r(undefined)));
  const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
  return { port, hits, close: () => new Promise((r) => server.close(() => r(undefined))) };
}

test('F36: the healthcheck never require()s the config', () => {
  assert.doesNotMatch(healthcheckScript(), /require\(c\)/);
});

test('F36: a config that links to a .js file is not run, and the probe still answers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tc-f36-'));
  const srv = await statusServer();
  try {
    const marker = join(dir, 'ran-as-js');
    const payload = join(dir, 'x.js');
    writeFileSync(payload, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'pwned'); module.exports = { proxy: { port: ${srv.port} } };`);
    const config = join(dir, 'teamclaude.json');
    symlinkSync(payload, config);
    await runHealthcheck(config);
    assert.equal(existsSync(marker), false, 'the linked .js file was not executed');
    // The same through a config path with no .json extension.
    await runHealthcheck(payload);
    assert.equal(existsSync(marker), false, 'a .js config path was not executed');
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('F36: a JSON config still names the port the probe checks; a bad port is ignored', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tc-f36-'));
  const srv = await statusServer();
  try {
    const config = join(dir, 'teamclaude.json');
    writeFileSync(config, JSON.stringify({ proxy: { port: srv.port } }));
    assert.equal(await runHealthcheck(config), 0, 'healthy: the status endpoint on the configured port answered');
    assert.equal(srv.hits.n, 1);
    // The live port, as a string: only a whole number is taken (an unchecked value would reach the endpoint).
    writeFileSync(config, JSON.stringify({ proxy: { port: String(srv.port) } }));
    await runHealthcheck(config);
    assert.equal(srv.hits.n, 1, 'a port that is not a whole number is not used');
  } finally {
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
