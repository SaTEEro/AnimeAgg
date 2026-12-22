<#
    Сборка AnimeAgg без Visual Studio и .NET SDK.

    Компилятор берётся из lib\roslyn (пакет Microsoft.Net.Compilers 3.11),
    запасной вариант — csc.exe из .NET Framework 4.8 (только C# 5, не подойдёт).

    Использование:
        powershell -ExecutionPolicy Bypass -File .\build.ps1
        powershell -ExecutionPolicy Bypass -File .\build.ps1 -NoCopyWeb
#>
[CmdletBinding()]
param(
    [switch]$NoCopyWeb
)

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$src = Join-Path $root 'src'
$lib = Join-Path $root 'lib'
$web = Join-Path $root 'web'
$bin = Join-Path $root 'bin'

$cscCandidates = @(
    (Join-Path $lib 'roslyn\csc.exe'),
    (Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe')
)

$csc = $cscCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $csc) {
    throw 'Не найден csc.exe. Положите пакет Microsoft.Net.Compilers в lib\roslyn или установите .NET Framework 4.8.'
}

if (-not (Test-Path (Join-Path $lib 'Microsoft.Web.WebView2.Core.dll'))) {
    throw "Не найдены библиотеки WebView2 в $lib. Ожидаются Microsoft.Web.WebView2.Core.dll и Microsoft.Web.WebView2.WinForms.dll."
}

New-Item -ItemType Directory -Force -Path $bin | Out-Null

$sources = @(Get-ChildItem -Path $src -Recurse -Filter *.cs | ForEach-Object { $_.FullName })
if ($sources.Count -eq 0) {
    throw "В $src не найдено ни одного .cs файла."
}

$frameworkRefs = @(
    'System.dll',
    'System.Core.dll',
    'System.Windows.Forms.dll',
    'System.Drawing.dll',
    'System.Net.Http.dll',
    'System.Web.Extensions.dll'
)

$arguments = @(
    '/nologo',
    '/target:winexe',
    '/platform:x64',
    '/optimize+',
    '/langversion:7.3',
    '/codepage:65001',
    "/out:$(Join-Path $bin 'AnimeAgg.exe')"
)

foreach ($reference in $frameworkRefs) {
    $arguments += "/reference:$reference"
}

$arguments += "/reference:$(Join-Path $lib 'Microsoft.Web.WebView2.Core.dll')"
$arguments += "/reference:$(Join-Path $lib 'Microsoft.Web.WebView2.WinForms.dll')"

$iconPath = Join-Path $root 'assets\app.ico'
if (Test-Path $iconPath) {
    $arguments += "/win32icon:$iconPath"
}

$arguments += $sources

Write-Host "Компилятор: $csc" -ForegroundColor DarkGray
Write-Host 'Компиляция...' -ForegroundColor DarkGray
& $csc $arguments
if ($LASTEXITCODE -ne 0) {
    throw "Компиляция завершилась с ошибкой (код $LASTEXITCODE)."
}

Copy-Item (Join-Path $lib 'Microsoft.Web.WebView2.Core.dll') $bin -Force
Copy-Item (Join-Path $lib 'Microsoft.Web.WebView2.WinForms.dll') $bin -Force
Copy-Item (Join-Path $lib 'WebView2Loader.x64.dll') (Join-Path $bin 'WebView2Loader.dll') -Force

if (-not $NoCopyWeb) {
    $targetWeb = Join-Path $bin 'web'
    if (Test-Path $targetWeb) {
        Remove-Item $targetWeb -Recurse -Force
    }

    Copy-Item $web $targetWeb -Recurse -Force
}

$size = [math]::Round((Get-Item (Join-Path $bin 'AnimeAgg.exe')).Length / 1KB, 1)
Write-Host "Готово: $(Join-Path $bin 'AnimeAgg.exe') ($size КБ)" -ForegroundColor Green
