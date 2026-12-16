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
- **W3** (72, due Wed 12-30): decide each; this file is updated with the outcome. JP turned per-seat caps off on 11-07,
  so `a24dadc` (per-key weekly limit) is asked about before it is adapted.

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
