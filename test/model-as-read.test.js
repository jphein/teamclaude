// Security scan 12-11 F21: the model a request is judged on is the model upstream reads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { topLevelFieldAmbiguity, parseRequestModel } from '../src/model.js';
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

test('F21: a compressed body is read decoded; an undecodable one says so', () => {
  assert.deepEqual(requestModelAsRead(zlib.gzipSync('{"model":"claude-sonnet-5"}'), 'gzip', 1e6), { ambiguity: null, decoded: true, model: 'claude-sonnet-5' });
  assert.deepEqual(requestModelAsRead(zlib.brotliCompressSync('{"model":"a","model":"b"}'), 'br', 1e6), { ambiguity: 'repeated', decoded: true, model: null });
  assert.deepEqual(requestModelAsRead(Buffer.from('junk'), 'gzip', 1e6), { ambiguity: 'undecodable', decoded: false, model: null });
  assert.equal(requestModelAsRead(Buffer.from('{"model":"a"}'), 'compress', 1e6).ambiguity, 'undecodable', 'an encoding not known here');
  const bomb = zlib.gzipSync(Buffer.concat([Buffer.from('{' + ' '.repeat(2e6)), Buffer.from('"model":"claude-sonnet-5"}')]));
  assert.ok(bomb.length < 1e5);
  assert.equal(requestModelAsRead(bomb, 'gzip', 1e6).ambiguity, 'undecodable', 'past the limit once decoded');
  assert.deepEqual(requestModelAsRead(Buffer.from('{"model":"a"}'), null, 1e6), { ambiguity: null, decoded: false, model: null });
});

/** Two accounts; "*sonnet*" is routed to b alone. The upstream records which key served each request. */
async function routedProxy(t, proxyOpts = {}) {
  const served = [];
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let raw = Buffer.concat(chunks);
    if (req.headers['content-encoding'] === 'gzip') raw = zlib.gunzipSync(raw);
    // What an API would serve: the model JSON.parse reads from the decoded body.
    served.push(`${req.headers['x-api-key']}:${JSON.parse(String(raw)).model}`);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'message', content: [], usage: { input_tokens: 1, output_tokens: 1 } }));
  });
  const up = await listen(upstream);
  const am = new AccountManager([
    { name: 'a', type: 'api_key', apiKey: 'sk-A', priority: 1 },
    { name: 'b', type: 'api_key', apiKey: 'sk-B', priority: 10 },
  ], 0.98, { routes: [{ name: 'sonnet', match: ['*sonnet*'], accounts: ['b'] }] });
  const proxy = createProxyServer(am, { proxy: { apiKey: 'op-key', trustLoopback: false, ...proxyOpts }, upstream: `http://127.0.0.1:${up}` });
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
    assert.deepEqual(p.served, ['sk-B:claude-sonnet-5'], 'a plain sonnet request follows its route');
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
    assert.deepEqual(p.served, ['sk-B:claude-sonnet-5', 'sk-A:claude-opus-5'], 'sonnet on its route; opus on a, the first by priority');
  } finally {
    console.log = realLog;
  }
});

test('F21 r1: a compressed body that cannot be decoded is refused, never routed on its compressed bytes', async (t) => {
  const p = await routedProxy(t, { maxBodyBytes: 1e6 });
  const realLog = console.log;
  console.log = () => {};
  try {
    // Compressed bytes that happen to read as an opus request to a raw scanner, but decode to nothing.
    const junk = await p.post(Buffer.from(`{"model":"claude-opus-5",${msg}}`), { 'content-encoding': 'gzip' });
    assert.equal(junk.status, 415, junk.body);
    const unknown = await p.post(Buffer.from(`{"model":"claude-opus-5",${msg}}`), { 'content-encoding': 'compress' });
    assert.equal(unknown.status, 415, unknown.body);
    // Small on the wire, past the limit once decoded: whitespace, then a sonnet model.
    const bomb = zlib.gzipSync(Buffer.concat([Buffer.from('{' + ' '.repeat(2e6)), Buffer.from(`"model":"claude-sonnet-5",${msg}}`)]));
    const b = await p.post(bomb, { 'content-encoding': 'gzip' });
    assert.equal(b.status, 415, b.body);
    assert.match(JSON.parse(b.body).error.message, /could not decode/);
    assert.deepEqual(p.served, [], 'nothing went upstream');
  } finally {
    console.log = realLog;
  }
});

// A small seeded generator of valid JSON: nested containers, strings with quotes, backslash runs and "model" text.
function rng(seed) { return () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; }; }
function gen(r, depth) {
  const pick = (a) => a[Math.floor(r() * a.length)];
  const str = () => {
    let s = '';
    const n = Math.floor(r() * 6);
    for (let i = 0; i < n; i++) s += pick(['a', 'model', '"', '\\', '\\\\', '\\"', '{', '}', '[', ']', ',', ':', ' ', 'é', ' ']);
    return s;
  };
  const k = r();
  if (depth > 3 || k < 0.3) return pick([str(), Math.floor(r() * 1000), true, null, -1.5]);
  if (k < 0.6) return Array.from({ length: Math.floor(r() * 4) }, () => gen(r, depth + 1));
  const o = {};
  for (let i = Math.floor(r() * 4); i > 0; i--) o[pick(['model', 'x', str(), 'messages'])] = gen(r, depth + 1);
  return o;
}

test('F21 r1: on generated valid JSON the scanner and the routing reader agree with JSON.parse at the top level', () => {
  const r = rng(12345);
  const models = ['claude-opus-5', 'claude-sonnet-5', 'claude-fable-5'];
  for (let i = 0; i < 3000; i++) {
    const o = gen(r, 1);
    const top = (o && typeof o === 'object' && !Array.isArray(o)) ? o : { x: o };
    delete top.model;
    const m = models[i % 3];
    // The model at a random position among the other keys, the rest nested and stringly noisy.
    const keys = Object.keys(top);
    const at = Math.floor(r() * (keys.length + 1));
    const parts = keys.map((key) => `${JSON.stringify(key)}:${JSON.stringify(top[key])}`);
    parts.splice(at, 0, `"model":${JSON.stringify(m)}`);
    const one = Buffer.from(`{${parts.join(r() < 0.5 ? ',' : ' ,\n ')}}`);
    assert.equal(JSON.parse(String(one)).model, m);
    assert.equal(topLevelFieldAmbiguity(one, 'model'), null, String(one));
    assert.equal(parseRequestModel(one), m, String(one));
    // The same body with a second top-level model: always named.
    const two = Buffer.from(`{${[...parts, '"model":"claude-haiku-5"'].join(',')}}`);
    assert.equal(topLevelFieldAmbiguity(two, 'model'), 'repeated', String(two));
  }
});
