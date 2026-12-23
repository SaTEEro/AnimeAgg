using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace AnimeAgg.App
{
    internal sealed class UpdateInfo
    {
        public string Current { get; set; }
        public string Available { get; set; }
        public bool CanUpdate { get; set; }
        public string Reason { get; set; }

        /// <summary>"git" — обновление через git pull и пересборку, "release" — из GitHub Releases.</summary>
        public string Kind { get; set; } = "git";

        public string DownloadUrl { get; set; }
        public string AssetName { get; set; }
        public string Digest { get; set; }
    }

    /// <summary>
    /// Проверка обновлений в git-копии проекта и запуск внешнего скрипта,
    /// который после выхода приложения делает git pull, пересборку и перезапуск.
    /// </summary>
    internal static class GitUpdater
    {
        private const string ErrorMarkerName = "animeagg-update-error.txt";

        private static readonly Lazy<string> RepoRootLazy = new Lazy<string>(FindRepoRoot);
        private static readonly Lazy<string> GitPathLazy = new Lazy<string>(FindGit);

        public static string RepoRoot
        {
            get { return RepoRootLazy.Value; }
        }

        public static string GitPath
        {
            get { return GitPathLazy.Value; }
        }

        public static bool IsConfigured
        {
            get { return !string.IsNullOrEmpty(RepoRoot) && !string.IsNullOrEmpty(GitPath); }
        }

        private sealed class GitResult
        {
            public int ExitCode { get; set; }
            public string Output { get; set; }
        }

        public static async Task<UpdateInfo> CheckAsync(string current, CancellationToken ct)
        {
            var info = new UpdateInfo { Current = current };

            if (string.IsNullOrEmpty(RepoRoot))
            {
                info.Reason = "Приложение запущено не из git-копии проекта.";
                return info;
            }

            if (string.IsNullOrEmpty(GitPath))
            {
                info.Reason = "Не найден git. Установите Git for Windows.";
                return info;
            }

            try
            {
                var dirty = await RunGitAsync(
                    "status --porcelain --untracked-files=no",
                    10000,
                    ct).ConfigureAwait(false);

                if (dirty.ExitCode == 0 && dirty.Output.Trim().Length > 0)
                {
                    info.Reason = "В git-копии есть локальные изменения — обновление отключено.";
                    return info;
                }

                var fetch = await RunGitAsync(
                    "fetch --tags --prune --quiet",
                    45000,
                    ct).ConfigureAwait(false);

                if (fetch.ExitCode != 0)
                {
                    info.Reason = "Не удалось получить данные из GitHub.";
                    return info;
                }

                var remoteRef = await ResolveRemoteRefAsync(ct).ConfigureAwait(false);
                var remoteVersion = await ReadRemoteVersionAsync(remoteRef, ct).ConfigureAwait(false);

                if (string.IsNullOrEmpty(remoteVersion))
                {
                    info.Reason = "В удалённом репозитории не найдена версия.";
                    return info;
                }

                info.Available = remoteVersion;
                if (CompareVersions(remoteVersion, current) > 0)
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
                Debug.WriteLine("[update] " + ex.Message);
                info.Reason = "Ошибка проверки обновлений: " + ex.Message;
                return info;
            }
        }

        public static bool StartUpdate(out string error)
        {
            error = null;

            if (!IsConfigured)
            {
                error = string.IsNullOrEmpty(RepoRoot)
                    ? "Приложение запущено не из git-копии проекта."
                    : "Не найден git. Установите Git for Windows.";
                return false;
            }

            try
            {
                var exe = Process.GetCurrentProcess().MainModule.FileName;
                var scriptPath = Path.Combine(Path.GetTempPath(), "animeagg-update.ps1");
                // PowerShell 5.1 читает .ps1 без BOM как ANSI — с кириллицей в логах
                // скрипт иначе ломается на разборе.
                File.WriteAllText(scriptPath, UpdateScript, new UTF8Encoding(true));

                var arguments = string.Format(
                    "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File \"{0}\" -ProcessId {1} -Root \"{2}\" -Exe \"{3}\" -Git \"{4}\"",
                    scriptPath,
                    Process.GetCurrentProcess().Id,
                    RepoRoot,
                    exe,
                    GitPath);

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

        public static string TakeError()
        {
            try
            {
                var path = Path.Combine(Path.GetTempPath(), ErrorMarkerName);
                if (!File.Exists(path))
                {
                    return null;
                }

                var text = File.ReadAllText(path, Encoding.UTF8).Trim();
                File.Delete(path);
                return text;
            }
            catch
            {
                return null;
            }
        }

        private static async Task<string> ResolveRemoteRefAsync(CancellationToken ct)
        {
            var head = await RunGitAsync(
                "rev-parse --abbrev-ref origin/HEAD",
                10000,
                ct).ConfigureAwait(false);

            var name = head.ExitCode == 0 ? head.Output.Trim() : string.Empty;
            return name.StartsWith("origin/", StringComparison.OrdinalIgnoreCase)
                ? name
                : "origin/master";
        }

        private static async Task<string> ReadRemoteVersionAsync(string remoteRef, CancellationToken ct)
        {
            var show = await RunGitAsync(
                "show " + remoteRef + ":src/App/AppInfo.cs",
                15000,
                ct).ConfigureAwait(false);

            if (show.ExitCode == 0)
            {
                var match = Regex.Match(
                    show.Output,
                    @"Version\s*=\s*""(?<v>\d+\.\d+\.\d+)""");

                if (match.Success)
                {
                    return match.Groups["v"].Value;
                }
            }

            // Запасной вариант: последний тег vX.Y.Z.
            var tags = await RunGitAsync(
                "tag --list \"v*\" --sort=-v:refname",
                10000,
                ct).ConfigureAwait(false);

            if (tags.ExitCode == 0)
            {
                var first = tags.Output
                    .Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries)
                    .Select(line => line.Trim())
                    .FirstOrDefault(line => Regex.IsMatch(line, @"^v\d+\.\d+\.\d+$"));

                if (!string.IsNullOrEmpty(first))
                {
                    return first.Substring(1);
                }
            }

            return null;
        }

        private static async Task<GitResult> RunGitAsync(string arguments, int timeoutMs, CancellationToken ct)
        {
            using (var process = new Process())
            {
                process.StartInfo = new ProcessStartInfo(GitPath, arguments)
                {
                    WorkingDirectory = RepoRoot,
                    UseShellExecute = false,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    CreateNoWindow = true,
                    StandardOutputEncoding = Encoding.UTF8,
                    StandardErrorEncoding = Encoding.UTF8
                };

                process.Start();

                var stdout = process.StandardOutput.ReadToEndAsync();
                var stderr = process.StandardError.ReadToEndAsync();

                var exited = await Task
                    .Run(() => process.WaitForExit(timeoutMs), ct)
                    .ConfigureAwait(false);

                if (!exited)
                {
                    try
                    {
                        process.Kill();
                    }
                    catch
                    {
                        // процесс уже завершился
                    }

                    return new GitResult { ExitCode = -1, Output = "timeout" };
                }

                var output = string.Empty;
                try
                {
                    output = await stdout.ConfigureAwait(false);
                    output += "\n" + await stderr.ConfigureAwait(false);
                }
                catch
                {
                    // поток мог закрыться вместе с процессом
                }

                return new GitResult
                {
                    ExitCode = process.ExitCode,
                    Output = output
                };
            }
        }

        internal static int CompareVersions(string left, string right)
        {
            var a = ParseVersion(left);
            var b = ParseVersion(right);

            for (var i = 0; i < 3; i++)
            {
                var diff = a[i].CompareTo(b[i]);
                if (diff != 0)
                {
                    return diff;
                }
            }

            return 0;
        }

        private static int[] ParseVersion(string value)
        {
            var result = new int[3];
            var parts = (value ?? string.Empty).Trim().TrimStart('v', 'V').Split('.');
            for (var i = 0; i < result.Length && i < parts.Length; i++)
            {
                int.TryParse(parts[i], out result[i]);
            }

            return result;
        }

        private static string FindRepoRoot()
        {
            try
            {
                var dir = new DirectoryInfo(AppDomain.CurrentDomain.BaseDirectory);
                for (var i = 0; i < 5 && dir != null; i++)
                {
                    if (Directory.Exists(Path.Combine(dir.FullName, ".git")))
                    {
                        return dir.FullName;
                    }

                    dir = dir.Parent;
                }
            }
            catch
            {
                // не критично
            }

            return null;
        }

        private static string FindGit()
        {
            var candidates = new[]
            {
                @"C:\Program Files\Git\cmd\git.exe",
                @"C:\Program Files\Git\bin\git.exe",
                @"C:\Program Files (x86)\Git\cmd\git.exe",
                Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "Programs",
                    "Git",
                    "cmd",
                    "git.exe")
            };

            foreach (var candidate in candidates)
            {
                if (File.Exists(candidate))
                {
                    return candidate;
                }
            }

            var path = Environment.GetEnvironmentVariable("PATH") ?? string.Empty;
            foreach (var part in path.Split(';'))
            {
                try
                {
                    var candidate = Path.Combine(part.Trim(), "git.exe");
                    if (File.Exists(candidate))
                    {
                        return candidate;
                    }
                }
                catch
                {
                    // некорректный элемент PATH
                }
            }

            return null;
        }

        private const string UpdateScript =
@"param(
    [int]$ProcessId,
    [string]$Root,
    [string]$Exe,
    [string]$Git
)

$ErrorActionPreference = 'Stop'
$log = Join-Path $env:TEMP 'animeagg-update.log'
$errFile = Join-Path $env:TEMP 'animeagg-update-error.txt'

Remove-Item -LiteralPath $errFile -Force -ErrorAction SilentlyContinue

function Log([string]$message) {
    try {
        Add-Content -LiteralPath $log -Value ((Get-Date -Format 'HH:mm:ss') + ' ' + $message) -Encoding UTF8
    } catch {
    }
}

try {
    Log 'update: waiting for app exit'
    Wait-Process -Id $ProcessId -Timeout 90 -ErrorAction SilentlyContinue
    Set-Location -LiteralPath $Root

    if (-not (Test-Path -LiteralPath $Git)) {
        $Git = 'git'
    }

    Log 'update: git fetch'
    & $Git fetch --tags --prune 2>&1 | ForEach-Object { Log $_ }
    if ($LASTEXITCODE -ne 0) {
        throw ('git fetch: код ' + $LASTEXITCODE)
    }

    Log 'update: git pull'
    & $Git pull --ff-only 2>&1 | ForEach-Object { Log $_ }
    if ($LASTEXITCODE -ne 0) {
        throw ('git pull: код ' + $LASTEXITCODE + ' (возможно, есть локальные изменения)')
    }

    $backup = $Exe + '.bak'
    if (Test-Path -LiteralPath $Exe) {
        Copy-Item -LiteralPath $Exe -Destination $backup -Force
    }

    Log 'update: build'
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File (Join-Path $Root 'build.ps1') 2>&1 | ForEach-Object { Log $_ }
    if ($LASTEXITCODE -ne 0) {
        throw ('build.ps1: код ' + $LASTEXITCODE)
    }

    Remove-Item -LiteralPath $backup -Force -ErrorAction SilentlyContinue
    Log 'update: start'
    Start-Process -FilePath $Exe -WorkingDirectory (Split-Path -LiteralPath $Exe)
} catch {
    $message = $_.Exception.Message
    Log ('update error: ' + $message)
    try {
        Set-Content -LiteralPath $errFile -Value $message -Encoding UTF8
    } catch {
    }

    if (Test-Path -LiteralPath ($Exe + '.bak')) {
        Copy-Item -LiteralPath ($Exe + '.bak') -Destination $Exe -Force
        Remove-Item -LiteralPath ($Exe + '.bak') -Force -ErrorAction SilentlyContinue
    }

    if (Test-Path -LiteralPath $Exe) {
        Start-Process -FilePath $Exe -WorkingDirectory (Split-Path -LiteralPath $Exe)
    }
}
";
    }
}
