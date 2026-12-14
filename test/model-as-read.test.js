// Security scan 12-11 F21: the model a request is judged on is the model upstream reads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { topLevelFieldAmbiguity } from '../src/model.js';
import { requestModelAsRead } from '../src/family-policy.js';

const listen = (s) => new Promise(r => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const amb = (s) => topLevelFieldAmbiguity(Buffer.from(s), 'model');

test('F21: a top-level model that could be read two ways is named; anything else is not', () => {
  assert.equal(amb('{"model":"claude-opus-5","messages":[]}'), null);
  assert.equal(amb('{"model":"claude-opus-5","model":"claude-sonnet-5"}'), 'repeated');
  assert.equal(amb('{"m\\u006fdel":"claude-sonnet-5"}'), 'escaped-key');
  assert.equal(amb('{"model":"a","m\\u006fdel":"b"}'), 'escaped-key');
  assert.equal(amb('{"model":"claude-s\\u006fnnet-5"}'), 'escaped-value');
  assert.equal(amb('﻿ {"model":"a", "model" :"b"}'), 'repeated', 'a BOM and spacing change nothing');
  // Nested, in a string, or under another key: not the top-level field.
  assert.equal(amb('{"messages":[{"model":"x"},{"model":"y"}],"model":"claude-opus-5"}'), null);
  assert.equal(amb('{"metadata":{"model":"a","model":"b"},"model":"c"}'), null);
  assert.equal(amb('{"note":"\\"model\\":\\"z\\"","model":"a"}'), null);
  assert.equal(amb('{"x":"\\u0041","model":"a"}'), null, 'an escape in another field is fine');
  assert.equal(amb('{"modelx":"a","model":"b"}'), null);
  assert.equal(amb('[{"model":"a"},{"model":"b"}]'), null, 'not an object at the root');
  // Strings skipped quickly: a closing quote after an even run of backslashes ends one; after an odd run it does not.
  assert.equal(amb('{"a":"\\\\","model":"x","model":"y"}'), 'repeated', 'an escaped backslash, then the real quote');
  assert.equal(amb('{"a":"\\\\\\"model\\":1","model":"x"}'), null, 'an escaped quote inside the string');
  assert.equal(amb('{"a":["\\\\\\\\",{"b":"\\""}],"model":"x","model":"y"}'), 'repeated');
  assert.equal(amb('not json'), null);
});

test('F21: a compressed body is read decoded; an undecodable one names no model', () => {
  assert.deepEqual(requestModelAsRead(zlib.gzipSync('{"model":"claude-sonnet-5"}'), 'gzip', 1e6), { ambiguity: null, decoded: true, model: 'claude-sonnet-5' });
  assert.deepEqual(requestModelAsRead(zlib.brotliCompressSync('{"model":"a","model":"b"}'), 'br', 1e6), { ambiguity: 'repeated', decoded: true, model: null });
  assert.deepEqual(requestModelAsRead(Buffer.from('junk'), 'gzip', 1e6), { ambiguity: null, decoded: false, model: null });
  assert.deepEqual(requestModelAsRead(Buffer.from('{"model":"a"}'), null, 1e6), { ambiguity: null, decoded: false, model: null });
});

/** Two accounts; "*sonnet*" is routed to b alone. The upstream records which key served each request. */
async function routedProxy(t) {
  const served = [];
  const upstream = http.createServer(async (req, res) => {
    for await (const c of req) void c;
    served.push(req.headers['x-api-key']);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'message', content: [], usage: { input_tokens: 1, output_tokens: 1 } }));
  });
  const up = await listen(upstream);
  const am = new AccountManager([
    { name: 'a', type: 'api_key', apiKey: 'sk-A', priority: 1 },
    { name: 'b', type: 'api_key', apiKey: 'sk-B', priority: 10 },
  ], 0.98, { routes: [{ name: 'sonnet', match: ['*sonnet*'], accounts: ['b'] }] });
  const proxy = createProxyServer(am, { proxy: { apiKey: 'op-key', trustLoopback: false }, upstream: `http://127.0.0.1:${up}` });
  const port = await listen(proxy);
  t.after(() => { proxy.close(); upstream.close(); });
  const post = (raw, headers = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: '/v1/messages', method: 'POST', agent: false, headers: { 'content-type': 'application/json', 'x-api-key': 'op-key', ...headers } },
      (res) => { let b = ''; res.setEncoding('utf8'); res.on('data', (c) => { b += c; }); res.on('end', () => resolve({ status: res.statusCode, body: b })); });
    r.on('error', reject);
    r.end(raw);
  });
  return { served, post };
}

const msg = '"max_tokens":8,"messages":[{"role":"user","content":"hi"}]';

test('F21: a repeated, escaped-key or escaped-value model is refused before any account sees it', async (t) => {
  const p = await routedProxy(t);
  const realLog = console.log;
  console.log = () => {};
  try {
    for (const raw of [
      `{"model":"claude-opus-5","model":"claude-sonnet-5",${msg}}`,
      `{"m\\u006fdel":"claude-sonnet-5",${msg}}`,
      `{"model":"claude-s\\u006fnnet-5",${msg}}`,
    ]) {
      const r = await p.post(raw);
      assert.equal(r.status, 400, raw);
      assert.match(JSON.parse(r.body).error.message, /two different models/);
    }
    assert.deepEqual(p.served, [], 'nothing went upstream');
    const ok = await p.post(`{"model":"claude-sonnet-5",${msg}}`);
    assert.equal(ok.status, 200);
    assert.deepEqual(p.served, ['sk-B'], 'a plain sonnet request follows its route');
  } finally {
    console.log = realLog;
  }
});

test('F21: a compressed request is routed by the model it decodes to', async (t) => {
  const p = await routedProxy(t);
  const realLog = console.log;
  console.log = () => {};
  try {
    const r = await p.post(zlib.gzipSync(`{"model":"claude-sonnet-5",${msg}}`), { 'content-encoding': 'gzip' });
    assert.equal(r.status, 200, r.body);
    const o = await p.post(zlib.gzipSync(`{"model":"claude-opus-5",${msg}}`), { 'content-encoding': 'gzip' });
    assert.equal(o.status, 200, o.body);
    assert.deepEqual(p.served, ['sk-B', 'sk-A'], 'sonnet on its route; opus on a, the first by priority');
  } finally {
    console.log = realLog;
  }
});
