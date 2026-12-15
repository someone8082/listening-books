# Android emulator smoke checks: device online, installed version, am start, focus, process, UI dump.
# Writes logs/android-tests/smoke-<ts>.json and ui-<ts>.xml
. "$PSScriptRoot\env.ps1"
Initialize-AndroidTestEnv

$pkg = 'cn.qinggu.tts.preview'
$act = 'cn.qinggu.tts.preview/cn.qinggu.tts.MainActivity'
$ts = Get-Date -Format 'yyyyMMdd-HHmmss'
$result = [ordered]@{ timestamp = (Get-Date -Format o); checks = @() }

function AddCheck($name, $ok, $detail) {
  $script:result.checks += [ordered]@{ name = $name; ok = [bool]$ok; detail = "$detail" }
  Write-Host ("[{0}] {1} - {2}" -f ($(if ($ok) { 'PASS' } else { 'FAIL' })), $name, $detail)
  if (-not $ok) { $script:result.failed = $true }
}

$devices = & $script:Adb devices 2>$null | Out-String
AddCheck 'device-online' ($devices -match 'emulator-\d+\s+device') ($devices.Trim() -replace '\s+', ' ')

$ver = & $script:Adb shell dumpsys package $pkg 2>$null | Out-String
$m = [regex]::Match($ver, 'versionName=([^\s]+)')
AddCheck 'installed-version' ($m.Success) ($(if ($m.Success) { $m.Groups[1].Value } else { 'not installed' }))

$out = (& $script:Adb shell am start -n $act 2>&1 | Out-String)
$isStart = [bool]($out -match 'Starting: Intent')
$isErr = [bool]($out -match 'Error type 3')
AddCheck 'am-start' ($isStart -and (-not $isErr)) ($out.Trim() -replace '\s+', ' ')

Start-Sleep -Seconds 5
$focus = & $script:Adb shell "dumpsys window | grep mCurrentFocus" 2>$null | Out-String
AddCheck 'foreground-activity' ($focus -match 'cn\.qinggu\.tts\.preview') ($focus.Trim() -replace '\s+', ' ')

$psout = & $script:Adb shell "ps -A | grep qinggu" 2>$null | Out-String
AddCheck 'app-process' ($psout -match 'cn\.qinggu\.tts\.preview') ($psout.Trim() -replace '\s+', ' ')

& $script:Adb shell "uiautomator dump /sdcard/ui-$ts.xml" 2>$null | Out-Null
& $script:Adb shell "cat /sdcard/ui-$ts.xml" 2>$null | Out-File -Encoding utf8 (Join-Path $script:LogDir "ui-$ts.xml")
$ui = Get-Content (Join-Path $script:LogDir "ui-$ts.xml") -Raw -ErrorAction SilentlyContinue
AddCheck 'webview-present' ($ui -match 'android\.webkit\.WebView') 'uiautomator dump'

$result | ConvertTo-Json -Depth 5 | Out-File -Encoding utf8 (Join-Path $script:LogDir "smoke-$ts.json")
if ($result.failed) { exit 1 }
