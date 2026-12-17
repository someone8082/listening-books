# Start a qinggu AVD headless (api36 default / api37 compatibility).
# Usage: powershell -File tests/android/start-emulator.ps1 -Avd qinggu_api36 [-GpuMode swiftshader_indirect|auto|host] [-DisableSystemUi] [-TimeoutSec 300]
param([string]$Avd = 'qinggu_api36', [string]$GpuMode = 'swiftshader_indirect', [switch]$DisableSystemUi, [switch]$WritableSystem, [int]$TimeoutSec = 300)
. "$PSScriptRoot\env.ps1"
Initialize-AndroidTestEnv

function Test-AvdHealthy([string]$AvdName, [string]$serial) {
  $b = (& $script:Adb -s $serial shell getprop sys.boot_completed 2>$null | Out-String).Trim()
  $sdk = (& $script:Adb -s $serial shell getprop ro.build.version.sdk 2>$null | Out-String).Trim()
  $expectSdk = if ($AvdName -eq 'qinggu_api36') { '36' } elseif ($AvdName -eq 'qinggu_api37') { '37' } else { $sdk }
  $am = (& $script:Adb -s $serial shell 'service check activity' 2>$null | Out-String).Trim()
  $sysui = (& $script:Adb -s $serial shell 'pidof com.android.systemui' 2>$null | Out-String).Trim()
  $sysuiOk = ($AvdName -ne 'qinggu_api36') -or ($sysui -ne '')
  $ok = ($b -eq '1') -and ($sdk -eq $expectSdk) -and ($am -eq 'Service activity: found') -and $sysuiOk
  Write-Host "[start-emulator] health: boot=$b sdk=$sdk am='$am' sysuiPid='$sysui' ok=$ok"
  return $ok
}

try {
  $existing = Get-AvdSerial $Avd
  if ($existing) {
    if (Test-AvdHealthy $Avd $existing) { Write-Host "[start-emulator] $Avd already online and healthy on $existing; skip"; exit 0 }
    throw "AVD '$Avd' is online on $existing but unhealthy; run stop-emulator first"
  }

  if (-not (Test-Path $script:Emulator)) { throw "emulator.exe missing: $($script:Emulator)" }

  $ts = Get-Date -Format 'yyyyMMdd-HHmmss'
  $log = Join-Path $script:LogDir "emulator-$Avd-$ts.log"
  $stdoutLog = Join-Path $script:LogDir "emulator-$Avd-$ts.stdout.log"
  $stderrLog = Join-Path $script:LogDir "emulator-$Avd-$ts.stderr.log"
  $eargs = @('-avd', $Avd, '-no-window', '-no-audio', '-no-boot-anim',
             '-gpu', $GpuMode, '-screen', 'multi-touch', '-no-snapshot')
  if ($WritableSystem) { $eargs += '-writable-system' }
  Write-Host "[start-emulator] $($script:Emulator) $($eargs -join ' ') (gpu=$GpuMode)"
  # Bypass PS5 Start-Process duplicate NO_PROXY/no_proxy bug by launching via cmd.exe /s /c with outer quotes so stdout/stderr redirection works reliably.
  $quotedExe = '"' + $script:Emulator + '"'
  $quotedArgs = ($eargs | ForEach-Object { if ($_ -match '\s') { '"' + $_ + '"' } else { $_ } }) -join ' '
  $cmdLine = "/s /c `"$quotedExe $quotedArgs 1>`"$stdoutLog`" 2>`"$stderrLog`"`""
  $proc = Start-Process -FilePath 'cmd.exe' -ArgumentList $cmdLine -PassThru -WindowStyle Hidden
  $emuPid = $proc.Id

  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  $serial = $null
  while ((Get-Date) -lt $deadline) { $serial = Get-AvdSerial $Avd; if ($serial) { break }; Start-Sleep -Seconds 3 }
  if (-not $serial) { throw "timeout waiting for AVD '$Avd' serial ($TimeoutSec s)" }

  $booted = $false
  while ((Get-Date) -lt $deadline) {
    $b = (& $script:Adb -s $serial shell getprop sys.boot_completed 2>$null | Out-String).Trim()
    if ($b -eq '1') { $booted = $true; break }
    Start-Sleep -Seconds 3
  }
  if (-not $booted) { throw "timeout waiting boot_completed for $serial ($TimeoutSec s)" }

  $sysUiDisabled = $false
  if ($Avd -eq 'qinggu_api37' -and $DisableSystemUi) {
    & $script:Adb -s $serial shell 'pm disable-user --user 0 com.android.systemui' | Out-Null
    & $script:Adb -s $serial shell 'am force-stop com.android.systemui' | Out-Null
    $sysUiDisabled = $true
    Write-Host '[start-emulator] SystemUI disabled (API37 mitigation, explicit)'
    Start-Sleep -Seconds 5
  }
  if ($Avd -eq 'qinggu_api37' -and -not $DisableSystemUi) {
    Write-Host '[start-emulator] WARN: API37 without -DisableSystemUi will hit the known surfaceflinger crash loop'
  }

  # record this launch's identity: PER-PID records (pid, role, exePath, creationDate, parentPid)
  $procRecords = @()
  $emu = Get-CimInstance Win32_Process -Filter "ProcessId=$emuPid" -ErrorAction SilentlyContinue
  if ($emu) {
    $cd = $null
    try { $cd = if ($emu.CreationDate -is [datetime]) { $emu.CreationDate.ToString('o') } else { [Management.ManagementDateTimeConverter]::ToDateTime([string]$emu.CreationDate).ToString('o') } } catch { $cd = $null }
    if ($cd) { $procRecords += [ordered]@{ pid = $emuPid; role = 'emulator'; exePath = $emu.ExecutablePath; creationDate = $cd; parentPid = $emu.ParentProcessId } }
  }
  $qemuProcs = Get-CimInstance Win32_Process -Filter "Name='qemu-system-x86_64-headless.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and $_.CommandLine -match ('-avd\s+"?' + [regex]::Escape($Avd) + '(?:"|\s|$)') }
  $qemuPids = @()
  foreach ($qp in $qemuProcs) {
    $qcd = $null
    try { $qcd = if ($qp.CreationDate -is [datetime]) { $qp.CreationDate.ToString('o') } else { [Management.ManagementDateTimeConverter]::ToDateTime([string]$qp.CreationDate).ToString('o') } } catch { $qcd = $null }
    $qemuPids += $qp.ProcessId
    if ($qcd) { $procRecords += [ordered]@{ pid = $qp.ProcessId; role = 'qemu'; exePath = $qp.ExecutablePath; creationDate = $qcd; parentPid = $qp.ParentProcessId } }
  }
  $createdAt = if ($procRecords.Count -gt 0 -and $procRecords[0].creationDate) { $procRecords[0].creationDate } else { (Get-Date -Format o) }

  $state = [ordered]@{
    avd = $Avd; gpuMode = $GpuMode; serial = $serial; emulatorPid = $emuPid; qemuPids = @($qemuPids)
    exePath = $script:Emulator; createdAt = $createdAt
    processes = @($procRecords)
    systemUiDisabled = $sysUiDisabled; startedAt = (Get-Date -Format o); log = $log
    stdoutLog = $stdoutLog; stderrLog = $stderrLog
  }
  $state | ConvertTo-Json | Out-File -Encoding utf8 (Get-StateFile $Avd)
  $ok = (& $script:Adb -s $serial shell 'service check activity' 2>$null | Out-String).Trim()
  Write-Host "[start-emulator] $Avd boot_completed=1 serial=$serial pid=$emuPid qemu=$($qemuPids -join ',') ; $ok"
  exit 0
} catch {
  Write-Error "[start-emulator] FAILED: $($_.Exception.Message)"
  exit 1
}
