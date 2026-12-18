$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) { throw 'Не найден csc.exe (.NET Framework 4.x)' }
$out = Join-Path $here '..\assets\service'
New-Item -ItemType Directory -Force -Path $out | Out-Null
$exe = Join-Path $out 'hwvpn-service.exe'
& $csc /nologo /target:exe /platform:x64 /optimize+ "/out:$exe" "/r:System.ServiceProcess.dll" "/r:System.Core.dll" (Join-Path $here 'HwVpnService.cs')
if ($LASTEXITCODE -ne 0) { throw 'Сборка службы не удалась' }
"built $exe"
