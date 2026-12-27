'use strict';
// repro of register-all.js agy spawn path, verbatim
const { execSync } = require('child_process');
const name = 'agy-4a7e3';
const id = '4a7e3ca1-a3f9-418b-8003-5998a2570d0d';
const NODE = process.execPath;
const HERE = 'E:/workspaces/dsh/cc-bridge/tools/agy';
const q = (v) => "'" + String(v).replace(/'/g, "''") + "'";
const argList = [HERE + '/agy-bridge.js', '--conversation', id].map(q).join(',');
const cmd = 'powershell -NoProfile -Command "$env:BRIDGE_NAME=' + q(name) +
  '; $env:AGY_CONV_ID=' + q(id) +
  '; Start-Process -WindowStyle Hidden -FilePath ' + q(NODE) +
  ' -ArgumentList @(' + argList + ')"';
console.log('CMD:', cmd);
try {
  const o = execSync(cmd, { timeout: 15000, encoding: 'utf8' });
  console.log('execSync OK, stdout=', JSON.stringify(o));
} catch (e) {
  console.log('execSync FAIL exit=', e.status, 'stderr=', (e.stderr || '').slice(0, 800));
}
setTimeout(() => {
  const { execSync: ex } = require('child_process');
  let n = 0;
  try { n = ex("powershell -NoProfile -Command \"(Get-CimInstance Win32_Process -Filter \\\"Name='node.exe'\\\" | Where-Object { $_.CommandLine -like '*agy-bridge*' } | Measure-Object).Count\"", { encoding: 'utf8' }).trim(); } catch (e) { n = 'ERR ' + (e.stderr || e.message).slice(0, 200); }
  console.log('alive count:', n);
  process.exit(0);
}, 4000);
