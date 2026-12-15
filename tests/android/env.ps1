# QingGu TTS Android emulator acceptance env (dot-source).
# Usage: . "$PSScriptRoot\env.ps1"; Initialize-AndroidTestEnv
$script:AndroidTestRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path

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
  if (-not $env:JAVA_HOME) { $env:JAVA_HOME = 'E:\jdevelop\java' }
  $script:Adb = Join-Path $env:ANDROID_HOME 'platform-tools\adb.exe'
  $script:Emulator = Join-Path $env:ANDROID_HOME 'emulator\emulator.exe'
  $script:AvdName = 'qinggu_api36'
  $script:LogDir = Join-Path $root 'logs\android-tests'
  $script:StateFile = Join-Path $script:LogDir 'emulator-state.json'
  foreach ($d in @($env:TEMP, $script:LogDir)) {
    if (-not (Test-Path $d)) { New-Item -ItemType Directory -Force -Path $d | Out-Null }
  }
}

# Return the serial (e.g. emulator-5554) whose AVD name matches $AvdName, or $null.
# Identity is verified with `adb -s <serial> emu avd name` (never assume the first device).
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

function Read-EmulatorState {
  if (Test-Path $script:StateFile) {
    try { return Get-Content $script:StateFile -Raw | ConvertFrom-Json } catch { return $null }
  }
  return $null
}
