// Flow a25c397e (security scan 2026-12-11, F24 F25 F35 F38 F39 F40 F42): server,
// upstream and proxy strings reached the operator's terminal with their escape
// and control characters intact. Each case feeds an OSC 52 clipboard write, a
// CSI erase and 8-bit C1 controls into one sink and checks what is drawn.
/* global structuredClone */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TUI, paintSgr } from '../src/tui.js';
import { RemoteAccountManager } from '../src/tui-remote.js';
import { formatMoney } from '../src/oauth.js';
import { renderStatus } from '../src/status-renderer.js';
import { connectThroughProxy } from '../src/sx.js';
import { describeConnectError } from '../src/server.js';
import { titleSequence } from '../src/terminal-title.js';
import * as safeText from '../src/safe-text.js';
import { tmpDir } from '../test-helpers/tmp.js';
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
  assert.equal(terminalLine(`a\x1b[31mred\x1b[0m${CLEAR}`, { sgr: safeText.sgrPalette(['31', '0']) }), 'a\x1b[31mred\x1b[0m');
  assert.equal(terminalLine(`a\x1b[8mred\x1b[0m`, { sgr: safeText.sgrPalette(['31', '0']) }), 'ared\x1b[0m', 'an SGR outside the palette goes');
  assert.equal(terminalLine(`a\x1b[31mred`, { sgr: true }), 'ared', 'an old `sgr: true` keeps no SGR (xreview r1 #1)');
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
  // stripSgr below would remove a paint mark as it removes any SGR: so every
  // frame is checked for the mark itself (xreview r3 #4)
  assert.ok(!frame.includes(MARK), 'a paint mark reached the frame');
  return frame;
}

// The TUI's paint mark (PAINT_MARK in tui.js): paintSgr(n) is the mark, then the SGR.
const MARK = paintSgr(0).slice(0, -'\x1b[0m'.length);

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

test('F40: `resets` and `resets redeem` print hostile server strings without escapes or forged lines', async (t) => {
  const fake = await fakeResetsServer();
  const dir = await tmpDir(t, 'teamclaude-term-sanitize-');   // removed by t.after (#203)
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
  }
});

// ── F42: the terminal title ─────────────────────────────────────────────────

test('F42: the title sequence carries no C1 control inside the OSC', () => {
  const seq = titleSequence(`teamclaude 1/2 me (\x9c\x9b2J\x9d0;fake)`);
  assert.ok(seq.startsWith('\x1b]0;') && seq.endsWith('\x07'));
  assert.doesNotMatch(seq.slice(4, -1), CONTROL);
  assert.match(seq, /teamclaude 1\/2 me/);
});

// ── xreview r1 (PR 201) ─────────────────────────────────────────────────────

// #1: SGR from DATA never reaches the terminal, whatever the renderer paints itself: conceal (8) and black on
// black (30;40) at the real sinks, with colour on and off.
const CONCEAL = '\x1b[8m123';
const BLACK = '\x1b[30;40m123';

function statusWith(/** @type {any} */ active) {
  return {
    server: { startedAt: new Date().toISOString(), uptimeSeconds: 1, port: 3456 },
    probe: { enabled: false, intervalSeconds: 0, running: false, accounts: [] },
    warm: { enabled: false, intervalSeconds: 0, running: false, accounts: [] },
    currentAccount: 'a@example.com', switchThreshold: 0.98,
    sessions: { active, known: 1, draining: 0, distribute: false, perAccount: {} },
    routes: [], clients: [],
    accounts: [{ name: 'a@example.com', type: 'oauth', priority: 0, disabled: false, status: 'active', sessions: 0,
      quota: { unified5h: 0.4, unified5hReset: Date.now() + 3_600_000, spend: { usedMinor: 100, limitMinor: 1000, exponent: 2, currency: BLACK } },
      usage: { totalRequests: 1 }, rateLimitedUntil: null, pausedUntil: null }],
  };
}

test('r1 #1: status draws no SGR from data (conceal, black on black), colour on', () => {
  for (const v of [CONCEAL, BLACK]) {
    const text = renderStatus(statusWith(v), { color: true });
    assert.match(text, /123/, 'the value is drawn');
    assert.doesNotMatch(text, /\x1b\[8m|\x1b\[30;40m/, JSON.stringify(v));
  }
});

test('r1 #1: status with colour OFF draws no escape at all, not even one from data', () => {
  for (const v of [CONCEAL, BLACK]) {
    const text = renderStatus(statusWith(v), { color: false });
    assert.match(text, /123/);
    assert.doesNotMatch(text, /\x1b/, JSON.stringify(v));
  }
});

test('r1 #1: the TUI frame draws no SGR from data (header sessions, settings proxy host)', () => {
  for (const v of [CONCEAL, BLACK]) {
    const frame = frameOf(tuiWith({ sessions: { active: v, known: 1 } }));
    assert.doesNotMatch(frame, /\x1b\[8m|\x1b\[30;40m/, `header ${JSON.stringify(v)}`);
    const sx = { getMode: () => 'always', getProxy: () => ({ host: v, port: 8080 }), isProvisioned: () => true };
    const tui = tuiWith({ sx });
    tui.mode = 'settings';
    tui.setIdx = 0;
    assert.doesNotMatch(frameOf(tui), /\x1b\[8m|\x1b\[30;40m/, `settings ${JSON.stringify(v)}`);
  }
});

test('r1 #1: scrubLine keeps the TUI\'s own colours and drops any other SGR', async () => {
  const { scrubLine, paintSgr } = await import('../src/tui.js');
  // the TUI's own colour is the one it painted (marked: xreview r2 #1)
  const own = `${paintSgr(1)}A${paintSgr(0)} ${paintSgr(32)}B${paintSgr(0)} ${paintSgr('42;30')}C${paintSgr(0)}`;
  assert.equal(scrubLine(own), own);
  assert.equal(scrubLine(scrubLine(own)), own, 'scrubbing twice changes nothing');
  assert.equal(scrubLine('x\x1b[8my\x1b[30;40mz\x1b[5mw'), 'xyzw');
});

// #2: every escape family goes WHOLE, payload included: exact output
test('r1 #2: C1 CSI/OSC, DCS/SOS/PM/APC, two-character ESC commands and a cut-short CSI go whole', () => {
  const cases = /** @type {Array<[string, string]>} */ ([
    ['a\x9d0;title\x9cb', 'ab'],           // C1 OSC through C1 ST
    ['a\x9d0;title\x07b', 'ab'],           // C1 OSC through BEL
    ['a\x1b]0;title', 'a'],                // OSC cut short: its payload too
    ['a\x9b2Jb', 'ab'],                    // C1 CSI
    ['a\x9b31', 'a'],                      // C1 CSI cut short
    ['a\x1b[31', 'a'],                     // CSI cut short at the end
    ['a\x1b[31éb', 'a'],         // a non-ASCII character inside a CSI is an ignored byte (r4 #2 (c)): to the final b
    ['a\x1bPpayload\x1b\\b', 'ab'],        // DCS
    ['a\x90payload\x9cb', 'ab'],           // C1 DCS
    ['a\x1bXsos\x1b\\b', 'ab'],            // SOS
    ['a\x98sos\x9cb', 'ab'],
    ['a\x1b^pm\x1b\\b', 'ab'],             // PM
    ['a\x9epm\x9cb', 'ab'],
    ['a\x1b_apc\x1b\\b', 'ab'],            // APC
    ['a\x9fapc\x9cb', 'ab'],
    ['a\x1bPcut short', 'a'],              // DCS cut short
    ['a\x1b(0b', 'ab'],                    // designate G0 (line drawing)
    ['a\x1b)Bb', 'ab'],
    ['a\x1b#8b', 'ab'],                    // DECALN (fill the screen with E)
    ['a\x1b7b\x1b8c', 'abc'],              // save / restore cursor
    ['a\x1bcb', 'ab'],                     // RIS (reset the terminal)
    ['a\x1b=b\x1b>c', 'abc'],
    ['\x9b2J\x9d0;title\x9c', ''],         // the C1 payload the old test only checked for controls
  ]);
  for (const [input, want] of cases) assert.equal(terminalLine(input), want, JSON.stringify(input));
});

// #3: controls go by explicit ranges; private-use glyphs stay
test('r1 #3: C0, DEL, C1, bidi and format controls go; a private-use glyph (Powerline U+E0B0) stays', () => {
  assert.equal(terminalLine('route  main'), 'route  main');
  assert.equal(terminalLine('ab'), 'ab', 'U+F8FF, private use');
  for (let c = 0; c <= 0x1f; c++) if (c !== 0x1b) assert.equal(terminalLine(`a${String.fromCharCode(c)}b`), 'ab', `C0 ${c.toString(16)}`);
  assert.equal(terminalLine('a\x7fb'), 'ab', 'DEL');
  for (let c = 0x80; c <= 0x9f; c++) {
    if ([0x90, 0x98, 0x9b, 0x9d, 0x9e, 0x9f].includes(c)) continue;   // introducers: their payload goes too (#2)
    assert.equal(terminalLine(`a${String.fromCharCode(c)}b`), 'ab', `C1 ${c.toString(16)}`);
  }
  // ALM, LRM and RLM (U+061C, U+200E, U+200F) go too: they reorder digits and neutrals (xreview r3 #3)
  for (const f of ['؜', '​', '‎', '‏', '‪', '‫', '‬', '‭', '‮', '⁦', '⁧', '⁨', '⁩', '⁠', '﻿', '­']) {
    assert.equal(terminalLine(`a${f}b`), 'ab', `format U+${f.codePointAt(0)?.toString(16)}`);
  }
});

// #4: what is stored and served is not changed by drawing it
test('r1 #4: rendering changes no value it was given (the status payload, a spend object)', () => {
  const status = statusWith(CONCEAL);
  const before = structuredClone(status);
  renderStatus(status, { color: true });
  renderStatus(status, { color: false });
  assert.deepEqual(status, before, 'renderStatus leaves the payload as it came');
  const spend = { usedMinor: 100, exponent: 2, currency: PAY };
  formatMoney(spend);
  assert.equal(spend.currency, PAY, 'formatMoney leaves the stored currency as it came');
});

test('r1 #1: a palette colour that came in a value is not drawn either: status cleans the payload BEFORE painting', () => {
  const text = renderStatus(statusWith('\x1b[31m123'), { color: true });
  assert.match(text, /123/);
  assert.doesNotMatch(text, /\x1b\[31m123/, 'the red came from the value, not from the renderer');
});

test('r1 #1: colour off keeps no SGR from a boxed String in the payload either (not a plain object; r2 #4 cleans it)', () => {
  const text = renderStatus(statusWith(new String('\x1b[31m123')), { color: false });
  assert.match(text, /123/);
  assert.doesNotMatch(text, /\x1b/);
});

// ── xreview r2 (PR 201, comment 7910933235) ─────────────────────────────────

// #1: a value's SGR never reaches the frame, not even a palette one: bright-black on bright-black (100 + 90) hides
// the text it wraps. At the real sinks: an account name in the list, an sx.org proxy host on the settings screen, a
// log line that names a value.
const HIDDEN = '\x1b[100m\x1b[90mSECRET';
const HIDES = /\x1b\[100m\x1b\[90m/;

test('r2 #1: scrubLine drops a value\'s palette SGR (100 + 90 hides text): only the renderer\'s own colour is kept', async () => {
  const { scrubLine } = await import('../src/tui.js');
  assert.equal(scrubLine(HIDDEN), 'SECRET');
  assert.equal(scrubLine('a\x1b[1mb\x1b[0m'), 'ab', 'an SGR the renderer did not paint is not kept, whatever its colour');
});

test('r2 #1: an account name cannot hide text in the list (100 + 90)', () => {
  const frame = frameOf(tuiWith({ accounts: [{ name: HIDDEN, index: 0, type: 'oauth', quota: {}, status: 'active' }] }));
  assert.match(stripSgr(frame), /SECRET/, 'the name is drawn');
  assert.doesNotMatch(frame, HIDES);
});

test('r2 #1: an sx.org proxy host cannot hide text on the settings screen (100 + 90)', () => {
  const sx = { getMode: () => 'always', getProxy: () => ({ host: HIDDEN, port: 8080 }), isProvisioned: () => true };
  const tui = tuiWith({ sx });
  tui.mode = 'settings';
  tui.setIdx = 0;
  const frame = frameOf(tui);
  assert.match(stripSgr(frame), /SECRET/, 'the host is drawn');
  assert.doesNotMatch(frame, HIDES);
});

test('r2 #1: a log line keeps the renderer\'s colour and drops a value\'s (100 + 90)', () => {
  const tui = tuiWith();
  tui._addLog(`sx.org error: ${HIDDEN}`);
  assert.doesNotMatch(tui.log[0].msg, HIDES);
  assert.match(tui.log[0].msg, /SECRET/);
  tui.onRequestEnd('r1', { method: 'POST', path: '/v1/messages', account: 'a', status: 200, model: null, sessionId: 'abc123def' });
  assert.match(frameOf(tui), /\x1b\[\d+m/, 'the renderer still paints its own colour');
});

// #2: a string control (OSC; DCS, SOS, PM, APC) runs to ITS terminator (BEL for OSC, ESC \ or C1 ST for both) or the
// end of the value: an ESC inside it that is not ESC \ does not end it, so nothing after it is shown.
test('r2 #2: an ESC inside an OSC or DCS-family string does not end it: exact outputs', () => {
  const cases = /** @type {Array<[string, string]>} */ ([
    ['a\x1b]0;hidden\x1b(0PAYLOAD\x07b', 'ab'],          // the review's OSC case
    ['a\x1bP hidden\x1b(0PAYLOAD\x1b\\b', 'ab'],         // the review's DCS case
    ['a\x1b]0;x\x1b[31mPAYLOAD\x1b\\b', 'ab'],           // OSC, an interior CSI, then ST
    ['a\x9d0;x\x1b(0PAYLOAD\x9cb', 'ab'],                // C1 OSC, interior ESC, C1 ST
    ['a\x1b]0;x\x1b(0PAYLOAD', 'a'],                     // OSC with an interior ESC and no terminator
    ['a\x1b_x\x1b7PAYLOAD\x1b\\b', 'ab'],                // APC
    ['a\x90x\x1b[2JPAYLOAD\x9cb', 'ab'],                 // C1 DCS
    ['a\x1bXx\x1bPAYLOAD', 'a'],                         // SOS cut short after an interior ESC
    ['a\x1bPx\x07PAYLOAD\x1b\\b', 'ab'],                 // BEL does not end a DCS
    ['a\x1b]0;x\x1b', 'a'],                              // a lone ESC at the very end
  ]);
  for (const [input, want] of cases) assert.equal(terminalLine(input), want, JSON.stringify(input));
});

// #3: an outside value goes through the rule BEFORE it is cut to fit or through the old sanitizer, which would split
// an introducer off its payload and leave `]0;FAKE` as text.
const SPLIT = 'a\x1b]0;FAKE\x07b';

test('r2 #3: an account name\'s OSC goes whole before the name is cut to its column', () => {
  const frame = frameOf(tuiWith({ accounts: [{ name: SPLIT, index: 0, type: 'oauth', quota: {}, status: 'active' }] }));
  assert.doesNotMatch(stripSgr(frame), /FAKE|\]0;/);
  assert.match(stripSgr(frame), / ab /);
});

test('r2 #3: request fields lose a string control whole, not just its introducer (start, model, routed, end)', () => {
  const tui = tuiWith();
  tui.onRequestStart('r1', { method: 'POST', path: `/v1/${SPLIT}`, sessionId: null });
  tui.onRequestModel('r1', { model: `claude-\x1bPFAKE\x1b\\x` });
  tui.onRequestRouted('r1', { account: SPLIT });
  const r = tui.active.get('r1');
  assert.equal(r.path, '/v1/a b', 'each removed piece is one space, as sanitizeText leaves it');
  assert.equal(r.model, 'claude- x');
  assert.equal(r.account, 'a b');
  assert.doesNotMatch(stripSgr(frameOf(tui)), /FAKE|\]0;/);
  tui.onRequestEnd('r1', { method: 'POST', path: `/v1/${SPLIT}`, account: SPLIT, status: 200, model: `m${SPLIT}`, sessionId: null });
  assert.doesNotMatch(tui.log[0].msg, /FAKE|\]0;/);
});

// #4: a value that is not a plain object or an array (a boxed String) is cleaned too, colour ON.
test('r2 #4: colour on keeps no SGR from a boxed String in the payload', () => {
  const text = renderStatus(statusWith(new String('\x1b[31m123')), { color: true });
  assert.match(text, /123/);
  assert.doesNotMatch(text, /\x1b\[31m123/, 'the red came from the value');
});

test('r2 #4: terminalPayload: every printable coercion is cleaned (boxed primitives, a Date, a class instance)', () => {
  const at = new Date(0);
  class Row { constructor() { this.name = '\x1b[31mx'; } }
  const out = safeText.terminalPayload({ s: new String('\x1b[8ma'), n: new Number(2), b: new Boolean(true), at, row: new Row() });
  assert.deepEqual(out, { s: ' a', n: 2, b: true, at, row: { name: ' x' } }, 'a Date stays: the engine writes its text');
});

// #5: format characters that make text what it is stay; the bidi controls that reorder it go.
test('r2 #5 / r3 #3: ZWJ and ZWNJ stay; the bidi marks, embeddings, overrides and isolates go', () => {
  assert.equal(terminalLine('👩‍💻'), '👩‍💻', 'a ZWJ emoji sequence (U+200D)');
  assert.equal(terminalLine('می‌خواهم'), 'می‌خواهم', 'a ZWNJ inside a Persian word (U+200C)');
  assert.equal(terminalLine('שלום עולם'), 'שלום עולם', 'Hebrew');
  assert.equal(terminalLine('مرحبا'), 'مرحبا', 'Arabic');
  // RLM and ALM are strong right-to-left characters: around `123-456` they can draw it `456-123` (xreview r3 #3)
  assert.equal(terminalLine('a‎b‏c؜d'), 'abcd', 'LRM, RLM, ALM go');
  assert.equal(terminalLine('‏123-456‏'), '123-456');
  for (const f of ['‪', '‫', '‬', '‭', '‮', '⁦', '⁧', '⁨', '⁩']) {
    assert.equal(terminalLine(`a${f}b`), 'ab', `bidi control U+${f.codePointAt(0)?.toString(16)}`);
  }
  for (const f of ['​', '⁠', '﻿', '­', '\u{E0041}']) {
    assert.equal(terminalLine(`a${f}b`), 'ab', `invisible U+${f.codePointAt(0)?.toString(16)}`);
  }
});

// ── xreview r3 (PR 201) ─────────────────────────────────────────────────────

// #1: a C0 control inside a CSI is executed by a terminal and the CSI goes on (BEL, TAB, CR, LF ...; DEL is
// ignored); only CAN, SUB or ESC end it. So the whole CSI goes, through its final byte.
test('r3 #1: a CSI with a C0 inside goes whole, through its final byte: exact outputs', () => {
  const cases = /** @type {Array<[string, string]>} */ ([
    ['a\x1b[3\x071mSECRET', 'aSECRET'],     // BEL (the review's case)
    ['a\x1b[3\t1mSECRET', 'aSECRET'],       // TAB
    ['a\x1b[3\x7f1mSECRET', 'aSECRET'],     // DEL
    ['a\x1b[3\r\n1mSECRET', 'aSECRET'],     // CR LF: executed, and never a line of their own
    ['a\x1b[\x0731;1\x07mX', 'aX'],          // several, around the parameters
    ['a\x1b[1 \x07qX', 'aX'],               // between an intermediate and the final byte (DECSCUSR)
    ['a\x9b3\x071mX', 'aX'],                // 8-bit CSI
    ['a\x1b[3\x071', 'a'],                  // cut short after a C0
    ['a\x1b[3\x181mX', 'a1mX'],             // CAN cancels it: what follows is text, as a terminal prints it
    ['a\x1b[3\x1a1mX', 'a1mX'],             // SUB too
    ['a\x1b[3\x1b[1mX', 'aX'],              // ESC starts the next sequence
  ]);
  for (const [input, want] of cases) assert.equal(terminalLine(input), want, JSON.stringify(input));
  assert.equal(terminalLine('a\x1b[3\x071mb', { sgr: safeText.sgrPalette(['31']) }), 'ab', 'an SGR with a C0 inside is not a palette SGR');
});

// #2: the reason a remote switch answers with goes through the line rule BEFORE it is cut to 60.
test('r3 #2: an ineligible remote switch quotes its reason without an OSC or DCS payload, across the 60 cap too', async () => {
  const reasons = [
    '\x1b]0;FAKE\x07disabled',
    '\x1bPFAKE\x1b\\disabled',
    `${'x'.repeat(55)}\x1b]0;FAKE\x07 tail`,    // the OSC straddles the cap
    `${'x'.repeat(58)}\x1b]0;FAKE\x07`,         // the cap falls inside the OSC
    `${'x'.repeat(57)}\x1bPFAKE\x1b\\`,         // and inside a DCS
  ];
  for (const reason of reasons) {
    const tui = tuiWith();
    tui.applySwitch = async () => ({ account: 'a', eligible: false, reason });
    await tui._doSwitchRemote({ name: 'a' });
    const shown = stripSgr(paintFree(tui.log[0].msg));
    assert.match(shown, /^Switched to "a" — it is /, JSON.stringify(reason));
    assert.doesNotMatch(shown, /FAKE|\]0|\bP?FA|[\x00-\x1f\x7f-\x9f]/, JSON.stringify(reason));
    assert.ok(shown.length <= 'Switched to "a" — it is '.length + 60, `${shown.length}: ${JSON.stringify(reason)}`);
  }
});
const paintFree = (/** @type {string} */ s) => s.split(MARK).join('');

// #4: no paint mark in a real frame: a row cut to fit, a replayed log entry (the login link is in
// tui-login-panel.test.js). frameOf checks every frame in this file; these draw the shapes the review named.
test('r3 #4: a truncated row and a replayed log entry reach the frame without a paint mark', () => {
  const tui = tuiWith({ accounts: [{ name: `${'n'.repeat(300)}@example.com`, index: 0, type: 'oauth', quota: {}, status: 'active' }] });
  tui._addLog(`${'w'.repeat(400)} \x1b[31mvalue`);   // wider than the frame: cut by fitLine
  tui.onRequestEnd('r1', { method: 'POST', path: '/v1/messages', account: 'a', status: 200, model: 'claude-x', effort: 'high', sessionId: 'abc123def' });
  assert.ok(tui.log[0].msg.includes(MARK), 'the stored log entry carries marks (control: the frame must take them off)');
  const frame = frameOf(tui);
  assert.match(stripSgr(frame), /wwww/, 'the long entry is drawn');
  assert.match(stripSgr(frame), /claude-x/, 'the request entry is replayed');
  assert.ok(!frame.includes(MARK));
});

test('r3 #4: the paint mark is an SGR of four ten-digit numbers, drawn per process', () => {
  assert.match(MARK, /^\x1b\[\d{10};\d{10};\d{10};\d{10}m$/);
});

// #5 (informational): the string-control cases the review found right, pinned.
test('r3 #5: 8-bit ST inside a 7-bit OSC, nested introducers, a trailing lone ESC: exact outputs', () => {
  const cases = /** @type {Array<[string, string]>} */ ([
    ['a\x1b]0;x\x9cb', 'ab'],                 // 7-bit OSC, 8-bit ST
    ['a\x9d0;x\x1b\\b', 'ab'],               // 8-bit OSC, 7-bit ST
    ['a\x1bPx\x9cb', 'ab'],                   // 7-bit DCS, 8-bit ST
    ['a\x1b]0;x\x1b]0;y\x07b', 'ab'],         // an OSC inside an OSC: the first BEL ends both
    ['a\x1bPx\x1bPy\x1b\\b', 'ab'],           // a DCS inside a DCS: the first ST
    ['a\x1b]0;x\x90y\x07b', 'ab'],            // a C1 DCS introducer inside an OSC
    ['a\x1bPx\x1b]0;y\x07z\x1b\\b', 'ab'],    // an OSC inside a DCS: BEL does not end the DCS
    ['a\x1b', 'a'],                           // a lone ESC at the end
    ['a\x1bPx\x1b', 'a'],                     // ... inside a DCS
    ['a\x1b[31m\x1b', 'a'],
  ]);
  for (const [input, want] of cases) assert.equal(terminalLine(input), want, JSON.stringify(input));
});

// The walker (terminalControlAt, for truncate) and the line rule (TERMINAL_CONTROL) remove the same spans.
function walk(/** @type {string} */ s, /** @type {boolean} */ keepSgr) {
  let out = '';
  for (let i = 0; i < s.length;) {
    const c = safeText.terminalControlAt(s, i);
    if (c) { out += keepSgr && c.sgr ? c.text : '|'; i += c.text.length; continue; }
    const cp = /** @type {number} */ (s.codePointAt(i));
    const len = cp > 0xffff ? 2 : 1;
    out += s.slice(i, i + len);
    i += len;
  }
  return out;
}

test('r3 #5: terminalControlAt walks exactly the spans TERMINAL_CONTROL removes (fixed cases and 3000 generated ones)', () => {
  const alphabet = ['\x1b', '[', ']', 'P', '_', '\\', '\x07', '\x9c', '\x9b', '\x9d', '\x90', 'm', '1', ';', 'a', '(', '0',
    '\x18', '\x1a', '\t', '\x7f', '\r', '‍', '‌', '‮', '‏', '😀', '\u{E0041}', '\ud800', ' ', '~'];
  let seed = 201;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648);
  const inputs = [PAY, HIDDEN, SPLIT, 'a\x1b[3\x071mSECRET', 'a\x1b]0;hidden\x1b(0PAYLOAD\x07b', 'a\x1bP hidden\x1b(0PAYLOAD\x1b\\b'];
  for (let n = 0; n < 3000; n++) {
    let s = '';
    for (let len = 1 + (next() % 14); len > 0; len--) s += alphabet[next() % alphabet.length];
    inputs.push(s);
  }
  for (const s of inputs) {
    assert.equal(walk(s, false), terminalLine(s, { replacement: '|' }), JSON.stringify(s));
    assert.equal(walk(s, true), terminalLine(s, { replacement: '|', sgr: () => true }), `sgr kept: ${JSON.stringify(s)}`);
  }
});

// r3 follow-up: a C0 control (or DEL) between ESC and the rest of its sequence is executed by a terminal and the
// sequence goes on, as in a CSI (r3 #1): a two-character command goes through its final byte, and an ESC that a C0
// separates from `[ ] P ^ _ X` still opens that CSI or string. CAN, SUB and ESC still end it.
test('r3: a C0 or DEL inside a two-character ESC command, or before an introducer, does not split it: exact outputs', () => {
  const cases = /** @type {Array<[string, string]>} */ ([
    ['a\x1b(\x070b', 'ab'],                  // designate G0, BEL between the intermediate and the final
    ['a\x1b\x07(0b', 'ab'],                  // BEL between ESC and the intermediate
    ['a\x1b(\x7f0b', 'ab'],                  // DEL
    ['a\x1b\x7f7b', 'ab'],                   // DEL before the final (save cursor)
    ['a\x1b\t\r#8b', 'ab'],                  // TAB CR, then DECALN
    ['a\x1b\x07]0;FAKE\x07b', 'ab'],         // ESC BEL ] is still an OSC: its payload goes too
    ['a\x1b\x07[31mb', 'ab'],                // ... and ESC BEL [ a CSI
    ['a\x1b\x07PFAKE\x1b\\b', 'ab'],         // ... and ESC BEL P a DCS
    ['a\x1b\x18(0b', 'a(0b'],                // CAN cancels: what follows is text
    ['a\x1b(\x1a0b', 'a0b'],                 // SUB too
    ['a\x1b\x07', 'a'],                      // cut short
  ]);
  for (const [input, want] of cases) assert.equal(terminalLine(input), want, JSON.stringify(input));
  assert.equal(terminalLine('a\x1b\x07[31mb', { sgr: safeText.sgrPalette(['31']) }), 'ab', 'not a palette SGR');
});

// ── xreview r4 (PR 201) ─────────────────────────────────────────────────────

// #1: CSI-ignore. After an intermediate (0x20-0x2F), a parameter byte (0x30-0x3F) puts a VT parser into
// csi_ignore, which still runs to the final byte (0x40-0x7E): the whole sequence goes, in both introducer forms.
test('r4 #1: a CSI with a parameter after an intermediate (csi_ignore) goes whole, through its final byte', () => {
  const cases = /** @type {Array<[string, string]>} */ ([
    ['a\x1b[1 2mSECRET', 'aSECRET'],        // the review's case
    ['a\x9b1 2mSECRET', 'aSECRET'],         // 8-bit CSI
    ['a\x1b[1 2\x07mX', 'aX'],              // BEL inside the ignored tail
    ['a\x9b1 2\x7fmX', 'aX'],               // DEL inside it
    ['a\x1b[1 2\tm\x1b[1 ;mX', 'aX'],       // TAB; two of them
    ['a\x1b[?1:2 3mX', 'aX'],               // `:` and a private marker
    ['a\x1b[1 2\x18mX', 'amX'],             // CAN cancels: what follows is text
    ['a\x9b1 2\x1amX', 'amX'],              // SUB
    ['a\x1b[1 2\x1b[1mX', 'aX'],            // ESC: the next sequence
    ['a\x1b[1 23', 'a'],                    // cut short at the end of the value
    ['a\x9b1 2;3', 'a'],
  ]);
  for (const [input, want] of cases) assert.equal(terminalLine(input), want, JSON.stringify(input));
  assert.equal(terminalLine('a\x1b[1 2mX', { sgr: () => true }), 'aX', 'csi_ignore is never a kept SGR');
});

// #2: terminalLine against a REFERENCE: the VT500-series parser of vt100.net (Paul Williams, "A parser for DEC's
// ANSI-compatible video terminals", the state diagram), written out state by state here, independently of
// src/safe-text.js. It prints only what a terminal prints: a character that reaches `print` in ground.
//
// On top of the diagram, the choices this repo made; each HIDES MORE than the diagram, never less:
//   (a) HOLD (xreview r2 #2): a string control (OSC; DCS, SOS, PM, APC) is hidden to ITS OWN terminator (OSC: BEL
//       or ST; the others: ST; ST is ESC \ or 0x9C) or the end of the value. A terminal aborts one at an ESC, CAN,
//       SUB or C1 and prints what follows; that text is hidden here until the terminator. While a hold is open
//       the parser still runs, so a sequence the hold ends inside of is hidden to its end too.
//   (b) in ground, \p{Cf} other than ZWJ and ZWNJ, and \p{Cs}, are not printed (xreview r2 #5, r3 #3); C0, DEL
//       and C1 are never printed (a terminal executes them; nothing is drawn either way).
//   (c) the diagram is for bytes: a code point U+00A0 or above inside a sequence is, here, the final byte of an
//       ESC command (escape, escape_intermediate), an ignored byte of a CSI (csi_ignore) and payload of a string,
//       so it is hidden with the sequence rather than ending it and being drawn.
// `vt500(s, { hold: false })` is the diagram with (b) and (c) only: the test checks that terminalLine prints a
// SUBSET of what it prints, position for position, on every input.
const isC0x = (/** @type {number} */ c) => c <= 0x17 || c === 0x19 || (c >= 0x1c && c <= 0x1f);   // executed in a sequence
const STRING_STATES = new Set(['osc_string', 'dcs_entry', 'dcs_param', 'dcs_intermediate', 'dcs_passthrough', 'dcs_ignore', 'sos_pm_apc_string']);

/** @param {string} s @param {{ hold?: boolean, keepSgr?: boolean }} [opts] */
function vt500(s, { hold: useHold = true, keepSgr = false } = {}) {
  let state = 'ground';
  /** @type {null | 'osc' | 'str'} */
  let hold = null;
  let holdEsc = false;
  let escAt = -1;
  let out = '';
  /** @type {number[]} */
  const printed = [];
  for (let i = 0; i < s.length;) {
    const c = /** @type {number} */ (s.codePointAt(i));
    const len = c > 0xffff ? 2 : 1;
    const ch = s.slice(i, i + len);
    const held = hold !== null;
    let closes = false;
    if (held) {
      closes = c === 0x9c || (holdEsc && c === 0x5c) || (hold === 'osc' && c === 0x07);
      holdEsc = c === 0x1b;
    }
    const from = state;
    // "anywhere" transitions
    if (c === 0x18 || c === 0x1a) state = 'ground';
    else if (c === 0x1b) { state = 'escape'; escAt = i; }
    else if (c === 0x9b) state = 'csi_entry';
    else if (c === 0x9d) state = 'osc_string';
    else if (c === 0x90) state = 'dcs_entry';
    else if (c === 0x98 || c === 0x9e || c === 0x9f) state = 'sos_pm_apc_string';
    else if (c >= 0x80 && c <= 0x9f) state = 'ground';          // the other C1, ST (0x9C) among them: executed
    else {
      const wide = c >= 0xa0;                                     // (c)
      switch (state) {
        case 'ground':
          if (c >= 0x20 && c !== 0x7f && !held
            && !(wide && /^[\p{Cf}\p{Cs}]$/u.test(ch) && c !== 0x200c && c !== 0x200d)) { out += ch; printed.push(i); }   // (b)
          break;
        case 'escape':
          if (isC0x(c) || c === 0x7f) break;
          if (c >= 0x20 && c <= 0x2f) state = 'escape_intermediate';
          else if (c === 0x5b) state = 'csi_entry';
          else if (c === 0x5d) state = 'osc_string';
          else if (c === 0x50) state = 'dcs_entry';
          else if (c === 0x58 || c === 0x5e || c === 0x5f) state = 'sos_pm_apc_string';
          else state = 'ground';                                  // esc_dispatch (0x30-0x7E; (c) for wide)
          break;
        case 'escape_intermediate':
          if (isC0x(c) || c === 0x7f || (c >= 0x20 && c <= 0x2f)) break;
          state = 'ground';                                       // esc_dispatch
          break;
        case 'csi_entry':
        case 'csi_param':
        case 'csi_intermediate':
        case 'csi_ignore':
          if (isC0x(c) || c === 0x7f) break;                     // execute / ignore, stay
          if (c >= 0x40 && c <= 0x7e) {                          // csi_dispatch, or the end of csi_ignore
            if (keepSgr && state !== 'csi_ignore' && !held && /^\x1b\[[0-9;]*m$/.test(s.slice(escAt, i + 1))) out += s.slice(escAt, i + 1);
            state = 'ground';
          } else if (wide) state = 'csi_ignore';                 // (c)
          else if (state === 'csi_ignore') { /* 0x20-0x3F ignored */ }
          else if (c >= 0x20 && c <= 0x2f) state = 'csi_intermediate';
          else if (state === 'csi_intermediate') state = 'csi_ignore';        // a parameter after an intermediate
          else if (c === 0x3a || (state === 'csi_param' && c >= 0x3c)) state = 'csi_ignore';
          else state = 'csi_param';
          break;
        case 'osc_string':
          if (c === 0x07) state = 'ground';                      // xterm: BEL ends an OSC
          break;
        case 'dcs_entry':
        case 'dcs_param':
        case 'dcs_intermediate':
          if (isC0x(c) || c === 0x7f) break;
          if (c >= 0x40 && c <= 0x7e) state = 'dcs_passthrough';
          else if (wide) state = 'dcs_ignore';
          else if (c >= 0x20 && c <= 0x2f) state = 'dcs_intermediate';
          else if (state === 'dcs_intermediate' || c === 0x3a || (state === 'dcs_param' && c >= 0x3c)) state = 'dcs_ignore';
          else state = 'dcs_param';
          break;
        default:                                                  // dcs_passthrough, dcs_ignore, sos_pm_apc_string: to ST
          break;
      }
    }
    void from;
    if (closes) hold = null;
    if (useHold && hold === null && STRING_STATES.has(state)) { hold = state === 'osc_string' ? 'osc' : 'str'; holdEsc = false; }   // (a)
    i += len;
  }
  return { out, printed };
}

const HOSTILE = ['\x1b', '[', ']', 'P', '^', '_', 'X', '(', '#', '\\', '\x07', '\x18', '\x1a', '\x7f', '\x9b', '\x9c', '\x9d',
  '\x90', '\x98', '0', '1', '2', '9', ';', ':', '?', ' ', '/', 'a', 'b', 'm', 'q', '~', '\t', '\r', '\n',
  '\u200d', '\u200c', '\u202e', 'é', '日', '\ud800', '😀'];

/** `n` strings of 1-24 characters from HOSTILE, the same ones every run. */
function hostileStrings(/** @type {number} */ n) {
  let seed = 4;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648);
  const all = [];
  for (let k = 0; k < n; k++) {
    let s = '';
    for (let len = 1 + (next() % 24); len > 0; len--) s += HOSTILE[(next() >> 8) % HOSTILE.length];
    all.push(s);
  }
  return all;
}

test('r4 #2: the reference parser itself, on the cases this file pins', () => {
  // the diagram's own shapes, so a wrong reference cannot agree with a wrong terminalLine by accident
  const cases = /** @type {Array<[string, string, string]>} */ ([
    // input, with the hold (a), the bare diagram
    ['a\x1b[31mb', 'ab', 'ab'],
    ['a\x1b[1 2mSECRET', 'aSECRET', 'aSECRET'],
    ['a\x1b[3\x071mSECRET', 'aSECRET', 'aSECRET'],
    ['a\x1b[3\x181mX', 'a1mX', 'a1mX'],
    ['a\x1b(\x070b', 'ab', 'ab'],
    ['a\x1b\x18(0b', 'a(0b', 'a(0b'],
    ['a\x1b]0;t\x07b', 'ab', 'ab'],
    ['a\x1bPq\x1b\\b', 'ab', 'ab'],
    ['a\x1bPx\x07y\x1b\\b', 'ab', 'ab'],                         // BEL does not end a DCS
    ['a\x1b]0;hidden\x1b(0PAYLOAD\x07b', 'ab', 'aPAYLOADb'],    // (a): a terminal aborts the OSC at ESC
    ['a\x1b]0;x\x18PAYLOAD\x07b', 'ab', 'aPAYLOADb'],           // (a): ... and at CAN
    ['a\x1b]0;x\x9bPAYLOAD\x07b', 'ab', 'aAYLOADb'],            // (a): ... and at a C1 CSI (whose final byte is P)
    ['a\x1b]x\x1b[1\x07;2mX', 'aX', 'aX'],                       // the hold ends inside a CSI: hidden to its end
    ['a\x1b]x\x1bPyy\x07zz\x1b\\b', 'ab', 'ab'],                 // the hold ends inside a DCS: hidden to its ST
    ['a\x1b[31éb', 'a', 'a'],                                     // (c)
    ['a\u202eb\u200dc', 'ab\u200dc', 'ab\u200dc'],                                    // (b)
  ]);
  for (const [input, held, bare] of cases) {
    assert.equal(vt500(input).out, held, `held ${JSON.stringify(input)}`);
    assert.equal(vt500(input, { hold: false }).out, bare, `bare ${JSON.stringify(input)}`);
  }
});

test('r4 #2: terminalLine prints exactly what the reference prints, and never more than a VT500 does (5000 hostile strings)', () => {
  const inputs = [...hostileStrings(5000), PAY, HIDDEN, SPLIT];
  /** @type {string[]} */
  const wrong = [];
  for (const s of inputs) {
    const ref = vt500(s);
    if (terminalLine(s) !== ref.out) wrong.push(`${JSON.stringify(s)}: ${JSON.stringify(terminalLine(s))} vs ${JSON.stringify(ref.out)}`);
    else if (terminalLine(s, { sgr: () => true }) !== vt500(s, { keepSgr: true }).out) wrong.push(`sgr kept ${JSON.stringify(s)}`);
    const bare = new Set(vt500(s, { hold: false }).printed);
    assert.ok(ref.printed.every((i) => bare.has(i)), `the hold shows what a VT500 hides: ${JSON.stringify(s)}`);
  }
  assert.deepEqual(wrong.slice(0, 12), [], `${wrong.length} of ${inputs.length} differ`);
});
