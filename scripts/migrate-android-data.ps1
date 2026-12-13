<#
.SYNOPSIS
  利用 Android 调试版（debuggable=true）的 `adb shell run-as` 安全备份、恢复与回滚轻咕听书本机数据。
  安全保障：
  - 备份校验：核对归档内必须同时包含 Local Storage 与 IndexedDB，缺关键目录即判定失败
  - 恢复强约束：必须显式传入 -Package（无默认值）；启动时先检测并自动修复上次中断的迁移（若 Default 缺失且 .restore_prev 存在，优先恢复旧目录，绝不先删 .restore_prev）
  - 保留旧副本：切换成功后保留 app_webview/.restore_prev，待手机端验收无误后再手动 -Action cleanup-prev；任一异常可 -Action rollback，回滚失败明确报错绝不静默吞错
  - 凭据警示：生成的 .tar 包含明文 Local Storage（可能含 API Key），仅保存在 gitignored 的 tmp/backup/，严禁外传或入库

.EXAMPLE
  # 1) 检查设备与目标包签名及 run-as 访问权限（只读）
  .\scripts\migrate-android-data.ps1 -Action inspect -Package cn.qinggu.tts -AdbPath "D:\platform-tools\adb.exe"

  # 2) 从旧版备份 WebView 数据到本机 tmp/backup/
  .\scripts\migrate-android-data.ps1 -Action backup -Package cn.qinggu.tts -AdbPath "D:\platform-tools\adb.exe"

  # 3) 首轮先恢复到独立旁装版 cn.qinggu.tts.preview 验证
  .\scripts\migrate-android-data.ps1 -Action restore -Package cn.qinggu.tts.preview -BackupFile "tmp\backup\qinggu-data-xxxx.tar" -AdbPath "D:\platform-tools\adb.exe"

  # 4) 如恢复后发现异常，立刻回滚旧副本；验收无误后清理旧副本
  .\scripts\migrate-android-data.ps1 -Action rollback -Package cn.qinggu.tts.preview -AdbPath "D:\platform-tools\adb.exe"
  .\scripts\migrate-android-data.ps1 -Action cleanup-prev -Package cn.qinggu.tts.preview -AdbPath "D:\platform-tools\adb.exe"

  # 5) 纯本机离线演练（在临时目录测试「两次改名间中断再重试」，不连手机）
  .\scripts\migrate-android-data.ps1 -Action self-test
#>

[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('inspect', 'backup', 'restore', 'rollback', 'cleanup-prev', 'self-test')]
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

# 生成运行在目标应用私有目录（或本机自测目录）中的防中断恢复脚本
function Build-SafeRestoreShellScript([string]$RemoteTarPath) {
  $tpl = @'
set -e
mkdir -p app_webview

# 0) 启动时先识别上次未完成的迁移：若 Default 缺失且 .restore_prev 存在，优先恢复旧目录
if [ ! -d "app_webview/Default" ] && [ -d "app_webview/.restore_prev" ]; then
  if ! mv app_webview/.restore_prev app_webview/Default; then
    echo "CRITICAL_PREFLIGHT_RECOVERY_FAILED: Default 缺失且无法从 .restore_prev 恢复" >&2
    exit 10
  fi
  echo "RECOVERED_INTERRUPTED_MIGRATION: 已从 .restore_prev 恢复原有 Default"
fi

# 0.5) 若 Default 与 .restore_prev 同时存在，说明上次恢复尚未验收处理：
# 严禁覆盖最初的回滚点，必须先由用户 rollback 或 cleanup-prev 后才允许下一次恢复
if [ -d "app_webview/Default" ] && [ -d "app_webview/.restore_prev" ]; then
  echo "RESTORE_BLOCKED_UNACCEPTED_PREV: 检测到上一次恢复保留的旧副本 app_webview/.restore_prev 尚未验收处理，已阻止本次恢复以免覆盖最初回滚点。请先运行 -Action rollback 回滚原数据，或验收确认无误后运行 -Action cleanup-prev 清理旧副本，再重新恢复。" >&2
  exit 11
fi

# 1) 仅清理临时解包区（绝不触碰 .restore_prev 或 Default）
rm -rf app_webview/.restore_stage
mkdir -p app_webview/.restore_stage
if ! tar -xf "__REMOTE__" -C app_webview/.restore_stage; then
  rm -rf app_webview/.restore_stage
  echo "RESTORE_EXTRACT_FAILED: 归档解包失败，原有数据未改动" >&2
  exit 2
fi
if [ ! -d "app_webview/.restore_stage/app_webview/Default/Local Storage" ] || [ ! -d "app_webview/.restore_stage/app_webview/Default/IndexedDB" ]; then
  rm -rf app_webview/.restore_stage
  echo "RESTORE_VERIFY_FAILED: 归档内缺少 Local Storage 或 IndexedDB，原有数据未改动" >&2
  exit 2
fi

# 2) 备份当前 Default 到 .restore_prev（步骤 0.5 已保证 .restore_prev 不存在，绝不覆盖最初回滚点）
if [ -d "app_webview/Default" ]; then
  mv app_webview/Default app_webview/.restore_prev
fi

# 3) 切入新目录；若失败执行严格回滚，回滚失败必须明确报错退出
if ! mv app_webview/.restore_stage/app_webview/Default app_webview/Default; then
  if [ -d "app_webview/.restore_prev" ]; then
    if mv app_webview/.restore_prev app_webview/Default; then
      rm -rf app_webview/.restore_stage
      echo "RESTORE_SWAP_FAILED_ROLLED_BACK_OK: 切换失败，已确认回滚原有 Default" >&2
      exit 3
    else
      echo "CRITICAL_ROLLBACK_FAILED: 切换与回滚均失败，原有数据仍在 app_webview/.restore_prev，请勿删除！" >&2
      exit 4
    fi
  fi
  echo "RESTORE_SWAP_FAILED_NO_PREV: 切换失败且无旧目录可回滚" >&2
  exit 5
fi

# 4) 仅清理临时解包区；保留本次旧副本 app_webview/.restore_prev 待用户验收后手动 cleanup-prev
rm -rf app_webview/.restore_stage
echo "RESTORE_OK_PREV_PRESERVED"
'@
  return ($tpl -replace '__REMOTE__', $RemoteTarPath -replace "`r`n", "`n")
}

# 生成严格回滚脚本（与 -Action rollback 和 self-test 共用同一份实现）
function Build-RollbackShellScript {
  return (@'
set -e
if [ ! -d "app_webview/.restore_prev" ]; then
  echo "NO_PREV_BACKUP: 未找到 app_webview/.restore_prev，无法回滚" >&2
  exit 2
fi
rm -rf app_webview/.rollback_failed_new
if [ -d "app_webview/Default" ]; then
  mv app_webview/Default app_webview/.rollback_failed_new
fi
if ! mv app_webview/.restore_prev app_webview/Default; then
  echo "CRITICAL_ROLLBACK_FAILED: 无法将 .restore_prev 移回 Default，请手动排查" >&2
  exit 4
fi
rm -rf app_webview/.rollback_failed_new
echo "ROLLBACK_OK"
'@ -replace "`r`n", "`n")
}

# 统一通过 stdin 把 POSIX 脚本送给 sh/bash，彻底避开 PowerShell 5.1 多行参数引号转义缺陷
function Invoke-ShellScript([string]$Executable, [string[]]$Arguments, [string]$ScriptText, [string]$WorkingDir = '') {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $Executable
  $psi.Arguments = ($Arguments -join ' ')
  if ($WorkingDir) { $psi.WorkingDirectory = $WorkingDir }
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.UseShellExecute = $false
  $proc = [System.Diagnostics.Process]::Start($psi)
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  $writer = New-Object System.IO.StreamWriter($proc.StandardInput.BaseStream, $utf8NoBom)
  $writer.Write($ScriptText)
  $writer.Flush()
  $writer.Close()
  $stdout = $proc.StandardOutput.ReadToEnd()
  $stderr = $proc.StandardError.ReadToEnd()
  $proc.WaitForExit()
  return [PSCustomObject]@{ ExitCode = $proc.ExitCode; Stdout = $stdout; Stderr = $stderr }
}

# 本机沙箱自测：在不连手机的情况下用测试目录模拟「两次改名间中断后重试」与「验收后清理」
if ($Action -eq 'self-test') {
  $gitBash = ''
  $gitCmd = Get-Command git -ErrorAction SilentlyContinue
  if ($gitCmd) {
    $gitRoot = Split-Path (Split-Path $gitCmd.Source -Parent) -Parent
    $candidate = Join-Path $gitRoot 'bin\bash.exe'
    if (Test-Path $candidate) { $gitBash = $candidate }
  }
  if (-not $gitBash) {
    $bashCmd = Get-Command bash -ErrorAction SilentlyContinue
    if ($bashCmd -and ($bashCmd.Source -notmatch 'System32\\bash\.exe$')) {
      $gitBash = $bashCmd.Source
    }
  }
  if (-not $gitBash) {
    throw "未找到 Git Bash，无法执行 POSIX 迁移脚本自测。"
  }
  $root = Join-Path (Get-Location) 'tmp\migrate-selftest'
  if (Test-Path $root) { Remove-Item -Recurse -Force $root }
  New-Item -ItemType Directory -Force -Path $root | Out-Null
  try {
    # 构造一份合法的新归档（带 >1KB 数据）
    $srcDir = Join-Path $root 'src'
    New-Item -ItemType Directory -Force -Path (Join-Path $srcDir 'app_webview\Default\Local Storage') | Out-Null
    New-Item -ItemType Directory -Force -Path (Join-Path $srcDir 'app_webview\Default\IndexedDB') | Out-Null
    ('NEW_SETTINGS_' + ('x' * 1200)) | Set-Content (Join-Path $srcDir 'app_webview\Default\Local Storage\marker.txt') -Encoding UTF8
    ('NEW_BOOKS_' + ('y' * 1200)) | Set-Content (Join-Path $srcDir 'app_webview\Default\IndexedDB\marker.txt') -Encoding UTF8
    $goodTar = Join-Path $root 'good.tar'
    & tar -cf $goodTar -C $srcDir app_webview/Default
    Assert-ValidBackupArchive $goodTar | Out-Null

    # 构造一份损坏的归档（非 tar）
    $badTar = Join-Path $root 'bad.tar'
    ('CORRUPT_' + ('z' * 1200)) | Set-Content $badTar -Encoding UTF8

    # 场景 1：模拟「上次迁移在两次 mv 之间被中断」—— Default 缺失，唯一旧数据在 .restore_prev！
    $work1 = Join-Path $root 'case_interrupted'
    New-Item -ItemType Directory -Force -Path (Join-Path $work1 'app_webview\.restore_prev\Local Storage') | Out-Null
    New-Item -ItemType Directory -Force -Path (Join-Path $work1 'app_webview\.restore_prev\IndexedDB') | Out-Null
    'UNIQUE_OLD_DATA' | Set-Content (Join-Path $work1 'app_webview\.restore_prev\Local Storage\old.txt') -Encoding UTF8

    # 1a) 先用损坏 tar 再次运行：应先恢复唯一旧数据到 Default，再在解包阶段失败，旧数据必须完好保留在 Default！
    $scriptBad = Build-SafeRestoreShellScript '../bad.tar'
    $res1a = Invoke-ShellScript $gitBash @('-s') $scriptBad $work1
    if ($res1a.ExitCode -ne 2) { throw "自测 1a 失败：期望退出码 2，实际 $($res1a.ExitCode) ($($res1a.Stdout) $($res1a.Stderr))" }
    $recoveredOld = Get-Content (Join-Path $work1 'app_webview\Default\Local Storage\old.txt') -Raw
    if ($recoveredOld.Trim() -ne 'UNIQUE_OLD_DATA') { throw "自测 1a 失败：唯一旧数据未被恢复保留！" }

    # 1b) 再次模拟中断态后用合法 tar 重试：应先恢复旧数据，再保留旧数据到 .restore_prev 并切入新数据
    Remove-Item -Recurse -Force (Join-Path $work1 'app_webview\.restore_prev') -ErrorAction SilentlyContinue
    Move-Item (Join-Path $work1 'app_webview\Default') (Join-Path $work1 'app_webview\.restore_prev')
    $scriptGood = Build-SafeRestoreShellScript '../good.tar'
    $res1b = Invoke-ShellScript $gitBash @('-s') $scriptGood $work1
    if ($res1b.ExitCode -ne 0) { throw "自测 1b 失败：期望退出码 0，实际 $($res1b.ExitCode) ($($res1b.Stdout) $($res1b.Stderr))" }
    $newMarker = Get-Content (Join-Path $work1 'app_webview\Default\Local Storage\marker.txt') -Raw
    $prevOld = Get-Content (Join-Path $work1 'app_webview\.restore_prev\Local Storage\old.txt') -Raw
    if (-not $newMarker.StartsWith('NEW_SETTINGS_')) { throw "自测 1b 失败：新数据未生效" }
    if ($prevOld.Trim() -ne 'UNIQUE_OLD_DATA') { throw "自测 1b 失败：旧副本未保留在 .restore_prev" }

    # 场景 2：连续恢复两次（验收前再次 restore），必须阻止覆盖最初回滚点 A，且 rollback 可找回最初的 A
    $srcDirC = Join-Path $root 'src_c'
    New-Item -ItemType Directory -Force -Path (Join-Path $srcDirC 'app_webview\Default\Local Storage') | Out-Null
    New-Item -ItemType Directory -Force -Path (Join-Path $srcDirC 'app_webview\Default\IndexedDB') | Out-Null
    ('THIRD_SETTINGS_' + ('c' * 1200)) | Set-Content (Join-Path $srcDirC 'app_webview\Default\Local Storage\marker.txt') -Encoding UTF8
    ('THIRD_BOOKS_' + ('d' * 1200)) | Set-Content (Join-Path $srcDirC 'app_webview\Default\IndexedDB\marker.txt') -Encoding UTF8
    $thirdTar = Join-Path $root 'third.tar'
    & tar -cf $thirdTar -C $srcDirC app_webview/Default
    Assert-ValidBackupArchive $thirdTar | Out-Null

    $work2 = Join-Path $root 'case_double_restore'
    New-Item -ItemType Directory -Force -Path (Join-Path $work2 'app_webview\Default\Local Storage') | Out-Null
    New-Item -ItemType Directory -Force -Path (Join-Path $work2 'app_webview\Default\IndexedDB') | Out-Null
    'ORIGINAL_DATA_A' | Set-Content (Join-Path $work2 'app_webview\Default\Local Storage\orig.txt') -Encoding UTF8

    # 2a) 第一次恢复 A -> B 成功，A 保留在 .restore_prev
    $res2a = Invoke-ShellScript $gitBash @('-s') (Build-SafeRestoreShellScript '../good.tar') $work2
    if ($res2a.ExitCode -ne 0) { throw "自测 2a 失败：期望退出码 0，实际 $($res2a.ExitCode) ($($res2a.Stderr))" }

    # 2b) 未执行 rollback/cleanup-prev 前再次恢复 B -> C，必须被拒绝（exit 11），绝不覆写最初的 A
    $res2b = Invoke-ShellScript $gitBash @('-s') (Build-SafeRestoreShellScript '../third.tar') $work2
    if ($res2b.ExitCode -ne 11) { throw "自测 2b 失败：期望退出码 11（阻止重复恢复），实际 $($res2b.ExitCode) ($($res2b.Stdout) $($res2b.Stderr))" }
    if ($res2b.Stderr -notmatch 'RESTORE_BLOCKED_UNACCEPTED_PREV') { throw "自测 2b 失败：缺少预期阻断提示：$($res2b.Stderr)" }
    $stillB = Get-Content (Join-Path $work2 'app_webview\Default\Local Storage\marker.txt') -Raw
    $stillA = Get-Content (Join-Path $work2 'app_webview\.restore_prev\Local Storage\orig.txt') -Raw
    if (-not $stillB.StartsWith('NEW_SETTINGS_')) { throw "自测 2b 失败：Default 数据 B 被意外改动" }
    if ($stillA.Trim() -ne 'ORIGINAL_DATA_A') { throw "自测 2b 失败：最初回滚点 A 被覆写或丢失！" }

    # 2c) 执行 rollback，必须找回最初的 A
    $res2c = Invoke-ShellScript $gitBash @('-s') (Build-RollbackShellScript) $work2
    if ($res2c.ExitCode -ne 0) { throw "自测 2c 失败：回滚失败 exit=$($res2c.ExitCode) ($($res2c.Stderr))" }
    $rolledBackA = Get-Content (Join-Path $work2 'app_webview\Default\Local Storage\orig.txt') -Raw
    if ($rolledBackA.Trim() -ne 'ORIGINAL_DATA_A') { throw "自测 2c 失败：回滚后未找回最初数据 A" }

    Write-Host "SELF_TEST_PASSED: 中断恢复、连续两次恢复保护最初回滚点 A 与严格回滚均通过。"
  } finally {
    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $root
  }
  exit 0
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
  & $adb shell run-as $Package ls -la app_webview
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
    Write-Host "4. 在目标私有目录执行防中断安全恢复（先检测未完成迁移，验收前保留旧副本）..."
    $restoreCmd = Build-SafeRestoreShellScript $remoteTmp
    $res = Invoke-ShellScript $adb @('shell', "run-as $Package sh") $restoreCmd
    if ($res.Stdout) { Write-Host $res.Stdout.TrimEnd() }
    if ($res.Stderr) { Write-Host $res.Stderr.TrimEnd() }
    if ($res.ExitCode -ne 0) {
      throw "安全恢复失败（exit=$($res.ExitCode)），请查看上方错误输出（旧数据保护在 app_webview/Default 或 app_webview/.restore_prev）。"
    }
  } finally {
    & $adb shell rm -f $remoteTmp
  }

  Write-Host "恢复完成！旧数据副本已保留在 app_webview/.restore_prev。"
  Write-Host "请立即打开 $Package 验收书架、音色库、角色绑定与设置："
  Write-Host "  - 若需回滚旧数据：.\scripts\migrate-android-data.ps1 -Action rollback -Package $Package"
  Write-Host "  - 验收无误后释放旧副本：.\scripts\migrate-android-data.ps1 -Action cleanup-prev -Package $Package"
  exit 0
}

if ($Action -eq 'rollback') {
  Write-Host "停止 $Package 并从 app_webview/.restore_prev 严格回滚..."
  & $adb shell am force-stop $Package
  $rollbackCmd = Build-RollbackShellScript
  $res = Invoke-ShellScript $adb @('shell', "run-as $Package sh") $rollbackCmd
  if ($res.Stdout) { Write-Host $res.Stdout.TrimEnd() }
  if ($res.Stderr) { Write-Host $res.Stderr.TrimEnd() }
  if ($res.ExitCode -ne 0) {
    throw "回滚失败（exit=$($res.ExitCode)），请检查上方报错！"
  }
  Write-Host "已确认回滚成功，原数据已恢复至 app_webview/Default。"
  exit 0
}

if ($Action -eq 'cleanup-prev') {
  Write-Host "核对 $Package 的当前数据完好后清理旧副本 app_webview/.restore_prev..."
  & $adb shell am force-stop $Package
  $cleanupCmd = @'
set -e
if [ ! -d "app_webview/Default/Local Storage" ] || [ ! -d "app_webview/Default/IndexedDB" ]; then
  echo "REFUSE_CLEANUP: 当前 app_webview/Default 不完整，拒绝删除 .restore_prev" >&2
  exit 2
fi
rm -rf app_webview/.restore_prev app_webview/.restore_stage
echo "CLEANUP_OK"
'@ -replace "`r`n", "`n"
  $res = Invoke-ShellScript $adb @('shell', "run-as $Package sh") $cleanupCmd
  if ($res.Stdout) { Write-Host $res.Stdout.TrimEnd() }
  if ($res.Stderr) { Write-Host $res.Stderr.TrimEnd() }
  if ($res.ExitCode -ne 0) {
    throw "清理被拒绝或失败（exit=$($res.ExitCode)）。"
  }
  Write-Host "旧副本已安全清理。"
  exit 0
}
