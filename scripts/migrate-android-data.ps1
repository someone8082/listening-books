<#
.SYNOPSIS
  利用 Android 调试版（debuggable=true）的 `adb shell run-as` 安全备份与恢复轻咕听书本机数据。
  不会修改手机现有应用，所有备份产物仅写入本仓库被 .gitignore 排除的 tmp/backup/ 目录。

.EXAMPLE
  # 1) 检查已连设备、旧包签名与 run-as 可访问性（只读）
  .\scripts\migrate-android-data.ps1 -Action inspect -AdbPath "D:\platform-tools\adb.exe"

  # 2) 从旧版 cn.qinggu.tts 备份 WebView 数据（Local Storage 的 Key/设置 + IndexedDB 的书架/音色/角色）
  .\scripts\migrate-android-data.ps1 -Action backup -Package cn.qinggu.tts -AdbPath "D:\platform-tools\adb.exe"

  # 3) 恢复到目标调试包（可先恢复到旁装版 cn.qinggu.tts.preview 验证，确认无误后再迁移到固定签名 cn.qinggu.tts）
  .\scripts\migrate-android-data.ps1 -Action restore -Package cn.qinggu.tts.preview -BackupFile "tmp\backup\qinggu-data-xxxx.tar" -AdbPath "D:\platform-tools\adb.exe"
#>

[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('inspect', 'backup', 'restore')]
  [string]$Action,

  [string]$Package = 'cn.qinggu.tts',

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

  $item = Get-Item $outFile
  if ($item.Length -lt 1024) {
    throw "备份包异常过小（$($item.Length) 字节），请检查手机端是否已打开过应用并写入数据。"
  }
  $hash = (Get-FileHash $outFile -Algorithm SHA256).Hash.ToLower()
  Write-Host "备份成功：$outFile"
  Write-Host "大小：$($item.Length) 字节 | SHA-256：$hash"
  Write-Host "包含关键目录检查（请勿提交 tmp/backup/ 到 Git）："
  & tar -tf $outFile | Select-String -Pattern 'Local Storage|IndexedDB' | Select-Object -First 15
  exit 0
}

if ($Action -eq 'restore') {
  if (-not $BackupFile -or -not (Test-Path $BackupFile)) {
    throw "请通过 -BackupFile 指定有效的 .tar 备份文件路径。"
  }
  $resolved = (Resolve-Path $BackupFile).Path
  Write-Host "准备将 $resolved 恢复到 $Package ..."
  Write-Host "1. 停止目标应用 $Package ..."
  & $adb shell am force-stop $Package

  Write-Host "2. 验证目标包支持 run-as ..."
  & $adb shell run-as $Package id | Out-Null
  if ($LASTEXITCODE -ne 0) {
    throw "目标包 $Package 不支持 run-as（必须为 debuggable 构建）。"
  }

  $remoteTmp = "/data/local/tmp/qinggu-restore.tar"
  Write-Host "3. 推送备份包并写入目标私有目录..."
  & $adb push $resolved $remoteTmp
  if ($LASTEXITCODE -ne 0) { throw "adb push 失败" }

  try {
    & $adb shell "run-as $Package sh -c 'rm -rf app_webview/Default && mkdir -p app_webview && tar -xf $remoteTmp'"
    if ($LASTEXITCODE -ne 0) { throw "run-as 解包失败" }
  } finally {
    & $adb shell rm -f $remoteTmp
  }

  Write-Host "恢复完成！请在手机上打开 $Package 核对 API Key、音色库、书架与角色绑定。"
  exit 0
}
