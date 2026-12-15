# Stop the qinggu_api37 emulator.
. "$PSScriptRoot\env.ps1"
Initialize-AndroidTestEnv

& $script:Adb emu kill 2>$null | Out-Null
Start-Sleep -Seconds 2
Get-Process | Where-Object { $_.Name -match '^(emulator|qemu-system)' } | Stop-Process -Force -ErrorAction SilentlyContinue
Write-Host '[stop-emulator] stopped'
