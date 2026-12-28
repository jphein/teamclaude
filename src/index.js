#!/usr/bin/env node

import { dialAddress, resolveClientDialHost, urlHost } from './bind-host.js';
import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createWriteStream } from 'node:fs';
import net from 'node:net';
import { addressKey, canTellLoopbackPeer, isLocalAddress, judgeListeners, listenerUids } from './loopback-peer.js';
import { loadOrCreateConfig, loadConfig, loadConfigPersistingIds, loadConfigEnsuringIds, atomicConfigUpdate, getConfigPath, getCrashLogPath, loadState, saveState } from './config.js';
import { installCrashHandlers } from './crash-log.js';
import { AccountManager, distributionMode, accountRouting } from './account-manager.js';
import { validateAdaptiveConfig } from './adaptive-distribution.js';
import { createProxyServer, reloadedHeaderFlags } from './server.js';
import { resolveTlsConfig, loadListenerCredentials, createTlsListener } from './tls-listener.js';
import { importCredentials, loginOAuth, loginOAuthWithPastedCode, startOAuthLogin, fetchProfile, profileForCredentials, refreshAccessToken, isTokenExpired, isTokenExpiringSoon } from './oauth.js';
import {
  sameIdentity,
  orgKey,
  matchAccounts,
  findUpsertTarget,
  updateAccountEntry,
  canUpsertOAuthAccount,
  isTokenRejection,
  oauthIdentityFields,
} from './identity.js';
import { createReauthManager } from './reauth.js';
import { createAddAccountManager } from './add-account.js';
import { resolveAccounts } from './resolve-accounts.js';
import { loginCodex, startCodexLogin } from './codex-auth.js';
import { isRemoteSession, openBrowser, openBrowserPrivately, PANEL_LOGIN_TIMEOUT_MS } from './login-flow.js';
import { providerOf, isClaudeSeat } from './provider.js';
import { syncAccountsFromDisk } from './sync-accounts.js';
import { publicSettings, saveSettings } from './settings.js';
import { mergeAccountsForSave, syncRefreshedTokens, removedAccountIds, clearRemovedAccountIds, clearAddedAccountIds, markAccountRemoved, configIndexFor } from './account-pairing.js';
import { ensureAccountIds } from './account-id.js';
import * as alias from './alias.js';
import { ensureCerts, clientCa, mitmHosts, rotateMitm, probeProxyListening } from './mitm.js';
import { Prober, probeApplicable } from './prober.js';
import { ResetCreditRedeemer } from './codex-reset-credits.js';
import { ClaudeResetRedeemer } from './claude-resets.js';
import { WindowLedger, ResetsProbe, seatRows, RESETS_PROBE_EVERY_MS } from './seat-resets.js';
import { requestLedgerFrom } from './request-ledger.js';
import { reportResetRuleAttempt, reportResetRuleFailure, quietRefusalCounts, quietRefusalsLine } from './reset-rule-audit.js';
import { drain, drainMsFrom, DRAIN_MARKER } from './drain.js';
import { ruleFor, atWall, outOfRotation, byEarliestExpiry } from './reset-rules.js';
import { Warmer, warmApplicable } from './warmer.js';
import { StaggerAnchors } from './warm-stagger.js';
import { RoutingEvents } from './routing-events.js';
import { formatWarmupScheduleConfirmation, resolveWarmupConfig } from './warmup-schedule.js';
import { TUI, ACCOUNT_SORTS } from './tui.js';
import { SessionTitles } from './session-titles.js';
import { captureEarlyConsole } from './early-log.js';
import { RemoteControl, createAttachSession } from './tui-remote.js';
import { SxManager } from './sx.js';
import { autoUpdate, checkForUpdate, currentVersion, resolveVersionLabel, runUpdate, installKind, updateAvailableFromCache, updateCommandFor, PKG_NAME } from './updater.js';
import { renderStatus, formatPercent } from './status-renderer.js';
import { sanitizeText, safeLine, terminalLine } from './safe-text.js';
import { statusLabel } from './error-type.js';
import { modelLabel } from './model.js';
import { ClientUsageTracker, UsageDimensionTracker } from './client-usage.js';
import { buildClaudeEnvLines, pinNeedsKey, bypassesAllHosts, clearSelfProxyEnvLines, otherProxyInEnv, encodePinComponent, LOCAL_LOGIN_HINT_WINDOW_MS, localLoginHint, mergeNoProxy, resolveClientMode } from './claude-env.js';
import { serviceKind, installService, uninstallService, serviceStatus, renderService, logPath } from './service.js';
import { formatTerminalTitle, titleSequence, TITLE_STACK_PUSH, TITLE_STACK_POP } from './terminal-title.js';
import { getUpstreamProxy, describeProxy, describeSelfProxy, localListener, isSelfProxy } from './upstream-proxy.js';
import { parseRoutingUrl, routingToUrl, describeRouting, checkRouting } from './account-routing.js';
import { proxyFetch } from './upstream-fetch.js';
import { upstreamFor, applyAuthHeaders, providerForHost } from './provider.js';
import { startEventLoopMonitor } from './event-loop-monitor.js';
import { envVar } from './brand.js';
import { resolveSecretArg, fromEnvSpelling, urlHasCredentials, inlineSecretWarning, ArgvSecretError } from './argv-secret.js';
import { loginCallback, loadCallbackToken, saveCallbackToken, callbackWhoami, logoutCallback, callbackClientId, getCallbackAuthPath } from './callback-auth.js';
import { CredentialSync, refreshOutsideProxy } from './credential-sync.js';
import { setRefreshTokenExpiry, createRefreshTokenExpiryWarner } from './refresh-token-expiry.js';
import { createLifetimeRecorder, createMeasuredExpiryWarner, recordSignIn, setSignedInAt, signInTimeFor } from './measured-token-lifetime.js';

// The server's credential sync, once it runs; a CLI command that changes an
// account on disk talks to the store through a sync of its own instead.
/** @type {CredentialSync|null} */
let activeCredentialSync = null;

/** A sync over the config alone, for a command running outside the server. */
function standaloneCredentialSync() {
  return activeCredentialSync || new CredentialSync({ accountManager: /** @type {any} */ ({ accounts: [], updateAccountTokens() {} }), addAccount: () => null, log: () => {} });
}

/**
 * An explicit sign-in (`login`, `import`): store the entry's tokens, over a
 * tombstone included, when this install is signed in to callback.net. Never
 * fatal — the account is in the config either way, and its next renewal stores it.
 * @param {Record<string, any>} entry
 */
async function recordSignInWithCallback(entry) {
  try {
    if (await standaloneCredentialSync().storeSignIn(entry)) console.log('Stored on callback.net for your other installs.');
  } catch (/** @type {any} */ err) {
    console.error(`Could not store the sign-in on callback.net (${err?.message || err}); its next renewal will.`);
  }
}

/**
 * An account removed by hand (`remove`): leave the tombstone the other
 * installs act on, when this install is signed in to callback.net. One
 * attempt, with no wait for a held lock, so the command does not hang: a
 * running proxy, told to reload next, drops the account too and records the
 * removal with its own wait and retries.
 * @param {Record<string, any>} entry
 */
async function recordRemovalWithCallback(entry) {
  try {
    const sync = standaloneCredentialSync();
    if (await sync.onAccountRemoved({ ...entry, credential: entry.accessToken }, { wait: false })) console.log('Recorded on callback.net: your other installs will remove it too.');
    else if (sync.pendingRemovals.size) console.log('Not recorded on callback.net yet (its lock is held, or it could not be reached). A running proxy records it once told of the removal; with none running, the next start adds the account back, so remove it again then.');
  } catch (/** @type {any} */ err) {
    console.error(`Could not record the removal on callback.net: ${err?.message || err}`);
  }
}

// Where a new API key joins the rotation. A key is metered: every token it
// serves is billed, while a subscription's quota is paid for whether it is
// spent or not. At the default priority a key sat level with the subscriptions
// and, once rotation landed on it, stayed there while plan quota went unspent
// (#497). So a key is added as a LAST RESORT: the fallback tier the backend
// docs already use, reached only when every account above it is spent, and
// left again the moment one of them has quota, since a higher-priority
// account preempts on the next selection.
const APIKEY_DEFAULT_PRIORITY = 100;
import {
  ConfigOpError,
  DISTRIBUTE_MODES,
  removeRoute,
  setBucketThresholds,
  setDistribution,
  setProbeSeconds,
  setThreshold,
  setWarmupSchedule,
  setWarmupSeconds,
  thresholdRatio,
  thresholdTable,
  upsertRoute,
  setAccountDisabled,
  setAccountPriority,
  renameAccount,
} from './config-ops.js';
/** @typedef {import('./types.js').CodedError} CodedError */

// These constants are referenced by routeCommand, which the dispatch below
// reaches through a top-level `await`. The await suspends module evaluation at
// the switch, so a const declared under the switch is still in the temporal
// dead zone when the command body runs — keep them above the dispatch.
const ROUTE_USAGE = [
  'Usage: teamclaude route [list]',
  '       teamclaude route add <name> --match "<glob>[,<glob>]" [--accounts "<name-or-index>[,...]"] [--bucket <quota-bucket>] [--color <name>]',
  '       teamclaude route rm <name>',
  '',
  'A route pins model ids matching its globs to an exclusive set of accounts.',
  'Omit --accounts to route to all accounts (e.g. just to override --bucket).',
  '--color (red/green/yellow/blue/magenta/cyan) tints the route\'s inline marker in the TUI.',
  'First matching route wins. Changes apply to a running server immediately.',
].join('\n');

const THRESHOLD_USAGE = [
  'Usage: teamclaude threshold                 (show the current thresholds)',
  '       teamclaude threshold <1-100>         (one number for every bucket)',
  '       teamclaude threshold <bucket>=<1-100> [...]',
  '       teamclaude threshold <bucket>=default (drop that bucket)',
  '',
  'The utilization at which rotation stops sending work to an account. Tenths of',
  'a percent are kept, as on the TUI settings screen. Changes apply to a running',
  'server immediately.',
].join('\n');

const DISTRIBUTE_USAGE = 'Usage: teamclaude distribute <on|off|adaptive|load>';

const ROUTING_USAGE = [
  'Usage: teamclaude routing <account-name|email> [--check]      (show the account\'s routing; --check tests it)',
  '       teamclaude routing <account-name|email> <url>          (set it; --no-check skips the proxy test)',
  '       teamclaude routing <account-name|email> env:NAME       (the URL from an environment variable: a password',
  '                                                               in argv is readable by other local users)',
  '       teamclaude routing <account-name|email> none           (clear it)',
  '',
  'One account\'s own egress proxy: EVERY connection made for that account —',
  'completions, token refresh, profile and quota — tunnels through it, and no',
  'other account is touched. Schemes: http (CONNECT), socks4, socks4a, socks5,',
  'socks5h; the a/h forms resolve hostnames at the proxy. Optional user:pass@',
  'auth, e.g. socks5h://alice:s3cret@proxy.example.com:1080. A bare host:port',
  'is http. A new URL is tested first (a tunnel to the account\'s upstream; no',
  'request is sent) and refused if the proxy does not answer. Changes apply to a',
  'running server immediately.',
].join('\n');

const CALLBACK_USAGE = [
  'Usage: teamclaude callback login [--no-browser] [--force]   Sign this install in to callback.net',
  '       teamclaude callback status                            Show who is signed in',
  '       teamclaude callback sync                              Reconcile the running server with the credential store now',
  '       teamclaude callback logout                            Revoke the session and forget it',
].join('\n');

const args = process.argv.slice(2);
const command = args[0];

switch (command) {
  case 'server':
    await serverCommand();
    break;
  case 'run':
    await runCommand();
    break;
  case 'import':
    await importCommand();
    process.exit(0);
    break;
  case 'login':
    await loginCommand();
    process.exit(0);
    break;
  case 'env':
    await envCommand();
    process.exit(0);
    break;
  case 'status':
    await statusCommand();
    process.exit(0);
    break;
  case 'resets':
    await resetsCommand();
    process.exit(0);
    break;
  case 'attach':
    await attachCommand();
    process.exit(0);
    break;
  case 'dashboard':
    await dashboardCommand();
    process.exit(0);
    break;
  case 'accounts':
    await accountsCommand();
    process.exit(0);
    break;
  case 'seat':
    await seatCommand();
    process.exit(0);
    break;
  case 'switch':
    await switchCommand();
    process.exit(0);
    break;
  case 'remove':
    await removeCommand();
    process.exit(0);
    break;
  case 'priority':
    await priorityCommand();
    process.exit(0);
    break;
  case 'rename':
    await renameCommand();
    process.exit(0);
    break;
  case 'disable':
    await setDisabledCommand(true);
    process.exit(0);
    break;
  case 'enable':
    await setDisabledCommand(false);
    process.exit(0);
    break;
  case 'api':
    await apiCommand();
    process.exit(0);
    break;
  case 'alias':
    aliasCommand();
    process.exit(0);
    break;
  case 'service':
    await serviceCommand();
    process.exit(0);
    break;
  case 'probe':
    await probeCommand();
    process.exit(0);
    break;
  case 'certs':
    await certsCommand();
    process.exit(0);
    break;
  case 'warmup':
    await warmupCommand();
    process.exit(0);
    break;
  case 'threshold':
    await thresholdCommand();
    process.exit(0);
    break;
  case 'distribute':
    await distributeCommand();
    process.exit(0);
    break;
  case 'route':
  case 'routes':
    await routeCommand();
    process.exit(0);
    break;
  case 'routing':
    await routingCommand();
    process.exit(0);
    break;
  case 'update':
    await updateCommand();
    process.exit(0);
    break;
  case 'callback':
    await callbackCommand();
    process.exit(0);
    break;
  case 'version':
  case '--version':
  case '-V':
    console.log(currentVersion() || 'unknown');
    process.exit(0);
    break;
  case 'help':
  case '--help':
  case '-h':
    showHelp();
    break;
  default:
    // No command or unknown command → start server
    if (command && !command.startsWith('-')) {
      console.error(`Unknown command: ${command}\n`);
      showHelp();
      process.exit(1);
    }
    await serverCommand();
    break;
}

// ── server ──────────────────────────────────────────────────

async function serverCommand() {
  // Installed first: the server is the long-lived process, it runs under a TUI
  // that repaints over anything Node prints on the way out, and a crash here
  // takes every routed session with it. Without this, a proxy that vanished
  // overnight leaves nothing behind to explain why.
  const crashLog = getCrashLogPath();
  installCrashHandlers(crashLog);
  // Same motive as the crash log: when the process is wedged, the status
  // endpoint cannot say so. The monitor leaves the evidence (one bounded warning
  // per stall in the service log, lag figures under `server.eventLoop`).
  const eventLoopMonitor = startEventLoopMonitor();

  // With a TUI coming, hold what startup prints until the TUI owns the console,
  // then replay it into the activity pane (and its log file) — see early-log.js.
  // The same test `useTUI` applies below, taken here because the first lines are
  // printed long before that one is reached.
  const tuiExpected = !(args.includes('--headless') || args.includes('--no-tui'))
    && process.stdout.isTTY && process.stdin.isTTY;
  const earlyConsole = tuiExpected ? captureEarlyConsole() : null;

  // Token writes below pair rows by entry id against a re-read of the file, so
  // the ids have to be on disk before the first refresh, not just in memory.
  const config = await loadConfigWithIdsOnDisk();

  // --log-to <dir>
  const logTo = argValue('--log-to');
  if (logTo) config.logDir = logTo;

  // --activity-log <file>
  const activityLogPath = argValue('--activity-log') || null;

  // An empty pool is a configuration error — unless this install is signed in
  // to callback.net, where the credential store may hold the accounts: a fresh
  // machine gets them from the first sync pass, which needs a running server.
  const syncMayFill = config.accounts.length === 0 && !!(await loadCallbackToken().catch(() => null));
  if (config.accounts.length === 0 && !syncMayFill) {
    console.error('No accounts configured.\n');
    console.error('Add an account first:');
    console.error('  teamclaude import           Import from Claude Code');
    console.error('  teamclaude login            OAuth login via browser');
    console.error('  teamclaude login --api      Add an API key (last resort by default; --priority <n>)');
    console.error('  teamclaude callback login   Sign in to callback.net and take the accounts of your other installs');
    process.exit(1);
  }

  const accounts = await resolveAccounts(config);
  if (accounts.length === 0 && !syncMayFill) {
    console.error('No valid accounts after initialization');
    process.exit(1);
  }
  if (syncMayFill) console.log('[TeamClaude] No accounts configured; signed in to callback.net, so the credential store will be checked for them');

  // `accounts[].models` (#74) is superseded by the `routes` table (#86). Routes
  // do the same job with glob matching, several accounts per rule and a bucket
  // override — and, unlike `models`, they don't silently change eligibility
  // fleet-wide the moment one account declares a list (see _accountOwnsModel).
  // Behaviour is unchanged; this only tells pre-#86 configs what to migrate to
  // before the field goes away. Reported against config.accounts so the notice
  // names what is actually written on disk, whatever resolution does with it.
  for (const acct of config.accounts) {
    if (!acct.models?.length) continue;
    const route = { name: acct.name, match: acct.models, accounts: [acct.name] };
    console.error(`[TeamClaude] Deprecated: account "${acct.name}" uses "models" — replace it with a routes entry: ${JSON.stringify(route)}`);
  }

  const threshold = config.switchThreshold || 0.98;
  // Fatal on purpose, like a bad `upstreamProxy`: a NaN or out-of-range value
  // in this block would not crash the router, it would make every adaptive
  // score NaN and silently fall through to even distribution, with nothing
  // pointing at the field that caused it. Checked whether or not the mode is
  // on, so `teamclaude distribute adaptive` later cannot activate a bad block.
  let adaptive;
  try {
    adaptive = validateAdaptiveConfig(config.adaptiveDistribution);
  } catch (err) {
    console.error(`[TeamClaude] Bad adaptiveDistribution setting in ${getConfigPath()}: ${err.message}`);
    process.exit(1);
  }
  const accountManager = new AccountManager(accounts, threshold, { routes: config.routes, ramp: config.stormRamp, distributeSessions: config.distributeSessions, expiryRouting: config.expiryRouting, advisorEligibility: config.advisorEligibility, adaptive, listener: localListener(config) });
  // Names the activity log's session column from Claude Code's own on-disk
  // session titles. Built whether or not the TUI runs, so a reload has one
  // object to reconfigure.
  const sessionTitles = new SessionTitles(config.sessionTitles);

  // Restore quota observed in a previous run so a restart doesn't lose rotation
  // state (passive — we never call the API to re-learn it). Stale windows are
  // cleared automatically on first use by _clearExpiredQuotas.
  const savedState = await loadState().catch(err => {
    console.error(`[TeamClaude] Could not read saved state: ${err.message}`);
    return null;
  });
  if (savedState?.quota) accountManager.restoreQuotaState(savedState.quota);

  // Per-client usage (proxy.clientKeys). Restored alongside quota so the
  // per-client counters survive a restart the same way rotation state does.
  const clientUsage = new ClientUsageTracker();
  if (savedState?.clients) clientUsage.restore(savedState.clients);
  const dimensionUsage = new UsageDimensionTracker();
  if (savedState?.usageDimensions) dimensionUsage.restore(savedState.usageDimensions);
  // How long Claude refresh tokens turned out to live, from sign-in to a
  // refresh refused as expired (Flow d74d1873): kept in the state file with
  // the rest, and saved at once when one is added, as each token is seen once.
  const refreshTokenLifetimes = createLifetimeRecorder({
    initial: savedState?.refreshTokenLifetimes,
    onChange: () => persistQuotaState(),
  });

  // With quota restored, pick the best account up front (highest priority /
  // soonest-resetting weekly window) instead of defaulting to the first one.
  accountManager.selectActiveAccount();

  // Periodically persist quota (and once more on shutdown) to the state file.
  const persistQuotaState = () =>
    saveState({ quota: accountManager.exportQuotaState(), clients: clientUsage.exportState(), usageDimensions: dimensionUsage.exportState(), refreshTokenLifetimes: refreshTokenLifetimes.samples() })
      .catch(err => console.error(`[TeamClaude] Failed to save quota state: ${err.message}`));
  let quotaSaveInterval = null;
  // On that minute tick too: one line a day for an account whose refresh token
  // is known to lapse within days, so the re-login is planned, not discovered
  // (upstream 1ffac30, #706).
  const warnRefreshTokenExpiry = createRefreshTokenExpiryWarner();
  // And for a Claude account with no stated date: at 80% of the shortest
  // lifetime measured so far, from its own sign-in (measured-token-lifetime.js).
  const warnMeasuredExpiry = createMeasuredExpiryWarner({ samples: () => refreshTokenLifetimes.samples() });
  const claudeAccounts = () => accountManager.accounts.filter((a) => isClaudeSeat(a));

  // An account admitted from somewhere other than this install's config: the
  // callback.net credential store (credential-sync.js). Same three lists the
  // refresh persistence below keeps in step for an account found on disk —
  // config, manager, disk — and the same guard against an entry already there.
  const admitAccount = (/** @type {Record<string, any>} */ entry) => {
    if (config.accounts.some((/** @type {any} */ a) => sameIdentity(a, entry)) || accountManager.accounts.some((/** @type {any} */ a) => sameIdentity(a, entry))) return null;
    config.accounts.push(entry);
    ensureAccountIds(config.accounts);
    const idx = accountManager.addAccount(entry);
    atomicConfigUpdate((/** @type {any} */ diskConfig) => {
      if (!diskConfig.accounts.some((/** @type {any} */ a) => sameIdentity(a, entry))) diskConfig.accounts.push(entry);
    }).catch((/** @type {any} */ err) => console.error(`[TeamClaude] Failed to save an account added from callback.net: ${err.message}`));
    return idx;
  };

  // The reverse: an account the store says was removed on another install
  // leaves this one — manager, config and disk, the way the TUI removes one.
  const evictAccount = (/** @type {Record<string, any>} */ account) => {
    const idx = accountManager.accounts.indexOf(/** @type {any} */ (account));
    if (idx < 0) return;
    const cfgIdx = configIndexFor(config.accounts, accountManager.accounts, idx);
    const entryId = cfgIdx >= 0 ? config.accounts[cfgIdx]?.id : null;
    accountManager.removeAccount(idx);
    if (cfgIdx >= 0) {
      markAccountRemoved(config, entryId);
      config.accounts.splice(cfgIdx, 1);
    }
    atomicConfigUpdate((/** @type {any} */ diskConfig) => {
      diskConfig.accounts = diskConfig.accounts.filter((/** @type {any} */ a) => (entryId ? a.id !== entryId : !sameIdentity(a, account)));
    }).catch((/** @type {any} */ err) => console.error(`[TeamClaude] Failed to save the removal of "${account.name}": ${err.message}`));
  };

  // Credential sync through callback.net: active only while this install is
  // signed in (`teamclaude callback login`); dormant otherwise. Every token
  // refresh goes through its lock, every local token change is stored, a
  // removal here leaves a tombstone the other installs act on, and a pass at
  // start, on reload and daily brings the fleet level with the store.
  const credentialSync = new CredentialSync({ accountManager, addAccount: admitAccount, evictAccount });
  activeCredentialSync = credentialSync;
  accountManager.setRefreshCoordinator((account, refresh, info) => credentialSync.coordinateRefresh(account, refresh, info));
  // Not awaited: the removal is done; the tombstone follows.
  accountManager.onAccountRemoved((account) => { credentialSync.onAccountRemoved(account).catch(() => {}); });
  // An account in error looks in the store for a token another install holds.
  accountManager.onAccountError((account) => { credentialSync.onAccountError(account).catch(() => {}); });
  // A Claude refresh token that expired is one measured lifetime (Flow
  // d74d1873). Another provider's tokens live by other rules, so they are
  // neither counted nor warned about with these.
  accountManager.onRefreshTokenExpired((account, at) => {
    if (isClaudeSeat(account)) refreshTokenLifetimes.record(account, at);
  });

  // Persist refreshed tokens back to config (re-read from disk to avoid clobbering
  // accounts added externally, e.g. by `teamclaude import` while server is running)
  accountManager.onTokenRefresh((idx, newTokens) => {
    const account = accountManager.accounts[idx];
    if (!account) return;
    // Keep config.accounts in sync so the TUI save does not clobber fresh tokens.
    // A -1 means no config entry pairs with this account and the in-memory copy
    // keeps what it had; the disk write below is unaffected either way, since it
    // resolves its own row through findConfigAccount rather than this pairing.
    syncRefreshedTokens(config.accounts, accountManager.accounts, idx, newTokens);
    atomicConfigUpdate(diskConfig => {
      // Pick up any new accounts from disk so the running fleet serves them
      // (only add, don't refresh credentials — we're about to write the authoritative tokens)
      const removed = removedAccountIds(config);
      for (const diskAcct of diskConfig.accounts) {
        // A row the TUI is in the middle of removing is not a new account (#422).
        if (diskAcct?.id && removed.has(diskAcct.id)) continue;
        const known = config.accounts.some(a => sameIdentity(a, diskAcct));
        if (!known) {
          // Same object into both lists, so the account carries its entry's id;
          // ensureAccountIds first, in case the entry brought in one this list
          // already uses. See the matching add in sync-accounts.js.
          config.accounts.push(diskAcct);
          ensureAccountIds(config.accounts);
          accountManager.addAccount(diskAcct);
        }
      }
      // By entry id only — the index may have shifted, and identity is not
      // one-to-one (see findConfigAccount). No row: nothing is written.
      const cfgIdx = findConfigAccount(diskConfig, account);
      if (cfgIdx >= 0) {
        diskConfig.accounts[cfgIdx].accessToken = newTokens.accessToken;
        diskConfig.accounts[cfgIdx].refreshToken = newTokens.refreshToken;
        diskConfig.accounts[cfgIdx].expiresAt = newTokens.expiresAt;
        // With the token it describes: the date the manager settled on for this
        // refresh token, or no key when it knows none.
        setRefreshTokenExpiry(diskConfig.accounts[cfgIdx], newTokens.refreshTokenExpiresAt);
      } else {
        // Said out loud: the account keeps serving on the new token, so nothing
        // else shows that the file still holds the old one until a restart
        // fails on it.
        console.error(`[TeamClaude] Refreshed token for "${safeLine(account.name, 64)}" not saved: no row in ${getConfigPath()} carries its entry id`);
      }
    }).catch(err => console.error(`[TeamClaude] Failed to save refreshed token: ${err.message}`));
    // And to the credential store, when signed in. Not awaited: the disk
    // write above is the one that must land; the store follows.
    credentialSync.onLocalTokens(idx, newTokens).catch(() => {});
  });
  const port = config.proxy.port;
  // Bind loopback by default so the proxy isn't reachable off-box (it injects
  // account tokens and — via CONNECT — can relay arbitrarily). Opt into a wider
  // bind explicitly with TEAMCLAUDE_HOST or config.proxy.host (e.g. '0.0.0.0'),
  // in which case set proxy.apiKey so the auth gate protects remote clients.
  const bindHost = envVar('HOST') || config.proxy.host || '127.0.0.1';
  const headless = args.includes('--headless') || args.includes('--no-tui');
  const useTUI = !headless && process.stdout.isTTY && process.stdin.isTTY;

  // Opt-in background quota probe (config.quotaProbeSeconds, default 0 = off).
  let prober = null;
  // Opt-in keep-warm scheduler (interval or persisted reset-target schedule).
  let warmer = null;
  /** @type {StaggerAnchors|null} */
  let stagger = null;
  const serverStartedAt = Date.now();
  // Read once here, not per request: `teamclaude update` swaps package.json on
  // disk while this process keeps running the old code, and status must report
  // what is running, not what is installed.
  const serverVersion = currentVersion();
  // What the header names this build, and whether the last recorded check saw
  // something newer. A checkout gets no update marker: autoUpdate refuses to
  // npm-install over one, so offering it would advertise a declined action.
  const { label: versionLabel, git: fromGit } = await resolveVersionLabel();
  const updateAvailable = !fromGit && await updateAvailableFromCache({ current: serverVersion });

  // sx.org proxy (IP-based-429 workaround). Dormant unless an API key is set in
  // config.sx.apiKey; when set we provision a proxy and route upstream through it.
  // Resolved per call, not captured. This manager speaks when it provisions,
  // and the provisioning just below is the only one that happens here — at
  // startup, with no TUI yet to paint over the answer. Every later one is
  // triggered from inside a running TUI: the settings screen's `sx.configure`
  // and `sx.setMode`, and the key/mode change picked up by `reloadAccounts`.
  // By then `tui.start()` has swapped `console.error` for the activity log, so
  // handing over the function object here would bind the pre-TUI console and
  // put "sx.org proxy ready" / "provisioning failed" on a terminal the
  // alternate screen has already covered.
  const sx = new SxManager({ log: line => console.error(line) });
  if (config.sx?.apiKey) {
    const r = await sx.configure(config.sx.apiKey, config.sx.mode);
    if (!r.ok) console.error(`[TeamClaude] sx.org disabled: ${r.error}`);
  } else if (config.sx?.mode) {
    await sx.setMode(config.sx.mode);
  }

  // Re-sync accounts from disk without a restart. The TUI's 'R' key, the
  // POST /teamclaude/reload endpoint, and the CLI notify after add/change all
  // funnel through here. Returns { added, removed }: accounts picked up from
  // disk and running accounts dropped because their entry is gone. Also picks
  // up a changed probe interval so `teamclaude probe` applies live.
  const doReload = async () => {
    // With any id the file lacked written back: an account picked up here keeps
    // its entry's id, and its token writes find their row by it (#564).
    const diskConfig = await loadConfigPersistingIds();
    if (!diskConfig) return { added: 0, removed: 0 };
    const { added, removed } = await syncAccountsFromDisk(diskConfig, config, accountManager);
    // `teamclaude callback login` notifies through a reload, so this is where a
    // fresh sign-in brings the store's accounts in; the pass is also what makes
    // an import or login on this install reach the other ones.
    credentialSync.sync('reload').catch(() => {});
    // Pick up client-key edits (proxy.clientKeys is read live by both auth
    // gates through the shared config object, so refreshing it here is all a
    // key add/rotate/revoke needs — no restart).
    if (config.proxy && diskConfig.proxy) {
      config.proxy.clientKeys = diskConfig.proxy.clientKeys;
      // Scoped keys (the plan's Reset button key) are read per request the same way.
      config.proxy.scopedKeys = diskConfig.proxy.scopedKeys;
      // Dimensions are resolved per request from this same object, so a
      // reload adds or drops one without a restart.
      config.proxy.usageDimensions = diskConfig.proxy.usageDimensions;
      config.proxy.sessionDetail = diskConfig.proxy.sessionDetail;
      // The shared key is read per request too, so a rotated key on disk
      // takes effect on reload the same way.
      config.proxy.apiKey = diskConfig.proxy.apiKey;
      // The blind-tunnel cap is read per CONNECT (mitm.js).
      config.proxy.maxTunnelsPerClient = diskConfig.proxy.maxTunnelsPerClient;
      // The buffered-body budget is read per chunk (body-budget.js).
      config.proxy.maxBufferedBodyBytes = diskConfig.proxy.maxBufferedBodyBytes;
    }
    // Dashboard SSO (sso.js) is read per request too: a reload turns it on,
    // rotates its hop secret or narrows its users without a restart. Outside
    // the guard above for the reason given for mcp below: a file with no proxy
    // section (or none of sso) must switch SSO off, never leave the old users
    // and secret admitted. Incomplete or malformed, ssoPolicy() reads it as off.
    if (config.proxy) config.proxy.sso = diskConfig.proxy?.sso;
    // The MCP endpoint's mode: read per request, so this is what opens,
    // narrows or closes it without a restart. Outside the guard above on
    // purpose: an operator who deletes the whole `proxy` section has asked for
    // the endpoint to be off as surely as one who deletes the key, and leaving
    // the old mode in memory would keep it served.
    if (config.proxy) config.proxy.mcp = diskConfig.proxy?.mcp;
    // Pick up route table edits (teamclaude route …, TUI editor, or a hand edit).
    config.routes = diskConfig.routes || [];
    accountManager.setRoutes(config.routes);
    // Pick up a distributeSessions change (hand edit or another writer) the same
    // way routes, sx, probe and warmup are picked up below.
    // Not coerced to a boolean: 'adaptive' is a third mode, and !! would flatten
    // it to plain even distribution on every config reload.
    config.distributeSessions = diskConfig.distributeSessions ?? false;
    accountManager.setDistributeSessions(config.distributeSessions);
    // Pick up a switchThreshold change the same way (teamclaude threshold, the
    // TUI settings screen, or a hand edit). thresholdFor() reads it off the
    // manager on every decision, so assigning it is the whole application —
    // and without this a change from outside the TUI waited for a restart.
    if (diskConfig.switchThreshold != null) {
      config.switchThreshold = diskConfig.switchThreshold;
      accountManager.switchThreshold = diskConfig.switchThreshold;
    }
    // Pick up expiry-routing edits the same way, so the knob hot-applies.
    config.expiryRouting = diskConfig.expiryRouting;
    accountManager.setExpiryRouting(config.expiryRouting);
    // Fable and Mythos rationing are read per request off this object
    // (server.js), so a reload applies an allow-list or fallback-model change
    // at once.
    config.fable = diskConfig.fable;
    config.mythos = diskConfig.mythos;
    // Failover is read per request too (failoverPolicy in server.js).
    config.failover = diskConfig.failover;
    // And the advisor mode: read off the manager on every selection, so the
    // setter is the whole application. Absent on disk means 'strict' again.
    config.advisorEligibility = diskConfig.advisorEligibility;
    accountManager.setAdvisorEligibility(config.advisorEligibility);
    config.sessionTitles = diskConfig.sessionTitles;
    sessionTitles.configure(config.sessionTitles);
    // Both are read per request off this object (server.js) and the TUI already
    // persists them; without this a hand edit or another writer waited for a restart.
    config.eventLogging = diskConfig.eventLogging || 'hide';
    // The fleet-wide message-thread declaration (see refusesThreadContinue) is
    // read per request off this object as well. When it changes, the accounts
    // on the global upstream get to report a refusal again, as they do when
    // their own flag changes (syncAccountsFromDisk).
    const fleetThreads = diskConfig.messageThreads === true;
    if ((config.messageThreads === true) !== fleetThreads) {
      for (const a of accountManager.accounts) if (!a.upstream) a.threadRefusalReported = false;
    }
    config.messageThreads = fleetThreads;
    // Read by the TUI on every frame, so a hand edit lands on the next reload.
    config.quotaBarPercent = diskConfig.quotaBarPercent === true;
    config.accountSort = ACCOUNT_SORTS.includes(diskConfig.accountSort) ? diskConfig.accountSort : 'arranged';
    // Read by `run`/`env` from disk, but the TUI settings screen shows it live.
    config.defaultClientMode = diskConfig.defaultClientMode === 'base-url' ? 'base-url' : 'mitm';
    // The fleet switch for spending Codex reset credits. The redeemer reads it
    // off this object per refusal, so the assignment is the whole application —
    // and this one has to hot-apply in particular: "stop spending credits" must
    // not wait for a restart.
    config.autoRedeemResets = diskConfig.autoRedeemResets === true;
    // Read by the prober off this object per cycle, like the switch above.
    config.probeDisabledAccounts = diskConfig.probeDisabledAccounts === true;
    config.blockedModels = Array.isArray(diskConfig.blockedModels) ? diskConfig.blockedModels : [];
    // Sampled off this object when each request is dispatched (server.js
    // shouldStripOverageHeaders / shouldSynthesizeQuotaHeaders), so the reload
    // applies to subsequent requests.
    Object.assign(config, reloadedHeaderFlags(diskConfig));
    // Apply an sx.org key/mode change made on disk (e.g. via POST /teamclaude/reload).
    const diskSxKey = diskConfig.sx?.apiKey || null;
    const diskSxMode = diskConfig.sx?.mode || 'always';
    if (diskSxKey !== sx.apiKey || diskSxMode !== sx.mode) {
      config.sx = diskConfig.sx;
      if (diskSxKey) await sx.configure(diskSxKey, diskSxMode);
      else { sx.disable(); await sx.setMode(diskSxMode); }
    }
    if (prober) {
      const ms = (diskConfig.quotaProbeSeconds || 0) * 1000;
      if (ms !== prober.intervalMs) {
        config.quotaProbeSeconds = diskConfig.quotaProbeSeconds || 0;
        prober.reschedule(ms);
      }
    }
    if (warmer) {
      const diskSchedule = diskConfig.warmupSchedule || null;
      const ms = (diskConfig.warmupSeconds || 0) * 1000;
      if (diskSchedule) {
        // Validate and arm before publishing the disk value to live readers. A
        // bad hand edit leaves the prior schedule intact and makes reload fail.
        // An unchanged schedule keeps running, as an unchanged interval does
        // below (reloadSchedule; W3w, upstream c046e14).
        warmer.reloadSchedule(diskSchedule);
        config.warmupSchedule = diskSchedule;
        config.warmupSeconds = 0;
      } else if (config.warmupSchedule || ms !== warmer.intervalMs) {
        warmer.reschedule(ms);
        delete config.warmupSchedule;
        config.warmupSeconds = diskConfig.warmupSeconds || 0;
      }
      // Validated before anything is published, like the schedule above: a bad
      // hand edit fails the reload and keeps the running stagger.
      if (stagger) {
        stagger.configure(diskConfig.warmupStagger || null);
        if (diskConfig.warmupStagger) config.warmupStagger = diskConfig.warmupStagger;
        else delete config.warmupStagger;
        warmer.setSuspendSweeps(stagger.enabled);
      }
      config.warmOnExhaustion = !!diskConfig.warmOnExhaustion;
      // Align puts every seat on one clock; the stagger spreads them. The
      // stagger wins while it is configured, and align's setting is kept.
      warmer.setOnExhaustion(config.warmOnExhaustion && !config.warmupStagger);
    }
    return { added, removed };
  };
  // One reload at a time. The sync awaits a credential re-import per
  // importFrom account, and a second reload started in that gap (the TUI's R
  // while a CLI notify is in flight, say) would pair disk rows against a
  // manager list the first is still changing — and, now that a reload removes,
  // could drop an account by an index the other reload has already shifted.
  // Each caller waits for the previous reload to settle, whichever way it
  // settled, and then runs its own against the list as it stands.
  /** @type {Promise<unknown>} */
  let reloading = Promise.resolve();
  const reloadAccounts = () => {
    const next = reloading.catch(() => {}).then(doReload);
    reloading = next;
    return next;
  };

  // The account half of a save. The TUI's save below starts with it, and the
  // MCP endpoint uses it alone: an account changed there is changed in-process,
  // on a server that may have no TUI to save for it, and writing the settings
  // too would pin this server's resolved defaults into a file that never
  // spelled them out.
  const mergeAccountsOnto = (/** @type {Record<string, any>} */ diskConfig) => {
    diskConfig.accounts = mergeAccountsForSave(
      config.accounts, accountManager.accounts, diskConfig.accounts, removedAccountIds(config),
    );
    // The written list omits them, so they are gone from disk too and there
    // is nothing left to re-adopt. Holding the ids any longer would only
    // refuse an account the operator re-adds later.
    clearRemovedAccountIds(config);
    // And carries the additions, so a reload from now on finds their rows on
    // disk and has no reason to drop them.
    clearAddedAccountIds(config);
  };

  let tui = null;
  /** @type {Record<string, any>} */
  let hooks = {};

  if (useTUI) {
    tui = new TUI({
      accountManager, config, sx, activityLogPath, sessionTitles, versionLabel, updateAvailable,
      saveConfig: () => atomicConfigUpdate(async diskConfig => {
        mergeAccountsOnto(diskConfig);
        // Persist sx.org settings (set/cleared from the TUI settings screen).
        if (config.sx) diskConfig.sx = config.sx; else delete diskConfig.sx;
        // Persist other runtime-tunable settings edited from the TUI.
        if (config.switchThreshold != null) diskConfig.switchThreshold = config.switchThreshold;
        if (config.quotaProbeSeconds != null) diskConfig.quotaProbeSeconds = config.quotaProbeSeconds;
        if (config.probeDisabledAccounts != null) diskConfig.probeDisabledAccounts = config.probeDisabledAccounts;
        if (config.warmupSeconds != null) diskConfig.warmupSeconds = config.warmupSeconds;
        if (config.warmOnExhaustion != null) diskConfig.warmOnExhaustion = config.warmOnExhaustion;
        // The telemetry mode and the model blocklist are edited from the settings
        // screen too; the server reads them live from `config`, but without this
        // the edit never reached disk and was silently undone by the next start.
        if (config.eventLogging != null) diskConfig.eventLogging = config.eventLogging;
        if (config.quotaBarPercent != null) diskConfig.quotaBarPercent = config.quotaBarPercent;
        if (config.accountSort != null) diskConfig.accountSort = config.accountSort;
        if (config.defaultClientMode != null) diskConfig.defaultClientMode = config.defaultClientMode;
        if (config.autoRedeemResets != null) diskConfig.autoRedeemResets = config.autoRedeemResets;
        if (config.blockedModels != null) diskConfig.blockedModels = config.blockedModels;
        if (config.sessionTitles != null) diskConfig.sessionTitles = config.sessionTitles;
        // Persist the route table (edited from the TUI routes screen).
        if (config.routes != null) diskConfig.routes = config.routes;
      }),
      syncAccounts: reloadAccounts,
      // `l` key: sign in the chosen account's provider from inside the running
      // server. Same upsert the CLI uses — the account the BROWSER signed in as
      // is the one that gets the tokens, whichever row was picked — then an
      // in-process reload instead of the CLI's HTTP notify. Never exits: a
      // failed or cancelled login is a line in the activity pane, not the end of
      // the proxy.
      //
      // The TUI's login panel shows the link, copies it and takes the paste;
      // `onPrompt` hands it what it needs once the flow is listening. A browser
      // is opened here only when the terminal looks local. For Claude, that is
      // also the only case with a loopback listener: on a remote session it
      // could not be reached, and the code page's paste is the whole flow. Codex
      // always listens on 1455, because `ssh -L 1455:localhost:1455` makes it
      // reachable from the laptop.
      loginAccount: async (/** @type {Record<string, any>} */ account, /** @type {{ signal?: AbortSignal, onPrompt?: (prompt: import('./login-flow.js').LoginPrompt) => void }} */ { signal, onPrompt } = {}) => {
        const remote = isRemoteSession();
        let outcome;
        if (account && providerOf(account) === 'codex') {
          const flow = await startCodexLogin({ signal, timeoutMs: PANEL_LOGIN_TIMEOUT_MS });
          if (!remote && !signal?.aborted) openBrowser(flow.url);
          onPrompt?.({ provider: 'codex', url: flow.url, remote, listening: flow.listening, note: flow.listenError?.message ?? null, submit: flow.submit });
          outcome = await upsertCodexAccount(undefined, await flow.credentials, null, false);
        } else {
          const flow = await startOAuthLogin({ loopback: !remote, signal, timeoutMs: PANEL_LOGIN_TIMEOUT_MS });
          if (flow.browserUrl && !signal?.aborted) openBrowser(flow.browserUrl);
          onPrompt?.({ provider: 'claude', url: flow.url, remote, listening: Boolean(flow.browserUrl), note: null, submit: flow.submit });
          outcome = await upsertOAuthAccount(undefined, await flow.tokens, 'login', null, false, { fatal: false, notify: false });
        }
        await reloadAccounts();
        return outcome;
      },
      // `p` key: on-demand fleet-wide quota refresh. The prober is constructed
      // after the TUI, so this is a thunk over the closure variable.
      probeQuota: () => prober?.probeAll(),
      // ctrl-c / q from the TUI: funnel through the same idempotent shutdown as
      // POSIX signals (defined below). In raw mode ctrl-c never reaches the OS as
      // a signal, so without this the process would only tear down via keypress.
      onQuit: () => shutdown(),
    });
    hooks = {
      onRequestStart: (id, info) => tui.onRequestStart(id, info),
      onRequestModel: (id, info) => tui.onRequestModel(id, info),
      onRequestRouted: (id, info) => tui.onRequestRouted(id, info),
      onRequestEnd: (id, info) => tui.onRequestEnd(id, info),
    };
  }

  // In headless mode, wire activity-log writes directly via hooks + console.
  if (!tui && activityLogPath) {
    // 0600, matching the request log and the config (see tui.js for why).
    const aStream = createWriteStream(activityLogPath, { flags: 'a', mode: 0o600 });
    aStream.on('error', err => process.stderr.write(`[TeamClaude] activity log error: ${err.message}\n`));
    const ts = () => new Date().toLocaleTimeString('en-US', { hour12: false });
    const writeActivity = msg => {
      // Strip [TeamClaude] prefix to match TUI behaviour. Sanitized because a
      // log line is one line: a value carrying a newline would otherwise write
      // a second entry that reads as genuine, and this file is what deployments
      // join against to attribute traffic to a person.
      aStream.write(`${ts()}  ${sanitizeText(msg.replace(/^\[TeamClaude\]\s*/, ''))}\n`);
    };
    // Capture request completions via the hook
    const inFlight = new Map();
    hooks.onRequestStart = (id, info) => inFlight.set(id, { ...info, started: Date.now() });
    hooks.onRequestModel = (id, info) => {
      const r = inFlight.get(id);
      if (r && info.model) r.model = info.model;
      if (r && info.effort) r.effort = info.effort;
    };
    hooks.onRequestRouted = (id, info) => {
      const r = inFlight.get(id);
      if (r) r.account = info.account;
    };
    hooks.onRequestEnd = (id, info) => {
      const r = inFlight.get(id);
      inFlight.delete(id);
      const dur = r ? ((Date.now() - r.started) / 1000).toFixed(1) : '?';
      const acct = info.account || r?.account || '?';
      // The effort is client-supplied and has no fixed set of values, so it is
      // bounded here; the whole line is sanitised on the way out.
      const label = modelLabel(info.model, info.effort ? safeLine(info.effort, 16) : null);
      const model = label ? ` (${label})` : '';
      const sid = info.sessionId ? `${info.sessionId.slice(0, 6)} ` : '';
      const client = (info.client || r?.client) ? `[${info.client || r.client}] ` : '';
      const pin = (info.pinned || r?.pinned) ? ' [pin]' : '';
      // A non-2xx answer from upstream names its error type after the status (W3e, ec8c975).
      writeActivity(`${client}${sid}${info.method} ${info.path}${model} → ${acct}${pin} (${statusLabel(info.status, info.errorType)}, ${dur}s)`);
    };
    // Tee console output to the activity log as well
    const origLog = console.log;
    const origErr = console.error;
    console.log = (...a) => { const m = a.join(' '); origLog(m); writeActivity(m); };
    console.error = (...a) => { const m = a.join(' '); origErr(m); writeActivity(m); };
    process.on('exit', () => aStream.end());
  }

  // Routing decisions, for GET /teamclaude/events (plan's seats tab).
  const routingEvents = new RoutingEvents();
  routingEvents.tapConsole();
  hooks.routingEvents = routingEvents;

  // Expose reload to the proxy's control endpoint (works with or without TUI).
  hooks.reload = reloadAccounts;
  hooks.persistAccounts = () => atomicConfigUpdate(mergeAccountsOnto);

  // Account controls for the dashboard's POST /teamclaude/{priority,disable}.
  // Written through atomicConfigUpdate under the config lock, so a concurrent
  // TUI edit cannot be clobbered and an op that throws leaves the file as it
  // was. The endpoint runs hooks.reload afterwards, which is what makes the
  // change take effect live — not done here, so a failed reload is reported
  // separately from a refused write.
  hooks.setAccountPriority = async (/** @type {string} */ account, /** @type {any} */ spec) => {
    /** @type {{ name: string, priority: number }|undefined} */
    let result;
    await atomicConfigUpdate((/** @type {any} */ diskConfig) => { result = setAccountPriority(diskConfig, account, spec); });
    return result;
  };
  hooks.setAccountDisabled = async (/** @type {string} */ account, /** @type {boolean} */ disabled, /** @type {any} */ spec) => {
    /** @type {{ name: string, disabled: boolean }|undefined} */
    let result;
    await atomicConfigUpdate((/** @type {any} */ diskConfig) => { result = setAccountDisabled(diskConfig, account, disabled, spec); });
    return result;
  };

  // Whether one of a Codex account's free rate-limit reset credits should be
  // spent to undo a spent weekly window. Wired as a hook rather than reached
  // from the request path directly: the forwarding path stays ignorant of a
  // provider's billing features, and a server built without it (every test that
  // is not about redemption) simply refuses as before. The shared config, so the
  // fleet switch (`autoRedeemResets`) is read live — a TUI toggle or a reload
  // binds on the next refusal, not the next restart.
  const redeemer = new ResetCreditRedeemer(accountManager, { config });
  // Banked Claude usage-limit resets, armed by the same switch (autoRedeemResets).
  const claudeRedeemer = new ClaudeResetRedeemer(accountManager, { config, persist: () => saveState({ quota: accountManager.exportQuotaState(), clients: clientUsage.exportState(), usageDimensions: dimensionUsage.exportState() }) });
  hooks.redeemClaudeResetForPool = (/** @type {Record<string, any>[]} */ accounts, /** @type {{ model?: string|null }} */ opts = {}) => claudeRedeemer.maybeRedeemForPool(accounts, opts);
  hooks.redeemCodexResetForPool = (/** @type {Record<string, any>[]} */ accounts) => redeemer.maybeRedeemForPool(accounts);
  hooks.getStatusExtra = () => ({
    // Read live from the shared config (not a startup snapshot) so the TUI's
    // blocklist editor shows up in `status` immediately, the same way the
    // per-request gate in server.js picks it up.
    blockedModels: [...(config.blockedModels || [])],
    // Per-client usage (proxy.clientKeys) — empty object when unconfigured.
    clients: clientUsage.export(),
    // Per-dimension usage (proxy.usageDimensions) — empty when unconfigured.
    usageDimensions: dimensionUsage.export(),
    server: {
      version: serverVersion,
      versionLabel,
      updateAvailable,
      startedAt: new Date(serverStartedAt).toISOString(),
      uptimeSeconds: Math.round((Date.now() - serverStartedAt) / 1000),
      pid: process.pid,
      rssBytes: process.memoryUsage().rss,
      port,
      upstream: config.upstream || 'https://api.anthropic.com',
      eventLoop: eventLoopMonitor.status(),
      // proxy.tls listener state; null when TLS is not configured.
      tls: tlsStatus,
    },
    callbackSync: credentialSync.summary(),
    probe: prober?.getStatus() || {
      enabled: false,
      intervalSeconds: config.quotaProbeSeconds || 0,
      running: false,
      accounts: accountManager.accounts.map(account => ({
        name: account.name,
        // The Prober's own rule, not a copy of it (#512).
        status: probeApplicable(account) ? 'never' : 'not-applicable',
        lastProbedAt: null,
        startedAt: null,
        durationMs: null,
        error: null,
      })),
    },
    warm: warmer?.getStatus() || {
      enabled: false,
      intervalSeconds: config.warmupSeconds || 0,
      onExhaustion: !!config.warmOnExhaustion,
      transport: config.warmTransport || 'direct',
      lastTrigger: null,
      running: false,
      accounts: accountManager.accounts.map(account => ({
        name: account.name,
        status: warmApplicable(account) ? 'never' : 'not-applicable',
        lastWarmedAt: null,
        startedAt: null,
        durationMs: null,
        error: null,
      })),
    },
  });
  // Per-seat view for the plan's Seats tile and `teamclaude resets` (src/seat-resets.js): banked resets
  // (read-only; nothing here spends), windows left this week from a ledger of window starts, and the
  // next window. The probe is one zero-spend usage request per seat: shortly after start, every 30 min,
  // and on demand (GET /teamclaude/resets?probe=1), at most once per 10 minutes.
  const windowLedger = new WindowLedger({ statePath: getConfigPath().replace(/\.json$/, '') + '-windows.json' });
  accountManager.on5hWindowStarted((/** @type {{ account: Record<string, any> }} */ { account }) => windowLedger.record(account.name, account.quota?.unified7d, account.quota?.unified7dReset));
  const resetsProbe = new ResetsProbe({
    accounts: () => accountManager.accounts,
    refresh: (account, force) => accountManager.ensureTokenFresh(account.index, force),
    fetchProfile: (account) => fetchProfile(account.credential, account.routing ?? null),
    applyProfile: (account, profile) => {
      const was = `${account.seatTier ?? '?'}/${account.rateLimitTier ?? '?'}`;
      accountManager.applyProfileData(account.index, profile);
      const now = `${account.seatTier ?? '?'}/${account.rateLimitTier ?? '?'}`;
      if (was !== now) console.log(`[TeamClaude] Tier of "${safeLine(account.name, 64)}" changed: ${safeLine(was, 80)} → ${safeLine(now, 80)} (from its OAuth profile)`);
    },
    applyUsage: (account, usage) => accountManager.applyUsageData(account.index, usage),
  });
  let resetRulesAfterProbe = () => {};
  // The request ledger, once it exists (it is opened further down, before the server listens): each reported
  // reset-rule attempt writes a row there too.
  /** @type {import('./request-ledger.js').RequestLedger|null} */
  let ruleLedger = null;
  // How often the rules were turned away locally (hold, cooldown, spacing, lock, off) since this process
  // started: no line or row for those, one counter each, in GET /teamclaude/resets (Sen 2026-12-16 06:34).
  const ruleQuietRefusals = quietRefusalCounts();
  const probeResetsQuietly = () => resetsProbe.probe().then(() => resetRulesAfterProbe()).catch((/** @type {any} */ e) => console.error(`[TeamClaude] Seat resets probe failed: ${e?.message || e}`));
  setTimeout(probeResetsQuietly, 60_000).unref?.();
  // every 30 min (Sen 2026-11-16, JP's reset strategy item 1): one zero-spend usage read per seat
  setInterval(probeResetsQuietly, RESETS_PROBE_EVERY_MS).unref?.();
  const seatView = (/** @type {{ dryRun?: boolean }} */ { dryRun = false } = {}) => seatRows({
    accounts: accountManager.accounts,
    ledger: windowLedger,
    probe: resetsProbe,
    staggerSeats: /** @type {any} */ (stagger?.status())?.seats || [],
    poolWeeklyRemaining: accountManager.getQuotaSummary()?.aggregate?.weeklyShared?.remaining ?? null,
    now: Date.now(),
    dryRun,
  });
  // The automatic banked-reset rules (src/reset-rules.js; JP 2026-11-16 "our automatic reset strategy").
  // Decided on each Claude response (with how long the seat had been idle) and after each probe; armed
  // by the same fleet switch as the pool-dry spend. One journal line per rule attempt, with the seat,
  // the grant and the before/after use.
  const tryResetRule = (/** @type {any} */ account, /** @type {number|null} */ idleMs) => {
    if (config.autoRedeemResets !== true || account?.disabled) return;
    const kept = resetsProbe.byName.get(account.name)?.kept;
    // the pool summary only matters at a 5-hour wall; skip building it on every other response
    // The pool figure is the SERVABLE 5-hour remaining: seats whose week is spent cannot serve whatever
    // their 5h says (2026-11-16 13:08–14:30: the plain remaining read ~60 % through a full wall, so the
    // rule never fired). The wall is the seat's own 5h switch threshold (see reset-rules.js).
    const fiveHourWall = accountManager.thresholdFor('unified5h', account);
    const servable5h = () => accountManager.getQuotaSummary()?.aggregate?.fiveHour?.servableRemaining ?? null;
    const pool5hRemaining = (account.quota?.unified5h ?? 0) >= atWall(fiveHourWall) ? servable5h() : null;
    // A seat parked at a threshold or rejected while the others serve gets no request; the probe pass
    // reaches it, and the 'expiring' rule spends its next grant before it expires (reset-rules.js).
    const pick = ruleFor(account, { now: Date.now(), kept, idleMs, pool5hRemaining, fiveHourWall, outOfRotation: outOfRotation(accountManager.unavailableReason(account, null)) });
    if (!pick) return;
    // The audit fields (Flow c72cd862): when the attempt began and the pool's live_seats then, from the same
    // function /teamclaude/quota reads. Taken before the live read and any spend; the decision above is unchanged.
    const audit = { rule: pick.rule, seat: account.name, at: new Date().toISOString(), liveSeats: accountManager.liveSeats().live_seats, ledger: ruleLedger, quiet: ruleQuietRefusals };
    claudeRedeemer.redeemByRule(account, pick.rule, pick.reason, { pool5h: servable5h }).then((r) => {
      // the cheap refusals (hold, cooldown, spacing, lock) would log on every response; a live read's
      // verdict, a spend or a no-verdict always logs, with a request-ledger row; the cheap ones are counted
      // (src/reset-rule-audit.js)
      reportResetRuleAttempt({ ...audit, r });
      if (r.redeemed) probeResetsQuietly();
    }).catch((/** @type {any} */ e) => reportResetRuleFailure({ ...audit, error: e }));
  };
  accountManager.onSeatRequest(({ account, idleMs }) => tryResetRule(account, idleMs));
  // After each probe: the 5-hour rule, and the 'expiring' rule for a seat out of rotation (idle 0 is never a
  // work-block start, so the expiry rule waits for a real request). One attempt runs at a time, so the
  // seats are tried earliest next-grant expiry first (xreview PR 200 r1 #2).
  resetRulesAfterProbe = () => { for (const a of byEarliestExpiry(accountManager.accounts, (a) => resetsProbe.byName.get(a.name)?.kept)) tryResetRule(a, 0); };
  hooks.getQuotaExtra = () => ({ warmup: resolveWarmupConfig(config), stagger: stagger?.status() || { enabled: false }, seats: seatView() });
  /** @type {any} */ (hooks).getSeatResets = async (/** @type {{ probe?: boolean, dryRun?: boolean }} */ { probe = false, dryRun = false } = {}) => {
    if (probe) await resetsProbe.probe();
    const seats = seatView({ dryRun });
    if (dryRun) for (const r of seats) console.log(`[TeamClaude] Resets dry run: "${r.name}" would ${r.redeem?.would ? '' : 'NOT '}redeem: ${r.redeem?.reason}`);
    return { armed: config.autoRedeemResets === true, probedAt: resetsProbe.lastProbeAt ? new Date(resetsProbe.lastProbeAt).toISOString() : null, ruleQuietRefusals: { ...ruleQuietRefusals }, seats };
  };
  // The operator's single-seat spend (POST /teamclaude/resets/redeem, `teamclaude resets redeem <seat>`).
  // One line in the journal per call, with the weekly use before and after; a real spend refreshes the
  // seat rows so /teamclaude/quota stops showing the spent reset.
  /** @type {any} */ (hooks).redeemSeatReset = async (/** @type {{ seat: string, dryRun?: boolean, fiveHour?: boolean, breakHold?: boolean, via?: string }} */ { seat, dryRun = false, fiveHour = false, breakHold = false, via = '' }) => {
    const r = await claudeRedeemer.redeemNamed(seat, { dryRun, fiveHour, breakHold });
    const pct = (/** @type {number|null|undefined} */ v) => (v == null ? '?' : `${Math.round(v * 100)}%`);
    const verdict = r.redeemed ? `REDEEMED (${r.result}, ${r.resetsLeft ?? '?'} left, cleared ${(r.cleared || []).join(', ') || '?'})` : r.maybeSpent ? 'NO VERDICT (may be spent)' : r.wouldRedeem ? 'would redeem' : 'not redeemed';
    console.log(`[TeamClaude] Seat reset ${dryRun ? 'dry run' : 'redeem'}${fiveHour ? ' (5-hour)' : ''} ${via} for "${safeLine(r.account || seat, 64)}" (grant ${r.grantId ?? '?'}): ${verdict} — ${r.reason}${r.holdBroken ? '; hold broken by operator' : ''}; weekly ${pct(r.weeklyBefore)} → ${pct(r.weeklyAfter)}, 5h ${pct(r.fiveHourBefore)} → ${pct(r.fiveHourAfter)}`);
    if (r.redeemed) await resetsProbe.probe({ force: true }).catch((/** @type {any} */ e) => console.error(`[TeamClaude] Seat resets probe failed: ${e?.message || e}`));
    return r;
  };

  // Web-dashboard control hooks — consumed by the /teamclaude/* endpoints in
  // server.js. They work with or without the TUI, so the browser dashboard can
  // drive the daemon (which, being TTY-less, can't host the interactive TUI).
  hooks.persistThreshold = (value) => {
    config.switchThreshold = value; // keep in-memory config in sync with the live rotation
    return atomicConfigUpdate(async diskConfig => { diskConfig.switchThreshold = value; });
  };
  // Settings view (GET/POST /teamclaude/settings). Reads the file, not the live
  // object, so the view shows what a restart would load. A save validates every
  // change first (nothing is written on a bad one), backs up the version it
  // replaces, writes under the config lock, then runs the normal reload so the
  // hot keys apply at once; settings.js reports which keys wait for a restart.
  Object.assign(hooks, {
    getSettings: async () => publicSettings(await loadConfig() || {}),
    /** @param {any} changes */
    saveSettings: (changes) => saveSettings(changes, reloadAccounts),
  });
  hooks.persistAccountDisabled = (name, disabled) =>
    atomicConfigUpdate(async diskConfig => {
      const acct = diskConfig.accounts?.find(a => a.name === name);
      if (acct) acct.disabled = disabled;
    });
  // Browser-driven OAuth re-login (the dashboard's per-account Reauth button).
  // Fresh tokens are written to disk, then the normal reload path propagates
  // them into the running account — which also clears a stuck 'error' status.
  hooks.reauth = createReauthManager({
    accountManager,
    persistTokens: (name, creds, profile) => atomicConfigUpdate(async diskConfig => {
      const acct = diskConfig.accounts?.find(a => a.name === name);
      if (!acct) throw new Error(`account "${name}" no longer in config`);
      acct.accessToken = creds.accessToken;
      acct.refreshToken = creds.refreshToken;
      acct.expiresAt = creds.expiresAt;
      // A re-login is a full sign-in: the moment its refresh token's life
      // starts (measured-token-lifetime.js, Flow d74d1873).
      recordSignIn(acct, Date.now());
      if (profile.accountUuid && !acct.accountUuid) acct.accountUuid = profile.accountUuid;
      if (profile.orgUuid && !acct.orgUuid) acct.orgUuid = profile.orgUuid;
      if (profile.orgName && !acct.orgName) acct.orgName = profile.orgName;
      // A reauthed account owns a fresh token family: stop re-importing stale
      // credentials from a Claude Code file (which would also shadow these
      // tokens on every reload).
      if (acct.importFrom) {
        delete acct.importFrom;
        acct.source = 'login';
      }
    }),
    reload: reloadAccounts,
    otherSessionPending: () => !!hooks.addAccount?.pending(),
  });
  // Browser-driven sign-in for a new account (the dashboard's Add account
  // button). The save goes through the same upsert as `teamclaude login`, so
  // naming, dedup and the callback.net record match a CLI login; the reload
  // then brings the row into the running fleet. notify:false — this IS the
  // running server, so it reloads itself instead of poking its own port.
  hooks.addAccount = createAddAccountManager({
    saveAccount: (creds, name) => upsertOAuthAccount(name, creds, 'login', null, false, { fatal: false, notify: false }),
    reload: reloadAccounts,
    otherSessionPending: () => !!hooks.reauth?.pending(),
    nameTaken: (/** @type {string} */ name) => accountManager.accounts.some(a => a.name === name),
  });

  // The MITM chain is minted or renewed here, before the port opens: a first
  // chain when the config dir has none, or a stored one that falls short (a
  // host the accounts now need, or under 30 days left). `env` and `run` only
  // read the CA (clientCa, row be9d3488), so this start is where a client's
  // CA comes from; a renewal left to the first intercepted CONNECT would land
  // after a client had been launched trusting the CA it replaces. A CA this
  // host cannot serve from (a client's copy of another proxy's) is refused and
  // logged, never minted over. Skipped when something already listens on the
  // port: this start is about to fail, and the server holding the port
  // presents the chain on disk.
  if (!(await isProxyUp(port, (await resolveClientDialHost(bindHost).catch(() => '127.0.0.1'))).catch(() => true))) {
    await ensureCerts(mitmHosts(config)).catch((err) => console.error(`[TeamClaude] Could not renew the MITM certificate: ${err.message}`));
  }
  // The request ledger (row ea2a3877): one durable JSONL record per finished request, beside the config
  // (<config>-requests/requests-<UTC day>.jsonl, 30 days). `requestLedger: false` turns it off; { dir, keepDays }
  // moves or shortens it. Read at start only: a reload does not move it.
  const requestLedger = requestLedgerFrom(config.requestLedger, getConfigPath());
  if (requestLedger) console.log(`[TeamClaude] Request ledger: ${requestLedger.stats().dir}`);
  ruleLedger = requestLedger;
  const server = createProxyServer(accountManager, config, hooks, sx, clientUsage, dimensionUsage, { bindHost, requestLedger });

  // Optional TLS listener (proxy.tls): a second port serving the same handlers
  // over TLS. A malformed block is reported (log + status) and TLS stays off;
  // exiting would protect no key — the plain port serves either way — and
  // would take down every local client over a typo.
  let tlsCfg = null;
  let tlsConfigError = null;
  try { tlsCfg = resolveTlsConfig(config.proxy); }
  catch (err) {
    tlsConfigError = /** @type {any} */ (err).message;
    console.error(`[TeamClaude] TLS listener not started: ${tlsConfigError}`);
  }
  /** @type {import('node:tls').Server | null} */
  let tlsServer = null;
  /** @type {Record<string, any> | null} */
  let tlsStatus = tlsCfg ? { enabled: true, listening: false, port: tlsCfg.port }
    : tlsConfigError ? { enabled: false, listening: false, error: tlsConfigError } : null;
  // Catch bind-time errors (e.g. EADDRINUSE) only. Once the socket is bound we
  // remove this handler so a later runtime 'error' isn't misreported as a
  // listen failure and exit the whole proxy.
  const onListenError = err => handleServerListenError(err, port);
  server.once('error', onListenError);

  server.listen(port, bindHost, () => {
    // Bind succeeded: stop treating errors as listen failures, but keep a
    // benign runtime handler so a later 'error' is logged rather than thrown.
    server.removeListener('error', onListenError);
    server.on('error', err => console.error(`[TeamClaude] Server error: ${err.message}`));
    // The TLS port starts only once the plain one is up. A TLS failure (bad
    // cert path, port in use) is logged and leaves the plain proxy serving:
    // this process is every local client's proxy too.
    if (tlsCfg) {
      const cfg = tlsCfg;
      const tlsHost = cfg.host || bindHost;
      loadListenerCredentials(cfg).then((creds) => {
        const srv = createTlsListener(server, creds);
        /** @param {Error} err */
        const onBindError = (err) => {
          console.error(`[TeamClaude] TLS listener on ${tlsHost}:${cfg.port} failed: ${err.message} (plain listener unaffected)`);
          tlsStatus = { ...tlsStatus, listening: false, error: err.message };
        };
        srv.once('error', onBindError);
        srv.listen(cfg.port, tlsHost, () => {
          srv.removeListener('error', onBindError);
          tlsServer = srv;
          srv.on('error', (err) => console.error(`[TeamClaude] TLS listener error: ${err.message}`));
          tlsStatus = { enabled: true, listening: true, host: tlsHost, port: cfg.port, certificate: creds.source,
            caPath: creds.caPath, caBundlePath: creds.bundlePath };
          console.log(`[TeamClaude] TLS listener: https://${tlsHost}:${cfg.port} (${creds.source === 'files' ? 'certificate from proxy.tls.cert/key' : 'automatic certificate'}${creds.regenerated ? ', newly issued' : ''})`
            + (creds.bundlePath ? ` — clients trust ${creds.bundlePath}` : ''));
        });
      }).catch((err) => {
        console.error(`[TeamClaude] TLS listener not started: ${err.message} (plain listener unaffected)`);
        tlsStatus = { ...tlsStatus, listening: false, error: err.message };
      });
    }
    // Announce an egress proxy, especially one inherited from the environment:
    // it changes where every upstream byte goes, and a value nobody typed here
    // should never be in force silently.
    const egressProxy = getUpstreamProxy();
    if (egressProxy.proxy) {
      const via = egressProxy.source.startsWith('env:') ? ` (from ${egressProxy.source.slice(4)})` : '';
      console.log(`[TeamClaude] Upstream proxy: ${describeProxy(egressProxy.proxy)}${via}`);
    } else if (egressProxy.source === 'self') {
      // Almost always a shell that ran `eval "$(teamclaude env)"` before starting
      // the server. Silently going direct is right; saying nothing is not.
      console.log(`[TeamClaude] Upstream proxy: direct — ${describeSelfProxy(egressProxy)}`);
    }
    if (tui) {
      const held = earlyConsole?.release() ?? [];
      tui.start();
      // In the order they were said, ahead of the line that follows them.
      for (const line of held) console.log(line);
      console.log(`Listening on port ${port} with ${accounts.length} account(s)`);
    } else {
      // Same test as `tuiExpected`, so this holds nothing; released all the same
      // so a line can never stay held if the two ever come to disagree.
      for (const line of earlyConsole?.release() ?? []) console.log(line);
      const sep = '='.repeat(60);
      console.log('');
      console.log(sep);
      console.log('  TeamClaude Proxy');
      console.log(sep);
      console.log(`  Bind:       ${bindHost}:${port}${bindHost === '127.0.0.1' ? ' (localhost only)' : ' (reachable off-box — ensure proxy.apiKey is set)'}`);
      console.log(`  Accounts:   ${accounts.length}`);
      console.log(`  Threshold:  ${(threshold * 100).toFixed(0)}%`);
      console.log(`  Upstream:   ${config.upstream || 'https://api.anthropic.com'}`);
      console.log('');
      accounts.forEach((a, i) => {
        console.log(`  [${i + 1}] ${a.name} (${a.type})`);
      });
      console.log('');
      console.log('  Run Claude through proxy:  teamclaude run');
      console.log('  Show env vars:             teamclaude env');
      console.log(sep);
      console.log('');
    }
  });

  // Reflect the active account in the terminal title so a backgrounded/tabbed
  // server is glanceable. Works in both TUI and headless modes.
  const stopTitle = startTerminalTitleUpdater(accountManager);

  // Persist quota every minute; unref so it never keeps the process alive.
  warnRefreshTokenExpiry(accountManager.accounts);
  warnMeasuredExpiry(claudeAccounts());
  quotaSaveInterval = setInterval(() => {
    persistQuotaState();
    warnRefreshTokenExpiry(accountManager.accounts);
    warnMeasuredExpiry(claudeAccounts());
  }, 60_000);
  quotaSaveInterval.unref?.();

  // Start the opt-in quota probe (no-op when quotaProbeSeconds is 0).
  prober = new Prober(accountManager, {
    intervalMs: (config.quotaProbeSeconds || 0) * 1000,
    profileFn: fetchProfile,
    config,
  });
  // The web dashboard's one-shot probe button (POST /teamclaude/probe) and the
  // MCP probe_quota tool: the same zero-spend probe as a cycle, and each
  // Anthropic account's OAuth profile read at once whatever the hourly recheck
  // says (upstream acadf43; the TUI's `p` key is not ported, it stays a plain
  // cycle). Assigned after construction because the hook object is already
  // shared with the server created above.
  hooks.probeQuota = () => prober?.probeAll({ forceProfile: true });
  prober.start();
  // A money cap (accounts[].maxSpend) is judged against the month-to-date
  // figure only the probe refreshes — a response carries none — so with the
  // probe off it binds only after a manual `p` refresh. Said once at start,
  // like the config warnings in config-ops.js, rather than silently leaving a
  // budget unenforced.
  if (!(config.quotaProbeSeconds > 0) && accountManager.accounts.some(a => a.maxSpend != null)) {
    console.error('[TeamClaude] accounts[].maxSpend is set but the quota probe is off (quotaProbeSeconds = 0) — the spend figure it is judged against is only refreshed by the probe, so the cap only binds after a manual `p` refresh; run `teamclaude probe <seconds>`');
  }

  // Start the opt-in keep-warm scheduler. Interval mode runs relative to server
  // startup; reset-target modes restore their next occurrence from config.
  warmer = new Warmer(accountManager, {
    intervalMs: (config.warmupSeconds || 0) * 1000,
    schedule: config.warmupSchedule || null,
    onExhaustion: !!config.warmOnExhaustion && !config.warmupStagger,
    transport: config.warmTransport || 'direct',
    port,
    // The address the socket holds, read at each warm-up (security scan 12-11 F13).
    host: () => dialAddress(server.address()),
    apiKey: config.proxy?.apiKey,
  });
  warmer.start();
  // The day's plan and the served slots survive a restart (beside the config).
  stagger = new StaggerAnchors(accountManager, warmer, {
    statePath: getConfigPath().replace(/\.json$/, '') + '-stagger.json',
  });
  try { stagger.configure(config.warmupStagger || null); }
  catch (err) { console.error(`[TeamClaude] warmupStagger ignored: ${/** @type {any} */ (err)?.message || err}`); }
  warmer.setSuspendSweeps(stagger.enabled);

  // The first credential-sync pass, and the daily one after it. Not awaited:
  // the store is reached over the network and the proxy serves meanwhile.
  credentialSync.start().catch(() => {});

  // Background self-update for a backgrounded (headless) server. Skipped under
  // the TUI, where npm's install output would corrupt the display — interactive
  // users update via `teamclaude run` (post-session) or `teamclaude update`.
  // Not awaited, and nothing inside it is synchronous: the npm probe and the
  // install are child processes the loop runs beside (#353), so this never
  // holds up a request.
  if (!tui) autoUpdate({ config }).catch(() => {});

  // One idempotent shutdown funnel for BOTH modes and BOTH triggers: POSIX
  // signals (SIGINT/SIGTERM/SIGHUP) and the TUI's ctrl-c / q keypress (which in
  // raw mode never reaches the OS as a signal). Guards re-entry: a second ctrl-c — an
  // impatient user, or a signal racing the keypress — forces an immediate exit
  // instead of re-running teardown, which would re-arm server.close() and leak a
  // 'close' listener on the server each time (MaxListenersExceededWarning).
  let shuttingDown = false;
  async function shutdown() {
    if (shuttingDown) process.exit(0); // second ctrl-c: stop waiting, just go
    shuttingDown = true;
    try { tui?.stop(); } catch { /* terminal already restored */ }
    stopTitle();
    if (!tui) console.log('\n[TeamClaude] Shutting down...');
    prober?.stop();
    stagger?.stop();
    warmer?.stop();
    credentialSync.stop();
    eventLoopMonitor.stop();
    if (quotaSaveInterval) clearInterval(quotaSaveInterval);
    // Drain (src/drain.js): stop listening, let responses already being delivered finish (new
    // requests get a retryable 503), then close what is left and exit. The deadline and the drain
    // start BEFORE anything is awaited, so a slow save cannot eat the service manager's TERM-to-KILL
    // window; the one quota save runs after the drain, inside the hard-exit timer. A second signal
    // still exits at once (above).
    const drainMs = drainMsFrom(config);
    setTimeout(() => process.exit(0), drainMs + 3000).unref?.();
    await drain({
      am: accountManager,
      drainMs,
      marker: DRAIN_MARKER,
      closeListeners: () => { tlsServer?.close(); server.close(); server.closeIdleConnections?.(); },
      closeAll: () => { /** @type {any} */ (tlsServer)?.closeAllConnections?.(); server.closeAllConnections?.(); },
    });
    await persistQuotaState(); // after the drain: includes what the drained streams spent
    process.exit(0);
  }
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  // A closed pane or a dropped SSH session hangs up the controlling terminal.
  // SIGHUP's default action kills the process where it stands, skipping stop()
  // and the quota-state save; routed through the same funnel, a vanished
  // terminal is an orderly exit like any other.
  process.on('SIGHUP', shutdown);
}

// ── import ──────────────────────────────────────────────────

async function importCommand() {
  // First-run entry point: the file has to exist (and the egress proxy be
  // applied) before anything reaches the network. The list is not written back
  // from this copy — upsertOAuthAccount re-reads the file when it saves.
  const config = await loadOrCreateConfig();

  let name = argValue('--name');
  const jsonStr = argValue('--json');
  // The profile lookup below is already the account's traffic.
  const { routing, store } = loginRouting(config);
  await requireWorkingRouting(routing, upstreamFor({ type: 'oauth' }, config.upstream));

  let creds;
  if (jsonStr) {
    // The tokens, as {"claudeAiOauth":{"accessToken":…,"refreshToken":…,"expiresAt":…}} or flat. `--json -` reads
    // them from stdin and `--json env:NAME` from the environment; an inline value sits in this process's argv, which
    // other local users can read, so it still works but warns (security scan 12-11 F34).
    let text;
    try {
      const got = await resolveSecretArg(jsonStr);
      if (got.inline) console.error(inlineSecretWarning('--json', '--json - (stdin, e.g. < creds.json) or --json env:NAME'));
      text = got.value;
    } catch (/** @type {any} */ err) {
      console.error(`--json: ${err instanceof ArgvSecretError ? err.message : err?.message || err}`);
      process.exit(1);
    }
    try {
      const raw = JSON.parse(text);
      const data = raw.claudeAiOauth || raw;
      if (!data.accessToken) {
        console.error('JSON must contain "accessToken" (directly or under "claudeAiOauth")');
        process.exit(1);
      }
      creds = {
        accessToken: data.accessToken,
        refreshToken: data.refreshToken,
        expiresAt: data.expiresAt,
        // As importCredentials does for a file: only when the source states it.
        ...(data.refreshTokenExpiresAt != null && { refreshTokenExpiresAt: data.refreshTokenExpiresAt }),
      };
    } catch {
      // Not err.message: JSON.parse quotes the text it failed on, and that text holds the tokens (xreview PR 166 r1).
      console.error('Failed to parse --json: not valid JSON (the text is not shown: it holds the tokens)');
      process.exit(1);
    }
  } else {
    const fromPath = argValue('--from') || '~/.claude/.credentials.json';
    try {
      creds = await importCredentials(fromPath);
    } catch (err) {
      console.error(`Failed to import from ${fromPath}: ${err.message}`);
      process.exit(1);
    }
  }

  await upsertOAuthAccount(name, creds, 'import', routing, store);
}

// ── login ───────────────────────────────────────────────────

/**
 * The --routing flag: the account's own egress proxy URL
 * (http/socks4/socks4a/socks5/socks5h with optional user:pass auth, see
 * account-routing.js), or `none` for "no proxy", spelled as `teamclaude
 * routing <name> none` spells it. An invalid value is a hard CLI error: a typo
 * must not quietly add an account that goes direct.
 * @returns {{ given: boolean, routing: import('./account-routing.js').RoutingProxy|null }}
 * `given` is false when the flag is absent; given with a null routing is `none`.
 */
function routingFlag() {
  // Both spellings, and a flag with nothing after it is an error rather than
  // an absent flag. Every other option here can afford to be ignored when it
  // is mistyped; this one cannot, because what happens instead is the sign-in
  // leaving from this machine's own address.
  const inline = args.find(a => a.startsWith('--routing='));
  if (inline == null && !args.includes('--routing')) return { given: false, routing: null };
  const raw = inline != null ? inline.slice('--routing='.length) : argValue('--routing');
  if (!raw || raw.startsWith('--')) {
    console.error('--routing needs a proxy URL, e.g. --routing "socks5h://alice:s3cret@proxy.example.com:1080" (or none)');
    process.exit(1);
  }
  // Before the parse, which would read a bare word as a proxy HOST named "none".
  if (/^(none|off|-)$/i.test(raw)) return { given: true, routing: null };
  // env:NAME keeps a proxy password out of argv, which other local users can read (security scan F34). `-` already
  // means none here, so stdin is not offered.
  let url = raw;
  try {
    const fromEnv = fromEnvSpelling(raw);
    if (fromEnv != null) url = fromEnv.trim();
    else if (urlHasCredentials(raw)) console.error(inlineSecretWarning('--routing', '--routing env:NAME (the URL in an environment variable)'));
  } catch (/** @type {any} */ err) {
    console.error(`--routing: ${err.message}`);
    process.exit(1);
  }
  try {
    return { given: true, routing: parseRoutingUrl(url) };
  } catch (/** @type {any} */ err) {
    console.error(`Invalid --routing value: ${err.message}`);
    process.exit(1);
  }
}

/**
 * The routing a login or import leaves by, and whether to store it.
 *
 * `--routing` wins and is written onto the entry, `none` included: that signs
 * in without a proxy and clears the one the entry had, which is the way out
 * when a stored proxy is dead and the account needs a new sign-in. Without the
 * flag, an account that `--name` identifies and that already has a routing
 * lends its own: signing that account in again is that account's traffic. A
 * borrowed routing is used for the network calls only and never written back:
 * the sign-in may turn out to be a different identity, and a new entry must
 * not inherit a proxy by sharing a name.
 * @param {Record<string, any>} config
 * @returns {{ routing: import('./account-routing.js').RoutingProxy|null, store: boolean }}
 * `store` with a null routing means "clear it".
 */
function loginRouting(config) {
  const flag = routingFlag();
  if (flag.given) {
    refuseSelfRouting(flag.routing, config);
    return { routing: flag.routing, store: true };
  }
  const name = argValue('--name');
  const named = name ? matchAccounts(config.accounts || [], name, argValue('--org')) : [];
  const stored = named.length === 1 ? accountRouting(named[0], localListener(config)) : null;
  if (stored) console.log(`Using the routing stored on "${named[0].name}": ${describeRouting(stored)}`);
  return { routing: stored, store: false };
}

/**
 * Exit when `routing` names this server's own listener. The MITM listener
 * intercepts api.anthropic.com, so a request tunnelled through it would come
 * straight back into forwardRequest and go around again; the fleet
 * upstreamProxy setting refuses the same address (resolveUpstreamProxy), and
 * the server drops such a routing on load (accountRouting), so writing it
 * would only store a value the server then ignores. Before the proxy test:
 * that test would pass, because this server does answer a CONNECT.
 * @param {import('./account-routing.js').RoutingProxy|null} routing
 * @param {Record<string, any>} config
 */
function refuseSelfRouting(routing, config) {
  if (!routing || !isSelfProxy(routing, localListener(config))) return;
  console.error(`${describeRouting(routing)} is this server's own address; routing an account through it would loop back into this proxy.`);
  process.exit(1);
}

/**
 * Exit unless `routing` can reach `upstreamUrl`'s host, before anything is
 * changed or a browser is opened: an OAuth code is single-use, and finding
 * out at the token exchange that the proxy password was wrong costs the whole
 * sign-in. `--no-check` skips it, for a proxy that is not up yet.
 * @param {import('./account-routing.js').RoutingProxy|null} routing
 * @param {string} upstreamUrl
 */
async function requireWorkingRouting(routing, upstreamUrl) {
  if (!routing || args.includes('--no-check')) return;
  const check = await checkRouting(routing, upstreamUrl);
  if (check.ok) {
    console.log(`Routing proxy OK: reached ${check.host} through ${describeRouting(routing)} in ${check.ms}ms`);
    return;
  }
  console.error(`Routing proxy check failed: ${terminalLine(check.error, { replacement: ' ' })}`);
  console.error('Nothing was changed. Fix the proxy or the URL, or pass --no-check to skip this test.');
  process.exit(1);
}

/**
 * Say so when a sign-in turned out to belong to an account with its own
 * routing and did not go through it. Which account a sign-in is for is only
 * known once it has happened, so without --name or --routing this cannot be
 * prevented, only reported. The operator who routes an account to keep its
 * traffic off this machine's address needs to know that it was not.
 * @param {Record<string, any>} entry  the existing entry the sign-in matched
 * @param {import('./account-routing.js').RoutingProxy|null} used
 */
function noteUnusedRouting(entry, used) {
  const own = accountRouting(entry);
  if (!own || used) return;
  console.log(`Note: "${entry.name}" has its own routing (${describeRouting(own)}), and this sign-in did not use it:`);
  console.log('      the account was only identified after signing in. Its requests are still routed.');
  console.log(`      To route the sign-in too, pass: --name "${entry.name}"`);
}

/**
 * `teamclaude login --codex` — browser OAuth against OpenAI, then store the
 * account.
 *
 * Deliberately simpler than the Anthropic path: that one calls the profile
 * endpoint to discover identity, whereas a Codex id_token already carries the
 * email and the ChatGPT account id, so there is nothing further to fetch.
 */
async function loginCodexCommand() {
  // loadOrCreateConfig, not loadConfig: `login` is a first-run entry point and
  // must work before any config file exists. This copy is not what gets
  // written — see the atomicConfigUpdate below.
  const loaded = await loadOrCreateConfig();
  const { routing, store } = loginRouting(loaded);
  await requireWorkingRouting(routing, upstreamFor({ type: 'oauth', provider: 'codex' }, loaded.upstream));
  // Over SSH a browser opened here is one nobody sees: print the URL instead,
  // and the paste prompt loginCodex shows on a terminal finishes the sign-in.
  const remote = isRemoteSession();
  if (remote && !args.includes('--no-browser')) console.log('This looks like a remote session (SSH, or no display), so no browser is opened here.');
  let creds;
  try {
    creds = await loginCodex({ noBrowser: args.includes('--no-browser') || remote, routing });
  } catch (err) {
    // sanitizeText: the reason can quote the provider (a token endpoint's
    // response body, an OAuth error description), and a terminal would act
    // on any escape sequence in it.
    console.error(`Codex login failed: ${sanitizeText(err?.message || err)}`);
    console.error('');
    console.error('Alternative: sign in with the Codex CLI and import that login instead —');
    console.error('  CODEX_HOME=~/.codex-second codex login');
    console.error('  then add: { "name": "...", "type": "oauth", "provider": "codex", "importFrom": "~/.codex-second/auth.json" }');
    process.exit(1);
  }

  await upsertCodexAccount(argValue('--name'), creds, routing, store);
}

/**
 * Store a Codex login: refresh the row for the same ChatGPT account, or add one.
 *
 * The browser flow that produced `creds` can take minutes, and a running server
 * may have rotated another account's refresh token on disk in the meantime.
 * Writing a copy loaded before the flow would put the dead token back, and that
 * account would fail on its next restart. So the upsert runs against a fresh
 * read of the file, and only this account's row is touched.
 *
 * @param {string | null | undefined} requestedName
 * @param {any} creds
 * @param {import('./account-routing.js').RoutingProxy|null} [routing] - the
 * account's own egress proxy (see loginRouting); null leaves it on the fleet path.
 * @param {boolean} [storeRouting] - false when `routing` was borrowed from the
 * existing entry rather than given with --routing: used, never written. True
 * with a null `routing` is `--routing none`: the entry's routing is cleared.
 * @returns {Promise<{ action: 'updated' | 'added', name: string }>}
 */
async function upsertCodexAccount(requestedName, creds, routing = null, storeRouting = false) {
  /** @type {{ action: 'updated' | 'added', name: string }} */
  let outcome = { action: 'added', name: requestedName || '' };
  /** @type {Record<string, any>|null} */
  let signedIn = null;
  await atomicConfigUpdate(config => {
    const name = requestedName || creds.email
      || `codex-${config.accounts.filter(a => a.provider === 'codex').length + 1}`;

    const account = {
      name,
      type: 'oauth',
      provider: 'codex',
      source: 'login',
      accountId: creds.accountId,
      userId: creds.userId,
      accessToken: creds.accessToken,
      refreshToken: creds.refreshToken,
      expiresAt: creds.expiresAt,
      // Key absent rather than null when --routing was not passed: on a
      // re-login the spread below then keeps the routing the entry already
      // had, instead of silently clearing it.
      ...(routing && storeRouting ? { routing: routingToUrl(routing) } : {}),
    };
    // When the refresh token lapses, if these credentials came with it.
    setRefreshTokenExpiry(account, creds.refreshTokenExpiresAt);

    // Identity for a Codex account is its ChatGPT account id and user id; fall
    // back to the display name when upstream did not supply one.
    const idx = config.accounts.findIndex(a => (
      a.provider === 'codex' && (sameIdentity(a, account) || a.name === account.name)
    ));
    if (idx >= 0) {
      const prev = config.accounts[idx];
      config.accounts[idx] = { ...prev, ...account, name: prev.name };
      // A new sign-in is a new refresh token: the date the row held was about
      // the old one, so it is replaced by what this response stated, or dropped.
      setRefreshTokenExpiry(config.accounts[idx], creds.refreshTokenExpiresAt);
      outcome = { action: 'updated', name: prev.name };
      if (storeRouting && !routing) delete config.accounts[idx].routing; // --routing none
      console.log(`Updated account "${prev.name}"`);
      if (!storeRouting) noteUnusedRouting(prev, routing);
    } else {
      config.accounts.push(account);
      outcome = { action: 'added', name: account.name };
      console.log(`Added account "${account.name}"${creds.planType ? ` (${creds.planType})` : ''}`);
    }
    signedIn = config.accounts[idx >= 0 ? idx : config.accounts.length - 1];
  });
  console.log(`Saved to ${getConfigPath()}`);
  if (signedIn) await recordSignInWithCallback(signedIn);
  return outcome;
}

async function loginCommand() {
  if (args.includes('--api')) {
    await loginApiCommand();
    return;
  }
  if (args.includes('--token')) {
    await loginOAuthCommand({ pasteOnly: true });
    return;
  }
  if (args.includes('--oauth')) {
    await loginOAuthCommand();
    return;
  }
  if (args.includes('--codex')) {
    await loginCodexCommand();
    return;
  }

  // Default to OAuth if not a TTY
  if (!process.stdout.isTTY) {
    await loginOAuthCommand();
    return;
  }

  // Interactive menu
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  console.log('Select login method:\n');
  console.log('  1. Claude subscription  (Pro, Max, Team, Enterprise)');
  console.log('  2. Anthropic API key    (Console API billing)');
  console.log('  3. Codex subscription   (ChatGPT Plus, Pro, Team)');
  console.log('');
  const choice = await new Promise(resolve => rl.question('Choice [1]: ', resolve));
  rl.close();

  switch (choice.trim() || '1') {
    case '3': await loginCodexCommand(); break;
    case '1': await loginOAuthCommand(); break;
    case '2': await loginApiCommand(); break;
    default:
      console.error(`Invalid choice: ${choice.trim()}`);
      process.exit(1);
  }
}

async function loginApiCommand() {
  const loaded = await loadOrCreateConfig(); // first run: create the file; the save re-reads it
  let name = argValue('--name');
  // `--priority 0` puts the key level with the subscriptions, which is what an
  // added key did before; any integer is taken as given.
  const priorityArg = argValue('--priority');
  const priority = priorityArg == null ? APIKEY_DEFAULT_PRIORITY : Number(priorityArg);
  if (!Number.isInteger(priority)) {
    console.error(`--priority wants an integer (lower = preferred, default ${APIKEY_DEFAULT_PRIORITY}), got "${priorityArg}"`);
    process.exit(1);
  }
  // The flag alone: an API key is always a NEW entry, so there is no stored
  // routing for it to borrow (and `none` is what it gets without the flag).
  const { routing } = routingFlag();
  refuseSelfRouting(routing, loaded);
  await requireWorkingRouting(routing, upstreamFor({ type: 'apikey' }, loaded.upstream));

  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const apiKey = await new Promise(resolve => rl.question('Anthropic API key: ', resolve));
  rl.close();

  if (!apiKey.trim()) {
    console.error('No API key provided');
    process.exit(1);
  }

  // The prompt above waits on the user for as long as they take, and a running
  // server may have rotated an OAuth account's refresh token on disk meanwhile.
  // Saving the copy loaded before the prompt would put the dead token back and
  // lose that account on its next restart, so the row is added to a fresh read.
  const config = await atomicConfigUpdate(disk => {
    if (!name) {
      const n = disk.accounts.filter(a => a.name.startsWith('api-')).length + 1;
      name = `api-${n}`;
    }
    disk.accounts.push({
      name, type: 'apikey', apiKey: apiKey.trim(), priority,
      ...(routing ? { routing: routingToUrl(routing) } : {}),
    });
  });
  console.log(`Added API key account "${name}" at priority ${priority}${routing ? ` (routed via ${describeRouting(routing)})` : ''}`);
  if (priority === APIKEY_DEFAULT_PRIORITY) {
    console.log(`A last resort: the key serves only while every account ahead of it is spent, and rotation leaves it as soon as one of them has quota again. \`teamclaude priority ${name} 0\` rotates it like the others.`);
  }
  console.log(`Saved to ${getConfigPath()}`);
  await notifyRunningServer(config);
}

async function loginOAuthCommand({ pasteOnly = false } = {}) {
  const loaded = await loadOrCreateConfig(); // first run: create the file; the save re-reads it
  let name = argValue('--name');
  const { routing, store } = loginRouting(loaded);
  await requireWorkingRouting(routing, upstreamFor({ type: 'oauth' }, loaded.upstream));

  // Over SSH the browser flow cannot work: a browser opened here is one nobody
  // sees, and the laptop's browser cannot reach this machine's loopback
  // listener. The paste-only flow is the one that can, so it is the default.
  const remote = !pasteOnly && isRemoteSession();
  console.log('Starting OAuth login...');
  if (remote) console.log('This looks like a remote session (SSH, or no display): sign in on any device and paste the code back here.\n');
  let creds;
  try {
    creds = pasteOnly || remote ? await loginOAuthWithPastedCode({ routing }) : await loginOAuth({ routing });
  } catch (err) {
    // sanitizeText: as for Codex, the reason can quote the provider.
    console.error(`OAuth login failed: ${sanitizeText(err?.message || err)}`);
    console.error('');
    console.error('Alternatives:');
    console.error('  teamclaude import        Import from existing Claude Code credentials');
    console.error('  teamclaude login --api   Add an API key instead');
    process.exit(1);
  }

  await upsertOAuthAccount(name, creds, 'login', routing, store);
}

// ── env ─────────────────────────────────────────────────────

// `teamclaude env [--no-mitm]` — print the export lines that point Claude Code
// at the proxy, for `eval "$(teamclaude env)"`. Mirrors `teamclaude run`'s
// environment (MITM forward-proxy by default; --no-mitm for base-URL only) so a
// tool that spawns claude itself — an agent multiplexer, a CI job, a manual
// shell — gets the same routing without going through `run`. Only the export
// lines go to stdout; all guidance goes to stderr so the output stays eval-safe.
async function envCommand() {
  // Use loadConfig (not loadOrCreateConfig): a query command must never write to
  // stdout — creating a config prints "Created config at …", which would poison
  // `eval "$(teamclaude env)"` — nor silently create config as a side effect.
  const config = await loadConfig();
  if (!config) {
    process.stderr.write(`No config found at ${getConfigPath()}. Add an account first: teamclaude login\n`);
    process.exit(1);
  }
  const port = config.proxy.port;
  let useMitm;
  try {
    useMitm = resolveClientMode(config, args.slice(1)) === 'mitm';
  } catch (/** @type {any} */ err) {
    process.stderr.write(`teamclaude env: ${err.message}\n`);
    process.exit(1);
  }

  let caPath = null;
  let renewal = null;
  // Probed first: while a proxy runs, the stored chain is the one it presents,
  // so it is kept even when it falls short (clientCa only reads). A port that is
  // not a port reads as down here and is refused below.
  const selfHost = (await selfDialHost(config));
  const proxyUp = await isProxyUp(port, selfHost).catch(() => false);
  // The leaf has to name every host MITM will intercept, or the CONNECT for
  // a second provider fails the handshake instead of being served.
  // Read-only, whatever the port says (row be9d3488): env never mints or renews; the proxy does, at its start.
  if (useMitm) {
    const ca = await clientCa(mitmHosts(config));
    ({ caPath, renewal } = ca);
    if (!ca.present) process.stderr.write(`# note: no MITM CA at ${caPath} yet; the proxy writes it when it starts (on a client host, copy the proxy host's CA there)\n`);
  }

  // Same pin as `teamclaude run`, so `eval "$(teamclaude env)"` and `run` agree.
  const account = (process.env.TC_ACCT || '').trim();
  // Decided once: the stderr note below reports the URL written here, even if the listener changes in between.
  const envPinKey = pinKey(config, selfHost, port);
  let lines;
  try {
    lines = buildClaudeEnvLines({
      port, useMitm, caPath, holdSeconds: config.holdSeconds,
      account, proxyApiKey: envPinKey, host: selfHost, otherProxy: otherProxyInEnv(port, process.env, selfHost),
      // The shell doing the eval keeps its own NO_PROXY entries; re-running is
      // idempotent, since the merged value is what it will have next time.
      // `noProxy` in the config adds operator-fixed bypasses (e.g. a homelab's
      // VLANs and internal domains) so they survive a shell that lost them.
      inheritedNoProxy: [process.env.NO_PROXY, process.env.no_proxy, ...[].concat(config.noProxy || [])].filter(Boolean).join(','),
    });
    // Base-URL mode takes the proxy back OUT of a shell an earlier MITM eval
    // put it into; only this proxy's own loopback address is unset.
    if (!useMitm) lines.push(...clearSelfProxyEnvLines(port, process.env, selfHost));
  } catch (err) {
    // A bad proxy.port. Nothing reaches stdout: the shell is eval'ing it.
    process.stderr.write(`teamclaude env: ${err.message} (in ${getConfigPath()})\n`);
    process.exit(1);
  }
  process.stdout.write(`${lines.join('\n')}\n`);

  const mode = useMitm ? 'MITM forward-proxy' : 'base-URL';
  process.stderr.write(`# TeamClaude env: ${mode} mode, ${urlHost(selfHost)}:${port}\n`);
  if (account) {
    process.stderr.write(`# pinned to account "${account}" (TC_ACCT)\n`);
    if (useMitm && config.proxy?.apiKey) {
      process.stderr.write(envPinKey
        ? '# note: the pin URL carries proxy.apiKey (not 127.0.0.1 or ::1, trustLoopback false, or a listener not of this user); it stays in this shell until unset\n'
        : '# the pin URL carries no proxy key: a proxy of this user, with this config, admits it from loopback without one\n');
    }
    // Warn, don't fail: the account list can change before the shell is used,
    // and this command must stay eval-safe.
    if (!(config.accounts || []).some((a, i) => a.name === account || String(i) === account)) {
      process.stderr.write(`# warning: no account named "${account}" in the config — the proxy will refuse this pin\n`);
    }
  }
  // The flag that reproduces this mode whatever the config's default says.
  process.stderr.write(`# apply to this shell:  eval "$(teamclaude env${useMitm ? ' --mitm' : ' --no-mitm'})"\n`);
  process.stderr.write(`# default mode is ${config.defaultClientMode === 'base-url' ? 'base-URL' : 'MITM'} (config defaultClientMode; the TUI settings screen toggles it)\n`);
  if (renewal) {
    process.stderr.write(`# warning: the MITM certificate ${renewal}. The running proxy presents it, so it is kept; restart the proxy to renew it\n`);
  }
  if (!proxyUp) {
    process.stderr.write(`# note: proxy not running on port ${port} — start it with: teamclaude server\n`);
  }
  if (config.proxy?.apiKey) {
    process.stderr.write(`# remote (non-loopback) clients must also present the proxy key: ANTHROPIC_API_KEY=<proxy.apiKey> (base-URL), or http://<key>@host:${port} (MITM)\n`);
  }
}

// ── run ─────────────────────────────────────────────────────

async function runCommand() {
  const config = await loadOrCreateConfig();

  // Args after 'run'. teamclaude flags (e.g. --no-mitm) are recognized only
  // before an optional `--` separator; everything after `--` goes verbatim to
  // claude. MITM forward-proxy mode is the default so hardcoded api.anthropic.com
  // endpoints are intercepted too; the config's `defaultClientMode` can make
  // base-URL the default instead, and --mitm / --no-mitm decide per launch.
  const rest = args.slice(1);
  const sep = rest.indexOf('--');
  const tcFlags = sep >= 0 ? rest.slice(0, sep) : rest;
  let useMitm;
  try {
    useMitm = resolveClientMode(config, tcFlags) === 'mitm';
  } catch (/** @type {any} */ err) {
    console.error(`[TeamClaude] ${err.message}`);
    process.exit(1);
  }
  const autoFallback = tcFlags.includes('--auto-fallback');
  const claudeArgs = sep >= 0
    ? rest.slice(sep + 1)
    : rest.filter(a => a !== '--mitm' && a !== '--no-mitm' && a !== '--auto-fallback');

  // Route through the proxy when it's up. When it's down we refuse by default —
  // silently launching claude directly hides that requests are bypassing the
  // proxy (no rotation, spending the user's own quota). Pass --auto-fallback to
  // opt back into the transparent direct launch (e.g. for a dumb shell alias).
  const port = config.proxy.port;
  const env = { ...process.env };
  // TC_ACCT pins this session to one account, in either mode. It is teamclaude's
  // own knob, so it never reaches the child: claude has no use for it, and an
  // account name is not something to leak into a subprocess environment that
  // gets inherited by every tool and MCP server claude spawns.
  const tcAcct = (process.env.TC_ACCT || '').trim();
  delete env.TC_ACCT;
  // Legacy: a caller-supplied ANTHROPIC_BASE_URL of http://<this proxy>/tc-acct/…
  // also pins (shipped in 1.1.10). TC_ACCT is the supported way now — it works in
  // MITM mode too, and keeps the pin out of the API path.
  // Where this proxy is reached (security scan 12-11 F13): the key, or Claude Code's own login in base-URL mode,
  // rides on these URLs, so never a loopback port the proxy may not hold.
  const selfHost = (await selfDialHost(config));
  const pinnedBase = isLocalAccountPin(process.env.ANTHROPIC_BASE_URL, port, selfHost);
  if (await isProxyUp(port, selfHost)) {
    if (useMitm) {
      // Route ALL of claude's traffic through us as an HTTPS forward proxy, so
      // even hardcoded api.anthropic.com endpoints (e.g. the design MCP) get the
      // real token injected. claude trusts our MITM leaf via NODE_EXTRA_CA_CERTS.
      // The proxy is up, so the stored chain is the one it presents: kept even
      // when it falls short, since a new one would come with a new CA.
      const { caPath, renewal } = await clientCa(mitmHosts(config));
      if (renewal) console.error(`[TeamClaude] The MITM certificate ${renewal}. The running proxy presents it, so it is kept; restart the proxy to renew it.`);
      // The pin rides in the proxy URL's userinfo, which the client forwards as
      // `Proxy-Authorization: Basic <acct>:<key>` on each CONNECT — the only pin
      // channel an HTTPS_PROXY env var can express. The password slot keeps the
      // proxy apiKey, matching the existing `--proxy http://<key>@host:port`
      // form, so auth and pinning coexist in one URL.
      // The key itself only where the proxy needs it (pinKey, F27): this URL reaches claude and all it spawns.
      const userinfo = tcAcct
        ? `${encodePinComponent(tcAcct)}:${encodePinComponent(pinKey(config, selfHost, port))}@`
        : '';
      const proxyUrl = `http://${userinfo}${urlHost(selfHost)}:${port}`;
      env.HTTPS_PROXY = env.HTTP_PROXY = env.https_proxy = env.http_proxy = proxyUrl;
      // Keep the operator's own NO_PROXY and add ours — see mergeNoProxy. Both
      // spellings are read: a tool that set only one still meant it.
      const inheritedNoProxy = [process.env.NO_PROXY, process.env.no_proxy];
      env.NO_PROXY = env.no_proxy = mergeNoProxy(...inheritedNoProxy);
      if (inheritedNoProxy.some(bypassesAllHosts)) {
        console.error('[TeamClaude] NO_PROXY=* ignored: it would send api.anthropic.com around the proxy (no rotation). Use --no-mitm for a direct launch.');
      }
      env.NODE_EXTRA_CA_CERTS = caPath;
      if (tcAcct) console.error(`[TeamClaude] Pinned to account "${tcAcct}" (TC_ACCT)`);
      else if (pinnedBase) {
        console.error('[TeamClaude] Account pin in ANTHROPIC_BASE_URL ignored: MITM mode does not use a base URL.');
        console.error('[TeamClaude] Use TC_ACCT=<account> instead — it pins in both modes.');
      }
      delete env.ANTHROPIC_BASE_URL;
    } else {
      // Only set ANTHROPIC_BASE_URL — Claude Code keeps its own OAuth token
      // which the proxy accepts from localhost. Not setting ANTHROPIC_API_KEY
      // lets Claude Code stay in subscription mode (full model access).
      // TC_ACCT wins; teamclaude builds the pinned URL itself rather than making
      // the caller hand-write one. Otherwise an existing /tc-acct/ base URL
      // pointing at this proxy is preserved for configs written against 1.1.10.
      if (tcAcct) {
        env.ANTHROPIC_BASE_URL = `http://${urlHost(selfHost)}:${port}/tc-acct/${encodePinComponent(tcAcct)}`;
        console.error(`[TeamClaude] Pinned to account "${tcAcct}" (TC_ACCT)`);
      } else if (pinnedBase) {
        // A legacy pin keeps its path, never its authority: 127.0.0.1 or localhost there may not be where this proxy
        // listens, and Claude Code's login rides on the URL (xreview PR 151 r1).
        env.ANTHROPIC_BASE_URL = `http://${urlHost(selfHost)}:${port}${new URL(/** @type {string} */ (process.env.ANTHROPIC_BASE_URL)).pathname}`;
      } else {
        env.ANTHROPIC_BASE_URL = `http://${urlHost(selfHost)}:${port}`;
      }
      // An inherited proxy (a corporate one) must not carry these requests: name the dialled host in NO_PROXY.
      if (otherProxyInEnv(port, process.env, selfHost)) {
        env.NO_PROXY = env.no_proxy = mergeNoProxy(process.env.NO_PROXY, process.env.no_proxy, selfHost);
      }
    }
  } else if (autoFallback) {
    console.error(`[TeamClaude] Proxy not running on port ${port} — launching claude directly (--auto-fallback; start it with: teamclaude server)`);
  } else {
    console.error(`[TeamClaude] Proxy not running on port ${port}.`);
    console.error('Start it with: teamclaude server');
    console.error('Or pass --auto-fallback to launch claude directly (bypassing the proxy) when it is down.');
    process.exit(1);
  }

  // If holdSeconds is set, ensure API_TIMEOUT_MS on the Claude Code side is
  // large enough for the hold to complete. Add 60s padding (one extra poll
  // cycle) so the client doesn't time out while we're still waiting.
  // Claude Code defaults API_TIMEOUT_MS to 600000ms (10 min) when unset, so
  // use that as the baseline to avoid accidentally lowering the timeout.
  const holdMs = (config.holdSeconds || 0) * 1000;
  if (holdMs > 0) {
    const needed = holdMs + 60_000;
    const API_TIMEOUT_DEFAULT_MS = 600_000;
    const current = parseInt(env.API_TIMEOUT_MS || '0', 10) || API_TIMEOUT_DEFAULT_MS;
    if (current < needed) env.API_TIMEOUT_MS = String(needed);
  }

  // Use spawnSync so the Node process blocks entirely — behaves like execvp.
  const startedAt = Date.now();
  const result = spawnSync('claude', claudeArgs, {
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env,
  });

  if (result.error) {
    if (/** @type {CodedError} */ (result.error).code === 'ENOENT') {
      console.error('Claude Code not found in PATH. Install it first.');
    } else {
      console.error(`Failed to start claude: ${result.error.message}`);
    }
    process.exit(1);
  }

  // Claude Code checks its own login before it sends anything, in either mode:
  // with that login expired and unrefreshable it exits at once with "OAuth
  // session expired and could not be refreshed", and nothing reaches the proxy
  // (#395). That reads like the pool being broken, so when the session ended
  // that quickly and that badly, say which login it was. Only a hint: the
  // child's own output is what was shown, and a fast non-zero exit with a
  // stale local login is the shape of that failure, not proof of it.
  if (result.status && Date.now() - startedAt < LOCAL_LOGIN_HINT_WINDOW_MS && !env.ANTHROPIC_API_KEY && !env.CLAUDE_CODE_OAUTH_TOKEN) {
    const hint = await localLoginHint({ read: importCredentials, expired: isTokenExpired });
    if (hint) console.error(`[TeamClaude] ${hint}`);
  }

  // Session over — check for a newer teamclaude and (for a global npm install)
  // self-update. Throttled to once/day, so this is a no-op on almost every run;
  // it applies to the NEXT launch, never the session that just ran.
  await autoUpdate({ config }).catch(() => {});

  process.exit(result.status ?? 1);
}

// ── status ──────────────────────────────────────────────────

// process.stdout.write is asynchronous when stdout is a pipe, so a write that
// is followed by process.exit loses whatever has not reached the pipe yet: on
// macOS a 15 KB status came out as its first 512 bytes through `| jq`. This
// resolves once the bytes are handed off. A reader that quits early (`| head`)
// raises EPIPE, which console.log swallows; the listener keeps that behaviour.
function writeStdout(text) {
  return new Promise(resolve => {
    process.stdout.write(text, err => {
      if (err) process.stdout.once('error', () => {});
      resolve();
    });
  });
}

async function statusCommand() {
  const config = await loadOrCreateConfig();
  const url = `${(await selfBaseUrl(config))}/teamclaude/status`;
  const json = args.includes('--json');
  const colorArg = argValue('--color') || args.find(arg => arg.startsWith('--color='))?.slice('--color='.length);
  const color = colorArg === 'always'
    || (colorArg !== 'never' && process.stdout.isTTY);

  // A connection that is accepted and then never answered is a different
  // failure from a refused one — a stalled or overloaded server rather than a
  // stopped one — and without a deadline this command would just hang on it.
  const configuredTimeout = Number(envVar('STATUS_TIMEOUT_MS'));
  const timeoutMs = configuredTimeout > 0 ? configuredTimeout : 5_000;

  try {
    const res = await fetch(url, {
      headers: { 'x-api-key': config.proxy.apiKey },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = await res.json();
    if (json) {
      await writeStdout(`${JSON.stringify(data, null, 2)}\n`);
      return;
    }
    await writeStdout(`${renderStatus(data, { color })}\n`);
  } catch (err) {
    if (err?.name === 'TimeoutError') {
      console.error(`Proxy at ${(await selfBaseUrl(config))} did not answer status within ${timeoutMs}ms.`);
      console.error('The process may be overloaded or its event loop may be stalled.');
      console.error(`Check the service log: ${logPath()}`);
      process.exit(1);
    }
    console.error('Cannot connect to proxy at ' + (await selfBaseUrl(config)));
    console.error('Is the server running? Start with: teamclaude server');
    if (err?.message) console.error(`Details: ${err.message}`);
    process.exit(1);
  }
}

// ── resets ──────────────────────────────────────────────────

// Banked usage-limit resets and windows left, per seat, from the running proxy. Read-only: it never
// spends a reset (redeeming stays with the opt-in redeemer behind autoRedeemResets). --probe refreshes
// the reading (one zero-spend usage request per seat, at most once per 10 minutes); --dry-run adds the
// redeem rule's verdict per seat; --json prints the raw shape (documented in the lexicon entry).
async function resetsCommand() {
  const config = await loadOrCreateConfig();
  if (args[1] === 'redeem') { await resetsRedeemCommand(config); return; }
  const qs = [args.includes('--probe') && 'probe=1', args.includes('--dry-run') && 'dryRun=1'].filter(Boolean).join('&');
  const url = `${(await selfBaseUrl(config))}/teamclaude/resets${qs ? `?${qs}` : ''}`;
  /** @type {any} */
  let data;
  try {
    const res = await fetch(url, { headers: { 'x-api-key': config.proxy.apiKey }, signal: AbortSignal.timeout(90_000) });
    data = await res.json();
    if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
  } catch (/** @type {any} */ err) {
    console.error(`Cannot read seat resets from the proxy at ${(await selfBaseUrl(config))}: ${terminalLine(err?.message || err, { replacement: ' ' })}`);
    process.exit(1);
  }
  if (args.includes('--json')) { await writeStdout(`${JSON.stringify(data, null, 2)}\n`); return; }
  const t = (/** @type {string|null} */ v) => (v ? new Date(v).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' }) : '-');
  const lines = [`Banked resets ${data.armed ? 'auto-redeem ARMED' : 'auto-redeem off (dry run only)'} · probed ${data.probedAt ? t(data.probedAt) : 'not yet'}`];
  // The rules' quiet local refusals since the proxy started (no journal line or ledger row for those).
  const refusals = quietRefusalsLine(data.ruleQuietRefusals, t);
  if (refusals) lines.push(refusals);
  for (const r of data.seats || []) {
    const rs = r.resets;
    const resets = !rs ? (r.resetsError || 'unknown') : !rs.eligible ? `ineligible (${rs.ineligibleReason || '?'})` : `${rs.available} left${rs.applicable !== rs.available ? `, ${rs.applicable} usable now` : ''}${rs.expiresAt ? `, expires ${t(rs.expiresAt)}` : ''}`;
    const win = r.windowsLeft == null ? `windows ? (${r.windowsLeftBasis})` : `${r.windowsLeft} window${r.windowsLeft === 1 ? '' : 's'} left`;
    const now = r.inWindow ? `in window to ${t(r.windowEndsAt)}` : `next ${t(r.nextWindowAt)} (${r.nextWindowBasis})`;
    lines.push(`  ${String(r.name).split('@')[0].padEnd(9)} resets: ${resets} · ${win} · ${now}${r.redeem ? ` · dry run: ${r.redeem.would ? 'WOULD redeem' : 'no'} (${r.redeem.reason})` : ''}`);
  }
  // Every string here is the proxy's answer (Flow a25c397e F40): each line
  // through the line rule, so none drives the terminal or forges a line.
  await writeStdout(`${lines.map(l => terminalLine(l, { replacement: ' ' })).join('\n')}\n`);
}

// `teamclaude resets redeem <seat> [--five-hour] [--break-hold] [--dry-run | --yes] [--json]`: spend ONE
// banked reset on ONE named seat. Irreversible, so a spend needs --yes; --dry-run runs every check and
// stops before the claim. --break-hold spends inside the fleet hold a recent spend set (logged).
/** @param {any} config */
async function resetsRedeemCommand(config) {
  const seat = args[2];
  const dryRun = args.includes('--dry-run');
  const fiveHour = args.includes('--five-hour');
  const breakHold = args.includes('--break-hold');
  if (!seat || seat.startsWith('-')) {
    console.error('Usage: teamclaude resets redeem <seat> [--five-hour] [--break-hold] [--dry-run | --yes] [--json]');
    process.exit(22);
  }
  if (!dryRun && !args.includes('--yes')) {
    console.error(`This spends one banked reset on "${seat}" and cannot be undone. Check first with --dry-run; spend with --yes.`);
    process.exit(22);
  }
  /** @type {any} */
  let data;
  try {
    const res = await fetch(`${(await selfBaseUrl(config))}/teamclaude/resets/redeem`, {
      method: 'POST',
      headers: { 'x-api-key': config.proxy.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ seat, dryRun, fiveHour, ...(breakHold ? { breakHold: true } : {}) }),
      signal: AbortSignal.timeout(90_000),
    });
    data = await res.json();
    if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
  } catch (/** @type {any} */ err) {
    console.error(`Cannot reach the proxy at ${(await selfBaseUrl(config))}: ${terminalLine(err?.message || err, { replacement: ' ' })}. If a spend was sent, it may still have gone through: read \`teamclaude resets --probe\` before trying again.`);
    process.exit(1);
  }
  if (args.includes('--json')) { await writeStdout(`${JSON.stringify(data, null, 2)}\n`); }
  else {
    const pct = (/** @type {number|null|undefined} */ v) => (v == null ? '?' : `${Math.round(v * 100)}%`);
    const head = data.redeemed ? `REDEEMED on ${data.account}: ${data.result}, ${data.resetsLeft ?? '?'} left, cleared ${(data.cleared || []).join(', ') || '?'}`
      : data.maybeSpent ? `UNKNOWN on ${data.account}: the reset MAY have been spent. Read \`teamclaude resets --probe\` before trying again (the fleet holds off 30 min)`
      : data.wouldRedeem ? `Dry run on ${data.account}: WOULD redeem (nothing spent)` : `Not redeemed${data.account ? ` on ${data.account}` : ''} (nothing spent)`;
    const out = [head, `  ${data.reason}${data.holdBroken ? ' (hold broken by operator)' : ''}`,
      `  weekly use ${pct(data.weeklyBefore)} → ${pct(data.weeklyAfter)}, 5h use ${pct(data.fiveHourBefore)} → ${pct(data.fiveHourAfter)}${data.grantId ? `, grant ${data.grantId}` : ''}`];
    await writeStdout(`${out.map(l => terminalLine(l, { replacement: ' ' })).join('\n')}\n`);
  }
  if (data.maybeSpent) process.exit(5);
  if (!data.redeemed && !data.wouldRedeem) process.exit(3);
}

// ── attach ──────────────────────────────────────────────────

// The interactive dashboard against a server that is ALREADY running. A proxy
// installed as a background service has no foreground TUI, so this is the only
// way to watch and steer it live; it renders from polled status and can only do
// what the control plane exposes (switch, reload).
async function attachCommand() {
  const config = await loadOrCreateConfig();
  const port = config.proxy.port;
  // Reach the server where it actually binds (selfDialHost): a host set in the
  // config or the environment is not reachable as localhost, and reporting
  // "not running" for a server that is plainly up is the worst of the answers.
  const host = await selfDialHost(config);

  // Checked before connecting: the dashboard needs raw-mode input, and failing
  // on that after a successful poll would be a confusing order to report it in.
  if (!process.stdin.isTTY) {
    console.error('teamclaude attach needs a terminal. For a one-shot readout use: teamclaude status');
    process.exit(1);
  }

  const control = new RemoteControl({ port, host, apiKey: config.proxy.apiKey });
  let first;
  try {
    first = await control.status(); // fail here, with a usable message, not inside the TUI
  } catch (err) {
    console.error(`Cannot connect to proxy at ${host}:${port}`);
    console.error('Is the server running? Start with: teamclaude server');
    if (err?.message) console.error(`Details: ${err.message}`);
    process.exit(1);
  }

  await new Promise(resolve => {
    const session = createAttachSession({ control, config, onQuit: resolve });
    // The status just fetched is the first frame: without it the alt-screen opens
    // on a disconnected, empty dashboard until the first poll lands.
    session.am.applyStatus(first);
    session.start();
  });
}

// Open the browser dashboard against a running server. The page is served by
// the proxy itself, so this is `attach` for the browser: it does not start a
// server. A background daemon started from here would run with no log and no
// supervisor, which is what `teamclaude service install` exists to avoid.
async function dashboardCommand() {
  const config = await loadOrCreateConfig();
  const port = config.proxy.port;
  const host = await selfDialHost(config);
  const dashboardUrl = `http://${urlHost(host)}:${port}/teamclaude/dashboard`;
  if (!(await isProxyUp(port, host))) {
    console.error(`[TeamClaude] Proxy not running on port ${port}.`);
    console.error('Start it with: teamclaude server   (or: teamclaude service install)');
    process.exit(1);
  }

  console.log(`Dashboard: ${dashboardUrl}`);
  const opener = process.platform === 'darwin' ? 'open'
    : process.platform === 'win32' ? 'start'
    : 'xdg-open';
  const opened = spawnSync(opener, process.platform === 'win32' ? ['', dashboardUrl] : [dashboardUrl], { stdio: 'ignore', shell: process.platform === 'win32' });
  if (opened.error || opened.status !== 0) console.error('Could not open a browser; open the URL above by hand.');
}

// ── switch ──────────────────────────────────────────────────

// Manual account switch against a RUNNING server — the headless equivalent of
// pressing 's' in the TUI, which is unreachable when the proxy runs as a
// background service. Nothing is written to the config: like the TUI's switch
// this is a runtime preference that dies with the process, so the server is the
// only place that can answer or apply it.

/**
 * `teamclaude seat use <name> [--for <minutes>]` puts every request on one seat (the admin seat included, even when it
 * is kept out of rotation) for a while, default 60 minutes; `teamclaude seat clear` ends it at once; `teamclaude seat`
 * shows it. Row 3b5541e3 (JP 2026-11-29 "teamclaude needs a change token button"). Runtime only: a restart clears it.
 */
async function seatCommand() {
  const config = await loadOrCreateConfig();
  const headers = { 'x-api-key': config.proxy.apiKey, 'Content-Type': 'application/json' };
  let sub = args[1];
  // 'seat use --clear' is an alias of 'seat clear' (with nothing else after it: a name and --clear together is a mistake)
  if (sub === 'use' && args.includes('--clear')) {
    if (args.length !== 3) { console.error('Usage: teamclaude seat use --clear (or: teamclaude seat clear)'); process.exit(2); }
    sub = 'clear';
  }
  const hm = (/** @type {string} */ iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  try {
    if (sub === 'use') {
      const name = args[2] && !args[2].startsWith('-') ? args[2] : null;
      if (!name) { console.error('Usage: teamclaude seat use <name> [--for <minutes>]'); process.exit(2); }
      const i = args.indexOf('--for');
      let minutes = 60;
      if (i > 0) {
        minutes = Number(args[i + 1]);
        if (!Number.isInteger(minutes) || minutes < 1 || minutes > 720) { console.error('--for takes whole minutes from 1 to 720'); process.exit(2); }
      }
      const res = await fetch(`${(await selfBaseUrl(config))}/teamclaude/seat`, { method: 'POST', headers, body: JSON.stringify({ account: name, minutes }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        console.error(typeof data.error === 'string' ? data.error : `Seat override failed: unexpected reply from ${(await selfBaseUrl(config))} (HTTP ${res.status}); an older server answers this way, so restart it.`);
        if (data.accounts?.length) { console.error('Known accounts:'); for (const n of data.accounts) console.error(`  ${n}`); }
        process.exit(1);
      }
      console.log(`Every request now goes to "${data.account}" until ${hm(data.until)} (${minutes} min); then rotation resumes. End it early with: teamclaude seat clear`);
      if (data.inEffect === false) console.error(`Not in effect yet: "${data.account}" is ${data.reason}, so rotation carries requests until it can serve.`);
      return;
    }
    if (sub === 'clear') {
      const res = await fetch(`${(await selfBaseUrl(config))}/teamclaude/seat`, { method: 'POST', headers, body: JSON.stringify({ clear: true }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { console.error(typeof data.error === 'string' ? data.error : `Clearing failed (HTTP ${res.status}).`); process.exit(1); }
      console.log(data.cleared ? 'Seat override ended; rotation resumes.' : 'No seat override was in effect.');
      return;
    }
    if (sub !== undefined) { console.error('Usage: teamclaude seat [use <name> [--for <minutes>] | clear]'); process.exit(2); }
    const res = await fetch(`${(await selfBaseUrl(config))}/teamclaude/status`, { headers });
    const data = res.ok ? await res.json().catch(() => null) : null;
    if (!data) { console.error(`Unexpected reply from ${(await selfBaseUrl(config))} (HTTP ${res.status}).`); process.exit(1); }
    const o = data.seatOverride;
    if (!o) { console.log('No seat override: rotation picks the seat.'); return; }
    console.log(`Seat override: "${o.account}" until ${hm(o.until)} (${o.minutesLeft} min left), ${o.inEffect ? 'in effect' : `not in effect now (${o.reason})`}`);
  } catch (/** @type {any} */ err) {
    console.error('Cannot connect to proxy at ' + (await selfBaseUrl(config)));
    console.error('Is the server running? Start with: teamclaude server');
    if (err?.message) console.error(`Details: ${err.message}`);
    process.exit(1);
  }
}

async function switchCommand() {
  const config = await loadOrCreateConfig();
  const headers = { 'x-api-key': config.proxy.apiKey };
  const name = args[1] && !args[1].startsWith('-') ? args[1] : null;

  if (args.includes('--session')) {
    await switchSessionCommand((await selfBaseUrl(config)), headers, name);
    return;
  }

  try {
    if (!name) {
      const res = await fetch(`${(await selfBaseUrl(config))}/teamclaude/status`, { headers });
      // Something answered on the port. Whether it is our proxy is a separate
      // question, and getting it wrong would blame a down server for a reply we
      // simply could not read — or report an unreadable reply as an empty fleet.
      const data = res.ok ? await res.json().catch(() => null) : null;
      if (!data || !Array.isArray(data.accounts)) {
        console.error(`Unexpected reply from ${(await selfBaseUrl(config))} (HTTP ${res.status}) — no account list in it.`);
        console.error('Something is listening there, but it does not answer like this teamclaude version.');
        process.exit(1);
      }
      if (!data.accounts.length) {
        console.log('No accounts configured.');
        return;
      }
      for (const a of data.accounts) {
        // Flag what would stop traffic reaching an account. The TUI shows this in
        // its table, so leaving it out here would make the headless half of the
        // feature the only place a disabled account looks switchable.
        const state = a.disabled ? 'disabled' : (a.status && a.status !== 'active' ? a.status : null);
        console.log(`${a.name === data.currentAccount ? '*' : ' '} ${a.name}${state ? `  (${state})` : ''}`);
      }
      console.log('\nSwitch with: teamclaude switch <name>');
      return;
    }

    const res = await fetch(`${(await selfBaseUrl(config))}/teamclaude/switch`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: name }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      // Our own errors are strings. A server too old to know this endpoint
      // forwards the request upstream instead, and Anthropic's error is an
      // object — printing that raw gives the user "[object Object]".
      const detail = typeof data.error === 'string' ? data.error : null;
      console.error(detail || `Switch failed: unexpected reply from ${(await selfBaseUrl(config))} (HTTP ${res.status}).`);
      if (!detail) console.error('An older server without this endpoint answers this way; restart it to pick up the new version.');
      if (data.accounts?.length) {
        console.error('Known accounts:');
        for (const n of data.accounts) console.error(`  ${n}`);
      }
      process.exit(1);
    }
    console.log(`Switched to "${data.account}"`);
    // Recorded is not the same as in effect: rotation skips an account it cannot
    // use on the very next request, so saying nothing here would be a quiet lie.
    if (data.eligible === false) {
      console.error(`Warning: "${data.account}" is ${data.reason || 'not currently eligible'}, so requests will not route to it until that changes.`);
    }
    // Run from inside a Claude Code session (a `!` command, a tool), this is
    // easy to mistake for moving just that session (#543).
    if (process.env.CLAUDE_CODE_SESSION_ID) {
      console.log(`This moved every session that is not pinned. To move only this one: teamclaude switch ${/^[\w.@+-]+$/.test(name) ? name : JSON.stringify(name)} --session`);
    }
  } catch (err) {
    console.error('Cannot connect to proxy at ' + (await selfBaseUrl(config)));
    console.error('Is the server running? Start with: teamclaude server');
    if (err?.message) console.error(`Details: ${err.message}`);
    process.exit(1);
  }
}

/**
 * `teamclaude switch <account> --session [<id>]`: hold one client session on an
 * account, leaving the rest of the fleet alone (#543). `--clear` drops the pin.
 * The id defaults to $CLAUDE_CODE_SESSION_ID, which Claude Code exports to the
 * commands it runs, so from inside a session the flag alone names it.
 * @param {string} base  the proxy's base URL for this machine (selfBaseUrl)
 * @param {Record<string, string>} headers
 * @param {string|null} name
 */
async function switchSessionCommand(base, headers, name) {
  const at = args.indexOf('--session');
  const given = args[at + 1] && !args[at + 1].startsWith('-') ? args[at + 1] : null;
  const sessionId = given || process.env.CLAUDE_CODE_SESSION_ID || null;
  const clear = args.includes('--clear');
  if (!sessionId) {
    console.error('No session to pin: pass --session <id>, or run this from inside a Claude Code session (it reads $CLAUDE_CODE_SESSION_ID).');
    process.exit(1);
  }
  if (!clear && !name) {
    console.error('Usage: teamclaude switch <account> --session [<id>]   (or: teamclaude switch --session [<id>] --clear)');
    process.exit(1);
  }
  const shown = sessionId.slice(0, 8);
  let res;
  try {
    res = await fetch(`${base}/teamclaude/session-pin`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId, account: clear ? null : name }),
    });
  } catch (/** @type {any} */ err) {
    console.error('Cannot connect to proxy at ' + base);
    console.error('Is the server running? Start with: teamclaude server');
    if (err?.message) console.error(`Details: ${err.message}`);
    process.exit(1);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const detail = typeof data.error === 'string' ? data.error : null;
    console.error(detail || `Session pin failed: unexpected reply from ${base} (HTTP ${res.status}).`);
    if (!detail) console.error('An older server without this endpoint answers this way; restart it to pick up the new version.');
    if (data.accounts?.length) {
      console.error('Known accounts:');
      for (const n of data.accounts) console.error(`  ${n}`);
    }
    process.exit(1);
  }
  if (clear) {
    console.log(data.cleared ? `Session ${shown} unpinned; it follows the fleet again.` : `Session ${shown} had no pin.`);
    return;
  }
  console.log(`Session ${shown} pinned to "${data.account}"; other sessions are unchanged.`);
  if (data.eligible === false) {
    console.error(`Warning: "${data.account}" is ${data.reason || 'not currently eligible'}, and a pinned session does not rotate away, so its requests will fail until that changes.`);
  }
  // A pin on an id no request carries pins nothing. Said rather than left to be
  // discovered: the id may not be the one this session sends the proxy, or the
  // session may not go through the proxy at all.
  if (data.seen === false) {
    console.error(`Warning: the proxy has not seen a request from session ${shown} in the last hour. The pin applies once one arrives;`
      + ' if this session does not run through teamclaude, or sends a different session id, it never will.');
  }
}

// ── accounts ────────────────────────────────────────────────

async function accountsCommand() {
  // Both writes below pair rows by entry id against a fresh read of the file,
  // so a file written before ids existed needs its ids on disk first.
  const config = await loadConfigWithIdsOnDisk();
  const verbose = args.includes('-v') || args.includes('--verbose');

  if (config.accounts.length === 0) {
    console.log('No accounts configured.');
    console.log('Add one with: teamclaude import, teamclaude login, or teamclaude login --api');
    return;
  }

  // The renewal and the profile read below are Anthropic's endpoints, so only a
  // Claude login's tokens may go there: a Codex row holds OpenAI's tokens, and a
  // third-party backend (`upstream`) row holds another API's key. The prober
  // draws the same line (isAnthropicProbeTarget).
  const isClaudeLogin = (/** @type {Record<string, any>} */ a) => a.type === 'oauth'
    && providerOf(a) === 'anthropic' && !a.upstream;

  // Refresh expired tokens before fetching profiles. Each call goes by the
  // account's own routing when it has one — this is that account's traffic.
  const refreshed = [];
  await Promise.all(config.accounts.map(async (a) => {
    if (!isClaudeLogin(a) || !a.refreshToken) return;
    if (!isTokenExpiringSoon(a.expiresAt)) return;
    try {
      // Through the callback.net lock when signed in there, as the running
      // proxy's own refreshes are: another install, or the proxy on this one,
      // may be renewing this same token.
      const routing = accountRouting(a, localListener(config));
      const newTokens = await refreshOutsideProxy(a, (o) => refreshAccessToken(a.refreshToken, undefined, routing, o));
      if (!newTokens) return; // another install is renewing it, and the current one still serves
      a.accessToken = newTokens.accessToken;
      a.refreshToken = newTokens.refreshToken;
      a.expiresAt = newTokens.expiresAt;
      // refreshOutsideProxy hands back the date this token now goes by (the
      // earlier one after a rotation; another install's own after an adoption).
      setRefreshTokenExpiry(a, newTokens.refreshTokenExpiresAt);
      refreshed.push(a);
    } catch {
      // refresh failed — fetchProfile will report the specific error
    }
  }));
  // Only the refreshed rows are written, each onto the on-disk row with its id.
  // Saving the whole in-memory list here would put back whatever a running
  // server rotated on disk since the load — a refresh token that is now dead,
  // and an account lost on its next restart.
  if (refreshed.length > 0) {
    await atomicConfigUpdate(disk => {
      for (const a of refreshed) {
        const i = findConfigAccount(disk, a);
        if (i < 0) continue; // no row of its own; any other row would be another account's
        disk.accounts[i].accessToken = a.accessToken;
        disk.accounts[i].refreshToken = a.refreshToken;
        disk.accounts[i].expiresAt = a.expiresAt;
        setRefreshTokenExpiry(disk.accounts[i], a.refreshTokenExpiresAt);
      }
    });
  }

  // Fetch profiles in parallel for the Claude logins
  const profiles = await Promise.all(
    config.accounts.map(a =>
      isClaudeLogin(a) && a.accessToken ? fetchProfile(a.accessToken, accountRouting(a, localListener(config))) : null
    )
  );

  // Backfill account+org identity from profiles, then deduplicate by
  // (accountUuid, org): the same person in a different org is a distinct
  // account, not a duplicate. Keep the last (most recently added) entry.
  const seen = new Map();
  let removed = 0;
  // Which entries changed, by id, so the write below touches only those rows.
  const touchedIds = new Set();
  const removedIds = new Set();
  for (let i = config.accounts.length - 1; i >= 0; i--) {
    const a = config.accounts[i];
    const p = profiles[i];
    if (p && !p.error) {
      if (p.accountUuid && a.accountUuid !== p.accountUuid) { a.accountUuid = p.accountUuid; touchedIds.add(a.id); }
      if (p.orgUuid && a.orgUuid !== p.orgUuid) { a.orgUuid = p.orgUuid; touchedIds.add(a.id); }
      if (p.orgName && a.orgName !== p.orgName) { a.orgName = p.orgName; touchedIds.add(a.id); }
      for (const field of ['organizationType', 'rateLimitTier', 'seatTier', 'hasClaudeMax', 'hasClaudePro']) {
        if (p[field] != null && a[field] !== p[field]) { a[field] = p[field]; touchedIds.add(a.id); }
      }
    }
    const uuid = a.accountUuid;
    if (!uuid) continue;
    const key = `${uuid}::${orgKey(a) || ''}`;
    if (seen.has(key)) {
      config.accounts.splice(i, 1);
      profiles.splice(i, 1);
      removed++;
      removedIds.add(a.id);
    } else {
      seen.set(key, i);
    }
  }

  // Name accounts from their email: plain when the person has a single org,
  // "email (Org)" when the same person spans multiple orgs. Names must stay
  // unique — they are the user-facing key for remove/api/selection.
  const orgCount = new Map();
  for (const a of config.accounts) {
    if (a.accountUuid) orgCount.set(a.accountUuid, (orgCount.get(a.accountUuid) || 0) + 1);
  }
  for (const [i, a] of config.accounts.entries()) {
    const p = profiles[i];
    const email = (p && !p.error && p.email) ? p.email : null;
    if (!email) continue;
    const newName = orgCount.get(a.accountUuid) > 1 ? `${email} (${orgLabel(a)})` : email;
    if (a.name !== newName) { a.name = newName; touchedIds.add(a.id); }
  }

  // Same discipline as the token write: drop the duplicates by id and copy the
  // profile fields onto the touched rows only, leaving every other row — and
  // every other field of these rows — as it is on disk.
  if (touchedIds.size > 0 || removedIds.size > 0) {
    const fields = ['name', 'accountUuid', 'orgUuid', 'orgName', 'organizationType', 'rateLimitTier', 'seatTier', 'hasClaudeMax', 'hasClaudePro'];
    await atomicConfigUpdate(disk => {
      disk.accounts = disk.accounts.filter(d => !removedIds.has(d?.id));
      for (const a of config.accounts) {
        if (!touchedIds.has(a.id)) continue;
        const i = findConfigAccount(disk, a);
        if (i < 0) continue;
        for (const f of fields) if (a[f] !== undefined) disk.accounts[i][f] = a[f];
      }
    });
  }
  if (removed > 0) console.log(`Removed ${removed} duplicate account(s)\n`);

  for (const [i, a] of config.accounts.entries()) {
    const p = profiles[i];
    // The account's own egress proxy, password masked; absent = fleet path.
    const routeTag = describeRouting(accountRouting(a, localListener(config)));

    if (a.type === 'apikey') {
      console.log(`  [${i + 1}] ${a.name} (apikey)  ${a.apiKey?.slice(0, 15)}...`);
      if (routeTag) console.log(`       Route: ${routeTag}`);
      continue;
    }

    // OAuth account
    const hasProfile = p && !p.error;
    const tier = hasProfile ? (p.hasClaudeMax ? 'Max' : p.hasClaudePro ? 'Pro' : 'subscription') : null;
    const status = hasProfile ? `Claude ${tier}`
      : providerOf(a) === 'codex' ? 'Codex'
      : a.upstream ? 'third-party backend'
      : `unknown (${p?.error || 'no token'})`;
    const src = a.source ? `, ${a.source}` : '';
    console.log(`  [${i + 1}] ${a.name} (${status}${src})`);
    if (hasProfile && p.email && p.email !== a.name) console.log(`       Email: ${p.email}`);
    if (hasProfile && p.orgName) console.log(`       Org:   ${p.orgName}`);
    // The stable pin identity (TC_ACCT), unlike the display name above.
    if (a.accountUuid) console.log(`       ID:    ${a.accountUuid}`);
    if (routeTag) console.log(`       Route: ${routeTag}`);
    if (verbose && a.expiresAt) {
      const remaining = a.expiresAt - Date.now();
      if (remaining <= 0) {
        console.log(`       Token: expired`);
      } else {
        const mins = Math.floor(remaining / 60000);
        const hrs = Math.floor(mins / 60);
        const expiry = hrs > 0 ? `${hrs}h ${mins % 60}m` : `${mins}m`;
        console.log(`       Token: expires in ${expiry}`);
      }
    }
  }
}

// ── api ─────────────────────────────────────────────────────

async function apiCommand() {
  const config = await loadOrCreateConfig();
  const path = args[1];

  if (!path) {
    console.error('Usage: teamclaude api <path> [--account NAME] [--method POST] [--data JSON]');
    console.error('Example: teamclaude api /api/oauth/claude_cli/roles');
    process.exit(1);
  }

  // Find account to use
  const accountName = argValue('--account');
  const method = (argValue('--method') || 'GET').toUpperCase();
  const data = argValue('--data');

  const accounts = await resolveAccounts(config);
  let account;
  if (accountName) {
    account = resolveAccount(accounts, accountName, argValue('--org'));
    if (!account) { console.error(`Account "${accountName}" not found`); process.exit(1); }
  } else {
    // A Claude login, or for an absolute URL on a provider's own host that
    // provider's login: a pick nobody named must not put one provider's token on
    // another's host.
    const host = path.startsWith('http') && URL.canParse(path) ? new URL(path).hostname : null;
    const hostProvider = providerForHost(host);
    // Fork (W2f r1, r2): an absolute URL on a host no provider owns gets no implicitly
    // chosen credential, the configured upstream's host included: name the account to
    // send one there. A path (no host) still goes to the account's own upstream.
    if (host && !hostProvider) {
      console.error(`${host} is no provider's host. Name the account with --account to send its credential there.`);
      process.exit(1);
    }
    const wanted = hostProvider || 'anthropic';
    account = accounts.find(a => a.type === 'oauth' && providerOf(a) === wanted && !a.upstream);
    // The first account stands in only where its credential goes to its own
    // host (a path) or to a host no provider owns. On a provider's host with
    // no login of that provider, it would be another provider's token there.
    if (!account && hostProvider) {
      console.error(`No ${hostProvider} login to use on ${host}. Name the account with --account to send its credential there anyway.`);
      process.exit(1);
    }
    account ||= accounts[0];
    if (!account) { console.error('No accounts configured'); process.exit(1); }
  }

  const credential = account.accessToken || account.apiKey;
  // The account's own host and header: a Codex login's tokens are OpenAI's and
  // a backend's key is that API's, and neither belongs at the Anthropic upstream.
  const upstream = upstreamFor(account, config.upstream);
  const url = path.startsWith('http') ? path : `${upstream}${path}`;

  /** @type {Record<string, string>} */
  const headers = {};
  applyAuthHeaders(headers, { ...account, credential });

  const fetchOpts = { method, headers };
  if (data) {
    headers['Content-Type'] = 'application/json';
    fetchOpts.body = data;
  }

  // This call carries the account's credential, so it is that account's
  // traffic: it leaves by the account's own routing when it has one, and by
  // the fleet path (the upstream proxy when configured) otherwise.
  const routing = accountRouting(account, localListener(config));
  if (routing) console.error(`(via ${describeRouting(routing)})`);
  const res = await proxyFetch(url, { ...fetchOpts, routing });

  // Print response headers to stderr
  console.error(`${res.status} ${res.statusText}`);
  for (const [k, v] of res.headers.entries()) {
    console.error(`  ${k}: ${v}`);
  }
  console.error('');

  // Print body to stdout
  const body = await res.text();
  try {
    console.log(JSON.stringify(JSON.parse(body), null, 2));
  } catch {
    console.log(body);
  }
}

// ── alias ───────────────────────────────────────────────────

function aliasCommand() {
  const shell = argValue('--shell') || undefined;
  if (args.includes('--uninstall')) {
    alias.uninstallAlias({ shell });
  } else if (args.includes('--install')) {
    alias.installAlias({ shell });
  } else {
    alias.printAlias({ shell });
  }
}

// ── service ─────────────────────────────────────────────────

async function serviceCommand() {
  const sub = args[1] || 'status';
  const kind = serviceKind();
  if (!kind) {
    console.error(`teamclaude service: no service integration for ${process.platform}`);
    console.error('Run the proxy yourself with: teamclaude server --headless');
    process.exit(1);
  }
  // Carry an explicit config path into the unit: a service started by launchd or
  // systemd does not inherit the shell's TEAMCLAUDE_CONFIG, so a non-default
  // config would silently be ignored and the service would serve a different
  // (or empty) account list than the CLI does.
  const configPath = envVar('CONFIG') || null;

  switch (sub) {
    case 'install': {
      const res = await installService({ configPath });
      if (!res.ok) { console.error(`teamclaude service install failed: ${res.error}`); process.exit(1); }
      break;
    }
    case 'uninstall': {
      const res = await uninstallService();
      if (!res.ok) { console.error(`teamclaude service uninstall failed: ${res.error}`); process.exit(1); }
      break;
    }
    case 'print':
      process.stdout.write(renderService({ configPath }));
      break;
    case 'status': {
      const s = await serviceStatus();
      console.log(`Service:   ${s.installed ? s.file : 'not installed'}`);
      console.log(`State:     ${s.running ? `running${s.pid ? ` (pid ${s.pid})` : ''}` : s.detail}`);
      if (kind === 'launchd') console.log(`Logs:      ${logPath()}`);
      else console.log('Logs:      journalctl --user --unit teamclaude.service');
      break;
    }
    default:
      console.error('Usage: teamclaude service <install|uninstall|status|print>');
      process.exit(1);
  }
}

// ── probe ───────────────────────────────────────────────────

// MITM CA rotation, step by step (docs/superpowers/specs/2026-10-27-mitm-ca-reissue.md).
// --stage runs with the proxy up; --commit, --rollback and --finish need it
// stopped. Until --finish every client file can trust both CAs.
async function certsCommand() {
  const CERTS_USAGE = 'Usage: teamclaude certs rotate-mitm <--status|--stage|--commit|--rollback|--finish>';
  const steps = ['status', 'stage', 'commit', 'rollback', 'finish'];
  const step = steps.find((s) => args.includes(`--${s}`));
  if (args[1] !== 'rotate-mitm' || !step) { console.error(CERTS_USAGE); process.exit(1); }
  const config = await loadOrCreateConfig();
  // commit, rollback and finish run only with the proxy stopped: is anything
  // listening where this config's proxy would — its bind address (or this host
  // for a wildcard bind) on the plain port and the TLS listener's? Stopped
  // only when every probe is refused; any other answer is 'unknown'.
  let proxyRunning = null;
  if (step !== 'status' && step !== 'stage') {
    const ports = [config?.proxy?.port || 3456];
    try { const tlsPort = resolveTlsConfig(config?.proxy)?.port; if (tlsPort) ports.push(tlsPort); } catch { /* no TLS listener configured */ }
    proxyRunning = await probeProxyListening({ bind: process.env.TEAMCLAUDE_HOST || config?.proxy?.host || '127.0.0.1', ports });
  }
  let view;
  try { view = await rotateMitm(/** @type {any} */ (step), mitmHosts(config), { proxyRunning }); }
  catch (err) { console.error(`teamclaude certs rotate-mitm --${step}: ${/** @type {Error} */ (err).message}`); process.exit(1); }
  const line = (/** @type {string} */ label, /** @type {any} */ ca) => console.log(`  ${label.padEnd(5)} ${ca ? `${ca.cn}  sha256 ${ca.fingerprint256}  (to ${ca.validTo})` : '—'}`);
  console.log(`MITM CA rotation — ${step}${view.note ? ` (${view.note})` : ''}`);
  line('live', view.live); line('next', view.next); line('prev', view.prev);
  console.log(`  Clients trust: ${view.trustPath} (every MITM CA above; copy its content into each client's teamclaude-ca.pem — a running client keeps what it loaded at start)`);
  if (step === 'commit' || step === 'rollback') console.log('  Start the proxy again; /teamclaude/status → mitm.servedCa shows the CA it serves.');
}

async function probeCommand() {
  const config = await loadOrCreateConfig();
  const arg = args[1];

  if (arg === undefined) {
    const cur = config.quotaProbeSeconds || 0;
    console.log(cur > 0 ? `Quota probe: every ${cur}s` : 'Quota probe: off (passive only)');
    console.log('Set with: teamclaude probe <off|seconds>   e.g. teamclaude probe 300');
    return;
  }

  let seconds;
  if (arg === 'off' || arg === '0') {
    seconds = 0;
  } else {
    seconds = parseInt(arg, 10);
    if (Number.isNaN(seconds) || seconds < 0) {
      console.error('Usage: teamclaude probe <off|seconds>');
      process.exit(1);
    }
  }

  const { config: saved } = await updateConfigOrExit(disk => setProbeSeconds(disk, seconds));
  console.log(seconds > 0
    ? `Quota probe set to every ${seconds}s (reads /api/oauth/usage; does not spend quota).`
    : 'Quota probe disabled (passive only).');
  await notifyRunningServer(saved);
}

// ── warmup ──────────────────────────────────────────────────

async function warmupCommand() {
  const config = await loadOrCreateConfig();
  const arg = args[1];

  if (arg === undefined) {
    if (config.warmupSchedule) {
      console.log(formatWarmupScheduleConfirmation(config.warmupSchedule));
      return;
    }
    const cur = config.warmupSeconds || 0;
    console.log(cur > 0 ? `Keep-warm: every ${cur}s` : 'Keep-warm: off');
    console.log(`Align (warm the cold accounts when any account starts or uses up a 5h window): ${config.warmOnExhaustion ? 'on' : 'off'}`);
    console.log('Set with: teamclaude warmup <off|seconds>');
    console.log('          teamclaude warmup reset HH:MM --timezone Area/City');
    console.log('          teamclaude warmup rolling HH:MM --timezone Area/City');
    console.log('          teamclaude warmup align [on|off]        keep every account\'s 5h window on the same clock');
    console.log('Note: warming sends a minimal request per idle account and DOES spend a little quota');
    console.log('(unlike the passive quota probe). It only warms accounts whose 5h window is idle.');
    return;
  }

  if (arg === 'align' || arg === 'exhaustion') { // `exhaustion` is the original name of this switch
    const v = args[2] ?? 'on';
    if (v !== 'on' && v !== 'off') {
      console.error('Usage: teamclaude warmup align [on|off]');
      process.exit(1);
    }
    // Fork-only verb, written the way ff5d2c4 writes the others: on a fresh
    // read under the config lock, so a token the server rotated meanwhile is kept.
    const { config: saved } = await updateConfigOrExit(disk => { disk.warmOnExhaustion = v === 'on'; });
    console.log(saved.warmOnExhaustion
      ? 'Align enabled: whenever any account starts a fresh 5h window or uses one up, every cold account gets a minimal request so all windows run on the same clock (spends a little quota).'
      : 'Align disabled.');
    await notifyRunningServer(saved);
    return;
  }

  if (arg === 'reset' || arg === 'rolling') {
    const resetTime = args[2];
    const timezoneFlag = args.indexOf('--timezone', 3);
    const timezone = timezoneFlag >= 0 ? args[timezoneFlag + 1] : null;
    if (!resetTime || !timezone || args.length !== 5 || timezoneFlag !== 3) {
      console.error(`Usage: teamclaude warmup ${arg} HH:MM --timezone Area/City`);
      process.exit(1);
    }
    const { config: saved } = await updateConfigOrExit(disk => setWarmupSchedule(disk, arg, { resetTime, timezone }));
    console.log(formatWarmupScheduleConfirmation(saved.warmupSchedule));
    await notifyRunningServer(saved);
    return;
  }

  let seconds;
  if (arg === 'off' || arg === '0') {
    seconds = 0;
  } else {
    seconds = parseInt(arg, 10);
    if (Number.isNaN(seconds) || seconds < 0) {
      console.error('Usage: teamclaude warmup <off|seconds>');
      process.exit(1);
    }
  }

  const { config: saved } = await updateConfigOrExit(disk => {
    setWarmupSeconds(disk, seconds);
    if (disk.warmupSeconds === 0) disk.warmOnExhaustion = false; // fork: `off` means off — every trigger, align too
  });
  console.log(seconds > 0
    ? `Keep-warm set to every ${seconds}s (sends a minimal request per idle account; spends a little quota).`
    : 'Keep-warm disabled.');
  await notifyRunningServer(saved);
}

// ── threshold ───────────────────────────────────────────────

function printThresholds(value) {
  const table = thresholdTable(value);
  console.log(`Switch threshold: ${formatPercent(table.default)}`);
  for (const [bucket, ratio] of Object.entries(table)) {
    if (bucket !== 'default' && typeof ratio === 'number') {
      console.log(`  ${bucket}: ${formatPercent(ratio)}`);
    }
  }
}

async function thresholdCommand() {
  const config = await loadOrCreateConfig();
  const rest = args.slice(1);

  if (!rest.length) {
    printThresholds(config.switchThreshold);
    console.log('Set with: teamclaude threshold <1-100>   e.g. teamclaude threshold 90');
    console.log('Per bucket: teamclaude threshold unified7d=90   (=default drops it again)');
    return;
  }

  const keyed = rest.filter(arg => arg.includes('='));
  if (keyed.length && keyed.length !== rest.length) {
    console.error(THRESHOLD_USAGE);
    process.exit(1);
  }

  // One number: the plain form the setting has always had, and it replaces any
  // per-bucket table rather than hiding one behind the number now in effect.
  if (!keyed.length) {
    if (rest.length > 1) {
      console.error(THRESHOLD_USAGE);
      process.exit(1);
    }
    if (thresholdRatio(rest[0]) === null) {
      console.error(THRESHOLD_USAGE);
      process.exit(1);
    }
    // What it dropped is read off the file as it is now, not off the copy
    // loaded above: a table set since then is dropped too, and named.
    const { config: saved, result: { dropped } } = await updateConfigOrExit(disk => setThreshold(disk, rest[0]));
    if (dropped.length) {
      console.log(`Dropped the per-bucket thresholds (${dropped.join(', ')}) — one number governs every bucket.`);
    }
    console.log(`Switch threshold set to ${formatPercent(saved.switchThreshold)}.`);
    await notifyRunningServer(saved);
    return;
  }

  // `bucket=default` is the command's spelling of "drop this override".
  const pairs = keyed.map(pair => {
    const at = pair.indexOf('=');
    const value = pair.slice(at + 1);
    return /** @type {[string, unknown]} */ ([pair.slice(0, at), value === 'default' ? null : value]);
  });
  // A value that is not a percentage gets the usage text, as it always has;
  // what a bucket may be called is the shared rule's to say.
  if (pairs.some(([, value]) => value !== null && thresholdRatio(value) === null)) {
    console.error(THRESHOLD_USAGE);
    process.exit(1);
  }
  const { config: saved } = await updateConfigOrExit(disk => setBucketThresholds(disk, pairs));
  printThresholds(saved.switchThreshold);
  await notifyRunningServer(saved);
}

// ── distribute ──────────────────────────────────────────────


async function distributeCommand() {
  const config = await loadOrCreateConfig();
  const arg = args[1];
  // The mode, not a boolean: `!!` would report "adaptive" as a plain "on" and,
  // worse, write `true` back over it on the next set.
  const current = distributionMode(config.distributeSessions);

  if (arg === undefined) {
    console.log(`Session distribution: ${current}`);
    console.log('Set with: teamclaude distribute <on|off|adaptive>');
    console.log('On: each session stays on its account for cache reuse, and new sessions spread');
    console.log('across equal-priority accounts by load. Off: quota-driven rotation only.');
    console.log('Adaptive: spread by remaining weekly credit and load rather than evenly, so the');
    console.log('most-spent account is finished off first without being run into its threshold.');
    return;
  }

  let next = null;
  if (['on', 'true', 'yes', '1'].includes(arg)) next = 'even';
  else if (['off', 'false', 'no', '0'].includes(arg)) next = 'off';
  else if (arg === 'adaptive') next = 'adaptive';
  else if (arg === 'load') next = 'load';
  if (!next) {
    console.error(DISTRIBUTE_USAGE);
    process.exit(1);
  }

  // An unchanged setting is not rewritten — the config file is a
  // read-modify-write shared with the running server — but the server is still
  // notified, so a config that already says `on` can be made to take effect.
  // Whether it is unchanged is judged on the file as it is under the lock, and
  // the updater throwing is what leaves that file alone.
  const unchanged = new Error('unchanged');
  /** @type {any} */
  let saved = config;
  try {
    await atomicConfigUpdate((/** @type {any} */ disk) => {
      saved = disk;
      if (!setDistribution(disk, next)) throw unchanged;
    });
  } catch (err) {
    if (err !== unchanged) throw err;
  }
  console.log(DISTRIBUTE_MODES[next].said);
  await notifyRunningServer(saved);
}

// ── update ──────────────────────────────────────────────────

// ── callback.net ────────────────────────────────────────────

/** `Name <email>`, whichever parts the profile has. */
function describeCallbackUser(/** @type {{ id: string|null, email: string|null, name: string|null }} */ me) {
  if (me.name && me.email) return `${me.name} <${me.email}>`;
  return me.name || me.email || me.id || 'an unnamed user';
}

// Sign-in to callback.net: a poll-token OAuth2 flow (see callback-auth.js), so
// the browser that approves it can be on any machine. The token is this
// install's own and lives beside the config, apart from the pooled accounts.
async function callbackCommand() {
  const sub = args[1];
  if (sub === 'login') {
    if (!args.includes('--force') && await loadCallbackToken()) {
      try {
        const me = await callbackWhoami();
        console.log(`Already signed in to callback.net as ${describeCallbackUser(me)}.`);
        console.log('Run `teamclaude callback logout` first, or pass --force to sign in again.');
        return;
      } catch (/** @type {any} */ err) {
        // A session the server no longer honours is replaced; anything else
        // (network down) is not a reason to throw a working token away.
        if (!err?.loginRequired) {
          console.error(`Could not check the existing callback.net session: ${err?.message || err}`);
          console.error('Pass --force to sign in again regardless.');
          process.exit(1);
        }
      }
    }
    if (!callbackClientId()) {
      console.error('No callback.net client id is configured. Set TEAMROUTER_CALLBACK_CLIENT_ID to the OAuth2 app id to sign in as.');
      process.exit(1);
    }
    let token;
    let closePage = () => {};
    try {
      token = await loginCallback({
        onUrl: (url, { lifetimeSeconds }) => {
          console.log('Open this URL to sign in to callback.net:');
          console.log('');
          console.log(`  ${url}`);
          console.log('');
          console.log(`Waiting for approval (the link is good for ${Math.round(lifetimeSeconds / 60)} minutes; Ctrl-C to cancel)...`);
          // The URL is on the screen either way; over SSH a browser opened
          // here is one nobody would see. Not on the opener's command line:
          // the link carries the poll token, which alone claims the sign-in,
          // and any local account can read a command line (scan F20).
          if (!args.includes('--no-browser') && !isRemoteSession()) closePage = openBrowserPrivately(url);
        },
      });
    } catch (/** @type {any} */ err) {
      closePage();
      console.error(`callback.net sign-in failed: ${sanitizeText(err?.message || err)}`);
      process.exit(1);
    }
    closePage();
    await saveCallbackToken(token);
    const me = await callbackWhoami().catch(() => null);
    console.log(`Signed in to callback.net${me ? ` as ${describeCallbackUser(me)}` : ''}`);
    console.log(`Token saved to ${getCallbackAuthPath()}`);
    // A running server syncs on reload, so the store's accounts arrive now
    // rather than at the next start. Only an existing config names a server;
    // signing in is not a reason to create one.
    const existing = await loadConfig().catch(() => null);
    if (existing) await notifyRunningServer(existing);
    return;
  }
  if (sub === 'status' || sub === undefined) {
    try {
      const me = await callbackWhoami();
      console.log(`Signed in to callback.net as ${describeCallbackUser(me)}`);
    } catch (/** @type {any} */ err) {
      if (err?.loginRequired) {
        console.error((await loadCallbackToken())
          ? 'The callback.net session has expired. Run `teamclaude callback login`.'
          : 'Not signed in to callback.net. Run `teamclaude callback login`.');
      } else {
        console.error(`Could not reach callback.net: ${err?.message || err}`);
      }
      process.exit(1);
    }
    return;
  }
  if (sub === 'logout') {
    const { wasSignedIn, revoked } = await logoutCallback();
    if (!wasSignedIn) console.log('Not signed in to callback.net.');
    else console.log(revoked ? 'Signed out of callback.net.' : 'Signed out of callback.net locally (the session could not be revoked upstream; it expires on its own).');
    return;
  }
  if (sub === 'sync') {
    // The running server owns the fleet, so the pass runs there: a reload is
    // what triggers it. Without a server there is nothing to reconcile yet;
    // the next start does the pass.
    const config = await loadOrCreateConfig();
    if (!await isProxyUp(config.proxy.port, (await selfDialHost(config)))) {
      console.error('No server is running; it syncs with callback.net when it starts, on every reload, and daily.');
      process.exit(1);
    }
    await notifyRunningServer(config);
    // The reload hands the pass off without waiting for it, so status is read
    // after the pass has had the time a list and a few writes take.
    /** @type {any} */
    let status = null;
    for (let i = 0; i < 20 && !status?.callbackSync?.lastSyncAt && !status?.callbackSync?.lastError; i++) {
      await new Promise(resolve => setTimeout(resolve, 500));
      status = await fetch(`${(await selfBaseUrl(config))}/teamclaude/status`, { headers: { 'x-api-key': config.proxy.apiKey }, signal: AbortSignal.timeout(5_000) })
        .then(r => r.json()).catch(() => null);
    }
    const s = status?.callbackSync;
    if (!s) { console.log('Reload sent.'); return; }
    if (s.lastError) { console.error(`Sync failed: ${s.lastError}`); process.exit(1); }
    console.log(`Synced with callback.net: ${s.rows} account${s.rows === 1 ? '' : 's'} in the store${s.lastSyncAt ? ` (last pass ${new Date(s.lastSyncAt).toISOString()})` : ''}.`);
    return;
  }
  console.error(CALLBACK_USAGE);
  process.exit(1);
}

async function updateCommand() {
  const cur = currentVersion();
  console.log(`Current version: ${cur || 'unknown'}`);

  const kind = await installKind();
  if (kind === 'git') {
    console.log('This is a git checkout — update it with `git pull`, not npm.');
    return;
  }
  // `npm install -g` would put a second copy in npm's global directory and
  // leave this one, the one on PATH, as it is.
  if (kind === 'pnpm') {
    console.log(`This copy was installed with pnpm, which npm cannot update. Run: ${updateCommandFor(kind)}`);
    return;
  }

  const info = await checkForUpdate({ force: true });
  if (!info) {
    console.error('Could not reach the npm registry to check for updates.');
    process.exitCode = 1;
    return;
  }
  if (!info.updateAvailable) {
    console.log(`Already up to date (latest is ${info.latest}).`);
    return;
  }

  console.log(`Updating ${info.current} → ${info.latest} …`);
  const ok = await runUpdate(info.latest);
  if (ok) {
    console.log(`Updated to ${info.latest}. Restart teamclaude to use the new version.`);
  } else {
    console.error(`Update failed. Try manually: npm install -g ${PKG_NAME}@latest`);
    process.exitCode = 1;
  }
}

// ── remove ──────────────────────────────────────────────────

/**
 * Resolve a single account from a name-or-email query.
 *
 * An exact display-name match wins. Otherwise match by email (the part before a
 * " (org)" suffix), optionally narrowed by --org. If still ambiguous across
 * orgs, print the candidates and exit so the caller can disambiguate with --org.
 * Returns the matched account, or null if nothing matched.
 */
function resolveAccount(accounts, query, orgFilter) {
  const matches = matchAccounts(accounts, query, orgFilter);
  if (matches.length === 1) return matches[0];
  if (matches.length === 0) return null;
  console.error(`"${query}" matches ${matches.length} accounts — disambiguate with --org <name|uuid>:`);
  for (const a of matches) {
    console.error(`  - ${a.name}${a.orgName ? `  (org: ${a.orgName})` : ''}`);
  }
  process.exit(1);
}

/**
 * resolveAccount for use inside a config update: the same two refusals, in the
 * same words, thrown rather than printed. Thrown, the update is abandoned with
 * the file untouched, the lock is released, and updateConfigOrExit prints the
 * message. Exiting there would leave the lock file behind for the next writer
 * to find its holder gone and break (config.js).
 * @param {any[]} accounts
 * @param {string} query
 * @param {string|null} orgFilter
 */
function requireAccount(accounts, query, orgFilter) {
  const matches = matchAccounts(accounts, query, orgFilter);
  if (matches.length === 1) return matches[0];
  if (matches.length === 0) throw new ConfigOpError(`Account "${query}" not found`);
  throw new ConfigOpError([
    `"${query}" matches ${matches.length} accounts — disambiguate with --org <name|uuid>:`,
    ...matches.map((/** @type {any} */ a) => `  - ${a.name}${a.orgName ? `  (org: ${a.orgName})` : ''}`),
  ].join('\n'));
}

async function removeCommand() {
  await loadOrCreateConfig();
  const name = args[1];

  if (!name) {
    console.error('Usage: teamclaude remove <account-name|email> [--org <name|uuid>]');
    process.exit(1);
  }

  // The row is found in, and taken out of, the file as it is under the lock.
  // Saving the copy loaded at the start of the command would also put back
  // every other row as it was then, undoing a refresh token the running server
  // rotated in between (#675).
  const { config, result: account } = await updateConfigOrExit(disk => {
    const found = requireAccount(disk.accounts, name, argValue('--org'));
    disk.accounts.splice(disk.accounts.indexOf(found), 1);
    return found;
  });
  console.log(`Removed account "${account.name}"`);
  // The tombstone first, then the server: told of the removal, it finds the
  // tombstone already there and leaves it alone, or, when that one attempt
  // did not land, records it with its own wait and retries.
  await recordRemovalWithCallback(account);
  await notifyRunningServer(config);
}

// ── route ───────────────────────────────────────────────────

function splitList(value) {
  return (value || '').split(',').map(s => s.trim()).filter(Boolean);
}

async function routeCommand() {
  const sub = args[1] || 'list';
  const config = await loadOrCreateConfig();
  config.routes = Array.isArray(config.routes) ? config.routes : [];

  if (sub === 'list') {
    if (!config.routes.length) { console.log('No routes configured.'); return; }
    for (const r of config.routes) {
      const match = (Array.isArray(r.match) ? r.match : [r.match]).join(', ');
      const accts = (r.accounts && r.accounts.length) ? r.accounts.join(', ') : '(all accounts)';
      const bucket = r.bucket ? `  bucket=${r.bucket}` : '';
      const color = r.color ? `  color=${r.color}` : '';
      console.log(`${r.name || '(unnamed)'}: ${match} → ${accts}${bucket}${color}`);
    }
    return;
  }

  if (sub === 'add') {
    const name = args[2] && !args[2].startsWith('--') ? args[2] : null;
    const match = splitList(argValue('--match'));
    const accounts = splitList(argValue('--accounts'));
    const bucket = argValue('--bucket');
    const color = argValue('--color');
    if (!name || !match.length) {
      console.error(ROUTE_USAGE);
      process.exit(1);
    }
    const { config: saved, result: { route, updated, unknownAccounts } } = await updateConfigOrExit(disk => upsertRoute(disk, { name, match, accounts, bucket, color }));
    for (const a of unknownAccounts) console.error(`Warning: no account named "${a}" (yet)`);
    console.log(`${updated ? 'Updated' : 'Added'} route "${route.name}"`);
    await notifyRunningServer(saved);
    return;
  }

  if (sub === 'rm' || sub === 'remove' || sub === 'delete') {
    const name = args[2];
    const { config: saved } = await updateConfigOrExit(disk => removeRoute(disk, name));
    await notifyRunningServer(saved);
    console.log(`Removed route "${name}"`);
    return;
  }

  console.error(ROUTE_USAGE);
  process.exit(1);
}

// ── priority ────────────────────────────────────────────────

async function priorityCommand() {
  await loadOrCreateConfig();
  const name = args[1];

  if (!name) {
    console.error('Usage: teamclaude priority <account-name|email> <n> [--org <name|uuid>]');
    console.error('       teamclaude priority <account-name|email> --first | --last');
    console.error('Lower priority is preferred for rotation (default 0).');
    process.exit(1);
  }

  const orgFilter = argValue('--org');
  /** @type {{ priority?: number, place?: 'first'|'last', orgFilter?: string }} */
  const spec = { orgFilter: orgFilter ?? undefined };
  if (args.includes('--first')) {
    spec.place = 'first';
  } else if (args.includes('--last')) {
    spec.place = 'last';
  } else {
    // Accept the integer in any position (e.g. after --org) — first int-looking token.
    const numTok = args.slice(2).find(t => /^-?\d+$/.test(t));
    if (numTok != null) spec.priority = parseInt(numTok, 10);
  }

  // Applied to the file as it is under the config lock, the way the dashboard's
  // POST /teamclaude/priority does it. Saving the copy loaded at the start of
  // the command put every other field back as it was then, and a refresh token
  // the running server rotated in between was lost with them (#691). --first
  // and --last are worked out from that same fresh read.
  const { config, result } = await updateConfigOrExit(disk => {
    // An unknown account is reported before a missing number, as it always was.
    requireAccount(disk.accounts, name, orgFilter);
    // A number outside the safe-integer range is refused here too, in the
    // CLI's own words: setAccountPriority's refusal names the `priority` and
    // `place` fields that POST /teamclaude/priority (the dashboard's call)
    // sends, which no one typed.
    if (!spec.place && !Number.isSafeInteger(spec.priority)) {
      throw new ConfigOpError('Provide an integer priority, or --first / --last.');
    }
    return setAccountPriority(disk, name, spec);
  });
  console.log(`Set priority of "${result.name}" to ${result.priority} (lower = preferred)`);
  await notifyRunningServer(config);
}

// ── rename ──────────────────────────────────────────────────

async function renameCommand() {
  await loadOrCreateConfig();
  const name = args[1];
  const newName = args[2];

  if (!name || !newName || newName.startsWith('--')) {
    console.error('Usage: teamclaude rename <account-name|email> <new-name> [--org <name|uuid>]');
    process.exit(1);
  }

  const { config, result: renamed } = await updateConfigOrExit(disk => renameAccount(disk, name, newName, { orgFilter: argValue('--org') ?? undefined }));
  const routes = renamed.routes.length ? ` (updated route${renamed.routes.length > 1 ? 's' : ''}: ${renamed.routes.join(', ')})` : '';
  console.log(`Renamed "${renamed.from}" to "${renamed.name}"${routes}`);
  await notifyRunningServer(config);
}

// ── enable / disable ────────────────────────────────────────

async function setDisabledCommand(disabled) {
  await loadOrCreateConfig();
  const name = args[1];
  const verb = disabled ? 'disable' : 'enable';

  if (!name) {
    console.error(`Usage: teamclaude ${verb} <account-name|email> [--org <name|uuid>]`);
    process.exit(1);
  }

  const orgFilter = argValue('--org');
  const { config, result: account } = await updateConfigOrExit(disk => {
    requireAccount(disk.accounts, name, orgFilter);
    return setAccountDisabled(disk, name, disabled, { orgFilter: orgFilter ?? undefined });
  });
  console.log(`${disabled ? 'Disabled' : 'Enabled'} account "${account.name}"`);
  await notifyRunningServer(config);
}

// ── routing ─────────────────────────────────────────────────

async function routingCommand() {
  const config = await loadOrCreateConfig();
  const name = args[1];

  if (!name) {
    console.error(ROUTING_USAGE);
    process.exit(1);
  }

  // The URL is positional, like priority's number; a flag here would only
  // collide with --org.
  const value = args[2] && !args[2].startsWith('--') ? args[2] : null;

  // Fork (W2i xreview r2): clearing needs no proxy check, so nothing about the
  // account is read before the lock: the row is found on the fresh read alone,
  // where an account added or a name made unique meanwhile is seen.
  if (value && /^(none|off|-)$/i.test(value)) {
    const { config: saved, result: cleared } = await updateConfigOrExit(disk => {
      const found = requireAccount(disk.accounts, name, argValue('--org'));
      delete found.routing;
      return found;
    });
    console.log(`Cleared routing for "${cleared.name}" — it now uses the fleet egress`);
    await notifyRunningServer(saved);
    return;
  }

  const account = resolveAccount(config.accounts, name, argValue('--org'));
  if (!account) {
    console.error(`Account "${name}" not found`);
    process.exit(1);
  }

  const upstreamUrl = upstreamFor(account, config.upstream);

  if (!value) {
    const current = accountRouting(account, localListener(config));
    console.log(current
      ? `${account.name}: ${describeRouting(current)}`
      : `${account.name}: no routing — the account uses the fleet egress (the upstream proxy when configured, direct otherwise)`);
    // On request only: showing a setting should not need the network.
    if (current && args.includes('--check')) {
      const check = await checkRouting(current, upstreamUrl);
      if (check.ok) {
        console.log(`Routing proxy OK: reached ${check.host} in ${check.ms}ms`);
      } else {
        console.error(`Routing proxy check failed: ${terminalLine(check.error, { replacement: ' ' })}`);
        process.exit(1);
      }
    }
    return;
  }

  /** @type {import('./account-routing.js').RoutingProxy|null} */
  let routing = null;
  try {
    // env:NAME keeps a proxy password out of argv (security scan F34); an inline one still works, with a warning.
    const fromEnv = fromEnvSpelling(value);
    if (fromEnv == null && urlHasCredentials(value)) console.error(inlineSecretWarning('the routing URL', `'routing ${args[1]} env:NAME' (the URL in an environment variable)`));
    routing = parseRoutingUrl(fromEnv != null ? fromEnv.trim() : value);
  } catch (/** @type {any} */ err) {
    console.error(err.message);
    console.error('');
    console.error(ROUTING_USAGE);
    process.exit(1);
  }
  refuseSelfRouting(routing, config);
  // Before the save, not after: on a running server the change is live at
  // once, and a mistyped password would take a working account out of rotation.
  await requireWorkingRouting(routing, upstreamUrl);
  const checked = !args.includes('--no-check');
  // The proxy check above can take seconds, and the running server may rotate a
  // refresh token meanwhile, so the account is looked up again in a fresh read
  // of the file and only its routing is set there.
  const { config: saved, result: routed } = await updateConfigOrExit(disk => {
    const found = requireAccount(disk.accounts, name, argValue('--org'));
    // Fork: the check passed against the endpoint read before it. If the row
    // the name picks now uses another endpoint (its own upstream moved, or the
    // fleet's), that pass says nothing about the routing being saved: refuse,
    // and let the next run check against what is on disk then. Not by entry
    // id: a file without ids gets fresh ones on each read until one is saved.
    if (checked && upstreamFor(found, disk.upstream) !== upstreamUrl) {
      throw new ConfigOpError(`"${name}" changed while its routing proxy was being checked. Nothing was changed; run the command again.`);
    }
    // Canonical form on disk: defaults spelled out, credentials percent-encoded.
    found.routing = routingToUrl(routing);
    return found;
  });
  console.log(`Routing "${routed.name}" via ${describeRouting(routing)} — all of its traffic now tunnels through this proxy`);
  await notifyRunningServer(saved);
}

// ── help ────────────────────────────────────────────────────

function showHelp() {
  console.log(`TeamClaude - Multi-account Claude proxy

Usage: teamclaude [command] [options]

Commands:
  server              Start the proxy server (default; --headless to skip the TUI)
  import              Import credentials from Claude Code
  login               OAuth login via browser (over SSH: copy/paste, as --token)
  login --token       OAuth login via copy/paste (no local callback; for headless/remote)
  certs rotate-mitm   Rotate the MITM CA in steps: --status, --stage, --commit,
                      --rollback, --finish (served from the next proxy start)
  login --codex       Codex (ChatGPT) login via browser; on a terminal the address
                      the browser lands on can be pasted instead (--no-browser)
  login --api         Add an API key account (a last resort by default:
                      --priority <n> to place it, 0 = level with the rest)
  env [--mitm|--no-mitm]
                      Print export lines to point Claude Code at the proxy, for
                      'eval "$(teamclaude env)"'. MITM forward-proxy unless the
                      config's defaultClientMode is "base-url"; a flag decides
                      per call. Handy for agent multiplexers that spawn claude
                      themselves instead of via 'teamclaude run'
  run [--no-mitm] [--auto-fallback] [-- args...]
                      Run Claude Code through the proxy (errors if it's down,
                      unless --auto-fallback launches claude directly instead).
                      Routes via an HTTPS forward proxy + local CA by default, so
                      even hardcoded api.anthropic.com endpoints are intercepted;
                      --no-mitm uses base-URL routing only. Set TC_ACCT to pin
                      the session to one account (see Environment below)
  alias               Print a shell alias so plain 'claude' routes via the proxy
                      (--install to write it to your shell rc; --uninstall to remove)
  service <sub>       Run the proxy as a user service that starts at login and
                      restarts on its own: install | uninstall | status | print
                      (LaunchAgent on macOS, systemd --user unit on Linux;
                      'print' writes the unit to stdout without touching anything)
  status [--json]     Show rich proxy/account/probe status (live)
                      Use --color=always|never to control ANSI colors
  resets [--probe] [--dry-run] [--json]
                      Banked resets and windows left per seat (read-only)
  resets redeem <seat> [--five-hour] --dry-run|--yes
                      Spend ONE banked reset on ONE named seat (irreversible;
                      --dry-run checks only, --yes spends; --five-hour clears
                      a 5-hour wall with a reset that does not clear the weekly)
  attach              Open the live dashboard against a running server; s
                      switches account, R reloads config, q leaves it running
  dashboard           Open the web dashboard of a running server in the browser
  accounts            List configured accounts
  switch [NAME]       Make the running server prefer one account (as 's' in the
                      TUI does); with no NAME, list accounts and mark the current
                      --session [ID] moves only that session ($CLAUDE_CODE_SESSION_ID
                      by default); --session --clear drops its pin
  seat use NAME [--for MIN]  Send EVERY request to one seat (a disabled one, like the
                      admin seat, included) for MIN minutes (default 60, max 720),
                      then rotation resumes; 'seat clear' (or 'seat use --clear')
                      ends it, 'seat' shows it
  remove <name>       Remove an account (by name or email; --org to disambiguate)
  disable <name>      Temporarily exclude an account from rotation
  enable <name>       Re-enable a disabled account (also clears a stuck error)
  priority <name> <n> Set rotation priority (lower = preferred; --first/--last)
  rename <name> <new> Rename an account, updating the routes that list it
  route [list|add|rm] Per-model routing: pin model globs to specific accounts
                      (add <name> --match "<glob>" [--accounts "<name>"] [--bucket <b>])
  routing <name> [url|none]
                      Per-account egress proxy: send ALL of one account's
                      traffic (completions, token refresh, quota) through its
                      own proxy — http/socks4/socks4a/socks5/socks5h, optional
                      user:pass@ auth; 'none' clears it (also: login --routing)
  threshold [pct]     Utilization at which rotation leaves an account (1-100);
                      per bucket with 'unified7d=90', and '=default' drops one
  distribute [on|off|adaptive|load]
                      Spread new sessions across equal-priority accounts, each
                      pinned to its own for cache reuse (off by default);
                      'adaptive' spreads by remaining weekly credit and load;
                      'load' places each new session on the account that served
                      the fewest requests in the last ten minutes
  probe [off|secs]    Opt-in background quota refresh for idle accounts
                      (off by default; reads usage endpoint, spends no quota)
  warmup [off|secs]   Opt-in: keep idle accounts' 5h timers running by sending
                      a minimal claude request to each (spends a little quota)
  warmup reset HH:MM --timezone Area/City
                      Schedule daily warm-up for a target reset in an IANA zone
  warmup rolling HH:MM --timezone Area/City
                      Anchor a continuous five-hour reset cadence in an IANA zone
  warmup align [on|off]
                      Opt-in: when any account starts or uses up a 5h window,
                      warm the cold ones so every window runs on the same clock
  api <path>          Call an API endpoint with account credentials
  callback login      Sign this install in to callback.net (prints a URL to
                      approve in any browser; --no-browser to not open one).
                      While signed in, OAuth account tokens are kept in step
                      with every other signed-in install of yours
  callback status     Show who is signed in to callback.net
  callback sync       Reconcile the running server with the store now
  callback logout     Revoke that session and forget it
  update              Check npm for a newer teamclaude and install it
  version             Print the installed version
  help                Show this help

Options:
  --name NAME         Set account name (import/login)
  --routing URL       Per-account egress proxy for the account being added
                      (import/login), e.g. socks5h://alice:s3cret@host:1080
                      (with a password, pass --routing env:NAME instead) —
                      every connection for it tunnels through this proxy, the
                      sign-in included. Signing in again with --name reuses the
                      routing the account already has; --routing none signs in
                      without a proxy and clears it
  --no-check          Skip the proxy test that --routing and 'routing <url>' run
                      first (for a proxy that is not up yet)
  --org NAME|UUID     Disambiguate when an email spans multiple orgs (remove/priority/api)
  --from PATH         Credentials path (import, default: ~/.claude/.credentials.json;
                      on macOS the default falls back to the Keychain)
  --json -            Import the tokens as JSON from stdin (import), e.g.
                      teamclaude import --json - < creds.json, with
                      {"accessToken":"...","refreshToken":"...","expiresAt":1234};
                      --json env:NAME reads them from an environment variable.
                      Never put them inline: argv is readable by other users
  --log-to DIR        Log requests/responses to DIR (server, one file per request)
  --activity-log FILE Append TUI activity lines to FILE (server; works in headless mode too)
  --headless          Run the server without the interactive TUI (for backgrounding)
  --no-mitm           (run) skip the forward proxy; route via ANTHROPIC_BASE_URL only
  --auto-fallback     (run) if the proxy is down, launch claude directly instead
                      of erroring out (bypasses the proxy: no rotation)

Environment:
  TC_ACCT             Pin a session to ONE account, bypassing rotation. Works in
                      both modes. Accepts accountUuid, orgUuid,
                      accountUuid/orgUuid, or a display name/email:
                        TC_ACCT=me@example.com teamclaude run
                      Prefer a UUID for anything scripted: display names are
                      rewritten when an email gains a second org. Read by 'run'
                      and 'env', then removed from the environment so it never
                      reaches claude or the tools it spawns. An unknown account
                      is refused rather than silently rotated.
  TEAMCLAUDE_CONFIG   Path to the config file (default below)
  TEAMCLAUDE_DISABLE_AUTOUPDATE=1
                      Skip the background self-update check
  Every TEAMCLAUDE_* variable is also read as TEAMROUTER_*, which wins when
  both are set: the project is being renamed to TeamRouter, and 'teamrouter'
  already runs this same CLI. See github.com/KarpelesLab/teamclaude/issues/72.

The server always accepts both base-URL and proxy/CONNECT clients, so instances
launched with and without --no-mitm can share one server.

A running server re-syncs accounts from config on POST /teamclaude/reload
(local only). add/login/enable/disable/priority trigger it automatically.
POST /teamclaude/switch {"account": "<name>"} makes one account the preferred
one, which is what 'teamclaude switch' calls.

MCP endpoint (off by default). With "proxy": { "mcp": "read" } the server
serves its status, quota and settings as MCP tools at /teamclaude/mcp; "full"
adds the tools that change them (switch, enable/disable, priority, remove,
threshold, distribute, probe, warmup, routes, routing, blocked models, client
mode).
Connect Claude Code with:
  claude mcp add --transport http teamclaude http://localhost:3456/teamclaude/mcp
Same gates as the other /teamclaude/ routes. A named client key is served
read-only even in "full" mode: the write tools answer to the shared proxy key
and to local callers. With no proxy key configured, only local callers are served.

Upstream proxy. On a host with no direct route to the internet, set
"upstreamProxy": "http://user:pass@host:3128" (or just "host:3128") and every
outbound connection — request forwarding, OAuth login, token refresh, profile
and usage — is CONNECT-tunneled through it, TLS end to end. HTTPS_PROXY /
ALL_PROXY are honored when the config says nothing, NO_PROXY exempts hosts, and
"upstreamProxy": false ignores the environment entirely. Settable live in the
TUI settings screen. Distinct from "proxy" (the local port Claude Code talks to)
and from sx.org (a specific residential-egress provider with its own policy).

Per-account routing. One account can have its own egress proxy instead: set
"routing": "socks5h://user:pass@host:1080" on the account, or run
'teamclaude routing <name> <url>', or pass --routing to login/import. Every
connection for that account — forwarding, token refresh, profile, usage and
quota — tunnels through that proxy with TLS end to end; no other account is
affected, and the account bypasses both the fleet upstream proxy and sx (its
contract is that its traffic never leaves by another path). Schemes: http
(CONNECT), socks4, socks4a, socks5, socks5h — the a/h forms resolve hostnames
at the proxy; optional user:pass@ auth (SOCKS4 takes a username only). A bare
host:port is http. Shown masked in 'accounts', status, and the TUI.
A new URL is tested before it is saved (a tunnel to the account's upstream, no
request sent); --no-check skips that, and 'routing <name> --check' tests the
one an account already has. 'login --name <account>' signs a routed account in
again through the routing it already has. If the proxy goes down, the request
fails over to the next account and the routed one sits out for 30 seconds.

Egress pin (opt-in, off unless configured). Set "egress": { "pin": "auto" } to
hold requests whenever the exit IP is not the pinned one — a VPN that dropped
mid-session otherwise sends the request from an unexpected region, and upstream
answers 403, which Claude Code reports as a dead session and demands a re-login.
"auto" pins whatever address the server sees first; an explicit IP (or a list of
them) pins those. Held requests wait up to holdSeconds (default 120), then get a
503. See config.example.json.

A global npm install self-updates in the background (checked once/day, applied
on the next launch). Disable with TEAMCLAUDE_DISABLE_AUTOUPDATE=1 or
"autoUpdate": false in the config.

Config: ${getConfigPath()} (a ~/.config/teamrouter.json is used when it exists)
Crash log: ${getCrashLogPath()} (server; written when the process dies unexpectedly)
`);
}

// ── shared account upsert ────────────────────────────────────

/** Short human label for an account's organization, for disambiguating names. */
function orgLabel(a) {
  return a.orgName || (a.orgUuid ? a.orgUuid.slice(0, 8) : 'org');
}

/**
 * @param {string | null | undefined} name
 * @param {Record<string, any>} creds
 * @param {string} [source]
 * @param {import('./account-routing.js').RoutingProxy|null} [routing] - the
 * account's own egress proxy (see loginRouting). The profile lookup below (and
 * the token refresh it may need first) is already that account's traffic, so
 * it goes the same way; null leaves every call on the fleet path.
 * @param {boolean} [storeRouting] - false when `routing` was borrowed from the
 * existing entry rather than given with --routing: used, never written. True
 * with a null `routing` is `--routing none`: the entry's routing is cleared.
 * @param {{ fatal?: boolean, notify?: boolean }} [opts] The CLI exits on an
 *   unidentifiable account and pokes a running server afterwards. The TUI's
 *   login runs INSIDE that server: it must survive a failed login (`fatal:
 *   false` throws instead) and reloads itself rather than over HTTP.
 * @returns {Promise<{ action: 'updated' | 'added', name: string }>}
 */
async function upsertOAuthAccount(name, creds, source = 'unknown', routing = null, storeRouting = false, { fatal = true, notify = true } = {}) {
  // Fetch profile to auto-name and deduplicate by account+org identity. A
  // credentials file is routinely past its access token's hour while its
  // refresh token is still good, so a stale token is renewed first and the
  // renewed pair is what gets saved below — `creds` is the set to write.
  const userNamed = !!name;
  // The refresh goes through the callback.net lock when this install is
  // signed in there: the token being imported may be one the store holds, and
  // so one other installs hold too.
  const identified = await profileForCredentials(creds, routing, {
    renew: (c) => refreshOutsideProxy({ name: name || 'imported account', type: 'oauth', accessToken: c.accessToken, refreshToken: c.refreshToken, expiresAt: c.expiresAt, refreshTokenExpiresAt: c.refreshTokenExpiresAt }, (o) => refreshAccessToken(c.refreshToken, undefined, routing, o), { force: true })
      .then((t) => t ?? Promise.reject(new Error('token not renewed'))),
  });
  creds = identified.creds;
  const profile = identified.profile;
  const profileOk = profile && !profile.error;

  if (!canUpsertOAuthAccount(profile, userNamed)) {
    // The profile error quotes the upstream's response body: one plain line.
    const why = `Could not identify OAuth account — ${profile?.error ? sanitizeText(profile.error) : 'profile unavailable'}`;
    // --name is the documented way past a profile the proxy could not read, but
    // it is not a way past a token the upstream refused: suggesting it there
    // would be pointing at the one door this no longer opens.
    const advice = isTokenRejection(profile)
      ? 'The upstream rejected this token and it could not be refreshed. Run `teamclaude login` to get a fresh one.'
      : 'Retry with valid credentials, or pass --name to add the account without profile detection.';
    // The TUI shows one line per event, so the advice rides along in the message.
    if (!fatal) throw new Error(`${why}. ${advice}`);
    console.error(why);
    console.error(advice);
    process.exit(1);
  }

  if (!profileOk) {
    console.error(`Warning: importing named account without profile detection — ${profile?.error ? sanitizeText(profile.error) : 'profile unavailable'}`);
  }
  if (!name && profile?.email) {
    name = profile.email;
    const tier = profile.hasClaudeMax ? 'Max' : profile.hasClaudePro ? 'Pro' : null;
    if (tier) console.log(`Detected Claude ${tier} account: ${profile.email}`);
  }
  // The login or import that produced `creds` ran between the caller's config
  // load and this save — a browser flow can take minutes — and a running server
  // may have rotated another account's refresh token on disk meanwhile. Saving
  // a copy loaded before that would put the dead token back, and the account
  // would fail on its next restart. So the whole upsert runs against a fresh
  // read of the file: only this account's row (and, in the multi-org case, the
  // display name of its namesakes) changes; every other row stays as it is on
  // disk.
  /** @type {{ action: 'updated' | 'added', name: string }} */
  let outcome = { action: 'added', name: name || '' };
  /** @type {Record<string, any>|null} */
  let signedIn = null;
  const config = await atomicConfigUpdate(config => {
    if (!name) {
      const n = config.accounts.filter(a => a.name.startsWith('account-')).length + 1;
      name = `account-${n}`;
    }

    const account = {
      name,
      type: 'oauth',
      source,
      ...oauthIdentityFields(profile),
      organizationType: profile?.organizationType || null,
      rateLimitTier: profile?.rateLimitTier || creds.rateLimitTier || null,
      seatTier: profile?.seatTier || null,
      hasClaudeMax: profile?.hasClaudeMax ?? null,
      hasClaudePro: profile?.hasClaudePro ?? null,
      accessToken: creds.accessToken,
      refreshToken: creds.refreshToken,
      expiresAt: creds.expiresAt,
      // Key absent rather than null when --routing was not passed: on a
      // re-login updateAccountEntry spreads incoming over prev, so the routing
      // the entry already had survives instead of being silently cleared.
      ...(routing && storeRouting ? { routing: routingToUrl(routing) } : {}),
    };
    // When the refresh token lapses, if these credentials came with it.
    setRefreshTokenExpiry(account, creds.refreshTokenExpiresAt);

    // Deduplicate by account+org identity (same email in a different org is a
    // distinct account), then by name — but only where the name is not standing in
    // for a different account+org, which is exactly the multi-org case below.
    const idx = findUpsertTarget(config.accounts, account);

    if (idx >= 0) {
      // Same account+org: refresh credentials and org info, but keep the existing
      // display name, entry id, and any disk-only fields (e.g. importFrom).
      const prev = config.accounts[idx];
      config.accounts[idx] = updateAccountEntry(prev, account);
      // A sign-in or an import is a new refresh token: the date the row held
      // was about the old one, so it is replaced by the one these credentials
      // came with (the login response, the credential file), or dropped.
      setRefreshTokenExpiry(config.accounts[idx], creds.refreshTokenExpiresAt);
      // Likewise its sign-in time: now for a login, kept for the very token
      // it is about, else unknown (signInTimeFor, Flow d74d1873).
      setSignedInAt(config.accounts[idx], signInTimeFor(source, prev, creds, Date.now()));
      outcome = { action: 'updated', name: prev.name };
      if (storeRouting && !routing) delete config.accounts[idx].routing; // --routing none
      console.log(`Updated account "${prev.name}"`);
      if (!storeRouting) noteUnusedRouting(prev, routing);
    } else {
      // New org for this person: if another entry shares the accountUuid, the bare
      // email name would collide — disambiguate both with " (org)".
      if (!userNamed && account.accountUuid) {
        const collisions = config.accounts.filter(
          a => a.accountUuid === account.accountUuid && !sameIdentity(a, account)
        );
        if (collisions.length > 0) {
          for (const c of collisions) {
            if (!c.name.includes(' (')) c.name = `${c.name} (${orgLabel(c)})`;
          }
          account.name = `${name} (${orgLabel(account)})`;
        }
      }
      setSignedInAt(account, signInTimeFor(source, null, creds, Date.now()));
      config.accounts.push(account);
      outcome = { action: 'added', name: account.name };
      console.log(`Added account "${account.name}"`);
    }
    signedIn = config.accounts[idx >= 0 ? idx : config.accounts.length - 1];
  });
  console.log(`Saved to ${getConfigPath()}`);
  // Before the server is told: its reload pass would otherwise read a tombstone
  // for an account that was just signed in again and remove it.
  if (signedIn) await recordSignInWithCallback(signedIn);
  if (notify) await notifyRunningServer(config);
  return outcome;
}

// ── config sync helpers ─────────────────────────────────────

/**
 * Find the config entry a running account came from, by entry id only; -1 when
 * no row carries its id.
 *
 * There is deliberately no identity fallback (mirroring syncRefreshedTokens).
 * sameIdentity is not one-to-one: it compares organization only when BOTH
 * records carry one and falls back to the name otherwise, so for one person
 * holding accounts in two organizations — the case the identity module exists
 * for — both rows match and the first one wins. Resolving a token write that way
 * records one account's refresh-token family against another account's row
 * (#203), and on a fleet holding other people's accounts that is a credential
 * crossing. A -1 means the write is skipped: an account the file no longer
 * describes has no row of its own, and any row picked for it would be another
 * account's.
 *
 * The id is exact and survives the refresh that rewrites the credential. A file
 * written before the field existed gets its ids persisted at startup
 * (loadConfigWithIdsOnDisk), so the in-memory ids are the on-disk ids.
 */
function findConfigAccount(diskConfig, account) {
  if (!account?.id) return -1;
  return diskConfig.accounts.findIndex(a => a?.id === account.id);
}

/**
 * The config, with any entry id the file lacked written to it first, so the ids
 * in the copy handed out are the ids on disk; a first run creates the file.
 *
 * Every later token write pairs its row by id and re-reads the file to do it. A
 * config written before the field existed has ids in memory only, and the
 * re-read would mint a second, different set — nothing would pair until the
 * next start, and refreshed tokens would never reach disk. A file that already
 * carries a complete, unique set is not written, and its read takes no lock.
 *
 * Through loadConfigEnsuringIds, which writes missing ids under the config lock
 * and hands out the read it wrote. This used to save the copy loaded first,
 * read outside the lock, over the whole file, and whatever another writer had
 * saved since that read was lost: a refresh token the running server had
 * rotated went back to its old, dead value.
 */
async function loadConfigWithIdsOnDisk() {
  // null when there is no file: the one created then has no accounts, so no
  // id to write.
  return (await loadConfigEnsuringIds()) ?? await loadOrCreateConfig();
}

// ── helpers ─────────────────────────────────────────────────

// Is `url` a /tc-acct/<name> account pin aimed at OUR proxy? Parsed rather than
// prefix-matched so every local spelling counts (localhost, 127.0.0.1, [::1]),
// while a pin URL for a different host/port is not ours to honour.
function isLocalAccountPin(url, port, selfHost = '127.0.0.1') {
  if (!url) return false;
  let u;
  try { u = new URL(url); } catch { return false; }
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === selfHost;
  // An omitted port means the scheme default, which still matches a proxy that
  // happens to run on 80/443.
  const urlPort = u.port || (u.protocol === 'https:' ? '443' : '80');
  return isLocal && urlPort === String(port) && u.pathname.startsWith('/tc-acct/');
}

function argValue(flag) {
  const i = args.indexOf(flag);
  return (i >= 0 && args[i + 1]) ? args[i + 1] : null;
}

/**
 * Apply a settings change to the config as it is on disk now, and save it.
 *
 * The change runs inside atomicConfigUpdate, on a fresh read taken under the
 * config lock. A command that changed the copy it loaded at its start and saved
 * that replaced the whole file with it, and a refresh token the running server
 * had rotated in between went back to its old, dead value: the account failed
 * with invalid_grant at the next restart (#675, #691).
 *
 * A refused change exits with its message. The updater throwing is what leaves
 * the file unwritten, and the lock is released before the exit; so `change`
 * must throw a ConfigOpError rather than exit itself.
 * @template T
 * @param {(disk: any) => T} change
 * @returns {Promise<{ config: any, result: T }>} the config as written, and what `change` returned
 */
async function updateConfigOrExit(change) {
  /** @type {any} */
  let result;
  try {
    const config = await atomicConfigUpdate((/** @type {any} */ disk) => { result = change(disk); });
    return { config, result };
  } catch (err) {
    if (!(err instanceof ConfigOpError)) throw err;
    console.error(err.message);
    process.exit(1);
  }
}

// Keep the terminal title in sync with the active account (e.g. "teamclaude 2/4
// work") so a backgrounded or tabbed `teamclaude server` is glanceable. TTY-only
// — never emit escapes into a pipe, a `--log-to` redirect, or a systemd journal;
// opt out entirely with TEAMCLAUDE_NO_TITLE. Polls (rather than hooking every
// currentIndex mutation) and writes only when the title actually changes.
// Returns an idempotent stop() that restores the shell's previous title.
function startTerminalTitleUpdater(accountManager) {
  const out = process.stdout;
  if (!out.isTTY || envVar('NO_TITLE')) return () => {};

  let last = null;
  const render = () => {
    const total = accountManager.accounts.length;
    const index = Math.min(accountManager.currentIndex || 0, Math.max(0, total - 1));
    const name = accountManager.accounts[index]?.name || null;
    const title = formatTerminalTitle({ index, total, name });
    if (title !== last) { last = title; out.write(titleSequence(title)); }
  };

  out.write(TITLE_STACK_PUSH); // save whatever title the shell had
  render();
  const timer = setInterval(render, 2000);
  timer.unref?.();

  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    try { out.write(TITLE_STACK_POP); } catch { /* terminal gone */ }
  };
  process.on('exit', stop); // backstop for exits that bypass shutdown()
  return stop;
}

// Best-effort: tell a running server (if any) to re-sync accounts from config so
// CLI changes take effect without a restart. A closed local port refuses the
// connection immediately, so this is a no-op (and near-instant) when nothing is
// running. Reload picks up new and removed accounts, credential, priority, and
// enable/disable changes, plus eventLogging and blockedModels edits.
async function notifyRunningServer(config) {
  const port = config?.proxy?.port;
  if (!port) return;
  try {
    const res = await fetch(`${(await selfBaseUrl(config))}/teamclaude/reload`, {
      method: 'POST',
      headers: { 'x-api-key': config.proxy?.apiKey || '' },
    });
    if (res.ok) {
      const data = await res.json().catch(() => ({}));
      /** @type {string[]} */
      const parts = [];
      if (data.added) parts.push(`+${data.added} new account`);
      if (data.removed) parts.push(`-${data.removed} removed account`);
      console.log(`Reloaded running server${parts.length ? ` (${parts.join(', ')})` : ''}.`);
    }
  } catch { /* no server running — nothing to notify */ }
}

// Quick liveness probe: is something listening on the local proxy port?
// A successful TCP connect is enough (the proxy is local). Times out fast so a
// down proxy doesn't add noticeable latency to `claude` launches via the alias.
/**
 * Where a client command on this machine reaches the proxy this config describes (security scan 12-11 F13).
 * @param {any} config
 * @returns {Promise<string>}
 */
async function selfDialHost(config) {
  let host;
  try {
    host = await resolveClientDialHost(envVar('HOST') || config?.proxy?.host || '127.0.0.1');
  } catch (err) {
    // Fail closed: a host that cannot be named as a number gets no key.
    console.error(`[TeamClaude] ${/** @type {Error} */ (err).message}`);
    process.exit(1);
  }
  refuseForeignListener(host, Number(config?.proxy?.port));
  return host;
}

/**
 * Exit when another local account holds host:port (security scan 12-11 F23). Every client command sends the proxy
 * key there, and base-URL mode sends Claude Code's own login, in plain HTTP; while the proxy is down any local account
 * can listen on its port. Linux names each listening socket's owner (/proc/net/tcp): a listener of this user or root
 * passes, anyone else's is refused. Where nothing listens, nothing is sent and the command says the proxy is down;
 * after a connect that found a listener (`connected`), not finding one is a socket that came and went, and is refused.
 *
 * Defense in depth, not authentication (xreview PR 160 r1): it reads who listens at one moment, not who holds the
 * connection a request then makes. It refuses an account that already holds the port; one that takes it between this
 * check and the request is not caught, and nothing here governs the connections Claude Code itself opens later in
 * base-URL mode (docs/configuration.md says so). Ownership is not identity either: a root listener passes whatever it
 * is, and a proxy run under a service account of its own is refused for every other user. A proxy on another machine
 * is not judged; platforms that do not list owners keep the address alone.
 * @param {string} host  numeric, as selfDialHost gives it
 * @param {number} port
 * @param {{ connected?: boolean }} [opts]
 */
function refuseForeignListener(host, port, { connected = false } = {}) {
  if (!Number.isInteger(port) || typeof process.getuid !== 'function' || !canTellLoopbackPeer()) return;
  // A proxy on another machine: no socket here can take the connection, and the network between is the operator's.
  if (!isLocalAddress(addressKey(host) || '')) return;
  const { verdict, others } = judgeListeners(listenerUids(host, port), process.getuid(), { connected });
  if (verdict === 'ok') return;
  const where = `${urlHost(host)}:${port}`;
  if (verdict === 'other') {
    console.error(`[TeamClaude] ${where} is held by another local account (uid ${others.join(', ')}), not this proxy: nothing is sent there.`);
    console.error('The proxy key and Claude Code\'s login would go to it in plain HTTP. Stop that listener, or move proxy.port.');
  } else {
    console.error(`[TeamClaude] Could not tell who listens on ${where} (the socket table could not be read or the listener came and went): nothing is sent there. Try again.`);
  }
  process.exit(1);
}

/**
 * The proxy key a MITM account pin carries in its URL: config.proxy.apiKey, or '' where the proxy admits the pin
 * without it (claude-env.js pinNeedsKey, security scan 12-11 F27).
 * @param {any} config
 * @param {string} host  numeric, as selfDialHost gives it
 * @param {unknown} port
 * @returns {string}
 */
function pinKey(config, host, port) {
  const key = config?.proxy?.apiKey || '';
  if (!key) return '';
  const p = Number(port);
  const me = typeof process.getuid === 'function' ? process.getuid() : null;
  const uids = me !== null && canTellLoopbackPeer() && Number.isInteger(p) ? listenerUids(host, p) : null;
  return pinNeedsKey({ host, trustLoopback: config?.proxy?.trustLoopback, uids, me }) ? key : '';
}

/**
 * Base URL a client command on this machine uses for the proxy's own routes; the x-api-key rides on these requests.
 * @param {any} config
 * @returns {Promise<string>}
 */
async function selfBaseUrl(config) {
  return `http://${urlHost(await selfDialHost(config))}:${config?.proxy?.port}`;
}

/**
 * @param {number} port
 * @param {string} [host] where to probe: (await selfDialHost(config)), never a bare 127.0.0.1 the proxy may not hold
 * @param {number} [timeout]
 */
function isProxyUp(port, host = '127.0.0.1', timeout = 600) {
  return new Promise(resolve => {
    const socket = net.connect({ host, port });
    const done = up => { socket.destroy(); resolve(up); };
    socket.setTimeout(timeout);
    // Something listens: another account's is refused (F23). Narrows the time between selfDialHost's check and the
    // command's request; it does not close it.
    socket.once('connect', () => { socket.destroy(); refuseForeignListener(host, port, { connected: true }); resolve(true); });
    socket.once('timeout', () => done(false));
    socket.once('error', () => resolve(false));
  });
}

function handleServerListenError(err, port) {
  if (err.code === 'EADDRINUSE') {
    console.error(`[TeamClaude] Port ${port} is already in use.`);
    console.error('Another TeamClaude proxy may already be running.');
    console.error('Check the existing server with: teamclaude status');
    console.error(`Find the listener with: lsof -nP -iTCP:${port} -sTCP:LISTEN`);
  } else if (err.code === 'EACCES') {
    console.error(`[TeamClaude] Permission denied while listening on port ${port}.`);
    console.error('Choose a non-privileged port in the TeamClaude config.');
  } else {
    console.error(`[TeamClaude] Failed to listen on port ${port}: ${err.message}`);
  }
  process.exit(1);
}
