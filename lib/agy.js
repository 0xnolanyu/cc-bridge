'use strict';
// agy (Antigravity CLI/IDE) control surface for cc-bridge. All facts below were
// verified live on this machine (2026-12-26):
//   - agentapi CLI: ~/.gemini/antigravity/bin/agentapi.bat wraps
//     `<IDE>\resources\bin\language_server.exe agentapi`; on POSIX call the
//     language_server binary with `agentapi` as the first argument.
//   - commands (Usage: agentapi <command> [args]):
//       get-conversation-metadata <conversation_id>
//       new-conversation [--model=<flash_lite|flash|pro|model_id>] [--title=<title>] [--profile=<profile>] <prompt>
//       send-message [--title=<title>] [--as-user [--model=<...>]] <recipient_id> <content>
//   - auth env: ANTIGRAVITY_LS_ADDRESS = http://127.0.0.1:<httpPort>
//               ANTIGRAVITY_CSRF_TOKEN = csrfToken
//     both read from ~/.gemini/antigravity/daemon/hub_<port>.json (freshest file;
//     rewritten by the IDE on every start, so always re-read before spawning).
//   - inbound messages land in the conversation as a system message
//     ("Message from System", priority=MESSAGE_PRIORITY_HIGH).
//   - the agent's replies land in the conversation SQLite db
//     (~/.gemini/antigravity/conversations/<id>.db), table `steps`:
//     idx, step_type (14=user turn, 15=agent reply, 101=system message), step_payload.
const os = require('os');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');

const AGY_DIR = path.join(os.homedir(), '.gemini', 'antigravity');

// Freshest hub_<port>.json wins: the IDE rotates pid/port/csrf on every start.
function findLs() {
  let best = null;
  try {
    const entries = fs.readdirSync(path.join(AGY_DIR, 'daemon'));
    for (const f of entries) {
      if (!/^hub_\d+\.json$/.test(f)) continue;
      const p = path.join(AGY_DIR, 'daemon', f);
      try {
        const st = fs.statSync(p);
        const j = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (!j || !j.httpPort || !j.csrfToken) continue;
        const cand = {
          address: 'http://127.0.0.1:' + j.httpPort,
          csrfToken: j.csrfToken, pid: j.pid, version: j.lsVersion, mtimeMs: st.mtimeMs,
        };
        if (!best || cand.mtimeMs > best.mtimeMs) best = cand;
      } catch (_) {}
    }
  } catch (_) {}
  return best;
}

// Prefer the real binary the .bat shim wraps (spawning .bat/.cmd from Node >= 18
// throws EINVAL without shell; the exe is safer and identical).
function findAgentApi() {
  const bat = path.join(AGY_DIR, 'bin', 'agentapi.bat');
  if (fs.existsSync(bat)) {
    try {
      const m = /"([^"]+language_server[^"]*\.exe)"/.exec(fs.readFileSync(bat, 'utf8'));
      if (m && fs.existsSync(m[1])) return { exe: m[1], preArgs: ['agentapi'] };
    } catch (_) {}
  }
  const d = path.join(process.env.LOCALAPPDATA || path.sep, 'Programs', 'antigravity', 'resources', 'bin');
  for (const exe of ['language_server.exe', 'language_server']) {
    const p = path.join(d, exe);
    if (fs.existsSync(p)) return { exe: p, preArgs: ['agentapi'] };
  }
  if (fs.existsSync(bat)) return { exe: bat, preArgs: [], shell: true }; // last resort
  return null;
}

function agentApi(args, { timeoutMs = 30000 } = {}) {
  const ls = findLs();
  if (!ls) return Promise.reject(new Error('agy language server not running (no fresh daemon/hub_*.json) — start the Antigravity IDE first'));
  const api = findAgentApi();
  if (!api) return Promise.reject(new Error('agentapi entry not found (~/.gemini/antigravity/bin/agentapi.bat or IDE resources/bin/language_server)'));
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
    ...(o.profile ? ['--profile=' + o.profile] : []),
    String(prompt),
  ], o).then(r => (r && r.newConversation && r.newConversation.conversationId) || null);
}

function agySendMessage(conversationId, content, o = {}) {
  return agentApi(['send-message', ...(o.asUser ? ['--as-user'] : []), String(conversationId), String(content)], o)
    .then(r => (r && r.sendMessage) || r);
}

function agyGetMetadata(conversationId) {
  return agentApi(['get-conversation-metadata', String(conversationId)]);
}

function conversationDb(conversationId) {
  return path.join(AGY_DIR, 'conversations', String(conversationId) + '.db');
}

// SQLite steps reader: shipped as two child-reader scripts (node:sqlite for
// node >= 22.5 via --experimental-sqlite, python sqlite3 as fallback). stdin
// JSON {db, fromIdx} -> stdout JSON {maxIdx, replies:[{idx,text}]}.
const READERS = [
  { exe: process.execPath, args: ['--experimental-sqlite', path.join(__dirname, 'agy-steps-reader.js')] },
  { exe: 'python', args: [path.join(__dirname, 'agy-steps-reader.py')] },
  { exe: 'python3', args: [path.join(__dirname, 'agy-steps-reader.py')] },
];

function runReader(dbPath, fromIdx, { timeoutMs = 10000 } = {}) {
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
    child.stdin.write(JSON.stringify({ db: dbPath, fromIdx }));
    child.stdin.end();
  })), Promise.reject(new Error('noop')));
}

// New agent replies (step_type=15) with idx > fromIdx. Returns [{idx, text}].
async function readAgentReplies(conversationId, fromIdx) {
  const dbPath = conversationDb(conversationId);
  if (!fs.existsSync(dbPath)) return [];
  try {
    const r = await runReader(dbPath, fromIdx);
    return (r && r.replies) || [];
  } catch (e) {
    if (/noop/.test(e.message)) throw new Error('no sqlite reader available (need node>=22.5 or python on PATH)');
    return [];
  }
}

// Conversation titles live in ~/.gemini/antigravity/conversation_summaries.db
// (conversation_summaries: conversation_id, title, preview). title is the UI
// title; preview is the first user text — used as fallback.
const SUMMARIES_DB = path.join(AGY_DIR, 'conversation_summaries.db');

const { spawnSync } = require('child_process');

// sync lookup for boot-time naming: convId -> {title, preview} (empty when unknown)
function convTitleSync(conversationId, { timeoutMs = 10000 } = {}) {
  const fallback = { title: '', preview: '' };
  if (!fs.existsSync(SUMMARIES_DB)) return fallback;
  for (const r of READERS) {
    try {
      const res = spawnSync(r.exe, r.args, {
        input: JSON.stringify({ db: SUMMARIES_DB, titlesFor: [conversationId] }),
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
function convTitleOf(conversationId) {
  const t = convTitleSync(conversationId);
  return String(t.title || t.preview || '').trim();
}

async function maxStepIdx(conversationId) {
  const dbPath = conversationDb(conversationId);
  if (!fs.existsSync(dbPath)) return -1;
  try { const r = await runReader(dbPath, -1); return (r && typeof r.maxIdx === 'number') ? r.maxIdx : -1; }
  catch (_) { return -1; }
}

// Header line the agy bridge puts above every forwarded peer message. agentapi's send-message
// carries plain text only - on the agent side the push reads `sender=system` with no session - so
// the sender identity travels in this first line. It is taken from the wire frame (never from the
// body) and, when the sender's inbox pipe matches a live registry record, checked against it.
function formatPeerMessage(msg, at) {
  const registry = require('./registry');
  const claimed = String((msg && (msg.fromName || msg.from)) || 'unknown').replace(/[\r\n]+/g, ' ').trim() || 'unknown';
  const rec = msg && msg.from ? registry.findByPipe(msg.from) : null;
  const sender = rec && rec.name ? String(rec.name) : claimed;
  const trust = !rec ? '发件方自报' : (sender === claimed ? '注册表已核对' : `注册表更正(自报 ${claimed})`);
  const id = String((msg && msg.msgId) || '').replace(/[^0-9a-f-]/gi, '').slice(0, 8);
  const d = new Date(at || (msg && msg.at) || Date.now());
  const p2 = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
  const parts = [`发件人: ${sender}`, `回信: cc_send to="${sender.replace(/"/g, '\u201d')}"`, `身份: ${trust}`];
  if (id) parts.push(`msg: ${id}`);
  parts.push(stamp);
  return `📡 cc-bridge 转发 | ${parts.join(' | ')}\n${String((msg && msg.text) || '').trim()}`;
}

module.exports = {
  AGY_DIR, findLs, findAgentApi, agentApi,
  agyNewConversation, agySendMessage, agyGetMetadata,
  conversationDb, readAgentReplies, maxStepIdx,
  convTitleSync, convTitleOf, formatPeerMessage,
};
