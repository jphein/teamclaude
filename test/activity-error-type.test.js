import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer, forwardRequest } from '../src/server.js';
import { providerForPath } from '../src/provider.js';
import { createRequestLedger } from '../src/request-ledger.js';
import { upstreamErrorType, statusLabel, plainErrorType, isJsonContentType, ERROR_TYPE_MAX } from '../src/error-type.js';

// W3e (upstream ec8c975, #672): a request line that ends in a bare 404 does not
// say why. For a non-2xx JSON answer the line now names the upstream's
// `error.type` after the status, `(404 not_found_error, 0.3s)`, and nothing
// else from the body: the body can quote the conversation. The fork keeps only
// a plain [a-z_] word (no details.error_code, no digits, no ids). Only what
// the proxy LOGS changes: the client's status, headers and bytes do not.

const json = (/** @type {unknown} */ v) => Buffer.from(JSON.stringify(v));

test('the type is error.type, a plain [a-z_] word, cut to 32', () => {
  assert.equal(upstreamErrorType(json({ type: 'error', error: { type: 'not_found_error', message: 'model: claude-fable' } })), 'not_found_error');
  assert.equal(upstreamErrorType(json({ type: 'error', error: { type: 'rate_limit_error', message: 'x' } })), 'rate_limit_error');
  assert.equal(upstreamErrorType(json({ type: 'error', error: { type: 'overloaded_error' } })), 'overloaded_error');
  assert.equal(upstreamErrorType(json({ error: { type: 'a'.repeat(100) } })), 'a'.repeat(ERROR_TYPE_MAX));
  // The fork takes error.type only: a details.error_code is never the name.
  assert.equal(upstreamErrorType(json({ error: { type: 'not_found_error', details: { error_code: 'thread_not_found' } } })), 'not_found_error');
  assert.equal(upstreamErrorType(json({ error: { details: { error_code: 'thread_not_found' } } })), null);
});

test('no plain type, no label: not JSON, no error object, prose, digits, quotes, spaces, control characters', () => {
  for (const b of [null, undefined, Buffer.alloc(0), Buffer.from('<html>502 Bad Gateway</html>'), json({ detail: 'x' }), json({ error: 'text' }),
    json([]), json({ error: [] }), json({ error: null }), json(null), json('error')]) {
    assert.equal(upstreamErrorType(/** @type {any} */ (b)), null);
  }
  for (const t of ['Please summarise my private notes', 'not found', 'bad\ntype', '\x1b[2Jerror', 'error"', "error'", 'req_011CXabc123', 'Not_Found',
    'not-found', 'not.found', 'tab\there', '', 7, null, {}, ['not_found_error']]) {
    assert.equal(upstreamErrorType(json({ error: { type: t } })), null, `type ${JSON.stringify(t)}`);
    assert.equal(plainErrorType(t), null);
  }
  // A Uint8Array view into a larger buffer reads only its own bytes.
  const whole = Buffer.from('XXXX' + JSON.stringify({ error: { type: 'api_error' } }) + 'YYYY');
  assert.equal(upstreamErrorType(new Uint8Array(whole.buffer, whole.byteOffset + 4, whole.length - 8)), 'api_error');
});

test('the status label adds a type only when it is a plain word, checked again', () => {
  assert.equal(statusLabel(404, 'not_found_error'), '404 not_found_error');
  assert.equal(statusLabel(200, null), '200');
  assert.equal(statusLabel(404, undefined), '404');
  assert.equal(statusLabel(400, 'messages.0: my diary'), '400');
  assert.equal(statusLabel(400, 'two words'), '400');
  assert.equal(statusLabel(400, '"quoted"'), '400');
});

test('JSON content types', () => {
  for (const ct of ['application/json', 'application/json; charset=utf-8', 'Application/JSON', 'application/problem+json']) assert.equal(isJsonContentType(ct), true, ct);
  for (const ct of ['text/plain', 'text/html', 'application/jsonp', 'text/event-stream', '', undefined, null]) assert.equal(isJsonContentType(ct), false, String(ct));
});

test('the activity line in index.js shows the label, not the bare status', () => {
  const src = fs.readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  assert.match(src, /writeActivity\(`[^`]*\(\$\{statusLabel\(info\.status, info\.errorType\)\}, \$\{dur\}s\)`\)/);
  assert.doesNotMatch(src, /\(\$\{info\.status\}, \$\{dur\}s\)/);
});

const listen = (/** @type {http.Server} */ s) => new Promise(r => s.listen(0, '127.0.0.1', () => r(/** @type {any} */ (s.address()).port)));
const HOP = new Set(['date', 'connection', 'keep-alive', 'transfer-encoding']);
// The proxy's own per-request id differs on every request: compared by presence, not value.
const PER_REQUEST = 'x-teamclaude-request-id';

/**
 * One request through the proxy to an upstream that answers with exactly `status`, `headers` and `raw` bytes.
 * Returns what the client got (status, headers, raw bytes), the hook's end info and the ledger rows.
 * @param {number} status @param {Record<string, string>} headers @param {Buffer} raw
 */
async function through(status, headers, raw) {
  const upstream = http.createServer((req, res) => { req.resume(); req.on('end', () => { res.writeHead(status, headers); res.end(raw); }); });
  const upstreamPort = await listen(upstream);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-w3e-'));
  const ledger = createRequestLedger({ dir });
  const am = new AccountManager([{ name: 'a', type: 'apikey', apiKey: 'k-a' }], 0.98);
  /** @type {any[]} */
  const ends = [];
  const hooks = { onRequestEnd: (/** @type {any} */ _id, /** @type {any} */ info) => ends.push(info) };
  const proxy = createProxyServer(am, { proxy: {}, upstream: `http://127.0.0.1:${upstreamPort}` }, hooks, null, null, null, { requestLedger: ledger });
  const port = await listen(proxy);
  try {
    const got = await new Promise((resolve, reject) => {
      const rq = http.request({ host: '127.0.0.1', port, path: '/v1/messages', method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => {
        /** @type {Buffer[]} */ const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, raw: Buffer.concat(chunks) }));
      });
      rq.on('error', reject);
      rq.end(JSON.stringify({ model: 'claude-opus-5-5', messages: [] }));
    });
    await new Promise(r => setTimeout(r, 60));
    ledger.close();
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.jsonl'));
    const rows = files.flatMap(f => fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)));
    return { ...got, info: ends.at(-1), rows };
  } finally {
    proxy.close();
    upstream.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** The headers as the client sees them, without the per-connection ones. @param {Record<string, unknown>} h */
const stable = (h) => Object.fromEntries(Object.entries(h).filter(([k]) => !HOP.has(k)).map(([k, v]) => [k, k === PER_REQUEST ? typeof v : v]).sort(([a], [b]) => a.localeCompare(b)));

test('a 404 not_found_error is named on the hook and the ledger, and the client gets the same status, headers and bytes', async () => {
  // Non-canonical JSON (spacing, a unicode escape, a trailing newline): any re-serialization would show.
  const raw = Buffer.from('{ "type":"error",  "error":{"type":"not_found_error","message":"model: claude-fable \\u00e9"} }\n');
  const headers = { 'content-type': 'application/json; charset=utf-8', 'x-upstream-marker': 'm-1', 'request-id': 'req_abc' };
  const named = await through(404, headers, raw);
  assert.equal(named.info.status, 404);
  assert.equal(named.info.errorType, 'not_found_error');
  assert.equal(named.status, 404);
  assert.ok(named.raw.equals(raw), 'the client gets the upstream bytes, byte for byte');
  for (const [k, v] of Object.entries(headers)) assert.equal(named.headers[k], v, `header ${k}`);
  assert.equal(named.headers['content-length'] ?? String(raw.length), String(raw.length));
  // Control: the same answer, same length, whose type is not a plain word, so nothing is named. The client's
  // headers are identical between the two: naming the type adds, drops or changes no header.
  const rawControl = Buffer.from(raw.toString('utf8').replace('not_found_error', 'Not_Found_Error'));
  assert.equal(rawControl.length, raw.length);
  const control = await through(404, headers, rawControl);
  assert.equal(control.info.errorType, null);
  assert.ok(control.raw.equals(rawControl));
  assert.deepEqual(stable(named.headers), stable(control.headers));
  // The ledger row names the type on the error row and nowhere else; the control row has no field.
  assert.equal(named.rows.length, 1);
  assert.equal(named.rows[0].error_type, 'not_found_error');
  assert.equal('error_type' in control.rows[0], false);
});

for (const [code, type] of /** @type {const} */ ([[400, 'invalid_request_error'], [413, 'request_too_large'], [529, 'overloaded_error']])) {
  test(`a ${code} names ${type}`, async () => {
    const { info, rows } = await through(code, { 'content-type': 'application/json', 'x-should-retry': 'false' }, json({ type: 'error', error: { type, message: 'm' } }));
    assert.equal(info.status, code);
    assert.equal(info.errorType, type);
    assert.equal(rows[0].error_type, type);
  });
}

test('a non-JSON, empty or mislabelled error, and a 2xx, leave the line and the row as they were', async () => {
  const html = await through(502, { 'content-type': 'text/html' }, Buffer.from('<html>Bad Gateway</html>'));
  assert.equal(html.info.status, 502);
  assert.equal(html.info.errorType, null);
  assert.equal('error_type' in html.rows[0], false);
  const empty = await through(404, { 'content-type': 'application/json' }, Buffer.alloc(0));
  assert.equal(empty.info.errorType, null);
  const mislabelled = await through(404, { 'content-type': 'text/plain' }, json({ error: { type: 'not_found_error' } }));
  assert.equal(mislabelled.info.errorType, null);
  const ok = await through(200, { 'content-type': 'application/json' }, json({ type: 'message', error: { type: 'not_found_error' }, usage: { input_tokens: 1 } }));
  assert.equal(ok.info.status, 200);
  assert.equal(ok.info.errorType, null);
  assert.equal('error_type' in ok.rows[0], false);
});

test('a body past the inspection limit is relayed whole and not named', async () => {
  const raw = json({ error: { type: 'not_found_error' }, pad: 'x'.repeat(70 * 1024) });
  const { info, raw: got } = await through(404, { 'content-type': 'application/json' }, raw);
  assert.equal(info.errorType, null);
  assert.ok(got.equals(raw));
});

test('the conversation text in an error body reaches neither the hook nor the ledger', async () => {
  const secret = 'MY-PRIVATE-DIARY-ENTRY';
  const { info, rows } = await through(400, { 'content-type': 'application/json' }, json({ type: 'error', error: { type: 'invalid_request_error', message: `messages.0: ${secret}` } }));
  assert.equal(info.errorType, 'invalid_request_error');
  assert.doesNotMatch(JSON.stringify(info), new RegExp(secret));
  assert.doesNotMatch(JSON.stringify(rows), new RegExp(secret));
  // A type that is prose is dropped whole, not cleaned up.
  const prose = await through(400, { 'content-type': 'application/json' }, json({ error: { type: `quote ${secret}` } }));
  assert.equal(prose.info.errorType, null);
  assert.doesNotMatch(JSON.stringify(prose.rows), new RegExp(secret));
});

test('the ledger checks the type again: a caller cannot write body text through errorType', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-w3e-l-'));
  try {
    const l = createRequestLedger({ dir, now: () => new Date('2026-12-16T18:00:00.000Z') });
    l.record({ seat: 's', method: 'POST', path: '/v1/messages', status: 404, ms: 1, errorType: 'not_found_error' });
    l.record({ seat: 's', method: 'POST', path: '/v1/messages', status: 400, ms: 1, errorType: 'messages.0: my diary' });
    l.record({ seat: 's', method: 'POST', path: '/v1/messages', status: 200, ms: 1, errorType: 'not_found_error' });
    l.record({ seat: 's', method: 'POST', path: '/v1/messages', status: 404, ms: 1 });
    l.close();
    const rows = fs.readFileSync(path.join(dir, 'requests-2026-12-16.jsonl'), 'utf8').split('\n').filter(Boolean).map(r => JSON.parse(r));
    assert.deepEqual(rows.map(r => r.error_type), ['not_found_error', undefined, undefined, undefined]);
    assert.equal(rows.some(r => JSON.stringify(r).includes('diary')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── xreview r1 (gpt-6.1-sol, PR 194) ─────────────────────────────────────────

test('r1 #4: a type with a trailing line terminator (\\n, \\r, U+2028, U+2029) is null, never cleaned up', () => {
  for (const t of ['api_error\n', 'api_error\r', 'api_error\r\n', 'api_error ', 'api_error ', '\napi_error', 'api_\nerror']) {
    assert.equal(plainErrorType(t), null, JSON.stringify(t));
    assert.equal(upstreamErrorType(json({ error: { type: t } })), null, JSON.stringify(t));
    assert.equal(statusLabel(500, t), '500', JSON.stringify(t));
  }
});

/**
 * forwardRequest itself, with a ctx whose errorType is already set (as an earlier attempt of the same request
 * would leave it), against an upstream that answers `status`, `headers`, `raw`. Returns the ctx's errorType after.
 * @param {number} status @param {Record<string, string>} headers @param {Buffer|string[]} raw  an array is streamed, one write each
 */
async function forwardWithStaleType(status, headers, raw) {
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', async () => {
      res.writeHead(status, headers);
      if (Array.isArray(raw)) {
        for (const part of raw) { res.write(part); await new Promise(r => setTimeout(r, 2)); }
        res.end();
      } else res.end(raw);
    });
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager([{ name: 'a', type: 'apikey', apiKey: 'k-a' }], 0.98);
  const REQUEST_BODY = JSON.stringify({ model: 'claude-x-1', messages: [] });
  /** @type {any} */
  let seen;
  const host = http.createServer(async (req, res) => {
    const ctx = {
      account: null, status: null, tried: new Set(), reauthed: new Set(),
      model: 'claude-x-1', advisorModel: null, pinnedIndex: null,
      provider: providerForPath(req.url), holdBudgetMs: 0, sessionId: null, client: null,
      delivered: false, abandoned: false, onUsage: () => {}, stripHeaders: null, logLevel: 'off',
      errorType: 'stale_error',   // what an earlier attempt of this request named
    };
    try {
      await forwardRequest(req, res, Buffer.from(REQUEST_BODY), am, `http://127.0.0.1:${upstreamPort}`, 0, {}, 'req-r1', ctx, null, null, undefined);
    } finally {
      seen = ctx;
      if (!res.writableEnded) res.end();
    }
  });
  const hostPort = await listen(host);
  try {
    const res = await fetch(`http://127.0.0.1:${hostPort}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: REQUEST_BODY });
    await res.arrayBuffer();
    await new Promise(r => setTimeout(r, 20));
    return { errorType: seen?.errorType, status: seen?.status };
  } finally {
    host.close();
    upstream.close();
  }
}

test('r1 #1: forwardRequest clears an earlier attempt\'s type: a 2xx, a stream, a non-JSON error and an oversized error end with none', async () => {
  const cases = [
    ['2xx JSON', 200, { 'content-type': 'application/json' }, json({ type: 'message', error: { type: 'not_found_error' }, usage: { input_tokens: 1, output_tokens: 1 } })],
    ['streamed', 200, { 'content-type': 'text/event-stream' }, [
      `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'm', usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`,
      `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`]],
    ['non-JSON 502', 502, { 'content-type': 'text/html' }, Buffer.from('<html>Bad Gateway</html>')],
    ['oversized JSON 404', 404, { 'content-type': 'application/json' }, json({ error: { type: 'not_found_error' }, pad: 'x'.repeat(70 * 1024) })],
  ];
  for (const [what, status, headers, raw] of cases) {
    const got = await forwardWithStaleType(/** @type {number} */ (status), /** @type {any} */ (headers), /** @type {any} */ (raw));
    assert.equal(got.status, status, `${what}: status`);
    assert.equal(got.errorType, null, `${what}: the stale type is gone`);
  }
  // Control: the same path still names a fresh JSON error, replacing the stale one.
  const named = await forwardWithStaleType(404, { 'content-type': 'application/json' }, json({ error: { type: 'not_found_error' } }));
  assert.equal(named.errorType, 'not_found_error');
});

test('r1 #2: a family 403 relayed as it came (no other account, no fallback) names permission_error, and the client gets it unchanged', async () => {
  const MYTHOS = 'claude-mythos-5-1';
  const payload = { type: 'error', error: { type: 'permission_error', message: `This organization does not have access to model ${MYTHOS}` } };
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => { res.writeHead(403, { 'content-type': 'application/json' }); res.end(JSON.stringify(payload)); });
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager([{ name: 'a', type: 'oauth', accessToken: 't-a', refreshToken: 'r', expiresAt: Date.now() + 3600_000 }], 0.98);
  /** @type {any[]} */
  const ends = [];
  const logs = [];
  const orig = console.log;
  console.log = (/** @type {any[]} */ ...a) => { logs.push(a.join(' ')); };
  const proxy = createProxyServer(am, { proxy: {}, upstream: `http://127.0.0.1:${upstreamPort}` }, { onRequestEnd: (/** @type {any} */ _id, /** @type {any} */ info) => ends.push(info) });
  const port = await listen(proxy);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: MYTHOS, max_tokens: 5, messages: [{ role: 'user', content: 'hi' }] }),
    });
    const text = await res.text();
    assert.equal(res.status, 403);
    assert.equal(text, JSON.stringify(payload), 'the client gets upstream\'s own answer');
    assert.ok(logs.some((l) => /refused on "a" \(403\)/.test(l)), `the family-403 branch ran: ${logs.join(' | ')}`);
    await new Promise(r => setTimeout(r, 20));
    assert.equal(ends.at(-1)?.status, 403);
    assert.equal(ends.at(-1)?.errorType, 'permission_error');
  } finally {
    console.log = orig;
    proxy.close();
    upstream.close();
  }
});

// ── xreview r2 (gpt-6.1-sol, PR 194) ─────────────────────────────────────────

test('r2 #1: a scope-denied pooled request relayed on the client credential that ends in a JSON 404 names not_found_error, bytes unchanged', async () => {
  // The client-credential answer, non-canonical JSON so any re-serialization would show.
  const raw404 = Buffer.from('{"type":"error", "error":{"type":"not_found_error","message":"no such profile \\u00e9"}}\n');
  /** @type {string[]} */
  const seen = [];
  const upstream = http.createServer((req, res) => {
    req.resume();
    const token = (req.headers.authorization || '').replace(/^Bearer /, '');
    seen.push(token);
    if (token !== 'client-token') {
      // The pooled seat's scope refusal (as scope-403-client-credential.test.js).
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'permission_error', message: 'OAuth token does not meet scope requirement user:profile',
        details: { error_code: 'oauth_scope_insufficient', required_scopes: ['user:profile'], match: 'any' } } }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json', 'x-upstream-marker': 'm-2' });
    res.end(raw404);
  });
  const upstreamPort = await listen(upstream);
  const am = new AccountManager([{ name: 'a', type: 'oauth', accessToken: 'a-token' }, { name: 'b', type: 'oauth', accessToken: 'b-token' }], 0.98,
    { refreshFn: async () => { throw new Error('must not refresh on a 403'); } });
  /** @type {any[]} */
  const ends = [];
  const proxy = createProxyServer(am, { proxy: { apiKey: 'k' }, upstream: `http://127.0.0.1:${upstreamPort}` },
    { onRequestEnd: (/** @type {any} */ _id, /** @type {any} */ info) => ends.push(info) });
  const port = await listen(proxy);
  try {
    const got = await new Promise((resolve, reject) => {
      const rq = http.request({ host: '127.0.0.1', port, path: '/api/profile-required', method: 'GET', headers: { 'x-api-key': 'k', authorization: 'Bearer client-token' } }, (res) => {
        /** @type {Buffer[]} */ const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, raw: Buffer.concat(chunks) }));
      });
      rq.on('error', reject);
      rq.end();
    });
    await new Promise(r => setTimeout(r, 20));
    assert.deepEqual(seen, ['a-token', 'client-token'], 'the pooled try, then the client-credential relay');
    assert.equal(/** @type {any} */ (got).status, 404);
    assert.ok(/** @type {any} */ (got).raw.equals(raw404), 'the client gets the relayed bytes, byte for byte');
    assert.equal(/** @type {any} */ (got).headers['x-upstream-marker'], 'm-2');
    assert.equal(ends.at(-1)?.status, 404);
    assert.equal(ends.at(-1)?.attempts, 2);
    assert.equal(ends.at(-1)?.errorType, 'not_found_error');
  } finally {
    proxy.close();
    upstream.close();
  }
});
