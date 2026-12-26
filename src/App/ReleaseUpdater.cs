using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using AnimeAgg.Core.Net;
using AnimeAgg.Core.Providers;

namespace AnimeAgg.App
{
    /// <summary>
    /// Обновление переносимой сборки из GitHub Releases: без git и без пересборки.
    /// Проверяет последний релиз, скачивает win64-архив и заменяет файлы приложения.
    /// </summary>
    internal static class ReleaseUpdater
    {
        private const string ApiUrl =
            "https://api.github.com/repos/" + AppInfo.RepoOwner + "/" + AppInfo.RepoName + "/releases/latest";

        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };

        public static async Task<UpdateInfo> CheckAsync(string current, CancellationToken ct)
        {
            var info = new UpdateInfo { Current = current, Kind = "release" };

            try
            {
                var json = await Http.GetStringAsync(ApiUrl, null, null, ct).ConfigureAwait(false);
                var root = Json.Deserialize<Dictionary<string, object>>(json);
                if (root == null)
                {
                    info.Reason = "GitHub вернул пустой ответ.";
                    return info;
                }

                var tag = JsonUtil.GetString(root, "tag_name").Trim().TrimStart('v', 'V');
                if (string.IsNullOrEmpty(tag))
                {
                    info.Reason = "В последнем релизе не указана версия.";
                    return info;
                }

                var assets = JsonUtil.GetList(root, "assets");
                var asset = assets.FirstOrDefault(a =>
                                Regex.IsMatch(
                                    JsonUtil.GetString(a, "name"),
                                    @"^AnimeAgg-.*-win64\.zip$",
                                    RegexOptions.IgnoreCase))
                            ?? assets.FirstOrDefault(a =>
                                JsonUtil.GetString(a, "name").EndsWith(".zip", StringComparison.OrdinalIgnoreCase));

                if (asset == null)
                {
                    info.Reason = "В последнем релизе нет zip-архива приложения.";
                    return info;
                }

                info.Available = tag;
                info.DownloadUrl = JsonUtil.GetString(asset, "browser_download_url");
                info.AssetName = JsonUtil.GetString(asset, "name");
                info.Digest = JsonUtil.GetString(asset, "digest");

                if (GitUpdater.CompareVersions(tag, current) > 0)
                {
                    info.CanUpdate = true;
                }
                else
                {
                    info.Reason = "Установлена последняя версия.";
                }

                return info;
            }
            catch (OperationCanceledException)
            {
                throw;
            }
            catch (Exception ex)
            {
                Debug.WriteLine("[release-update] " + ex.Message);
                info.Reason = "Не удалось проверить релизы GitHub: " + ex.Message;
                return info;
            }
        }

        /// <summary>Текст релиза с GitHub — показывается после обновления.</summary>
        public static async Task<string> GetNotesAsync(string version, CancellationToken ct)
        {
            if (string.IsNullOrWhiteSpace(version))
            {
                return null;
            }

            try
            {
                var url = "https://api.github.com/repos/" + AppInfo.RepoOwner + "/" +
                          AppInfo.RepoName + "/releases/tags/v" + Uri.EscapeDataString(version.Trim());
                var json = await Http.GetStringAsync(url, null, null, ct).ConfigureAwait(false);
                var root = Json.Deserialize<Dictionary<string, object>>(json);
                return root == null ? null : JsonUtil.GetString(root, "body");
            }
            catch (OperationCanceledException)
            {
                throw;
            }
            catch (Exception ex)
            {
                Debug.WriteLine("[release-notes] " + ex.Message);
                return null;
            }
        }

        public static async Task<string> DownloadAsync(UpdateInfo info, CancellationToken ct)
        {
            if (info == null || string.IsNullOrWhiteSpace(info.DownloadUrl))
            {
                return null;
            }

            using (var request = new HttpRequestMessage(HttpMethod.Get, info.DownloadUrl))
            using (var response = await Http.SendAsync(request, ct).ConfigureAwait(false))
            {
                response.EnsureSuccessStatusCode();
                var bytes = await response.Content.ReadAsByteArrayAsync().ConfigureAwait(false);

                if (bytes.Length == 0 || bytes.Length > 30 * 1024 * 1024)
                {
                    throw new InvalidOperationException("Получен архив обновления недопустимого размера.");
                }

                if (!string.IsNullOrWhiteSpace(info.Digest) &&
                    info.Digest.StartsWith("sha256:", StringComparison.OrdinalIgnoreCase))
                {
                    using (var sha = SHA256.Create())
                    {
                        var hash = BitConverter
                            .ToString(sha.ComputeHash(bytes))
                            .Replace("-", string.Empty)
                            .ToLowerInvariant();

                        if (!string.Equals(hash, info.Digest.Substring(7), StringComparison.OrdinalIgnoreCase))
                        {
                            throw new InvalidOperationException("Контрольная сумма обновления не совпала.");
                        }
                    }
                }

                var path = Path.Combine(Path.GetTempPath(), "animeagg-update.zip");
                File.WriteAllBytes(path, bytes);
                return path;
            }
        }

        public static bool StartInstall(string zipPath, out string error)
        {
            error = null;

            try
            {
                if (string.IsNullOrWhiteSpace(zipPath) || !File.Exists(zipPath))
                {
                    error = "Архив обновления не найден.";
                    return false;
                }

                var exe = Process.GetCurrentProcess().MainModule.FileName;
                var appDir = Path.GetDirectoryName(exe);
                if (string.IsNullOrEmpty(appDir))
                {
                    error = "Не удалось определить папку приложения.";
                    return false;
                }

                var scriptPath = Path.Combine(Path.GetTempPath(), "animeagg-release-update.ps1");
                File.WriteAllText(scriptPath, InstallScript, new UTF8Encoding(true));

                var arguments = string.Format(
                    "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File \"{0}\" -ProcessId {1} -AppDir \"{2}\" -Zip \"{3}\" -Exe \"{4}\"",
                    scriptPath,
                    Process.GetCurrentProcess().Id,
                    appDir,
                    zipPath,
                    exe);

                var start = new ProcessStartInfo("powershell.exe", arguments)
                {
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    WindowStyle = ProcessWindowStyle.Hidden
                };

                Process.Start(start);
                return true;
            }
            catch (Exception ex)
            {
                error = "Не удалось запустить обновление: " + ex.Message;
                return false;
            }
        }

        private const string InstallScript =
@"param(
    [int]$ProcessId,
    [string]$AppDir,
    [string]$Zip,
    [string]$Exe
)

$ErrorActionPreference = 'Stop'
$log = Join-Path $env:TEMP 'animeagg-update.log'
$errFile = Join-Path $env:TEMP 'animeagg-update-error.txt'
$extract = Join-Path $env:TEMP 'animeagg-update-extract'
$backup = Join-Path $env:TEMP 'animeagg-update-backup'

Remove-Item -LiteralPath $errFile -Force -ErrorAction SilentlyContinue

function Log([string]$message) {
    try {
        Add-Content -LiteralPath $log -Value ((Get-Date -Format 'HH:mm:ss') + ' ' + $message) -Encoding UTF8
    } catch {
    }
}

try {
    Log 'release: waiting for app exit'
    Wait-Process -Id $ProcessId -Timeout 90 -ErrorAction SilentlyContinue

    if (Test-Path -LiteralPath $extract) {
        Remove-Item -LiteralPath $extract -Recurse -Force
    }

    if (Test-Path -LiteralPath $backup) {
        Remove-Item -LiteralPath $backup -Recurse -Force
    }

    New-Item -ItemType Directory -Path $extract | Out-Null
    New-Item -ItemType Directory -Path $backup | Out-Null

    Log 'release: extract'
    Expand-Archive -LiteralPath $Zip -DestinationPath $extract -Force

    $source = $extract
    if (-not (Test-Path -LiteralPath (Join-Path $source 'AnimeAgg.exe'))) {
        $child = Get-ChildItem -LiteralPath $extract -Directory | Where-Object {
            Test-Path -LiteralPath (Join-Path $_.FullName 'AnimeAgg.exe')
        } | Select-Object -First 1

        if ($child) {
            $source = $child.FullName
        }
    }

    if (-not (Test-Path -LiteralPath (Join-Path $source 'AnimeAgg.exe'))) {
        throw 'в архиве обновления нет AnimeAgg.exe'
    }

    Log 'release: backup'
    Copy-Item -Path (Join-Path $AppDir '*') -Destination $backup -Recurse -Force

    Log 'release: copy'
    if (Test-Path -LiteralPath (Join-Path $AppDir 'web')) {
        Remove-Item -LiteralPath (Join-Path $AppDir 'web') -Recurse -Force
    }

    Copy-Item -Path (Join-Path $source '*') -Destination $AppDir -Recurse -Force

    Log 'release: start'
    Start-Process -FilePath $Exe -WorkingDirectory $AppDir
} catch {
    $message = $_.Exception.Message
    Log ('release error: ' + $message)

    try {
        Set-Content -LiteralPath $errFile -Value $message -Encoding UTF8
    } catch {
    }

    if (Test-Path -LiteralPath $backup) {
        Get-ChildItem -LiteralPath $AppDir -Force | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
        Copy-Item -Path (Join-Path $backup '*') -Destination $AppDir -Recurse -Force -ErrorAction SilentlyContinue
    }

    if (Test-Path -LiteralPath $Exe) {
        Start-Process -FilePath $Exe -WorkingDirectory $AppDir
    }
}
";
    }
}
