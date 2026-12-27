'use strict';
// Spawn the MCP server (or --diag) keeping stdin OPEN like a real MCP host, and
// log every raw byte both ways. usage: node mcp-probe.js [--diag]
const { spawn } = require('child_process');
const fs = require('fs');
const OUT = 'E:\\workspaces\\dsh\\cc-bridge\\test\\mcp-probe.out.txt';
const log = (...a) => fs.appendFileSync(OUT, a.join(' ') + '\n');
try { fs.unlinkSync(OUT); } catch (_) {}
const diag = process.argv.includes('--diag');
const env = { ...process.env, CC_BRIDGE_NAME: process.env.PROBE_NAME || 'agy-mcp-probe' };
const script = diag ? 'E:\\workspaces\\dsh\\cc-bridge\\test\\mcp-probe-diag.js' : 'E:\\workspaces\\dsh\\cc-bridge\\mcp\\server.js';
const child = spawn(process.execPath, diag ? [script] : [script, 'mcp'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
log('spawned pid', child.pid, diag ? '(diag)' : '(mcp server)');
let buf = '';
let done = false;
child.stdout.on('data', (d) => {
  if (!diag) log('[stdout]', JSON.stringify(String(d).slice(0, 300)));
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (diag) continue;
    let j; try { j = JSON.parse(line); } catch (_) { continue; }
    if (j.id === 1) {
      log('got initialize response -> sending cc_who');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'cc_who', arguments: {} } }) + '\n');
    } else if (j.id === 2) {
      const text = j.result && j.result.content && j.result.content[0].text;
      let peers = [];
      try { peers = JSON.parse(text).peers || []; } catch (_) { log('cc_who raw:', text); }
      log('cc_who -> ' + peers.length + ' peers');
      for (const p of peers) log('  ' + p.name + ' | v=' + p.version + ' | pid=' + p.pid + ' | alive=' + p.alive + ' | session=' + (p.session || '(none)'));
      done = true;
      child.stdin.end();
    }
  }
});
child.stderr.on('data', (d) => log('[stderr] ' + d));
child.on('close', (c) => { log('child exit', c, done ? '(after answer)' : '(BEFORE answer)'); if (done) { clearTimeout(timer); process.exit(0); } });
child.on('error', (e) => log('spawn error', e.message));
if (!diag) {
  child.stdin.write(JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'probe', version: '0' } },
  }) + '\n');
}
const timer = setTimeout(() => { log('TIMEOUT'); child.kill(); process.exit(1); }, 15000);
