#!/usr/bin/env node
/**
 * agy-bridge.js — Antigravity conversation <-> cc-bridge named-pipe registry.
 *   inbound : peer message -> agentapi send-message <conversation>
 *             (lands in the agy conversation as "Message from System"; its first line is the
 *              cc-bridge header with the sender taken from the wire frame - lib/agy.js
 *              formatPeerMessage - because agentapi carries plain text and no sender metadata;
 *              its reply hint carries as="<this bridge's name>", so a reply sent through
 *              Antigravity's shared cc-bridge MCP server is attributed to this conversation)
 *   reply   : OPT-IN (--reply-watch). Poll the conversation sqlite (steps,
 *             step_type=15) and forward new agent text to the sender's inbox.
 *             Off by default: agy answers explicitly via its cc_send MCP tool,
 *             and the watcher only sees fragmented step text — it raced real
 *             replies and forwarded partial "progress" text (2026-12-26).
 * usage:
 *   node agy-bridge.js --conversation <id> [--name agy-xxx] [--reply-watch] [--as-user]
 * env: AGY_CONV_ID / BRIDGE_NAME / AGY_AS_USER=1 / AGY_REPLY_WATCH=1
 * log: ~/.cc-bridge/daemon-<name>.log
 */
'use strict';
const os = require('os');
const path = require('path');
const fs = require('fs');
const { Peer } = require('../../lib/peer');
const agy = require('../../lib/agy');

function arg(n, d) { const i = process.argv.indexOf('--' + n); return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : d; }
const CONV = arg('conversation', process.env.AGY_CONV_ID);
const AS_USER = process.argv.includes('--as-user') || process.env.AGY_AS_USER === '1';
// Reply forwarding is opt-in. Default off — see header.
const WATCH = process.argv.includes('--reply-watch') || process.env.AGY_REPLY_WATCH === '1';

// peer 名与 DSH 同款：'agy-<短5>（<标题>）'。标题取 conversation_summaries.db 的
// UI title（空则回退 preview）。显式 --name/env 优先（supervisor 重命名用）。
function sanitizeTitle(t) {
  return String(t).replace(/[\r\n\t"'`]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
}
function composeName(convId) {
  const explicit = arg('name', process.env.BRIDGE_NAME);
  if (explicit) return explicit;
  const short = String(convId).slice(0, 5);
  let t = '';
  try { t = agy.convTitleOf(convId); } catch (_) {}
  const clean = (sanitizeTitle(t) || '未命名').replace(/[（）()]/g, '[]').slice(0, 24);
  return `agy-${short}（${clean}）`;
}
const NAME = CONV ? composeName(CONV) : 'agy-bridge';
const LOG = path.join(os.homedir(), '.cc-bridge', 'daemon-' + NAME + '.log');

function log(line) {
  const t = new Date().toISOString();
  try { fs.appendFileSync(LOG, '[' + t + '] ' + line + '\n'); } catch (_) {}
  console.log('[' + t + '] ' + line);
}

// session map: ~/.cc-bridge/sessions/agy:<conversationId>.json (supervisor bookkeeping)
const MAP_DIR = path.join(os.homedir(), '.cc-bridge', 'sessions');
function writeMap() {
  try {
    fs.mkdirSync(MAP_DIR, { recursive: true });
    fs.writeFileSync(path.join(MAP_DIR, 'agy:' + CONV + '.json'), JSON.stringify({
      name: NAME, pipe: '\\\\.\\pipe\\cc-msg-' + NAME, pid: process.pid, conversation: CONV, at: Date.now(),
    }));
  } catch (_) {}
}
function clearMap() { try { fs.unlinkSync(path.join(MAP_DIR, 'agy:' + CONV + '.json')); } catch (_) {} }

// boot probe: must run before any exit path — detached-window crashes are otherwise invisible
try {
  fs.mkdirSync(path.dirname(LOG), { recursive: true });
  fs.appendFileSync(LOG, '[' + new Date().toISOString() + '] boot name=' + NAME +
    ' conv=' + (CONV || '') + ' argv=' + JSON.stringify(process.argv.slice(2)) +
    ' env.name=' + (process.env.BRIDGE_NAME || '') + ' env.conv=' + (process.env.AGY_CONV_ID || '') + '\n');
} catch (_) {}
if (!CONV) { log('--conversation <id> required (or AGY_CONV_ID)'); process.exit(2); }

const pending = []; // [{from, fromName, at}] inbound sends awaiting an agent reply
let lastIdx = -1;

async function main() {
  fs.mkdirSync(path.dirname(LOG), { recursive: true });
  // Publish the agy conversation id we serve, so peers can map bridge name → real conversation (cc_who `session`).
  const peer = new Peer({ name: NAME, pipePath: '\\\\.\\pipe\\cc-msg-' + NAME, sessionId: 'agy:' + CONV });
  await peer.start();
  writeMap();
  process.once('exit', clearMap);
  process.on('uncaughtException', (e) => { log('UNCAUGHT: ' + (e && e.stack || e)); });
  process.on('unhandledRejection', (e) => { log('UNHANDLED: ' + (e && e.stack || e)); });
  const ls = agy.findLs();
  log('agy-bridge up: peer=' + NAME + ' conv=' + CONV + ' ls=' + (ls ? ls.address + ' v' + ls.version : 'NOT RUNNING') + ' pid=' + process.pid);

  if (WATCH) {
    lastIdx = await agy.maxStepIdx(CONV);
    log('reply watch ON base idx=' + lastIdx);
  } else {
    log('reply watch OFF (agy replies via cc_send; enable with --reply-watch)');
  }

  if (WATCH) setInterval(() => {
    (async () => {
      const replies = await agy.readAgentReplies(CONV, lastIdx);
      for (const r of replies) {
        if (r.idx > lastIdx) lastIdx = r.idx;
        const p = pending.shift();
        if (!p) continue;
        const body = '📡 agy·' + CONV.slice(0, 5) + ' → ' + p.fromName + '\n' + r.text;
        try {
          await peer.send(p.from, body);
          log('reply forwarded to=' + p.fromName + ' idx=' + r.idx + ' len=' + r.text.length);
        } catch (e) {
          log('reply send FAILED (' + String(e && e.message || e).slice(0, 120) + ') — requeue');
          pending.unshift(p);
        }
      }
    })().catch(e => log('watch error(kept alive): ' + String(e && e.message || e).slice(0, 140)));
  }, 3000);

  for (;;) {
    let msgs = [];
    try { msgs = await peer.recv(60000); } catch (e) { log('recv error: ' + e.message); }
    for (const m of msgs) {
      const from = m.from || '';
      const fromName = m.fromName || from;
      const text = String(m.text || '').trim();
      if (!text) continue;
      try {
        const before = await agy.maxStepIdx(CONV);
        const body = agy.formatPeerMessage(m, Date.now(), { self: NAME });
        await agy.agySendMessage(CONV, body, { asUser: AS_USER });
        if (WATCH) {
          pending.push({ from, fromName, at: Date.now() });
          if (before > lastIdx) lastIdx = before; // only replies AFTER our send count
        }
        log('inbound from=' + fromName + ' -> send-message ok len=' + text.length + ' header="' + body.split('\n')[0] + '" baseIdx=' + lastIdx);
      } catch (e) {
        if (WATCH && pending.length && pending[pending.length - 1].from === from) pending.pop();
        log('send-message FAILED: ' + String(e && e.message || e).slice(0, 200));
      }
    }
  }
}

main().catch(e => { log('fatal: ' + (e.stack || e.message)); process.exit(1); });
