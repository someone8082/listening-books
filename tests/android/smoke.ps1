# Android emulator smoke: serial-bound checks incl. exact version, signature, cold/warm start, UI text.
# Usage: powershell -ExecutionPolicy Bypass -File tests/android/smoke.ps1 [-Avd qinggu_api36]
param([string]$Avd = 'qinggu_api36')
. "$PSScriptRoot\env.ps1"
Initialize-AndroidTestEnv

$pkg = 'cn.qinggu.tts.preview'
$act = 'cn.qinggu.tts.preview/cn.qinggu.tts.MainActivity'
$ts = Get-Date -Format 'yyyyMMdd-HHmmss'
$result = [ordered]@{ timestamp = (Get-Date -Format o); avd = $Avd; checks = @() }

function AddCheck($name, $ok, $detail) {
  $script:result.checks += [ordered]@{ name = $name; ok = [bool]$ok; detail = "$detail" }
  Write-Host ("[{0}] {1} - {2}" -f ($(if ($ok) { 'PASS' } else { 'FAIL' })), $name, $detail)
  if (-not $ok) { $script:result.failed = $true }
}

try {
  $serial = Get-AvdSerial $Avd
  AddCheck 'avd-identity' ($null -ne $serial) "avd=$Avd serial=$serial"
  if (-not $serial) { throw "no serial for $Avd" }
  $result.serial = $serial

  $ver = & $script:Adb -s $serial shell dumpsys package $pkg 2>$null | Out-String
  $vc = [regex]::Match($ver, 'versionCode=(\d+)').Groups[1].Value
  $vn = [regex]::Match($ver, 'versionName=([^\s]+)').Groups[1].Value
  AddCheck 'installed-version-exact' ($vc -eq '16' -and $vn -eq '1.0.16-preview') "versionCode=$vc versionName=$vn"

  $sigHit = $ver -match 'signatures|Signatures'
  AddCheck 'signature-present' $sigHit 'dumpsys package signatures block'

  # Cold start: force-stop then am start -W and check LaunchState / Status.
  & $script:Adb -s $serial shell am force-stop $pkg 2>$null | Out-Null
  Start-Sleep -Seconds 2
  $cold = & $script:Adb -s $serial shell am start -W -n $act 2>&1 | Out-String
  $coldOk = ($cold -match 'Status: ok') -and ($cold -match 'COLD')
  AddCheck 'cold-start' $coldOk ($cold.Trim() -replace '\s+', ' ')
  Start-Sleep -Seconds 5

  $warm = & $script:Adb -s $serial shell am start -n $act 2>&1 | Out-String
  AddCheck 'warm-start' (($warm -match 'Starting: Intent') -and ($warm -notmatch 'Error type 3')) ($warm.Trim() -replace '\s+', ' ')
  Start-Sleep -Seconds 2

  $focus = & $script:Adb -s $serial shell "dumpsys window | grep mCurrentFocus" 2>$null | Out-String
  AddCheck 'foreground-activity' ($focus -match 'cn\.qinggu\.tts\.preview') ($focus.Trim() -replace '\s+', ' ')

  $psout = & $script:Adb -s $serial shell "ps -A | grep qinggu" 2>$null | Out-String
  AddCheck 'app-process' ($psout -match 'cn\.qinggu\.tts\.preview') ($psout.Trim() -replace '\s+', ' ')

  # WebView content may need a few seconds after cold start: poll the UI dump.
  $ui = ''
  for ($k = 0; $k -lt 20; $k++) {
    & $script:Adb -s $serial shell "uiautomator dump /sdcard/ui-$ts.xml" 2>$null | Out-Null
    & $script:Adb -s $serial shell "cat /sdcard/ui-$ts.xml" 2>$null | Out-File -Encoding utf8 (Join-Path $script:LogDir "ui-$ts.xml")
    $ui = Get-Content (Join-Path $script:LogDir "ui-$ts.xml") -Raw -ErrorAction SilentlyContinue
    if ($ui -and $ui.Length -gt 5000) { break }
    Start-Sleep -Seconds 1
  }
  AddCheck 'webview-present' ($ui -match 'android\.webkit\.WebView') 'uiautomator dump'

  # business text from UI tree (codepoints to avoid PS5 UTF-8 source parsing issues)
  $t1 = [string]::Join('', [char[]]@(0x8F7B, 0x5495, 0x542C, 0x4E66))   # QingGuTingShu
  $t2 = [string]::Join('', [char[]]@(0x6211, 0x7684, 0x4E66, 0x67B6))   # WoDeShuJia
  AddCheck 'ui-business-text' (($ui -and $ui.Contains($t1)) -or ($ui -and $ui.Contains($t2))) ("contains title=$($ui.Contains($t1)) shelf=$($ui.Contains($t2))")
} catch {
  AddCheck 'exception' $false $_.Exception.Message
}

$result | ConvertTo-Json -Depth 5 | Out-File -Encoding utf8 (Join-Path $script:LogDir "smoke-$ts.json")
if ($result.failed) { exit 1 }
