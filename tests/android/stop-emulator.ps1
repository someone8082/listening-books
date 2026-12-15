# Stop a qinggu AVD safely. Only target-serial adb emu kill, or verified recorded processes.
# Usage: powershell -ExecutionPolicy Bypass -File tests/android/stop-emulator.ps1 -Avd qinggu_api36
param([string]$Avd = '')
. "$PSScriptRoot\env.ps1"
Initialize-AndroidTestEnv

if (-not $Avd) { Write-Error '[stop-emulator] -Avd is required (e.g. qinggu_api36)'; exit 1 }

try {
  $state = Read-EmulatorState $Avd
  $serial = Get-AvdSerial $Avd

  # Preferred: ask the emulator console of the explicit serial to quit.
  if ($serial) {
    & $script:Adb -s $serial emu kill 2>$null | Out-Null
    Write-Host "[stop-emulator] adb -s $serial emu kill"
  }

  # Wait for the target serial to disappear (do not touch other devices).
  $deadline = (Get-Date).AddSeconds(15)
  while ((Get-Date) -lt $deadline -and (Get-AvdSerial $Avd)) { Start-Sleep -Seconds 1 }

  # Fallback: only processes recorded in this AVD's state, after identity re-verification.
  if ($state) {
    $pids = @()
    if ($state.emulatorPid) { $pids += [int]$state.emulatorPid }
    if ($state.qemuPids) { $pids += @($state.qemuPids | ForEach-Object { [int]$_ }) }
    foreach ($pid2 in $pids) {
      $p = Get-CimInstance Win32_Process -Filter "ProcessId=$pid2" -ErrorAction SilentlyContinue
      if (-not $p) { continue }
      $verified = $false
      $cmdOk = $p.CommandLine -and ($p.CommandLine -match ('-avd\s+"?' + [regex]::Escape($Avd) + '(?:"|\s|$)'))
      $exeOk = $p.ExecutablePath -and ($p.ExecutablePath -ieq $state.exePath -or ($p.ExecutablePath -match 'qemu-system-x86_64-headless\.exe$'))
      $timeOk = $true
      try {
        if ($state.createdAt -and $p.CreationDate) {
          $cd = [Management.ManagementDateTimeConverter]::ToDateTime($p.CreationDate).ToString('s')
          $sc = ([datetime]$state.createdAt).ToString('s')
          $timeOk = ($cd -eq $sc)
        }
      } catch { }
      $verified = [bool]($cmdOk -and $exeOk -and $timeOk)
      if ($verified) {
        Stop-Process -Id $pid2 -Force -ErrorAction SilentlyContinue
        Write-Host "[stop-emulator] stopped verified pid $pid2 ($($p.Name))"
      } else {
        Write-Host "[stop-emulator] REFUSE force-kill pid $pid2 ($($p.Name)): identity not verified"
      }
    }
  }

  Start-Sleep -Seconds 2
  $still = Get-AvdSerial $Avd
  if ($still) { throw "target AVD '$Avd' still online on $still after stop" }
  if (Test-Path (Get-StateFile $Avd)) { Remove-Item (Get-StateFile $Avd) -Force -ErrorAction SilentlyContinue }
  Write-Host "[stop-emulator] $Avd stopped and confirmed offline"
  exit 0
} catch {
  Write-Error "[stop-emulator] FAILED: $($_.Exception.Message)"
  exit 1
}
