# Install an APK on a specific (AVD-bound) emulator; expected version derived from the APK itself.
# Usage: powershell -File tests/android/install-apk.ps1 [-Avd qinggu_api36] [-Apk tmp/apk/app-preview.apk]
param([string]$Avd = 'qinggu_api36', [string]$Apk = '', [string]$Pkg = 'cn.qinggu.tts.preview', [string]$ExpectVersionCode = '', [string]$ExpectVersionName = '')
. "$PSScriptRoot\env.ps1"
Initialize-AndroidTestEnv

try {
  $serial = Require-AvdSerial $Avd
  if (-not $Apk) { $Apk = Join-Path $script:AndroidTestRoot 'tmp\apk\app-preview.apk' }
  if (-not (Test-Path $Apk)) { throw "APK not found: $Apk" }
  $info = Get-ApkManifestInfo $Apk
  if ($info.Pkg -ne $Pkg) { throw "APK package '$($info.Pkg)' != target -Pkg '$Pkg' (refuse to install/verify mismatch)" }
  if (@('cn.qinggu.tts.preview', 'cn.qinggu.tts.v2preview', 'cn.qinggu.tts.mocktest') -notcontains $Pkg) { throw "target package '$Pkg' not in test whitelist" }
  $expectedCert = Get-ExpectedCertSha $Pkg
  if (-not $expectedCert) { throw "no expected cert fingerprint for $Pkg (mocktest needs QINGGU_MOCKTEST_CERT_SHA)" }
  if ($info.CertSha -ine $expectedCert) { throw "APK cert $($info.CertSha) != expected $expectedCert" }
  if (-not $ExpectVersionCode) { $ExpectVersionCode = $info.VersionCode }
  if (-not $ExpectVersionName) { $ExpectVersionName = $info.VersionName }
  Write-Host "[install-apk] $Avd -> $serial ; $Apk (expect code=$ExpectVersionCode name=$ExpectVersionName)"
  & $script:Adb -s $serial install -r $Apk | Out-Host
  if ($LASTEXITCODE -ne 0) { throw "adb install failed (exit $LASTEXITCODE)" }
  $d = & $script:Adb -s $serial shell dumpsys package $Pkg 2>$null | Out-String
  $vc = [regex]::Match($d, 'versionCode=(\d+)').Groups[1].Value
  $vn = [regex]::Match($d, 'versionName=([^\s]+)').Groups[1].Value
  Write-Host "[install-apk] installed versionCode=$vc versionName=$vn on $serial"
  if ($vc -ne $ExpectVersionCode -or $vn -ne $ExpectVersionName) { throw "unexpected installed version: $vc / $vn" }
  exit 0
} catch {
  Write-Error "[install-apk] FAILED: $($_.Exception.Message)"
  exit 1
}
