# Start a qinggu AVD headless (api36 default / api37 compatibility).
# Usage: powershell -ExecutionPolicy Bypass -File tests/android/start-emulator.ps1 -Avd qinggu_api36 [-DisableSystemUi] [-TimeoutSec 300]
param(
  [string]$Avd = 'qinggu_api36',
  [switch]$DisableSystemUi,
  [int]$TimeoutSec = 300
)
. "$PSScriptRoot\env.ps1"
Initialize-AndroidTestEnv

try {
  $existing = Get-AvdSerial $Avd
  if ($existing) { Write-Host "[start-emulator] $Avd already online on $existing; skip"; exit 0 }

  if (-not (Test-Path $script:Emulator)) { throw "emulator.exe missing: $($script:Emulator)" }

  $ts = Get-Date -Format 'yyyyMMdd-HHmmss'
  $log = Join-Path $script:LogDir "emulator-$Avd-$ts.log"
  $eargs = @('-avd', $Avd, '-no-window', '-no-audio', '-no-boot-anim',
             '-gpu', 'swiftshader_indirect', '-screen', 'multi-touch', '-no-snapshot')
  Write-Host "[start-emulator] $($script:Emulator) $($eargs -join ' ')"
  # NOTE: Start-Process -RedirectStandardOutput throws on PS5 when NO_PROXY/no_proxy duplicate keys exist.
  # Plain Start-Process (no redirect) works.
  $proc = Start-Process -FilePath $script:Emulator -ArgumentList $eargs -PassThru -WindowStyle Hidden
  $emuPid = $proc.Id

  # Wait for this AVD's own serial (identity check via `adb -s X emu avd name`).
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  $serial = $null
  while ((Get-Date) -lt $deadline) {
    $serial = Get-AvdSerial $Avd
    if ($serial) { break }
    Start-Sleep -Seconds 3
  }
  if (-not $serial) { throw "timeout waiting for AVD '$Avd' serial ($TimeoutSec s)" }

  # Resolve the emulator.exe PID whose command line names this AVD.
  try {
    $procs = Get-CimInstance Win32_Process -Filter "Name='emulator.exe'" -ErrorAction SilentlyContinue |
      Where-Object { $_.CommandLine -and $_.CommandLine -match ('-avd\s+' + [regex]::Escape($Avd)) } |
      Select-Object -First 1
    if ($procs) { $emuPid = $procs.ProcessId }
  } catch { }

  # Wait boot_completed on that explicit serial only.
  $booted = $false
  while ((Get-Date) -lt $deadline) {
    $b = (& $script:Adb -s $serial shell getprop sys.boot_completed 2>$null | Out-String).Trim()
    if ($b -eq '1') { $booted = $true; break }
    Start-Sleep -Seconds 3
  }
  if (-not $booted) { throw "timeout waiting boot_completed for $serial ($TimeoutSec s)" }

  $sysUiDisabled = $false
  if ($Avd -eq 'qinggu_api37' -and $DisableSystemUi) {
    # API 37 upstream bug mitigation, explicit opt-in only.
    & $script:Adb -s $serial shell 'pm disable-user --user 0 com.android.systemui' | Out-Null
    & $script:Adb -s $serial shell 'am force-stop com.android.systemui' | Out-Null
    $sysUiDisabled = $true
    Write-Host '[start-emulator] SystemUI disabled (API37 mitigation, explicit)'
    Start-Sleep -Seconds 5
  }
  if ($Avd -eq 'qinggu_api37' -and -not $DisableSystemUi) {
    Write-Host '[start-emulator] WARN: API37 without -DisableSystemUi will hit the known surfaceflinger crash loop'
  }

  $state = [ordered]@{
    avd = $Avd; serial = $serial; emulatorPid = $emuPid
    systemUiDisabled = $sysUiDisabled; startedAt = (Get-Date -Format o); log = $log
  }
  $state | ConvertTo-Json | Out-File -Encoding utf8 $script:StateFile
  $ok = (& $script:Adb -s $serial shell 'service check activity' 2>$null | Out-String).Trim()
  Write-Host "[start-emulator] $Avd boot_completed=1 serial=$serial pid=$emuPid; $ok"
  exit 0
} catch {
  Write-Error "[start-emulator] FAILED: $($_.Exception.Message)"
  exit 1
}
