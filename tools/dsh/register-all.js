#!/usr/bin/env node
/**
 * register-all.js — 全量 DSH 会话动态注册桥（幂等；--watch=守护模式）
 *   node register-all.js [--dry] [--only <sessionId>] [--watch] [--stop] [--restart]
 *   - --stop    : 杀 supervisor（daemon 不动）
 *   - --restart : 杀 supervisor + 全部 dsh-/agy- daemon（随后用 --watch 全量重拉）
 * 规则:
 *   - 来源 ~/.dsh/storages/workspace.json tables.workspaces 的 sessionIds
 *   - peer 名 = 'dsh-<短id5>（<标题>）'（取 session/title 事件；无会话标题时写「未命名」，不借用工作区名）
 *     重名追加 id 尾4
 *   - 已在跑的桥（进程命令行含 --session <id>）跳过；但桥名与会话当前标题不一致（会话后来改名）→ 重拉换名
 *   - spawn 分离 daemon；本脚本必须经 WMI/计划任务/Run键 之类【脱离 DSH 作业树】的途径启动
 *     （从 DSH bash 里直接跑，daemon 会进 job object，host 重启时被连坐——这就是昨晚断桥根因）
 *   - --watch: 每 30s 扫描——新会话自动上桥、死桥自动补拉、死 daemon 注册表幽灵清理
 */
'use strict';
const { spawn, execSync } = require('child_process');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { titleOf, sanitizeName, findEventFile } = require('./dsh-titles');

const HERE = __dirname;
const NODE = process.execPath;
const SESSIONS_DIR = path.join(os.homedir(), '.claude', 'sessions');
const LOG = path.join(os.homedir(), '.cc-bridge', 'supervisor.log');
// 改名冷却：同一会话两次改名至少间隔这么久（防"名字比对失真 → 每轮误杀"的抖动）
const RENAME_COOLDOWN_MS = 10 * 60 * 1000;
const RENAMED_AT = new Map();
// 7 天活跃门：事件文件 mtime ≤7 天才算活会话；超龄不上桥、在桥的退役。
// 会话收到新消息 → 事件文件 mtime 刷新 → 下一轮 scan 自动回桥（即"发条消息就上桥"）。
const ACTIVE_DAYS = 7;
const ACTIVE_MS = ACTIVE_DAYS * 86400 * 1000;
// v0.3: 同时扫 agy（Antigravity）会话——conversations/<id>.db 按 mtime 活跃门取最新 AGY_MAX 个，逐个拉 agy-bridge
const AGY_MAX = 2; // 最多给最近 N 个活跃 agy 会话建桥（防名册刷屏）

// 已归档会话集（绝对排除）：~/.dsh/storages/workspace.json global.archivedSessionIds
// （DSH WorkspaceRegistry 的注册表全局归档集，归档只是标记不摘 sessionIds 槽位——所以必须显式排除）
function archivedSessions() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.dsh', 'storages', 'workspace.json'), 'utf8'));
    const ids = (raw && raw.global && raw.global.archivedSessionIds) || [];
    return new Set(ids.flatMap(id => [id, id.replace(/^session-/, '')]));
  } catch (_) { return new Set(); }
}

// 会话最后活跃时间 = 事件流文件 mtime（session.v4.jsonl.zstd）
function lastActivityOf(sessionId) {
  try {
    const f = findEventFile(sessionId.replace(/^session-/, ''));
    return f ? fs.statSync(f).mtimeMs : null;
  } catch (_) { return null; }
}

function log(line) {
  try { fs.appendFileSync(LOG, `[${new Date().toISOString()}] ${line}\n`); } catch (_) {}
  console.log(line);
}

// 返回 { dsh: Map<sessionId, pid>, agy: Map<convId, pid>, nodes: Map<pid, 进程创建时刻ms> }。
// 只从 PowerShell 输出里取 ASCII（pid、创建时刻、--session）：supervisor 跑在隐藏控制台里，
// 输出编码不是 UTF-8，中文桥名经 stdout 会变成 '?'，不能拿来比对。
// windowsHide 必须开：supervisor 若是无控制台启动（detached / cc-bridge bridges start），
// 每个子进程都会被 Windows 分配一个全新的可见控制台 → 每 30s 闪一次黑窗。
function runningBridges() {
  const out = execSync(
    `powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \\"Name='node.exe'\\" | ForEach-Object { '' + $_.ProcessId + ' ' + $(if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { 0 }) + ' ' + $_.CommandLine }"`,
    { encoding: 'utf8', windowsHide: true, timeout: 20000 }
  );
  const map = new Map();
  const agy = new Map();
  const nodes = new Map();
  for (const line of out.split('\n')) {
    const n = /^\s*(\d+)\s(\d{13}|0)\s/.exec(line || '');
    if (n) nodes.set(Number(n[1]), Number(n[2]));
    const m = /^\s*(\d+)\s.*--session\s+(\S+)/.exec(line || '');
    if (m) map.set(m[2], Number(m[1]));
    const a = /^\s*(\d+)\s.*--conversation\s+(\S+)/.exec(line || '');
    if (a) agy.set(a[2], Number(a[1]));
  }
  return { dsh: map, agy, nodes };
}

// 在线桥当前名字：读 daemon 自己写的会话映射文件（UTF-8 JSON），且文件里的 pid 必须就是在线进程
const SESSION_MAP_DIR = path.join(os.homedir(), '.cc-bridge', 'sessions');
function liveBridgeName(sessionId, pid) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(SESSION_MAP_DIR, sessionId + '.json'), 'utf8'));
    return j && j.pid === pid && typeof j.name === 'string' ? j.name : null;
  } catch (_) { return null; }
}

function pidAlive(pid) {
  try { process.kill(Number(pid), 0); return true; } catch (_) { return false; }
}

// 清理死 daemon 的注册表幽灵（只动 name 以 dsh-/agy- 开头的记录，不碰 CC 自己的会话）。
// nodes（runningBridges().nodes）给了的话，还清理「pid 复用型」幽灵：daemon 早已退出，但 Windows
// 把它的 pid 发给了别的进程（见过：发给 supervisor 自己拉起的 conhost）→ pidAlive 误判为活，
// cc_who 里就多一行永远不死的假桥。判定：该 pid 不在 node 清单里，或进程创建时刻与登记
// 时刻相差超过 10 分钟。守护模式要连续两轮命中才删（防清单偶发漏项误删活桥）；一次性运行只看本轮。
const GHOST_SEEN = new Map();
const PID_REUSE_TOLERANCE_MS = 10 * 60 * 1000;
function cleanGhosts(nodes) {
  let removed = 0, dead = 0, reused = 0;
  let entries = [];
  try { entries = fs.readdirSync(SESSIONS_DIR); } catch (_) { return 0; }
  const byPid = new Map();
  for (const f of entries) {
    const m = /^(\d+)\.(json|[0-9a-f]{64}\.key)$/.exec(f);
    if (m) { if (!byPid.has(m[1])) byPid.set(m[1], []); byPid.get(m[1]).push(f); }
  }
  const drop = (files) => { for (const f of files) { try { fs.rmSync(path.join(SESSIONS_DIR, f)); removed++; } catch (_) {} } };
  for (const [pid, files] of byPid) {
    const pidNum = Number(pid);
    const json = files.find(f => f.endsWith('.json'));
    let rec = null;
    if (json) {
      try { rec = JSON.parse(fs.readFileSync(path.join(SESSIONS_DIR, json), 'utf8')); } catch (_) { rec = null; }
    }
    const ours = !!(rec && typeof rec.name === 'string' && /^dsh-|^agy-/.test(rec.name));
    if (!ours) continue;
    if (!pidAlive(pidNum)) { drop(files); dead++; continue; }
    const born = nodes && nodes.get(pidNum);
    const mismatch = !!nodes && (born === undefined
      || (born > 0 && Math.abs(born - Number(rec.startedAt)) > PID_REUSE_TOLERANCE_MS));
    if (!mismatch) { GHOST_SEEN.delete(pidNum); continue; }
    const hits = (GHOST_SEEN.get(pidNum) || 0) + 1;
    GHOST_SEEN.set(pidNum, hits);
    if (hits < (WATCH ? 2 : 1)) continue;
    GHOST_SEEN.delete(pidNum);
    drop(files); reused++;
    log(`ghost (pid reused by another process): removed record pid=${pidNum} name=${rec.name}`);
  }
  if (removed) log(`ghost cleanup: removed ${removed} registry files (dead=${dead} pid-reuse-records=${reused})`);
  return removed;
}

function scan({ dry = false, only = null } = {}) {
  let rows, running;
  try {
    rows = require('./dsh-titles').workspaces();
    running = runningBridges();
  } catch (e) {
    log(`scan aborted (transient): ${String(e && e.message || e).slice(0, 160)}`);
      return { spawned: 0, renamed: 0, skipped: 0 };
  }
  // 固定地址桥：架构师主通道（loop-eng 已知 dsh-architect）
  const PINNED = new Map([
    ['session-18daa312-ca62-45b3-a687-73f5604015d5', 'dsh-architect'],
  ]);
  const used = new Set();
  const ARCHIVED = archivedSessions();

  let spawned = 0, renamed = 0, skipped = 0, retired = 0;
  const plan = [];
  for (const [wsId, w] of Object.entries(rows)) {
    for (const s of w.sessionIds || []) {
      if (/^import-/.test(s)) continue; // import 进来的会话不上桥（外部档案，非活会话）
      if (only && s !== only && s !== 'session-' + only) continue;
      let name;
      if (PINNED.has(s)) name = PINNED.get(s);
      else {
        const t = titleOf(s, rows);
        const short = s.replace(/^session-/, '').slice(0, 5);
        // 只有真正的会话标题才进名字；兜底不再借用工作区名（文件夹名不是会话名）
        const isSessionTitle = t.source !== 'workspace-fallback' && t.source !== 'none';
        const cleanTitle = (isSessionTitle ? sanitizeName(t.title) : '未命名').replace(/[（）()]/g, '[]').slice(0, 24);
        name = `dsh-${short}（${cleanTitle}）`;
      }
      if (used.has(name)) name += '-' + s.slice(-4);
      used.add(name);
      // 规则1（绝对）：已归档会话不上桥；在桥的立即退役。PINNED 豁免（主通道永不归档）。
      if (!PINNED.has(s) && (ARCHIVED.has(s) || ARCHIVED.has(s.replace(/^session-/, '')))) {
        const pid = running.dsh.get(s);
        if (pid) {
          plan.push(['RETIRE-ARCH', name, s]);
          if (!dry) { try { process.kill(pid); retired++; } catch (_) {} }
        } else if (dry) plan.push(['SKIP-ARCH', name, s]);
        continue;
      }
      // 规则2：7 天活跃门。超龄不上桥、在桥的退役；发消息 mtime 刷新后下轮自动回桥。PINNED 豁免。
      if (!PINNED.has(s)) {
        const mtime = lastActivityOf(s);
        const cold = mtime === null || Date.now() - mtime > ACTIVE_MS;
        if (cold) {
          const pid = running.dsh.get(s);
          if (pid) {
            plan.push(['RETIRE-COLD', name, s]);
            if (!dry) { try { process.kill(pid); retired++; } catch (_) {} }
          } else if (dry) plan.push(['SKIP-COLD', name, s]);
          continue;
        }
      }
      const pid = running.dsh.get(s);
      if (pid) {
        // 桥活着但名字过期（会话后来改了标题）→ 杀掉，下一轮按新名重拉。
        // 名字只用 daemon 自己写的映射文件比对；拿不到名字就不动（宁可名字旧，不可误杀）。
        const liveName = liveBridgeName(s, pid);
        if (liveName && liveName !== name) {
          const last = RENAMED_AT.get(s);
          if (last && Date.now() - last < RENAME_COOLDOWN_MS) {
            log(`RENAME-SUPPRESSED ${name} (renamed ${Math.round((Date.now() - last) / 1000)}s ago; live name differs — check name comparison)`);
          } else {
            plan.push(['RENAME', `${liveName} → ${name}`, s]);
            if (!dry) {
              RENAMED_AT.set(s, Date.now());
              try { process.kill(pid); renamed++; } catch (e) { log('rename kill FAILED ' + name + ': ' + String(e && e.message || e).slice(0, 120)); }
            }
          }
        } else if (!WATCH) plan.push(['SKIP', name, s]);
        skipped++;
        continue;
      }
      if (dry) { plan.push(['DRY ', name, s]); continue; }
      // 经 powershell Start-Process 间接拉起：中间进程立即退出，daemon 成为孤儿，
      // 不再是 supervisor 的活子孙——supervisor 被整树击杀时波及不到 daemon。
      // 参数走 PS 单引号字面量数组（名字含空格/中文/括号都安全）
      const q = (v) => "'" + String(v).replace(/'/g, "''") + "'";
      // 桥名经 $env:BRIDGE_NAME 传递（daemon 的兜底路径）：Start-Process 拼接 ArgumentList 时
      // 不给含空格元素加引号（PS5.1 怪癖，嵌引号也防不住），argv 传名必被截断；env 不经命令行重组，天然安全。
      const argList = [path.join(HERE, 'cc-dsh-bridge-daemon.js'), '--session', s].map(q).join(',');
      try {
        execSync(
          'powershell -NoProfile -Command "$env:BRIDGE_NAME=' + q(name) + '; $env:DSH_SESSION_ID=' + q(s) + '; Start-Process -WindowStyle Hidden -FilePath ' + q(NODE) + ' -ArgumentList @(' + argList + ')"',
          { timeout: 15000, windowsHide: true }
        );
      } catch (e) {
        log('spawn FAILED ' + name + ': ' + String(e && e.message || e).slice(0, 120));
        continue;
      }
      spawned++;
      plan.push(['NEW ', name, s]);
    }
  }
  scanAgy({ dry, plan, running, used });
  if (spawned || renamed || !WATCH) {
    for (const [tag, name, s] of plan) log(`${tag} ${name.padEnd(36)} ${s}`);
    log(`--- spawned=${spawned} renamed=${renamed} retired=${retired} skippedRunning=${skipped}${WATCH ? ' [watch]' : ''}`);
  }
  cleanGhosts(running.nodes);
  return { spawned, renamed, skipped };
}

// agy（Antigravity）会话桥扫描：最近活跃的 AGY_MAX 个会话各挂一只桥。
// 会话 .db 的 mtime 就是活跃度（agy 每写一步都落盘）；hub json 重启变化由 lib/agy.js 每次调用时重新读取。
function scanAgy({ dry, plan, running, used }) {
  const convDir = path.join(os.homedir(), '.gemini', 'antigravity', 'conversations');
  let agyLib = null;
  try { agyLib = require('../../lib/agy'); } catch (_) {}
  const agyName = (convId) => {
    const short = convId.slice(0, 5);
    let t = '';
    try { t = agyLib ? agyLib.convTitleOf(convId) : ''; } catch (_) {}
    const clean = (String(t).replace(/[\r\n\t"'`]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40) || '未命名').replace(/[（）()]/g, '[]').slice(0, 24);
    return `agy-${short}（${clean}）`;
  };
  let convs = [];
  try {
    convs = fs.readdirSync(convDir)
      .filter(f => f.endsWith('.db'))
      .map(f => { try { const st = fs.statSync(path.join(convDir, f)); return { id: f.slice(0, -3), mtimeMs: st.mtimeMs }; } catch (_) { return null; } })
      .filter(Boolean)
      .filter(c => Date.now() - c.mtimeMs <= ACTIVE_MS)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, AGY_MAX);
  } catch (_) {}
  const fresh = new Set(convs.map(c => c.id));
  let agySpawned = 0, agyRetired = 0;
  for (const [id, pid] of running.agy) {
    if (fresh.has(id)) continue;
    if (!dry) { try { process.kill(pid); agyRetired++; } catch (_) {} }
    log('AGY-RETIRE agy-' + id.slice(0, 5) + ' ' + id);
  }
  for (const c of convs) {
    let name = agyName(c.id);
    if (used.has(name)) name += '-' + c.id.slice(-4);
    used.add(name);
    const runningPid = running.agy.get(c.id);
    if (runningPid) {
      // 标题变了 → 改名（杀旧桥用新名重拉，管道随名换）。dry 只出计划。
      const live = liveBridgeName('agy:' + c.id, runningPid);
      if (live && live !== name) {
        if (dry) { plan.push(['AGY-RENAME', `${live} → ${name}`, c.id]); continue; }
        try { process.kill(runningPid); agyRetired++; } catch (e) { log('agy rename kill FAILED: ' + String(e && e.message || e).slice(0, 120)); continue; }
      } else continue;
    }
    if (dry) { plan.push(['AGY-DRY', name, c.id]); continue; }
    const q = (v) => "'" + String(v).replace(/'/g, "''") + "'";
    const argList = [path.join(HERE, '..', 'agy', 'agy-bridge.js'), '--conversation', c.id].map(q).join(',');
    try {
      execSync(
        'powershell -NoProfile -Command "' + agyReplyWatchEnv() + '$env:BRIDGE_NAME=' + q(name) + '; $env:AGY_CONV_ID=' + q(c.id) + '; Start-Process -WindowStyle Hidden -FilePath ' + q(NODE) + ' -ArgumentList @(' + argList + ')"',
        { timeout: 15000, windowsHide: true }
      );
    } catch (e) {
      log('agy spawn FAILED ' + name + ': ' + String(e && e.message || e).slice(0, 120));
      continue;
    }
    agySpawned++;
    plan.push(['AGY-NEW ', name, c.id]);
  }
  if (agySpawned || agyRetired) log(`--- agy spawned=${agySpawned} retired=${agyRetired}`);
}

// agy reply forwarding: off by default (agy answers via cc_send). Set env
// AGY_REPLY_WATCH=1 on the supervisor (or its launcher) to opt in; it is passed
// through to each agy-bridge spawn as the same env var.
function agyReplyWatchEnv() {
  return process.env.AGY_REPLY_WATCH === '1' ? '$env:AGY_REPLY_WATCH=' + "'1'; " : '';
}

const WATCH = process.argv.includes('--watch');
const lockFile = path.join(os.homedir(), '.cc-bridge', 'supervisor.lock');
if (process.argv.includes('--stop')) {
  // 停 supervisor（不动 daemon）：供 --restart / 手工停服用。
  let stopped = 0;
  try {
    const old = parseInt(fs.readFileSync(lockFile, 'utf8').trim(), 10);
    if (Number.isFinite(old) && pidAlive(old)) { process.kill(old); stopped = old; }
  } catch (_) {}
  try { fs.unlinkSync(lockFile); } catch (_) {}
  console.log('supervisor stopped pid=' + stopped);
  process.exit(0);
}
if (process.argv.includes('--restart')) {
  // 杀旧 supervisor + 全部在桥 daemon（dsh-*/agy-*），然后按新代码全量重拉。
  // 本命令只负责杀；重拉由随后的 --watch 启动完成（见 bin/cc-bridge.js restart）。
  let killedDaemons = 0;
  try {
    const old = parseInt(fs.readFileSync(lockFile, 'utf8').trim(), 10);
    if (Number.isFinite(old) && pidAlive(old)) process.kill(old);
  } catch (_) {}
  try { fs.unlinkSync(lockFile); } catch (_) {}
  const r = runningBridges();
  for (const pid of [...r.dsh.values(), ...r.agy.values()]) { try { process.kill(pid); killedDaemons++; } catch (_) {} }
  console.log(`supervisor stopped, daemons killed=${killedDaemons}`);
  process.exit(0);
}
if (WATCH) {
  // 单实例锁：多入口（Run键/WMI/手工）同时拉起时只留一个
  try {
    const old = parseInt(fs.readFileSync(lockFile, 'utf8').trim(), 10);
    if (Number.isFinite(old) && pidAlive(old)) {
      const out = execSync(`powershell -NoProfile -Command "(Get-CimInstance Win32_Process -Filter 'ProcessId=${old}').CommandLine"`, { encoding: 'utf8', windowsHide: true, timeout: 15000 }).trim();
      if (out.includes('register-all')) { console.log('supervisor already running pid=' + old + ', exit'); process.exit(0); }
    }
  } catch (_) {}
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  fs.writeFileSync(lockFile, String(process.pid));
  log(`supervisor up: pid=${process.pid} interval=30s`);
  process.on('uncaughtException', (e) => log(`uncaught(kept alive): ${String(e && e.stack || e).slice(0, 300)}`));
  let ticks = 0;
  const tick = () => { try { scan(); } catch (e) { log(`tick error(kept alive): ${String(e && e.message || e).slice(0, 160)}`); } if (++ticks % 20 === 0) { const r = runningBridges(); log(`heartbeat: ${new Date().toISOString()} daemons=${r.dsh.size + r.agy.size}`); } };
  tick();
  setInterval(tick, 30_000);
} else {
  scan({ dry: process.argv.includes('--dry'), only: (() => { const i = process.argv.indexOf('--only'); return i > 0 ? process.argv[i + 1] : null; })() });
}
