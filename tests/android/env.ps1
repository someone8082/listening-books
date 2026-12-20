# QingGu TTS Android emulator acceptance env (dot-source).
# Usage: . "$PSScriptRoot\env.ps1"; Initialize-AndroidTestEnv
$script:AndroidTestRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$script:InspectApk = Join-Path $PSScriptRoot 'inspect_apk.py'
$script:PythonExe = (Get-Command python -ErrorAction SilentlyContinue | Select-Object -First 1).Source
if (-not $script:PythonExe) { throw 'python not found in PATH (project baseline: Python 3.9.7 + Pillow 8.4.0)' }

function Initialize-AndroidTestEnv {
  $root = $script:AndroidTestRoot
  $env:ANDROID_HOME = Join-Path $root 'tmp\android-sdk'
  $env:ANDROID_SDK_ROOT = $env:ANDROID_HOME
  $env:ANDROID_USER_HOME = Join-Path $root 'tmp\android-home'
  $env:ANDROID_EMULATOR_HOME = Join-Path $root 'tmp\android-home'
  $env:ANDROID_AVD_HOME = Join-Path $root 'tmp\android-avd'
  # Default TEMP is not writable for our child processes: redirect to project tmpdir (JNA/netsimd/adb need it)
  $env:TEMP = Join-Path $root 'tmp\tmpdir'
  $env:TMP = $env:TEMP
  $env:LOCALAPPDATA = $env:TEMP
  $script:Adb = Join-Path $env:ANDROID_HOME 'platform-tools\adb.exe'
  $script:Emulator = Join-Path $env:ANDROID_HOME 'emulator\emulator.exe'
  $script:AvdName = 'qinggu_api36'
  $script:LogDir = Join-Path $root 'logs\android-tests'
  foreach ($d in @($env:TEMP, $script:LogDir)) {
    if (-not (Test-Path $d)) { New-Item -ItemType Directory -Force -Path $d | Out-Null }
  }
}

# Per-AVD state file (so api36 and api37 can coexist without clobbering each other's state)
function Get-StateFile([string]$AvdName) { return (Join-Path $script:LogDir "emulator-state-$AvdName.json") }
function Read-EmulatorState([string]$AvdName) {
  $f = Get-StateFile $AvdName
  if (Test-Path $f) { try { return Get-Content $f -Raw | ConvertFrom-Json } catch { return $null } }
  return $null
}

# Return the serial (e.g. emulator-5554) whose AVD name matches $AvdName, or $null.
# Identity is verified with `adb -s <serial> shell getprop ro.boot.qemu.avd_name` (never assume first device).
function Get-AvdSerial([string]$AvdName) {
  $out = & $script:Adb devices 2>$null | Out-String
  foreach ($m in [regex]::Matches($out, '(emulator-\d+)\s+device')) {
    $serial = $m.Groups[1].Value
    $nameOut = (& $script:Adb -s $serial shell getprop ro.boot.qemu.avd_name 2>$null | Out-String).Trim()
    if ($nameOut -eq $AvdName) { return $serial }
  }
  return $null
}

function Require-AvdSerial([string]$AvdName) {
  $serial = Get-AvdSerial $AvdName
  if (-not $serial) { throw "no online emulator for AVD '$AvdName' (refusing to use any other device)" }
  return $serial
}

# Parse tmp/apk/inspect_apk.py output for an APK file -> @{ Pkg; VersionCode; VersionName; CertSha }
function Get-ApkManifestInfo([string]$ApkPath) {
  $tool = $script:InspectApk
  if (-not (Test-Path $tool)) { throw "missing inspect_apk.py in tests/android" }
  $o = (& python $tool $ApkPath 2>$null | Out-String)
  $info = @{
    Pkg = [regex]::Match($o, 'MANIFEST package:\s*(\S+)').Groups[1].Value.Trim()
    VersionCode = [regex]::Match($o, 'MANIFEST versionCode:\s*(\d+)').Groups[1].Value.Trim()
    VersionName = [regex]::Match($o, 'MANIFEST versionName:\s*(\S+)').Groups[1].Value.Trim()
    CertSha = [regex]::Match($o, 'SHA-256:\s*([0-9A-F:]+)').Groups[1].Value.Trim()
  }
  return $info
}

# Expected stable signing certificate fingerprint (same keystore as CI).
$script:ExpectedCertSha = 'FB:2A:E5:C5:67:0A:D4:50:22:D8:C1:09:DA:72:A2:E2:FC:7A:ED:06:EC:E8:25:9B:CD:CC:8F:30:97:14:00:D7'

function Get-ExpectedCertSha([string]$Pkg) {
  if ($Pkg -in @('cn.qinggu.tts.preview','cn.qinggu.tts.v2preview')) { return $script:ExpectedCertSha }
  if ($Pkg -eq 'cn.qinggu.tts.mocktest') { return $env:QINGGU_MOCKTEST_CERT_SHA }
  return $null
}
