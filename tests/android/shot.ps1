# Binary-safe screenshot: device-side screencap -> adb pull -> Pillow validation.
param([string]$Avd = 'qinggu_api36', [string]$Out = '', [string]$Name = '')
. "$PSScriptRoot\env.ps1"
Initialize-AndroidTestEnv

if (-not $Name) { $Name = "shot-" + (Get-Date -Format 'yyyyMMdd-HHmmss') }
if (-not $Out) { $Out = Join-Path $script:LogDir "screenshots\$Name.png" }
$serial = Require-AvdSerial $Avd
$remote = "/sdcard/$Name.png"
& $script:Adb -s $serial shell "screencap -p $remote" | Out-Null
& $script:Adb -s $serial pull $remote $Out 2>$null | Out-Null
$py = 'C:\Users\23029\.dsh\dsh-runtimes\dsh-next-primary-runtime\dependencies\python\python.exe'
$pout = & $py -c "from PIL import Image; im=Image.open(r'$Out'); im.verify(); print('png-ok', im.size)" 2>&1 | Out-String
if ($pout -notmatch 'png-ok') { Write-Error "[shot] invalid screenshot: $Out :: $pout"; exit 1 }

$bytes = [IO.File]::ReadAllBytes($Out); if ($bytes[0] -ne 0x89 -or $bytes[1] -ne 0x50) { Write-Error '[shot] bad PNG header'; exit 1 }
Write-Host "[shot] $Out ($((Get-Item $Out).Length) bytes)"

