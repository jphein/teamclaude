# Upstream sync triage, 2026-12-15

Fork jphein/teamclaude against KarpelesLab/teamclaude `upstream/master` (233e3fe, v1.1.34-12-g233e3fe).
Fork `origin/master` 115e08e. Merge base still d50ca5c (v1.1.26, synced 2026-10-21 in 7b53e6f): every pick since has been a
cherry-pick. At triage: **191 behind, 619 ahead**: the 87 commits triaged on 2026-11-15 plus 104 new ones.
Raised by realmwatch's CHECK fork-drift; Flow row bdf6b7aa. Owner: the teamclaude lane. Previous: `UPSTREAM-SYNC-2026-11-15.md`.

**Method, as before: cherry-pick split, never a whole merge.** Every upstream commit was trial-picked, alone and in order,
onto `origin/master` in an unsynced clone (script and raw output in the lane's `scratch/lane/upstream-sync-20261215/`):
17 applied cleanly, 157 conflicted (many only because an earlier commit was not taken), 17 were empty because the fork
already carries them. `git cherry` finds 18 patch-identical. No test ran in the triage itself; each wave gates its own PR.

| Verdict | Meaning |
|---|---|
| W1 | take next, as one PR: CI bumps and fixes that apply clean |
| W2 | take in grouped PRs, adapted to fork code: security, auth/reauth, robustness |
| W3 | features, polish and test-only commits: decide one by one (adapt, or SKIP with the reason here) |
| HAVE | the fork already has it, or an equivalent |
| SKIP | not used here (Codex, callback.net sync, API-key credit billing, adaptive placement, oxinfer), version bumps, or rejected |

## What happened to the 2026-11-15 waves

- **W1 (21): all taken.** Each is in the fork, patch-identical or cited by its fork commit; they are HAVE below.
- **W2 (28) and W3 (21): none taken.** The W2 wave was due Tue 2026-11-17 and W3 Fri 2026-11-20. Both slipped behind
  the security scan rows (F1-F42, 2026-12-11 to 12-15), and no deferral row recorded it. They carry forward unchanged,
  merged with the new commits into the groups below, each group with its own date and Flow row.

## New since 2026-11-15, security-relevant first

1. `8703af7` + `e487303`: Claude Code's `/v1/privacy-consents/*` and `/v1/pages/*` calls must go out with the CLIENT's own
   credential. The fork's `CLIENT_CREDENTIAL_PATHS` lacks both, so a client's consent check and its consent PUT are sent
   under a pooled seat's token: the wrong account answers, and a PUT can change a fleet seat's consent. First PR (W2a).
2. `2b9a169`: never send a Codex login's tokens or a backend's key to Anthropic (credential confinement in the CLI).
3. `c6601fd`: strip reverse-proxy forwarding headers before upstream (the SSO front proxy adds them).
4. `8d52fb0` (Hardening #18) with the older `b266547`: MITM tunnels to a host the presented leaf does not name.
5. `df61aa9`: re-signing one named account in from the dashboard refuses any other identity (compare fork #47).
6. Reauth robustness: `90b8d90`, `311c21d`, `fa6b673`, `31597e9`, `c58ec93` (a dead or rejected seat is held, not retried).

## Next waves

Each PR: the fork's gate (CI, the full suite on serialhub or gpu0, lint/typecheck/strict ratchet), one perturbation red,
gitleaks, xreview, the lead's stamp; deployed with `scripts/vm-restart-idle.sh --drain`. Every pick keeps the load-bearing
fork pieces: dns-cache.js, graceful drain (relay.drain), expiryRouting 1.2, warm stagger v2, guarded removal on every
surface, near-limit bucket lines, the Settings coverage test, MITM-by-default with the fork's CA handling, and the
security-scan fixes F1-F42 (PRs 136-175). Owner of every row: the teamclaude lane.

- **W1** (due Thu 12-17), one PR: `7f62a8e` `f69310e` `38980ec` `844a65e` `7a36ad6` `87685ca` `b112da5` `ac748db`
  `9f4bf95` `08dc4e6` `123967c`.
- **W2a client credentials** (due Tue 12-15): `8703af7`, `e487303`
- **W2b OAuth and reauth** (due Fri 12-18): `38fa86d`, `e5f9eb5`, `471b4f4`, `c17f0e7`, `fb40aed`, `90b8d90`, `c58ec93`, `31597e9`, `311c21d`; plus `9563ecc` and `3ff61c2` from W2h, taken first because the picks above are written against them (Sen 12-15 08:47). Moved out (PR 179): `fa6b673` to W2f, after `186ba30` it is written against; `df61aa9` SKIP (see its row)
- **W2c hold, drain and failover** (due Mon 12-21): `1a36775`, `143b514`, `96e1255`, `a4d02eb`, `ff1f490`, `3254a28`
- **W2d bounds and Hardening** (due Tue 12-22): `607ecd2`, `f3e6742`, `76293c2`, `f20abf7`, `b0ee7ba`, `bddaaab`, `1d0cabc`, `f7ef17a`, `905fa4f`
- **W2e MITM leaf naming** (due Tue 12-22): `b266547`, `8d52fb0`
- **W2f control plane, client keys, credential confinement** (due Wed 12-23): `19a8fb9`, `186ba30`, `5040639`, `80719eb`, `f3babcc`, `f17ea4f`, `2b9a169`, `c6601fd`, then `fa6b673` (from W2b; needs `186ba30`). One PR (PR 180). Deviation: `5040639` relays the control-plane calls on the client's credential only when the client sent its own Bearer; serialhub, gpu0 and gpu1 have no login, so their calls keep a pooled seat (see its row)
- **W2g quota, family buckets, resets** (due Wed 12-23): `62b4980`, `ac2a42f`, `9b546ec`, `76ec879`, `7386a9b`. Moved to W3 (W2g PR): `73d3e14`, which is written against `9aec4b1`'s Fable-reset count, and `d230e1d`, which is written against `5d95d42` (it adds `src/reset-actions.js`) and `a02ce29`
- **W2h probe** (due Wed 12-23): none left; `9563ecc` and `3ff61c2` moved to W2b (PR 179)
- **W2i config writers and removal** (due Wed 12-23): `ff5d2c4`, `e73b898`, `51eeb84`, `6b21b3c`
- **W3** (72, due Wed 12-30): decided 2026-12-15, see "W3 decisions" at the end: 22 ADAPT, 54 SKIP. `a24dadc` (per-key weekly limit) was
  asked about and answered no (Sen 2026-12-15 21:48).

## Per commit (upstream order)

"Since" is the triage that first saw the commit. "Trial" is today's lone pick onto 115e08e.

| Verdict | Count |
|---|---|
| W1 | 11 |
| W2 | 51 |
| W3 | 72 |
| HAVE | 25 |
| SKIP | 32 |

| Upstream | Since | Trial | Verdict | Why |
|---|---|---|---|---|
| `90fa5cb` test(quota): pin the clock in the banked-reset probe tests (#605) | 11-15 | CONFLICT | HAVE | fork #35 already pinned the banked-reset test clock (different fix) |
| `6820487` chore(ci): bump cachix/install-nix-action from 31.11.2 to 31.11.3 (#590) | 11-15 | EMPTY | HAVE | taken 2026-11-15 (W1), fork 4855847 |
| `2d9b975` chore(ci): bump docker/login-action from 4.6.0 to 4.7.0 (#591) | 11-15 | CONFLICT | HAVE | taken 2026-11-15 (W1), fork 01c8fcd |
| `61aeca4` fix(reload): unchanged tokens no longer revive an access-token-only account in error (#616) | 11-15 | EMPTY | HAVE | taken 2026-11-15 (W1), fork 683c1b9 |
| `5831c18` fix(routing): keep the session-reset switch inside the requesting provider (#604) | 11-15 | CONFLICT | W3 | session-reset switch stays in its provider; fork serves one provider |
| `d62e052` fix: serialise breaking a stale config lock (#607) | 11-15 | EMPTY | HAVE | taken 2026-11-15 (W1), fork 94bf631 |
| `1a36775` fix(hold): a held request retries accounts that recovered after it failed over (#603) | 11-15 | CLEAN | W2 | held request retries recovered accounts; breaks 9 fork hold tests, adapt to the fork's hold |
| `ceb60d3` fix(status): a Codex account's adaptive row names its own window, not opus+ (#598) | 11-15 | EMPTY | HAVE | taken 2026-11-15 (W1), fork beef207 |
| `3be19b4` feat(429): mark the all-exhausted refusal with error_code pool_exhausted and its reset time (#597) | 11-15 | CONFLICT | HAVE | taken 2026-11-15 (W1), fork 4517532 |
| `80719eb` fix(server): request ids are unique across the base and MITM listeners (#596) | 11-15 | CONFLICT | W2 | request ids unique across base and MITM listeners (server.js conflict) |
| `d61651e` fix(quota): read z.ai CREDIT_LIMIT windows from their credits (#624) | 11-15 | EMPTY | HAVE | taken 2026-11-15 (W1), fork c7bb14a |
| `2730239` fix(server): the unrenewed answer's Retry-After is the token endpoint's, not a fixed 30 s (#623) | 11-15 | CLEAN | SKIP | unrenewed 503 Retry-After = LONGEST refresh hold (xreview: one hour-held seat parks clients an hour while another could renew); fork keeps 30 s |
| `1a140b5` fix(callback): an unacceptable CALLBACK_API_BASE is refused, not replaced by callback.net (#625) | 11-15 | CONFLICT | HAVE | taken 2026-11-15 (W1), fork f9bc48a |
| `5485f3d` Find native claude for keep-warm when the service PATH lacks it (#592) | 11-15 | CONFLICT | W3 | keep-warm finds native claude; fork warmer rewritten (#59/#61/#64), adapt |
| `8e74b30` feat(dashboard): group account cards by provider (#579) | 11-15 | CONFLICT | SKIP | dashboard groups cards by provider; fork dashboard is custom and single-provider |
| `186ba30` fix(server): send scope 403s on Claude Code's own calls with the client credential (#584) | 11-15 | CONFLICT | W2 | scope 403s on Claude Code's own calls answered with the client credential |
| `9563ecc` feat(probe): probeDisabledAccounts keeps disabled accounts' quota fresh (#612) | 11-15 | CLEAN | W2 | probeDisabledAccounts; needs a src/settings.js FIELDS entry (fork's Settings coverage test) |
| `d206ad8` feat(quota): state the pool's headroom to the client until the last account (#617) | 11-15 | CONFLICT | W3 | pool headroom stated to the client |
| `16ff4cd` feat(server): CLIProxyAPI-compatible usage API for usage dashboards (off by default) (#594) | 11-15 | CONFLICT | SKIP | CLIProxyAPI-compatible usage API, off by default, no consumer here |
| `5237028` fix(max-spend): hold a spend-capped account to its included quota (#595) | 11-15 | EMPTY | HAVE | taken 2026-11-15 (W1), fork 6fd8b65 |
| `19a8fb9` feat(auth): client keys scoped to inference cannot reach control routes (#599) | 11-15 | CONFLICT | W2 | SECURITY: inference-scoped client keys cannot reach control routes; map onto fork client keys (fable.allow) |
| `c17f0e7` feat(server): name an identity-verification hold instead of a credential refusal (#619) | 11-15 | CONFLICT | W2 | identity-verification hold named |
| `18a847f` fix(billing): fail over when an account has no API credit (#626) | 11-15 | CONFLICT | SKIP | API-key billing failover; fleet is OAuth seats only |
| `73c1316` feat(quota): store a bounded quota series and forecast when the fleet runs out (#550) (#578) | 11-15 | CONFLICT | W3 | bounded quota series + forecast; candidate feed for CHECK pool-quota |
| `62b4980` fix(quota): record when a Claude subscription meters no 5-hour window (Ultra) (#622) | 11-15 | CONFLICT | W2 | subscription with no 5-hour window (Ultra); compare fork #62 windowStart fix |
| `40b2c75` feat(routing): opt-in adaptiveDistribution.scoring "pressure" for adaptive placement (#577) | 11-15 | CONFLICT | SKIP | adaptive pressure scoring; fork routes by expiryRouting, distributeSessions off |
| `ef77a3c` fix(tui): name why an account is in error, with the status line under its row (#614) | 11-15 | CONFLICT | W3 | TUI names why an account is in error |
| `3ff61c2` feat(probe): re-read the OAuth profile and report a plan that lapses (#610) | 11-15 | CONFLICT | W2 | re-read OAuth profile, report a lapsed plan (needs 9563ecc) |
| `96e1255` feat(server): drain refuses new requests while in-flight ones finish (#601) | 11-15 | CONFLICT | W2 | drain refuses new requests while in-flight finish; closes DEFERRALS-11-07 "drain in-flight on SIGTERM" |
| `f3babcc` feat(server): correlate a request by its x-request-id and count its upstream attempts (#600) | 11-15 | CONFLICT | W2 | x-request-id correlation + upstream attempt count |
| `471b4f4` fix(entitlement): a repeated OAuth entitlement denial waits longer and stays in status (#613) | 11-15 | CONFLICT | W2 | repeated OAuth entitlement denial waits longer (fork has the MITM entitlement path) |
| `19b871d` Bump to 1.1.27 (#627) | 11-15 | CONFLICT | SKIP | version bump; fork versions itself |
| `be15033` fix(tui): the ⊘ tag names the spent weekly, not a family (#637) | 11-15 | EMPTY | HAVE | taken 2026-11-15 (W1), fork ac43bdb |
| `2571d0b` fix(logs): name the quota bucket that fired in the near-quota lines (#639) | 11-15 | CONFLICT | HAVE | fork #65 near-quota lines already name the tripped bucket |
| `5988d9b` fix(sx): an unacceptable SX_API_BASE is refused, not replaced by api.sx.org (#632) | 11-15 | EMPTY | HAVE | taken 2026-11-15 (W1), fork cad83a4 |
| `5040639` fix(server): keep client control-plane calls out of account rotation (#635) | 11-15 | CONFLICT | W2 | client control-plane calls kept out of account rotation; fork (PR 180): relayed only with the client's own Bearer, since the lane hosts have no login and a pooled seat answers their bootstrap today |
| `6ee695b` fix(service): wait for launchd to release the old agent before loading the new one (#630) | 11-15 | EMPTY | HAVE | taken 2026-11-15 (W1), fork 72ae968 |
| `3a5bb67` feat(quota): show an API-key account's prepaid credit, from the Admin API cost report or a local estimate (#649) | 11-15 | CONFLICT | SKIP | API-key prepaid credit display |
| `5c64bd9` feat(routing): a pin may list API-key accounts and move along it on a billing refusal (#645) | 11-15 | CONFLICT | SKIP | pins over API-key accounts |
| `461b204` fix(reload): deleting accounts[].priority returns the running account to 0 (#650) | 11-15 | EMPTY | HAVE | taken 2026-11-15 (W1), fork 3a7653d |
| `6d055f9` feat(routing): opt-in preferSoonestWeeklyReset for earliest-deadline-first rotation (#636) | 11-15 | CONFLICT | HAVE | fork expiryRouting.rank "soonest" (#54) is the same idea |
| `157b7f4` feat(codex): fail over when a ChatGPT plan does not serve the model (#633) | 11-15 | CONFLICT | SKIP | Codex/ChatGPT failover; no Codex accounts |
| `caa967a` feat(routing): cordon an account — no new conversations go to it, the ones on it stay (#647) | 11-15 | CONFLICT | W3 | cordon an account (ops feature) |
| `21dc23c` feat(activity): end each request line with the response's cache figures (#653) | 11-15 | CONFLICT | W3 | activity line cache figures |
| `e5f9eb5` feat(status): keep the token endpoint's reason and the last good refresh beside refresh_rejected (#651) | 11-15 | CONFLICT | W2 | keep the token endpoint's reason + last good refresh (reauth diagnostics) |
| `143b514` fix(logs): the hold lines say when a spent window outlasts the hold (#652) | 11-15 | CLEAN | W2 | hold lines say when a spent window outlasts the hold; breaks 4 fork hold tests, take with 1a36775 |
| `ff6cae4` fix(logs): the advisor degrade line says how the degraded walk ended (#654) | 11-15 | EMPTY | HAVE | taken 2026-11-15 (W1), fork 9367b89 |
| `e6b6f6e` fix(routing): an advisor family cap holds on every selection path (#655) | 11-15 | CONFLICT | W3 | advisor family cap on every selection path |
| `e04365e` feat(adaptive): pressureFiveHour scales a placement by its 5-hour room (#656) | 11-15 | CONFLICT | SKIP | adaptive pressureFiveHour (adaptive placement unused) |
| `7a3e1f0` feat(adaptive): fiveHourSoftMargin keeps new sessions off an account near its 5-hour cap (#657) | 11-15 | CONFLICT | SKIP | adaptive fiveHourSoftMargin (fork staggers windows instead, #61/#64) |
| `5a15f4b` feat(routing): teamclaude release unpins the conversations on one account (#658) | 11-15 | CONFLICT | W3 | teamclaude release unpins one account's conversations |
| `7e9549f` docs(routing): a switch is a certain cache miss only across organizations (#659) | 11-15 | EMPTY | HAVE | taken 2026-11-15 (W1), fork 6ed8feb |
| `f3c6036` Bump to 1.1.28 (#660) | 11-15 | CONFLICT | SKIP | version bump |
| `f17ea4f` fix(server): relay WebFetch preflight to the primary upstream (#661) | 11-15 | CONFLICT | W2 | WebFetch preflight relayed to the primary upstream |
| `d25032f` feat(server): proxy.controlPlane can route Claude Code's control-plane calls through the pool (#663) | 11-15 | CONFLICT | W3 | proxy.controlPlane through the pool (opt-in) |
| `f8e16d5` docs(routing): how much a family model's spend moves the shared weekly (#662) (#669) | 11-15 | CLEAN | HAVE | taken 2026-11-15 (W1), fork 9524c12 |
| `9aec4b1` feat(tui): mark a blocked bucket on its bar; count Fable resets apart (#667) | 11-15 | CONFLICT | W3 | TUI blocked-bucket mark |
| `d76cb03` feat(routing): preserve manual account selection (#668) | 11-15 | CONFLICT | W3 | preserve manual account selection |
| `cbffc30` feat(usage): opt-in usage history per consumer, model and account in local SQLite (#665) | 11-15 | CONFLICT | SKIP | opt-in SQLite usage history; no consumer, new dependency surface |
| `28b2c0d` chore(ci): bump docker/login-action from 4.7.0 to 4.8.0 (#666) | 11-15 | EMPTY | HAVE | taken 2026-11-15 (W1), fork de84312 |
| `acaa750` Bump to 1.1.29 (#670) | 11-15 | CONFLICT | SKIP | version bump |
| `9bbfef9` fix(routing): a switch to an outranked account is reported as not taking effect under distributeSessions (#671) | 11-15 | CONFLICT | W3 | switch to an outranked account reported as not taking effect |
| `ec8c975` feat(activity): name the upstream error type on non-2xx request lines (#672) | 11-15 | CONFLICT | W3 | upstream error type on non-2xx lines |
| `fb40aed` fix: preserve client credentials for trusted-device enrollment (#673) | 11-15 | CONFLICT | W2 | client credentials kept for trusted-device enrollment |
| `43c07f7` switchOnSessionReset: option to keep traffic on a healthy account when another's 5h window resets (#686) (#687) | 11-15 | CONFLICT | W3 | switchOnSessionReset keeps traffic on a healthy account |
| `7d3afd8` fix(accounts): work in flight during a removal stays on the account it started on (#679) | 11-15 | EMPTY | HAVE | taken 2026-11-15 (W1), fork 732a3e7 |
| `6b21b3c` test: keep an exported TEAMROUTER_* variable from steering npm test into a real config (#680) | 11-15 | CONFLICT | W2 | exported TEAMROUTER_* cannot steer npm test into a real config (package.json conflict) |
| `5ae0c6d` fix(accounts): a removal renumbers each provider's cursor (#688) | 11-15 | EMPTY | HAVE | taken 2026-11-15 (W1), fork d04d590 |
| `7a5805d` Hardening #4: fix(routing): the session-reset switch keeps the operator's manual choice (#682) | 11-15 | CONFLICT | W3 | Hardening #4: session-reset switch keeps the manual choice |
| `bddaaab` Hardening #6: fix(routing): the soonest-reset fallback and the warmer respect account cooldowns (#684) | 11-15 | CONFLICT | W2 | Hardening #6: soonest-reset fallback and warmer respect cooldowns (fork warmer, adapt) |
| `b0ee7ba` Hardening #1: fix(routing): a pinned request never fails over to a sibling (#678) | 11-15 | CONFLICT | W2 | Hardening #1: a pinned request never fails over to a sibling |
| `1d0cabc` Hardening #16: fix(storm): stormRamp values the ramp cannot pace fall back to their defaults (#703) | 11-15 | CONFLICT | W2 | Hardening #16: unpaceable stormRamp values fall back to defaults |
| `f20abf7` Hardening #5: fix(server): "every account refused" and "could not be renewed" count the accounts in play (#683) | 11-15 | CONFLICT | W2 | Hardening #5: refusal messages count the accounts in play |
| `f3e6742` Hardening #8: fix: upstream numbers are bounded (rate-limit limit, token-endpoint Retry-After, spend exponent) (#689) | 11-15 | CONFLICT | W2 | Hardening #8: upstream numbers bounded |
| `f7ef17a` Hardening #12: fix(accounts, sync): a token write carries only what it has (#699) | 11-15 | CONFLICT | W2 | Hardening #12: a token write carries only what it has |
| `b266547` fix(mitm): tunnel a host the presented leaf does not name (#698) | 11-15 | CONFLICT | W2 | MITM tunnels a host the presented leaf does not name; compare fork #50 SAN checkHost |
| `3019975` Hardening #9: docs: docs and comments say what the code does (#695) | 11-15 | CONFLICT | W3 | Hardening #9: docs match code |
| `ff5d2c4` fix(cli): config-changing commands update a fresh read under the config lock (#675, #691) (#704) | 11-15 | CONFLICT | W2 | config-changing CLI commands update a fresh read under the lock |
| `905fa4f` Hardening #15: fix(server): relays drop the headers the code says they drop (#700) | 11-15 | CONFLICT | W2 | Hardening #15: relays drop the headers they say they drop |
| `38fa86d` Hardening #13: fix(oauth): only the token endpoint's refusal marks a refresh token dead (#701) | 11-15 | CONFLICT | W2 | Hardening #13: only the token endpoint's refusal marks a refresh token dead (fewer false reauth asks) |
| `5d95d42` feat(resets): see and spend banked resets from the TUI (#690) | 11-15 | CONFLICT | W3 | TUI banked resets |
| `acc3537` Hardening #10: fix(sync): a removal stays removed across installs (#697) | 11-15 | EMPTY | HAVE | taken 2026-11-15 (W1), fork 3a0b69a |
| `88ed28d` test(reload): count only this run's requests at the stub upstream (#705) | 11-15 | EMPTY | HAVE | taken 2026-11-15 (W1), fork ceca0aa |
| `607ecd2` Hardening #14: fix(server): bound the upstream answers the proxy held whole (#702) | 11-15 | CONFLICT | W2 | Hardening #14: bound upstream answers held whole (memory) |
| `1ffac30` feat(accounts): show when a refresh token expires, when the provider says (#674) (#706) | 11-15 | CONFLICT | W3 | show refresh-token expiry when the provider says |
| `cddc5ae` feat(routing): per-account endsAt, so an account about to end is drained first (#676) (#707) | 11-15 | CONFLICT | W3 | per-account endsAt drain; compare fork expiryRouting |
| `a02ce29` fix(resets): auto-redeem fires for an account parked at its weekly switch threshold (#685) (#708) | 11-15 | CONFLICT | W3 | auto-redeem banked reset at the weekly switch threshold |
| `c3a709f` feat(accounts): date a Claude sign-in's refresh token 30 days out when the response states none (#674) (#710) | new | CONFLICT | W3 | date a sign-in's refresh token 30 days out when unstated; pairs with 1ffac30 (W3) |
| `632e92d` feat(routing): persist automatic conversation affinity across restarts (#696) | new | CONFLICT | W3 | persist conversation affinity across restarts; compare fork pinKeyFor/conversation.js |
| `48d3d7a` feat(routing): opt-in reclaim window for expiryRouting (#643) (#711) | new | CONFLICT | W3 | opt-in reclaim window for expiryRouting; the fork's expiryRouting 1.2 is load-bearing, compare first |
| `574528c` feat(codex): opt-in limits on auto-redeemed reset credits: minimum days to reset, cohort share cap, per-day cap (#634) | new | CONFLICT | SKIP | Codex reset-credit limits; Codex not used here |
| `7df14f0` feat(routing): compactBeforeSwitch, so a long conversation compacts before its account switches (#709) (#712) | new | CONFLICT | W3 | compactBeforeSwitch: compact a long conversation before its seat switches |
| `e921834` feat(login): login --long-lived, a one-year inference-only token as claude setup-token makes (#664) | new | CONFLICT | W3 | login --long-lived one-year inference-only token; decide against the fork's login/reauth flow |
| `ffc0b45` feat(routing): add subscription credit preference and fallback status (#621) | new | CONFLICT | W3 | subscription credit preference and fallback status |
| `90b8d90` fix(oauth): a kept 400/401/403 holds only the refresh token it answered (#713) | new | CONFLICT | W2 | oauth: a kept 400/401/403 holds only the refresh token it answered (reauth correctness) |
| `76293c2` Hardening #20: fix(server, upstream): the bounded-read follow-ups - a clamped headers timeout, a whole-byte hold limit, and the tests that pin them (#716) | new | CONFLICT | W2 | Hardening #20 bounded-read follow-ups (headers timeout clamp, whole-byte holds); with 607ecd2/f3e6742, against fork F2-F5/F19 bounds |
| `8d52fb0` Hardening #18: fix(mitm): a pinned CONNECT to a host the leaf does not name is decided once, on the accounts it names (#714) | new | CONFLICT | W2 | Hardening #18 MITM: a pinned CONNECT to a host the leaf does not name decided once; with b266547, against fork #50 SAN checkHost |
| `6d7ca5a` Hardening #19: fix(sync): a pending removal is tied to its callback.net session, and pursued for the hour it lasts (#715) | new | CLEAN | SKIP | Hardening #19 callback.net sync removal; callback.net sync not signed in anywhere here |
| `1219f44` Hardening #21: test: a regression the rewritten relay and session tests guard lets the run end, and the storm tests pin pollMs again (#717) | new | CONFLICT | W3 | Hardening #21 test-only: relay/session/storm tests end; take with the wave that brings their code |
| `7f62a8e` ci: give each job a timeout, so a test file that never exits does not hold a runner for six hours (#718) | new | CLEAN | W1 | CI: a timeout per job, so a hung test file does not hold a runner six hours |
| `12625f9` test: the mitm, overage, stream-failover and storm tests wait on events, not on the clock (#719) | new | CONFLICT | W3 | test-only: mitm/overage/stream-failover/storm tests wait on events; take with their code |
| `4c044d3` Bump to 1.1.30 (#720) | new | CONFLICT | SKIP | version bump 1.1.30 |
| `f69310e` chore(ci): bump cachix/install-nix-action from 31.11.3 to 31.11.5 (#728) | new | CLEAN | W1 | CI action bump, SHA-pinned |
| `38980ec` Hardening #32: test: three test files' servers listen where their tests connect, and a failed upstream-timeout test no longer hangs npm test (#740) | new | CLEAN | W1 | Hardening #32 test-only: servers listen where tests connect; applies clean |
| `5c948db` Hardening #27: test: three test files end when what they wait on never settles, and the strand test fails on its own assertion (#727) | new | CONFLICT | W3 | Hardening #27 test-only: test files end when a wait never settles |
| `94e1066` fix(sync): a renewal does not take back the token it renewed away (#739) | new | CONFLICT | SKIP | callback.net sync renewal; not used here |
| `c046e14` Hardening #29: fix(warmer): one clock for the cooldown, a line for every dropped warm-up, an unchanged schedule kept across a reload, and no warm-up for a removed account (#734) | new | CONFLICT | W3 | Hardening #29 warmer: one clock for cooldown; the fork's warm stagger v2 is load-bearing, compare line by line |
| `e73b898` Hardening #22: fix(sync, cli): config writers keep each other's changes (#722) | new | CONFLICT | W2 | Hardening #22 config writers keep each other's changes (sync + cli); with ff5d2c4 (W2), against fork atomicConfigUpdate |
| `11d4a23` fix(codex): a second ChatGPT workspace on the same email is its own account (#741) | new | CLEAN | SKIP | Codex: a second ChatGPT workspace is its own account |
| `22426fd` feat(tui): quotaBarStretch, to keep a lone quota bar in its own column (#729) | new | CONFLICT | W3 | TUI quotaBarStretch |
| `73d3e14` fix(resets): date general and Fable resets apart (#731) | new | CONFLICT | W3 | date general and Fable resets apart; the fork redeems banked resets (auto-redeem ARMED). After `9aec4b1` (W2g PR) |
| `d230e1d` Hardening #23: fix(resets): a banked reset is spent only where it serves (#723) | new | CONFLICT | W3 | Hardening #23 a banked reset is spent only where it serves; auto-redeem is armed here. After `5d95d42` and `a02ce29` (W2g PR) |
| `6f01d07` Hardening #28: fix(routing): a poll's session-reset switch moves only its own provider's cursor (#733) | new | CONFLICT | W3 | Hardening #28 a poll's session-reset switch moves only its provider's cursor; fork serves one provider (with 5831c18) |
| `cf58c63` Hardening #24: fix(routing): the extra-usage preference on every path (#724) | new | CONFLICT | W3 | Hardening #24 extra-usage preference on every path |
| `51eeb84` Hardening #30: fix(server): a request keeps its accounts, pin and hop across an account removal (#737) | new | CONFLICT | W2 | Hardening #30 a request keeps its accounts, pin and hop across a removal; follows 7d3afd8 (taken), against fork guarded removal |
| `296436f` Hardening #25: fix(codex): the reset-credit limits size cohorts over accounts in service, ask before any read, and say when off (#725) | new | CONFLICT | SKIP | Hardening #25 Codex reset-credit limits |
| `2b9a169` fix(cli): never send a Codex login's tokens or a backend's key to Anthropic (#742) | new | CONFLICT | W2 | cli: never send a Codex login's tokens or a backend's key to Anthropic (credential confinement); check the fork's backend/apikey paths |
| `ad508e6` feat(resets): read and spend banked resets over the control API (#735) | new | CONFLICT | W3 | read and spend banked resets over the control API; fork has its own redeem verb |
| `8717484` Hardening #26: fix(oauth, sync): long-lived logins land on their own account and stay removed, and token dates hold (#726) | new | CONFLICT | SKIP | Hardening #26 long-lived logins in callback.net sync; sync not used (re-check if e921834 is taken) |
| `0399a57` feat(quota): the fleet forecast shares spend by plan size and reports the week ahead (#743) | new | CONFLICT | W3 | fleet forecast shares spend by plan size |
| `ac2a42f` fix(quota): maxUsage 0 is a hard stop in every reading of it (#746) | new | CONFLICT | W2 | maxUsage 0 is a hard stop in every reading (a limit that is not one) |
| `869010e` Advise when a Claude Code session should move to another account (#745) | new | CONFLICT | W3 | advise when a Claude Code session should move account |
| `135af0f` Bump to 1.1.31 (#747) | new | CONFLICT | SKIP | version bump 1.1.31 |
| `844a65e` chore(ci): bump cachix/install-nix-action from 31.11.5 to 32.0.0 (#759) | new | CONFLICT | W1 | CI action bump (after f69310e; conflicts only on the earlier bump) |
| `7a36ad6` fix(quota): an advisor's family cap is not read from a window that has reset (#754) | new | CLEAN | W1 | an advisor's family cap is not read from a reset window; applies clean |
| `87685ca` refactor(rollover): type Hold as a union of its two kinds (#755) | new | CLEAN | W1 | refactor: type Hold as a union; applies clean |
| `9b546ec` fix(quota): a scoped weekly counts against maxUsage, and an unlisted read keeps it (#751) | new | CONFLICT | W2 | a scoped weekly counts against maxUsage (family buckets, see memory family-weekly-buckets) |
| `fa872b5` fix(routing): keep rollover readings and the load window across restarts (#749) | new | CONFLICT | W3 | keep rollover readings and load window across restarts |
| `a2160c1` perf(routing): compile each route glob once (#768) | new | CONFLICT | W3 | perf: compile each route glob once |
| `b112da5` fix(sessions): a conversation idle past the hour is forgotten by its own next request (#769) | new | CLEAN | W1 | a conversation idle past the hour is forgotten by its next request; applies clean |
| `c58ec93` fix(routing): a sign-in clears the 429 hold its error replaced (#770) | new | CONFLICT | W2 | a sign-in clears the 429 hold its error replaced (reauth: a re-signed seat stays parked otherwise) |
| `a10aab7` fix(routing): an account that needs usage credits for a model hands the request to another account (#766) | new | CONFLICT | W3 | a seat needing usage credits for a model hands the request on |
| `a24dadc` feat(usage): a weekly spending limit per client key (#750) | new | CONFLICT | W3 | weekly spending limit per client key; JP turned per-seat caps off 11-07, ask before adding limits |
| `56a8881` docs(routing): say what an advisor family cap and a rollover do, as the code does (#771) | new | CONFLICT | W3 | docs: advisor family cap and rollover |
| `ac748db` test(routing): a seeded model checks the routing options, holds, removals and rollovers against the docs (#758) | new | CLEAN | W1 | test: seeded model checks routing options against the docs; applies clean |
| `2f5f43e` feat(pin): a TC_ACCT list of subscriptions keeps a session to them, in order (#772) | new | CONFLICT | W3 | a TC_ACCT list of subscriptions; touches the pin URL changed by F27 (PR 173), adapt |
| `8bee18d` docs(usage): list tools built by others, starting with Runout Bar (#773) | new | CONFLICT | W3 | docs: tools built by others |
| `6491adf` feat(dashboard): add an account by pasted code and spend a banked reset (#765) (#774) | new | CONFLICT | W3 | dashboard: add an account by pasted code, spend a banked reset; fork dashboard differs |
| `8ad6a1b` Bump to 1.1.32 (#778) | new | CONFLICT | SKIP | version bump 1.1.32 |
| `9f4bf95` test(routing): three behaviors no existing test protects (#777) | new | CLEAN | W1 | test: three routing behaviours no test protected; applies clean |
| `cb5ee71` fix(routing): a strict failover hop sets aside an advisor no account can serve (#775) | new | CONFLICT | W3 | strict failover hop sets aside an advisor no account serves |
| `26db64f` test(routing): check invariant citations and let each test run alone (#776) | new | CONFLICT | W3 | test-only: invariant citations, each test runs alone |
| `08dc4e6` chore(ci): bump cachix/install-nix-action from 32.0.0 to 32.1.0 (#793) | new | CONFLICT | W1 | CI action bump (chain after 844a65e) |
| `90e85f1` docs: document proxy request body limit (#790) | new | CONFLICT | W3 | docs: request body limit; the fork has its own proxy.maxBufferedBodyBytes (F19), reconcile the text |
| `8703af7` fix(server): relay /v1/privacy-consents with the client's own credential (#803) | new | CONFLICT | W2 | relay /v1/privacy-consents with the CLIENT's credential: the fork lacks it, so a client's consent check and PUT go out under a pooled seat. First W2 PR |
| `917ea31` test(routing): play the 429 hop with the request's advisor (#779) | new | CONFLICT | W3 | test-only: 429 hop with the request's advisor |
| `a69e39e` test(routing): judge a removal mid-request, a removed account's cursors and a sign-in after refusal (#787) | new | CONFLICT | W3 | test-only: removal mid-request, cursors, sign-in after refusal |
| `dc081ac` test(routing): document even placement's key order and pin five more behaviors (#792) | new | CONFLICT | W3 | test-only: even placement key order |
| `11ab190` feat(usage): a 24h window on /teamclaude/usage (#789) | new | CONFLICT | W3 | 24h window on /teamclaude/usage |
| `c6601fd` fix(proxy): strip reverse-proxy forwarding headers before upstream (#791) | new | CONFLICT | W2 | strip reverse-proxy forwarding headers before upstream (Caddy SSO adds them); compare fork stripFrontProxyHeaders |
| `d447faf` fix(pin): a list barred only by the advisor under "prefer" picks by the main model (#780) | new | CONFLICT | W3 | pin list barred only by advisor picks by main model (with 2f5f43e) |
| `31597e9` fix(probe): a 401 on a token with nothing to refresh takes it out of rotation (#782) | new | CONFLICT | W2 | a 401 on a token with nothing to refresh takes it out of rotation (stops a dead seat eating requests) |
| `d655cf7` fix(adaptive): the headers and the probe a percent apart are one level, not a reset (#783) | new | CLEAN | SKIP | adaptive placement level; adaptive not used here |
| `e49cfdc` fix(resets): save the Claude fleet hold on every Claude account (#786) | new | CONFLICT | W3 | save the Claude fleet hold on every Claude account |
| `df61aa9` feat(dashboard): sign one named account in again, refusing any other identity (#808) | new | CONFLICT | SKIP | the fork's own src/reauth.js already refuses a re-sign-in of a named seat as another identity (sameIdentity; strict 403 when no stored identity can be checked); upstream's version is built on its dashboard-login.js, which the fork does not have (decided in PR 179, 2026-12-15) |
| `432c075` feat(cli): set adaptive scoring and expiry routing from the command line (#810) | new | CONFLICT | SKIP | CLI for adaptive scoring; adaptive not used (expiry routing part: fork sets it in config) |
| `311c21d` fix(accounts): a rejected token stays rejected across a restart (#781) | new | CONFLICT | W2 | a rejected token stays rejected across a restart (no retry storm on a dead seat after each restart) |
| `3605ada` feat(usage): opt-in session and request ids on raw usage rows (#807) | new | CONFLICT | W3 | opt-in session and request ids on raw usage rows; fork has its own request ledger (#132) |
| `5b96d04` fix(routing): hold a spent credit key until its cycle renews (#809) | new | CONFLICT | SKIP | hold a spent credit key until its cycle renews: API-key credit billing, not used |
| `fa6b673` fix(server): a scope 401 keeps the account in rotation (#806) | new | CONFLICT | W2 | a scope 401 keeps the account in rotation (one client's scope error must not retire a seat) |
| `dc59242` Bump to 1.1.33 (#812) | new | CONFLICT | SKIP | version bump 1.1.33 |
| `76ec879` fix(routing): a Fable-only refusal no longer moves the main account (#822) | new | CONFLICT | W2 | a Fable-only refusal no longer moves the main account (family buckets) |
| `123967c` chore(ci): bump actions/setup-node from 7.1.0 to 7.2.0 (#824) | new | CLEAN | W1 | CI action bump, SHA-pinned |
| `c5e1f18` fix(server): relay /api/artifacts/* with the client's own credential (#823) | new | CONFLICT | HAVE | fork already relays /api/artifacts/ with the client's credential (CLIENT_CREDENTIAL_PATHS) |
| `52a9a9a` test(throttle): freeze the clock in the probe-floor option test (#818) | new | CONFLICT | W3 | test-only: freeze the clock in the probe-floor test |
| `c30147a` test(routing): count upstream attempts, and cover the billing clear (#819) | new | CONFLICT | W3 | test-only: count upstream attempts, billing clear |
| `91ca29b` test(quota): table tests for the quota readers and the expiry sweep (#825) | new | CONFLICT | W3 | test-only: quota reader tables |
| `a4d02eb` fix(server): a refusal behind response.metadata still fails over (#817) | new | CONFLICT | W2 | a refusal behind response.metadata still fails over (else a refused request is not retried elsewhere) |
| `34639d0` feat(server): add POST /teamclaude/account-remove control endpoint (#815) | new | CONFLICT | W3 | POST /teamclaude/account-remove; the fork has guarded removal on every surface (#56), compare |
| `3f59516` feat(server): streamFailover sets how far an in-stream failure may fail over (#820) | new | CONFLICT | W3 | streamFailover sets how far an in-stream failure fails over |
| `1a63bcd` test(routing): a mutation-testing script for the routing decision code (#788) | new | CONFLICT | W3 | mutation-testing script for routing |
| `7386a9b` fix(routing): an unread shared weekly still bounds a family window's room (#826) | new | CONFLICT | W2 | an unread shared weekly still bounds a family window's room (family buckets) |
| `acadf43` fix(probe): re-read the profile on a manual probe, and retry a failed read (#827) | new | CONFLICT | W3 | re-read the profile on a manual probe; with 3ff61c2 (W2 probe group) |
| `58490eb` feat(server): stripRequestFields "tools.<prefix>" drops a tool the backend lacks (#828) | new | CONFLICT | W3 | stripRequestFields tools.<prefix> |
| `7abe24a` feat(routing): afterResets holds a last-resort account back until banked resets are spent (#829) | new | CONFLICT | W3 | afterResets holds a last-resort account until banked resets are spent |
| `223869d` feat(callback): warn about phishing at sign-in and at every start (#830) | new | CONFLICT | SKIP | callback.net phishing warning; callback.net not used |
| `d373f0b` feat(callback): sign in with showcode: and PKCE instead of a poll token (#831) | new | CONFLICT | SKIP | callback.net showcode/PKCE sign-in; not used |
| `7e99219` feat: local AI through a managed oxinfer instance (#832) | new | CONFLICT | SKIP | local AI through oxinfer; the fork has its own failover stand-in (qwen on familiar) |
| `658c33a` Bump to 1.1.34 (#833) | new | CONFLICT | SKIP | version bump 1.1.34 |
| `d10ce12` feat(cli): run --codex launches the Codex CLI through the proxy (#848) | new | CONFLICT | SKIP | run --codex; Codex not used |
| `e487303` fix(server): relay /v1/pages/* with the client's own credential (#847) | new | CONFLICT | W2 | relay /v1/pages/* with the CLIENT's credential: the fork lacks it (with 8703af7) |
| `ff1f490` fix(stream): read SSE data lines without a space after the colon (#846) | new | CONFLICT | W2 | read SSE data lines without a space after the colon (a valid stream misread) |
| `d595145` test: stop two server test files from hanging npm test (#845) | new | CONFLICT | W3 | test-only: two server test files no longer hang npm test |
| `ac1e072` test(routing): read the cursor only outside each attempt's exclusions (#835) | new | CONFLICT | W3 | test-only: cursor outside exclusions |
| `22e3749` test(routing): soonest-reset fallback, extra-usage episodes, routes on subscription lists (#836) | new | CONFLICT | W3 | test-only: soonest-reset fallback, extra-usage episodes |
| `9f44a05` test: fix flaky request-log, reload and pin-order tests (#839) | new | CONFLICT | W3 | test-only: flaky request-log, reload and pin-order tests |
| `3254a28` fix(quota): restore a damaged saved reading as absent (#838) | new | CONFLICT | W2 | restore a damaged saved reading as absent (a corrupt state file no longer breaks routing) |
| `f892332` feat(mcp): get_status says when each login lapses; docs on the client's own login (#837) | new | CONFLICT | W3 | MCP get_status says when each login lapses |
| `31c8ed7` feat(upstream): drop anthropic-beta tokens an account's backend refuses (#834) (#841) | new | CONFLICT | W3 | drop anthropic-beta tokens a backend refuses |
| `eb01368` feat(routing): opt-in model fallback when a family's quota is spent (#842) | new | CONFLICT | W3 | opt-in model fallback when a family quota is spent |
| `233e3fe` feat(run): launch Claude Code with the status line, Stop hook and /switch skill wired up (#794) | new | CONFLICT | W3 | run: launch Claude Code with status line, Stop hook and /switch skill |

## W3 decisions (2026-12-15)

76 commits: the 72 W3 rows above, `73d3e14` and `d230e1d` moved in from W2g, and `ac748db` and `9f4bf95` from W1.
Outcome: **22 ADAPT, 54 SKIP.** Each SKIP gives a reason that can be checked against the fork. Each ADAPT goes
through the normal gates in the batch named below. Four commits were asked about first and all four are SKIP on the
lead's word (Sen 2026-12-15 21:48, below).

Facts the verdicts rest on, read from the VM on 2026-12-15 (counts and knobs only):

- `expiryRouting` is `{enabled, preempt, rebalance, rank "soonest", refresh "nearest"}`, `distributeSessions` is false, `switchOnSessionReset` is unset and `autoRedeemResets` is true.
- The VM config has 0 `routes` and 0 accounts with a `models` list.
  - The fork's `_routeAllows` reads only those two: config routes and per-account model ownership (account-manager.js `_routeAllows`, `_accountOwnsModel`).
  - So no seat is route-excluded on the VM today.
- No `advisor` or strict-failover key is set in the VM config.
- No `credits_required` or credit-balance line appears in any VM log since 12-10.
- "Stream failed inside a" appears 3 times since 12-10, all `overloaded_error`.

### Batches, in order

1. **W3r resets:** `d230e1d` and `e49cfdc`, ported by behaviour onto the fork's own redeemer (`claude-resets.js`). Upstream's `reset-actions.js` comes with `5d95d42` (SKIP) and is not taken.
   - Approval: these change where and in what order banked resets are spent, and the lead approved the batch (Sen 21:48: "W3r resets batch in a worktree tonight with tests: yes"). That approval carries a rule: a banked reset is spent only at a real wall (`live_seats` 0), never on a seat that is only parked at its switch threshold.
   - `a02ce29` (SKIP, below) is not a prerequisite. Any hunk of `d230e1d` that needs its weekly-park trigger is left out, and the PR names it.
   - What it fixes:
     - The order in which seats' resets are spent at a real wall (the >= 0.98 "spent" line against the fleet's 0.90 threshold).
     - Route exclusion at the spend: latent hardening on this VM, which has no routes and no model ownership.
     - `e49cfdc`: a fleet hold kept on every Claude account, so a removal plus a restart cannot spend a second reset.
   - Risk: serving path (the pool-dry 429), so it gets xreview and its own deploy window.
2. **W3g affinity-persist: dropped.** The lane's source check, prompted by xreview round 2, found it inert on the VM.
   - The fork consults per-conversation affinity only when `distributeSessions` is on (account-manager.js:2138, `if (this.distributeSessions)` before `_selectForSession`). The VM has it off.
   - Rollover state then follows the one sticky current account (`_currentObs`, account-manager.js:1023-1028), not a pin.
   - So `632e92d` (persist automatic affinity) and the rollover half of `fa872b5` have nothing to persist here; both are SKIP.
   - `9f4bf95` keeps its two tests that need nothing new, in W3j.
3. **W3f refresh-expiry:** `1ffac30`, `c3a709f`, `f892332`. Low risk: parse, store and show.
4. **W3c account-errors:** `ef77a3c`, without the TUI. Its token handling is left unchanged.
5. **W3e activity-lines:** `ec8c975`. Log line only.
6. **W3w warmer:** `c046e14`. Only the warmer's own warm-ups change.
7. **W3m probe-profile:** `acadf43`, fitted. Prober only.
8. **W3x credits-failover:** `a10aab7` ported by behaviour, plus part of `cb5ee71`.
   - Risk: serving path.
   - Not urgent: no live `credits_required` since 12-10.
   - `cb5ee71` is not a model substitution:
     - It changes only which account a strict one-hop failover may pick. The request body, the main model and the advisor model in it are sent unchanged.
     - Selection already routes by the main model when no seat can serve the advisor (its message: "Selection routes by the main model when no account can serve the advisor"). The hop now does the same instead of returning null.
9. **W3b pool-headers:** `d206ad8`. SKIP (12-26): superseded by the fork's #205 (poolUnifiedHeaders).
10. **W3h forecast:** `73c1316`. Not serving. Lowest priority.
11. **W3j tests-hardening:** parts of `5c948db`, `c30147a`, `22e3749` and `9f4bf95`, plus `d595145`, `9f44a05`, `dc081ac` and `91ca29b`.
    - Test only.
    - A case that is red on the fork is recorded as a fork difference.
12. **W3k mutation-tool:** `1a63bcd`, with the affinity-persist targets removed from its list. Dev tool.

### Asked, and answered no (Sen 2026-12-15 21:48)

- **`a02ce29`, SKIP:** a seat parked at its switch threshold still has headroom, so spending a banked reset on it wastes one. Spend only at a real wall (`live_seats` 0).
- **`e921834`, SKIP:** a one-year token per seat is a long-lived credential the fleet does not need while OAuth refresh works.
- **`a24dadc`, SKIP:** the per-key weekly limit is declined. It needs upstream's usage and pricing subsystem, which the fork does not have; a row is opened if it is wanted. This does not change per-seat `maxUsage` caps (off since JP 11-07).
- **`eb01368`, SKIP:** silently serving a different model than the one asked for hides the substitution and breaks the model policy's accounting. A fable request with no fable seat fails loudly.

### Per commit

| sha | title | verdict | batch | reason and evidence |
|---|---|---|---|---|
| `e921834` | login --long-lived, one-year inference-only token | SKIP | - | Asked; Sen 2026-12-15 21:48: no. A one-year inference-only token per seat is a long-lived credential the fleet does not need while OAuth refresh works. |
| `ffc0b45` | subscription credit preference + fallback status | SKIP | - | `preferExtraUsage` orders a subscription's paid credits ahead of API-key accounts and backends. The fleet is 8 subscription seats, all default_claude_max_5x / team premium, with no API-key accounts or backends, so it has nothing to order against. Turning it on would spend paid credits, which would make it ASK. The fork keeps its own extra-usage episode code at account-manager.js:1790-1866. |
| `1219f44` | Hardening #21: tests guard so the run ends | SKIP | - | Test hardening on files that have diverged here: stream-failure-failover was rewritten for `withFleet` in #187, and test-helpers/env.js is absent. The src hunk is a comment only (account-manager pollMs). The fork suite ends: gpu1 0a18f7e, 19:46-19:49, rc 0, 5024/0/3. |
| `12625f9` | mitm/overage/stream-failover/storm tests wait on events | SKIP | - | Adds test-helpers/gate.js and rewrites 4 test files that conflict here (mitm-integration:16, stream-failure-failover:116). No flake in these files in today's gpu0/gpu1 runs (4934, 4941, 5023 and 5024 pass, 0 fail). Revisit if one flakes. |
| `5c948db` | Hardening #27: test files end when a wait never settles | ADAPT (part) | W3j tests-hardening | Take only the reload-event-logging-blocklist part. The fork copy has the same shape: no request deadline, and the only bound is the `{ timeout: 30000 }` at :26, which fails the test but leaves withServer's server up. Skip compact-before-switch-server and subscription-switch, which are absent here. The mitm h2 strand test (fork :627) is optional. |
| `c046e14` | Hardening #29: warmer clock, dropped-warm lines, schedule kept, no warm on removed | ADAPT | W3w warmer | Same bug here: warmer.js:364 `am.isEntitlementDenied(account.index, now)` uses the warmer's clock, and warmer.js:350-367 has no removed-account check. After #187 a removed account has index -1, so it could still be warmed from a stale list. Take the manager-clock call, the `am.accounts[account.index] !== account` guard and the dropped-warm log line. The `reloadSchedule` hunk (index.js:706-716) is for warmupSchedule; the VM uses warmupStagger, so take it only if it applies cleanly. |
| `22426fd` | TUI quotaBarStretch | SKIP | - | TUI only, and the VM runs headless (`index.js server`). |
| `73d3e14` | date general and Fable resets apart | SKIP | - | Built on 9aec4b1's `bankedResets()` with its Fable count (row 11). The fork's oauth.js has neither. The fork's redeemer already reads each grant's own `endsAt` (claude-resets.js:468-475, the expiry rule), so it does not have this misdating. |
| `d230e1d` | Hardening #23: a banked reset is spent only where it serves | ADAPT | W3r resets | Approved by the lead (Sen 21:48), on the rule that a banked reset is spent only at a real wall (live_seats 0). autoRedeemResets is ARMED. (1) Latent on this VM: server.js:5542-5548 builds `resettable` with no `_routeAllows(a, ctx.model)` check (the fork has `_routeAllows` at account-manager.js:2328), so a route-excluded seat could be offered and its reset spent. The VM has 0 routes and 0 accounts with `models`, so no seat is route-excluded today; this is hardening. (2) Live at a wall: claude-resets.js:194 `blockedUntil` counts a window as spent only at >= 0.98; the fleet's 7d threshold is 0.90, so parked seats rank 0 and the walk spends in config order, and every family's window counts. Take the route filter, the threshold-aware `blockedUntil`, the `{ model }` argument and the reselect-on-`available` path. Leave out reset-actions.js and the codex part (the fork does not have them). `a02ce29` (park-at-threshold) is SKIP on the lead's word and is not a prerequisite: any hunk that needs its weekly-park trigger is left out and named in the PR. |
| `6f01d07` | Hardening #28: a poll's session-reset switch moves only its provider's cursor | SKIP | - | Multi-provider cursor bug that arises with expiryRouting OFF. The fork serves one provider and runs expiryRouting on (rank soonest + rebalance). Also depends on 43c07f7, 7a5805d and cddc5ae (rows 15, 16, 20). |
| `cf58c63` | Hardening #24: extra-usage preference on every path | SKIP | - | Depends on ffc0b45's `preferExtraUsage` (skipped above). |
| `ad508e6` | read and spend banked resets over the control API | SKIP | - | The fork already has GET /teamclaude/resets (server.js:1230, #73) and POST /teamclaude/resets/redeem (server.js:1248, #75). Client keys are refused (server.js:677) and SSO is refused (server.js:701). The redeemer's fleet hold and one-in-flight rule cover the repeat-spend case (claude-resets.js:349-350). |
| `0399a57` | fleet forecast by plan size, week ahead | SKIP | - | All 8 seats are on one tier, so sharing the forecast by plan size changes nothing. `73c1316` (W3h) gives the fleet forecast itself; the week-ahead report could follow it as its own small change if the lead wants it. The fork's wall instrument is live_seats / next_reset (#58). |
| `869010e` | advise when a Claude Code session should move | SKIP | - | Off by default. It serves upstream's `teamclaude run` /switch skill (233e3fe, row 74). On the fork, lanes do not switch accounts per session: distributeSessions is false and expiryRouting places conversations. 23 files, 16 conflicts, and no consumer here. |
| `fa872b5` | keep rollover readings and the load window across restarts | SKIP | - | Both halves are inert on the VM. The rollover reading it persists is the per-pin one, and with `distributeSessions` off the fork keeps rollover state on the sticky current account (`_currentObs`, account-manager.js:1023-1028), not on pins. The load window serves distributeSessions "load". Follows `632e92d` (SKIP). |
| `a2160c1` | compile each route glob once | SKIP | - | The fork's matcher builds no regex. model.js:331 `modelGlobMatches` is a linear head/tail/indexOf walk (xreview PR 149), so there is nothing to compile. |
| `a10aab7` | an account that needs usage credits for a model hands the request on | ADAPT (by behaviour) | W3x credits-failover | Not in the fork: no `credits_required` in src. A 429 "Usage credits are required" (x-should-retry false) is relayed, and the session stays stuck on a seat that cannot serve that family. Upstream answers this both when a plan lacks the family (24 h sit-out) and when its included allowance is spent (1 h sit-out), so it can hit Fable on these seats. Port the family sit-out and the failover onto the fork's family-bucket exclusion. Its account-refusal.js and billing-error.js were not taken (W2i left out markRefused), so this cannot be a pick. Serving path, so it needs its own deploy window. |
| `a24dadc` | weekly spending limit per client key | SKIP | - | Asked; Sen 2026-12-15 21:48: no. A weekly limit per client key needs upstream's usage and pricing subsystem, which the fork does not have; a row is opened if it is wanted. It is separate from per-seat `maxUsage` caps, which JP turned off on 11-07 and which this verdict does not change. |
| `56a8881` | docs: advisor family cap and rollover, + advisor-cap-modes test | SKIP | - | Docs and a test for the `maxUsage` advisor family cap on every path. That code comes from e6b6f6e (row 8): the fork's pickAlternate has no `_withoutAdvisorCapped`, and only a comment names it (account-manager.js:1325). Per-seat caps are off. |
| `2f5f43e` | TC_ACCT list keeps a session to subscriptions in order | SKIP | - | The fork has no pin lists on purpose (#187 PR body: pin lists, `resolvePinList` and `pinChain` are not taken). test/pin-list.test.js is absent. |
| `8bee18d` | docs: list third-party tools (Runout Bar) | SKIP | - | Promotes tools built on upstream's API. The fork's README is its own (conflicts at README:81). |
| `6491adf` | dashboard: add an account by pasted code; spend a banked reset | SKIP | - | Add-by-code is already on /ui (#37: /teamclaude/add-account[/code\|/cancel], server.js:682-684). Spending from the browser is refused on purpose ("spending a banked reset needs the proxy key, not the SSO sign-in", server.js:701), so a spend button would be ASK. 18 conflicts; needs test-helpers/routing-* (absent). |
| `cb5ee71` | strict failover hop sets aside an advisor no account can serve | ADAPT (part) | W3x credits-failover | Same shape here. Fork pickAlternate (account-manager.js:1966-1993) sets the advisor aside only under 'prefer', so under the default strict mode a one-hop failover returns null when no seat can serve the advisor. Example: the advisor's family weekly is spent on every seat while the main model is not. Take the `unserved` set-aside; leave out the cap-filter half, which needs `_withoutAdvisorCapped` / `_familyCapExceeded` filtering from e6b6f6e (caps are off). Small. Serving path. Not a substitution: the request body, main model and advisor model are sent unchanged; only the strict hop's account choice changes, as normal selection already does. |
| `26db64f` | test: check invariant citations; each test runs alone | SKIP | - | Every file it touches is absent here: test-helpers/routing-invariants.js, routing-model.js, routing-rollover.js, routing-transitions.js and test/routing-config-model.test.js, all from upstream test commits the fork never took. |
| `90e85f1` | docs: proxy request body limit | SKIP | - | The fork already documents `proxy.maxBodyBytes` (docs/configuration.md:49) and its own process-wide `proxy.maxBufferedBodyBytes` (:50, F19). |
| `917ea31` | play the 429 hop with the request's advisor | SKIP | - | Extends `test-helpers/routing-model.js` / `routing-invariants.js`, which come from `ac748db` (SKIP below). Absent in the fork (`git cat-file -e origin/master:test-helpers/routing-model.js` fails). |
| `a69e39e` | judge a removal mid-request, removed cursors, sign-in after refusal | SKIP | - | Same model files as `917ea31`. Its "sign-in after refusal" transition drives `markRefused`, which the fork does not have (W2i, PR 187 body: "markRefused NOT taken"). The removal-mid-request behaviour is already covered on the fork by #187's account-pin and stream tests. |
| `dc081ac` | even placement key order + five more pinned behaviours | ADAPT | W3j tests-hardening | Test and doc only. Every target file exists in the fork except the new `even-placement-order.test.js`, and the fork has `_pickLeastLoadedEven` (3 hits in account-manager.js). Keep each case that passes on the fork. A red case means the fork's behaviour differs: record it and drop the case, never change src for it. The docs/routing.md key list must match the fork's own order. |
| `11ab190` | 24h window on /teamclaude/usage | SKIP | - | Edits `src/usage/db.js`/`query.js`, which do not exist in the fork. The fork has no /teamclaude/usage route (0 hits in server.js). Per-request rows live in the fork ledger (#132). |
| `d447faf` | a pin list barred only by the advisor picks by the main model | SKIP | - | Pin lists are not in the fork (`resolvePinList` and the rest were not taken in W2i; test/pin-list.test.js absent), and this fix acts only on a pin list. |
| `e49cfdc` | save the Claude fleet hold on every Claude account | ADAPT | W3r resets | The bug is present. Fork `_holdFleet` (`claude-resets.js:266-268`) stamps `claudeResetHoldUntil` only on the claimed account. If that seat is removed and the proxy restarted within the hold, the next refusal can spend another banked reset, and autoRedeemResets is armed on the VM. Take the stamp-every-Claude-account loop. `fleetHoldStartedAt` is not in the fork (0 hits), so fit or drop the manual-claim half. Small; serving-adjacent (redeemer only). |
| `3605ada` | opt-in session and request ids on raw usage rows | SKIP | - | Lives in `src/usage/*`, which the fork lacks. The fork ledger already carries `session` per request (#132; keys t, seat, client, session, model, method, route, status, ms, in, out, cache_*). |
| `52a9a9a` | freeze the clock in the probe-floor option test | SKIP | - | The fork fixed the same flake its own way on 2026-10-27: a 1 s floor in place of a few ms (`test/throttle-revalidation.test.js:74-84`, comment says so). The upstream hunk would conflict and adds nothing. |
| `c30147a` | count upstream attempts; cover the billing clear | ADAPT | W3j tests-hardening | Only the two `bounded-failover.test.js` cases ("served once also when overlapping", "a second 429 goes back even when a third would serve"), which use the fork's `withFleet` and `createProxyServer`. If the second case is red on the fork, record the difference; do not change routing for it. `billing-error.test.js` is SKIP: the fork has no `markBillingRejected`/`clearBillingRejected`, and the file is absent. |
| `91ca29b` | table tests for the quota readers and the expiry sweep | ADAPT | W3j tests-hardening | Test only. Its four target test files exist in the fork (codex-quota, quota-probe, status-expired-windows, claude-session-window), plus a new `test-helpers/quota-table.js`. Keep the rows that pass; a red row is a reader difference to note, not to fix in this batch. |
| `34639d0` | POST /teamclaude/account-remove control endpoint | SKIP | - | The fork already has an operator remove route with confirm: `/teamclaude/accounts/<name>` `remove`, which needs `remove: true` + `confirm: <name>` (`server.js:1402-1412`). It goes through `removeAccountGuarded` (#56, `account-removal.js`), refused while requests run. A second endpoint would be a second surface to audit. |
| `3f59516` | streamFailover: hops/retries for in-stream failures | SKIP | - | Defaults (1 hop, 0 retries) keep today's behaviour, so adapting changes nothing until it is configured. It is a +79-line server.js change in the stream-failure code #187 just hand-ported. No recorded need yet. Revisit trigger: VM log lines for in-stream failures in bursts (see Open questions). |
| `1a63bcd` | mutation-testing script for the routing decision code | ADAPT | W3k mutation-tool | Dev tool only (`scripts/mutate-routing.mjs`, an npm script; `acorn` is already in package-lock via eslint). Its targets exist in the fork: band-decision.js, rollover.js, and most of the listed AccountManager functions. The list must be fitted: drop `exportAffinityState`/`restoreAffinityState`/`_affinityAccounts` (from `632e92d`, SKIP), and drop `_switchOnSessionReset` if the fork renamed it. It fits the fork's perturbation gate. No runtime path. |
| `acadf43` | re-read the profile on a manual probe; retry a failed read | ADAPT | W3m probe-profile | Partly present. The fork already discards an answer about a replaced token (`prober.js:266-273`, PR 179 r3/r4). Missing: (a) `forceProfile` on an on-demand probe (0 hits); (b) a failed or timed-out profile read is retried next cycle. The fork stamps `profileReadAt` before the read (`prober.js:262`), so a failed read waits the full hour (`PROFILE_RECHECK_MS`). (c) The `profile: <reason>` status note. Take a-c, fitted to the fork's prober. Not serving path. |
| `58490eb` | stripRequestFields "tools.<prefix>" | SKIP | - | Exists for Amazon Bedrock's Anthropic route refusing the advisor tool. The fork serves only Claude OAuth seats (8 Max/Team on the VM). JP's policy keeps Claude off Bedrock (Marketplace billing). No account would set it. |
| `7abe24a` | afterResets holds a last-resort backend account | SKIP | - | Meant for a backend (API-key/Bedrock) account with budget that never runs dry. The fork pool has none (0 `afterResets`/last-resort hits in server.js; the fork's stand-in is the failover path, not a pool account). Revisit only if a paid backend account joins the pool, which is JP's money decision. |
| `d595145` | stop two server test files hanging npm test | ADAPT | W3j tests-hardening | The three target files exist in the fork (hop-keeps-cursor, server-switch, server-warmup-schedule). `closeAllConnections()` before `close()` and `t.signal` to spawnServer are cheap guards against a silent hang. The fork suite exits today (gpu1 rc 0, 19:49), so this is prevention, not a fix. |
| `ac1e072` | read the cursor only outside each attempt's exclusions | SKIP | - | Edits `routing-model.js` and `routing-config-model.test.js` from `ac748db` (SKIP). |
| `22e3749` | soonest-reset fallback, extra-usage episodes, routes on lists | ADAPT | W3j tests-hardening | Partial. Take `selection-hardening.test.js` (exists in the fork) and `extra-usage-fallback.test.js` (exists) cases that pass on the fork. Soonest-reset is the fork's live rank, so a pinned behaviour is worth having. The `pin-list.test.js` part is SKIP (pin lists absent). Excluded: the extra-usage cases that need `cf58c63` (SKIP, built on skipped `ffc0b45`) and the pin-list cases; only cases on fork code in the same shape are taken. |
| `9f44a05` | fix flaky request-log, reload and pin-order tests | ADAPT | W3j tests-hardening | `spawn-server.js`, `server-log.test.js` and `expiry-rollover.test.js` exist in the fork. Take the race fixes: the log read after its stream closes in place of a fixed 150 ms; `closedPort()`; status polled only after the child binds. Fit any pin-order hunk to the fork's session tracker. |
| `f892332` | MCP get_status says when each login lapses | ADAPT | W3f refresh-expiry | Needs `src/refresh-token-expiry.js` from `1ffac30` (decide-1, W3f ADAPT). Absent in the fork today. The fork has `src/mcp-tools.js`. It goes last in W3f; the docs hunks fit the fork's docs. |
| `31c8ed7` | drop anthropic-beta tokens a backend refuses | SKIP | - | Its automatic part applies only to API-key accounts (an `oauth-…` beta is never sent to one); everything else is per-account opt-in. Every fork seat is a Claude OAuth account. No account would use it. |
| `eb01368` | opt-in modelFallback when a family's quota is spent | SKIP | - | Asked; Sen 2026-12-15 21:48: no. Serving a model the client did not ask for hides the substitution and breaks the model policy's accounting; a fable request with no fable seat fails loudly. The fork keeps only its own Mythos 529 capacity fallback. |
| `233e3fe` | `teamclaude run` wires status line, Stop hook, /switch skill | SKIP | - | Builds on `869010e`'s session advice (decide-2 row 39) and on upstream's `claude-code/` plugin dir: absent in the fork, as is `src/advice-notice-state.js`. Fork client hosts reach the pool through each host's forwarder and the `claude` wrapper (memory teamclaude-lan-service, claude-wrapper-breaks-url-pins), not `teamclaude run` (fork `index.js:201` keeps `run`). An injected `--plugin-dir` plus `--settings` statusLine would sit on top of JP's own status line and hooks. Revisit only with `869010e`. |
| `ac748db` | seeded routing model vs the docs (moved from W1) | SKIP (as is) | - | PR 178 moved it here assuming `632e92d` would unblock it. That is not enough: the model calls five AccountManager methods the fork lacks, namely `exportAffinityState` (632e92d), `setCordoned` (`caa967a`, SKIP in decide-1), `markRefused` (not taken in W2i) and `markBillingRejected`/`clearBillingRejected` (no billing marks). Checked by listing the `am.*(` calls in `routing-model.js` and `routing-config-model.test.js` against fork account-manager.js. It also encodes upstream's docs and routing (60 cases). A fitted fork model would be its own project, not a pick. See Open questions. |
| `9f4bf95` | three behaviours no test protects (moved from W1) | ADAPT (part) | W3j tests-hardening | The fork has all three functions it pins (`_restOn` 3, `_restOnPin` 2, `_selectUntagged` 2 hits). Take the two tests that need nothing new and the comment fix on `_restOn`'s early return. The "restored pin" test calls `exportAffinityState`/`restoreAffinityState` from `632e92d` (SKIP) and is not taken. |
| `5831c18` | session-reset switch inside the requesting provider | SKIP | - | The commit says single-provider fleets behave identically. The fork has one provider. On the VM the switch never runs anyway: refresh "nearest" skips `_switchOnSessionReset` (`account-manager.js:4893`). |
| `5485f3d` | find native claude for keep-warm | SKIP | - | The fork warmer defaults to the 'direct' transport (`warmer.js:14-25`), which POSTs to the proxy and spawns no `claude`. The servicePath part is LaunchAgent/systemd install; the VM runs under OpenRC from ubox0. |
| `d206ad8` | poolQuotaHeaders: client sees pool headroom | SKIP | - | Superseded by the fork's #205 (poolUnifiedHeaders, 12-26): it rewrites the same client-bound unified headers at the same line of forwardRequest, telling the client `allowed` and dropping every per-seat header while the model's family has a live seat, so d206ad8 would have nothing left to rewrite. Its pinned-request pass-through is tracked on its own as a follow-up to #205 (Flow 424cfab1). The pool-lowest reading for /usage is not taken unless asked for. |
| `73c1316` | bounded quota series + fleet forecast | ADAPT | W3h forecast | Not in the fork (`src/fleet-forecast.js` and `src/quota-series.js` absent). It would feed CHECK pool-quota and the lead's "pool dry at" question; fork live_seats/next_reset give only now and next. Read-only for routing, but it writes a new file beside the state file on the VM. 1229 lines; low priority. `0399a57` (row 38) builds on it. |
| `ef77a3c` | name why an account is in error (account_on_hold) | ADAPT | W3c account-errors | Deferred here explicitly: `oauth.js:241-245` "rests on its account-refusal feature (ef77a3c, wave W3)" (Sen 12-15 09:09). A held Team/Max seat is real; today it reads as a re-login, and the reauth-ask timer would file a useless `login` ask. Take `account-refusal.js`, the oauth/ensureTokenFresh reason, status and the dashboard banner; leave tui.js and tui-remote.js. Serving-adjacent (ensureTokenFresh). |
| `caa967a` | cordon an account (`draining`) | SKIP | - | Fork code already states no cordons (`account-manager.js:3464`, `server.js:5448`). Operator needs are covered by disable, `seat use` (#116, `account-manager.js:4575`) and rebalance. Large serving-path change (server.js +95) with no recorded need; revisit on request. |
| `21dc23c` | activity line ends with cache figures | SKIP | - | The fork request ledger already records cache_read/cache_creation per request (#132; `request-ledger.js`, keys in deploy-pending). The rest is TUI colouring. |
| `e6b6f6e` | advisor family cap holds on every selection path | SKIP | - | Inert: it acts only when a per-account family cap (maxUsage) bars the advisor, and per-seat caps are OFF (JP 11-07, memory extension-seat-claude6). Revisit with any cap. Note: `cb5ee71`/`d447faf` (rows 48, 55) touch the same advisor code. |
| `5a15f4b` | `teamclaude release` unpins one account | SKIP | - | Its tests extend cordon (`account-cordon-server.test.js`), which is skipped. Moving conversations off a seat is done by rebalance (`_bandPreempts`, `account-manager.js:3913`) and `seat use`. |
| `d25032f` | proxy.controlPlane "pool" | SKIP | - | Undoes the W2f credential confinement the fork chose (#180, 50d40ee: control plane on the client's own Bearer; with no Bearer only reads keep a pooled seat). No fork client is on a lighter plan than the pool. Opt-in, but the fork wants no second mode to audit. |
| `9aec4b1` | TUI blocked-bucket mark; count Fable resets apart | SKIP | - | TUI bars plus a display count. The fork judges each banked grant by its own `clears` before spending (`claude-resets.js:474-500`), so a Fable-only reset is never spent on a weekly wall. Dependency note: `73d3e14` (row 33) is written against this count. |
| `d76cb03` | preserve manual account selection | SKIP | - | The fork has its own sticky manual choice: timed `seat use <name>` / `seatOverride` (#116, `account-manager.js:940`, `4575-4580`), operator-only POST /teamclaude/seat. Taking upstream's would give two manual-choice mechanisms. |
| `9bbfef9` | outranked switch reported under distributeSessions | SKIP | - | Only with distributeSessions on; the VM has it false (JP 10-21; #186 proof baseline). Report-only change; depends on `d76cb03`. |
| `ec8c975` | upstream error type on non-2xx request lines | ADAPT | W3e activity-lines | Small (+`error-type.js` 36 lines). Tonight's `claude-fable` 404 would have read `404 not_found_error` without a ledger dig. Consider also putting it in the ledger (fork #132). The server.js buffered-relay branch is serving path, but the client response is unchanged. |
| `43c07f7` | switchOnSessionReset option | SKIP | - | Gates `_switchOnSessionReset`, which the VM never calls: refresh "nearest" (`account-manager.js:4893`). Not in fork config.js (0 hits). Revisit if refresh leaves "nearest". |
| `7a5805d` | Hardening #4: session-reset switch keeps the manual choice | SKIP | - | Builds on `d76cb03`'s manual choice (skipped) and on the session-reset switch, which is inert on the VM (`account-manager.js:4893`). |
| `3019975` | Hardening #9: docs/comments match code | SKIP | - | Comment and doc only: no non-comment line changes in server.js or oauth.js. The fork's docs are its own; a comment travels with any hunk adapted later. |
| `5d95d42` | see and spend banked resets from the TUI | SKIP | - | The fork has its own read/spend surface: `teamclaude resets`, `resets redeem <seat> --dry-run/--yes`, operator POST /teamclaude/resets/redeem, `seat-resets.js`/`reset-rules.js` (#73, #75, #78). Large refactor (`reset-actions.js` +306). Dependency note: `d230e1d` (row 34) needs `reset-actions.js`. |
| `1ffac30` | show when a refresh token expires | ADAPT | W3f refresh-expiry | Partly present: the fork keeps `refreshTokenExpiresAt` from an import (`oauth.js:127`), but a `teamclaude login` row never learns one and nothing shows it. Refresh tokens lapse about 30 days after sign-in with no warning: the "must log in" mornings and reauth asks. Take the parser, `refresh-token-expiry.js`, and status/dashboard; skip tui.js. Feeds ubox0's reauth-asks timer. |
| `c3a709f` | date a sign-in's refresh token 30 days out | ADAPT | W3f refresh-expiry | Same batch, after `1ffac30`. Confirmed field `refresh_token_expires_in`; Claude Code 2.1.325 defaults to 30 days. A wrong date is dropped by the next successful refresh. |
| `cddc5ae` | per-account endsAt drain | SKIP | - | No seat has an end date (8 ongoing Team/Max seats); endsAt is opt-in config with nothing to set. The squashed config-writer part (#675/#691) is already in the fork via #186 (48c270a). Revisit when a seat gets an end date. |
| `a02ce29` | auto-redeem fires for an account parked at its weekly threshold | SKIP | - | Asked; Sen 2026-12-15 21:48: no. A seat parked at its switch threshold still has headroom, so a banked reset spent on it is wasted; spend only at a real wall (live_seats 0). Not a prerequisite of `d230e1d` (W3r). |
| `632e92d` | persist conversation affinity across restarts | SKIP | - | Inert on the VM: automatic per-conversation affinity exists only with `distributeSessions` on (account-manager.js:2138), and the VM has it off, so there are no automatic pins to persist; traffic rests on the sticky current account. Revisit if distributeSessions is ever turned on. Does not unblock `ac748db` either (SKIP: it also needs cordon, `markRefused` and billing marks). |
| `48d3d7a` | expiryRouting reclaim window | SKIP | - | The fork's rebalance (#36) already moves a conversation pinned outside the top pressure band into it (`_bandPreempts`, `account-manager.js:3906-3917`, `rebalance: true` on the VM since 10-22). reclaimHours is upstream's opt-in version of the same move. |
| `7df14f0` | compactBeforeSwitch | SKIP | - | Answers a fake "prompt is too long" 400 for a request the provider never saw and relies on undocumented Claude Code retry behaviour (the commit's own caveat). Off by default; the fork prefers honest errors (cf. the #39 honest stand-in). No recorded need. |
