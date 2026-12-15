# Stop a qinggu AVD safely: only the device bound by AVD identity / its recorded PID.
# Usage: powershell -ExecutionPolicy Bypass -File tests/android/stop-emulator.ps1 [-Avd qinggu_api36]
param([string]$Avd = '')
. "$PSScriptRoot\env.ps1"
Initialize-AndroidTestEnv

$state = Read-EmulatorState
if (-not $Avd) { if ($state) { $Avd = $state.avd } else { $Avd = $script:AvdName } }

try {
  $serial = Get-AvdSerial $Avd
  if ($serial) { & $script:Adb -s $serial emu kill 2>$null | Out-Null; Write-Host "[stop-emulator] emu kill $serial" }
  Start-Sleep -Seconds 2

  # Only stop the PID recorded for this AVD, after verifying its command line names this AVD.
  if ($state -and $state.avd -eq $Avd -and $state.emulatorPid) {
    $p = Get-CimInstance Win32_Process -Filter "ProcessId=$($state.emulatorPid)" -ErrorAction SilentlyContinue
    if ($p -and $p.CommandLine -and ($p.CommandLine -match [regex]::Escape($Avd))) {
      Stop-Process -Id $state.emulatorPid -Force -ErrorAction SilentlyContinue
      Write-Host "[stop-emulator] stopped recorded emulator pid $($state.emulatorPid)"
    }
  }
  # qemu child: only processes whose command line contains this AVD name.
  Get-CimInstance Win32_Process -Filter "Name='qemu-system-x86_64-headless.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and $_.CommandLine -match [regex]::Escape($Avd) } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

  if (Test-Path $script:StateFile) { Remove-Item $script:StateFile -Force -ErrorAction SilentlyContinue }
  Write-Host "[stop-emulator] $Avd stopped"
  exit 0
} catch {
  Write-Error "[stop-emulator] FAILED: $($_.Exception.Message)"
  exit 1
}
