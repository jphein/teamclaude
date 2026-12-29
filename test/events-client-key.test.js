import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';
import { createProxyServer } from '../src/server.js';
import { RoutingEvents } from '../src/routing-events.js';

// Flow aa3b789d, oracle r1 on #245: GET /teamclaude/events keeps up to 300 log lines, and the reauth, account,
// threshold and exhausted kinds name their caller ('via client key "<other>"', 'via SSO as "<user>"', 'FAILOVER ...
// for "<other client>"'). A client key (proxy.clientKeys) is a tenant: client A's key must never see client B's name
// or the SSO user's. Those kinds are dropped for a client key BEFORE the limit, so ?limit and ?kind cannot reach
// them; the seat kinds stay (status already shows every seat by name). The operator still reads every kind.

const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));

// Each line in the shape the server writes it (viaWhom, the failover's `who`).
const SEAT_LINES = [
  '[TeamClaude] Switched to account "seat1"',
  '[TeamClaude] Keep-warm stagger: touching "seat1" for its 02:00 slot at 2026-11-10T10:00:00.000Z',
  '[TeamClaude] Rate-limit 429 on "seat1" — retry-after 900s over inline cap; returning 429 to client (no switch)',
  '[TeamClaude] Account "seat1" started a 5h window',
  '[TeamClaude] "seat1" near quota: 7-day at 95%',
];
const CALLER_LINES = [
  '[TeamClaude] Reauth started for "seat1" via client key "lane-b"',
  '[TeamClaude] Account "seat1" disabled via SSO as "sso-user"',
  '[TeamClaude] Add account started via client key "lane-b" as "seat9"',
  '[TeamClaude] Account "seat1" 5h threshold set to 80% via SSO as "sso-user"',
  '[TeamClaude] Switch threshold set to 90% via client key "lane-b"',
  '[TeamClaude] FAILOVER: no Claude account can serve — served by local model "local-m" for "lane-b"',
];

async function setup() {
  const ev = new RoutingEvents();
  for (const l of SEAT_LINES) ev.note(l);
  for (const l of CALLER_LINES) ev.note(l);   // the newest lines are the caller kinds
  const am = new AccountManager([{ name: 'seat1', type: 'apikey', apiKey: 'k1' }], 0.98);
  const server = createProxyServer(am, {
    proxy: { apiKey: 'operator-key', clientKeys: [{ name: 'lane-a', key: 'lane-a-key' }, { name: 'lane-b', key: 'lane-b-key' }] },
    upstream: 'http://127.0.0.1:9',
    accounts: [],
  }, { routingEvents: ev });
  const port = await listen(server);
  const get = async (q, key) => {
    const res = await fetch(`http://127.0.0.1:${port}/teamclaude/events${q}`, { headers: { 'x-api-key': key } });
    return { status: res.status, body: await res.json() };
  };
  return { ev, get, close: () => server.close() };
}

test('events: client A\'s key never sees client B\'s name or the SSO user\'s', async () => {
  const { get, close } = await setup();
  try {
    const { status, body } = await get('', 'lane-a-key');
    assert.equal(status, 200);
    const text = JSON.stringify(body.events);
    assert.doesNotMatch(text, /lane-b/, 'client B is named to client A');
    assert.doesNotMatch(text, /sso-user/, 'the SSO user is named to client A');
    assert.deepEqual(body.events.map((e) => e.kind).filter((k) => ['reauth', 'account', 'threshold', 'exhausted'].includes(k)), []);
  } finally { close(); }
});

test('events: a client key still gets every seat kind (guard)', async () => {
  const { get, close } = await setup();
  try {
    const { body } = await get('', 'lane-a-key');
    for (const k of ['switch', 'stagger', 'quota-429', 'window-start', 'near-limit']) {
      assert.ok(body.events.some((e) => e.kind === k), `the ${k} line is kept for a client key`);
    }
  } finally { close(); }
});

test('events: the drop comes before ?limit, so a client\'s limit is filled with seat lines', async () => {
  const { get, close } = await setup();
  try {
    const { body } = await get('?limit=5', 'lane-a-key');
    assert.deepEqual(body.events.map((e) => e.kind), ['switch', 'stagger', 'quota-429', 'window-start', 'near-limit']);
  } finally { close(); }
});

test('events: ?kind cannot ask a client key past the drop', async () => {
  const { get, close } = await setup();
  try {
    for (const k of ['reauth', 'account', 'threshold', 'exhausted']) {
      const { status, body } = await get(`?kind=${k}`, 'lane-a-key');
      assert.equal(status, 200);
      assert.deepEqual(body.events, [], `?kind=${k} gives a client key nothing`);
    }
  } finally { close(); }
});

test('events: the operator key still reads every kind, names and all (guard)', async () => {
  const { get, close } = await setup();
  try {
    const { body } = await get('', 'operator-key');
    assert.equal(body.events.length, SEAT_LINES.length + CALLER_LINES.length);
    const text = JSON.stringify(body.events);
    assert.match(text, /via client key \\"lane-b\\"/);
    assert.match(text, /via SSO as \\"sso-user\\"/);
  } finally { close(); }
});
