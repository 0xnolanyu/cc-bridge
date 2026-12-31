'use strict';
// Peer: bind inbox + register in CC's session registry + heartbeat. One process = one peer.
const registry = require('./registry');
const { Inbox } = require('./inbox');
const sender = require('./sender');

// Render the underlying agent session a bridge serves: "dsh:18daa312" / "agy:7eee3e5f" / "agycli:29a851e8".
// Bridges that did not publish a real session id (hasSession=false → random placeholder uuid)
// yield null, so the placeholder is never mistaken for an address.
function shortSession(r) {
  if (!r || !r.hasSession || !r.sessionId) return null;
  const s = String(r.sessionId);
  // agy:<id> (Antigravity desktop IDE) / agycli:<id> (Antigravity CLI): keep the prefix that names the store
  const a = /^(agy|agycli):/.exec(s);
  if (a) return a[1] + ':' + s.slice(a[1].length + 1, a[1].length + 9);
  return 'dsh:' + s.replace(/^session-/, '').slice(0, 8);
}

class Peer {
  constructor(opts = {}) {
    this.name = opts.name || process.env.CC_BRIDGE_NAME || 'dsh-bridge';
    // Default pipe follows the name (\\.\pipe\cc-msg-<name>), as documented. A fixed default made
    // every differently named Peer without CC_BRIDGE_PIPE collide on the same pipe (EADDRINUSE).
    this.pipePath = opts.pipePath || process.env.CC_BRIDGE_PIPE || '\\\\.\\pipe\\cc-msg-' + this.name;
    this.sessionId = opts.sessionId || null;
    this.inboxFile = opts.inboxFile || process.env.CC_BRIDGE_INBOX_FILE ||
      require('path').join(require('os').homedir(), '.cc-bridge', 'inbox.jsonl');
    this.inbox = null;
    this.hbTimer = null;
    this.status = 'idle';
  }

  // opts.sessionId: the DSH/agy session this bridge serves (published in the registry record).
  async start() {
    const reg = registry.registerSelf({ pipePath: this.pipePath, name: this.name, sessionId: this.sessionId });
    this.peerToken = reg.peerToken;
    // Install cleanup immediately after registering, so a later start() failure cannot leak a record.
    const bye = () => this.stop();
    process.once('exit', bye);
    process.once('SIGINT', () => { bye(); process.exit(0); });
    process.once('SIGTERM', () => { bye(); process.exit(0); });
    this.inbox = new Inbox({ pipePath: this.pipePath, peerToken: reg.peerToken, inboxFile: this.inboxFile });
    try {
      await this.inbox.start();
    } catch (e) {
      // Without an inbox this process can receive nothing: drop the registry record just written,
      // otherwise CC sessions would list a peer whose pipe belongs to another process.
      this.stop();
      if (e && e.code === 'EADDRINUSE') {
        throw new Error(`inbox pipe ${this.pipePath} is already in use: another bridge with this name is running. `
          + 'Start this one under a different CC_BRIDGE_NAME or CC_BRIDGE_PIPE.');
      }
      throw e;
    }
    this.hbTimer = setInterval(() => registry.heartbeatSelf(this.pipePath, this.status), 30000);
    return this;
  }

  stop() {
    if (this.hbTimer) clearInterval(this.hbTimer);
    try { this.inbox && this.inbox.stop(); } catch (_) {}
    try { registry.unregisterSelf(this.pipePath); } catch (_) {}
  }

  who() {
    return registry.listPeers([process.pid]).map(r => ({
      name: r.name, sessionId: r.sessionId, hasSession: !!r.hasSession, session: shortSession(r), status: r.status,
      cwd: r.cwd, version: r.version, pid: r.pid, alive: registry.pidAlive(r.pid),
      inbox: r.messagingSocketPath
    }));
  }

  // Render the underlying agent session a bridge serves: "dsh:18daa312" / "agy:7eee3e5f".
  // Bridges that did not publish a real session id (hasSession=false → random placeholder uuid)
  // yield null, so the placeholder is never mistaken for an address.
  static shortSession(r) { return shortSession(r); }

  // to: session name | sessionId | "uds:<pipe>" | bare pipe path
  // opts.as: send under another registered peer's identity (e.g. a DSH session's
  // resident bridge). The daemon owning that pipe receives any reply and forwards it.
  async send(to, text, opts = {}) {
    const rec = registry.resolveTarget(to);
    if (!rec) throw new Error(`no live peer session matches "${to}" (see who())`);
    if (!registry.pidAlive(rec.pid)) throw new Error(`peer "${to}" (pid ${rec.pid}) is not alive`);
    const token = registry.peerTokenFor(rec); // receiver's key secret — sent as auth line when known
    let fromPipe = this.pipePath, fromName = this.name;
    if (opts.as) {
      const ident = registry.resolveTarget(opts.as);
      if (!ident) throw new Error(`no registered peer matches identity "${opts.as}" (see who())`);
      fromPipe = ident.messagingSocketPath;
      fromName = ident.name;
    }
    return sender.sendUserMessage(rec, {
      text, fromPipe, fromName, token
    });
  }

  recv(timeoutMs) { return this.inbox.recv(timeoutMs); }
  drain() { return this.inbox.drain(); }
}

module.exports = { Peer, shortSession };
