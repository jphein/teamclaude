// Security scan 12-11 F30: the skip-reason line printed the caller's model, advisor model and session id raw. Under
// systemd or Docker, stdout is the journal, where a newline in them starts a line of the caller's choosing that reads as
// a genuine [TeamClaude] entry. Every caller-supplied value in the line now goes through safeLine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccountManager } from '../src/account-manager.js';

function captureLog(fn) {
  const lines = [];
  const orig = console.log;
  console.log = (...a) => lines.push(a.join(' '));
  try { fn(); } finally { console.log = orig; }
  return lines;
}

const FORGED = '\n[TeamClaude] Account "bob" switched (forged)\u001b[2K';
const assertOneCleanLine = (lines) => {
  const skips = lines.filter(l => l.includes('Skipping'));
  assert.equal(skips.length, 1, JSON.stringify(lines));
  // eslint-disable-next-line no-control-regex
  assert.doesNotMatch(skips[0], /[\u0000-\u001f\u007f]/, 'no control character reaches stdout');
  return skips[0];
};

/** `spent` is current, with its Fable weekly bucket exhausted; `fresh` is idle. */
function manager() {
  const am = new AccountManager([
    { name: 'spent', type: 'apikey', apiKey: 'k1' },
    { name: 'fresh', type: 'apikey', apiKey: 'k2' },
  ], 0.99);
  Object.assign(am.accounts[0].quota, { unified5h: 0.1, unified7d: 0.1, unified7dFable: 1 });
  Object.assign(am.accounts[1].quota, { unified5h: 0, unified7d: 0.1, unified7dFable: 0.1 });
  am.currentIndex = 0;
  return am;
}

test('F30: an advisor model with a newline and an escape is logged on one line, its text kept', () => {
  const am = manager();
  const lines = captureLog(() => am.getActiveAccount(null, 'claude-opus-5', `claude-fable-5${FORGED}`, 'sess\n[TeamClaude] x'));
  const line = assertOneCleanLine(lines);
  assert.match(line, /advisor model "claude-fable-5 \[TeamClaude\] Account/);
  assert.match(line, /\[session sess \[Te\]/, 'the session id is cleaned, then cut to 8');
});

test('F30: a model a route bars is logged on one line', () => {
  const am = manager();
  am._routeAllows = (/** @type {any} */ account) => account.name !== 'spent';
  // A route bar is model-scoped: the diversion path logs it, with the detour named (account-manager.js _selectNext).
  const lines = captureLog(() => am._logSkipReason(am.accounts[0], `claude-opus-5${FORGED}`, null, null, am.accounts[1]));
  const line = assertOneCleanLine(lines);
  assert.match(line, /route\/ownership bars model "claude-opus-5 \[TeamClaude\]/);
});

test('F30: a route that bars the advisor model logs it on one line', () => {
  const am = manager();
  Object.assign(am.accounts[0].quota, { unified7dFable: 0.1 });
  am._routeAllows = (/** @type {any} */ account, /** @type {string} */ model) => account.name !== 'spent' || !model.includes('advisor');
  const lines = captureLog(() => am.getActiveAccount(null, 'claude-opus-5', `advisor-x${FORGED}`, null));
  const line = assertOneCleanLine(lines);
  assert.match(line, /route\/ownership bars advisor model "advisor-x \[TeamClaude\]/);
});
