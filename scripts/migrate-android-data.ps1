<#
.SYNOPSIS
  利用 Android 调试版（debuggable=true）的 `adb shell run-as` 安全备份与恢复轻咕听书本机数据。
  安全保障：
  - 备份校验：核对归档内必须同时包含 Local Storage 与 IndexedDB，缺关键目录即判定失败
  - 恢复强约束：必须显式传入 -Package（无默认值，防误操作旧版）；先校验归档、在目标私有临时目录解包并核对，
    再保留原目录原子切换，任一步失败自动回滚
  - 凭据警示：生成的 .tar 包含明文 Local Storage（可能含 API Key），仅保存在 gitignored 的 tmp/backup/，严禁外传或入库

.EXAMPLE
  # 1) 检查设备与目标包签名及 run-as 访问权限（只读）
  .\scripts\migrate-android-data.ps1 -Action inspect -Package cn.qinggu.tts -AdbPath "D:\platform-tools\adb.exe"

  # 2) 从旧版备份 WebView 数据到本机 tmp/backup/
  .\scripts\migrate-android-data.ps1 -Action backup -Package cn.qinggu.tts -AdbPath "D:\platform-tools\adb.exe"

  # 3) 首轮先恢复到独立旁装版 cn.qinggu.tts.preview 验证，确认无误后再迁移正式包
  .\scripts\migrate-android-data.ps1 -Action restore -Package cn.qinggu.tts.preview -BackupFile "tmp\backup\qinggu-data-xxxx.tar" -AdbPath "D:\platform-tools\adb.exe"
#>

[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('inspect', 'backup', 'restore')]
  [string]$Action,

  [string]$Package = '',

  [string]$BackupFile = '',

  [string]$AdbPath = 'adb'
)

$ErrorActionPreference = 'Stop'

function Resolve-Adb {
  if ($AdbPath -ne 'adb') {
    if (-not (Test-Path $AdbPath)) {
      throw "指定的 adb 不存在：$AdbPath"
    }
    return (Resolve-Path $AdbPath).Path
  }
  $cmd = Get-Command adb -ErrorAction SilentlyContinue
  if (-not $cmd) {
    throw "PATH 中未找到 adb。请先确认平台工具路径，再通过 -AdbPath 传入 adb.exe 完整路径。"
  }
  return $cmd.Source
}

function Assert-ValidPackageName([string]$Pkg) {
  if ([string]::IsNullOrWhiteSpace($Pkg)) {
    throw "必须显式通过 -Package 指定目标包名（例如 cn.qinggu.tts.preview 或 cn.qinggu.tts），禁止隐式默认值。"
  }
  if ($Pkg -notmatch '^[a-zA-Z0-9_]+(\.[a-zA-Z0-9_]+)+$') {
    throw "非法的 Android 包名：$Pkg"
  }
}

function Assert-ValidBackupArchive([string]$TarPath) {
  if (-not (Test-Path $TarPath)) {
    throw "备份文件不存在：$TarPath"
  }
  $item = Get-Item $TarPath
  if ($item.Length -lt 1024) {
    throw "备份归档异常过小（$($item.Length) 字节），校验失败。"
  }
  $entries = & tar -tf $TarPath 2>&1
  if ($LASTEXITCODE -ne 0) {
    throw "归档损坏，tar 校验失败：$($entries -join ' ')"
  }
  $hasLocalStorage = $entries | Where-Object { $_ -match 'app_webview/Default/Local Storage' }
  $hasIndexedDb = $entries | Where-Object { $_ -match 'app_webview/Default/IndexedDB' }
  if (-not $hasLocalStorage -or -not $hasIndexedDb) {
    throw "归档缺少关键目录（需同时包含 app_webview/Default/Local Storage 与 app_webview/Default/IndexedDB），已中止。"
  }
  return $entries
}

Assert-ValidPackageName $Package
$adb = Resolve-Adb
Write-Host "使用 ADB: $adb"

$devices = & $adb devices
Write-Host ($devices -join "`n")
if (-not ($devices | Select-String -Pattern "`tdevice$")) {
  throw "未检测到已授权的 Android 设备。请连上数据线、开启 USB 调试并在手机端确认授权。"
}

if ($Action -eq 'inspect') {
  Write-Host "`n--- 检查包信息 ($Package) ---"
  $pkgInfo = & $adb shell dumpsys package $Package | Select-String -Pattern 'versionCode=|versionName=|pkgFlags=|signatures=|signingDetails' -Context 0,2
  if (-not $pkgInfo) {
    throw "手机上未安装 $Package"
  }
  $pkgInfo | ForEach-Object { Write-Host $_.Line }

  Write-Host "`n--- 检查调试数据目录 (run-as $Package) ---"
  & $adb shell run-as $Package ls -la app_webview/Default
  if ($LASTEXITCODE -ne 0) {
    throw "run-as $Package 失败：该应用可能非 debuggable 或设备限制了调试访问。"
  }
  Write-Host "`n检查通过：该应用支持 run-as 本地数据访问。"
  exit 0
}

if ($Action -eq 'backup') {
  $outDir = Join-Path (Get-Location) 'tmp\backup'
  New-Item -ItemType Directory -Force -Path $outDir | Out-Null
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $outFile = Join-Path $outDir "qinggu-data-$Package-$stamp.tar"

  Write-Host "正在停止 $Package 以保证 LevelDB / IndexedDB 快照一致性..."
  & $adb shell am force-stop $Package

  Write-Host "正在打包 app_webview/Default 到 $outFile ..."
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $adb
  $psi.Arguments = "exec-out `"run-as $Package tar -cf - app_webview/Default`""
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.UseShellExecute = $false
  $proc = [System.Diagnostics.Process]::Start($psi)
  $fs = [System.IO.File]::Create($outFile)
  try {
    $proc.StandardOutput.BaseStream.CopyTo($fs)
  } finally {
    $fs.Close()
  }
  $stderr = $proc.StandardError.ReadToEnd()
  $proc.WaitForExit()
  if ($proc.ExitCode -ne 0) {
    Remove-Item -Force -ErrorAction SilentlyContinue $outFile
    throw "备份失败 (exit=$($proc.ExitCode)): $stderr"
  }

  try {
    $entries = Assert-ValidBackupArchive $outFile
  } catch {
    Remove-Item -Force -ErrorAction SilentlyContinue $outFile
    throw
  }

  $item = Get-Item $outFile
  $hash = (Get-FileHash $outFile -Algorithm SHA256).Hash.ToLower()
  Write-Host "备份并校验通过：$outFile"
  Write-Host "大小：$($item.Length) 字节 | SHA-256：$hash"
  Write-Host "安全提示：该 .tar 包含本机明文设置与凭据，请仅在本机妥善保管，切勿分享或提交到 Git。"
  Write-Host "关键目录预览："
  $entries | Select-String -Pattern 'Local Storage|IndexedDB' | Select-Object -First 15 | ForEach-Object { Write-Host "  $_" }
  exit 0
}

if ($Action -eq 'restore') {
  if ([string]::IsNullOrWhiteSpace($BackupFile)) {
    throw "请通过 -BackupFile 指定有效的 .tar 备份文件路径。"
  }
  $resolved = (Resolve-Path $BackupFile).Path
  Write-Host "1. 本机校验归档完整性与关键目录..."
  Assert-ValidBackupArchive $resolved | Out-Null

  Write-Host "2. 停止目标应用 $Package 并验证 run-as..."
  & $adb shell am force-stop $Package
  & $adb shell run-as $Package id | Out-Null
  if ($LASTEXITCODE -ne 0) {
    throw "目标包 $Package 不支持 run-as（必须为已安装的 debuggable 构建）。"
  }

  $remoteTmp = "/data/local/tmp/qinggu-restore-$(Get-Date -Format 'yyyyMMddHHmmss').tar"
  Write-Host "3. 推送归档到设备临时路径并授予只读权限..."
  & $adb push $resolved $remoteTmp
  if ($LASTEXITCODE -ne 0) { throw "adb push 失败" }
  & $adb shell chmod 644 $remoteTmp

  try {
    Write-Host "4. 在目标私有临时目录解包、核对并安全切换（任一步失败自动回滚原目录）..."
    $restoreCmd = @'
set -e
mkdir -p app_webview
rm -rf app_webview/.restore_stage app_webview/.restore_prev
mkdir -p app_webview/.restore_stage
tar -xf "__REMOTE__" -C app_webview/.restore_stage
if [ ! -d "app_webview/.restore_stage/app_webview/Default/Local Storage" ] || [ ! -d "app_webview/.restore_stage/app_webview/Default/IndexedDB" ]; then
  rm -rf app_webview/.restore_stage
  echo "RESTORE_VERIFY_FAILED" >&2
  exit 2
fi
HAD_PREV=0
if [ -d "app_webview/Default" ]; then
  mv app_webview/Default app_webview/.restore_prev
  HAD_PREV=1
fi
if ! mv app_webview/.restore_stage/app_webview/Default app_webview/Default; then
  if [ "$HAD_PREV" = "1" ] && [ -d "app_webview/.restore_prev" ]; then
    mv app_webview/.restore_prev app_webview/Default || true
  fi
  rm -rf app_webview/.restore_stage
  echo "RESTORE_SWAP_FAILED_ROLLED_BACK" >&2
  exit 3
fi
rm -rf app_webview/.restore_stage app_webview/.restore_prev
'@ -replace '__REMOTE__', $remoteTmp -replace "`r`n", "`n"

    & $adb shell "run-as $Package sh -c '$restoreCmd'"
    if ($LASTEXITCODE -ne 0) {
      throw "安全恢复失败（exit=$LASTEXITCODE），原 app_webview/Default 数据已自动保留或回滚。"
    }
  } finally {
    & $adb shell rm -f $remoteTmp
  }

  Write-Host "恢复成功！请在手机上打开 $Package 核对书架、音色库、角色绑定与设置。"
  exit 0
}
