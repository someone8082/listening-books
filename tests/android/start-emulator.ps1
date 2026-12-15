# Start qinggu_api37 headless emulator and apply the API37 SystemUI-disable workaround.
# Usage: powershell -ExecutionPolicy Bypass -File tests/android/start-emulator.ps1 [-SkipSystemUiDisable]
param([switch]$SkipSystemUiDisable)
. "$PSScriptRoot\env.ps1"
Initialize-AndroidTestEnv

$adbDevices = Get-AdbOutput @('devices')
if ($adbDevices -match 'emulator-\d+\s+device') {
  Write-Host '[start-emulator] emulator already online; skip'
  exit 0
}

if (-not (Test-Path $script:Emulator)) { throw "emulator.exe missing: $($script:Emulator) (see README)" }

$log = Join-Path $script:LogDir 'emulator-run.log'
$eargs = @('-avd', $script:AvdName, '-no-window', '-no-audio', '-no-boot-anim',
           '-gpu', 'swiftshader_indirect', '-screen', 'multi-touch', '-no-snapshot')
Write-Host "[start-emulator] $($script:Emulator) $($eargs -join ' ')"
Start-Process -FilePath $script:Emulator -ArgumentList $eargs -RedirectStandardOutput $log -RedirectStandardError "$log.err" | Out-Null

& $script:Adb wait-for-device | Out-Null
Write-Host '[start-emulator] adb device appeared; waiting for boot_completed...'
$booted = $false
for ($i = 0; $i -lt 60; $i++) {
  $b = (& $script:Adb shell getprop sys.boot_completed 2>$null | Out-String).Trim()
  if ($b -eq '1') { $booted = $true; break }
  Start-Sleep -Seconds 5
}
if (-not $booted) { throw 'boot_completed timeout (300s)' }

if (-not $SkipSystemUiDisable) {
  # API 37 upstream bug mitigation: disable SystemUI to remove the luma-sampling trigger
  & $script:Adb shell 'pm disable-user --user 0 com.android.systemui' | Out-Null
  & $script:Adb shell 'am force-stop com.android.systemui' | Out-Null
  Write-Host '[start-emulator] SystemUI disabled (API37 surfaceflinger crash mitigation)'
  Start-Sleep -Seconds 5
}

$ok = (& $script:Adb shell 'service check activity' 2>$null | Out-String).Trim()
Write-Host "[start-emulator] boot_completed=1; $ok"
