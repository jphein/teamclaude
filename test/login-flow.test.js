import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { isRemoteSession, codeRace, pasteFromTerminal, openBrowserPrivately, privatePageDir, sweepStalePages, safeParent, STALE_PAGE_MS } from '../src/login-flow.js';
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync, readFileSync, statSync, existsSync, readdirSync, chmodSync, rmSync, utimesSync, lutimesSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The pieces both OAuth logins share: whether a browser opened here would be
// one anybody sees, and the race between the browser's redirect and a paste.
// Every race here is driven by hand: a listener is a promise the test settles,
// so nothing waits on a clock.

test('remote session: an SSH environment is remote on any platform', () => {
  assert.equal(isRemoteSession({ SSH_CONNECTION: '10.0.0.2 51000 10.0.0.1 22' }, 'darwin'), true);
  assert.equal(isRemoteSession({ SSH_TTY: '/dev/pts/3', DISPLAY: ':0' }, 'linux'), true);
});

test('remote session: Linux with no display server is remote, with one it is not', () => {
  assert.equal(isRemoteSession({}, 'linux'), true);
  assert.equal(isRemoteSession({ DISPLAY: ':0' }, 'linux'), false);
  assert.equal(isRemoteSession({ WAYLAND_DISPLAY: 'wayland-0' }, 'linux'), false);
});

test('remote session: the override wins over what the environment shows, in either spelling', () => {
  // A server a service started inside tmux, attached over SSH later.
  assert.equal(isRemoteSession({ TEAMCLAUDE_REMOTE: '1' }, 'darwin'), true);
  assert.equal(isRemoteSession({ TEAMROUTER_REMOTE: '0', SSH_CONNECTION: '10.0.0.2 51000 10.0.0.1 22' }, 'linux'), false);
  // Anything else leaves it to the environment.
  assert.equal(isRemoteSession({ TEAMCLAUDE_REMOTE: '', SSH_TTY: '/dev/pts/3' }, 'darwin'), true);
  assert.equal(isRemoteSession({ TEAMCLAUDE_REMOTE: 'yes' }, 'darwin'), false);
});

test('remote session: macOS and Windows without SSH are local, display or not', () => {
  assert.equal(isRemoteSession({}, 'darwin'), false);
  assert.equal(isRemoteSession({}, 'win32'), false);
});

/** A listener the test settles itself. */
function manualListener() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const parseCode = text => {
  const t = text.trim();
  if (!t) return null;
  if (t === 'bad') throw new Error('not a code');
  return { code: t, via: 'paste' };
};

test('race: a paste wins while the listener waits, and the listener is closed once', async () => {
  const listener = manualListener();
  let closed = 0;
  const race = codeRace({ listener: listener.promise, parse: parseCode, timeoutMs: 0, onSettle: () => closed++ });
  assert.equal(race.submit('abc'), true);
  assert.deepEqual(await race.result, { code: 'abc', via: 'paste' });
  assert.equal(closed, 1);
  // The browser arriving late changes nothing, and nor does a second paste.
  listener.resolve({ code: 'late', via: 'listener' });
  await race.settled;
  assert.equal(race.submit('again'), false);
  assert.equal(closed, 1);
});

test('race: the listener wins, and a paste after it is ignored', async () => {
  const listener = manualListener();
  let closed = 0;
  const race = codeRace({ listener: listener.promise, parse: parseCode, timeoutMs: 0, onSettle: () => closed++ });
  listener.resolve({ code: 'abc', via: 'listener' });
  assert.deepEqual(await race.result, { code: 'abc', via: 'listener' });
  assert.equal(race.submit('xyz'), false);
  assert.equal(closed, 1);
});

test('race: a paste that cannot be used throws and leaves the race running', async () => {
  const race = codeRace({ listener: null, parse: parseCode, timeoutMs: 0 });
  assert.throws(() => race.submit('bad'), /not a code/);
  assert.equal(race.submit('   '), false, 'an empty paste is nothing, not an error');
  assert.equal(race.submit('good'), true);
  assert.deepEqual(await race.result, { code: 'good', via: 'paste' });
});

test('race: cancelling rejects as AbortError and closes the listener', async () => {
  const listener = manualListener();
  const controller = new AbortController();
  let closed = 0;
  const race = codeRace({ listener: listener.promise, parse: parseCode, signal: controller.signal, timeoutMs: 0, onSettle: () => closed++ });
  controller.abort();
  await assert.rejects(race.result, err => err.name === 'AbortError' && /cancelled/.test(err.message));
  assert.equal(closed, 1);
  assert.equal(race.submit('abc'), false);
});

test('race: an abort with a reason rejects with that reason', async () => {
  const controller = new AbortController();
  const race = codeRace({ parse: parseCode, signal: controller.signal, timeoutMs: 0 });
  controller.abort(new Error('No authorization code provided'));
  await assert.rejects(race.result, /No authorization code provided/);
});

test('race: a signal aborted before the race starts settles it at once', async () => {
  const controller = new AbortController();
  controller.abort();
  let closed = 0;
  const race = codeRace({ parse: parseCode, signal: controller.signal, timeoutMs: 0, onSettle: () => closed++ });
  assert.equal(closed, 1, 'the listener is closed before the race is even returned');
  await assert.rejects(race.result, { name: 'AbortError' });
});

test('race: a listener that fails (the browser reported an OAuth error) fails the race', async () => {
  const listener = manualListener();
  const race = codeRace({ listener: listener.promise, parse: parseCode, timeoutMs: 0 });
  listener.reject(new Error('OAuth error: access_denied'));
  await assert.rejects(race.result, /access_denied/);
});

test('paste prompt: a refused paste is reported and asked for again', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let said = '';
  output.on('data', d => { said += d; });
  const race = codeRace({ parse: parseCode, timeoutMs: 0 });
  let ended = 0;
  pasteFromTerminal({ submit: race.submit, settled: race.settled, prompt: 'code: ', onEnd: () => ended++, input, output });
  input.write('bad\n');
  input.write('\n');
  input.write('good\n');
  assert.deepEqual(await race.result, { code: 'good', via: 'paste' });
  assert.match(said, /not a code/);
  assert.equal((said.match(/code: /g) || []).length, 3, 'asked once per line until one was taken');
  assert.equal(ended, 0, 'a taken paste is not the end of input');
});

test('paste prompt: the end of input is handed to the caller, who cancels', async () => {
  const input = new PassThrough();
  const controller = new AbortController();
  const race = codeRace({ parse: parseCode, signal: controller.signal, timeoutMs: 0 });
  pasteFromTerminal({ submit: race.submit, settled: race.settled, prompt: '', onEnd: () => controller.abort(), input, output: new PassThrough() });
  input.end();
  await assert.rejects(race.result, { name: 'AbortError' });
});

test('paste prompt: closes when the browser wins, without calling onEnd', async () => {
  const input = new PassThrough();
  const listener = manualListener();
  const race = codeRace({ listener: listener.promise, parse: parseCode, timeoutMs: 0 });
  let ended = 0;
  pasteFromTerminal({ submit: race.submit, settled: race.settled, prompt: '', onEnd: () => ended++, input, output: new PassThrough() });
  listener.resolve({ code: 'abc', via: 'listener' });
  await race.settled;
  await new Promise(r => setImmediate(r));
  assert.equal(ended, 0);
  // A line typed after the close reaches nobody.
  input.write('late\n');
  assert.deepEqual(await race.result, { code: 'abc', via: 'listener' });
});

// ── openBrowserPrivately (security scan 12-11 F20) ──

/**
 * A stand-in xdg-open first on PATH: it records its arguments, and copies the page it was handed (with its mode and
 * its directory's) while the page is still there. Returns where those land.
 */
function recordingOpener(t) {
  const bin = mkdtempSync(join(tmpdir(), 'tc-f20-bin-'));
  const rec = join(bin, 'rec');
  writeFileSync(join(bin, 'xdg-open'), [
    '#!/bin/sh',
    'printf "%s\\n" "$@" > "$REC.argv.tmp"',
    'f=$(printf "%s" "$1" | sed "s#^file://##")',
    'cat "$f" > "$REC.page" 2>/dev/null',
    'stat -c "%a" "$f" "$(dirname "$f")" > "$REC.mode" 2>/dev/null',
    'mv "$REC.argv.tmp" "$REC.argv"',
    '',
  ].join('\n'), { mode: 0o755 });
  const prev = { PATH: process.env.PATH, REC: process.env.REC };
  process.env.PATH = `${bin}:${process.env.PATH}`;
  process.env.REC = rec;
  t.after(() => {
    process.env.PATH = prev.PATH;
    if (prev.REC === undefined) delete process.env.REC; else process.env.REC = prev.REC;
    rmSync(bin, { recursive: true, force: true });
  });
  return { rec, bin };
}

async function until(pred, ms = 5000) {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
}

const linuxOnly = { skip: process.platform !== 'linux' && 'xdg-open is the Linux opener' };

test('F20: the opener is handed a private page, never the link; the page forwards to it and goes when asked', linuxOnly, async (t) => {
  const { rec } = recordingOpener(t);
  const dir = mkdtempSync(join(tmpdir(), 'tc-f20-run-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const link = 'https://callback.example/_rest/OAuth2:auth?client_id=c&redirect_uri=polltoken:poll-fixture&x="<y>"';
  const remove = openBrowserPrivately(link, { dir });
  await until(() => existsSync(`${rec}.argv`));
  const argv = readFileSync(`${rec}.argv`, 'utf8').trim().split('\n');
  assert.equal(argv.length, 1);
  assert.ok(!argv[0].includes('poll-fixture'), 'the poll token is not on the command line');
  assert.match(argv[0], /^file:\/\//);
  const page = fileURLToPath(argv[0]);
  assert.ok(page.startsWith(dir + '/'), 'made where it was asked');
  assert.deepEqual(readFileSync(`${rec}.mode`, 'utf8').trim().split('\n'), ['600', '700'], 'the page is 0600 in a 0700 directory');
  const html = readFileSync(`${rec}.page`, 'utf8');
  const href = new URL(link).href.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  assert.ok(html.includes(`<meta http-equiv="refresh" content="0;url=${href}">`), html);
  assert.ok(html.includes('polltoken:poll-fixture'), 'the page carries the link');
  assert.ok(!/<y>|"<|>"/.test(html.replace(/<[a-z!/][^<>]*>/gi, '')), 'nothing in the link becomes markup');
  assert.ok(existsSync(page), 'kept until the caller is done');
  remove();
  assert.equal(existsSync(page), false);
  assert.deepEqual(readdirSync(dir), [], 'its directory goes too');
  remove();
});

test('F20: a link that is not http(s) opens nothing and leaves no page', linuxOnly, async (t) => {
  const { rec } = recordingOpener(t);
  const dir = mkdtempSync(join(tmpdir(), 'tc-f20-run-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const realErr = console.error;
  const said = [];
  console.error = (m) => said.push(String(m));
  try {
    const remove = openBrowserPrivately('javascript:alert(1)', { dir });
    remove();
  } finally {
    console.error = realErr;
  }
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(readdirSync(dir), []);
  assert.equal(existsSync(`${rec}.argv`), false, 'no opener ran');
  assert.match(said.join('\n'), /refusing a javascript: link/);
});

test('F20: the page goes in XDG_RUNTIME_DIR only when no one else may enter it', { skip: typeof process.getuid !== 'function' && 'no uids here' }, () => {
  const run = mkdtempSync(join(tmpdir(), 'tc-f20-xdg-'));
  try {
    chmodSync(run, 0o700);
    assert.equal(privatePageDir({ XDG_RUNTIME_DIR: run }), run);
    chmodSync(run, 0o755);
    assert.equal(privatePageDir({ XDG_RUNTIME_DIR: run }), tmpdir(), 'a directory others may enter is not used');
    assert.equal(privatePageDir({ XDG_RUNTIME_DIR: join(run, 'missing') }), tmpdir());
    assert.equal(privatePageDir({}), tmpdir());
    assert.equal(statSync(run).isDirectory(), true);
  } finally {
    rmSync(run, { recursive: true, force: true });
  }
});

test('F20 r1: on Windows nothing is opened and no page is written', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tc-f20-win-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const real = Object.getOwnPropertyDescriptor(process, 'platform');
  const realErr = console.error;
  const said = [];
  Object.defineProperty(process, 'platform', { value: 'win32' });
  console.error = (m) => said.push(String(m));
  try {
    openBrowserPrivately('https://callback.example/a?redirect_uri=polltoken:p', { dir })();
  } finally {
    Object.defineProperty(process, 'platform', real);
    console.error = realErr;
  }
  assert.deepEqual(readdirSync(dir), []);
  assert.match(said.join('\n'), /not handed to a browser/);
});

test('F20 r4: the page goes by itself once the browser has had time to read it', linuxOnly, async (t) => {
  recordingOpener(t);
  const dir = mkdtempSync(join(tmpdir(), 'tc-f20-ttl-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // A leftover from a run that ended on a signal, older than the poll token: opening a page sweeps it.
  const left = join(dir, 'teamclaude-open-left');
  mkdirSync(left, { mode: 0o700 });
  const past = (Date.now() - STALE_PAGE_MS - 60_000) / 1000;
  utimesSync(left, past, past);
  openBrowserPrivately('https://callback.example/a?redirect_uri=polltoken:p', { dir, ttlMs: 150 });
  assert.equal(readdirSync(dir).length, 1, 'up, and the leftover is gone');
  assert.equal(existsSync(left), false);
  await until(() => readdirSync(dir).length === 0, 3000);
});

test('F20 r4: a page left behind (a process ended on a signal) is swept once the poll token has lapsed, and only ours', { skip: typeof process.getuid !== 'function' && 'no uids here' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'tc-f20-sweep-'));
  try {
    const old = join(dir, 'teamclaude-open-old');
    const fresh = join(dir, 'teamclaude-open-new');
    const other = join(dir, 'something-else');
    for (const d of [old, fresh, other]) { mkdirSync(d, { mode: 0o700 }); writeFileSync(join(d, 'open.html'), 'x', { mode: 0o600 }); }
    const target = mkdtempSync(join(tmpdir(), 'tc-f20-target-'));
    symlinkSync(target, join(dir, 'teamclaude-open-link'));
    const past = (Date.now() - STALE_PAGE_MS - 60_000) / 1000;
    for (const d of [old, other]) utimesSync(d, past, past);
    lutimesSync(join(dir, 'teamclaude-open-link'), past, past);   // old too: only being a link keeps it
    sweepStalePages(dir);
    assert.deepEqual(readdirSync(dir).sort(), ['something-else', 'teamclaude-open-link', 'teamclaude-open-new']);
    assert.equal(existsSync(target), true, 'a link is not followed');
    rmSync(target, { recursive: true, force: true });
    sweepStalePages(join(dir, 'missing'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('F20 r5: no page and no sweep where other users could change the directory; sticky and private dirs are fine', { skip: typeof process.getuid !== 'function' && 'no uids here' }, async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'tc-f20-parent-'));
  t.after(() => { chmodSync(base, 0o700); rmSync(base, { recursive: true, force: true }); });
  const past = (Date.now() - STALE_PAGE_MS - 60_000) / 1000;
  const leftover = (dir) => { const l = join(dir, 'teamclaude-open-left'); mkdirSync(l, { mode: 0o700 }); utimesSync(l, past, past); return l; };

  // Shared and not sticky: anyone could rename entries here.
  const shared = join(base, 'shared');
  mkdirSync(shared);
  chmodSync(shared, 0o777);
  const l1 = leftover(shared);
  assert.equal(safeParent(shared), null);
  sweepStalePages(shared);
  assert.equal(existsSync(l1), true, 'not swept');
  const realErr = console.error;
  const said = [];
  console.error = (m) => said.push(String(m));
  try {
    openBrowserPrivately('https://callback.example/a?redirect_uri=polltoken:p', { dir: shared })();
  } finally {
    console.error = realErr;
  }
  assert.deepEqual(readdirSync(shared), ['teamclaude-open-left'], 'no page written');
  assert.match(said.join('\n'), /other users can change/);

  // Private itself, but under that shared one: the path to it could be swapped.
  const under = join(shared, 'mine');
  mkdirSync(under, { mode: 0o700 });
  assert.equal(safeParent(under), null);

  // Sticky, like /tmp: fine, and leftovers there are swept.
  const sticky = join(base, 'sticky');
  mkdirSync(sticky);
  chmodSync(sticky, 0o1777);
  const l2 = leftover(sticky);
  assert.equal(safeParent(sticky), realpathSync(sticky));
  sweepStalePages(sticky);
  assert.equal(existsSync(l2), false, 'swept');

  // Reached through a link: judged, and used, by its real path.
  const link = join(base, 'link');
  symlinkSync(sticky, link);
  assert.equal(safeParent(link), realpathSync(sticky));
  const viaShared = join(base, 'link2');
  symlinkSync(shared, viaShared);
  assert.equal(safeParent(viaShared), null);
});
