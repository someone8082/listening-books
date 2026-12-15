# Install latest app-preview.apk on a specific (AVD-bound) emulator.
# Usage: powershell -ExecutionPolicy Bypass -File tests/android/install-apk.ps1 [-Avd qinggu_api36] [-Apk path]
param([string]$Avd = 'qinggu_api36', [string]$Apk = '')
. "$PSScriptRoot\env.ps1"
Initialize-AndroidTestEnv

try {
  $serial = Require-AvdSerial $Avd
  if (-not $Apk) { $Apk = Join-Path $script:AndroidTestRoot 'tmp\apk\app-preview.apk' }
  if (-not (Test-Path $Apk)) { throw "APK not found: $Apk" }
  Write-Host "[install-apk] $Avd -> $serial ; $Apk"
  & $script:Adb -s $serial install -r $Apk | Out-Host
  if ($LASTEXITCODE -ne 0) { throw "adb install failed (exit $LASTEXITCODE)" }
  $info = & $script:Adb -s $serial shell dumpsys package cn.qinggu.tts.preview 2>$null | Out-String
  $vc = [regex]::Match($info, 'versionCode=(\d+)').Groups[1].Value
  $vn = [regex]::Match($info, 'versionName=([^\s]+)').Groups[1].Value
  Write-Host "[install-apk] installed versionCode=$vc versionName=$vn on $serial"
  if ($vc -ne '16' -or $vn -ne '1.0.16-preview') { throw "unexpected installed version: $vc / $vn" }
  exit 0
} catch {
  Write-Error "[install-apk] FAILED: $($_.Exception.Message)"
  exit 1
}
