'use strict';
// who-session-probe.js — verifies that cc_who (both MCP path and native plugin path)
// publishes the `session` field (dsh:xxxxxxxx / agy:xxxxxxxx) and hides placeholder uuids.
// Uses an isolated registry dir + pipe names so it never touches the live bridges.
//   node test/who-session-probe.js
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

const ROOT = path.join(__dirname, '..');
const REG = path.join(os.tmpdir(), 'ccbridge-who-probe');
const PEER = path.join(ROOT, 'lib', 'peer.js');

function startPeer(name, pipe, sessionId) {
  return spawn(process.execPath, ['-e',
    'const { Peer } = require(' + JSON.stringify(PEER) + ');' +
    'const pe = new Peer(' + JSON.stringify({ name, pipePath: pipe, sessionId }) + ');' +
    'pe.start().then(() => setTimeout(() => process.exit(0), 8000));',
  ], { stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, CC_BRIDGE_SESSIONS_DIR: REG } });
}

function mcpCall(name, args) {
  return new Promise((resolve) => {
    const srv = spawn(process.execPath, [path.join(ROOT, 'mcp', 'server.js'), 'mcp'], {
      stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, CC_BRIDGE_SESSIONS_DIR: REG, CC_BRIDGE_PIPE: '\\\\.\\pipe\\zz-who-probe' },
    });
    let buf = '';
    srv.stdout.on('data', (d) => { buf += d; });
    const send = (o) => srv.stdin.write(JSON.stringify(o) + '\n');
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'probe', version: '1' } } });
    setTimeout(() => { send({ jsonrpc: '2.0', method: 'notifications/initialized' }); send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }); }, 800);
    setTimeout(() => {
      srv.kill();
      const line = buf.split('\n').filter(Boolean).reverse().find((l) => l.includes('"id":2'));
      try { resolve(JSON.parse(line).result.content[0].text); } catch (_) { resolve('RAW:' + buf.slice(-400)); }
    }, 2600);
  });
}

(async () => {
  fs.rmSync(REG, { recursive: true, force: true });
  fs.mkdirSync(REG, { recursive: true });
  const kids = [
    startPeer('zz-t-dsh', '\\\\.\\pipe\\zz-t-dsh', 'session-18daa312-ca62-45b3-a687-73f5604015d5'),
    startPeer('zz-t-agy', '\\\\.\\pipe\\zz-t-agy', 'agy:7eee3e5f-b4bf-42c2-8d51-b53550fe8529'),
    startPeer('zz-t-anon', '\\\\.\\pipe\\zz-t-anon', undefined),
  ];
  await new Promise((r) => setTimeout(r, 1500));

  let fail = 0;
  const check = (label, got, want) => { const ok = got === want; if (!ok) fail++; console.log((ok ? 'PASS ' : 'FAIL ') + label + ' → ' + JSON.stringify(got) + (ok ? '' : '  (want ' + JSON.stringify(want) + ')')); };

  // --- MCP path (what mcp__cc-bridge__cc_who returns) ---
  const mcp = JSON.parse(await mcpCall('cc_who', {}));
  const byName = Object.fromEntries(mcp.peers.map((p) => [p.name, p]));
  check('mcp  zz-t-dsh.session', byName['zz-t-dsh'] && byName['zz-t-dsh'].session, 'dsh:18daa312');
  check('mcp  zz-t-agy.session', byName['zz-t-agy'] && byName['zz-t-agy'].session, 'agy:7eee3e5f');
  check('mcp  zz-t-anon.session', byName['zz-t-anon'] && byName['zz-t-anon'].session, null);

  // --- native plugin path (plugin.apply registers tools; call cc_who directly) ---
  const prevDir = process.env.CC_BRIDGE_SESSIONS_DIR;
  process.env.CC_BRIDGE_SESSIONS_DIR = REG;
  delete require.cache[require.resolve(path.join(ROOT, 'lib', 'registry'))];
  const plugin = require(path.join(ROOT, 'native', 'plugin'));
  let ccWho = null;
  plugin.apply({ tools: { register: (t) => { if (t.name === 'cc_who') ccWho = t; } } });
  const nat = await ccWho.execute();
  const nBy = Object.fromEntries(nat.peers.map((p) => [p.name, p]));
  check('plug zz-t-dsh.session', nBy['zz-t-dsh'] && nBy['zz-t-dsh'].session, 'dsh:18daa312');
  check('plug zz-t-agy.session', nBy['zz-t-agy'] && nBy['zz-t-agy'].session, 'agy:7eee3e5f');
  check('plug zz-t-anon.session', nBy['zz-t-anon'] && nBy['zz-t-anon'].session, null);
  if (prevDir === undefined) delete process.env.CC_BRIDGE_SESSIONS_DIR; else process.env.CC_BRIDGE_SESSIONS_DIR = prevDir;

  kids.forEach((k) => k.kill());
  fs.rmSync(REG, { recursive: true, force: true });
  console.log(fail ? `\n${fail} FAILED` : '\nALL PASS');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
