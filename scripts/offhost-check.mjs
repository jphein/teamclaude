#!/usr/bin/env node
// Says whether this copy refuses to send data off the host, and whether this
// install asks it to. Reads only: it starts nothing, calls nothing, changes
// nothing, and prints names, never values.
//
// usage: node scripts/offhost-check.mjs      (as the user the proxy runs as)
// Exit 0: every planted request is refused, and the real config, environment
// and sign-in file ask for nothing. Exit 1 otherwise.
import { existsSync, readFileSync } from 'node:fs';
import { callbackApi, getCallbackAuthPath, loadCallbackToken } from '../src/callback-auth.js';
import { getConfigPath } from '../src/config.js';
import { offhostRequests } from '../src/offhost-refusal.js';

let ok = true;
const say = (/** @type {boolean} */ good, /** @type {string} */ line) => { ok &&= good; console.log(`${good ? 'ok  ' : 'FAIL'} ${line}`); };

for (const [name, what] of /** @type {[string, Parameters<typeof offhostRequests>[0]][]} */ ([
  ['the option --log-upload', { args: ['server', '--log-upload'] }],
  ['the variable TEAMCLAUDE_LOG_UPLOAD', { env: { TEAMCLAUDE_LOG_UPLOAD: '1' } }],
  ['the config key logUpload', { config: { logUpload: true } }],
  ['a sign-in file (this script stands in for one)', { syncFile: process.argv[1] }],
])) say(offhostRequests(what).length === 1, `planted: ${name} is refused`);
say(await callbackApi('GET', 'x').then(() => false, () => true), 'a call to callback.net is refused');
say(await loadCallbackToken() === null, 'no callback.net sign-in is ever read');

const path = getConfigPath();
const real = offhostRequests({ env: process.env, config: existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null, syncFile: getCallbackAuthPath() });
say(real.length === 0, `this install (${existsSync(path) ? path : `no config at ${path}`}): ${real.length ? `found ${real.join('; ')}` : 'asks for nothing'}`);
process.exit(ok ? 0 : 1);
