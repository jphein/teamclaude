# Backends

Every outside source TeamClaude talks to: the model providers it routes requests to, where its seats come from, the quota endpoints it reads, and the egress options it can use. Kept per JP's 2026-10-27 rule ("I want continually added backends to my projects"): each row says what it needs and its status, and a new one goes in through the normal gates (fixtures, a red perturbation, review, deploy). Any sign-up or plan upgrade is JP's one click.

**Measured 2026-10-27 19:2x PDT** against the code (master `a39c260`) and the live VM config (10.0.6.145). The "Live" column is what the deployed proxy uses right now, not what it could use.

Terms: TeamClaude pools **your own** accounts for **your own** agents. It is not a way to share accounts between people or to drive a subscription from another client. See [compliance.md](compliance.md) before adding any seat.

## Tier 1 — model providers TeamClaude routes to

| Backend | Account type | What it needs | Code + tests | Live | Token | Token-less by |
|---|---|---|---|---|---|---|
| **Anthropic (Claude Team/Max seats)** | `oauth`, provider `anthropic` | A Claude seat per account (JP's TechEMPOWER Team org). Added by **＋ Add account** on /ui or `teamclaude login`. Re-auth by **Reauth** on /ui, which files an ask (key `claude-auth:<seat>`) | Core; thousands of tests | **Yes — 7 seats** (claude, claude2–6, jp) | per-seat OAuth access + refresh token (`accounts[].credential`, type `oauth`), sent as `Authorization: Bearer` | none: subscription seats are OAuth by design |
| **Anthropic API key** | `apikey`, provider `anthropic` | An API key (pay-as-you-go billing on the console org) | Yes | No | `accounts[].credential` (type `apikey`), sent as `x-api-key` | none found (not verified) |
| **Claude overflow through the forge gateway** (Flow 5ae86d30) | `overflow.*` (not an account) | The forge gateway's federated Claude route and its `teamclaude-overflow` virtual key (a gateway client credential with its own lifetime budget; no Console key) in `overflow.gatewayKeyFile` (0600) or `TEAMCLAUDE_OVERFLOW_GATEWAY_KEY` | Yes (test/api-overflow.test.js) | No (not deployed) | `overflow.gatewayKeyFile`, sent to the gateway as `Authorization: Bearer` | remove the file or the variable: the route stays off and says so |
| **Codex (ChatGPT plan seats)** | `oauth`, provider `codex` | A ChatGPT plan with Codex; `teamclaude login --codex`. Serves the **Codex CLI only** (compliance.md) | Yes (58 test files mention it) | No | Codex OAuth token (`accounts[].credential`) + `chatgpt-account-id` header | none |
| **Anthropic-compatible third parties** (`accounts[].upstream`) | `apikey` with an `upstream` URL | That provider's key and plan | Routing: yes. Quota adapters: below | No | that provider's key in `accounts[].credential` (`x-api-key`) | none found (not verified per provider) |
| **Local failover — qwen36-coder** (llama-server on familiar:8091, Anthropic-native) | `failover.*` | familiar up with the model loaded | Yes (17 test files) | **Yes** — only when no seat can serve; labelled `qwen (failover)`, tool-less; `familiar` lanes excluded (#39) | optional `failover.apiKey` | already local |

### Quota adapters for third-party upstreams (`src/backend-quota.js`)

| Provider host | Reads | Tests | Live | Token | Token-less by |
|---|---|---|---|---|---|
| api.deepseek.com | balance (`/user/balance`) | 12 files | No | the account's credential as `Authorization: Bearer` | none (balance is account-scoped) — not verified |
| api.nano-gpt.com | subscription windows + routing advice (`/api/subscription/v1/usage`) | 2 | No | same | none — not verified |
| api.z.ai / open.bigmodel.cn | GLM Coding Plan monitor + console balance (raw-key `Authorization`) | 2 / 2 | No | the raw key in `Authorization` (no Bearer prefix) | none — not verified |
| api.kimi.com / api.kimi.ai | Kimi for Coding usages | 5 | No | Bearer credential | none — not verified |
| api.moonshot.ai / api.moonshot.cn | balance | 2 | No | Bearer credential | none — not verified |

## Tier 2 — not supported by TeamClaude (candidates)

These are Claude Code provider routes that JP switches with **claude-code-switcher** (`cc bedrock|vertex|foundry`), which bypasses TeamClaude entirely. TeamClaude itself has no code for them (no match for bedrock, vertex or foundry in `src/`).

| Backend | What it would need | Caveat | Status | Token | Token-less by |
|---|---|---|---|---|---|
| **Amazon Bedrock** | AWS credentials, the Bedrock model IDs, SigV4 signing upstream | ⚠ Bills as AWS Marketplace, which the TechSoup credit does **not** cover (CLAUDE.md) | Not supported; `cc bedrock` routes around TeamClaude | not in code; would be AWS SigV4 credentials | IAM Roles Anywhere temporary credentials [S1]; Bedrock API keys are still bearer secrets (short-term ≤12 h from an IAM principal) [S2] |
| **Google Vertex AI** | GCP project and region, a service account or ADC, Vertex model paths | Pay-per-use | Not supported; `cc vertex` routes around TeamClaude | not in code; would be ADC / a service account | Workload Identity Federation instead of service account keys [S3] |
| **Anthropic on Azure AI Foundry** | Foundry resource and deployment, Entra/key auth | Pay-per-use | Not supported; `cc foundry` routes around TeamClaude | not in code; would be a Foundry key or Entra | Entra ID keyless for Foundry Models [S4]; Claude-on-Foundry with Entra: not verified |

Adding any of these means a provider in `src/provider.js` (upstream, auth, body rewrite), quota reading if the platform has one, and tests. None is planned: the seats are the cost-effective path, and failover covers the gaps.

## Tier 3 — quota and identity endpoints TeamClaude reads

| Endpoint | Used for | Notes | Token | Token-less by |
|---|---|---|---|---|
| `anthropic-ratelimit-unified-{5h,7d}-{utilization,reset}` response headers | Per-seat 5 h / weekly quota on every response | The primary signal | the seat's OAuth token (read from normal responses) | none |
| `GET https://api.anthropic.com/api/oauth/usage?cedar_ember=1` | Quota probe (Refresh quotas, the probe timer) | Through `proxyFetch`: never follows redirects (#48) | seat OAuth access token (Bearer) | none |
| `GET https://api.anthropic.com/api/oauth/profile` | Seat identity (account + org uuid) on login and reauth | The identity check that blocks a swapped seat | seat OAuth access token (Bearer) | none |
| `POST https://platform.claude.com/v1/oauth/token` | Token exchange and refresh | Refresh tokens: never sent to a redirect (#48) | seat refresh token | none |
| `https://claude.ai/oauth/authorize`, `console.anthropic.com/oauth/code/callback` | Browser sign-in (Add account, Reauth) | PKCE + state, localhost callback | none stored (browser PKCE + state) | already token-less (interactive) |
| `chatgpt.com/backend-api/wham/usage`, `…/rate-limit-reset-credits` | Codex quota and reset credits | Codex seats only | Codex OAuth token | none |
| `auth.openai.com/oauth/{authorize,token}` | Codex sign-in and refresh | Codex seats only | Codex refresh token | none |

## Tier 4 — egress and support

| Backend | What it needs | Live | Token | Token-less by |
|---|---|---|---|---|
| **sx.org** residential egress (`sx.*`) | An sx.org API key | No | sx.org API key passed to `sx.configure(apiKey)`; proxy auth as `Proxy-Authorization: Basic` | none (not verified) |
| **Pinned egress** (`egress.*`, checked via api.ipify.org) | Nothing beyond config | No | none | already token-less |
| **Upstream proxy** (`upstreamProxy`, or one account's `routing`) | The proxy URL | No | the proxy URL (credentials, if any, inside it — not traced) | n/a |

## Clients behind the MITM: Python (measured 2026-10-27)

Python tools that reach `api.anthropic.com` through `HTTPS_PROXY` meet TeamClaude's MITM leaf. Example: the security-guidance plugin's Stop-hook review, which failed CERTIFICATE_VERIFY_FAILED on every attempt today.
- **Trust:** Python does not read `NODE_EXTRA_CA_CERTS`. `~/.config/teamclaude-python-ca-bundle.pem` on familiar is the system CA bundle plus `teamclaude-ca.pem`. Rebuild it after a ca-certificates update with `cat /etc/ssl/certs/ca-certificates.crt ~/.config/teamclaude-ca.pem > ~/.config/teamclaude-python-ca-bundle.pem`. With `SSL_CERT_FILE` pointing at it, ordinary HTTPS through the proxy verifies (pypi.org: 200).
- **Still failing on Python ≥ 3.13:** "Missing Authority Key Identifier". Python verifies in strict X.509 mode, and the MITM chain (CA issued 2026-06-23) predates #19, which added SKI/AKI only to certificates issued after it. The fix is reissuing the MITM CA with key identifiers. That is a planned migration: every MITM client trusts the current CA (familiar's and katana's `NODE_EXTRA_CA_CERTS`, the forwarder's lanes), so all must move to the new CA together.
- **Not set anywhere yet:** `SSL_CERT_FILE` / `REQUESTS_CA_BUNDLE` are not in any settings file. Setting them alone would not fix the review (strict mode, above).

## Refused: callback.net

No upstream commit reaches master unread: upstream syncs come only from a pinned, read upstream sha on a read branch, never upstream's moving master as a PR head. Anything that ships prompts, responses, account names or hostnames off-host is refused by code (fix/refuse-offhost-upload).

That covers upstream's request-log upload (`--log-upload`) and its credential sync. See [accounts.md](accounts.md#syncing-accounts-across-machines-callbacknet).

## Adding a backend

One adapter per idle slot, through the normal gates: fixtures from the provider's real replies, a red perturbation, one independent review (Foundry xreview for anything security-relevant), CI, deploy at zero in-flight. Then update the table above with the date measured.

## Token columns

The **Token** and **Token-less by** columns (added 2026-12-09, Flow 06ece26a, part of 7fd9478c) name what credential each backend takes and how to drop it, if the provider offers a way. They name field and header shapes only: no value, and the config file was not opened. Credentials are per-account fields in the TeamClaude config file (`$XDG_CONFIG_HOME/<name>.json`, `src/config.js:10-19`), not env vars. Token cells were read from `src/provider.js:193-212` (auth headers), `src/oauth.js`, `src/backend-quota.js`, `src/failover.js` and `src/sx.js`. "Not verified" means no provider page was read for that row.

Sources for Token-less cells, read 2026-12-02:
- [S1] AWS IAM Roles Anywhere: https://docs.aws.amazon.com/rolesanywhere/latest/userguide/introduction.html
- [S2] Amazon Bedrock API keys (short-term up to 12 h): https://docs.aws.amazon.com/bedrock/latest/userguide/api-keys.html
- [S3] Google Workload Identity Federation: https://docs.cloud.google.com/iam/docs/workload-identity-federation
- [S4] Azure AI Foundry keyless Entra: https://learn.microsoft.com/en-us/azure/foundry/foundry-models/how-to/configure-entra-id
