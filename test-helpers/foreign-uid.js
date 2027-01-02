// Run a fixed job as another local account, for the tests that need a second uid on this host
// (F15: a key-less request from another account; F23: another account's listener on the proxy port).
//
// Two routes, tried in this order:
//   1. A root tool, `sudo -n <tool> ...` (default /usr/local/sbin/test-foreign-uid, or TEAMCLAUDE_FOREIGN_UID_TOOL).
//      It runs as root, drops to the account itself and runs ITS OWN copy of the scripts below; this side passes only
//      a verb, the account word and a port. That is the shape a sudoers policy with exact, run-as-root commands allows.
//   2. While the host still allows it, `sudo -n -u <account> node -e <script>` with the same scripts.
// Neither: the runner says why, and the test skips with that reason.
//
//   const r = await foreignRunner('nobody');          // { via: 'tool' | 'sudo-u', ... } or { via: null, reason }
//   if (!r.via) { t.skip(r.reason); return; }
//   await r.run('post', port)        -> the status line ('401'), or null when the run failed
//   await r.run('send-exit', port)   -> 'sent' once the request is written and the process has exited
//   r.spawn('listen')                -> a child whose stdout says 'PORT n', then 'SEEN <x-api-key> <authorization>'
//                                       for each request; it ends on SIGTERM or after 40 s
//
// The accounts are `nobody` (uid 65534) and `root` (uid 0), nothing else; a port is an integer 1024-65535. Anything
// else throws before any process starts. The scripts are exported so the tool can carry the same ones.
import { execFile, spawn as spawnChild } from 'node:child_process';
import { existsSync } from 'node:fs';

export const DEFAULT_TOOL = '/usr/local/sbin/test-foreign-uid';
export const ACCOUNTS = Object.freeze({ nobody: 65534, root: 0 });
export const BODY = '{"model":"claude-opus-5","max_tokens":8,"messages":[{"role":"user","content":"hi"}]}';

const port = (p) => {
  if (!Number.isInteger(p) || p < 1024 || p > 65535) throw new TypeError(`foreign-uid: a port is an integer 1024-65535, not ${JSON.stringify(p)}`);
  return p;
};
const account = (a) => {
  if (!Object.hasOwn(ACCOUNTS, a)) throw new TypeError(`foreign-uid: the account is nobody or root, not ${JSON.stringify(a)}`);
  return a;
};

/** The scripts, by verb: each takes the port (listen takes none) and returns node source. */
export const scripts = Object.freeze({
  probe: () => 'process.stdout.write(String(process.getuid()))',
  post: (p) => `const r=require('http').request({host:'127.0.0.1',port:${port(p)},path:'/v1/messages',method:'POST',headers:{'content-type':'application/json'}},s=>{console.log(s.statusCode);s.resume()});r.on('error',e=>{console.log('ERR',e.code)});r.end(${JSON.stringify(BODY)})`,
  'send-exit': (p) => {
    const req = `POST /v1/messages HTTP/1.1\r\nHost: 127.0.0.1:${port(p)}\r\nContent-Type: application/json\r\nContent-Length: ${BODY.length}\r\n\r\n${BODY}`;
    return `const s=require('net').connect(${p},'127.0.0.1',()=>{s.write(${JSON.stringify(req)},()=>{console.log('sent');process.exit(0)})})`;
  },
  listen: () => `const s=require('http').createServer((q,r)=>{process.stdout.write('SEEN '+(q.headers['x-api-key']||'-')+' '+(q.headers.authorization||'-')+'\\n');q.resume();r.writeHead(200,{'content-type':'application/json'});r.end('{"accounts":[],"ok":true}')});s.listen(0,'127.0.0.1',()=>process.stdout.write('PORT '+s.address().port+'\\n'));setTimeout(()=>process.exit(0),40000)`,
});
const RUN_VERBS = new Set(['post', 'send-exit']);

const sudo = (args, env, timeout) => new Promise(resolve => {
  execFile('sudo', args, { env, timeout }, (err, stdout) => resolve(err ? null : stdout.trim()));
});

/**
 * A runner for `user`, or { via: null, reason } when neither route reaches that account here.
 * opts.env (default process.env) is the environment for sudo, PATH included; opts.tool overrides the tool's path.
 */
export async function foreignRunner(user, opts = {}) {
  account(user);
  const env = opts.env ?? process.env;
  const tool = opts.tool ?? env.TEAMCLAUDE_FOREIGN_UID_TOOL ?? DEFAULT_TOOL;
  const uid = String(ACCOUNTS[user]);
  const timeout = opts.timeout ?? 15_000;
  if (process.getuid?.() === ACCOUNTS[user]) return { via: null, reason: `this process already runs as ${user}` };
  const argv = {
    tool: (verb, p) => ['-n', tool, ...(verb === 'probe' ? ['probe', user] : ['node', user, verb, ...(p === undefined ? [] : [String(p)])])],
    'sudo-u': (verb, p) => ['-n', '-u', user, process.execPath, '-e', scripts[verb](p)],
  };
  const tried = [];
  for (const via of ['tool', 'sudo-u']) {
    if (via === 'tool' && !existsSync(tool)) { tried.push(`${tool} is not installed`); continue; }
    const got = await sudo(argv[via]('probe'), env, timeout);
    if (got === uid) {
      const args = (verb, p) => {
        if (verb === 'listen') return argv[via]('listen');
        if (!RUN_VERBS.has(verb)) throw new TypeError(`foreign-uid: no verb ${JSON.stringify(verb)}`);
        if (verb === 'send-exit' && user !== 'nobody') throw new TypeError('foreign-uid: send-exit runs as nobody only');
        return argv[via](verb, port(p));
      };
      return {
        via, user,
        run: (verb, p) => { if (verb === 'listen') throw new TypeError('foreign-uid: listen is spawn(), not run()'); return sudo(args(verb, p), env, timeout); },
        spawn: (verb) => {
          if (verb !== 'listen' || user !== 'nobody') throw new TypeError('foreign-uid: spawn() runs listen as nobody only');
          // The tool execs node, and sudo forwards SIGTERM to what it runs, so child.kill('SIGTERM') ends the listener.
          return spawnChild('sudo', args('listen'), { env, stdio: ['ignore', 'pipe', 'ignore'] });
        },
      };
    }
    tried.push(via === 'tool' ? `sudo -n ${tool} probe ${user} answered ${got === null ? 'nothing (refused or failed)' : JSON.stringify(got)}` : `sudo -n -u ${user} node answered ${got === null ? 'nothing (refused or failed)' : JSON.stringify(got)}`);
  }
  return { via: null, reason: `cannot run a process as ${user} (uid ${uid}) here: ${tried.join('; ')}` };
}
