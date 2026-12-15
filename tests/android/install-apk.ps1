# Install latest app-preview.apk (tmp/apk/app-preview.apk) and print version.
param([string]$Apk = '')
. "$PSScriptRoot\env.ps1"
Initialize-AndroidTestEnv

if (-not $Apk) { $Apk = Join-Path $script:AndroidTestRoot 'tmp\apk\app-preview.apk' }
if (-not (Test-Path $Apk)) { throw "APK not found: $Apk" }

Write-Host "[install-apk] $Apk"
& $script:Adb install -r $Apk
if ($LASTEXITCODE -ne 0) { throw "adb install failed (exit $LASTEXITCODE)" }

$pkg = 'cn.qinggu.tts.preview'
& $script:Adb shell dumpsys package $pkg 2>$null | Select-String -Pattern 'versionName|versionCode' | Select-Object -First 2 | ForEach-Object { $_.Line.Trim() }
