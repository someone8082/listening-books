# API36 stability observation: sample PIDs / loadavg / screenshot for N minutes.
# Usage: powershell -ExecutionPolicy Bypass -File tests/android/stability.ps1 -Avd qinggu_api36 -Minutes 15
param([string]$Avd = 'qinggu_api36', [int]$Minutes = 15)
. "$PSScriptRoot\env.ps1"
Initialize-AndroidTestEnv

$serial = Require-AvdSerial $Avd
$ts = Get-Date -Format 'yyyyMMdd-HHmmss'
$out = Join-Path $script:LogDir "stability-$ts.json"
$start = Get-Date
$deadline = $start.AddMinutes($Minutes)
$samples = @()

function One([string]$prop) { return (& $script:Adb -s $serial shell $prop 2>$null | Out-String).Trim() }

$ssSet = @(); $sfSet = @(); $sysuiSet = @()
while ((Get-Date) -lt $deadline) {
  $row = [ordered]@{
    t = (Get-Date -Format o)
    boot = (One 'getprop sys.boot_completed')
    ss = (One 'pidof system_server')
    sf = (One 'pidof surfaceflinger')
    sysui = (One 'pidof com.android.systemui')
    app = (One 'pidof cn.qinggu.tts.preview')
    load = (One 'cat /proc/loadavg')
  }
  $samples += $row
  if ($row.ss) { $ssSet += $row.ss }
  if ($row.sf) { $sfSet += $row.sf }
  if ($row.sysui) { $sysuiSet += $row.sysui }
  Start-Sleep -Seconds 15
}

# screenshot ability check at the end (device-side file, avoids PS binary redirect)
& $script:Adb -s $serial shell "screencap -p /sdcard/stability.png" 2>$null | Out-Null
$ls = (& $script:Adb -s $serial shell "ls -l /sdcard/stability.png" 3>$null 2>$null | Out-String).Trim()

$summary = [ordered]@{
  avd = $Avd; serial = $serial; startedAt = (Get-Date -Format o); minutes = $Minutes
  samples = $samples.Count
  systemServerPids = @($ssSet | Sort-Object -Unique)
  surfaceflingerPids = @($sfSet | Sort-Object -Unique)
  systemuiPids = @($sysuiSet | Sort-Object -Unique)
  systemServerRestarts = (@($ssSet | Sort-Object -Unique).Count -gt 1)
  surfaceflingerRestarts = (@($sfSet | Sort-Object -Unique).Count -gt 1)
  systemUiAliveAllSamples = (@($sysuiSet | Where-Object { $_ }).Count -eq $samples.Count)
  screenshotListing = $ls
  samplesData = $samples
}
$summary | ConvertTo-Json -Depth 5 | Out-File -Encoding utf8 $out
Write-Host "[stability] wrote $out samples=$($samples.Count) ssRestart=$($summary.systemServerRestarts) sfRestart=$($summary.surfaceflingerRestarts) sysuiAlive=$($summary.systemUiAliveAllSamples)"
if ($summary.systemServerRestarts -or $summary.surfaceflingerRestarts -or -not $summary.systemUiAliveAllSamples) { exit 1 }
