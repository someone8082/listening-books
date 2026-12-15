# Android emulator smoke: serial-bound checks incl. exact version, signature fingerprint, cold/warm start, UI text.
# Usage: powershell -ExecutionPolicy Bypass -File tests/android/smoke.ps1 [-Avd qinggu_api36] [-Apk tmp/apk/app-preview.apk]
param([string]$Avd = 'qinggu_api36', [string]$Apk = '', [string]$Pkg = 'cn.qinggu.tts.preview', [string]$ExpectedVersionCode = '', [string]$ExpectedVersionName = '')
. "$PSScriptRoot\env.ps1"
Initialize-AndroidTestEnv

$pkg = $Pkg
$act = "$Pkg/cn.qinggu.tts.MainActivity"
$ts = Get-Date -Format 'yyyyMMdd-HHmmss'
$result = [ordered]@{ timestamp = (Get-Date -Format o); avd = $Avd; checks = @() }

function AddCheck($name, $ok, $detail) {
  $script:result.checks += [ordered]@{ name = $name; ok = [bool]$ok; detail = "$detail" }
  Write-Host ("[{0}] {1} - {2}" -f ($(if ($ok) { 'PASS' } else { 'FAIL' })), $name, $detail)
  if (-not $ok) { $script:result.failed = $true }
}

function FailFastCheck($name, $ok, $detail) {
  AddCheck $name $ok $detail
  if (-not $ok) {
    $script:result | ConvertTo-Json -Depth 5 | Out-File -Encoding utf8 (Join-Path $script:LogDir "smoke-$ts.json")
    Write-Host "[smoke] FATAL: $name failed -> stop (no further adb actions)"
    exit 1
  }
}

try {
  if (@('cn.qinggu.tts.preview', 'cn.qinggu.tts.mocktest') -notcontains $Pkg) {
    Write-Host "[smoke] REFUSE: target package '$Pkg' not in whitelist (preview/mocktest only)"
    exit 1
  }
  if (-not $Apk) { $Apk = Join-Path $script:AndroidTestRoot 'tmp\apk\app-preview.apk' }
  $local = Get-ApkManifestInfo $Apk
  FailFastCheck 'apk-package-match' ($local.Pkg -eq $Pkg) "apk=$($local.Pkg) target=$Pkg"
  if (-not $ExpectedVersionCode) { $ExpectedVersionCode = $local.VersionCode }
  if (-not $ExpectedVersionName) { $ExpectedVersionName = $local.VersionName }
  Write-Host "[smoke] expected: code=$ExpectedVersionCode name=$ExpectedVersionName (from $Apk)"

  $serial = Get-AvdSerial $Avd
  FailFastCheck 'avd-identity' ($null -ne $serial) "avd=$Avd serial=$serial"
  if (-not $serial) { throw "no serial for $Avd" }
  $result.serial = $serial

  $ver = & $script:Adb -s $serial shell dumpsys package $pkg 2>$null | Out-String
  $vc = [regex]::Match($ver, 'versionCode=(\d+)').Groups[1].Value
  $vn = [regex]::Match($ver, 'versionName=([^\s]+)').Groups[1].Value
  AddCheck 'installed-version-exact' ($vc -eq $ExpectedVersionCode -and $vn -eq $ExpectedVersionName) "versionCode=$vc versionName=$vn"

  # Signature fingerprint: pull the installed base.apk, parse with inspect_apk.py, compare to the fixed cert.
  $pmPath = (& $script:Adb -s $serial shell pm path $pkg 2>$null | Out-String).Trim() -replace '^package:', ''
  $pulled = Join-Path $script:LogDir "installed-apk-$ts.apk"
  & $script:Adb -s $serial pull $pmPath $pulled 2>$null | Out-Null
  $installed = Get-ApkManifestInfo $pulled
  $expectedCert = Get-ExpectedCertSha $Pkg
  $certOk = [bool]($expectedCert) -and ($installed.CertSha -ieq $expectedCert)
  FailFastCheck 'signature-fingerprint' $certOk "cert=$($installed.CertSha) expected=$expectedCert"
  $localHash = (Get-FileHash -Algorithm SHA256 $Apk).Hash.ToLower()
  $installedHash = (Get-FileHash -Algorithm SHA256 $pulled).Hash.ToLower()
  FailFastCheck 'installed-apk-sha256-equal' ($localHash -eq $installedHash) "local=$localHash installed=$installedHash"

  & $script:Adb -s $serial shell am force-stop $pkg 2>$null | Out-Null
  Start-Sleep -Seconds 2
  $cold = & $script:Adb -s $serial shell am start -W -n $act 2>&1 | Out-String
  AddCheck 'cold-start' (($cold -match 'Status: ok') -and ($cold -match 'COLD')) ($cold.Trim() -replace '\s+', ' ')
  Start-Sleep -Seconds 5

  $warm = & $script:Adb -s $serial shell am start -n $act 2>&1 | Out-String
  AddCheck 'warm-start' (($warm -match 'Starting: Intent') -and ($warm -notmatch 'Error type 3')) ($warm.Trim() -replace '\s+', ' ')
  Start-Sleep -Seconds 2

  $focus = & $script:Adb -s $serial shell "dumpsys window | grep mCurrentFocus" 2>$null | Out-String
  AddCheck 'foreground-activity' ($focus -match [regex]::Escape($Pkg)) ($focus.Trim() -replace '\s+', ' ')

  $psout = & $script:Adb -s $serial shell "ps -A | grep qinggu" 2>$null | Out-String
  AddCheck 'app-process' ($psout -match [regex]::Escape($Pkg)) ($psout.Trim() -replace '\s+', ' ')

  $ui = ''
  for ($k = 0; $k -lt 20; $k++) {
    & $script:Adb -s $serial shell "uiautomator dump /sdcard/ui-$ts.xml" 2>$null | Out-Null
    & $script:Adb -s $serial shell "cat /sdcard/ui-$ts.xml" 2>$null | Out-File -Encoding utf8 (Join-Path $script:LogDir "ui-$ts.xml")
    $ui = Get-Content (Join-Path $script:LogDir "ui-$ts.xml") -Raw -ErrorAction SilentlyContinue
    if ($ui -and $ui.Length -gt 5000) { break }
    Start-Sleep -Seconds 1
  }
  AddCheck 'webview-present' ($ui -match 'android\.webkit\.WebView') 'uiautomator dump'

  $t1 = [string]::Join('', [char[]]@(0x8F7B, 0x5495, 0x542C, 0x4E66))
  $t2 = [string]::Join('', [char[]]@(0x6211, 0x7684, 0x4E66, 0x67B6))
  AddCheck 'ui-business-text' (($ui -and $ui.Contains($t1)) -or ($ui -and $ui.Contains($t2))) ("contains title=$($ui.Contains($t1)) shelf=$($ui.Contains($t2))")
} catch {
  AddCheck 'exception' $false $_.Exception.Message
}

$result | ConvertTo-Json -Depth 5 | Out-File -Encoding utf8 (Join-Path $script:LogDir "smoke-$ts.json")
if ($result.failed) { exit 1 }
