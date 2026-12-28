#!/usr/bin/env node
'use strict';
// Probe: who is calling cc_send? Antigravity runs ONE shared cc-bridge MCP server for all its
// conversations (lib/agents.js), so a reply sent without as= carried no caller identity.
// Two layers are probed here against a fake ~/.gemini/antigravity (synthetic conversation dbs)
// and an isolated registry:
//   1. lib/agy.js findPendingCaller - the language server persists the call_mcp_tool step
//      (step_type 15, payload carrying "ServerName":"cc-bridge","ToolName":"cc_send") before the
//      tool runs and appends the result step afterwards: a call step with no result step above it
//      is the call in flight.
//   2. mcp/server.js cc_send - without as=, and only under the shared agy server, attributes the
//      send to that conversation's live bridge; an as= that names no live bridge falls back to the
//      server's own name instead of failing.
// usage: node test/agy-caller-probe.js      (verbose: PROBE_DIAG=1)
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DIAG = process.env.PROBE_DIAG === '1';
const log = (l) => console.log(l);

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-bridge-caller-'));
const FAKE_HOME = path.join(TMP, 'home');
const SESS = path.join(TMP, 'sess');
const CONV_DIR = path.join(FAKE_HOME, '.gemini', 'antigravity', 'conversations');
fs.mkdirSync(CONV_DIR, { recursive: true });
fs.mkdirSync(SESS, { recursive: true });
process.env.CC_BRIDGE_SESSIONS_DIR = SESS;
// lib/agy.js resolves ~/.gemini/antigravity at require time: point it at the fake home first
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

// ── synthetic conversation dbs ───────────────────────────────────────────────────────────────
const CONV = {
  done: 'aaaaaaaa-1111-4111-8111-000000000001',   // call followed by its result step -> not pending
  pending: 'bbbbbbbb-2222-4222-8222-000000000002', // call step on top -> pending (the caller)
  otherTool: 'cccccccc-3333-4333-8333-000000000003', // pending call, but to cc_who -> ignored
  buried: 'dddddddd-4444-4444-8444-000000000004',   // pending call buried under 13 later steps -> ignored
  stale: 'eeeeeeee-5555-4555-8555-000000000005',    // pending call in a db idle for 2h -> ignored by the age filter
};
// The language server stores the protobuf's bytes as their comma-separated decimal dump (BLOB of
// ASCII digits); the reader turns that back into bytes and searches the embedded JSON as UTF-8.
const dump = (bytes) => Buffer.from(Array.from(bytes).join(','), 'latin1');
const NOISE = dump(Buffer.from([8, 18, 32]));
function stepBytes(obj) {
  return dump(Buffer.concat([Buffer.from([8, 18, 10, 34]), Buffer.from(JSON.stringify(obj), 'utf8'), Buffer.from([18, 0, 42, 7])]));
}
const CALL = { Arguments: { to: 'zz-caller-probe-target', text: 'x' }, ServerName: 'cc-bridge', ToolName: 'cc_send' };
const RESULT = { Response: JSON.stringify({ ok: true }), ServerName: 'cc-bridge', ToolName: 'cc_send' };
const mkDb = (convId, steps) => {
  const db = new DatabaseSync(path.join(CONV_DIR, convId + '.db'));
  db.exec('CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)');
  const ins = db.prepare('INSERT OR REPLACE INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)');
  for (const [idx, type, payload] of steps) ins.run(idx, type, payload);
  db.close();
};
const dbPath = (convId) => path.join(CONV_DIR, convId + '.db');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function main() {
  log('fake home ' + FAKE_HOME);
  // A registry record is filed under the owner's pid, and this process owns the target peer below:
  // the "calling conversation's bridge" therefore belongs to a parked helper process.
  const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  const BRIDGE = 'agy-bbbbb（probe）';
  const nowMs = Date.now();
  const fakeFile = path.join(SESS, helper.pid + '.json');
  const writeFake = () => fs.writeFileSync(fakeFile, JSON.stringify({
    pid: helper.pid, sessionId: 'agy:' + CONV.pending, hasSession: true, cwd: process.cwd(),
    startedAt: nowMs, procStart: '0', version: 'cc-bridge-probe', peerProtocol: 1, peerFeatures: [],
    kind: 'interactive', entrypoint: 'probe', pidDomain: 'win32:' + os.hostname().toLowerCase(),
    messagingSocketPath: '\\\\.\\pipe\\cc-msg-zz-agy-b', name: BRIDGE, nameSource: 'user', nameSince: nowMs,
    updatedAt: nowMs, status: 'idle', statusUpdatedAt: nowMs,
  }));
  writeFake();
  mkDb(CONV.done, [[1, 1, NOISE], [2, 15, stepBytes(CALL)], [3, 132, stepBytes(RESULT)], [4, 1, NOISE]]);
  mkDb(CONV.otherTool, [[1, 1, NOISE], [2, 15, stepBytes({ ...CALL, ToolName: 'cc_who' })]]);
  mkDb(CONV.buried, [[1, 15, stepBytes(CALL)], ...Array.from({ length: 13 }, (_, i) => [2 + i, 1, NOISE])]);
  mkDb(CONV.stale, [[1, 15, stepBytes(CALL)]]);
  const old = new Date(Date.now() - 2 * 3600 * 1000);
  fs.utimesSync(dbPath(CONV.stale), old, old);
  await sleep(30);
  mkDb(CONV.pending, [[1, 1, NOISE], [2, 15, stepBytes(CALL)]]); // written last: newest mtime

  log('[1] reader pendingCall mode');
  const rd = spawnSync(process.execPath, ['--experimental-sqlite', path.join(ROOT, 'lib', 'agy-steps-reader.js')],
    { input: JSON.stringify({ pendingCall: { server: 'cc-bridge', tool: 'cc_send' }, dbs: [CONV.done, CONV.pending, CONV.otherTool, CONV.buried].map(dbPath) }), encoding: 'utf8' });
  let pending = [];
  try { pending = JSON.parse(rd.stdout).pending; } catch (_) { log('  reader raw: ' + String(rd.stdout).slice(0, 200) + ' / ' + String(rd.stderr).slice(-200)); }
  check(pending.length === 1 && pending[0].convId === CONV.pending && pending[0].idx === 2,
    'exactly the one call in flight is reported (completed / other-tool / buried dbs stay silent): ' + JSON.stringify(pending));

  log('[2] findPendingCaller');
  let t0 = Date.now();
  const found = await agy.findPendingCaller({ timeoutMs: 1500 });
  check(found && found.conversationId === CONV.pending && found.name === BRIDGE && found.idx === 2,
    'finds the calling conversation and maps it to its live bridge: ' + JSON.stringify(found) + ' (' + (Date.now() - t0) + 'ms)');
  fs.rmSync(fakeFile);
  const none = await agy.findPendingCaller({ timeoutMs: 1500 });
  check(none && none.conversationId === CONV.pending && none.name === null, 'name=null once that conversation has no live bridge: ' + JSON.stringify(none));
  writeFake();

  log('[3] formatPeerMessage reply hint');
  const head = agy.formatPeerMessage({ from: 'uds:\\\\.\\pipe\\cc-msg-zz-x', fromName: 'cc-x', text: 'q', at: Date.now() }, undefined, { self: BRIDGE }).split('\n')[0];
  check(head.includes(`回信: cc_send to="cc-x" as="${BRIDGE}"`), 'header carries as=<own bridge name>: ' + head);

  log('[4] MCP server end-to-end (real server process, real pipe transport)');
  const target = new Peer({ name: 'zz-caller-probe-target', pipePath: '\\\\.\\pipe\\cc-msg-zz-caller-probe-target' });
  await target.start();
  const mkChild = (extraEnv) => {
    const c = spawn(process.execPath, [path.join(ROOT, 'mcp', 'server.js'), 'mcp'], {
      env: { ...process.env, USERPROFILE: FAKE_HOME, CC_BRIDGE_CALLER_TIMEOUT_MS: '700', ...extraEnv },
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
    return {
      c,
      async init() { await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'probe', version: '0' } }); },
      call: async (name, args) => {
        const j = await rpc('tools/call', { name, arguments: args });
        const text = j.result && j.result.content && j.result.content[0].text;
        try { return JSON.parse(text); } catch (_) { return { raw: text }; }
      },
    };
  };
  const next = async (label) => {
    const arr = await Promise.race([target.recv(8000), sleep(8000).then(() => null)]);
    const m = Array.isArray(arr) ? arr[0] : arr;
    if (!m) { check(false, label + ': target received nothing'); return null; }
    if (DIAG) log('  frame ' + JSON.stringify(m).slice(0, 300));
    return m;
  };

  // shared agy server: the send is attributed to the conversation with the call in flight
  const shared = mkChild({ CC_BRIDGE_NAME: 'agy-mcp-probe', CC_BRIDGE_CALLER_DETECT: 'agy' });
  await shared.init();
  t0 = Date.now();
  let r = await shared.call('cc_send', { to: 'zz-caller-probe-target', text: 'ping-1' });
  const m1 = await next('case A');
  check(r.ok === true && r.asDetected === true, 'A: cc_send without as reports asDetected under the shared agy server: ' + JSON.stringify(r) + ' (' + (Date.now() - t0) + 'ms)');
  check(m1 && m1.fromName === BRIDGE, 'A: the recipient sees the calling conversation\'s bridge as sender: from-name=' + (m1 && m1.fromName));

  // the call has completed (result step appended): nothing in flight -> the server's own name
  const dbp = new DatabaseSync(dbPath(CONV.pending));
  dbp.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (3, 132, ?)').run(stepBytes(RESULT));
  dbp.close();
  r = await shared.call('cc_send', { to: 'zz-caller-probe-target', text: 'ping-2' });
  const m2 = await next('case B');
  check(r.ok === true && r.asDetected === undefined && m2 && m2.fromName === 'agy-mcp-probe',
    'B: no call in flight -> plain send under the server\'s own name: ' + JSON.stringify(r) + ' from-name=' + (m2 && m2.fromName));

  // an as= that names no live bridge must not lose the message
  r = await shared.call('cc_send', { to: 'zz-caller-probe-target', text: 'ping-3', as: 'no-such-bridge-zz' });
  const m3 = await next('case C');
  check(r.ok === true && r.asFallback === 'no-such-bridge-zz' && m3 && m3.fromName === 'agy-mcp-probe',
    'C: unknown as= falls back to the server\'s own name and reports asFallback: ' + JSON.stringify(r) + ' from-name=' + (m3 && m3.fromName));

  // a pending call again, but a caller that sends through an ordinary (per-session) server: no detection
  const dbq = new DatabaseSync(dbPath(CONV.pending));
  dbq.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (4, 15, ?)').run(stepBytes(CALL));
  dbq.close();
  const plain = mkChild({ CC_BRIDGE_NAME: 'cc-probe-plain', CC_BRIDGE_CALLER_DETECT: '' });
  await plain.init();
  t0 = Date.now();
  r = await plain.call('cc_send', { to: 'zz-caller-probe-target', text: 'ping-4' });
  const m4 = await next('case D');
  check(r.ok === true && r.asDetected === undefined && m4 && m4.fromName === 'cc-probe-plain' && Date.now() - t0 < 600,
    'D: an ordinary cc-bridge server does no caller detection (no wait, own name): ' + JSON.stringify(r) + ' from-name=' + (m4 && m4.fromName) + ' (' + (Date.now() - t0) + 'ms)');

  // explicit as= wins: the server must not consult the conversation store at all
  const dbr = new DatabaseSync(dbPath(CONV.pending));
  dbr.exec('DELETE FROM steps'); // nothing in flight any more - an explicit as= is still honoured
  dbr.close();
  r = await shared.call('cc_send', { to: 'zz-caller-probe-target', text: 'ping-5', as: BRIDGE });
  const m5 = await next('case E');
  check(r.ok === true && r.asDetected === undefined && m5 && m5.fromName === BRIDGE, 'E: explicit as= is used as given: ' + JSON.stringify(r) + ' from-name=' + (m5 && m5.fromName));

  shared.c.kill(); plain.c.kill();
  target.stop();
  helper.kill();
  try { fs.rmSync(fakeFile, { force: true }); } catch (_) {}
}

const guard = setTimeout(() => { log('TIMEOUT'); process.exit(1); }, 60000);
main().catch(e => { fail++; log('  FAIL probe crashed: ' + (e && e.stack || e)); }).finally(() => {
  clearTimeout(guard);
  os.homedir = realHomedir;
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
  log(`${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
});
