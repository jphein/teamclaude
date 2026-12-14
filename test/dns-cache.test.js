import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeCachedLookup } from '../src/dns-cache.js';

// A resolver stub whose callbacks we fire by hand, so we can observe caching and
// in-flight coalescing deterministically without touching real DNS.
function deferredResolver() {
  const calls = [];
  return { fn: (host, cb) => calls.push({ host, cb }), calls };
}

// The AAAA side of a lookup, answering "no such record" synchronously, so the
// existing A-record tests keep their one-callback shape.
const noV6 = (host, cb) => cb(Object.assign(new Error('ENODATA'), { code: 'ENODATA' }));

test('cachedLookup returns the first IP in dns.lookup default form', () => {
  const { fn, calls } = deferredResolver();
  const lookup = makeCachedLookup({ resolve4: fn, resolve6: noV6 });
  let addr, fam;
  lookup('api.x', {}, (e, a, f) => { addr = a; fam = f; });
  calls[0].cb(null, ['1.2.3.4', '5.6.7.8']);
  assert.equal(addr, '1.2.3.4');
  assert.equal(fam, 4);
});

test('cachedLookup honors opts.all (array form)', () => {
  const { fn, calls } = deferredResolver();
  const lookup = makeCachedLookup({ resolve4: fn, resolve6: noV6 });
  let out;
  lookup('api.x', { all: true }, (e, a) => { out = a; });
  calls[0].cb(null, ['1.2.3.4', '5.6.7.8']);
  assert.deepEqual(out, [{ address: '1.2.3.4', family: 4 }, { address: '5.6.7.8', family: 4 }]);
});

test('cachedLookup accepts an omitted opts arg (cb as 2nd arg)', () => {
  const { fn, calls } = deferredResolver();
  const lookup = makeCachedLookup({ resolve4: fn, resolve6: noV6 });
  let addr;
  lookup('api.x', (e, a) => { addr = a; });
  calls[0].cb(null, ['9.9.9.9']);
  assert.equal(addr, '9.9.9.9');
});

test('cachedLookup serves a cached result without re-resolving', () => {
  const { fn, calls } = deferredResolver();
  const lookup = makeCachedLookup({ resolve4: fn, resolve6: noV6 });
  lookup('h', {}, () => {});
  calls[0].cb(null, ['1.1.1.1']);
  let second;
  lookup('h', {}, (e, a) => { second = a; });
  assert.equal(calls.length, 1, 'the second lookup must be served from cache');
  assert.equal(second, '1.1.1.1');
});

test('cachedLookup coalesces concurrent misses into ONE resolve4 (anti-flood)', () => {
  const { fn, calls } = deferredResolver();
  const lookup = makeCachedLookup({ resolve4: fn, resolve6: noV6 });
  const got = [];
  lookup('api.x', {}, (e, a) => got.push(a));
  lookup('api.x', {}, (e, a) => got.push(a));
  lookup('api.x', {}, (e, a) => got.push(a));
  assert.equal(calls.length, 1, 'a burst of concurrent lookups must fire only one underlying query');
  calls[0].cb(null, ['4.4.4.4']);
  assert.deepEqual(got, ['4.4.4.4', '4.4.4.4', '4.4.4.4'], 'all waiters get the answer');
});

test('cachedLookup serves the stale IP when a re-resolution fails', () => {
  const { fn, calls } = deferredResolver();
  let t = 1000;
  const lookup = makeCachedLookup({ resolve4: fn, resolve6: noV6, ttlMs: 100, now: () => t });
  lookup('h', {}, () => {});
  calls[0].cb(null, ['5.5.5.5']);   // cached at t=1000, expires at t=1100
  t = 5000;                          // now stale
  let err, got;
  lookup('h', {}, (e, a) => { err = e; got = a; });
  assert.equal(calls.length, 2, 'a stale entry triggers a re-resolve');
  calls[1].cb(new Error('SERVFAIL')); // ...which fails
  assert.equal(err, null, 'a failed re-resolve must NOT surface an error when we have a stale IP');
  assert.equal(got, '5.5.5.5');
});

test('cachedLookup propagates the error when resolution fails with no cache', () => {
  const { fn, calls } = deferredResolver();
  const lookup = makeCachedLookup({ resolve4: fn, resolve6: noV6, fallbackLookup: (h, o, cb) => cb(new Error('ENOTFOUND')) });
  let err;
  lookup('h', {}, (e) => { err = e; });
  calls[0].cb(new Error('ENOTFOUND'));
  assert.ok(err instanceof Error, 'a cold-cache failure must reach the caller');
});

// ── getaddrinfo fallback (new since the v1.1.12 sync) ─────────
// MITM tunnels dial arbitrary hosts, including LAN names that only resolve
// through the search-domain list or /etc/hosts — resolve4 alone would break
// them. A cold-cache resolve4 miss now falls back to the real dns.lookup;
// serve-stale still wins over the fallback for previously-resolved hosts.

function deferredFallback() {
  const calls = [];
  return { fn: (host, opts, cb) => calls.push({ host, opts, cb }), calls };
}

test('a cold-cache resolve4 miss falls back to dns.lookup and caches its answer', () => {
  const { fn, calls } = deferredResolver();
  const fb = deferredFallback();
  const lookup = makeCachedLookup({ resolve4: fn, resolve6: noV6, fallbackLookup: fb.fn });
  let err, addr;
  lookup('familiar', {}, (e, a) => { err = e; addr = a; });
  calls[0].cb(new Error('ENOTFOUND'));
  assert.equal(fb.calls.length, 1, 'resolve4 miss must consult getaddrinfo');
  fb.calls[0].cb(null, [{ address: '10.0.6.20', family: 4 }]);
  assert.equal(err, null);
  assert.equal(addr, '10.0.6.20');

  // …and the fallback answer is cached: no second query of either kind.
  let second;
  lookup('familiar', {}, (e, a) => { second = a; });
  assert.equal(calls.length, 1);
  assert.equal(fb.calls.length, 1);
  assert.equal(second, '10.0.6.20');
});

test('the error propagates only when resolve4, stale cache, AND fallback all miss', () => {
  const { fn, calls } = deferredResolver();
  const fb = deferredFallback();
  const lookup = makeCachedLookup({ resolve4: fn, resolve6: noV6, fallbackLookup: fb.fn });
  let err;
  lookup('nope.invalid', {}, (e) => { err = e; });
  calls[0].cb(new Error('ENODATA'));
  fb.calls[0].cb(new Error('ENOTFOUND'));
  assert.ok(err instanceof Error, 'a total miss must reach the caller');
});

test('a stale entry beats the fallback: no getaddrinfo call for a known host', () => {
  const { fn, calls } = deferredResolver();
  const fb = deferredFallback();
  let t = 1000;
  const lookup = makeCachedLookup({ resolve4: fn, resolve6: noV6, fallbackLookup: fb.fn, ttlMs: 100, now: () => t });
  lookup('api.x', {}, () => {});
  calls[0].cb(null, ['5.5.5.5']);
  t = 5000; // stale
  let got;
  lookup('api.x', {}, (e, a) => { got = a; });
  calls[1].cb(new Error('SERVFAIL'));
  assert.equal(got, '5.5.5.5');
  assert.equal(fb.calls.length, 0, 'serve-stale must not fall through to getaddrinfo');
});

test('coalesced waiters all get the fallback answer', () => {
  const { fn, calls } = deferredResolver();
  const fb = deferredFallback();
  const lookup = makeCachedLookup({ resolve4: fn, resolve6: noV6, fallbackLookup: fb.fn });
  const got = [];
  lookup('lanhost', {}, (e, a) => got.push(a));
  lookup('lanhost', { all: true }, (e, a) => got.push(a));
  assert.equal(calls.length, 1);
  calls[0].cb(new Error('ENOTFOUND'));
  fb.calls[0].cb(null, [{ address: '10.0.6.7', family: 4 }]);
  assert.equal(got[0], '10.0.6.7');
  assert.deepEqual(got[1], [{ address: '10.0.6.7', family: 4 }]);
});

test('a dual-stack fallback answer keeps every address with its own family', () => {
  // CI's `localhost` is 127.0.0.1 AND ::1. Forcing family 4 on the fallback hid
  // the ::1 from a happy-eyeballs dial and from the "every address refused"
  // log line (connect-error-message tests, skipped on IPv4-only hosts).
  const { fn, calls } = deferredResolver();
  const fb = deferredFallback();
  const lookup = makeCachedLookup({ resolve4: fn, resolve6: noV6, fallbackLookup: fb.fn });
  let all, first, fam;
  lookup('localhost', { all: true }, (e, a) => { all = a; });
  lookup('localhost', {}, (e, a, f) => { first = a; fam = f; });
  calls[0].cb(new Error('ENOTFOUND'));
  fb.calls[0].cb(null, [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }]);
  assert.deepEqual(all, [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }]);
  assert.equal(first, '127.0.0.1');
  assert.equal(fam, 4);

  // A string-form answer (older lookup shims) is classified by shape.
  const { fn: fn2, calls: calls2 } = deferredResolver();
  const fb2 = deferredFallback();
  const lookup2 = makeCachedLookup({ resolve4: fn2, resolve6: noV6, fallbackLookup: fb2.fn });
  let out;
  lookup2('v6only', { all: true }, (e, a) => { out = a; });
  calls2[0].cb(new Error('ENODATA'));
  fb2.calls[0].cb(null, ['fd00::7']);
  assert.deepEqual(out, [{ address: 'fd00::7', family: 6 }]);
});

test('A and AAAA are queried together and merged, IPv4 first', () => {
  // CI's c-ares answers `localhost` A itself, so the getaddrinfo fallback never
  // ran and ::1 was never seen. Both records are asked for on every miss.
  const a = deferredResolver();
  const aaaa = deferredResolver();
  const lookup = makeCachedLookup({ resolve4: a.fn, resolve6: aaaa.fn });
  let all;
  lookup('localhost', { all: true }, (e, x) => { all = x; });
  assert.equal(a.calls.length, 1); assert.equal(aaaa.calls.length, 1);
  aaaa.calls[0].cb(null, ['::1']);            // AAAA may answer first…
  assert.equal(all, undefined, 'settles only once both records have answered');
  a.calls[0].cb(null, ['127.0.0.1']);
  assert.deepEqual(all, [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }]);

  // Cached as one entry: a repeat costs no query of either kind.
  let again;
  lookup('localhost', {}, (e, x, f) => { again = [x, f]; });
  assert.equal(a.calls.length, 1); assert.equal(aaaa.calls.length, 1);
  assert.deepEqual(again, ['127.0.0.1', 4]);
});

test('an AAAA-only host resolves through the AAAA answer alone', () => {
  const a = deferredResolver();
  const aaaa = deferredResolver();
  const lookup = makeCachedLookup({ resolve4: a.fn, resolve6: aaaa.fn });
  let addr, fam;
  lookup('v6.x', {}, (e, x, f) => { addr = x; fam = f; });
  a.calls[0].cb(Object.assign(new Error('ENODATA'), { code: 'ENODATA' }));
  aaaa.calls[0].cb(null, ['fd00::9']);
  assert.equal(addr, 'fd00::9'); assert.equal(fam, 6);
});

// ---------- security scan 12-11 F4: the cache is bounded (tenant-chosen CONNECT names went in forever)
test('F4: at most maxEntries names; the least recently used goes first, so a host in use is kept', () => {
  /** @type {string[]} */ const asked = [];
  const lookup = makeCachedLookup({ resolve4: (h, cb) => { asked.push(h); cb(null, ['10.0.0.1']); }, resolve6: noV6, maxEntries: 3 });
  for (const h of ['api.anthropic.com', 'a.x', 'b.x']) lookup(h, {}, () => {});
  lookup('api.anthropic.com', {}, () => {});           // a hit: young again
  for (const h of ['c.x', 'd.x']) lookup(h, {}, () => {}); // evicts a.x, then b.x
  asked.length = 0;
  lookup('api.anthropic.com', {}, () => {});
  assert.deepEqual(asked, [], 'the host in use is still cached');
  lookup('a.x', {}, () => {});
  assert.deepEqual(asked, ['a.x'], 'the oldest unused name was evicted and is asked again');
});

test('F4: 10,000 distinct names leave at most maxEntries entries (a wildcard-zone flood)', () => {
  /** @type {string[]} */ const asked = [];
  const lookup = makeCachedLookup({ resolve4: (h, cb) => { asked.push(h); cb(null, ['10.0.0.1']); }, resolve6: noV6, maxEntries: 100 });
  for (let i = 0; i < 10_000; i++) lookup('r' + i + '.x.attacker.example', {}, () => {});
  asked.length = 0;
  for (let i = 9_900; i < 10_000; i++) lookup('r' + i + '.x.attacker.example', {}, () => {});
  assert.equal(asked.length, 0, 'the newest 100 are cached');
  lookup('r0.x.attacker.example', {}, () => {});
  assert.equal(asked.length, 1, 'the first one is long gone');
});

test('F4: at most maxIps addresses are kept per name, IPv4 first', () => {
  const many = Array.from({ length: 500 }, (_, i) => '10.0.' + (i >> 8) + '.' + (i & 255));
  const lookup = makeCachedLookup({ resolve4: (h, cb) => cb(null, many), resolve6: (h, cb) => cb(null, ['::1']), maxIps: 16 });
  let out;
  lookup('fat.x', { all: true }, (e, a) => { out = a; });
  assert.equal(out.length, 16);
  assert.equal(out[0].address, '10.0.0.0');
  assert.ok(out.every((/** @type {any} */ a) => a.family === 4));
});

test('F4: serve-stale still answers within the grace; past it the entry is dropped and the error surfaces', () => {
  let t = 0; let fail = false;
  const lookup = makeCachedLookup({
    resolve4: (h, cb) => fail ? cb(Object.assign(new Error('ESERVFAIL'), { code: 'ESERVFAIL' })) : cb(null, ['1.2.3.4']),
    resolve6: noV6, fallbackLookup: (h, o, cb) => cb(Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })),
    now: () => t, ttlMs: 1000, staleGraceMs: 10_000,
  });
  lookup('api.x', {}, () => {});
  fail = true; t = 5_000;
  let a1; lookup('api.x', {}, (e, a) => { a1 = e ? e.code : a; });
  assert.equal(a1, '1.2.3.4', 'stale within the grace (the load-bearing serve-stale)');
  t = 20_000;
  let a2; lookup('api.x', {}, (e, a) => { a2 = e ? e.code : a; });
  assert.equal(a2, 'ENOTFOUND', 'past the grace: not served, the resolver error surfaces');
});

// ---------- xreview PR 141 r1: pending work bounded; stale recency; stale kept through eviction; early truncation
test('F4 r1: pending names and waiters per name are bounded; past either, EOVERLOAD at once', () => {
  const { fn, calls } = deferredResolver();
  const lookup = makeCachedLookup({ resolve4: fn, resolve6: noV6, maxInflight: 3, maxWaiters: 2 });
  /** @type {any[]} */ const got = [];
  for (const h of ['a.x', 'b.x', 'c.x']) lookup(h, {}, (e) => got.push(e?.code ?? 'ok'));
  lookup('d.x', {}, (e) => got.push(e?.code ?? 'ok'));
  assert.deepEqual(got, ['EOVERLOAD'], 'a fourth pending name is refused, not queued');
  assert.equal(calls.length, 3, 'and no query was started for it');
  lookup('a.x', {}, (e) => got.push(e?.code ?? 'ok'));   // second waiter on a.x: room
  lookup('a.x', {}, (e) => got.push(e?.code ?? 'ok'));   // third: over maxWaiters
  assert.deepEqual(got, ['EOVERLOAD', 'EOVERLOAD']);
  calls[0].cb(null, ['10.0.0.1']);                         // a.x settles: its two waiters answered
  assert.deepEqual(got, ['EOVERLOAD', 'EOVERLOAD', 'ok', 'ok']);
  lookup('d.x', {}, (e) => got.push(e?.code ?? 'ok'));   // a slot is free again
  assert.equal(calls.length, 4);
});

test('F4 r1: serving stale makes the host young again, so new names evict others first', () => {
  let t = 0; let fail = false;
  /** @type {string[]} */ const asked = [];
  const lookup = makeCachedLookup({
    resolve4: (h, cb) => { asked.push(h); return fail && h === 'api.x' ? cb(Object.assign(new Error('ESERVFAIL'), { code: 'ESERVFAIL' })) : cb(null, ['1.2.3.4']); },
    resolve6: noV6, now: () => t, ttlMs: 1000, staleGraceMs: 100_000, maxEntries: 2,
    fallbackLookup: (h, o, cb) => cb(Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })),
  });
  lookup('api.x', {}, () => {}); lookup('b.x', {}, () => {});   // api.x is the oldest
  fail = true; t = 5_000;
  let got; lookup('api.x', {}, (e, a) => { got = e ? e.code : a; });
  assert.equal(got, '1.2.3.4', 'stale served');
  lookup('c.x', {}, () => {});                                   // must evict b.x, not api.x
  got = undefined;
  lookup('api.x', {}, (e, a) => { got = e ? e.code : a; });
  assert.equal(got, '1.2.3.4', 'api.x still has its stale answer (evicted, it would be ENOTFOUND)');
});

test('F4 r1: an eviction while a refresh is pending does not take away the stale answer it started with', () => {
  let t = 0;
  /** @type {Array<{ host: string, cb: Function }>} */ const calls = [];
  const lookup = makeCachedLookup({
    resolve4: (h, cb) => calls.push({ host: h, cb }), resolve6: noV6,
    fallbackLookup: (h, o, cb) => cb(Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })),
    now: () => t, ttlMs: 1000, staleGraceMs: 100_000, maxEntries: 1,
  });
  lookup('api.x', {}, () => {}); calls.shift().cb(null, ['1.2.3.4']);
  t = 5_000;
  let got; lookup('api.x', {}, (e, a) => { got = e ? e.code : a; });   // refresh pending
  const pending = calls.shift();
  lookup('other.x', {}, () => {}); calls.shift().cb(null, ['9.9.9.9']);  // evicts api.x from the cache
  pending.cb(Object.assign(new Error('ESERVFAIL'), { code: 'ESERVFAIL' }));
  assert.equal(got, '1.2.3.4', 'the held last-known-good answer is served');
});

test('F4 r1: oversized answers are cut on arrival, the getaddrinfo fallback too', () => {
  const many = Array.from({ length: 500 }, (_, i) => '10.1.' + (i >> 8) + '.' + (i & 255));
  const lookup = makeCachedLookup({
    resolve4: (h, cb) => cb(Object.assign(new Error('ENODATA'), { code: 'ENODATA' })), resolve6: noV6,
    fallbackLookup: (h, o, cb) => cb(null, many.map((address) => ({ address, family: 4 }))), maxIps: 8,
  });
  let out; lookup('lan.x', { all: true }, (e, a) => { out = a; });
  assert.equal(out.length, 8);
  assert.equal(out[0].address, '10.1.0.0');
});

test('F4 r2: a cap of 0 or below is not a cap of nothing: good answers are kept, the default bound applies', () => {
  for (const maxIps of [0, -1, 1.5]) {
    let fellBack = false;
    const lookup = makeCachedLookup({
      resolve4: (h, cb) => cb(null, Array.from({ length: 40 }, (_, i) => '10.2.0.' + i)), resolve6: noV6,
      fallbackLookup: (h, o, cb) => { fellBack = true; cb(new Error('should not be asked')); }, maxIps,
    });
    let out; lookup('z.x', { all: true }, (e, a) => { out = e ? e.message : a; });
    assert.equal(fellBack, false, 'maxIps ' + maxIps + ': the A answer was used');
    assert.equal(out.length, 16, 'maxIps ' + maxIps + ': the default 16');
  }
});
