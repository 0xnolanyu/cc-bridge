'use strict';
// flash-repro.js — 复现/验证「无控制台父进程 execSync 控制台程序 → 闪黑窗」的最小触发器。
// 按 cc-bridge supervisor 的真实启动形态（detached + windowsHide → 子进程没有控制台）拉起一个 node，
// 它每 2s 调一次 execSync('powershell …')：
//   mode=old : 不加 windowsHide   → 复现修复前的 supervisor（每 30s 闪一次）
//   mode=new : windowsHide:true   → 修复后的行为
// 配合 console-window-probe.ps1 -Trigger old|new 做 A/B：old 应抓到可见控制台窗口，new 应为 0。
//   node test/flash-repro.js old 20   →  打印触发器 pid
const { spawn } = require('child_process');
const mode = process.argv[2] === 'new' ? 'new' : 'old';
const secs = Number(process.argv[3] || 20);
const code = `
  const { execSync } = require('child_process');
  const opts = { windowsHide: ${mode === 'new'} };
  const t0 = Date.now();
  const tick = () => {
    execSync('powershell -NoProfile -Command "Start-Sleep -Milliseconds 300"', opts);
    if (Date.now() - t0 < ${secs * 1000}) setTimeout(tick, 2000); else process.exit(0);
  };
  tick();
`;
const child = spawn(process.execPath, ['-e', code], { detached: true, stdio: 'ignore', windowsHide: true });
child.unref();
console.log(`mode=${mode} secs=${secs} pid=${child.pid} (detached, no console → execSync powershell ${mode === 'new' ? 'WITH' : 'WITHOUT'} windowsHide)`);
