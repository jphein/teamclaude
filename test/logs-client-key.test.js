import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { tmpDir } from '../test-helpers/tmp.js';

// Flow aa3b789d: /teamclaude/logs is the service's whole log, every client's sign-ins and requests by name. A client
// key (proxy.clientKeys) is a tenant: it must not read the other tenants' lines. The operator (the shared proxy.apiKey,
// or the key-less loopback caller when no key is configured) still reads all of it.

const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const LINES = ['[TeamClaude] client "lane-a" signed in', '[TeamClaude] client "lane-b" signed in'];

async function setup() {
  const dir = await tmpDir('tc-logs-');
  const path = join(dir, 'tc.log');
  await writeFile(path, `${LINES.join('\n')}\n`);
  const am = new AccountManager([{ name: 'a', type: 'apikey', apiKey: 'k1' }], 0.98);
  const server = createProxyServer(am, {
    proxy: { apiKey: 'operator-key', clientKeys: [{ name: 'lane-a', key: 'lane-a-key' }, { name: 'lane-b', key: 'lane-b-key' }] },
    upstream: 'http://127.0.0.1:9',
    service: { logs: { file: path } },
  });
  const port = await listen(server);
  return { port, close: async () => { server.close(); await rm(dir, { recursive: true, force: true }); } };
}

/** The first `want` bytes of a log stream (or its whole body when it is not one), then the stream is dropped. */
async function read(port, key, url = '/teamclaude/logs', want = LINES.join('').length) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 3000);
  try {
    const res = await fetch(`http://127.0.0.1:${port}${url}`, { headers: key ? { 'x-api-key': key } : {}, signal: ctl.signal });
    let text = '';
    if (/event-stream/.test(res.headers.get('content-type') || '')) {
      const reader = res.body.getReader();
      try {
        while (!LINES.every((l) => text.includes(JSON.stringify(l))) && text.length < want * 4) {
          const { value, done } = await reader.read();
          if (done) break;
          text += new TextDecoder().decode(value);
        }
      } catch { /* aborted: what was read is the answer */ }
    } else {
      text = await res.text();
    }
    return { status: res.status, text };
  } finally { clearTimeout(timer); ctl.abort(); }
}

test('a client key is refused the service log (403), and reads none of it', async () => {
  const t = await setup();
  try {
    const r = await read(t.port, 'lane-a-key');
    assert.equal(r.status, 403, r.text.slice(0, 200));
    assert.match(r.text, /client key/);
    for (const l of LINES) assert.ok(!r.text.includes('signed in'), `a log line reached a client key: ${l}`);
  } finally { await t.close(); }
});

test('the alias spelling is refused to a client key too', async () => {
  const t = await setup();
  try {
    const r = await read(t.port, 'lane-b-key', '/teamrouter/logs');
    assert.notEqual(r.status, 200);
    assert.ok(!r.text.includes('signed in'));
  } finally { await t.close(); }
});

test('the operator key still reads every line', async () => {
  const t = await setup();
  try {
    const r = await read(t.port, 'operator-key');
    assert.equal(r.status, 200);
    for (const l of LINES) assert.ok(r.text.includes(JSON.stringify(l)), `missing: ${l}`);
  } finally { await t.close(); }
});

test('status tells a client key the log is refused, so the page need not ask', async () => {
  const t = await setup();
  try {
    const st = await fetch(`http://127.0.0.1:${t.port}/teamclaude/status`, { headers: { 'x-api-key': 'lane-a-key' } }).then((r) => r.json());
    assert.ok(st.caller.refused.includes('/teamclaude/logs'), JSON.stringify(st.caller));
    const op = await fetch(`http://127.0.0.1:${t.port}/teamclaude/status`, { headers: { 'x-api-key': 'operator-key' } }).then((r) => r.json());
    assert.deepEqual(op.caller.refused, []);
  } finally { await t.close(); }
});
