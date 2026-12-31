'use strict';
// agy (Antigravity) control surface for cc-bridge.
//
// Antigravity ships as separate runtimes that do not share a store. Each one is a "profile":
//
//   key     runtime               data dir                   hub file                agentapi entry
//   agy     desktop IDE            ~/.gemini/antigravity      daemon/hub_<port>.json  bin/agentapi.bat -> language_server.exe agentapi
//   agycli  CLI (ACP, e.g. Winc)   ~/.gemini/antigravity-cli  daemon/cli_<port>.json  bin/agentapi.bat -> cli_windows_x64.exe agentapi
//
// A conversation lives in exactly one store, and the same conversation id may exist in several (a
// conversation copied from the IDE into the CLI store). A conversation is therefore addressed as
// <profile>:<conversationId> (agy:<id> / agycli:<id>) and its bridge is named agy-<id5>（title） /
// agycli-<id5>（title）. Every function takes the profile through its options (`profile`); without
// one the IDE store is meant.
//
// Facts verified live on this machine (IDE 2026-12-26, CLI 2026-12-31):
//   - agentapi commands (Usage: agentapi <command> [args]):
//       get-conversation-metadata <conversation_id>
//       new-conversation [--model=<flash_lite|flash|pro|model_id>] [--title=<title>] [--profile=<profile>] <prompt>
//       send-message [--title=<title>] [--as-user [--model=<...>]] <recipient_id> <content>
//   - auth env: ANTIGRAVITY_LS_ADDRESS = http://127.0.0.1:<httpPort>
//               ANTIGRAVITY_CSRF_TOKEN = csrfToken
//     both read from the profile's daemon dir (freshest hub file; rewritten on every start, and the
//     CLI deletes its file when the worker exits, so always re-read before spawning).
//   - inbound messages land in the conversation as a system message
//     ("Message from System", priority=MESSAGE_PRIORITY_HIGH).
//   - the agent's replies land in the conversation SQLite db
//     (<data dir>/conversations/<id>.db), table `steps` — same schema in both stores:
//     idx, step_type (14=user turn, 15=agent reply, 101=system message), step_payload.
//   - each agentapi.bat wraps one exe ("<…>.exe" agentapi %*). Spawning .bat/.cmd from Node >= 18
//     throws EINVAL without shell, so the wrapped exe is spawned directly (identical behaviour).
const os = require('os');
const path = require('path');
const fs = require('fs');
const { spawn, spawnSync } = require('child_process');

const DEFAULT_PROFILE = 'agy';

const PROFILES = [
  {
    key: 'agy', label: 'Antigravity IDE', hubGlob: 'hub_*.json',
    dir: () => path.join(os.homedir(), '.gemini', 'antigravity'),
    hubFile: /^hub_\d+\.json$/,
    // install locations for when the bat is missing; on POSIX call the language_server binary
    // with `agentapi` as the first argument.
    fallbacks: () => {
      const d = path.join(process.env.LOCALAPPDATA || path.sep, 'Programs', 'antigravity', 'resources', 'bin');
      return ['language_server.exe', 'language_server'].map(exe => path.join(d, exe));
    },
  },
  {
    key: 'agycli', label: 'Antigravity CLI', hubGlob: 'cli_*.json',
    dir: () => path.join(os.homedir(), '.gemini', 'antigravity-cli'),
    hubFile: /^cli_\d+\.json$/,
    fallbacks: () => [],
  },
];

// Every profile, installed or not.
function profiles() { return PROFILES; }

// The profiles whose data dir exists on this machine.
function installedProfiles() { return PROFILES.filter(p => fs.existsSync(p.dir())); }

// Profile by key ('agy' | 'agycli'); a session id ('agycli:<id>') is accepted too. Unknown -> IDE.
function profileOf(key) {
  const k = String(key || '').split(':')[0];
  return PROFILES.find(p => p.key === k) || PROFILES[0];
}

// Registry session id of a conversation: 'agy:<id>' / 'agycli:<id>'.
function sessionIdOf(key, conversationId) { return profileOf(key).key + ':' + conversationId; }

// IDE data dir (kept for pre-profile callers).
const AGY_DIR = PROFILES[0].dir();

// Freshest hub file wins: the IDE rotates pid/port/csrf on every start.
function findLs(key) {
  const p = profileOf(key);
  let best = null;
  try {
    const entries = fs.readdirSync(path.join(p.dir(), 'daemon'));
    for (const f of entries) {
      if (!p.hubFile.test(f)) continue;
      const fp = path.join(p.dir(), 'daemon', f);
      try {
        const st = fs.statSync(fp);
        const j = JSON.parse(fs.readFileSync(fp, 'utf8'));
        if (!j || !j.httpPort || !j.csrfToken) continue;
        const cand = {
          profile: p.key,
          address: 'http://127.0.0.1:' + j.httpPort,
          csrfToken: j.csrfToken, pid: j.pid, version: j.lsVersion, mtimeMs: st.mtimeMs,
        };
        if (!best || cand.mtimeMs > best.mtimeMs) best = cand;
      } catch (_) {}
    }
  } catch (_) {}
  return best;
}

// Prefer the real binary the .bat shim wraps: `"<…>.exe" agentapi %*` — the IDE's language_server
// or, for the CLI profile, the CLI binary itself.
function findAgentApi(key) {
  const p = profileOf(key);
  const bat = path.join(p.dir(), 'bin', 'agentapi.bat');
  if (fs.existsSync(bat)) {
    try {
      const m = /"([^"]+\.exe)"\s+agentapi/.exec(fs.readFileSync(bat, 'utf8'));
      if (m && fs.existsSync(m[1])) return { profile: p.key, exe: m[1], preArgs: ['agentapi'] };
    } catch (_) {}
  }
  for (const exe of p.fallbacks()) {
    if (fs.existsSync(exe)) return { profile: p.key, exe, preArgs: ['agentapi'] };
  }
  if (fs.existsSync(bat)) return { profile: p.key, exe: bat, preArgs: [], shell: true }; // last resort
  return null;
}

function agentApi(args, { timeoutMs = 30000, profile } = {}) {
  const p = profileOf(profile);
  const ls = findLs(p.key);
  if (!ls) return Promise.reject(new Error(`agy language server not running (${p.label}: no fresh daemon/${p.hubGlob} under ${p.dir()}) — start ${p.label} first`));
  const api = findAgentApi(p.key);
  if (!api) return Promise.reject(new Error(`agentapi entry not found (${p.label}: ${path.join(p.dir(), 'bin', 'agentapi.bat')})`));
  return new Promise((resolve, reject) => {
    const child = spawn(api.exe, [...api.preArgs, ...args], {
      shell: !!api.shell,
      windowsHide: true,
      env: { ...process.env, ANTIGRAVITY_LS_ADDRESS: ls.address, ANTIGRAVITY_CSRF_TOKEN: ls.csrfToken },
    });
    let out = '', err = '';
    const t = setTimeout(() => { try { child.kill(); } catch (_) {} reject(new Error('agentapi timeout ' + timeoutMs + 'ms')); }, timeoutMs);
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('error', e => { clearTimeout(t); reject(e); });
    child.on('close', (code) => {
      clearTimeout(t);
      const text = (out + '\n' + err).trim();
      let j = null;
      try { j = JSON.parse(text); } catch (_) {}
      if (j && j.error) return reject(new Error('agentapi: ' + j.error));
      if (j && j.response !== undefined) return resolve(j.response);
      if (code === 0 && text) return resolve(text);
      reject(new Error('agentapi exit ' + code + ': ' + text.slice(0, 300)));
    });
  });
}

function agyNewConversation(prompt, o = {}) {
  return agentApi([
    'new-conversation',
    ...(o.model ? ['--model=' + o.model] : []),
    ...(o.title ? ['--title=' + o.title] : []),
    ...(o.profileArg ? ['--profile=' + o.profileArg] : []),
    String(prompt),
  ], o).then(r => (r && r.newConversation && r.newConversation.conversationId) || null);
}

function agySendMessage(conversationId, content, o = {}) {
  return agentApi(['send-message', ...(o.asUser ? ['--as-user'] : []), String(conversationId), String(content)], o)
    .then(r => (r && r.sendMessage) || r);
}

function agyGetMetadata(conversationId, o = {}) {
  return agentApi(['get-conversation-metadata', String(conversationId)], o);
}

function conversationDb(conversationId, key) {
  return path.join(profileOf(key).dir(), 'conversations', String(conversationId) + '.db');
}

// SQLite steps reader: shipped as two child-reader scripts (node:sqlite for
// node >= 22.5 via --experimental-sqlite, python sqlite3 as fallback). stdin
// JSON {db, fromIdx} -> stdout JSON {maxIdx, replies:[{idx,text}]}; or
// {pendingCall:{server,tool}, dbs:[...]} -> {pending:[{db,convId,idx}]} (see findPendingCaller).
const READERS = [
  { exe: process.execPath, args: ['--experimental-sqlite', path.join(__dirname, 'agy-steps-reader.js')] },
  { exe: 'python', args: [path.join(__dirname, 'agy-steps-reader.py')] },
  { exe: 'python3', args: [path.join(__dirname, 'agy-steps-reader.py')] },
];

function runReader(dbPath, fromIdx, { timeoutMs = 10000, input } = {}) {
  const errors = [];
  return READERS.reduce((chain, r) => chain.catch(() => new Promise((resolve, reject) => {
    const child = spawn(r.exe, r.args, { windowsHide: true });
    let out = '', err = '';
    const t = setTimeout(() => { try { child.kill(); } catch (_) {} reject(new Error(r.exe + ' timeout')); }, timeoutMs);
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('error', e => { clearTimeout(t); errors.push(r.exe + ': ' + e.message); reject(e); });
    child.on('close', (code) => {
      clearTimeout(t);
      if (code !== 0) { errors.push(r.exe + ' exit ' + code + ': ' + String(err || out).slice(0, 120)); return reject(new Error(errors[errors.length - 1])); }
      try { resolve(JSON.parse(out)); } catch (e) { errors.push(r.exe + ' bad json: ' + out.slice(0, 120)); reject(e); }
    });
    child.stdin.write(JSON.stringify(input || { db: dbPath, fromIdx }));
    child.stdin.end();
  })), Promise.reject(new Error('noop')));
}

// New agent replies (step_type=15) with idx > fromIdx. Returns [{idx, text}].
async function readAgentReplies(conversationId, fromIdx, { profile } = {}) {
  const dbPath = conversationDb(conversationId, profile);
  if (!fs.existsSync(dbPath)) return [];
  try {
    const r = await runReader(dbPath, fromIdx);
    return (r && r.replies) || [];
  } catch (e) {
    if (/noop/.test(e.message)) throw new Error('no sqlite reader available (need node>=22.5 or python on PATH)');
    return [];
  }
}

// Conversation titles live in <data dir>/conversation_summaries.db
// (conversation_summaries: conversation_id, title, preview). title is the UI
// title; preview is the first user text — used as fallback. One per profile.
function summariesDb(key) { return path.join(profileOf(key).dir(), 'conversation_summaries.db'); }

// sync lookup for boot-time naming: convId -> {title, preview} (empty when unknown)
function convTitleSync(conversationId, { timeoutMs = 10000, profile } = {}) {
  const fallback = { title: '', preview: '' };
  const db = summariesDb(profile);
  if (!fs.existsSync(db)) return fallback;
  for (const r of READERS) {
    try {
      const res = spawnSync(r.exe, r.args, {
        input: JSON.stringify({ db, titlesFor: [conversationId] }),
        encoding: 'utf8', timeout: timeoutMs, windowsHide: true,
      });
      if (res.status !== 0 || !res.stdout) continue;
      const j = JSON.parse(res.stdout);
      const t = j && j.titles && j.titles[conversationId];
      if (t) return { title: String(t.title || ''), preview: String(t.preview || '') };
    } catch (_) {}
  }
  return fallback;
}

// display title: UI title, else preview, else ''. Caller sanitizes/slices.
function convTitleOf(conversationId, key) {
  const t = convTitleSync(conversationId, { profile: key });
  return String(t.title || t.preview || '').trim();
}

async function maxStepIdx(conversationId, { profile } = {}) {
  const dbPath = conversationDb(conversationId, profile);
  if (!fs.existsSync(dbPath)) return -1;
  try { const r = await runReader(dbPath, -1); return (r && typeof r.maxIdx === 'number') ? r.maxIdx : -1; }
  catch (_) { return -1; }
}

// Which agy conversation is calling a cc-bridge MCP tool right now? Every Antigravity runtime runs
// ONE shared cc-bridge MCP server for all its conversations (lib/agents.js: CC_BRIDGE_NAME=agy-mcp),
// so a cc_send that arrives without `as` carries no caller. The conversation db does: the language
// server persists the call_mcp_tool step (step_type 15, payload carrying "ServerName":"cc-bridge"
// and "ToolName":"cc_send") before the tool runs and appends the result step afterwards — a call
// step with no result step above it is the call in flight. Verified against live steps on
// 2026-12-28 (IDE) and the same step layout holds for the CLI store.
// Every installed store is searched, newest db first, so the profile the caller lives in falls out
// of the hit. Returns { conversationId, profile, sessionId, name, idx } (name = that
// conversation's live bridge, null when it has none) or null when nothing is in flight.
// Bounded polling; never throws.
async function findPendingCaller({ server = 'cc-bridge', tool = 'cc_send', maxAgeMs = 120000, timeoutMs = 3000, intervalMs = 200 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const dbs = [];
    for (const p of installedProfiles()) {
      const dir = path.join(p.dir(), 'conversations');
      try {
        for (const f of fs.readdirSync(dir)) {
          if (!f.endsWith('.db')) continue;
          const fp = path.join(dir, f);
          const m = fs.statSync(fp).mtimeMs;
          if (Date.now() - m <= maxAgeMs) dbs.push({ p: fp, m, profile: p.key });
        }
      } catch (_) {}
    }
    dbs.sort((a, b) => b.m - a.m);              // newest first: the caller's db was just written
    if (dbs.length) {
      try {
        const r = await runReader(null, -1, { timeoutMs: 4000, input: { pendingCall: { server, tool }, dbs: dbs.map(x => x.p) } });
        const hit = r && Array.isArray(r.pending) && r.pending[0];
        if (hit) {
          const key = (dbs.find(x => x.p === hit.db) || {}).profile || DEFAULT_PROFILE;
          const sessionId = sessionIdOf(key, hit.convId);
          const registry = require('./registry');
          const peer = registry.listPeers().find(p => p.sessionId === sessionId && registry.pidAlive(p.pid));
          return { conversationId: hit.convId, profile: key, sessionId, name: peer ? peer.name : null, idx: hit.idx };
        }
      } catch (_) {}
    }
    if (Date.now() >= deadline) return null;
    await new Promise(res => setTimeout(res, intervalMs));
  }
}

// Header line the agy bridge puts above every forwarded peer message. agentapi's send-message
// carries plain text only - on the agent side the push reads `sender=system` with no session - so
// the sender identity travels in this first line. It is taken from the wire frame (never from the
// body) and, when the sender's inbox pipe matches a live registry record, checked against it.
// opts.self = this conversation's own bridge name: the reply hint then reads
// cc_send to="<sender>" as="<self>". Antigravity's cc-bridge MCP server is shared by every
// conversation, so a reply without as= could not be attributed to the conversation that sent it.
function formatPeerMessage(msg, at, opts = {}) {
  const registry = require('./registry');
  const claimed = String((msg && (msg.fromName || msg.from)) || 'unknown').replace(/[\r\n]+/g, ' ').trim() || 'unknown';
  const rec = msg && msg.from ? registry.findByPipe(msg.from) : null;
  const sender = rec && rec.name ? String(rec.name) : claimed;
  const trust = !rec ? '发件方自报' : (sender === claimed ? '注册表已核对' : `注册表更正(自报 ${claimed})`);
  const self = String((opts && opts.self) || '').replace(/[\r\n]+/g, ' ').trim().replace(/"/g, '\u201d');
  const id = String((msg && msg.msgId) || '').replace(/[^0-9a-f-]/gi, '').slice(0, 8);
  const d = new Date(at || (msg && msg.at) || Date.now());
  const p2 = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
  const parts = [`发件人: ${sender}`, `回信: cc_send to="${sender.replace(/"/g, '\u201d')}"${self ? ` as="${self}"` : ''}`, `身份: ${trust}`];
  if (id) parts.push(`msg: ${id}`);
  parts.push(stamp);
  return `📡 cc-bridge 转发 | ${parts.join(' | ')}\n${String((msg && msg.text) || '').trim()}`;
}

module.exports = {
  DEFAULT_PROFILE, AGY_DIR, PROFILES,
  profiles, installedProfiles, profileOf, sessionIdOf,
  findLs, findAgentApi, agentApi,
  agyNewConversation, agySendMessage, agyGetMetadata,
  conversationDb, readAgentReplies, maxStepIdx,
  findPendingCaller,
  convTitleSync, convTitleOf, summariesDb, formatPeerMessage,
};
