# Stop a qinggu AVD safely. Only target-serial adb emu kill, or verified recorded processes.
# Usage: powershell -ExecutionPolicy Bypass -File tests/android/stop-emulator.ps1 -Avd qinggu_api36
param([string]$Avd = '')
. "$PSScriptRoot\env.ps1"
Initialize-AndroidTestEnv

if (-not $Avd) { Write-Error '[stop-emulator] -Avd is required (e.g. qinggu_api36)'; exit 1 }

function Get-CimIsoDate($p) {
  if (-not $p -or -not $p.CreationDate) { return $null }
  try {
    if ($p.CreationDate -is [datetime]) { return $p.CreationDate.ToString('o') }
    return [Management.ManagementDateTimeConverter]::ToDateTime([string]$p.CreationDate).ToString('o')
  } catch { return $null }
}

try {
  $state = Read-EmulatorState $Avd
  $serial = Get-AvdSerial $Avd

  if ($serial) {
    & $script:Adb -s $serial emu kill 2>$null | Out-Null
    Write-Host "[stop-emulator] adb -s $serial emu kill"
  }

  $deadline = (Get-Date).AddSeconds(15)
  while ((Get-Date) -lt $deadline -and (Get-AvdSerial $Avd)) { Start-Sleep -Seconds 1 }

  # Some emulator builds ignore the console emu kill: ask the guest to power off (same serial only).
  $curSerial = Get-AvdSerial $Avd
  if ($curSerial -and $serial -and $curSerial -eq $serial) {
    & $script:Adb -s $serial shell reboot -p 2>$null | Out-Null
    $deadline2 = (Get-Date).AddSeconds(20)
    while ((Get-Date) -lt $deadline2 -and (Get-AvdSerial $Avd)) { Start-Sleep -Seconds 1 }
  }

  $anyRefused = $false
  if ($state -and $state.processes) {
    foreach ($rec in @($state.processes)) {
      if (-not $rec.pid -or -not $rec.creationDate -or -not $rec.exePath -or -not $rec.role) {
        Write-Host "[stop-emulator] REFUSE: incomplete identity record for pid $($rec.pid)"; $anyRefused = $true; continue
      }
      $p = Get-CimInstance Win32_Process -Filter "ProcessId=$([int]$rec.pid)" -ErrorAction SilentlyContinue
      if (-not $p) { continue }
      $cd = Get-CimIsoDate $p
      $sameTime = $cd -and ($cd -eq [string]$rec.creationDate)
      $sameExe = $p.ExecutablePath -and ($p.ExecutablePath -ieq [string]$rec.exePath)
      $sameCmd = $p.CommandLine -and ($p.CommandLine -match ('-avd\s+"?' + [regex]::Escape($Avd) + '(?:"|\s|$)'))
      $sameParent = ($null -ne $rec.parentPid) -and ([int]$p.ParentProcessId -eq [int]$rec.parentPid)
      $verified = [bool]($cd -and $sameTime -and $sameExe -and $sameCmd -and $sameParent)
      if ($verified) {
        Stop-Process -Id ([int]$rec.pid) -Force -ErrorAction SilentlyContinue
        Start-Sleep -Milliseconds 500
        if (Get-Process -Id ([int]$rec.pid) -ErrorAction SilentlyContinue) {
          Write-Host "[stop-emulator] WARN pid $($rec.pid) still present after Stop-Process"
        }
        Write-Host "[stop-emulator] stopped verified pid $($rec.pid) ($($p.Name))"
      } else {
        $anyRefused = $true
        Write-Host "[stop-emulator] REFUSE force-kill pid $($rec.pid): identity not verified (time=$sameTime exe=$sameExe cmd=$sameCmd parent=$sameParent)"
      }
    }
  } elseif ($state) {
    Write-Host '[stop-emulator] old state without per-PID identity: refusing any force-kill'
  }

  Start-Sleep -Seconds 2
  $still = Get-AvdSerial $Avd
  if ($still) { throw "target AVD '$Avd' still online on $still after stop" }
  if ($anyRefused) { Write-Host '[stop-emulator] identity REFUSE occurred: keeping state file for troubleshooting' }
  elseif (Test-Path (Get-StateFile $Avd)) { Remove-Item (Get-StateFile $Avd) -Force -ErrorAction SilentlyContinue }
  Write-Host "[stop-emulator] $Avd stopped and confirmed offline"
  exit 0
} catch {
  Write-Error "[stop-emulator] FAILED: $($_.Exception.Message)"
  exit 1
}
