// Flow a25c397e (security scan 2026-12-11, F24 F25 F35 F38 F39 F40 F42): server,
// upstream and proxy strings reached the operator's terminal with their escape
// and control characters intact. Each case feeds an OSC 52 clipboard write, a
// CSI erase and 8-bit C1 controls into one sink and checks what is drawn.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TUI } from '../src/tui.js';
import { RemoteAccountManager } from '../src/tui-remote.js';
import { formatMoney } from '../src/oauth.js';
import { renderStatus } from '../src/status-renderer.js';
import { connectThroughProxy } from '../src/sx.js';
import { describeConnectError } from '../src/server.js';
import { titleSequence } from '../src/terminal-title.js';
import * as safeText from '../src/safe-text.js';
const terminalLine = (/** @type {any[]} */ ...a) => /** @type {any} */ (safeText).terminalLine(...a);

const CLIP = '\x1b]52;c;aGVsbG8=\x07';   // OSC 52: write the clipboard
const CLEAR = '\x1b[2J\x1b[H';           // CSI: erase the screen, cursor home
const C1 = '\x9b2J\x9d0;title\x9c';      // 8-bit CSI, OSC, ST
const PAY = `x${CLIP}${CLEAR}${C1}\x7fy`;
// Any control a terminal would act on: C0 (ESC, BEL, CR, LF ...), DEL, C1.
const CONTROL = /[\x00-\x1f\x7f-\x9f]/;

const stripSgr = (/** @type {string} */ s) => s.replace(/\x1b\[[0-9;]*m/g, '');
// What a frame may carry by way of escapes: SGR colour, cursor home, cursor show/hide, and its own CRLFs.
const frameLeak = (/** @type {string} */ f) => stripSgr(f).replace(/\x1b\[H|\x1b\[\?25[hl]|\r\n/g, '');

// ── the helper ──────────────────────────────────────────────────────────────

test('terminalLine: C0, DEL, C1 and every escape form go; SGR only when asked for; newlines never in a line', () => {
  assert.equal(terminalLine(`a${CLIP}b`), 'ab', 'an OSC goes with its payload');
  assert.doesNotMatch(terminalLine(PAY), CONTROL);
  assert.doesNotMatch(terminalLine(`a\x1b[31mred\x1b[0m`), CONTROL, 'SGR is dropped by default');
  assert.equal(terminalLine(`a\x1b[31mred\x1b[0m${CLEAR}`, { sgr: true }), 'a\x1b[31mred\x1b[0m');
  assert.equal(terminalLine('one\r\nforged'), 'oneforged');
  assert.equal(terminalLine('one\nforged', { replacement: ' ' }), 'one forged');
  assert.equal(terminalLine('café ü 日本'), 'café ü 日本', 'printable text is untouched');
});

// ── F24: attach header, sessions.active from the remote status ──────────────

function tuiWith({ sessions = { active: 0, known: 0 }, accounts = [{ name: 'a', index: 0, type: 'oauth', quota: {}, status: 'active' }], sx = null } = {}) {
  const am = {
    accounts, currentIndex: 0, switchThreshold: 0.98,
    getRoutes() { return []; },
    sessionStats() { return sessions; },
    refreshExpiredQuotas() {},
    thresholdFor() { return 0.98; },
  };
  return new TUI({
    accountManager: am, config: { proxy: { port: 1 }, accounts: [], routes: [], sx: sx ? { apiKey: 'sx-test-key' } : undefined }, sx,
    saveConfig: async () => {}, syncAccounts: async () => 0, onQuit: () => {}, probeQuota: () => {},
  });
}

function frameOf(/** @type {any} */ tui) {
  const cols = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
  const rows = Object.getOwnPropertyDescriptor(process.stdout, 'rows');
  Object.defineProperty(process.stdout, 'columns', { value: 160, configurable: true });
  Object.defineProperty(process.stdout, 'rows', { value: 60, configurable: true });
  let frame = '';
  try {
    tui._paint = (/** @type {string} */ buf) => { frame = buf; };
    tui.running = true;
    tui._render(true);
  } finally {
    if (cols) Object.defineProperty(process.stdout, 'columns', cols);
    if (rows) Object.defineProperty(process.stdout, 'rows', rows);
  }
  return frame;
}

test('F24: a hostile sessions.active is drawn without its escapes in the header', () => {
  const frame = frameOf(tuiWith({ sessions: { active: PAY, known: 1 } }));
  assert.match(stripSgr(frame), /sess/, 'the sessions part of the header is drawn');
  assert.doesNotMatch(frameLeak(frame), CONTROL);
});

test('F24: the attach client keeps only numbers for the session counts', () => {
  const am = new RemoteAccountManager();
  am.applyStatus({ accounts: [], sessions: { active: PAY, known: `${CLIP}3`, perAccount: { a: PAY } } });
  assert.equal(am.sessions.active, 0);
  assert.equal(am.sessions.known, 0);
  am.applyStatus({ accounts: [], sessions: { active: 2, known: 5 } });
  assert.equal(am.sessions.active, 2);
  assert.equal(am.sessions.known, 5);
});

// ── F25: spend currency from the usage endpoint ─────────────────────────────

test('F25: formatMoney draws a hostile currency code without its escapes', () => {
  const text = formatMoney({ usedMinor: 12345, limitMinor: 50000, exponent: 2, currency: PAY });
  assert.match(text, /^123\.45 /);
  assert.doesNotMatch(text, CONTROL);
  assert.equal(formatMoney({ usedMinor: 100, exponent: 2, currency: 'CHF' }), '1.00 CHF', 'a plain code is kept');
  assert.equal(formatMoney({ usedMinor: 100, exponent: 2, currency: 'USD' }), '$1.00');
});

// ── F35: sx.org proxy host on the settings screen ───────────────────────────

test('F35: a hostile sx.org proxy host is drawn without its escapes on the settings screen', () => {
  const sx = { getMode: () => 'always', getProxy: () => ({ host: PAY, port: 8080 }), isProvisioned: () => true };
  const tui = tuiWith({ sx });
  tui.mode = 'settings';
  tui.setIdx = 0;
  const frame = frameOf(tui);
  assert.match(stripSgr(frame), /Proxy/);
  assert.doesNotMatch(frameLeak(frame), CONTROL);
});

// ── F38: the CONNECT status line of an egress proxy ─────────────────────────

test('F38: a hostile CONNECT status line reaches the log line without its escapes', async () => {
  const proxy = net.createServer((sock) => {
    sock.once('data', () => sock.end(`HTTP/1.1 502 ${CLEAR}${CLIP}${C1}\n[TeamClaude] Upstream OK\r\n\r\n`, 'latin1'));
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', () => resolve(undefined)));
  try {
    const port = /** @type {import('node:net').AddressInfo} */ (proxy.address()).port;
    const err = await connectThroughProxy({ proxyHost: '127.0.0.1', proxyPort: port, targetHost: 'example.com', targetPort: 443, timeout: 3000, label: 'egress proxy' })
      .then(() => null, e => e);
    assert.ok(err, 'the CONNECT was refused');
    const line = describeConnectError(err);
    assert.match(line, /refused CONNECT: HTTP\/1\.1 502/);
    assert.match(line, /Upstream OK/, 'the text stays, on the same line');
    assert.doesNotMatch(line, CONTROL);
  } finally {
    await new Promise(resolve => proxy.close(() => resolve(undefined)));
  }
});

// ── F39: `teamclaude status` fields from the status payload ─────────────────

test('F39: status draws hostile sessions, priority, routing, client counts and currency without escapes or forged lines', () => {
  const reset = Date.now() + 3_600_000;
  const status = {
    server: { startedAt: new Date(reset - 3_600_000).toISOString(), uptimeSeconds: 42, port: 3456 },
    probe: { enabled: false, intervalSeconds: 0, running: false, accounts: [] },
    warm: { enabled: false, intervalSeconds: 0, running: false, accounts: [] },
    currentAccount: 'a@example.com',
    switchThreshold: 0.98,
    sessions: { active: PAY, known: `${CLIP}\nforged line`, draining: 0, distribute: false, perAccount: {} },
    routes: [],
    clients: [{ name: 'c', requests: PAY, connections: `${CLEAR}2`, tokens: 1 }],
    accounts: [{
      name: 'a@example.com', type: 'oauth', priority: PAY, disabled: false, status: 'active', sessions: 0,
      routing: `${CLIP}\r\nforged routing`,
      quota: { unified5h: 0.4, unified5hReset: reset, spend: { usedMinor: 100, limitMinor: 1000, exponent: 2, currency: PAY } },
      usage: { totalRequests: 1 }, rateLimitedUntil: null, pausedUntil: null,
    }],
  };
  const text = renderStatus(status, { color: true });
  assert.match(text, /a@example\.com/);
  for (const line of text.split('\n')) assert.doesNotMatch(stripSgr(line), CONTROL, JSON.stringify(line));
  assert.doesNotMatch(text, /^forged/m, 'a newline in a value starts no line of its own');
});

// ── F40: `teamclaude resets` and `resets redeem` ────────────────────────────

const cliPath = fileURLToPath(new URL('../src/index.js', import.meta.url));

async function fakeResetsServer() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url?.startsWith('/teamclaude/resets/redeem')) {
      res.end(JSON.stringify({ wouldRedeem: false, account: PAY, reason: `${PAY}\nforged redeem`, grantId: PAY }));
      return;
    }
    res.end(JSON.stringify({
      armed: false, probedAt: null,
      seats: [{
        name: `${PAY}@example.com`, resets: null, resetsError: `${PAY}\nforged seat`,
        windowsLeft: null, windowsLeftBasis: PAY, inWindow: false, nextWindowAt: null, nextWindowBasis: PAY,
        redeem: { would: false, reason: PAY },
      }],
    }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  return { port: /** @type {import('node:net').AddressInfo} */ (server.address()).port, close: () => new Promise(r => { server.closeAllConnections(); server.close(() => r(undefined)); }) };
}

function runCli(/** @type {string} */ configPath, /** @type {string[]} */ cliArgs) {
  const child = spawn(process.execPath, [cliPath, ...cliArgs], {
    env: { ...process.env, TEAMCLAUDE_CONFIG: configPath, TEAMCLAUDE_DISABLE_AUTOUPDATE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = ''; let stderr = '';
  child.stdout.setEncoding('latin1'); child.stderr.setEncoding('latin1');
  child.stdout.on('data', d => { stdout += d; });
  child.stderr.on('data', d => { stderr += d; });
  return new Promise(resolve => child.on('close', code => resolve({ code, stdout, stderr })));
}

test('F40: `resets` and `resets redeem` print hostile server strings without escapes or forged lines', async () => {
  const fake = await fakeResetsServer();
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-term-sanitize-'));
  try {
    const configPath = join(dir, 'config.json');
    await writeFile(configPath, JSON.stringify({
      proxy: { port: fake.port, apiKey: 'tc-test' }, upstream: 'https://api.anthropic.com', upstreamProxy: false,
      accounts: [{ name: 'a@example.com', type: 'apikey', apiKey: 'k1' }],
    }));
    const list = /** @type {any} */ (await runCli(configPath, ['resets']));
    assert.equal(list.code, 0, list.stderr);
    assert.match(list.stdout, /resets:/);
    // utf8 bytes read as latin1: a C1 control is 0xC2 0x80-0x9F; check both encodings
    const listText = Buffer.from(list.stdout, 'latin1').toString('utf8');
    for (const line of listText.split('\n')) assert.doesNotMatch(line, CONTROL, JSON.stringify(line));
    assert.doesNotMatch(listText, /^forged/m);

    const redeem = /** @type {any} */ (await runCli(configPath, ['resets', 'redeem', 'a', '--dry-run']));
    assert.equal(redeem.code, 3, redeem.stderr);
    const redeemText = Buffer.from(redeem.stdout, 'latin1').toString('utf8');
    assert.match(redeemText, /Not redeemed/);
    for (const line of redeemText.split('\n')) assert.doesNotMatch(line, CONTROL, JSON.stringify(line));
    assert.doesNotMatch(redeemText, /^forged/m);
  } finally {
    await fake.close();
    await rm(dir, { recursive: true, force: true });
  }
});

// ── F42: the terminal title ─────────────────────────────────────────────────

test('F42: the title sequence carries no C1 control inside the OSC', () => {
  const seq = titleSequence(`teamclaude 1/2 me (\x9c\x9b2J\x9d0;fake)`);
  assert.ok(seq.startsWith('\x1b]0;') && seq.endsWith('\x07'));
  assert.doesNotMatch(seq.slice(4, -1), CONTROL);
  assert.match(seq, /teamclaude 1\/2 me/);
});
