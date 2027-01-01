# teamclaude (fork)

A proxy that pools several Claude and Codex accounts and moves between them on quota. This is a fork of KarpelesLab/teamclaude with its own routing, failover, dashboard and checks.

- **Stack:** Node.js (ES modules), because upstream is, and a second language would make every sync harder. Types are JSDoc, checked by `tsc`.
- **Gate:** `npm run gate` (tests, lint, typecheck, strict ratchet), before every merge.
- **Docs:** `docs/`. Every outside service this proxy talks to has a row in `docs/BACKENDS.md`.

## Rules

- No upstream commit reaches master unread: upstream syncs come only from a pinned, read upstream sha on a read branch, never upstream's moving master as a PR head. Anything that ships prompts, responses, account names or hostnames off-host is refused by code (fix/refuse-offhost-upload).
  - Mechanism for the pin: `scripts/upstream-sync-check.mjs`, the gate's first step. A sync's record, `docs/UPSTREAM-SYNC-<date>.md`, has a line `Pinned upstream sha: <40 hex>` and names every commit that comes in by its sha. The check sees merges, not cherry-picks or squashes: those are read in their own PR.
  - The code is `src/offhost-refusal.js`, the tests are `test/offhost-refusal.test.js`. A sync that turns one red is not merged by changing the test.
