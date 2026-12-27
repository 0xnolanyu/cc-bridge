# console-window-probe.ps1 — 直接量「用户看得见的黑窗闪烁」：高频枚举桌面顶层可见窗口，
# 记录每一个新出现的控制台窗口（ConsoleWindowClass / Windows Terminal）及其所属进程链。
# 与 console-flash-probe.ps1 的区别：那个数的是「新 spawn 的控制台进程」（隐藏的 conhost 也会算进来），
# 这个只数真正可见的窗口 —— 才是用户看到的东西。
# 用法：pwsh -NoProfile -File test\console-window-probe.ps1 [-Seconds 75] [-Trigger old|new] [-TriggerSeconds 20]
#   -Trigger old : 先按 supervisor 的启动形态（detached 无控制台 node）起一个每 2s execSync powershell 且【不】加 windowsHide 的触发器 → 应抓到闪窗
#   -Trigger new : 同上但加 windowsHide:true → 应抓不到
param([int]$Seconds = 75, [string]$Trigger = '', [int]$TriggerSeconds = 20)
Add-Type -TypeDefinition @"
using System; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Text;
public static class WinProbe {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder sb, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  public static List<string> Scan(HashSet<long> seen) {
    var found = new List<string>();
    EnumWindows((h, l) => {
      long id = h.ToInt64();
      if (seen.Contains(id) || !IsWindowVisible(h)) return true;
      var sb = new StringBuilder(256); GetClassName(h, sb, 256); var cls = sb.ToString();
      if (cls == "ConsoleWindowClass" || cls == "CASCADIA_HOSTING_WINDOW_CLASS") {
        uint pid; GetWindowThreadProcessId(h, out pid);
        seen.Add(id); found.Add(cls + "|" + pid);
      }
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
"@
$clip = { param($s) if ($s) { $s.Substring(0, [Math]::Min(140, $s.Length)) } else { '' } }
function Describe([int]$ProcId) {
  $p = Get-CimInstance Win32_Process -Filter "ProcessId=$ProcId" -ErrorAction SilentlyContinue
  if (-not $p) { return @{ name = "(gone)"; ppid = 0; pname = ''; pcmd = ''; cmd = '' } }
  $pp = Get-CimInstance Win32_Process -Filter "ProcessId=$($p.ParentProcessId)" -ErrorAction SilentlyContinue
  @{ name = $p.Name; ppid = $p.ParentProcessId; pname = if ($pp) { $pp.Name } else { '(gone)' }; pcmd = & $clip $pp.CommandLine; cmd = & $clip $p.CommandLine }
}
if ($Trigger) {
  $out = & node "$PSScriptRoot\flash-repro.js" $Trigger $TriggerSeconds
  "trigger: $out"
}
$seen = New-Object 'System.Collections.Generic.HashSet[long]'
[void][WinProbe]::Scan($seen)   # baseline: console windows already open (user's own terminals etc.)
$hits = New-Object System.Collections.Generic.List[object]
$sw = [Diagnostics.Stopwatch]::StartNew()
while ($sw.Elapsed.TotalSeconds -lt $Seconds) {
  foreach ($f in [WinProbe]::Scan($seen)) {
    $parts = $f.Split('|'); $d = Describe([int]$parts[1])
    $hits.Add([pscustomobject]@{ t = [DateTime]::Now.ToString('HH:mm:ss.fff'); cls = $parts[0].Replace('ConsoleWindowClass', 'console').Replace('CASCADIA_HOSTING_WINDOW_CLASS', 'wt'); win = $d.name; pid = $parts[1]; ppid = $d.ppid; parent = $d.pname; parentCmd = $d.pcmd })
  }
  Start-Sleep -Milliseconds 15
}
"sampled $([int]$sw.Elapsed.TotalSeconds)s — VISIBLE console windows that appeared: $($hits.Count)"
$hits | Sort-Object t | Format-Table t, cls, win, pid, parent, parentCmd -AutoSize -Wrap | Out-String -Width 220
"--- grouped by parent ---"
$hits | Group-Object ppid | Sort-Object Count -Descending | ForEach-Object { '{0,3}x  parent pid={1,-6} {2,-22} {3}' -f $_.Count, $_.Name, $_.Group[0].parent, $_.Group[0].parentCmd }
