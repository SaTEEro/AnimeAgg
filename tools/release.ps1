param(
    [switch]$NoBuild,
    [switch]$NoPublish
)

$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$appInfo = Join-Path $root 'src\App\AppInfo.cs'
$versionMatch = [regex]::Match(
    (Get-Content $appInfo -Raw -Encoding UTF8),
    'Version\s*=\s*"([0-9]+\.[0-9]+\.[0-9]+)"')

if (-not $versionMatch.Success) {
    throw "Не удалось прочитать версию из $appInfo"
}

$version = $versionMatch.Groups[1].Value
$tag = "v$version"

if (-not $NoBuild) {
    Write-Host "Сборка $version..."
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'build.ps1')
    if ($LASTEXITCODE -ne 0) {
        throw "build.ps1 завершился с кодом $LASTEXITCODE"
    }
}

$dist = Join-Path $root 'dist'
$stage = Join-Path $dist "AnimeAgg-$version-win64"
$zip = Join-Path $dist "AnimeAgg-$version-win64.zip"

if (Test-Path $stage) {
    Remove-Item $stage -Recurse -Force
}

if (Test-Path $zip) {
    Remove-Item $zip -Force
}

New-Item -ItemType Directory -Path $stage -Force | Out-Null
Copy-Item -Path (Join-Path $root 'bin\*') -Destination $stage -Recurse -Force

[IO.File]::WriteAllText(
    (Join-Path $stage 'portable.txt'),
    'portable',
    (New-Object Text.UTF8Encoding($false)))

$readme = @"
AnimeAgg $version
=================

Агрегатор аниме: AnimeVost, DreamersCast и AnimeGO в одном окне.

Требования
----------
- Windows 10/11 x64
- .NET Framework 4.8 (входит в Windows 10 1903+ и Windows 11)
- Microsoft Edge WebView2 Runtime (обычно установлен вместе с Edge)

Запуск
------
Распакуйте архив в любую папку и запустите AnimeAgg.exe.

Данные приложения (настройки, кэш каталога и серий) хранятся в
%LOCALAPPDATA%\AnimeAgg и не входят в архив.

Обновления
----------
В шапке справа показывается версия. При запуске приложение проверяет
последний релиз на GitHub; если вышла новая версия, появляется кнопка
«Обновить» — она скачает новый архив и заменит файлы приложения.
Git для этого не нужен.

Репозиторий: https://github.com/SaTEEro/AnimeAgg
"@

[IO.File]::WriteAllText(
    (Join-Path $stage 'README.txt'),
    $readme,
    (New-Object Text.UTF8Encoding($true)))

Compress-Archive -Path (Join-Path $stage '*') -DestinationPath $zip -CompressionLevel Optimal

Write-Host "Архив: $zip"
Write-Host "Размер: $([math]::Round((Get-Item $zip).Length / 1KB, 1)) КБ"

if ($NoPublish) {
    return
}

$versionNotes = Join-Path $root "release-notes\v$version.md"
$notesPath = Join-Path $dist "notes-$version.md"

if (Test-Path $versionNotes) {
    $notes = [IO.File]::ReadAllText($versionNotes, [Text.Encoding]::UTF8)
    $notesPath = $versionNotes
} else {
    $notes = @"
AnimeAgg $version.

Переносимая сборка для Windows 10/11 x64.
Требования: .NET Framework 4.8, Microsoft Edge WebView2 Runtime.

Скачать: **AnimeAgg-$version-win64.zip** — распаковать и запустить `AnimeAgg.exe`.

В этой версии встроено автообновление: приложение проверяет последний релиз GitHub и по кнопке «Обновить» скачивает и устанавливает новый архив. Git не требуется.
"@

    [IO.File]::WriteAllText($notesPath, $notes, (New-Object Text.UTF8Encoding($true)))
}

$ErrorActionPreference = 'Continue'
& gh release view $tag 2>&1 | Out-Null
$exists = $LASTEXITCODE -eq 0
$ErrorActionPreference = 'Stop'

if ($exists) {
    Write-Host "Релиз $tag уже есть — обновляю архив и описание..."
    & gh release upload $tag $zip --clobber
    & gh release edit $tag --notes-file $notesPath
} else {
    Write-Host "Создаю релиз $tag..."
    & gh release create $tag $zip --title "AnimeAgg $version" --notes-file $notesPath --verify-tag --latest
}

if ($LASTEXITCODE -ne 0) {
    throw "Не удалось опубликовать релиз $tag (код $LASTEXITCODE)"
}

Write-Host "Готово: https://github.com/SaTEEro/AnimeAgg/releases/tag/$tag"
