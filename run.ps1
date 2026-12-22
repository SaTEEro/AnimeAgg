<#
    Сборка (при необходимости) и запуск AnimeAgg.

    Использование:
        powershell -ExecutionPolicy Bypass -File .\run.ps1
        powershell -ExecutionPolicy Bypass -File .\run.ps1 -Rebuild
#>
[CmdletBinding()]
param(
    [switch]$Rebuild
)

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$exe = Join-Path $root 'bin\AnimeAgg.exe'

if ($Rebuild -or -not (Test-Path $exe)) {
    & (Join-Path $root 'build.ps1')
}

Start-Process -FilePath $exe -WorkingDirectory (Join-Path $root 'bin')
Write-Host 'AnimeAgg запущен.' -ForegroundColor Green
