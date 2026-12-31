#!/usr/bin/env node
'use strict';
// cc-bridge CLI: who | send | recv | status | mcp | setup | agy-bridge | bridges
const path = require('path');
const { Peer } = require('../lib/peer');
const registry = require('../lib/registry');

const [, , cmd, ...rest] = process.argv;
const args = {};
for (let i = 0; i < rest.length; i += 2) args[rest[i].replace(/^--/, '')] = rest[i + 1];

function fail(e) { console.error('cc-bridge:', e.message || e); process.exit(1); }

(async () => {
  if (cmd === 'who' || cmd === 'status') {
    const peers = registry.listPeers([process.pid]);
    for (const p of peers) {
      console.log(`${String(p.name).padEnd(20)} ${p.status.padEnd(6)} pid=${p.pid} alive=${registry.pidAlive(p.pid)} v=${p.version} cwd=${p.cwd}`);
    }
    console.log(`-- ${peers.length} live peer session(s) in ${registry.sessionsDir()}`);
    return;
  }

  if (cmd === 'send') {
    if (!args.to || args.text === undefined) { console.error('usage: cc-bridge send --to <name|uds:pipe> --text "..." [--as <bridge-name>]'); process.exit(2); }
    const peer = new Peer();
    if (args.as) {
      // Identity comes from the --as peer (its resident daemon owns the pipe); no bind needed.
      const r = await peer.send(args.to, args.text, { as: args.as });
      console.log(JSON.stringify({ ok: true, ...r }));
      return;
    }
    // one-shot send still needs a registered identity for the reply address to be vouched
    await peer.start();
    try {
      const r = await peer.send(args.to, args.text);
      console.log(JSON.stringify({ ok: true, ...r }));
    } finally { peer.stop(); }
    return;
  }

  if (cmd === 'recv') {
    const peer = new Peer();
    await peer.start();
    const t = parseInt(args.timeout || '120000', 10);
    console.log(`waiting up to ${t}ms on ${peer.pipePath} (name=${peer.name}) ...`);
    const msgs = await peer.recv(t);
    for (const m of msgs) console.log(JSON.stringify({ from: m.fromName || m.from, text: m.text, msgId: m.msgId, at: m.at }));
    peer.stop();
    return;
  }

  if (cmd === 'mcp') {
    require('../mcp/server')();
    return;
  }

  if (cmd === 'setup') {
    const agents = require('../lib/agents');
    const report = agents.run({ uninstall: rest.includes('--uninstall') });
    console.log(JSON.stringify(report, null, 2));
    console.error(rest.includes('--uninstall')
      ? 'agy/agent MCP entries removed. Restart agy conversations to take effect.'
      : 'agent MCP entries written. Restart agy conversations to gain cc_who/cc_send.');
    return;
  }

  if (cmd === 'agy-bridge') {
    require('../tools/agy/agy-bridge');
    return;
  }

  if (cmd === 'bridges') {
    // Manage the DSH-side bridge supervisor (register-all.js --watch) and its daemons.
    const sub = rest[0] || 'status';
    const { execFileSync } = require('child_process');
    const os = require('os');
    const fs = require('fs');
    const TOOL = path.join(__dirname, '..', 'tools', 'dsh', 'register-all.js');
    const readLock = () => { try { return parseInt(fs.readFileSync(path.join(os.homedir(), '.cc-bridge', 'supervisor.lock'), 'utf8').trim(), 10); } catch (_) { return NaN; } };
    const startDetached = () => {
      const { spawn } = require('child_process');
      // detached + unref: the supervisor must outlive this CLI invocation and any shell that ran it.
      const out = fs.openSync(path.join(os.homedir(), '.cc-bridge', 'supervisor.out.log'), 'a');
      const child = spawn(process.execPath, [TOOL, '--watch'], { detached: true, stdio: ['ignore', out, out], windowsHide: true });
      child.unref();
      return child.pid;
    };
    if (sub === 'start' || sub === 'restart') {
      if (sub === 'restart') {
        // 1) stop supervisor, 2) kill every dsh-*/agy-*/agycli-* daemon, 3) start a fresh supervisor that respawns all.
        execFileSync(process.execPath, [TOOL, '--restart'], { stdio: 'inherit' });
        // give the killed daemons a moment to release their named pipes (max 8s)
        const reg = require('../lib/registry');
        for (let waited = 0; waited < 8000; waited += 250) {
          const busy = reg.listPeers().some((p) => /^(dsh-|agy-|agycli-)/.test(p.name) && reg.pidAlive(p.pid));
          if (!busy) break;
          await new Promise((r) => setTimeout(r, 250));
        }
      }
      const pid = startDetached();
      console.log(`supervisor started pid=${pid}`);
      await new Promise((r) => setTimeout(r, 3000));
      const rows = require('../lib/registry').listPeers().filter((p) => /^(dsh-|agy-|agycli-)/.test(p.name));
      console.log(`daemons up: ${rows.length}`);
      console.log(`log: ${path.join(os.homedir(), '.cc-bridge', 'supervisor.log')}`);
      return;
    }
    if (sub === 'stop') {
      execFileSync(process.execPath, [TOOL, '--stop'], { stdio: 'inherit' });
      return;
    }
    // status (default)
    const pid = readLock();
    const alive = Number.isFinite(pid) && require('../lib/registry').pidAlive(pid);
    const rows = require('../lib/registry').listPeers().filter((p) => /^(dsh-|agy-|agycli-)/.test(p.name));
    console.log(`supervisor ${alive ? 'running pid=' + pid : 'NOT running'} | daemons=${rows.length}`);
    console.log(rows.map((p) => `${p.name.padEnd(40)} pid=${p.pid} alive=${require('../lib/registry').pidAlive(p.pid)} session=${p.hasSession ? p.sessionId : '(none)'}`).join('\n'));
    return;
  }

  console.log('cc-bridge — DSH <-> Claude Code peer bridge\n' +
    'usage:\n' +
    '  cc-bridge who                                   list live Claude Code sessions\n' +
    '  cc-bridge send --to <name|uds:pipe> --text "…" [--as <bridge-name>]\n' +
    '                                                 send under another registered identity (e.g. your session bridge)\n' +
    '  cc-bridge bridges [status|start|stop|restart]    manage the DSH/agy bridge supervisor + daemons\n' +
    '  cc-bridge recv [--timeout ms]                   register + wait for one message\n' +
    '  cc-bridge mcp                                   run the stdio MCP server (bridge stays resident)\n' +
    '  cc-bridge setup [--uninstall]                   wire MCP entries into detected agent CLIs (agy)\n' +
    '  cc-bridge agy-bridge --conversation <id> [--profile agy|agycli] [--name n]\n' +
    '                                                 bridge one Antigravity conversation into the registry (agy = desktop IDE store, agycli = CLI store)');
})().catch(fail);
