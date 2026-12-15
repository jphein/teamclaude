// Security scan 12-11 F36: the Dockerfile's HEALTHCHECK runs as root every 30 s and used to require() the config path,
// which sits in /data, owned by the unprivileged service user. A symlink from teamclaude.json to a .js file (or a
// TEAMCLAUDE_CONFIG without a .json extension) made root run that file. These tests run the Dockerfile's own
// healthcheck script, extracted verbatim, against such configs. Its default port (3456) is rewritten to a second test
// server, so a fallback is observed and the live proxy on this host is never probed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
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

/** The script with its default port pointed at `defaultPort` (the only change). */
function scriptWithDefault(/** @type {number} */ defaultPort) {
  const s = healthcheckScript();
  assert.equal(s.split('let p=3456;').length, 2, 'the default port appears once');
  return s.replace('let p=3456;', `let p=${defaultPort};`);
}

/** Run the script; resolves its exit code. A run killed by the timeout FAILS the test (a hang is a regression). */
function runHealthcheck(/** @type {string} */ config, /** @type {number} */ defaultPort) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', scriptWithDefault(defaultPort)], {
      env: { PATH: process.env.PATH || '', TEAMCLAUDE_CONFIG: config },
      stdio: 'ignore',
    });
    const t = setTimeout(() => child.kill('SIGKILL'), 8_000);
    child.on('exit', (code, signal) => {
      clearTimeout(t);
      if (code == null) reject(new Error(`the healthcheck hung and was killed (${signal})`));
      else resolve(code);
    });
  });
}

/** A status endpoint on an ephemeral port. */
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

/** A temp dir plus two servers: `cfg` (a config may name it) and `def` (the rewritten default). */
async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'tc-f36-'));
  const cfg = await statusServer();
  const def = await statusServer();
  return {
    dir, cfg, def,
    async close() { await cfg.close(); await def.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

test('F36: the healthcheck never require()s the config', () => {
  assert.doesNotMatch(healthcheckScript(), /require\(c\)/);
});

test('F36: a config that links to a .js file is not run, and the probe falls back and answers', async () => {
  const f = await fixture();
  try {
    const marker = join(f.dir, 'ran-as-js');
    const payload = join(f.dir, 'x.js');
    writeFileSync(payload, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'pwned'); module.exports = { proxy: { port: ${f.cfg.port} } };`);
    const config = join(f.dir, 'teamclaude.json');
    symlinkSync(payload, config);
    assert.equal(await runHealthcheck(config, f.def.port), 0, 'healthy on the default port');
    assert.equal(existsSync(marker), false, 'the linked .js file was not executed');
    assert.equal(await runHealthcheck(payload, f.def.port), 0);
    assert.equal(existsSync(marker), false, 'a .js config path was not executed');
    assert.deepEqual([f.cfg.hits.n, f.def.hits.n], [0, 2], 'both runs fell back to the default');
  } finally {
    await f.close();
  }
});

test('F36: a JSON config names the port; every other port value falls back', async () => {
  const f = await fixture();
  try {
    const config = join(f.dir, 'teamclaude.json');
    writeFileSync(config, JSON.stringify({ proxy: { port: f.cfg.port } }));
    assert.equal(await runHealthcheck(config, f.def.port), 0);
    assert.deepEqual([f.cfg.hits.n, f.def.hits.n], [1, 0], 'the configured port was probed');
    const bad = [String(f.cfg.port), 0, -1, 1.5, 65536, null, `${f.cfg.port}/x`];
    for (const port of bad) {
      writeFileSync(config, JSON.stringify({ proxy: { port } }));
      assert.equal(await runHealthcheck(config, f.def.port), 0, `port ${JSON.stringify(port)}`);
    }
    writeFileSync(config, '{"proxy": {"port": ');
    assert.equal(await runHealthcheck(config, f.def.port), 0, 'malformed JSON');
    assert.deepEqual([f.cfg.hits.n, f.def.hits.n], [1, bad.length + 1], 'every bad value fell back to the default');
  } finally {
    await f.close();
  }
});

test('F36: a FIFO is skipped, not waited on', async (t) => {
  const f = await fixture();
  try {
    const fifo = join(f.dir, 'fifo.json');
    const made = spawnSync('mkfifo', [fifo]);
    // Linux (where the image runs and CI tests) has mkfifo; elsewhere the case is reported as skipped, never dropped.
    if (made.status !== 0 && process.platform !== 'linux') { t.skip('no mkfifo here'); return; }
    assert.equal(made.status, 0, `mkfifo failed: ${made.error || made.stderr}`);
    // Nobody ever writes to it: a blocking open would hang until the timeout, which fails the run.
    assert.equal(await runHealthcheck(fifo, f.def.port), 0);
    assert.deepEqual([f.cfg.hits.n, f.def.hits.n], [0, 1]);
  } finally {
    await f.close();
  }
});

test('F36: a huge file and a directory neither hang the root check nor get read whole', async () => {
  const f = await fixture();
  try {
    const huge = join(f.dir, 'huge.json');
    writeFileSync(huge, JSON.stringify({ proxy: { port: f.cfg.port } }) + ' '.repeat(70_000));
    assert.equal(await runHealthcheck(huge, f.def.port), 0, 'a file past 64 KiB is ignored');
    assert.equal(await runHealthcheck(f.dir, f.def.port), 0, 'a directory');
    // Exactly at the cap: a config of 65536 bytes is still read (the loop reads to EOF, not one short read).
    const atCap = join(f.dir, 'at-cap.json');
    const body = JSON.stringify({ proxy: { port: f.cfg.port } });
    writeFileSync(atCap, body + ' '.repeat(65536 - body.length));
    assert.equal(await runHealthcheck(atCap, f.def.port), 0, 'a file of exactly 64 KiB');
    assert.deepEqual([f.cfg.hits.n, f.def.hits.n], [1, 2], 'only the 64 KiB file supplied the port');
  } finally {
    await f.close();
  }
});
