# CHECKS

These are standing checks that run as durable systemd **user timers** on familiar. Each run prints one line:

```
CHECK <name> <ok|warn|fail> · <fact, number, time> · <next/owner>
```

JP asked for this on 2026-11-14 at 10:1x: "we should have more crons checking things clearly … I keep running into issues where data is stale or static". Every check below was added because something went wrong that nothing was watching. That incident is recorded in the check's row.

Where each line goes:
- **The journal.** Read it with `journalctl --user -u teamclaude-check-<name>`.
- **`~/.local/state/checks/<name>.line`.** This holds the latest line, written to a private temporary file then renamed, under a `flock` on the state directory that also covers the `.log` append and its rotation (two runs of one check can overlap): the fleet's canonical place (FOR-AGENTS rule 24), which Hearth › Checks and the 08:11 pass read.
- **`~/.local/state/checks/<name>.log`.** This keeps about 3 weeks of history.

How a run exits: always 0, whatever it found. A check reports, it never gates; `fail` is a line, not a failed unit.

**Daily line.** `~/.local/libexec/teamclaude-checks/summary.sh` prints every check that is not ok. It also prints a check whose last result is older than twice its cadence, or is not exactly one line of the full shape, because a stopped timer or a garbled result is itself a warn. When it prints nothing, every check is ok and fresh. The teamclaude lane copies its output into the daily line.

## The checks

| Name | Timer | Cadence | Measures | Owner | The miss behind it |
|---|---|---|---|---|---|
| `pool-quota` | `teamclaude-check-pool-quota.timer` | every 15 min (:00/:15/:30/:45) | `GET 127.0.0.1:3456/teamclaude/quota`: which seats can serve now and when each barred seat comes back (5h-full or week-spent). It also shows seats whose weekly use is not reported (unknown: never counted serving or spent), the servable five-hour and the weekly-shared remaining, the weekly reset, seats not active, stale buckets, and each seat's keep-warm touch after its reset (late or missing over 60 s warns). Every time carries the host's zone, except the touches list, which keeps #108's form. A seat serves under the proxy's own switch thresholds, read from `GET /teamclaude/status`: the seat's own override first, then the fleet value (the old 97 % / 98 % only when the fleet values cannot be read, said and warned). The count is the seats it can name as serving; the proxy's `live_seats` never overrides it, and a disagreement is said, with the seats counted differently named, and warns. It fails when no seat serves, including the 2026-11-19 shape where every week is spent and the raw 5h figure reads high, and when the proxy serves no seat at all (every seat it reads serving named unavailable, no active seat the status names served, and `live_seats`, when reported, 0). A pool whose only candidates have an unknown week warns; it never reads as serving. | teamclaude lane | Lanes found out about an empty pool by hitting it. The quota numbers can also go stale without anyone noticing. |
| `proxy-wrapper` | `teamclaude-check-proxy-wrapper.timer` | every 5 min (:02/:07/…/:57; was 15 min until the 2026-11-15 outage) | On familiar, wakizashi and katana: whether `:3456` answers `/teamclaude/quota`, and whether `claude` fails closed | teamclaude lane | Before #66, the wrapper silently ran claude on the host's own login whenever `:3456` was down. That billed a seat outside the pool (Sen, 2026-11-14 06:4x). |
| `forge-keys` | `teamclaude-check-forge-keys.timer` | daily 07:20 | The forge gateway's (LiteLLM, ubox0) virtual keys: spend outside a key's allowlist, keys unused for 30 days, spend by unknown keys, and refused calls by inactive keys | teamclaude lane; gateway owned by palace-nemotron | The 2026-11-14 Ember key rotation. A key fragment leaked, and the only way to tell whether anyone tried the old key was a manual SQL read. |
| `fable-use` | `teamclaude-check-fable-use.timer` | daily 07:40 | `GET 127.0.0.1:3456/teamclaude/quota`: each seat's Fable cap (`buckets.weeklyFable`) read with its shared week (`buckets.weeklyShared`), and which seats can serve Fable | teamclaude lane | On 2026-11-16 every seat's Fable week stood at 0 % used, and the check was written to warn when a seat's Fable allowance was about to expire unused (Sen, 2026-11-16 08:0x). That premise was false (JP, 2026-12-06 17:3x): Fable is a cap inside the shared weekly pool, not an allowance of its own. The usage ledger showed 79 of 94 intervals where Fable use rose also raised the shared week, and the proxy treats Anthropic's `7d_oi` bucket as model-scoped. The check now reads the cap (Flow 6213125e). |
| `resets-banked` | `teamclaude-check-resets-banked.timer` | daily 07:45 | `GET 127.0.0.1:3456/teamclaude/quota` → `seats[].resets`: banked Claude usage-limit resets split weekly-clearing / 5h-only with each soonest expiry, and `resetsSpent7d` | teamclaude lane | On 2026-11-16 every seat's reset count read empty to the fleet lead (the field it looked at did not exist) and 5 of 7 seats' readings were 3–8 h stale behind 401s. A reset that expires unspent is lost, and the automatic reset strategy (JP, 2026-11-16 08:26) needs the count to be trusted. |
| `forge-models` | `teamclaude-check-forge-models.timer` | daily 04:50 | Every model the fleet can reach is listed on the plan's Hearth › Forge, and every listed one that costs nothing to call answers a live probe. No Azure call of any kind and no paid probe (2026-12-26). Listed = the gateway registry (`forge route show`), the host feed's stems, and `scripts/checks/forge-direct.json` (Claude seats, other local, AI vendor keys). Every AI-vendor key in the vault must be listed or accounted for. Reachable = each provider's own catalog. Writes the direct rows to the plan's `data/forge/direct.json` | teamclaude lane; gateway owned by palace-nemotron; page owned by the plan lane | On 2026-11-17 at 05:03 JP said "Make sure the forge has comprehensive of all available models I notice some missing". The page listed 14 rows, 2 of them dead, out of 64 reachable models. Nothing compared the page with what the providers serve. |
| `models-feed` | `teamclaude-check-models-feed.timer` | every 10 min | Not a check: the Forge's one feed of every model the fleet can reach (Flow 688e7ec2; Sen 09:3x, JP #5490), `models-feed.mjs` → `~/srv/plan.realm.watch/data/forge/models.json` (forge.models/v1, 0640, carried to the plan's host by plan-feed-sync with the rest of `data/forge/`). One row per model from the gateway registry (`forge route show --json`), the host feed (`data/forge/hosts/*.json`), `direct.json` (forge-models, nightly) and a week of `forge spend` (six UTC days before today and today): name, provider, purpose, host, card (a fixed table; null when none is on record), VRAM total and in use, endpoint (gateway model or host runtime, never an address), auth (its kind: gateway key, teamclaude seat, Entra token, vault key, none on the LAN; never a vault item's name), health (host feed state, stale past 15 min; registry enabled/disabled; the nightly check's reachable), week calls and tokens (gateway models; USD for paid ones), cost class (local, paid, seat, credit, free, trial). ok: written, every source read; warn: written, a source unreadable or stale (named in `errors`); fail: not written. | teamclaude lane (page: plan lane) | JP #5490: one place that lists every model with where it runs and what it costs; the plan's host cannot run `forge` itself. |
| `proxy-creds` | `teamclaude-check-proxy-creds.timer` | hourly at :25 | On every host of the fleet registry, the one fleetwatch reads (`hostos.json` targets plus `agentcreds.json` "extra"; a guest reached through its `via` hop as fleetwatch reaches it). The probe is POSIX sh (`scripts/checks/proxy-creds-probe.sh`, over ssh), so the Alpine VMs are read too. It fails on any of: a proxy variable set to a URL with userinfo in `env.sh`, `~/.claude/settings*.json`, shell rc files, `environment.d` or user units; any of the user's processes whose environment holds one; the systemd user manager's environment holding one (`systemctl --user set-environment`); cc's `teamclaude-remote.env`, which makes `cc teams` write the key into `env.sh`; the forwarder's key file not `0600` and the user's; or the forwarder's key appearing outside that file (its unit, a drop-in, a config file, the user environment). It also fails on whatever must be readable and is not: a config file, the process table, the user manager, or a claude/node session process (dumpable by design). It also fails when the registry is missing, unparseable, or holds an entry that is not a host. Processes the kernel will not show (not dumpable: ssh, sandboxed services) warn by name and count. A registered host it cannot reach warns by name. Neither is ever counted clean. It names the path or process name, never the value, and every line it prints or saves is redacted of the host's current forwarder keys. No key-bearing path or key reaches any argv or environment: the keys reach awk only on a pipe, files reach children by redirection, and a registry `ssh` or `via` (which ssh must take as an argument) or a `CHECK_PROC_DIR` carrying a key is refused, never run. `/proc/PID` paths carry no key. | teamclaude lane | At 21:14 on 2026-11-17 a git error printed katana's client key into a transcript. katana's `env.sh` set `HTTPS_PROXY=https://<key>@VM`, so every process carried the key. It was replaced (Flow 438265ac), and every client host now points at its own loopback forwarder with no userinfo (Flow 0d1ee709). This check keeps it that way. |
| `security-scan` | `teamclaude-check-security-scan.timer` | daily 06:40 | For teamclaude and the LiteLLM gateway: gitleaks over both repos' main history; npm audit of teamclaude (dev tools only, since it has no runtime deps); OSV advisories for the pinned LiteLLM version; upstream KarpelesLab commits that are new since the last run; open PRs that change dependencies or bring upstream code in; the sha256 of every file the VM runs against the merged commit's tree, and no file newer than the running node; the forge containers' runtime digests against the pins in compose. A probe that can't see is never clean. Each warn or fail finding is filed as a Flow row the same day, once. | teamclaude lane; gateway owned by palace-nemotron | On 2026-11-23 18:3x JP said "make sure we are scanning teamclaude and litellm all the time for any exploits or bad code coming in from upstream or our own tainted processes" (row f3fb83d4). Nothing compared what runs with what was merged, and nothing watched upstream. |
| `usage-sample` | `teamclaude-check-usage-sample.timer` | every 5 min (:00/:05/…) | Not a check: the usage ledger's sampler (`usage-sample.mjs`). Each run appends to `~/Projects/plan.realm.watch/data/usage-ledger/<local day>.jsonl`: `GET /teamclaude/quota`, `/status` and `/events` (live_seats, the pool buckets, per seat its 5h/7d buckets and cumulative tokens, per client host its tokens, session totals, per session tokens when the proxy runs with `proxy.sessionDetail`, each new proxy event, wall start and end), and hourly the forge gateway's spend per key alias, model and day | teamclaude lane | JP 2026-12-02 16:5x: "we should be logging all tokens at all times … to answer questions about if our efforts are working and where". The proxy kept its counters in memory and the quota history was logged nowhere (Sen, the same day). |
| `usage-ledger` | `teamclaude-check-usage-ledger.timer` | every 15 min (:02/:17/:32/:47) | The usage ledger itself: an answered sample in the last 15 minutes, and the gateway spend read in the last 2 hours | teamclaude lane | The sampler cannot vouch for itself: a stopped sampler writes nothing (Sen 2026-12-02: "fail when a sample is missed for 15 min"). |
| `master-red` | `teamclaude-check-master-red.timer` | hourly at :35 | The default branch's newest commit and its check runs (GitHub), and the open Flow rows (`flow list --open --json`): green, red (which workflow and run, since when, which row owns it) or unmeasured | teamclaude lane | The date bomb of #99 kept master red with nobody's row on it (Sen 2026-11-24 06:4x): a red master is a Flow row within the hour (`test/README.md`). |
| `request-pull` | `teamclaude-check-request-pull.timer` | every 5 min (:04/:09/…) | Copies the proxy's request ledger (one JSONL file per UTC day on the VM, `~/.config/teamclaude-requests/requests-<day>.jsonl`, written at each request's completion) to `~/Projects/plan.realm.watch/data/usage-ledger/requests/`: rsync mirrors the VM into a private staging directory, and a copy is replaced only, by an atomic rename, with a file that starts with exactly its bytes. Fail when the transfer fails or rsync is older than 3.4.0, warn when a VM file differs from its copy other than by growing (the copy is kept) or there is no day file | teamclaude lane | Sen 2026-12-10 (#120 r1 #7, row 6addc194): the 5-minute samples lose what happens between them and across a restart; the per-request log is the durable record, and the plan reads it on familiar. |
| `gate-host-disk` | `teamclaude-check-gate-host-disk.timer` | every 4 min (:01, :05 ... :57) | Root (`/`) free space on the gate hosts (serialhub, gpu0, gpu1) over ssh: under 10 G fails, under 25 G warns, and a host falling fast enough to reach the 10 G floor within 3 h warns at any level (its rate and the time left named). A host that warns or fails is named with its top three consumers. A host that does not answer is UNREAD (a warn, never ok); no host read at all is a fail | teamclaude lane | Sen 2026-12-22 (row e6539510): gpu1 reached 96 % used, 4.9 G free, before anyone looked. The consumers were containerd images (about 27 G of another lane's gate images), the build cache (8.3 G) and model files (21.9 G). Every 4 min since Flow 5b1015ba (2026-12-30): one reading an hour saw serialhub at 20.6 G free at 05:41 and nothing until it was at 7 G at 06:14 |
| `local-model-share` | `teamclaude-check-local-model-share.timer` | weekly, Mon 05:20 (after forge-models) | Over the last 7 days' calls on mechanical aliases: per key alias, local and paid calls and tokens and the local share, then the fleet total; red when any was served by a paid provider (anthropic, foundry, vertex_ai) without a failed-local record on the call, naming key→alias, or by a provider it does not know. No caller sends that record yet, so until one is listed in the script the check warns, saying so, and never fails on a missing record. It also warns, and says so, when no local model served any call, or when there was no such call to measure. nebius and bedrock run on credits: neither local nor paid. | teamclaude lane; gateway owned by palace-nemotron | JP #5489, 2026-12-20: "always utilize our local GPU models when we can". The gateway's rules check that a mechanical chain starts on a local model, but nothing measured which model then served the calls. |

### forge-models

Each night it reads what is listed and what is reachable, and probes every listed model.

**What it reads, by source:**

| Source | Reachable (the catalog) | Answers (the probe) |
|---|---|---|
| Gateway (LiteLLM on ubox0) | `forge route show --json`: enabled models with `mode` and `upstream` | `forge probe <m> --who forge-models` on the model's own endpoint (chat, `/v1/embeddings` or `/v1/responses`). Probes run 3.5 s apart, because the forge-probe key allows 20 a minute. Each answer decides the next step. A transient first failure (`upstream`, a timeout, or no answer the gateway classified) gets one retry after 10 s. A definite answer (`auth`, `not_found`, `bad_request`, a spent budget) is final, and so is any answer other than `rate_limited` that comes after a `rate_limited`. A `rate_limited` answer is retried up to four attempts in all, 20, 40 and 60 s apart: the key allows one request at a time, and on 2026-12-01 a slow call held that slot about 90 s, so five healthy models read `rate_limited` (row 1d742c98). |
| Claude seats | the Claude Code model picker (`/api/model_selector/code` through the proxy) | `claude -p` with this check's own client key `forge-check` (vault item "teamclaude client key forge-check", on `fable.allow`), a one-line system prompt and no tools: about 530 input tokens each. `modelUsage` must name the model asked for; a rewrite to another model counts as did not answer. |
| Nebius | `GET /v1/models` with the vault item "Nebius Token Factory API key (palace)". Free: Nebius bills serverless inference per input and output token (docs.tokenfactory.nebius.com, billing policy), and a list spends none. | **never probed**: every Nebius call that answers is a paid completion |
| Local | running user and system units and docker containers whose names look like a model server; katana's ollama tags | the host feed's state (fresh within 15 min); the embedder's `/health`; openWakeWord's Wyoming `describe` |
| AI vendors (keys in the vault) | the vault's item **names**: every item holding a password whose name or URI host matches `vendorScan.patterns` (AssemblyAI, NVIDIA, Gemini, fal, Deepgram, ElevenLabs and about 60 more) | one free authenticated call per `vendors` row, with that row's key in its configured header: a read-only list (AssemblyAI transcripts, Gemini models, fal models) or two output tokens (Featherless, NVIDIA: each on credit, one such call per provider; a second fails as `second paid call`). Before each probe the same request goes out with a well-formed wrong credential (the real one with its last characters shifted within their class) and must be refused as unauthenticated (401/403, free); an endpoint that answers any key of the right shape fails as `accepts a bad key`. The answer must have the configured array. A GET gets one retry; a POST never (no second charge). Redirects are refused, so a key never follows one to another host. |

**The vault is read only when it is already unlocked.** It never prompts. A locked vault means that source is "not read" (warn), never a popup at 04:50. `bw` can take about 30 s, so the read is allowed 90 s. Both vault items now have this check as one more reader.

**AI vendors** (added 2026-11-17 after JP at 07:43, plan-chat 2414: "The forge is missing assembly ai?"):
- A matching vault item must be either a `vendors` row, the Nebius key above, or accounted for in `vendorScan.accountedNames` / `accountedPatterns` with a reason (a web login with no API key, the gateway's own credentials, teamclaude credentials, a dead key). Anything else fails as `vault:<item name>`. The gateway's credentials sit in name lists labelled `gateway-only:`, such as its master key, its UI login and its Anthropic API key. Claude and the gateway's own models are served through the gateway's keys, never probed directly, so no `vendors` row may name them, and a test on the real config holds that (row 1d742c98, 2026-12-01). That is the mechanism that would have caught AssemblyAI.
- **Identifiers are not keys** (Sen 2026-12-17, PR 199). Some items hold an identifier in their password field: forge-gateway's four palace federation ids (`deploy/palace-ids.sh`). `vendorScan.identifiers` lists each by its exact name with the shape its value must have.
  - The shapes are `ID_SHAPES` in `forge-models.mjs`, the same ones forge-gateway's `check-env.sh` checks: `fdrl_…`, `svac_…`, `wrkspc_…` and a lowercase UUID.
  - The collector reads each password against those shapes and keeps only the shape's name. The value never leaves it.
  - An item counts as an identifier only when it is listed and every item with that name holds its declared shape. A shape alone exempts nothing; a listed name holding anything else fails as `vault:<name> (not its declared id shape)`; an unknown shape name is a config error.
  - **Known gap: the organization id.** A UUID cannot be told apart from a UUID-format vendor key by its shape. We checked whether the item's value is one of the organization ids teamclaude already holds for its seats, so it could be matched against a known value. It is not (measured 2026-12-17 05:26, by shape name and match result only). So that one item is declared a plain `uuid`.
  - What that leaves open: if someone stored a real key that happens to be a lowercase UUID under an item whose name, once surrounding whitespace is trimmed, is exactly `forge-gateway palace organization id`, this check would take it for the identifier and not flag it. A UUID-shaped value under any other name is still flagged, including one that differs only by inner spacing.
  - "The value never leaves" covers this identifier listing only. The vendor probes still send each listed vendor its own key, on purpose, and an item's name is printed (or shown as `(unrecognized name)` when it looks like a secret). Every name in `accountedNames` carries the same kind of risk, without even a shape check.
- The search space is the pattern list. A vendor whose name and URI match none of the patterns is not seen; add its name to `patterns` when you add its key.
- A row with `"probe": null` (IBM Bob: no free read-only call) is listed with `reachable: null` and its reason, and never counts as dead.
- `vendorsWithoutKey` lists the vendors asked about that have no key (Deepgram, ElevenLabs, Groq, …) so the page answers "is X missing?" too.
- `vendorScan` patterns are a restricted language (literals, classes, anchors and alternation; no quantifier at all, at most 40 characters), so a pattern cannot hang the check; one outside it fails as config.
- Only item names leave the vault listing; passwords are dropped as the list is read, and a name that looks like a secret prints as `(unrecognized name)`.

**No paid call** (the owner's order, 2026-12-26 09:28: "stop using azure completely and check to make sure we have nothing spending money after 0 credit"):
- **Azure is off.** No `az` login, no Foundry deployment read, no Azure Speech, no read of xreview's Foundry config. A vendor probe to an Azure or Microsoft cloud host is refused (`azure off`): the host is normalised first (WHATWG parsing lowercases it, maps IDN and fullwidth forms, decodes `%2e`; trailing dots are stripped), then matched against the suffixes in `AZURE_SUFFIXES` (azure.com/.net/.us/.cn, microsoft.com, microsoftonline.com, windows.net, azure-api.net, azureedge.net, azurewebsites.net, azurefd.net, cloudapp.net, trafficmanager.net, azurecontainerapps.io, msappproxy.net, microsofttranslator.com). It is a string test with no DNS step: **a custom domain CNAMEd to an Azure endpoint is not seen** (the residual; a reviewer of a new `vendors` row checks where its host points). An IP literal is refused for every vendor probe unless it is a private address and the row sets `"local": true`. A non-vault `auth` is `bad probe spec`; `entra` is `azure off`. A gateway route whose provider names Azure, Foundry or Microsoft, or whose upstream is `azure/` or `azure_ai/`, is never probed, and while the gateway still enables one the check **fails**: `Azure is off (2026-12-26) but the gateway enables: foundry/…`. It clears when forge-gateway turns those routes off.
- **Gateway probes only where a call costs nothing.** `forge-direct.json` `probeProviders` names the providers whose routes are answer-probed, each with its reason: `local` (the fleet's own ollama and llama-server hosts). A paid provider still on credit may be added with `"one": true`: then only its first enabled model by name is probed, with exactly one attempt (no retry on a timeout, an upstream error or a 429: a retry can bill twice). No provider naming Azure, Foundry or Microsoft, and no Claude, can be listed; a bad entry fails as config. Every other route (Nebius, Bedrock) is not probed and is counted on the line: `not probed (paid, no free call): nebius 19, bedrock 3`. It is never counted dead.
- **Vendors:** a GET probe is a free authenticated list; a probe with a body is an inference call.
- **One paid call per provider per run**, one count across both paths: the gateway's `one: true` probe takes its provider id, and a vendor inference probe takes its provider id (`provider`, else `id`, lowercased to letters and digits) and its host with port; a second call holding any taken key is `second paid call` (vendor) or `not probed: one per provider` (gateway) and is never sent.
- **vendorScan's `azure|foundry|cognitive` accounted pattern** accounts for every vault item whose name matches, so a new Azure key in the vault never surfaces as unlisted. That is intended while Azure is off (its keys are kept and never called); it hides nothing the check would call.
- The wrong-credential control is refused before any work, so it costs nothing.

**States:**
- **fail:** a reachable model is unlisted; a probed one did not answer, or left the seat catalog; the gateway still enables an Azure route; a bad `probeProviders` entry.
- **warn:** a source could not be read (each is named); a desktop host is asleep. Katana's failed probe is then not counted as dead. Also warn: a model unlisted on purpose. That is a gateway registry row with `enabled: false` and a non-empty `disabled_reason`, which accounts for its upstream (a Nebius id). `disabled_reason` is a **code**, compared exactly: `no-published-price`, `upstream-deprecated`, `cost`, `quality`, `duplicate`, `policy`, `awaiting-key` or `other`. `awaiting-key` comes from forge-gateway #47, where a provider ships off until its vault item exists and its models inherit the reason (row 1d742c98, 2026-12-01). The line names the model with its code (`unlisted on purpose: nebius:<id> (no-published-price)`). Any other value still accounts for the model, but prints `reason not shown`: the line never prints free text from the registry (the lead's ruling on PR 102). A human note, if wanted, goes in a field the check does not read, such as the row's `note`. A disabled row with no reason accounts for nothing (fail). Added 2026-11-24 (row 1d742c98): Nebius publishes no price for its `-fast` tier, so it cannot get an enabled row.
- **warn, accepted until a date:** a red named in `forge-direct.json` `accepted` (`{id, until, code, row}`; row 1d742c98, Sen 2026-11-30). The id is the entry's exact id as the line prints it, before ` (`. `until` is a real calendar date-time with a zone (`YYYY-MM-DDTHH:MM[:SS]` then `Z` or `±HH:MM`, at most ±14:00), at most 31 days ahead. Every field is checked by round trip, so `2026-11-31` is refused rather than read as December 1. `code` is from the `disabled_reason` list, and `row` is the 8-character Flow id of the row that removes the red. The line names every one: `accepted until a date: foundry/o1 (deployment failed; other until 2026-12-08, row d0b8aa46)`. After `until` it fails again, with `acceptance expired: <id> (<date>)`. An entry with any field missing or invalid (the id, the date, the code or the row) accepts nothing and fails as a config error. The line names the config path, and every bad entry by its index and id (`in …/forge-direct.json: accepted[2] (id nebius/m)`). Valid entries beside it still apply. So no red becomes a standing exception.
  - **An id gone from its provider's catalog** (Sen 2026-12-22): `code` `left-catalog` plus `left`, the date it left (`YYYY-MM-DD`, a real date, not after today and not after the review day), with `until` as its review date and `row` the Flow row that reviews it. It covers that id's `not_found` red only: any other error on the same id still fails, and an id with no entry of its own (a fifth disappearance) still fails. The line names each: `accepted until a date: nebius/minimax-m3 (not_found; left the catalog 2026-12-22, review 2027-01-21, row 63aa095e)`. The four Nebius ids that answered at 04:55 on 2026-12-22 and read `not_found` from 11:24 (glm-5.2 from 14:26) are listed this way; `expectedWhileStop` is empty again since forge-gateway #94's cap went live (14:20 that day), so Nebius `auth` reds fail.
- **warn, expected while a provider's key is stopped:** a gateway probe of a provider named in `forge-direct.json` `expectedWhileStop` (`{provider, errors, until, row, ref}`; Sen 11:2x 2026-12-22: money's Nebius STOP, the key paused until forge-gateway #94's lifetime cap lands, row 6c693fa3) that fails with one of `errors` warns. The line lists every one: `expected while nebius STOP (6c693fa3/fg#94) until 2027-01-05: nebius/hermes-4-405b (auth), …`. Only the named errors are expected (`auth` for Nebius), and never `not_found`: an id gone from the provider's catalog is not explained by a stopped key, so it stays red. `until` follows the acceptance rules (a real date-time with a zone, at most 31 days ahead), so the row cannot outlive the STOP unseen. After it the reds fail again, with `STOP expectation lapsed: nebius (6c693fa3/fg#94, <date>)`. A row with any field missing or invalid, or one naming `not_found`, expects nothing and fails as a config error (`expectedWhileStop[0] (nebius)`). Remove the row when the STOP lifts.
- **warn, no live seat:** when `/teamclaude/quota` reads `live_seats: 0`, the Claude models are not probed, and the line says `not read: Claude models (the pool has no live seat)`. With no seat, every probe fails, which says nothing about the models. Every Claude model read `error` in the 04:50 runs of 2026-11-25, 26, 28 and 29 (the "seat probes" red); whether the pool was dry each time was not recorded. If the pool cannot be read, the models are probed as before.
- **ok:** every listed model answered, and nothing reachable is unlisted.

**When it fails on an unlisted model:**
- A gateway-capable cloud model goes in forge-gateway's `registry/models.yaml` plus the code allowlist (`azureModes` or `nebiusModes`), through that repo's gate. If it must stay off, add it there with `enabled: false` and a `disabled_reason` code from the list above: the line turns warn and names the code.
- Anything else is a row in `scripts/checks/forge-direct.json` here.

**The page:** `data/forge/direct.json` (`forge.direct/v1`, 0640, temp file then rename) carries each direct row with its result from last night. Vendor rows come first (`route: "vendor"`, with `provider`, `modality`, `tier`, `policy` and `vault`, the item name, never its value), then `vendorsWithoutKey` and `vaultAccounted`. The plan lane renders it on Hearth › Forge.

**Unit environment:** the Claude probes get `NODE_EXTRA_CA_CERTS` set to the seat CA explicitly, and every child loses the caller's `CLAUDE_*`, `NODE_*` and `SSL_CERT_*` variables. A run by hand therefore sees what the timer sees; the first timer run failed all 15 seats before this was done (PR 90). Prove a change with `systemd-run --user --wait --pipe` and the unit's PATH.

### pool-quota

The line is the per-seat picture: which seats can serve now, and when each barred seat comes back. A lane reads it
before treating a "usage limit" notice as a wall: a notice names one seat, and the proxy moves to the next one.
(Sen 2026-11-19: the lead's session drew six per-seat notices in 18 h while this line read "5h 45-99% left". That was
the five-hour capacity of seats whose week was already spent, so it could serve nothing.)

- **The thresholds are the proxy's own** (fleet row d313214f, 2026-12-28): read from `GET /teamclaude/status` on every run and resolved the way the proxy resolves them: `switchThresholds.<bucket>`, then `switchThresholds.default`, then the bare `switchThreshold`. The five hours use the `unified5h` threshold, the week the `unified7d` one. Before this the check hardcoded 97 % and 98 %: on 2026-12-28 04:31 it read `serving 0 of 8 seats` (a wall) while the proxy, switching 5 hours at 100 %, served one seat at 5h 98 %, week 60 %. When the thresholds cannot be read (the status does not answer, or holds no number in (0, 1] for a bucket) the line says `switch thresholds unreadable (<why>): the old 5h 97% / week 98% rule`, those literals decide, and the line warns.
- **A seat's own threshold comes first** (#409; #242 r1): the proxy gates each seat on `thresholdFor(bucket, account)`, and the status sends each seat's override as `accounts[].switchThreshold`. The check resolves it per seat the way `resolveSwitchThreshold` does: the seat's bare number, else its table entry for the bucket (`unified5h`, `unified7d`), else its table `default`, else the fleet value above. An entry outside (0, 1] is dropped, as the proxy's sanitizer drops it. The seat's states, its return time and the comparison with the proxy below all use it. A seat the status does not list takes the fleet value.
- **Seat states** (seats not disabled and `active`):
  - **serving**: week known and under its switch threshold, five hours under theirs (the proxy's own rule). Shown with both numbers.
  - **5h-full**: the week has room but the five hours do not. Shown with the 5h reset.
  - **week-spent**: the week is at or over its switch threshold. Shown with the time it serves again: the weekly reset, or the five-hour reset when that is later and the five hours are full too (`?` when either blocking reset is unknown).
  - **unknown**: the weekly use is not reported (missing or not a number). Named, and never counted serving or spent: missing quota is not evidence of exhaustion, and a retained reset never becomes a "back at" time.
- **The count:** the seats the line names as serving. The proxy's `live_seats` never overrides it. When the two disagree, the line says `proxy reports N live, the seats read M serving`, and the line warns.
- **A seat counted differently is named** (the status's per-seat `unavailable`, null when the proxy would route to it): `proxy serves <seat>, the check reads it <5h-full | week-spent | weekly use unknown | not active>`, or `the check reads <seat> serving, the proxy does not (<its reason>)`. Either warns. Seats are matched by their full name, so two seats sharing a local part keep their own verdicts. A seat the status does not list is not compared.
- **Times:** every time carries the host's zone (`Thu 20:59 PST`). Seats whose resets fall in the same minute share one entry. A missing or insane time prints `?` and sorts last. The exception is the touches list, whose times keep #108's form (`HH:MM` today, `Sat 14:00` on another day).
- **Names:** the local part of the address, reduced to `[A-Za-z0-9._-]`; an empty one prints `?`.
- **fail:**
  - no seat serves and no seat's week is unknown: a real wall. The line names the first seat back. The 2026-11-19 shape, every week spent and every 5h window empty, fails with or without `live_seats`;
  - the proxy serves no seat at all: the status names every seat the check reads serving as one it does not serve (`unavailable` set), it names no active seat as one it serves (`unavailable` null), and `live_seats`, when reported, is 0. It is a wall too: the line says `the proxy serves none of the seats read serving: a wall` and names each seat counted differently. A seat the proxy serves that the check reads otherwise (week unknown, or 5h-full by a stale bucket) keeps the line a warn, with its disagreement named;
  - the endpoint does not answer, or it answers with anything other than exactly one JSON document holding the aggregate numbers.

  A fail line never carries `a seat notice is not a wall while a seat serves`; it ends `next run in 15 min · owner teamclaude lane`.
- **warn:**
  - exactly one seat serves;
  - no seat is known to serve but some seat's week is unknown;
  - the proxy's `live_seats` disagrees with the named count, or a seat is counted differently (named);
  - the switch thresholds cannot be read (the old literals decided);
  - the servable five-hour headroom (`aggregate.fiveHour.servableRemaining`; the raw figure when the proxy reports none) is under 0.15;
  - weekly-shared remaining is at or under 0.15;
  - a seat bucket's `resetAt` is more than 15 minutes in the past and it still shows usage. The numbers have stopped updating; that is the stale data JP named;
  - a seat's keep-warm touch came more than 60 s after its reset (`touch late: <seat> +Ns`), or its reset is more than 60 s past with no touch, whatever its note says (`touch missing: <seat>`).
- **No weekly fail at a pool figure:** the per-seat week state replaces it. A lane holds on "0 serving", never on a pool percentage (the lead's ruling on PR 95 round 4). Seats are used to the end of their week; the 7-day switch threshold has been 1.00 since JP's 2026-11-15 10:03 change.
- **Touches** (row f8f91adf; the lead's ruling on PR 108): every seat is listed in one of three forms:
  - `reset HH:MM, touch HH:MM, lag Ns`, for a known reset;
  - `reset unknown, slot HH:MM starts it`, for a cold seat its morning slot starts;
  - `reset unknown, no touch planned (<why>)`, for a seat with no slot.

  A reset that is not today carries its weekday. `stagger off` is printed when the stagger is disabled.
- **The weekly reset** (`aggregate.weeklyShared.nextResetAt`) is printed as `week resets <day> <mm-dd> <hh:mm> <zone>` whenever the proxy reports a sane one.
- Seats that are not `active` are listed, and are not counted as serving.
- **Example:** `CHECK pool-quota warn · serving 1 of 6 seats: claude5 (5h 79%, week 86% used); week-spent, back: claude4 Mon 16:59 PST, claude3 Mon 23:00 PST, claude6 Thu 11:00 PST, claude2 Thu 20:59 PST, claude Fri 12:00 PST; 5h servable 3% (raw 89%), week 2% left (one seat serves; 5h servable under 15%; week at or under 15%), week resets Mon 11-30 16:59 PST, touches: …, at 06:22 PST · a seat notice is not a wall while a seat serves · next run in 15 min · owner teamclaude lane`

### proxy-wrapper

- **What runs.** `proxy-probe.sh` runs on each host, locally or piped over `ssh <host> bash -s`. It prints `proxy=<code> wrapper=<state> claude=<running claude CLIs> direct=<those connected around the pool>`. The check requires the probe to exit 0 and to print exactly one well-formed line; anything else counts as unreachable.
- **The wrapper is judged by identity and never run.** Running an unknown `~/.cargo/bin/claude` could start a real session or change state. Instead, the probe compares the wrapper's sha256 with the reviewed wrapper (`scripts/claude-wrapper.sh` at the installed commit, which `install.sh` places beside the checks). The repo's tests prove that the reviewed wrapper exits 69 when its proxy is down.
- **Wrapper states:**
  - `refuses`: byte-identical to the reviewed wrapper.
  - `wrapper-<sha8>`: any other file, for example the pre-#66 wrapper that fell back to the host's own login.
  - `envsh-pool`: katana's case. There is no cargo wrapper, and the cc switcher's `env.sh` is **read, never run**. The probe walks its lines in order with byte semantics (`LC_ALL=C`, splitting on space and tab only, as bash does), applying each `unset` and each literal `export NAME=value`. The result leaves `HTTPS_PROXY` and/or `https_proxy` (Node reads the lowercase one first) exactly at `http://127.0.0.1:3456` or `https://<token>@10.0.6.145:3443`, with any other set one also at the pool. The value carries a client key, so it is compared in the probe and never printed.
  - `envsh-off`: `env.sh` leaves the proxy anywhere else, or unset.
  - `envsh-bypass`: the proxy is the pool, but `NO_PROXY`/`no_proxy` holds `*` or an entry that, by NO_PROXY host rules (equal or parent domain, the parent rule applied even without a leading `.` as curl does: claude here is a Bun binary and Node's narrower rule may not hold, so this errs toward a warn; a `:port` read first, and a numeric port other than 443 cannot match; `*` alone matches everything and a leading `*` matches any suffix (Node's rule); entries split on commas and blanks, and any other non-ASCII byte in the list makes the file unverifiable; case-insensitive; never expanded as a file name), matches a host claude calls: `api.anthropic.com`, `console.anthropic.com`, `statsig.anthropic.com`, `mcp-proxy.anthropic.com`, `claude.ai`. Those calls would skip the pool.
  - `envsh-unverifiable`: `env.sh` has a line other than a comment, `unset NAMES` or a literal `export NAME=value` (a conditional, a `$`, a substitution, a `source`, or an unquoted value bash would expand: braces, `~`, `*`, `?`, `[`), or it leaves one of `HTTPS_PROXY`, `https_proxy`, `NO_PROXY`, `no_proxy` to whoever runs claude. Either way its effect cannot be known from the file alone.
  - `none`: neither a wrapper nor `env.sh` exists.
- **What the running claude CLIs do.** The probe also finds every running claude CLI by its executable path (`…/claude/versions/…`, never by name) and reads its established connections with `ss`. Through the pool, every HTTPS call is a CONNECT to the forwarder (`127.0.0.1:3456`) or to the VM on the LAN. A claude process connected to a **public** address on port 443 is going around the pool, whatever PATH, wrapper or settings started it. This is what catches a shadowed PATH or a stray `--settings`. Reading `/proc/<pid>/environ` is not enough, because `~/.claude/settings.json` sets the proxy inside claude after it starts. Live control on 2026-11-14: a `curl` copied under a `claude/versions/` path, fetching a public URL, was counted (`direct=1`), and was no longer counted once it ended. If the connection listing itself fails, the probe reports `direct=unknown`, which warns; it never reads as 0.
- **fail:** this host's own forwarder does not answer, since familiar carries the fleet; or the reference wrapper is missing (reinstall).
- **warn:** a claude process is connected around the pool; another host's forwarder does not answer; a host is unreachable or its probe output is garbled; a host's wrapper is not the reviewed one or is not executable (`wrapper-notexec`; PATH would fall through to the native claude); its `env.sh` is unverifiable; or its `claude` could run outside the pool (`envsh-off`, `envsh-bypass`, `none`).
- **Example:** `CHECK proxy-wrapper ok · familiar :3456 200, wrapper refuses, 19 claude running; wakizashi :3456 200, wrapper refuses, 0 claude running; katana :3456 200, wrapper envsh-pool, 2 claude running, at 11:05 · next run in 5 min · owner teamclaude lane`

### forge-keys

- **What runs.** One read-only SELECT batch through `psql` inside `forge-db-1` on ubox0. The answer must reach its `END` marker and hold exactly one numeric `KEYS`, `UNKNOWN` and `REFUSED` row; every other row must be a well-formed `OUT` or `IDLE` row. A cut-off or malformed answer is a fail, never a clean result.
- **Aliases and model names are reduced to `[A-Za-z0-9._:/-]` in SQL**, with anything else replaced by `?`, so a `|` or a newline in an alias cannot break the row protocol. Rows are counted, not inferred from their text; an empty alias shows as `(no alias)`.
- **"Spent" and "used" mean `status = 'success'`.** LiteLLM also logs a refused call (a key denied a model) as a `failure` row. Before this rule, the check flagged two of our own denial probes as spend.
- **warn:**
  - in the last 30 days, a key spent on a model outside its allowlist (a key with an empty `models` list is unrestricted in LiteLLM and never counts);
  - a key older than 30 days has not been used in 30 days (a prune candidate);
  - a key that is not active, not deleted and not the master spent something in the last 7 days.
- **Informational:** refused calls by inactive keys in the last 7 days, and how many of those came from deleted keys. Someone trying a revoked key shows up here.
- **fail:** the database cannot be read, or its answer is incomplete.
- **Example:** `CHECK forge-keys ok · 12 active keys, none outside its allowlist, none idle 30 days, no unknown spenders, refused calls by inactive keys in 7 days: 11 (4 by deleted keys), at 10:18 · next run tomorrow 07:20 · owner teamclaude lane (gateway: palace-nemotron)`

### local-model-share

- **What it reads.** The gateway's routing (`registry/routing.yaml` in the gateway checkout, the seed of the live routing; `CHECK_LMS_ROUTING` overrides it) for every alias marked `mechanical: true` (rule local-first: its chain starts on a local model), and one read-only SELECT on LiteLLM's spend log through `psql` inside `forge-db-1`: the last 7 days' successful calls and their `total_tokens`, by the alias asked, the deployment that served and the key alias (`user_api_key_alias` in the call's metadata, a name). No key, key hash or token value is read.
- **Which alias a call asked for:** `model_group`, or for a call the router moved on by fallback, `original_model_group`, trusted only with `attempted_fallbacks >= 1` (as in forge-keys). **Who served it:** a deployment `<provider>/<model>`, or an alias, whose first chain entry serves.
- **The line** gives, per key (its key alias, one per caller; `(unknown)` for a call with none), `<key> <local>/<paid> calls <local>/<paid> tokens <calls %>/<tokens %>` local, then `fleet total` in the same shape (`k`/`M` from 100000; `-` for a share of nothing). Only calls on a mechanical alias count. Keys that pay come first, by paid tokens. A paid call is also named first as `key→alias ×n calls, t tokens paid` (exact numbers). The line is held to 300 bytes: the paid pairs, then unknown deployments, then the paid calls with a record, then the keys; a list that does not fit names what fits and counts the rest (`+N more`), and room is always kept for the fleet total, and for the top key unless the by-key list has given way (Producers, below).
- **fail (red):** any mechanical call served by a paid provider (`anthropic`, `foundry`, `vertex_ai`: the gateway has no credit on record for the last), without a failed-local record, directly or through an alias whose chain starts there, once a producer of the record is listed (until then this is a warn); any mechanical call served by a deployment of unknown provider, record or not (a provider in none of the check's three lists: local, paid, credit; or a name the routing cannot place), named as `alias→served`; also an unreadable, cut-off or malformed answer, a routing with no mechanical alias, or no gateway host configured.
- **The failed-local record.** The rule allows a paid model only after the local answer failed the task's check. The caller says so on the paid call itself: the request tag `local-failed:<check>` (`metadata.tags` in the body of `/v1/chat/completions`; `<check>` is lowercase letters, digits and `-`, at most 40), which LiteLLM keeps in the spend log's `request_tags`. Such a call still counts as paid, and is shown as `paid after a failed local check: key→alias ×n calls, t tokens`, but is not red. The record is the caller's claim: the check reads that it was made, not whether it is true. Only whether a call has one is read, never the tag's text.
- **Producers: none yet (2026-12-29).** The callers that send the record are listed in the script (`PRODUCERS`, empty). While it is empty every week the check can read is a warn (a fail when a provider is unknown) and says `no caller sends local-failed:<check> yet`, paid calls without a record are named but are not red, and the by-key list gives way to them. A tag that turns up anyway reads `an unlisted caller sends local-failed:<check>`. The expected first producer is `local-jobs.sh`, the job runner that calls these aliases through `local-model.sh`. Its name goes on the list in the change that makes it send the tag.
- **What the record cannot show.** It is read only on calls to mechanical aliases, where the gateway chooses the server, and no mechanical chain holds a paid provider today. A caller that turns to another alias or a Claude seat after a failed local answer is not judged here.
- **warn:** no producer listed (above); or `no call was served by a local model`, so a week with the local GPUs down is not `ok`; or `nothing measured`: the spend log has no successful call in 7 days, or none of its calls was on a mechanical alias (the line says which, with the count). No calls is never `ok` and never a zero share.
- **forge-models** is named at the end of the line, for its verdict only: `forge-models: ok|warn|fail` when its line is present and under 2 days old, else `forge-models: absent (Azure off)` (its timer is off while Azure is off, from 2026-12-26 until 2027-03). It never changes the counts or this check's verdict. A line that names paid calls without a record, or calls of unknown provider, leaves it out: its bytes are for whose calls they are.
- **Not covered:** only calls that reach the gateway. Mechanical work a lane gives a Claude seat (a Haiku subagent) leaves no row here, and an alias marked `mechanical: false` is not judged.
- **Not paid:** a fallback to a credit provider (`nebius`, `bedrock`) is neither local nor paid: it lowers the local share and stays ok while a local model served at least one call.
- **The host** is kept out of this public repo: `FORGE_DB_HOST`, else the one line of `~/.config/teamclaude-checks/forge-db-host`. Only a host name is read from it (letters, digits, `.` and `-`, not starting with `-`), never shell or environment, so it cannot set a test seam; the unit takes no variables from outside.
- **Example (today, no producer):** `CHECK local-model-share warn · by key, local/paid calls tokens, local %: job-a 412/0 388k/0 96%/91% +1 more; fleet total 3532/0 429k/0 99%/99%; no caller sends local-failed:<check> yet, at 05:20, forge-models: absent (Azure off) · next Mon 05:20 · owner: gateway checks`
- **Example (a producer listed):** `CHECK local-model-share ok · by key, local/paid calls tokens, local %: job-a 412/0 388k/0 96%/91%; job-b 3120/0 41k/0 100%/100%; fleet total 3532/0 429k/0 99%/99%, at 05:20, forge-models: absent (Azure off) · next Mon 05:20 · owner: gateway checks`
- **Example (red, a producer listed):** `CHECK local-model-share fail · paid calls on a mechanical alias: job-c→mail-sort ×3 calls, 5120 tokens paid; by key, local/paid calls tokens, local %: job-c 0/3 0/5120 0%/0% +2 more; fleet total 3532/3 429k/5120 99%/98%, at 05:20 · next Mon 05:20 · owner: gateway checks`

### fable-use

- **What it reads.** Fable is a cap inside the shared weekly pool, not an allowance of its own. Every Fable request also draws on the seat's shared week, so a seat serves Fable only while both its Fable cap (`weeklyFable`, Anthropic's `7d_oi`) and its shared week (`weeklyShared`) are under 100 %. A seat whose shared week is spent has no Fable left, whatever its cap reads.
- **Why daily.** Each seat's buckets reset at its own time, so the line is a daily reading of where each seat stands.
- **warn:** no enabled seat can serve Fable. The line names when the soonest seat comes back: for each spent seat, the later reset of its spent buckets.
- **fail:** the endpoint does not answer, or it answers with anything other than exactly one JSON document holding an `accounts` list, or a Fable or shared bucket is present but malformed.
- **Informational:** each seat's Fable cap used with its shared week used in brackets, by the local part of its address; how many seats can serve Fable and which. Seats without a Fable or a shared bucket are named and never counted as able to serve. Disabled seats are left out.
- **Retired (2026-12-08, Flow 6213125e):** the warn for a Fable week "ending unused within 24 h". It treated the Fable cap as credit to spend down. Using Fable spends the shared week, so an unused Fable cap loses nothing.
- **What to do on a warn.** Nothing to spend down. Lanes asking for Fable are refused until the time named. When it recurs, the shortage is shared-week headroom, which the `pool-quota` check and the seat count answer, not Fable use.
- **Example:** `CHECK fable-use ok · Fable cap used (shared week): claude3 0% (0%), claude 30% (100%), claude2 22% (100%), claude4 0% (11%), claude5 25% (99%), claude6 15% (99%); Fable servable on 4 of 6: claude3 claude4 claude5 claude6, at 11:50 · next run tomorrow 07:40 · owner teamclaude lane` (the live quota, 2026-12-08: claude and claude2 hold most of their Fable cap and cannot use it).

### resets-banked

- **The line** is the pass's reset count: `banked: weekly-clearing N (soonest expiry …), 5h-only M (soonest expiry …); spent in 7 days: K`. "Spent" counts every path (pool-dry, rule, operator), from each seat's saved spend times.
- **warn:** a seat holds a reset that expires within 48 hours unspent.
- **Fresh only:** a seat's reading counts only if its `seenAt` is under 2 hours old (the probe runs every 30 minutes). An older reading is named as stale, left out of the counts, and warns; if no seat is fresh, the check fails.
- **fail:** the endpoint does not answer or holds no valid `seats` list (a malformed `resets` block included), or no seat has a fresh reading (the probe is down; a stale count must not read as ok).
- **Informational:** seats without a reading are named.
- **Example:** `CHECK resets-banked ok · banked: weekly-clearing 2 (soonest expiry Dec 10), 5h-only 14 (soonest expiry Mar 9); spent in 7 days: 2, at 07:45 · next run tomorrow 07:45 · owner teamclaude lane`

### gate-host-disk

- **Cadence** (Flow 5b1015ba). The timer runs it every 4 min, at :01, :05 ... :57, with `AccuracySec=15s` and no
  random delay, so two runs are at most 4 min 15 s apart (test: CADENCE). It was hourly at :41 until serialhub fell
  from 20.6 G free (05:41) to 7 G (06:14) on 2026-12-30 between two readings. The cheap part, one `df` per host, runs
  every time; the consumer read (docker, `du`) runs only on a host at warn or worse, and at most once an hour per host
  (below). A run that is still going when the timer
  fires again is not started twice (a oneshot service). The summary calls the result stale after 20 min: one run
  reading three hung hosts takes about 16 min. The 2-min `plan-gate-hosts` reading was looked at and not used: its
  disk figure is heavy-run's `df` of the filesystem its queue command runs in (the home dir, not `/` by contract) in
  0.1 G steps, in another project's data file; the check's own ssh already reads `/` with one `df`, so the faster
  cadence adds no ssh connection of a new kind.
- **What it reads.** On each host, `df -Pk /`: the Available column, the space a non-root build can use.
- **When it reads consumers.** Only on a host under the warn line, so a healthy run costs one `df` per host, and at
  most once every `CHECK_DISK_CONSUMERS_MIN` minutes (60) per host (#251 C1: at the 4-min cadence the read ran 15
  times an hour on exactly the hosts that are tight, 66 to 103 s a run). A host is read again sooner only when its
  level worsens into a worse band: runway, then under 25 G, then under 10 G. In between, the line repeats the last
  read's top three and its notes, and says when it was taken: `~/.cache 9.0G (consumers at 10:42)`. The reads are
  kept in `<state>/gate-host-disk.consumers`, one tab-separated line per host (host, epoch, band 1-3, note flags, up
  to three KiB/label pairs), under the readings' lock and read as strictly as they are. Each label must be one the
  probe prints. A missing, corrupt, duplicated or future entry, or a run without the lock, reads now (test:
  CONSUMERS). Each
  consumer read is bounded (`timeout` with a KILL 5 s later) and runs at nice 15 and idle I/O priority (`ionice
  -c3`); a host without ionice says "(no idle I/O priority)". For docker that priority is the client's: the work
  the running daemon does for it runs at the daemon's own priority. They are:
  - `docker images`: one sum of every image, read from `docker image ls` by ID and size alone. Sizes are unpacked;
    an image listed under several tags counts once, and layers shared between images count once per image. The line
    is public, so it names no docker name of any kind: no repository, registry, tag or compose project is read or
    printed;
  - the docker build cache (`docker system df`);
  - each existing dir in `CHECK_DISK_DIRS`. The default is `~/.cache ~/.claude/projects /var/lib/llama-dev/models
    ~/models`, `du -xsk`. A dir confirmed not there (its parent can be entered and does not hold it) is skipped; one
    behind a parent the probe may not enter is unread. A `du` that exits non-zero (a subtree it could not
    read, a timeout after its first line), or an answer that is not exactly one terminated `<KiB><tab><dir>` record,
    gives no size for that dir, and the host is marked "(dir unreadable)". Notes stay with the host that sent them.
    At most 62 dir entries (more fail before any ssh).
  - The check reads only the labels the probe prints: `docker images`, `docker build cache`, and each
    `CHECK_DISK_DIRS` entry exactly as configured, and each dir is printed exactly as configured: the operator's
    configuration is the publication boundary, so a dir named there is public (the no-name rule above is about what
    docker and the hosts report). An older probe's `docker image:…` or `docker compose:…` line
    folds into `docker images`. Any other label, more than 64 consumer lines, or a label whose sum reaches 10^15 KiB
    makes that host UNREAD, and nothing of the label is shown. A label sent twice is summed; equal sizes are ordered
    by label (C byte order). Each note is said once, however often a host sends it.
  - A docker that is installed but cannot be read is named "(docker unreadable)", and so is one read only in
    part: any docker read that exits non-zero, an image row that is not one full ID and one size, a size that does not parse
    (on every row, a repeated image's too), a `system df` row of an unknown type or of 1 PB or more, a docker
    total (every counted consumer together) of 1 PB or more, a blank record anywhere in an answer, an answer
    whose last line is unterminated, a `system df` without its Build Cache row. The entries it did read are still named. A host without docker (gpu0
    on 2026-12-23) has no docker entries.
- **The runway** (Flow 20e1c2e9, Sen; 2026-12-25 02:22-02:55 gpu0 went from 20.8 G to 14.2 G free under a wave of
  gates, and an hourly level said only "under 25G" both times). Each run keeps every host's reading in
  `gate-host-disk.free` in the state dir, one `<host> <epoch seconds> <KiB free>` line per listed host; a host left
  unread keeps its last line. The file is read and written under `gate-host-disk.free.lock`, held from before the
  read to after the write: a run that cannot have it at once (another run in flight) rates nothing and writes
  nothing. The lock path must be absent or a regular file (a FIFO there would block the open itself); the clock is
  read after the lock is had and again for each host just before its probe (df is the probe's first read), so each
  reading carries its own time and a slow host never lends its delay to the next one's rate; a stored reading
  stamped later than the new one is kept, never replaced by an
  older one, and so is a stored reading under 10 min old (Flow 5b1015ba): at a run every 4 min, replacing it every
  run would always leave a reading too young to rate from. The first reading 10 min or more after it replaces it,
  so the rate is always taken over 10 to about 14 min. The next run takes a rate only from a reading 10 min to
  3 h old that was higher than now. If the host would reach the fail floor within `CHECK_DISK_RUNWAY_H` hours
  (default 3, 1 to 99, its end included) at that rate, it warns, even above 25 G, with
  `, falling 12.0G/h (10G floor in about 1h30m)` after its consumers; a fall under 0.05 G/h reads `<0.1G/h`, never
  0.0. The probe is told the level under which the host warns this run (the warn line, or the higher level its last
  reading gives), so a host that warns by its runway is named with its consumers like any other. A host already under
  the floor fails as before, without the clause. No rate, never a guessed one, from: a reading under 10 min or over
  3 h old, one from the future, a rise, a line that is not three plain fields for a listed host, a host named more
  than once (any line whose first whitespace-separated field is that host counts, malformed or unterminated too), a NUL (made a visible
  byte before bash reads it), an unterminated last line, a file over 16 KiB (read whole or not at all), or a state
  path that is a symlink (left as it is: never read, never written through, never replaced; the new file is renamed
  with `mv -T`, so never moved into a dir a link names).
  The file is replaced by a rename, so a failed write only costs the next run its rate. The state dir is the
  account's own (as for every `.line` file): the lock and the checks guard against overlapping runs and a damaged
  file, not against another writer with the same account. `CHECK_DISK_NOW` (epoch seconds, or `@FILE` read at every reading) is the clock for tests; a bad clock or runway value
  fails before any ssh.
- **UNREAD.** The answer is taken as bytes: a NUL becomes a visible byte before bash reads it (bash drops NULs,
  and the digits around one would join), and trailing lines are kept, so a NUL or a blank line anywhere breaks the
  shape below. At most 64 KiB of an answer is read (and one byte more): a longer one is "UNREAD (answer over
  64 KiB)", and nothing of it is shown. The transport is read next: a timeout (124, or 137 after the KILL) or ssh's own failure (255) is
  "UNREAD (no answer)", and any other non-zero exit is "UNREAD (no free-space reading)", whatever was printed
  before it. Then the whole answer: its first line must be `free_kb N size_kb N` with a size above 0 and free not
  above it, else "UNREAD (no free-space reading)"; every later line must be a `use`, a `note`, or the closing `end`, which must be last and end in a
  newline, else "UNREAD
  (answer not in the probe shape)". That covers a cut-off answer, and a consumer line from a host above the
  warn line (the probe reads none there). None of these is ever counted as ok.
- **The probe** is `gate-host-disk-probe.sh`, sent over ssh's stdin (BatchMode, 8 s connect timeout), so nothing is
  installed on the hosts. It reads `/` only from a `df -Pk /` that exits 0 and prints exactly its header and one
  six-field record mounted on `/` that can be true: Capacity `N%`, a size above 0, Used plus Available within it. A
  negative Available (root's writes into the reserved blocks) is read as 0 free, so that host fails. The capture must be exactly those two lines, each terminated, with no NUL anywhere. Anything else exits 3
  with nothing printed. A dir entry in `CHECK_DISK_DIRS` is at most 100 characters. It runs on the host under its own
  deadline (`timeout -k 10 240`), inside the local 300 s bound on ssh (KILL 10 s later).
- **Example (live, 2026-12-22 16:42, run by hand from the repo):** `CHECK gate-host-disk warn · gpu0 19.0G free, under 25G: ~/.cache 14.6G, ~/.claude/projects 10.4G; gpu1 14.5G free, under 25G: /var/lib/llama-dev/models 21.8G, ~/.claude/projects 10.4G, ~/.cache 8.9G; serialhub 56.3G free, at 16:42 · next run in 1 h · owner teamclaude lane` (then hourly; now `next run in 4 min`). gpu1's largest docker entries that hour were an image repository at 7.9G and the build cache at 7.5G, below its top three.

### request-pull

- **What it copies.** Only regular files named `requests-YYYY-MM-DD.jsonl` from the VM's `~/.config/teamclaude-requests/` (src/request-ledger.js, PR 132): no symlink, directory or other name. Each record is one finished request: time, seat, client, session id, model, method, route label, status, ms and token counts; no prompt or answer text.
- **Two steps.** First `rsync -rtc --no-links --delete` over ssh (BatchMode, 8 s connect timeout) mirrors the VM's day files into `requests/.staging` (0700); a transfer that fails stops there and the copies are untouched. Then each staged file is promoted into `requests/` by a copy to a temporary name and an atomic rename, when it is a new day or starts with exactly the bytes of the copy and is longer. Copies are 0640 in a 0750 directory, like the usage ledger; a file removed on the VM stays here.
- **Never rewritten.** The VM's ledger only appends, so a VM file that is shorter, the same length but different, or changed at its start was rewritten there: the run warns with the file and both sizes, and the copy is kept byte for byte. `-c` (checksums) makes rsync see a same-length rewrite within the same second.
- **Trust.** The VM is not trusted beyond rsync's own receiver checks, so rsync older than 3.4.0 (the malicious-sender fixes, CVE-2024-12084..12088) is refused. Only the last 4 KB of what the transport prints is kept (the other side decides how much it prints), and it reaches the CHECK line only as plain characters on one line. The destination's parents belong to this user, and the destination must be owned by it; the lock is a `flock` on the destination directory itself (a second run waits 60 s, then warns).
- **Example:** `CHECK request-pull ok · 1 day files in …/usage-ledger/requests, requests-2026-12-11.jsonl has 2140 lines, +738193 bytes this run at 09:04 · next run in 5 min · owner teamclaude lane`.

### usage-ledger (and the sampler, usage-sample)

- **The ledger.** One JSONL file per local day under `~/Projects/plan.realm.watch/data/usage-ledger/` (plan data, not scratch). The directory is 0750 and its files 0640, and the folder carries its own `.gitignore`. Every line has `t`:
  - `sample` (every 5 min, `v` 2):
    - `ok:true` only when every collection it stands on is present (quota `live_seats`, `accounts`, `aggregate`; status `accounts`, `server`, `sessions`, `clients`; events `events`) and no reply carries `ok:false`. Otherwise it is `ok:false` with `error` naming what failed or was absent: unmeasured, never zero.
    - `live_seats`.
    - `agg`, the pool's `fiveHour`, `weeklyShared`, `weeklySonnet` and `weeklyFable` buckets (`u` used, `rem` left, `resetAt`).
    - `seats[]`, by the local part of the address: each seat's `b` buckets as above, `tok` cumulative tokens (`in`, `out`, `cr` cache read, `cc` cache creation, `req`), `inFlight`, `sessions`, `unavailable`.
    - `clients[]`, per client host: `req`, `in`, `out`.
    - `sessions`: `known`, `active` and `tok` (with `ctx`, the live cached context).
    - `items`: per session, the harness session id and flat token sums only (`session`, `active`, `req`, `in`, `out`, `cr`, `cc`). It is filled only when the proxy itemises sessions (`proxy.sessionDetail`), which stays off (Sen 2026-12-02 20:14); otherwise `null`.
    - `wall`, the wall as this sample saw it: `open` (`null` on a failed sample) and `since`, when the open wall started.
    - `proxy`: its `version`, `label`, `startedAt` and `pid`.
  - `event`: each proxy event once (`quota-429`, `near-limit`, `switch`, `exhausted`, `window-start`, …), with its time, kind and the seat it names. Never its text.
  - `wall`: `start` where `live_seats` reaches 0 and `end` where it leaves 0. `unknown` where a sample failed: the state is not known from there. After an `unknown`, the next answered sample states it again as `clear` or `start`, with `after_unknown` naming when the gap began. A wall shorter than the 5-minute poll is not seen; the request-completion log (Flow ea2a3877) is the durable path.
  - `spend` (hourly): the gateway's (LiteLLM) spend log per key alias, model and local day, today and yesterday: `calls`, `ok`, `spend` (USD as LiteLLM prices it), `in`, `out`. Aliases only, never a key. A failed read is `ok:false` and is retried at the next sample. The day is the Pacific calendar day, whereas LiteLLM and most dashboards count by UTC day (16:00 PST onward is the next UTC day). An evening run therefore shows under yesterday here and under "today" there: on 2026-12-03, 6,727 of the headless key's 12-02 evening calls read as "today" by UTC (row 2194a4ec).
  - `overflow`: once a day, when the day's file reached its size cap (64 MB; a day is about 1.5 MB today). Later lines that day are not written.
- **Writing.** A reply over 4 MB is a missed sample. The sampler holds an exclusive flock on the day file while it cuts a partial last line back (a `truncated` record names the bytes) and appends; the CHECK reads each file under a shared one. Every byte is written (a short write fails the run) and fsynced before the event and spend cursors advance; a failed write leaves the state file as it was. Once a day has overflowed nothing more is written to it, whatever the size of a later batch.
- **Reading it.** Token counters are cumulative since the proxy started: take differences between consecutive samples, and start again where `proxy.startedAt` changes (a restart zeroes them). Requests between the last sample and a restart are not counted; Flow ea2a3877 is the request-completion log that closes that gap.
- **fail:**
  - no answered sample in the last 900 s, measured in seconds;
  - the newest answered sample is dated more than 60 s ahead;
  - today's file is missing after 00:20 local;
  - a file of today or yesterday is not a regular readable file, or holds a malformed line other than a partial last line (a write cut short), or stays locked by the sampler for over 30 s.
  - Yesterday is found by the calendar, so a 23 or 25 h day changes nothing.
- **warn:** the gateway spend has not been read for over 2 hours, or not at all in these two days; or today's file reached its cap.
- **An open wall** is named from the last sample's `wall.since`, however long ago it started.
- **Example:** `CHECK usage-ledger ok · last sample 20:25 PST (4 min ago), 12 answered in the last hour, live_seats 1, walls started today 1; gateway spend read 19:55 PST, today $186.92, at 20:29 · next run in 15 min · owner teamclaude lane` (2026-12-02, against the interim ledger).

### master-red

**Master red means this check is red** (Sen 2026-12-02, the #122 r1 ruling). It reads the newest commit of the branch and that commit's check runs, never an older commit.
- **fail:** a check run on the head concluded `failure`, `timed_out`, `cancelled`, `action_required` or `startup_failure`, even while other runs still go. The line names:
  - every failing Actions run id with its failing jobs. The workflow name is read for the first 3 (`gh api repos/<repo>/actions/runs/<id>`); the rest are listed as "+N more (workflow not looked up)" with their ids. A check from another app is named by its app and check-run id;
  - since when: the earliest completion among the failing runs. A failing run with no completion time is named ("possibly earlier"), never dropped;
  - who owns it: the open Flow rows that name the red, or "no open Flow row names it: file one". A row whose text (`what` or `last_line`) carries the head's short sha, or the repo name with "master" (or "main") and "red", in any case, names it. Ownership never turns fail into warn.
- **warn, UNMEASURED (never ok):**
  - the head's runs are queued or in progress; it has none ("0 check runs read"); or none of them is from GitHub Actions;
  - any gh call exited non-zero (a rate limit included), quoted with its error, the workflow lookup included, whatever body came with it;
  - a reply is not the shape asked for: an empty body, no `check_runs` array or `total_count`, a run without its id, name or status, or a workflow lookup that is not that run with a name;
  - `total_count` is not the number of runs in the reply, or a run's `head_sha` is not the head that was asked for;
  - a run completed with another conclusion (such as `stale`, or none);
  - there are more runs than the one page of 100 holds.
- **ok:** the head has check runs, at least one from GitHub Actions, and every one completed as `success`, `skipped` or `neutral`. The line says how many were read.
- **The unit** carries the fleet's user-unit hardening (`NoNewPrivileges`, `LockPersonality`, `RestrictRealtime`, `SystemCallArchitectures=native`, `RestrictAddressFamilies`, `UMask=0077`, `LimitCORE=0`), copied from `techempower-check-registry.service`. On familiar a user unit's namespace options (`ProtectSystem`, `ProtectHome`, `PrivateTmp`) are silently skipped (measured 2026-12-03), so they are not listed.
- **Inputs (tests):** `CHECK_MR_REPO`, `CHECK_MR_BRANCH`, `CHECK_NOW_MS`. The tests put a fake `gh` and a fake `flow` first on PATH that answer from fixtures by endpoint and log what they were asked, so the acquisition the tests drive is the production one. The Flow listing reaches jq as a file, because the live one (about 300 KB) is over the kernel's 128 KB limit for one argument.
- **Example:** `CHECK master-red ok · jphein/teamclaude master is green at 8da0c1c (5 check runs, all passed), at 08:27 · next run in 1 h · owner teamclaude lane` (2026-12-03; under the unit's hardening as well).

### security-scan

**A probe that can't see never reads as clean.** A blind scanner (gitleaks, npm audit, OSV) fails. A failed fetch, or an unreadable VM, ubox0 or PR list, warns. (This is from xreview round 1, Sen 2026-11-23.)

**What runs** (read-only apart from `git fetch`):
- `gitleaks git --redact` over each main history. It honours the `.gitleaksignore` committed on that main, which holds fingerprints only, never values.
- `npm audit --package-lock-only` on teamclaude's master `package.json` and committed `package-lock.json`, in a temp dir. Nothing is resolved or installed and no scripts run. CI installs exactly that lockfile with `npm ci --ignore-scripts` (`.github/workflows/ci.yml`), so what is audited **is the graph CI tests** (row 5bb792b5). A master without a lockfile is a blind audit: fail.
- An OSV query for the LiteLLM version written on the compose image line (`# vX.Y.Z`).
- `gh api --paginate` for open PRs, with their files and commits. Each read of the dependency-PR probe goes around the proxy, under a timeout (`CHECK_SCAN_GH_TIMEOUT`, default 60 s), and is tried once more when it fails.
- On the VM, a script that prints the git mode and blob id (`git hash-object --no-filters`, a hash of the bytes) of every file in the checkout except `.git`, dotfiles included, and the node's start time (from `/proc/<pid>/stat`). This side lists the same for the merged commit the VM names, with `git ls-tree -r`. The VM's index and HEAD are never trusted for the comparison.
- On ubox0, each `forge-` container's compose service label, image id, and that image's runtime `RepoDigests`.

**fail:**
- **gitleaks:**
  - a finding (rule and file only, never the value);
  - an exit other than 0 or 1, a report that is not a JSON array, or an exit that disagrees with the report.
- **npm audit:**
  - an advisory at or above `CHECK_SCAN_AUDIT_FAIL` (default `high`: high or critical);
  - an error exit, no lockfile on master, missing counts, or an exit that disagrees with the counts (0 means no advisories, 1 means some);
  - a threshold outside `low moderate high critical`, or a warn threshold above the fail one.
- **OSV:**
  - **any** advisory on the pinned LiteLLM, so no severity mapping can under-classify one. The line and the row name each advisory's severity or CVSS vector;
  - a non-zero exit; an answer that is not an object; a `vulns` key that is present but not an array (`null` included); an advisory that is not an object with a non-empty string `id`. OSV answers a version with no advisory as `{}`, without the key; that was measured on 2026-11-24 (litellm 1.106.9 → `{}`, 1.40.0 → 60 advisories), so an absent key is zero;
  - no version written on the compose image line.
- **The VM** (the expected set, named in the line: one proxy process, `node src/index.js server`):
  - that process is not running, or its start time can't be read; this is never a clean inventory;
  - it names a commit that is not on origin/master;
  - any file differs from that commit's tree in bytes or mode, is missing, or isn't in it;
  - that commit's tree can't be read here.
- **ubox0** (the expected set, named in the line: every service in forge-gateway's compose):
  - a forge container whose runtime digests (or image id) are not **its own service's** pinned digest (matched by the `com.docker.compose.service` label), or whose service isn't in compose;
  - a service with no digest pin, or two;
  - a service with no running container.

**warn:**
- an npm advisory at or above `CHECK_SCAN_AUDIT_WARN` (default `moderate`) and below the fail threshold. The line counts every severity and names both thresholds: `npm audit 0 critical 0 high 0 moderate 0 low (fail at high+, warn at moderate+)`;
- an upstream commit that is new since the baseline. The first baseline is written at the end of a run, and only if every probe saw and every row was filed (123 commits on 2026-11-24). All the commits new on one run share ONE row, which lists their SHAs (12 hex, oldest first) and never a commit's own text. When they don't all fit in one Flow line (300 characters), the row names as many as fit and the state file `security-scan.upstream-<first sha>.txt`, which lists every full SHA. The commits join the baseline only after that row is filed;
- an open PR that:
  - changes `package*.json`, `deploy/compose.yaml`, `go.mod` or `go.sum`;
  - has more files or commits than the API lists;
  - or brings upstream commits in;
- a VM file newer than the running node, meaning what runs is not what is on disk;
- a failed fetch. A remote that fails is fetched once more after `CHECK_SCAN_FETCH_RETRY_S` (default 60 s), so a boot-time miss does not leave the day blind. One that still fails is named with its exit status (124 is the 120 s timeout) and git's first `fatal:`/`error:` line, with any quoted path, URL and userinfo removed. Example: `fetch failed: upstream, tried twice 60 s apart (upstream exit 128: fatal: unable to access : Could not resolve host: github.com), compared against the last fetched refs`. Row 29bba0ff: the 12-04 boot run lost all three remotes and said only "fetch failed";
- an unreadable VM, ubox0, PR list or upstream list. A PR read that failed twice is named with the PR and gh's first error line (quoted spans, URLs, token shapes and Authorization or Bearer values removed) or the timeout. Example: `teamclaude open PRs unreadable (#61 files: HTTP 502: Bad Gateway)`. The upstream-PR check reads the same way (retried once, no proxy, under the timeout; Flow 5d3d7f37): `teamclaude upstream-PR check unreadable (#61 commits: HTTP 502: Bad Gateway)`. Row 6680d717: the 12-31 06:44 run said only "open PRs unreadable";
- a row that couldn't be filed.

**Rows:** every warn or fail files one row with `flow order` under the teamclaude lane, once per finding key (kept in `security-scan.filed`). A failed filing is retried on the next run.
- A probe that couldn't see also files a row ("security-scan could not see: …"), once while it stays blind. Its key is dropped on a run where it sees again, so the next outage files a new row.
- The only warn without a row is a row that couldn't be filed.

**Not covered yet:** the weekly Claude Security scan. It needs a Claude session, so it waits for a seat (row f3fb83d4).

**Example:** `CHECK security-scan ok · teamclaude gitleaks 0; forge-gateway gitleaks 0; npm audit 0 critical 0 high 0 moderate 0 low (fail at high+, warn at moderate+); litellm 1.106.9 OSV 0; upstream 123 not in the fork, 0 new; VM 1a1d8e9 v24.22.1 proxy running, files = merged tree (491 files); forge services (db litellm redis): each running its pin; rows filed 0, at 06:42 · findings are Flow rows · next run tomorrow 06:40 · owner teamclaude lane`

## Install, update and rollback

Install only from a merged commit, never from a working tree:

```
scripts/checks/install.sh <commit on origin/master>
```

The script does the following:
1. Extracts every script, the reviewed `claude-wrapper.sh` and the units into a staging directory. It checks that each script is present and parses, and that `scripts/checks/systemd/` holds exactly the fourteen check units (two per check). A missing or extra file publishes nothing.
2. Takes an exclusive lock for the whole run (a second install is refused). Records which timers are running and whether each is enabled (`is-enabled`; an unreadable or unknown answer refuses before anything stops). Stops every check timer, and refuses if one did not stop or its state cannot be read (an unreachable user manager is not "stopped"), and waits (up to 5 minutes) for any running check to finish, so no check runs while its files are half replaced. On any exit after the stop that is not a finished install (a refusal, a failed move, an unexpected error), all the check timers are stopped first (a failed `enable --now` may have started some) and any running check is waited for; then every file already published is restored and systemd reloads it; then the timers that were running are started again, and only those. Every rollback step is checked: if a file cannot be restored or systemd cannot reload, the backups are kept and no timer is started; if the timers do not start again, the exact `systemctl --user start …` command is printed. If a timer did not stop or a check is still running after the wait, no file is replaced under it: the previous files are moved (one rename) to `~/.local/libexec/teamclaude-checks/.rollback-<time>/` with a `MANIFEST`, or, if that fails, left in the named staging directory; every timer stays stopped, and the install reports `ROLLBACK INCOMPLETE`.
3. Preflights the destinations (writable directories, existing targets are regular files; a masked timer's mask link is skipped), keeps a copy of each existing file, and moves the payload into place: scripts to `~/.local/libexec/teamclaude-checks/`, units to `~/.config/systemd/user/`. If any move fails, every file already moved is restored.
4. Reloads systemd.
5. Enables and starts the named check timers that were enabled before, and any new one (`not-found`: never installed). Each timer keeps its enablement: one that read `disabled` (forge-models, off while Azure spend is held) is installed and updated but never enabled or started (if it was running, it is started again, still disabled), and one that read `masked` stays masked; a mask link in `~/.config/systemd/user/` is left in place, not replaced. The install names each timer it kept disabled or masked.

To update, run it again with the newer commit. To roll back:

```
systemctl --user disable --now teamclaude-check-{pool-quota,proxy-wrapper,forge-keys,fable-use,resets-banked,forge-models,security-scan,proxy-creds,usage-sample,usage-ledger,master-red,request-pull,gate-host-disk,local-model-share}.timer
```

## Adding a check

1. Add a script under `scripts/checks/` that sources `lib.sh` and ends in `check_emit`.
2. Add its `.service` and `.timer` under `scripts/checks/systemd/`.
3. Give it a case in `summary.sh` with its maximum age.
4. Add a row here, including the miss behind it.
5. Add tests in `test/checks.test.js`, and show one red perturbation per guard. A CHECK whose tests run for more
   than about 15 s gets its own `test/checks-<name>.test.js` (like install, forge-models and security-scan), with
   the shared harness from `test-helpers/checks-harness.js`. Each test file must stay well inside the runner's
   120 s per-file timeout under load: under half of it, measured alone on a loaded test host. A file past that is
   split by theme, as security-scan is (`checks-security-scan.test.js` for the probes, the VM and the rows,
   `checks-security-scan-upstream.test.js` for upstream commits, dependency PRs and compose diffs, both on
   `test-helpers/security-scan-harness.js`) and install is (`checks-install.test.js` for publishing, refusals and
   restores, `checks-install-rollback.test.js` for rollback and signals during it, both on
   `test-helpers/checks-install-harness.js`).
