# console-flash-probe.ps1 — 抓「一闪而过的黑色控制台窗口」的肇事者。
# 原理：窗口闪一下 = 某父进程 spawn 了控制台程序（powershell/tasklist/netstat…）且没隐藏窗口。
# 高频枚举这些进程名，记录每个新出现的 pid 及其父进程（名称+命令行），直接点名谁在周期性 spawn。
# 用法：pwsh -NoProfile -File test\console-flash-probe.ps1 [-Seconds 65]
param([int]$Seconds = 65)
$Names = @('powershell.exe', 'pwsh.exe', 'tasklist.exe', 'netstat.exe', 'conhost.exe', 'cmd.exe')
$filter = "Name='" + ($Names -join "' OR Name='") + "'"
$seen = @{}
Get-CimInstance Win32_Process | Where-Object { $Names -contains $_.Name } | ForEach-Object { $seen[[int]$_.ProcessId] = $true }
$hits = New-Object System.Collections.Generic.List[object]
$sw = [Diagnostics.Stopwatch]::StartNew()
while ($sw.Elapsed.TotalSeconds -lt $Seconds) {
  foreach ($p in (Get-CimInstance Win32_Process -Filter $filter)) {
    $pid_ = [int]$p.ProcessId
    if ($seen.ContainsKey($pid_)) { continue }
    $seen[$pid_] = $true
    $parent = Get-CimInstance Win32_Process -Filter "ProcessId=$($p.ParentProcessId)" -ErrorAction SilentlyContinue
    $clip = { param($s) if ($s) { $s.Substring(0, [Math]::Min(120, $s.Length)) } else { '' } }
    $hits.Add([pscustomobject]@{
      t          = [DateTime]::Now.ToString('HH:mm:ss.fff')
      name       = $p.Name; pid = $pid_; ppid = $p.ParentProcessId
      parent     = if ($parent) { $parent.Name } else { '(gone)' }
      parentCmd  = & $clip $parent.CommandLine
      cmd        = & $clip $p.CommandLine
    })
  }
  Start-Sleep -Milliseconds 60
}
"sampled $([int]$sw.Elapsed.TotalSeconds)s — NEW console-app processes: $($hits.Count)"
$hits | Sort-Object t | Format-Table t, name, pid, ppid, parent, cmd -AutoSize -Wrap | Out-String -Width 230
"--- grouped by parent pid ---"
$hits | Group-Object ppid | Sort-Object Count -Descending | ForEach-Object {
  $first = $_.Group[0]
  '{0,3}x  parent pid={1,-6} {2,-8} {3}' -f $_.Count, $_.Name, $first.parent, $first.parentCmd
}
