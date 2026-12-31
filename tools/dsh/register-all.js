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
// v0.3.3: agy 有两个互不相通的存储（profile）：agy = 桌面 IDE（~/.gemini/antigravity），
//         agycli = CLI（~/.gemini/antigravity-cli，如 Winc 启动的 Antigravity）。各扫各的，
//         同一会话 id 可能在两边各有一份 → 桥名 / session id 带 profile（agy-… / agycli-…）。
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

// 返回 { dsh: Map<sessionId, pid>, agy: Map<convId, pid>, agycli: Map<convId, pid>, alias: Map<pid, sessionId>, nodes: Map<pid, 进程创建时刻ms> }。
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
  const agycli = new Map();
  const alias = new Map();
  const nodes = new Map();
  for (const line of out.split('\n')) {
    const n = /^\s*(\d+)\s(\d{13}|0)\s/.exec(line || '');
    if (n) nodes.set(Number(n[1]), Number(n[2]));
    const a = /^\s*(\d+)\s.*--conversation\s+(\S+)/.exec(line || '');
    // agy 桥按 profile 分开记：带 --profile agycli 的是 CLI 存储的桥，其余（含旧代码起的、无 --profile）都是桌面 IDE 的
    if (a) { (/--profile\s+agycli(\s|$)/.test(line) ? agycli : agy).set(a[2], Number(a[1])); continue; }
    const m = /^\s*(\d+)\s.*--session\s+(\S+)/.exec(line || '');
    if (!m) continue;
    // 别名桥与主桥同一个 --session：分开记，否则后列出的那只会把另一只从改名/退役对账里挡掉
    if (/(^|\s)--alias(\s|$)/.test(line)) alias.set(Number(m[1]), m[2]);
    else map.set(m[2], Number(m[1]));
  }
  return { dsh: map, agy, agycli, alias, nodes };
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

// 清理死 daemon 的注册表幽灵（只动 name 以 dsh-/agy-/agycli- 开头的记录，不碰 CC 自己的会话）。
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
    const ours = !!(rec && typeof rec.name === 'string' && /^dsh-|^agy-|^agycli-/.test(rec.name));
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

// ── 别名桥（本机配置，不进仓库）────────────────────────────────────────────────────────
// ~/.cc-bridge/aliases.json = { "<sessionId>": "<别名>" | ["<别名>", …] }
// 别名 = 同一 DSH 会话的第二个固定地址（旧名 / 约定名，例如改名之前别的会话已经知道的名字）。
// 每个别名是一只额外的 daemon（--alias），以别名注册进注册表，来信照常注入该会话。
// 会话自己的桥名始终按规则生成（dsh-<短id5>（<标题>））；别名不豁免归档与活跃门：会话退役，别名一起退。
const ALIAS_FILE = path.join(os.homedir(), '.cc-bridge', 'aliases.json');
const ALIAS_DIR = path.join(os.homedir(), '.cc-bridge', 'aliases');
const bare = (s) => String(s).replace(/^session-/, '');
function aliasConfig() {
  const m = new Map();
  try {
    const raw = JSON.parse(fs.readFileSync(ALIAS_FILE, 'utf8'));
    for (const [sid, v] of Object.entries(raw || {})) {
      const names = (Array.isArray(v) ? v : [v]).map(n => String(n).replace(/[\r\n]/g, '').trim()).filter(Boolean);
      if (bare(sid) && names.length) m.set(bare(sid), names);
    }
  } catch (_) {}
  return m;
}
// 某会话在线的别名桥：读 daemon 自己写的 ~/.cc-bridge/aliases/<id>.<hash>.json（UTF-8，别名可含中文）。
// pid 必须是活着的 node 进程，且创建时刻与登记时刻相差 10 分钟内（防 pid 复用把死记录当活桥）。
function liveAliases(sessionId, nodes) {
  const out = [];
  try {
    for (const f of fs.readdirSync(ALIAS_DIR)) {
      if (!f.startsWith(bare(sessionId) + '.') || !f.endsWith('.json')) continue;
      try {
        const j = JSON.parse(fs.readFileSync(path.join(ALIAS_DIR, f), 'utf8'));
        if (!j || typeof j.name !== 'string' || !pidAlive(j.pid)) continue;
        const born = nodes.get(Number(j.pid));
        if (born === undefined || (born > 0 && Math.abs(born - Number(j.at)) > PID_REUSE_TOLERANCE_MS)) continue;
        out.push({ name: j.name, pid: Number(j.pid) });
      } catch (_) {}
    }
  } catch (_) {}
  return out;
}
function aliasPids(sessionId, running) {
  return [...running.alias].filter(([, sid]) => sid === sessionId).map(([pid]) => pid);
}
// 经 powershell Start-Process 间接拉起：中间进程立即退出，daemon 成为孤儿，
// 不再是 supervisor 的活子孙——supervisor 被整树击杀时波及不到 daemon。
// 参数走 PS 单引号字面量数组（含空格/中文/括号都安全）。
// 桥名 / 别名只经 env 传递：Start-Process 拼接 ArgumentList 时不给含空格元素加引号
//（PS5.1 怪癖，嵌引号也防不住），argv 传名必被截断；env 不经命令行重组，天然安全。
// 别名在 argv 上只留一个 ASCII 标记 `--alias 1`，让 runningBridges() 能把别名桥和主桥分开。
// 另一模式的 env 显式清空，防 supervisor 自己的环境里恰好带着同名变量串进 daemon。
function spawnDaemon(s, name, alias) {
  const q = (v) => "'" + String(v).replace(/'/g, "''") + "'";
  const argList = [path.join(HERE, 'cc-dsh-bridge-daemon.js'), '--session', s, ...(alias ? ['--alias', '1'] : [])].map(q).join(',');
  const env = alias
    ? "$env:BRIDGE_NAME=''; $env:BRIDGE_ALIAS=" + q(alias) + '; '
    : "$env:BRIDGE_ALIAS=''; $env:BRIDGE_NAME=" + q(name) + '; ';
  try {
    execSync(
      'powershell -NoProfile -Command "' + env + '$env:DSH_SESSION_ID=' + q(s) + '; Start-Process -WindowStyle Hidden -FilePath ' + q(NODE) + ' -ArgumentList @(' + argList + ')"',
      { timeout: 15000, windowsHide: true }
    );
    return true;
  } catch (e) {
    log('spawn FAILED ' + (alias ? 'alias ' + alias : name) + ': ' + String(e && e.message || e).slice(0, 120));
    return false;
  }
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
  const used = new Set();
  const ARCHIVED = archivedSessions();
  const ALIASES = aliasConfig();

  let spawned = 0, renamed = 0, skipped = 0, retired = 0;
  const plan = [];
  // 会话退役（归档 / 冷却）：主桥与别名桥一起下线
  const retire = (s, name, kind) => {
    const pids = [running.dsh.get(s), ...aliasPids(s, running)].filter(Boolean);
    if (!pids.length) { if (dry) plan.push(['SKIP-' + kind, name, s]); return; }
    plan.push(['RETIRE-' + kind, name, s]);
    if (dry) return;
    for (const pid of pids) { try { process.kill(pid); retired++; } catch (_) {} }
  };
  // 别名桥对账：配置里的别名各要有一只在线 daemon；配置里已经没有的别名退役
  const syncAliases = (s) => {
    const want = ALIASES.get(bare(s)) || [];
    const live = liveAliases(s, running.nodes);
    for (const j of live) {
      if (want.includes(j.name)) continue;
      plan.push(['ALIAS-RETIRE', j.name, s]);
      if (!dry) { try { process.kill(j.pid); retired++; } catch (_) {} }
    }
    for (const alias of want) {
      if (live.some(j => j.name === alias)) continue;
      if (dry) { plan.push(['ALIAS-DRY ', alias, s]); continue; }
      if (spawnDaemon(s, null, alias)) { spawned++; plan.push(['ALIAS-NEW ', alias, s]); }
    }
  };
  for (const [wsId, w] of Object.entries(rows)) {
    for (const s of w.sessionIds || []) {
      if (/^import-/.test(s)) continue; // import 进来的会话不上桥（外部档案，非活会话）
      if (only && s !== only && s !== 'session-' + only) continue;
      const t = titleOf(s, rows);
      const short = bare(s).slice(0, 5);
      // 只有真正的会话标题才进名字；兜底不再借用工作区名（文件夹名不是会话名）
      const isSessionTitle = t.source !== 'workspace-fallback' && t.source !== 'none';
      const cleanTitle = (isSessionTitle ? sanitizeName(t.title) : '未命名').replace(/[（）()]/g, '[]').slice(0, 24);
      let name = `dsh-${short}（${cleanTitle}）`;
      if (used.has(name)) name += '-' + s.slice(-4);
      used.add(name);
      // 规则1（绝对）：已归档会话不上桥；在桥的立即退役。
      if (ARCHIVED.has(s) || ARCHIVED.has(bare(s))) { retire(s, name, 'ARCH'); continue; }
      // 规则2：7 天活跃门。超龄不上桥、在桥的退役；发消息 mtime 刷新后下轮自动回桥。
      const mtime = lastActivityOf(s);
      if (mtime === null || Date.now() - mtime > ACTIVE_MS) { retire(s, name, 'COLD'); continue; }
      syncAliases(s);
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
      if (!spawnDaemon(s, name)) continue;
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

// agy（Antigravity）会话桥扫描：每个 profile（agy = 桌面 IDE、agycli = CLI/Winc）各给最近活跃的 AGY_MAX 个会话挂一只桥。
// 会话 .db 的 mtime 就是活跃度（agy 每写一步都落盘）；hub json 重启变化由 lib/agy.js 每次调用时重新读取。
function scanAgy({ dry, plan, running, used }) {
  let agyLib = null;
  try { agyLib = require('../../lib/agy'); } catch (_) {}
  const profs = agyLib ? agyLib.profiles() : [{ key: 'agy', dir: () => path.join(os.homedir(), '.gemini', 'antigravity') }];
  let spawned = 0, retired = 0;
  for (const prof of profs) {
    const r = scanAgyProfile(prof, agyLib, { dry, plan, running, used });
    spawned += r[0]; retired += r[1];
  }
  if (spawned || retired) log(`--- agy spawned=${spawned} retired=${retired}`);
}

// 一个 profile 一轮对账：不在最新活跃名单里的在桥者退役；标题变了的改名；缺的补拉。
// 返回 [spawned, retired]。目录不存在（该 runtime 没装）= 空名单，自然无事可做。
function scanAgyProfile(prof, agyLib, { dry, plan, running, used }) {
  const key = prof.key;
  const live = key === 'agycli' ? running.agycli : running.agy;
  const convDir = path.join(prof.dir(), 'conversations');
  const agyName = (convId) => {
    const short = convId.slice(0, 5);
    let t = '';
    try { t = agyLib ? agyLib.convTitleOf(convId, key) : ''; } catch (_) {}
    const clean = (String(t).replace(/[\r\n\t"'`]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40) || '未命名').replace(/[（）()]/g, '[]').slice(0, 24);
    return `${key}-${short}（${clean}）`;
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
  for (const [id, pid] of live) {
    if (fresh.has(id)) continue;
    if (!dry) { try { process.kill(pid); agyRetired++; } catch (_) {} }
    log('AGY-RETIRE ' + key + '-' + id.slice(0, 5) + ' ' + id);
  }
  for (const c of convs) {
    let name = agyName(c.id);
    if (used.has(name)) name += '-' + c.id.slice(-4);
    used.add(name);
    const runningPid = live.get(c.id);
    if (runningPid) {
      // 标题变了 → 改名（杀旧桥用新名重拉，管道随名换）。dry 只出计划。
      const liveName = liveBridgeName(key + ':' + c.id, runningPid);
      if (liveName && liveName !== name) {
        if (dry) { plan.push(['AGY-RENAME', `${liveName} → ${name}`, c.id]); continue; }
        try { process.kill(runningPid); agyRetired++; } catch (e) { log('agy rename kill FAILED: ' + String(e && e.message || e).slice(0, 120)); continue; }
      } else continue;
    }
    if (dry) { plan.push([key === 'agy' ? 'AGY-DRY' : 'AGYCLI-DRY', name, c.id]); continue; }
    const q = (v) => "'" + String(v).replace(/'/g, "''") + "'";
    const argList = [path.join(HERE, '..', 'agy', 'agy-bridge.js'), '--conversation', c.id, '--profile', key].map(q).join(',');
    try {
      execSync(
        'powershell -NoProfile -Command "' + agyReplyWatchEnv() + '$env:BRIDGE_NAME=' + q(name) + '; $env:AGY_CONV_ID=' + q(c.id) + '; $env:AGY_PROFILE=' + q(key) + '; Start-Process -WindowStyle Hidden -FilePath ' + q(NODE) + ' -ArgumentList @(' + argList + ')"',
        { timeout: 15000, windowsHide: true }
      );
    } catch (e) {
      log('agy spawn FAILED ' + name + ': ' + String(e && e.message || e).slice(0, 120));
      continue;
    }
    agySpawned++;
    plan.push([key === 'agy' ? 'AGY-NEW ' : 'AGYCLI-NEW', name, c.id]);
  }
  return [agySpawned, agyRetired];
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
  // 杀旧 supervisor + 全部在桥 daemon（dsh-* 主桥/别名桥、agy-*、agycli-*），然后按新代码全量重拉。
  // 本命令只负责杀；重拉由随后的 --watch 启动完成（见 bin/cc-bridge.js restart）。
  let killedDaemons = 0;
  try {
    const old = parseInt(fs.readFileSync(lockFile, 'utf8').trim(), 10);
    if (Number.isFinite(old) && pidAlive(old)) process.kill(old);
  } catch (_) {}
  try { fs.unlinkSync(lockFile); } catch (_) {}
  const r = runningBridges();
  for (const pid of [...r.dsh.values(), ...r.agy.values(), ...r.agycli.values(), ...r.alias.keys()]) { try { process.kill(pid); killedDaemons++; } catch (_) {} }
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
  const tick = () => { try { scan(); } catch (e) { log(`tick error(kept alive): ${String(e && e.message || e).slice(0, 160)}`); } if (++ticks % 20 === 0) { const r = runningBridges(); log(`heartbeat: ${new Date().toISOString()} daemons=${r.dsh.size + r.agy.size + r.agycli.size} aliases=${r.alias.size}`); } };
  tick();
  setInterval(tick, 30_000);
} else {
  scan({ dry: process.argv.includes('--dry'), only: (() => { const i = process.argv.indexOf('--only'); return i > 0 ? process.argv[i + 1] : null; })() });
}
