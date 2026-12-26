# Test conventions

Short list. Each entry is here because breaking it produced a test that passed
while checking nothing.

## A network-shaped test must not be able to reach a proxy

Any test that expects a **connection-level** outcome — refused, unresolvable,
reset, timed out — has to opt out of the ambient proxy configuration:

```js
import { setUpstreamProxy, resolveUpstreamProxy, resetUpstreamProxy } from '../src/upstream-proxy.js';

test.beforeEach(() => setUpstreamProxy(resolveUpstreamProxy({ upstreamProxy: false }, {})));
test.afterEach(() => resetUpstreamProxy());
```

Both halves matter. `upstreamProxy: false` is the explicit opt-out, and the
empty second argument stops `resolveUpstreamProxy` falling back to
`process.env`.

Without it, a developer with `HTTPS_PROXY` or `ALL_PROXY` exported — common, and
the default on plenty of corporate machines — has the request tunneled rather
than refused. The proxy answers, the test asserts against a completely different
error shape, and it still passes. It fails to check the thing it was written
for, silently, and only on some machines.

`NO_PROXY=127.0.0.1` is the same hazard pointing the other way: it makes a test
that *wants* to go through a mock proxy quietly go direct. That is what
`87a7f78` fixed for the upstream-proxy e2e tests.

**A test that spawns a child process must scrub the variables too** — the child
inherits the shell, so the in-process guard does not reach it. See
`connect-error-message.test.js`.

## Run the suite through `npm test`

The tests point the CLI and the server at a throwaway config with the legacy
variable names (`TEAMCLAUDE_CONFIG`, `TEAMCLAUDE_DISABLE_AUTOUPDATE`, ...), and
`envVar` prefers the renamed spelling whenever it is set. A developer with
`TEAMROUTER_CONFIG` exported for their own install had the CLI tests write test
accounts into that real config. `npm test` loads `test-helpers/isolate-env.js`
first, which drops every `TEAMROUTER_*` variable; running one file directly,
pass the same flag:

```sh
node --test --import ./test-helpers/isolate-env.js test/cli-rename.test.js
```

## Spawn the real server through `test-helpers/spawn-server.js`

A test that runs `src/index.js server --headless` as a child must not pick a
port itself and poll until "something answers". Files run in parallel, so the
port a probe just released can be taken before the child's `listen()` — and
if what took it was another test's in-process `createProxyServer`, its
`/teamclaude/status` answers 200, the poll is satisfied, and the test drives
the wrong server (a `POST /teamclaude/reload` there is a 501). `spawnServer()`
asks for status only once the child prints that it is listening, so a
neighbor that took the port never sees the polls. `spawnServer()` treats a
reply as readiness only when its `server.pid` is the child's own, and respawns
on a fresh port when the child lost the race. For a *dead* upstream, use
`closedPort()` from the same module: it returns a low port that `listen(0)`
never hands out and that refuses connections, so no other test's server can be
listening there, and `fetch()` dials it rather than rejecting a blocked port.
A port bound and released instead is soon some neighbor's stub, which then
answers requests meant to be refused. Given `signal: t.signal`,
`spawnServer()` stops a child that never comes up and rejects once the test
has ended (see "Clean up in `finally`" below).

The helper lives outside `test/` because node's default test glob is
`**/test/**/*.js`: anything under this directory is run as a test file.

## Clean up in `finally`

A failed assertion must not leave a server listening. A leaked handle keeps the
child's event loop alive and hangs the whole `node --test` run, not just the
file that leaked it — so one broken test costs the entire suite rather than one
red line. `remote-control-relay.test.js` has the pattern, including
`closeAllConnections()` for a server whose response deliberately never ends.

## Do not pin a date that will pass

A fixture asserting a timestamp is in the future stops testing anything the day
it goes stale, and the failure lands on whoever happens to run the suite next
rather than on whoever wrote it. Derive the value from `Date.now()`, or assert
the parse rather than the ordering. Both forms are in `quota-probe.test.js` and
`scoped-weekly.test.js` after #260.

## Inject the clock, always

Code that reads the time takes it from an input the test sets: a `now`
argument, or the check's `*_NOW_MS` variable (`CHECK_NOW_MS`,
`CHECK_FM_NOW_MS`, `LEDGER_NOW_MS`). The test fixes one instant and derives
every other time from it, so the result is the same on any day and in any
zone (`TZ` set too). A test that reads the wall clock passes until the day it
does not. The date bomb of #99 was that test, and so was the `date -d` that
read "-1 day" as tomorrow on one coreutils and not another (2026-12-02).

## A red master is a Flow row within the hour

Whoever sees the default branch red files a Flow row naming it (the repo,
"master" and "red", or the head's short sha) within the hour, even if the red
is someone else's. CHECK `master-red` (hourly, `docs/CHECKS.md`) fails while
the head is red, and its line says which open row owns the red, or that none does.
