<#
    Диагностика без открытия окна:
    проверяет загрузку каталога, разбор плеера и получение видеопотока.

    Использование:
        powershell -ExecutionPolicy Bypass -File .\selftest.ps1
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$exe = Join-Path $root 'bin\AnimeAgg.exe'

& (Join-Path $root 'build.ps1') | Out-Null

$report = Join-Path $env:TEMP 'animeagg-selftest.txt'
if (Test-Path $report) {
    Remove-Item $report -Force
}

# WinExe нельзя дождаться обычным вызовом — используем Start-Process -Wait.
$process = Start-Process -FilePath $exe -ArgumentList @('--selftest', $report) -Wait -PassThru -WindowStyle Hidden

if (Test-Path $report) {
    Get-Content $report -Encoding UTF8
} else {
    Write-Host 'Отчёт не создан.' -ForegroundColor Red
}

exit $process.ExitCode
