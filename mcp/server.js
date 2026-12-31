'use strict';
// stdio MCP server exposing the bridge. The server process IS the resident peer:
// it binds the inbox pipe, registers in CC's session registry, and heartbeats while alive.
// Tools:
//   cc_who()                      -> live CC peer sessions
//   cc_send(to, text)             -> inject a user message into a CC session
//   cc_recv(timeout_ms?)          -> long-block until a peer message arrives (push)
//   cc_status()                   -> bridge health + recent inbox events

// Guard: if this file is launched directly (`node server.js mcp`) the module is
// never invoked — `module.exports = startMcp` only defines the function, so the
// process exits 0 immediately and the host sees a dead MCP server with no tools.
// `require.main === module` makes the direct launch self-starting.
const readline = require('readline');
const { Peer } = require('../lib/peer');
const VERSION = require('../package.json').version;

module.exports = function startMcp() {
  const peer = new Peer();
  const PROTOCOL = '2025-06-18';
  // Antigravity runs ONE shared cc-bridge MCP server for all its conversations (lib/agents.js:
  // CC_BRIDGE_NAME=agy-mcp), so a cc_send without `as` has no caller identity. There, and only
  // there, the server works the caller out itself (lib/agy.js findPendingCaller).
  const CALLER_DETECT = process.env.CC_BRIDGE_CALLER_DETECT === 'agy' || process.env.CC_BRIDGE_NAME === 'agy-mcp';
  const CALLER_TIMEOUT_MS = Math.max(100, Number(process.env.CC_BRIDGE_CALLER_TIMEOUT_MS) || 3000);

  const TOOLS = [
    { name: 'cc_who', description: 'List live peer sessions bridged on this machine: Claude Code sessions, DSH sessions and Antigravity (agy) conversations — each a resident bridge with a name. Address peers by `name` (from this list). The 6-hex short id Claude Code shows for a bridge is only an alias of its pipe and changes when the pipe changes, so never address by it. `session` is the underlying session the bridge serves, to tell same-named bridges apart: dsh:xxxxxxxx (DSH session), agy:xxxxxxxx (Antigravity desktop conversation) or agycli:xxxxxxxx (Antigravity CLI conversation — a separate store, so the same conversation id can appear under both prefixes).', inputSchema: { type: 'object', properties: {} } },
    { name: 'cc_send', description: 'Send a message to a Claude Code session. The message is injected into its conversation; an idle session is woken. Use a session name from cc_who, a sessionId, or an explicit "uds:\\\\\\\\.\\\\pipe\\\\..." address. IMPORTANT: pass as=<your own bridge name> so the recipient knows which session is talking — it is the "dsh·<name>" / "cc·<name>" label shown in messages forwarded into the recipient\'s session (short id like dsh-a8c82 works); omit only if you have none.', inputSchema: { type: 'object', properties: { to: { type: 'string', description: 'peer session name | sessionId | uds:<pipe path>' }, text: { type: 'string', description: 'message body (plain text, first line should be self-contained)' }, as: { type: 'string', description: 'sender identity: your bridge name from cc_who (full "dsh-<id>（title）" or short id). Replies then reach your session.' } }, required: ['to', 'text'] } },
    { name: 'cc_recv', description: 'Block until a Claude Code session sends this bridge a message (push). Returns immediately if messages are already queued. Default timeout 55s returns an empty list.', inputSchema: { type: 'object', properties: { timeout_ms: { type: 'number', description: 'max wait, default 55000, cap 120000' } } } },
    { name: 'cc_status', description: 'Bridge health: registration, pipe, name, recent inbox events.', inputSchema: { type: 'object', properties: {} } }
  ];

  let started = null;
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');

  async function ensureStarted() {
    if (!started) {
      started = peer.start().then(() => ({
        pipe: peer.pipePath, name: peer.name,
        sessionsDir: require('../lib/registry').sessionsDir()
      }));
    }
    return started;
  }

  async function callTool(name, args) {
    await ensureStarted();
    if (name === 'cc_who') {
      return JSON.stringify({ peers: peer.who() }, null, 2);
    }
    if (name === 'cc_send') {
      let as = args.as ? String(args.as) : '';
      let detected = false;
      if (!as && CALLER_DETECT) {
        // one shared server serves every agy conversation: attribute the send to the one with this call in flight
        try { const c = await require('../lib/agy').findPendingCaller({ timeoutMs: CALLER_TIMEOUT_MS }); if (c && c.name) { as = c.name; detected = true; } } catch (_) {}
      }
      try {
        const r = await peer.send(args.to, String(args.text), as ? { as } : {});
        return JSON.stringify({ ok: true, ...r, ...(detected ? { asDetected: true } : {}) }, null, 2);
      } catch (e) {
        // an `as` that names no live bridge must not lose the message: send under our own name and say so
        if (as && /no registered peer matches identity/.test(String(e && e.message))) {
          const r = await peer.send(args.to, String(args.text));
          return JSON.stringify({ ok: true, ...r, asFallback: as }, null, 2);
        }
        throw e;
      }
    }
    if (name === 'cc_recv') {
      const t = Math.max(0, Math.min(Number(args.timeout_ms) || 55000, 120000));
      const msgs = await peer.recv(t);
      return JSON.stringify({ messages: msgs.map(m => ({ from: m.fromName || m.from, text: m.text, msgId: m.msgId, at: m.at })) }, null, 2);
    }
    if (name === 'cc_status') {
      const info = await started;
      return JSON.stringify({ ...info, registered: true, recentEvents: peer.inbox.log.slice(-20) }, null, 2);
    }
    throw new Error(`unknown tool ${name}`);
  }

  rl.on('line', (line) => {
    if (!line.trim()) return;
    let req;
    try { req = JSON.parse(line); } catch (_) { return; }
    const { id, method, params } = req;
    if (method === 'initialize') {
      write({ jsonrpc: '2.0', id, result: { protocolVersion: params && params.protocolVersion || PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: 'cc-bridge', version: VERSION } } });
    } else if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      /* ignore */
    } else if (method === 'ping') {
      write({ jsonrpc: '2.0', id, result: {} });
    } else if (method === 'tools/list') {
      write({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    } else if (method === 'tools/call') {
      callTool(params.name, params.arguments || {})
        .then((text) => write({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } }))
        .catch((e) => write({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'error: ' + (e.message || String(e)) }], isError: true } }));
    } else if (id !== undefined) {
      write({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } });
    }
  });

  const bye = () => { try { peer.stop(); } catch (_) {} };
  process.on('SIGINT', () => { bye(); process.exit(0); });
  process.on('SIGTERM', () => { bye(); process.exit(0); });
  process.on('exit', bye);
  // MCP host closed stdin -> shut down cleanly (heartbeat would keep the loop alive)
  rl.on('close', () => { bye(); process.exit(0); });

  // start registering eagerly so CC peers see us before the first tool call
  ensureStarted().catch((e) => process.stderr.write(`cc-bridge startup: ${e.message}\n`));
};

if (require.main === module) module.exports();
