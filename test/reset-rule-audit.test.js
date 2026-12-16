import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ruleVerdict, isReported, resetRuleLine, reportResetRuleAttempt, reportResetRuleFailure } from '../src/reset-rule-audit.js';
import { AccountManager } from '../src/account-manager.js';

// Flow c72cd862 (Sen 2026-12-16): the five-hour and expiry rule spends since 11-16 could not be audited: the VM's
// journal has no timestamps and nothing recorded the pool's live_seats when a rule spent. Each reported attempt now
// carries the ISO time it began and live_seats then, on the journal line and as a request-ledger row. The rules'
// own behaviour (src/reset-rules.js, claude-resets.js redeemByRule) is untouched.

const AT = '2026-12-16T14:02:11.123Z';
const spent = { redeemed: true, result: 'ok', resetsLeft: 2, grantId: 'g-1', reason: 'the pool is at a 5-hour wall', weeklyBefore: 0.41, weeklyAfter: 0.41, fiveHourBefore: 1, fiveHourAfter: 0 };

/** A ledger that keeps what it is handed. */
function fakeLedger() {
  /** @type {any[]} */
  const rows = [];
  return { rows, recordResetRule: (/** @type {any} */ r) => rows.push(r) };
}

test('the line carries the ISO time and live_seats after the grant, and is otherwise the line it was', () => {
  const line = resetRuleLine({ rule: 'five-hour', seat: 'claude3', at: AT, liveSeats: 0, r: spent });
  assert.equal(line, `[TeamClaude] Reset rule five-hour on "claude3" (grant g-1) at ${AT}, live_seats 0: REDEEMED (ok, 2 left) — the pool is at a 5-hour wall; weekly 41% → 41%, 5h 100% → 0%`);
  // The prefix a reader greps for is unchanged.
  assert.match(line, /^\[TeamClaude\] Reset rule five-hour on "claude3" \(grant g-1\)/);
  const unknown = resetRuleLine({ rule: 'expiry', seat: 'jp', at: AT, liveSeats: null, r: { maybeSpent: true, reason: 'no reading' } });
  assert.match(unknown, /\(grant \?\) at 2026-12-16T14:02:11\.123Z, live_seats \?: NO VERDICT \(may be spent\) — no reading; weekly \? → \?, 5h \? → \?$/);
});

test('a seat name cannot break the line', () => {
  const line = resetRuleLine({ rule: 'expiry', seat: 'evil\x1b[2J\nname', at: AT, liveSeats: 3, r: { reason: 'x' } });
  assert.doesNotMatch(line, /[\x1b\n]/);
});

test('the verdict word for the ledger row', () => {
  assert.equal(ruleVerdict({ redeemed: true }), 'redeemed');
  assert.equal(ruleVerdict({ maybeSpent: true }), 'no_verdict');
  assert.equal(ruleVerdict({}), 'not_redeemed');
});

test('which attempts are reported is unchanged: spends, no-verdicts and live verdicts yes; the cheap local refusals no', () => {
  for (const reason of ['holding off after a recent Claude reset attempt', 'cooling down after a recent check',
    'a rule already spent on this seat in the last 24 h', 'another reset attempt is in flight', 'auto-redeem is switched off']) {
    assert.equal(isReported({ reason }), false, reason);
  }
  assert.equal(isReported({ reason: 'a fresh read shows it can serve the request; nothing spent' }), true);
  assert.equal(isReported({ redeemed: true, reason: 'holding off' }), true, 'a spend always reports');
  assert.equal(isReported({ maybeSpent: true, reason: 'cooling down' }), true, 'a no-verdict always reports');
});

test('a reported attempt writes the line and one ledger row with rule, seat, grant, verdict, live_seats and time', () => {
  const ledger = fakeLedger();
  /** @type {string[]} */
  const logged = [];
  const did = reportResetRuleAttempt({ rule: 'five-hour', seat: 'claude3', at: AT, liveSeats: 0, r: spent, log: (l) => logged.push(l), ledger });
  assert.equal(did, true);
  assert.equal(logged.length, 1);
  assert.match(logged[0], /at 2026-12-16T14:02:11\.123Z, live_seats 0: REDEEMED/);
  assert.deepEqual(ledger.rows, [{ at: AT, seat: 'claude3', rule: 'five-hour', grant: 'g-1', verdict: 'redeemed', liveSeats: 0 }]);
});

test('a quiet refusal writes neither line nor row; no ledger (off) still logs', () => {
  const ledger = fakeLedger();
  /** @type {string[]} */
  const logged = [];
  assert.equal(reportResetRuleAttempt({ rule: 'expiry', seat: 'jp', at: AT, liveSeats: 4, r: { reason: 'cooling down after a recent check' }, log: (l) => logged.push(l), ledger }), false);
  assert.deepEqual([logged, ledger.rows], [[], []]);
  assert.equal(reportResetRuleAttempt({ rule: 'expiry', seat: 'jp', at: AT, liveSeats: 4, r: { reason: 'not eligible for resets' }, log: (l) => logged.push(l), ledger: null }), true);
  assert.equal(logged.length, 1);
});

test('an attempt that threw keeps the "Reset rule failed" prefix and writes a failed row', () => {
  const ledger = fakeLedger();
  /** @type {string[]} */
  const logged = [];
  reportResetRuleFailure({ rule: 'five-hour', seat: 'claude3', at: AT, liveSeats: 2, error: new Error('socket hang up'), log: (l) => logged.push(l), ledger });
  assert.deepEqual(logged, [`[TeamClaude] Reset rule failed (five-hour on "claude3") at ${AT}, live_seats 2: socket hang up`]);
  assert.deepEqual(ledger.rows, [{ at: AT, seat: 'claude3', rule: 'five-hour', grant: null, verdict: 'failed', liveSeats: 2 }]);
});

test('live_seats is the one /quota function: AccountManager.liveSeats, the figure getQuotaSummary reports', () => {
  const H = 3_600_000;
  const am = new AccountManager([
    { name: 'a', type: 'oauth', accessToken: 'at-a', refreshToken: 'rt-a', expiresAt: Date.now() + H },
    { name: 'b', type: 'oauth', accessToken: 'at-b', refreshToken: 'rt-b', expiresAt: Date.now() + H, disabled: true },
  ], 0.98);
  assert.equal(am.liveSeats().live_seats, am.getQuotaSummary().live_seats);
  assert.equal(am.liveSeats().live_seats, 1);
});

test('index.js reports through this module, takes live_seats from accountManager.liveSeats, and hands the ledger over', () => {
  // The wiring lives in serverCommand, which a unit test cannot start; read it instead, so a revert is red here.
  const src = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  assert.match(src, /liveSeats: accountManager\.liveSeats\(\)\.live_seats/);
  assert.match(src, /reportResetRuleAttempt\(\{ \.\.\.audit, r \}\)/);
  assert.match(src, /reportResetRuleFailure\(\{ \.\.\.audit, error: e \}\)/);
  assert.match(src, /ruleLedger = requestLedger;/);
  assert.doesNotMatch(src, /console\.log\(`\[TeamClaude\] Reset rule \$\{pick\.rule\}/, 'the old inline line is gone');
});
