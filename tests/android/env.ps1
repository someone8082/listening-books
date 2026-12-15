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
  $script:Adb = Join-Path $env:ANDROID_HOME 'platform-tools\adb.exe'
  $script:Emulator = Join-Path $env:ANDROID_HOME 'emulator\emulator.exe'
  $script:AvdName = 'qinggu_api37'
  $script:LogDir = Join-Path $root 'logs\android-tests'
  foreach ($d in @($env:TEMP, $script:LogDir)) {
    if (-not (Test-Path $d)) { New-Item -ItemType Directory -Force -Path $d | Out-Null }
  }
}

function Get-AdbOutput([string[]]$AdbArgs) {
  & $script:Adb @AdbArgs 2>$null | Out-String
}
