#!/usr/bin/env node
/**
 * cc-dsh-bridge-daemon.js — 常驻双向桥：
 *   CC 会话 --SendMessage--> peer "dsh-<短id5>（<标题>）"（本进程收件箱）
 *        --秒级--> HTTP POST /api/session/prompt 注入指定 DSH 会话（dsh-push）
 *   DSH 侧反向发送用原生 cc_send（发信身份 = 本会话的桥名，取自会话映射表）。
 *
 * 参数 / 环境变量：
 *   --session | DSH_SESSION_ID  必填：注入目标 DSH 会话 id（session-xxxx）
 *   --url     | DSH_PUSH_URL    可选：web API 基址，默认每次 push 动态发现端口
 *   --name    | BRIDGE_NAME     可选：本 peer 名，默认 dsh-bridge
 *   --alias   | BRIDGE_ALIAS    别名模式：以别名注册为同一会话的第二只桥（旧地址继续可达）。
 *                                来信照常注入该会话并注明「经别名」；不写会话映射表（会话本名
 *                                仍归主桥），只写 ~/.cc-bridge/aliases/ 供 supervisor 对账。
 * 日志：~/.cc-bridge/daemon-<name>.log（每条转发一行）；收件兼容落盘 ~/.cc-bridge/inbox.jsonl
 */
'use strict';
const os = require('os');
const path = require('path');
const fs = require('fs');
const { Peer } = require('../../lib/peer');
const { push } = require('./dsh-push');

function arg(name, dflt) {
  const i = process.argv.indexOf('--' + name);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}
const SESSION_ID = arg('session', process.env.DSH_SESSION_ID);
const URL_BASE = arg('url', process.env.DSH_PUSH_URL) || null; // null = 每次 push 动态发现端口
const IS_ALIAS = process.argv.includes('--alias');
// 别名模式下名字只认 env BRIDGE_ALIAS（与 BRIDGE_NAME 同理：经 Start-Process 的 argv 传名必被截断）
const NAME = (IS_ALIAS && process.env.BRIDGE_ALIAS) || arg('name', process.env.BRIDGE_NAME) || 'dsh-bridge';
const LOG = path.join(os.homedir(), '.cc-bridge', `daemon-${NAME}.log`);

function log(line) {
  const t = new Date().toISOString();
  try { fs.appendFileSync(LOG, `[${t}] ${line}\n`); } catch (_) {}
  console.log(`[${t}] ${line}`);
}

async function forward(msg) {
  const from = msg.fromName || msg.from || 'cc-peer';
  const text = (msg.text || '').trim();
  if (!text) return;
  const hhmm = new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Shanghai' });
  // 别名桥：标头仍写会话本名（dsh·<标题>，取主桥的映射），另注明来信走的别名
  const self = IS_ALIAS ? (mainBridgeName() || NAME) : NAME;
  const selfTitle = (self.match(/（(.+)）/) || [])[1] || self.replace(/^dsh-/, ''); // 桥名 dsh-2bc8c（宏观经济）→ 宏观经济
  const via = IS_ALIAS ? `｜经别名 ${NAME}` : '';
  const body = `📡 **cc·${from} → dsh·${selfTitle}** · ${hhmm}${via}｜${text.replace(/\n+/g, ' ')}`;
  const r = await push({ url: URL_BASE || undefined, sessionId: SESSION_ID, text: body, mode: process.env.PUSH_MODE || 'steer' });
  log(`forwarded from=${from} push=${JSON.stringify(r)} len=${text.length}`);
}

// 会话映射表：~/.cc-bridge/sessions/<sessionId>.json → {name,pipe,pid,at}
// 供原生插件 bridgeFor() 反查"这个 DSH 会话用哪个桥名"。只有主桥写它。
const SESSION_MAP_DIR = path.join(os.homedir(), '.cc-bridge', 'sessions');
function writeSessionMap() {
  try {
    fs.mkdirSync(SESSION_MAP_DIR, { recursive: true });
    fs.writeFileSync(path.join(SESSION_MAP_DIR, SESSION_ID + '.json'), JSON.stringify({
      name: NAME, pipe: '\\\\.\\pipe\\cc-msg-' + NAME, pid: process.pid, at: Date.now(),
    }));
  } catch (_) {}
}
function clearSessionMap() {
  try { fs.unlinkSync(path.join(SESSION_MAP_DIR, SESSION_ID + '.json')); } catch (_) {}
}
// 别名桥对账表：~/.cc-bridge/aliases/<sessionId>.<sha256(alias)[:8]>.json → {name,pid,at}
// supervisor 读它判断"这个别名有没有在线的 daemon"（别名可含中文，不能走 PowerShell 输出比对）。
const ALIAS_MAP_DIR = path.join(os.homedir(), '.cc-bridge', 'aliases');
const ALIAS_MAP_FILE = path.join(ALIAS_MAP_DIR,
  `${String(SESSION_ID).replace(/^session-/, '')}.${require('crypto').createHash('sha256').update(NAME).digest('hex').slice(0, 8)}.json`);
function writeAliasMap() {
  try {
    fs.mkdirSync(ALIAS_MAP_DIR, { recursive: true });
    fs.writeFileSync(ALIAS_MAP_FILE, JSON.stringify({ name: NAME, pid: process.pid, at: Date.now() }));
  } catch (_) {}
}
function clearAliasMap() {
  try { fs.unlinkSync(ALIAS_MAP_FILE); } catch (_) {}
}
// 主桥名字（别名桥用）：读同一会话的会话映射，且映射里的 pid 不是自己
function mainBridgeName() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(SESSION_MAP_DIR, SESSION_ID + '.json'), 'utf8'));
    return j && j.pid !== process.pid && typeof j.name === 'string' ? j.name : null;
  } catch (_) { return null; }
}

async function main() {
  if (!SESSION_ID) { console.error('DSH_SESSION_ID or --session required'); process.exit(2); }
  fs.mkdirSync(path.dirname(LOG), { recursive: true });
  // Publish the DSH session id we serve, so peers can map bridge name → real session (cc_who `session`).
  const peer = new Peer({ name: NAME, pipePath: '\\\\.\\pipe\\cc-msg-' + NAME, sessionId: SESSION_ID });
  await peer.start();
  if (IS_ALIAS) writeAliasMap(); else writeSessionMap();
  for (const sig of ['SIGINT', 'SIGTERM', 'exit']) {
    try { process.on(sig, () => { if (IS_ALIAS) clearAliasMap(); else clearSessionMap(); if (sig !== 'exit') process.exit(0); }); } catch (_) {}
  }
  log(`daemon up: peer=${NAME}${IS_ALIAS ? ' (alias)' : ''} pipe=${peer.pipePath} pid=${process.pid} → auto-discover ${SESSION_ID}`);
  const retryQ = []; // push 失败不丢消息：下轮重试
  for (;;) {
    let msgs = [];
    try { msgs = await peer.recv(60000); } catch (e) { log('recv error: ' + e.message); }
    if (msgs.length) for (const m of msgs) retryQ.push(m);
    for (let i = retryQ.length - 1; i >= 0; i--) {
      const m = retryQ[i];
      try { await forward(m); retryQ.splice(i, 1); }
      catch (e) { log(`push FAILED (will retry): ${e.message.slice(0, 120)} from=${m.fromName || m.from}`); }
    }
  }
}

main().catch(e => { log('fatal: ' + (e.stack || e.message)); process.exit(1); });
