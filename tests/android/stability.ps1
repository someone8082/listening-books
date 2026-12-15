# API36 stability observation with real Stopwatch timing + gap detection.
# Usage: powershell -File tests/android/stability.ps1 -Avd qinggu_api36 -Minutes 15
param([string]$Avd = 'qinggu_api36', [string]$Pkg = 'cn.qinggu.tts.preview', [int]$Minutes = 15, [int]$MinSamples = 55, [int]$MaxGapSec = 30)
. "$PSScriptRoot\env.ps1"
Initialize-AndroidTestEnv

$serial = Require-AvdSerial $Avd
$ts = Get-Date -Format 'yyyyMMdd-HHmmss'
$out = Join-Path $script:LogDir "stability-$ts.json"
$sw = [System.Diagnostics.Stopwatch]::StartNew()
$startedAt = (Get-Date).ToString('o')
$samples = @()
$valid = 0; $invalid = 0; $maxGap = 0.0; $lastAt = $null

function One([string]$cmd) { return (& $script:Adb -s $serial shell $cmd 2>$null | Out-String).Trim() }

while ($sw.Elapsed.TotalSeconds -lt ($Minutes * 60)) {
  $now = Get-Date
  if ($lastAt) { $gap = ($now - $lastAt).TotalSeconds; if ($gap -gt $maxGap) { $maxGap = $gap } }
  $row = [ordered]@{
    t = $now.ToString('o')
    boot = (One 'getprop sys.boot_completed')
    ss = (One 'pidof system_server')
    sf = (One 'pidof surfaceflinger')
    sysui = (One 'pidof com.android.systemui')
    app = (One "pidof $Pkg")
    load = (One 'cat /proc/loadavg')
  }
  $row['valid'] = [bool]($row.boot -eq '1' -and $row.ss -ne '' -and $row.sf -ne '' -and $row.sysui -ne '')
  if ($row['valid']) { $valid++ } else { $invalid++ }
  $samples += $row
  $lastAt = $now
  Start-Sleep -Seconds 15
}
$sw.Stop()
$finishedAt = (Get-Date).ToString('o')
$elapsed = [math]::Round($sw.Elapsed.TotalSeconds, 1)

# screenshot ability at end (device-side file; PS5 redirection would corrupt binary)
& $script:Adb -s $serial shell "screencap -p /sdcard/stability.png" 2>$null | Out-Null
$ls = (& $script:Adb -s $serial shell "ls -l /sdcard/stability.png" 2>$null | Out-String).Trim()

$ssSet = @($samples | ForEach-Object { $_.ss } | Sort-Object -Unique)
$sfSet = @($samples | ForEach-Object { $_.sf } | Sort-Object -Unique)
$sysuiSet = @($samples | ForEach-Object { $_.sysui } | Sort-Object -Unique)
$reasons = @()
if ($elapsed -lt ($Minutes * 60 - 5)) { $reasons += "elapsed ${elapsed}s < $($Minutes*60-5)s" }
if ($samples.Count -lt $MinSamples) { $reasons += "samples $($samples.Count) < $MinSamples" }
if ($maxGap -gt $MaxGapSec) { $reasons += "maxGap $([math]::Round($maxGap,1))s > $MaxGapSec s (sampling gap)" }
if ($invalid -gt 0) { $reasons += "invalid samples $invalid" }
$validRun = ($reasons.Count -eq 0)

$summary = [ordered]@{
  avd = $Avd; serial = $serial; startedAt = $startedAt; finishedAt = $finishedAt
  elapsedSeconds = $elapsed; minutes = $Minutes; samples = $samples.Count
  validSamples = $valid; invalidSamples = $invalid; maxSampleGapSeconds = [math]::Round($maxGap, 1)
  validRun = $validRun; invalidReasons = $reasons
  systemServerPids = $ssSet; surfaceflingerPids = $sfSet; systemuiPids = $sysuiSet
  systemServerRestarts = ($ssSet.Count -gt 1); surfaceflingerRestarts = ($sfSet.Count -gt 1)
  systemUiAliveAllSamples = (@($samples | Where-Object { $_.sysui -eq '' }).Count -eq 0)
  screenshotListing = $ls
  samplesData = $samples
}
$summary | ConvertTo-Json -Depth 5 | Out-File -Encoding utf8 $out
Write-Host "[stability] $out elapsed=$elapsed s samples=$($samples.Count) valid=$valid invalid=$invalid maxGap=$([math]::Round($maxGap,1))s validRun=$validRun"
if ($reasons.Count -gt 0) { Write-Host "[stability] INVALID: $($reasons -join '; ')" }
if (-not $validRun -or $summary.systemServerRestarts -or $summary.surfaceflingerRestarts -or -not $summary.systemUiAliveAllSamples) { exit 1 }
