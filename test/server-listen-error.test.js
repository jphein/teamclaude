import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpDir } from '../test-helpers/tmp.js';

const cliPath = fileURLToPath(new URL('../src/index.js', import.meta.url));

// Occupy the port on the exact address the spawned server binds (127.0.0.1).
// A bare listen(0) binds the [::] dual-stack wildcard instead, and on macOS a
// specific-address bind succeeds alongside a wildcard held by another socket —
// the port would not actually be "in use" for the child there.
function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function close(server) {
  return new Promise(resolve => server.close(resolve));
}

function runServer(configPath, extraEnv = {}) {
  const child = spawn(process.execPath, [cliPath, 'server'], {
    env: { ...process.env, JOURNAL_STREAM: undefined, TEAMCLAUDE_CONFIG: configPath, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });

  return new Promise((resolve, reject) => {
    // A watchdog against a child that never exits, not a bound on how fast it
    // does: startup on a loaded machine is nowhere near the runner's timeout,
    // and this must not be either.
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('server did not exit after listen error'));
    }, 60_000);

    child.on('error', err => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('exit', code => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

test('server exits cleanly when configured port is already in use', async () => {
  const occupied = http.createServer((_req, res) => res.end('ok'));
  const port = await listen(occupied);
  const dir = await tmpDir('teamclaude-');
  const configPath = join(dir, 'config.json');
  await writeFile(configPath, JSON.stringify({
    proxy: { port, apiKey: 'tc-test' },
    upstream: 'https://api.anthropic.com',
    switchThreshold: 0.98,
    accounts: [{ name: 'api-test', type: 'apikey', apiKey: 'sk-ant-test' }],
  }));

  try {
    const result = await runServer(configPath);
    assert.equal(result.code, 1);
    assert.match(result.stderr, new RegExp(`Port ${port} is already in use`));
    assert.match(result.stderr, /teamclaude status/);
    assert.doesNotMatch(result.stderr, /Unhandled 'error' event/);
    // Written to a pipe, as a supervisor's log file is: every line of ours is dated.
    const ours = (r) => `${r.stdout}\n${r.stderr}`.split('\n').filter(l => l.includes('[TeamClaude]'));
    assert.ok(ours(result).length > 0, 'the server printed no line of its own');
    for (const l of ours(result)) assert.match(l, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z \[TeamClaude\] /);
    // The journal dates its lines itself.
    const journal = await runServer(configPath, { JOURNAL_STREAM: '8:123' });
    assert.ok(ours(journal).length > 0);
    for (const l of ours(journal)) assert.match(l, /^\[TeamClaude\] /);
  } finally {
    await close(occupied);
  }
});
