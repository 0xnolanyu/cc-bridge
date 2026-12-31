#!/usr/bin/env node
'use strict';
// Probe: Antigravity has two separate stores on one machine — the desktop IDE
// (~/.gemini/antigravity, daemon/hub_<port>.json) and the CLI (~/.gemini/antigravity-cli,
// daemon/cli_<port>.json, e.g. started by Winc). They do not share conversations and the same
// conversation id can exist in both, so lib/agy.js addresses a conversation as <profile>:<id>.
// Checked here against a fake home holding both stores and an isolated registry:
//   1. profile resolution: hub file pattern per store, wrapped agentapi exe per store, data paths
//   2. caller detection across both stores (findPendingCaller) and end to end through mcp/server.js
//   3. the session id other peers see (cc_who), and the wiring in the bridge, the supervisor, the CLI
// usage: node test/agy-profile-probe.js      (verbose: PROBE_DIAG=1)
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DIAG = process.env.PROBE_DIAG === '1';
const log = (l) => console.log(l);

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-bridge-profile-'));
const FAKE_HOME = path.join(TMP, 'home');
const SESS = path.join(TMP, 'sess');
const IDE = path.join(FAKE_HOME, '.gemini', 'antigravity');
const CLI = path.join(FAKE_HOME, '.gemini', 'antigravity-cli');
for (const d of [IDE, CLI]) for (const s of ['daemon', 'bin', 'conversations']) fs.mkdirSync(path.join(d, s), { recursive: true });
fs.mkdirSync(SESS, { recursive: true });
process.env.CC_BRIDGE_SESSIONS_DIR = SESS;
// lib/agy.js resolves every store under os.homedir() when it is asked: point it at the fake home first
const realHomedir = os.homedir;
os.homedir = () => FAKE_HOME;

const registry = require('../lib/registry');
const agy = require('../lib/agy');
const { Peer } = require('../lib/peer');
const { DatabaseSync } = require('node:sqlite');

let pass = 0, fail = 0;
function check(cond, what) {
  if (cond) { pass++; log('  ok   ' + what); } else { fail++; log('  FAIL ' + what); }
}

// ── two fake stores ───────────────────────────────────────────────────────────────────────────
// Hub files: the freshest file of the store's OWN pattern wins; a newer file of the other
// runtime's pattern sitting in the same dir must be ignored.
const hub = (dir, name, port, token, ageMs) => {
  const f = path.join(dir, 'daemon', name);
  fs.writeFileSync(f, JSON.stringify({ pid: 1, httpPort: port, lsVersion: '9.9.9', csrfToken: token }));
  const t = new Date(Date.now() - ageMs);
  fs.utimesSync(f, t, t);
};
hub(IDE, 'hub_50001.json', 50001, 'ide-old', 5000);
hub(IDE, 'hub_50002.json', 50002, 'ide-new', 1000);
hub(IDE, 'cli_59999.json', 59999, 'wrong-pattern', 0);
hub(CLI, 'cli_60001.json', 60001, 'cli-old', 5000);
hub(CLI, 'cli_60002.json', 60002, 'cli-new', 1000);
hub(CLI, 'hub_69999.json', 69999, 'wrong-pattern', 0);

// agentapi.bat as each runtime writes it: one quoted exe followed by `agentapi %*`
const IDE_EXE = path.join(TMP, 'ide', 'resources', 'bin', 'language_server.exe');
const CLI_EXE = path.join(TMP, 'cli', 'cli_windows_x64.exe');
for (const exe of [IDE_EXE, CLI_EXE]) { fs.mkdirSync(path.dirname(exe), { recursive: true }); fs.writeFileSync(exe, ''); }
fs.writeFileSync(path.join(IDE, 'bin', 'agentapi.bat'), '@echo off\r\n"' + IDE_EXE + '" agentapi %*\r\n');
fs.writeFileSync(path.join(CLI, 'bin', 'agentapi.bat'), '@echo off\r\n"' + CLI_EXE + '" agentapi %*\r\n');

const CONV = {
  shared: '11111111-1111-4111-8111-000000000001',    // copied from the IDE into the CLI store: in both, different titles
  cliOnly: '29a851e8-1cd2-4a77-aab2-36d09daaddcb',   // lives only in the CLI store (a Winc conversation)
  ideOnly: '7eee3e5f-b4bf-42c2-8d51-b53550fe8529',   // lives only in the IDE store
};
const mkTitles = (dir, rows) => {
  const db = new DatabaseSync(path.join(dir, 'conversation_summaries.db'));
  db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT)');
  const ins = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?)');
  for (const r of rows) ins.run(...r);
  db.close();
};
mkTitles(IDE, [[CONV.shared, 'IDE copy', 'p'], [CONV.ideOnly, 'IDE only', 'p']]);
mkTitles(CLI, [[CONV.shared, 'CLI copy', 'p'], [CONV.cliOnly, 'winc 会话', 'p']]);

// The language server stores the protobuf's bytes as their comma-separated decimal dump (BLOB of
// ASCII digits); the reader turns that back into bytes and searches the embedded JSON as UTF-8.
const dump = (bytes) => Buffer.from(Array.from(bytes).join(','), 'latin1');
const NOISE = dump(Buffer.from([8, 18, 32]));
function stepBytes(obj) {
  return dump(Buffer.concat([Buffer.from([8, 18, 10, 34]), Buffer.from(JSON.stringify(obj), 'utf8'), Buffer.from([18, 0, 42, 7])]));
}
const CALL = { Arguments: { to: 'zz-profile-probe-target', text: 'x' }, ServerName: 'cc-bridge', ToolName: 'cc_send' };
const RESULT = { Response: JSON.stringify({ ok: true }), ServerName: 'cc-bridge', ToolName: 'cc_send' };
const convDb = (dir, convId) => path.join(dir, 'conversations', convId + '.db');
const mkDb = (dir, convId, steps) => {
  const db = new DatabaseSync(convDb(dir, convId));
  db.exec('CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)');
  const ins = db.prepare('INSERT OR REPLACE INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)');
  for (const [idx, type, payload] of steps) ins.run(idx, type, payload);
  db.close();
};
const appendStep = (dir, convId, idx, type, payload) => {
  const db = new DatabaseSync(convDb(dir, convId));
  db.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)').run(idx, type, payload);
  db.close();
};
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// A registry record is filed under the owner's pid, and this process owns the target peer below:
// the "calling conversation's bridge" therefore belongs to a parked helper process.
function parkBridge(name, sessionId) {
  const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  const nowMs = Date.now();
  const file = path.join(SESS, helper.pid + '.json');
  const write = () => fs.writeFileSync(file, JSON.stringify({
    pid: helper.pid, sessionId, hasSession: true, cwd: process.cwd(),
    startedAt: nowMs, procStart: '0', version: 'cc-bridge-probe', peerProtocol: 1, peerFeatures: [],
    kind: 'interactive', entrypoint: 'probe', pidDomain: 'win32:' + os.hostname().toLowerCase(),
    messagingSocketPath: '\\\\.\\pipe\\cc-msg-' + name, name, nameSource: 'user', nameSince: nowMs,
    updatedAt: nowMs, status: 'idle', statusUpdatedAt: nowMs,
  }));
  write();
  return { helper, write, drop: () => { try { fs.rmSync(file, { force: true }); } catch (_) {} } };
}

async function main() {
  log('fake home ' + FAKE_HOME);
  const CLI_BRIDGE = 'agycli-29a85（probe）';

  log('[1] profile resolution');
  check(agy.installedProfiles().map(p => p.key).join() === 'agy,agycli', 'both stores are detected when both data dirs exist: ' + agy.installedProfiles().map(p => p.key));
  check(agy.profileOf('agycli:' + CONV.shared).key === 'agycli' && agy.profileOf(undefined).key === 'agy' && agy.profileOf('nope').key === 'agy',
    'profileOf accepts a key or a session id and falls back to the IDE store');
  check(agy.sessionIdOf('agycli', CONV.shared) === 'agycli:' + CONV.shared && agy.sessionIdOf('agy', CONV.shared) === 'agy:' + CONV.shared,
    'the same conversation id yields two different session ids: ' + agy.sessionIdOf('agy', CONV.shared) + ' / ' + agy.sessionIdOf('agycli', CONV.shared));
  const lsIde = agy.findLs('agy'), lsCli = agy.findLs('agycli');
  check(lsIde && lsIde.address === 'http://127.0.0.1:50002' && lsIde.csrfToken === 'ide-new' && lsIde.profile === 'agy',
    'IDE store: freshest hub_<port>.json wins and a newer cli_*.json is ignored: ' + JSON.stringify(lsIde && { a: lsIde.address, t: lsIde.csrfToken }));
  check(lsCli && lsCli.address === 'http://127.0.0.1:60002' && lsCli.csrfToken === 'cli-new' && lsCli.profile === 'agycli',
    'CLI store: freshest cli_<port>.json wins and a newer hub_*.json is ignored: ' + JSON.stringify(lsCli && { a: lsCli.address, t: lsCli.csrfToken }));
  const apiIde = agy.findAgentApi('agy'), apiCli = agy.findAgentApi('agycli');
  check(apiIde && apiIde.exe === IDE_EXE && apiIde.preArgs.join() === 'agentapi', 'IDE store spawns the wrapped language_server exe: ' + JSON.stringify(apiIde));
  check(apiCli && apiCli.exe === CLI_EXE && apiCli.preArgs.join() === 'agentapi', 'CLI store spawns the wrapped CLI exe: ' + JSON.stringify(apiCli));
  check(agy.conversationDb(CONV.shared, 'agy') === convDb(IDE, CONV.shared) && agy.conversationDb(CONV.shared, 'agycli') === convDb(CLI, CONV.shared),
    'conversation db resolves per store');
  check(agy.convTitleOf(CONV.shared, 'agy') === 'IDE copy' && agy.convTitleOf(CONV.shared, 'agycli') === 'CLI copy' && agy.convTitleOf(CONV.shared) === 'IDE copy',
    'the shared conversation takes its title from its own store (default = IDE): ' + JSON.stringify([agy.convTitleOf(CONV.shared, 'agy'), agy.convTitleOf(CONV.shared, 'agycli')]));
  mkDb(IDE, CONV.ideOnly, [[1, 15, stepBytes(CALL)], [2, 132, stepBytes(RESULT)]]);
  mkDb(IDE, CONV.shared, [[1, 1, NOISE]]);
  await sleep(30);
  mkDb(CLI, CONV.cliOnly, [[1, 1, NOISE], [2, 15, stepBytes(CALL)]]); // written last: newest mtime, call in flight
  check(await agy.maxStepIdx(CONV.cliOnly) === -1 && await agy.maxStepIdx(CONV.cliOnly, { profile: 'agycli' }) === 2
    && await agy.maxStepIdx(CONV.ideOnly, { profile: 'agycli' }) === -1 && await agy.maxStepIdx(CONV.ideOnly) === 2,
    'step reader looks in the store it is told to');

  log('[2] findPendingCaller across both stores');
  const parked = parkBridge(CLI_BRIDGE, 'agycli:' + CONV.cliOnly);
  let t0 = Date.now();
  let found = await agy.findPendingCaller({ timeoutMs: 1500 });
  check(found && found.conversationId === CONV.cliOnly && found.profile === 'agycli' && found.sessionId === 'agycli:' + CONV.cliOnly
    && found.name === CLI_BRIDGE && found.idx === 2,
    'a call in flight in the CLI store is attributed to that store\'s conversation and its live bridge: ' + JSON.stringify(found) + ' (' + (Date.now() - t0) + 'ms)');
  parked.drop();
  found = await agy.findPendingCaller({ timeoutMs: 1500 });
  check(found && found.profile === 'agycli' && found.conversationId === CONV.cliOnly && found.name === null,
    'same call with no live bridge: name=null, still the CLI store: ' + JSON.stringify(found));
  parked.write();
  appendStep(CLI, CONV.cliOnly, 3, 132, stepBytes(RESULT)); // the CLI call completes
  await sleep(30);
  appendStep(IDE, CONV.ideOnly, 3, 15, stepBytes(CALL));    // now a desktop conversation is calling (newest db)
  found = await agy.findPendingCaller({ timeoutMs: 1500 });
  check(found && found.profile === 'agy' && found.conversationId === CONV.ideOnly && found.sessionId === 'agy:' + CONV.ideOnly && found.name === null,
    'a call in flight in the IDE store is attributed to the IDE store: ' + JSON.stringify(found));

  log('[3] session id as other peers see it + wiring');
  const peerSrc = fs.readFileSync(path.join(ROOT, 'lib', 'peer.js'), 'utf8');
  check(/const a = \/\^\(agy\|agycli\):\/\.exec\(s\);/.test(peerSrc), 'lib/peer.js shortSession keeps the store prefix (agy:… / agycli:…)');
  const bridgeSrc = fs.readFileSync(path.join(ROOT, 'tools', 'agy', 'agy-bridge.js'), 'utf8');
  check(/const KEY = agy\.profileOf\(arg\('profile', process\.env\.AGY_PROFILE\)\)\.key;/.test(bridgeSrc) &&
    /sessionId: SESSION/.test(bridgeSrc) && !/sessionId: 'agy:' \+ CONV/.test(bridgeSrc) && /return `\$\{KEY\}-\$\{short\}（\$\{clean\}）`;/.test(bridgeSrc),
    'agy-bridge.js takes --profile / AGY_PROFILE and names itself + its session by it (agy-… / agycli-…)');
  check(/agy\.findLs\(KEY\)/.test(bridgeSrc) && /agy\.agySendMessage\(CONV, body, \{ asUser: AS_USER, profile: KEY \}\)/.test(bridgeSrc) &&
    /agy\.maxStepIdx\(CONV, \{ profile: KEY \}\)/.test(bridgeSrc) && /agy\.readAgentReplies\(CONV, lastIdx, \{ profile: KEY \}\)/.test(bridgeSrc) &&
    /agy\.convTitleOf\(convId, KEY\)/.test(bridgeSrc),
    'every store access in the bridge goes through its profile');
  const supSrc = fs.readFileSync(path.join(ROOT, 'tools', 'dsh', 'register-all.js'), 'utf8');
  check(/'--conversation', c\.id, '--profile', key\]/.test(supSrc) && /\$env:AGY_PROFILE=' \+ q\(key\)/.test(supSrc) &&
    /liveBridgeName\(key \+ ':' \+ c\.id, runningPid\)/.test(supSrc) && /\.\.\.r\.agycli\.values\(\)/.test(supSrc) &&
    /key === 'agycli' \? running\.agycli : running\.agy/.test(supSrc),
    'the supervisor scans every store, spawns bridges with their profile and retires/kills them by it');
  const cliSrc = fs.readFileSync(path.join(ROOT, 'bin', 'cc-bridge.js'), 'utf8');
  check((cliSrc.match(/\^\(dsh-\|agy-\|agycli-\)/g) || []).length === 3, 'cc-bridge bridges counts and waits for agycli-* daemons too');
  check(/--profile agy\|agycli/.test(cliSrc), 'CLI help documents --profile');

  log('[4] MCP server end to end (real server process, real pipe transport)');
  const target = new Peer({ name: 'zz-profile-probe-target', pipePath: '\\\\.\\pipe\\cc-msg-zz-profile-probe-target' });
  await target.start();
  const c = spawn(process.execPath, [path.join(ROOT, 'mcp', 'server.js'), 'mcp'], {
    env: { ...process.env, USERPROFILE: FAKE_HOME, CC_BRIDGE_CALLER_TIMEOUT_MS: '700', CC_BRIDGE_NAME: 'agy-mcp-probe', CC_BRIDGE_CALLER_DETECT: 'agy' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buf = '';
  const waiters = new Map();
  let nextId = 1;
  c.stderr.on('data', d => { if (DIAG) log('  [stderr] ' + String(d).trim()); });
  c.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      let j; try { j = JSON.parse(line); } catch (_) { continue; }
      const w = waiters.get(j.id);
      if (w) { waiters.delete(j.id); w(j); }
    }
  });
  const rpc = (method, params) => new Promise((res) => {
    const id = nextId++;
    waiters.set(id, res);
    c.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const call = async (name, args) => {
    const j = await rpc('tools/call', { name, arguments: args });
    const text = j.result && j.result.content && j.result.content[0].text;
    try { return JSON.parse(text); } catch (_) { return { raw: text }; }
  };
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'probe', version: '0' } });
  const next = async () => {
    const arr = await Promise.race([target.recv(8000), sleep(8000).then(() => null)]);
    return Array.isArray(arr) ? arr[0] : arr;
  };
  const who = await call('cc_who');
  const row = who.peers && who.peers.find(p => p.name === CLI_BRIDGE);
  check(row && row.session === 'agycli:29a851e8', 'cc_who shows the CLI conversation as session=agycli:29a851e8: ' + JSON.stringify(row && row.session));
  // complete the IDE call, then put a CLI call in flight (newest db): the Winc conversation is calling cc_send
  appendStep(IDE, CONV.ideOnly, 4, 132, stepBytes(RESULT));
  await sleep(30);
  appendStep(CLI, CONV.cliOnly, 4, 15, stepBytes(CALL));
  t0 = Date.now();
  const r = await call('cc_send', { to: 'zz-profile-probe-target', text: 'from winc' });
  const m = await next();
  check(r.ok === true && r.asDetected === true, 'cc_send without as= from the CLI store reports asDetected: ' + JSON.stringify(r) + ' (' + (Date.now() - t0) + 'ms)');
  check(m && m.fromName === CLI_BRIDGE, 'the recipient sees the CLI conversation\'s bridge as sender: from-name=' + (m && m.fromName));
  c.kill();
  target.stop();
  parked.helper.kill();
  parked.drop();

  log('[5] an agy bridge whose Antigravity runtime is down tells the sender instead of dropping the message');
  const DOWN = 'agycli-probe-down';
  fs.rmSync(path.join(CLI, 'daemon'), { recursive: true, force: true }); // the CLI exited: its daemon/hub files are gone
  const bridge = spawn(process.execPath, [path.join(ROOT, 'tools', 'agy', 'agy-bridge.js'), '--conversation', CONV.cliOnly, '--profile', 'agycli'], {
    env: { ...process.env, USERPROFILE: FAKE_HOME, BRIDGE_NAME: DOWN },
    stdio: 'ignore',
  });
  const sender = new Peer({ name: 'zz-profile-probe-sender', pipePath: '\\\\.\\pipe\\cc-msg-zz-profile-probe-sender' });
  await sender.start();
  await sleep(1500);
  await sender.send(DOWN, 'hello from a DSH session');
  const back = await Promise.race([sender.recv(6000), sleep(6000).then(() => null)]);
  const first = Array.isArray(back) ? back[0] : back;
  check(first && /未送达/.test(first.text) && /not running/.test(first.text) && first.fromName === DOWN,
    'the sender gets the failure back: ' + JSON.stringify(first && { from: first.fromName, text: String(first.text).slice(0, 110) }));
  bridge.kill();
  sender.stop();

  log('[6] a machine with the desktop IDE only');
  fs.rmSync(CLI, { recursive: true, force: true });
  check(agy.installedProfiles().map(p => p.key).join() === 'agy' && agy.findLs('agycli') === null && agy.findAgentApi('agycli') === null,
    'without ~/.gemini/antigravity-cli only the IDE store exists');
  await sleep(30);
  appendStep(IDE, CONV.ideOnly, 5, 15, stepBytes(CALL));
  found = await agy.findPendingCaller({ timeoutMs: 1500 });
  check(found && found.profile === 'agy' && found.conversationId === CONV.ideOnly, 'caller detection keeps working on the IDE-only layout: ' + JSON.stringify(found));
}

const guard = setTimeout(() => { log('TIMEOUT'); process.exit(1); }, 60000);
main().catch(e => { fail++; log('  FAIL probe crashed: ' + (e && e.stack || e)); }).finally(() => {
  clearTimeout(guard);
  os.homedir = realHomedir;
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
  log(`${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
});
