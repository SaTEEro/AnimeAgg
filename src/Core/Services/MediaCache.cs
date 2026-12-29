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
using AnimeAgg.Core.Net;

namespace AnimeAgg.Core.Services
{
    /// <summary>
    /// Локальный кэш серий: серия докачивается в %LOCALAPPDATA%\AnimeAgg\media
    /// и играет с диска.
    /// Поддерживает цельный MP4 (AnimeVost) и HLS (DreamersCast) — во втором
    /// случае скачиваются все сегменты выбранного качества и плейлисты
    /// переписываются на локальные файлы.
    /// </summary>
    public sealed class MediaCache
    {
        private readonly object _sync = new object();
        private readonly object _ownersFileSync = new object();
        private readonly Dictionary<string, CancellationTokenSource> _downloads =
            new Dictionary<string, CancellationTokenSource>(StringComparer.Ordinal);
        private readonly Dictionary<string, string> _ready =
            new Dictionary<string, string>(StringComparer.Ordinal);
        private readonly Dictionary<string, string> _owners =
            new Dictionary<string, string>(StringComparer.Ordinal);

        private readonly string _ownersPath;

        // Готовые серии не удаляем при выходе и держим разумный лимит на диске.
        private const long MaxCacheBytes = 10L * 1024 * 1024 * 1024;
        private const int MaxCacheItems = 15;

        public MediaCache()
        {
            Directory = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "AnimeAgg",
                "media");
            System.IO.Directory.CreateDirectory(Directory);
            _ownersPath = Path.Combine(Directory, "owners.tsv");

            LoadOwners();

            // После аварийного закрытия удаляем только недокачанные файлы,
            // готовые серии оставляем для офлайн-просмотра.
            CleanupIncomplete();
            PruneOwners();
        }

        public string Directory { get; private set; }

        public event Action<string, long, long> Progress;
        public event Action<string, string> Ready;
        public event Action<string, string> Failed;

        /// <summary>Серии ещё нет в локальном кэше (стартует загрузка).</summary>
        public event Action<string> Absent;

        /// <summary>
        /// Проверяет готовую серию на диске, не запуская загрузку.
        /// Нужно, чтобы после перезапуска плеер сразу брал локальную копию.
        /// </summary>
        public bool TryGet(string id, int level, out string relative)
        {
            relative = level >= 0 ? Hash(id) + "/master.m3u8" : Hash(id) + ".mp4";

            lock (_sync)
            {
                if (_ready.TryGetValue(id, out var cached) && Exists(cached))
                {
                    relative = cached;
                    return true;
                }

                if (Exists(relative))
                {
                    _ready[id] = relative;
                    return true;
                }
            }

            relative = null;
            return false;
        }

        /// <summary>
        /// Привязывает серию к тайтлу (вкладке), чтобы при её закрытии
        /// можно было удалить все скачанные серии этого тайтла.
        /// </summary>
        public void AssignOwner(string id, string owner)
        {
            if (string.IsNullOrWhiteSpace(id) || string.IsNullOrWhiteSpace(owner))
            {
                return;
            }

            var normalized = owner.Trim();
            var changed = false;

            lock (_sync)
            {
                if (!_owners.TryGetValue(id, out var existing) ||
                    !string.Equals(existing, normalized, StringComparison.Ordinal))
                {
                    _owners[id] = normalized;
                    changed = true;
                }
            }

            if (changed)
            {
                SaveOwners();
            }
        }

        /// <summary>
        /// Удаляет из кэша все серии указанного тайтла (например, при
        /// закрытии его вкладки).
        /// </summary>
        public void ClearTitle(string owner)
        {
            if (string.IsNullOrWhiteSpace(owner))
            {
                return;
            }

            var normalized = owner.Trim();
            List<string> ids;

            lock (_sync)
            {
                ids = _owners
                    .Where(pair => string.Equals(pair.Value, normalized, StringComparison.Ordinal))
                    .Select(pair => pair.Key)
                    .ToList();

                foreach (var id in ids)
                {
                    _owners.Remove(id);
                }
            }

            if (ids.Count == 0)
            {
                return;
            }

            SaveOwners();

            foreach (var id in ids)
            {
                Drop(id);
            }
        }

        /// <summary>
        /// Начинает кэширование серии. level &lt; 0 — цельный MP4,
        /// иначе — HLS, где level это индекс варианта качества в мастере.
        /// </summary>
        public void Start(string id, string url, int level, string owner = null)
        {
            if (string.IsNullOrWhiteSpace(id) || string.IsNullOrWhiteSpace(url))
            {
                return;
            }

            AssignOwner(id, owner);

            string relative;
            string target;
            var missing = false;
            CancellationToken token = CancellationToken.None;

            lock (_sync)
            {
                if (_downloads.ContainsKey(id))
                {
                    missing = true;
                    relative = null;
                    target = null;
                }
                else if (_ready.TryGetValue(id, out var cached) && Exists(cached))
                {
                    Progress?.Invoke(id, 1, 1);
                    Ready?.Invoke(id, cached);
                    return;
                }
                else
                {
                    _ready.Remove(id);

                    if (level >= 0)
                    {
                        relative = Hash(id) + "/master.m3u8";
                    }
                    else
                    {
                        relative = Hash(id) + ".mp4";
                    }

                    target = Path.Combine(Directory, relative);

                    if (!File.Exists(target))
                    {
                        var cts = new CancellationTokenSource();
                        _downloads[id] = cts;
                        token = cts.Token;
                        missing = true;
                    }
                    else
                    {
                        _ready[id] = relative;
                        Progress?.Invoke(id, 1, 1);
                        Ready?.Invoke(id, relative);
                        return;
                    }
                }
            }

            if (missing)
            {
                Absent?.Invoke(id);
            }

            if (token == CancellationToken.None)
            {
                // Уже качается другим запросом.
                return;
            }

            if (level >= 0)
            {
                Task.Run(() => DownloadHlsAsync(id, url, level, relative, token));
            }
            else
            {
                Task.Run(() => DownloadMp4Async(id, url, relative, token));
            }
        }

        /// <summary>Удаляет из кэша одну серию (при переходе на другую серию).</summary>
        public void Drop(string id)
        {
            if (string.IsNullOrWhiteSpace(id))
            {
                return;
            }

            string relative = null;
            var ownerRemoved = false;
            lock (_sync)
            {
                if (_ready.TryGetValue(id, out var cached))
                {
                    relative = cached;
                    _ready.Remove(id);
                }

                if (_owners.Remove(id))
                {
                    ownerRemoved = true;
                }

                if (_downloads.TryGetValue(id, out var cts))
                {
                    _downloads.Remove(id);
                    try
                    {
                        cts.Cancel();
                        cts.Dispose();
                    }
                    catch
                    {
                        // ignorable
                    }
                }
            }

            if (ownerRemoved)
            {
                SaveOwners();
            }

            var hash = Hash(id);
            var filePath = Path.Combine(Directory, hash + ".mp4");
            var dirPath = Path.Combine(Directory, hash);

            // Плеер может ещё держать файл — удаляем в фоне с повторами.
            Task.Run(() =>
            {
                for (var attempt = 0; attempt < 6; attempt++)
                {
                    if (!string.IsNullOrEmpty(relative))
                    {
                        Delete(Path.Combine(Directory, relative));
                    }

                    Delete(filePath);
                    Delete(filePath + ".part");
                    DeleteDirectory(dirPath);

                    if (!File.Exists(filePath) && !System.IO.Directory.Exists(dirPath))
                    {
                        break;
                    }

                    Thread.Sleep(300);
                }
            });
        }

        /// <summary>
        /// Оставляет на диске только кэш указанных тайтлов, остальное удаляет.
        /// Пустой список очищает весь кэш. Используется при выходе из приложения.
        /// </summary>
        public void KeepOnly(IEnumerable<string> owners, bool waitForCompletion = false)
        {
            var allowed = new HashSet<string>(StringComparer.Ordinal);

            foreach (var owner in owners ?? Enumerable.Empty<string>())
            {
                var value = (owner ?? string.Empty).Trim();
                if (value.Length > 0)
                {
                    allowed.Add(value);
                }
            }

            List<string> keepIds;
            List<CancellationTokenSource> sources;

            lock (_sync)
            {
                keepIds = _owners
                    .Where(pair => allowed.Contains(pair.Value))
                    .Select(pair => pair.Key)
                    .ToList();

                var keepSet = new HashSet<string>(keepIds, StringComparer.Ordinal);
                foreach (var id in _owners.Keys.Where(id => !keepSet.Contains(id)).ToList())
                {
                    _owners.Remove(id);
                }

                _ready.Clear();
                sources = new List<CancellationTokenSource>(_downloads.Values);
            }

            SaveOwners();

            foreach (var cts in sources)
            {
                try
                {
                    cts.Cancel();
                }
                catch
                {
                    // ignorable
                }
            }

            if (waitForCompletion)
            {
                var deadline = DateTime.UtcNow.AddSeconds(2);
                while (DateTime.UtcNow < deadline)
                {
                    lock (_sync)
                    {
                        if (_downloads.Count == 0)
                        {
                            break;
                        }
                    }

                    Thread.Sleep(80);
                }
            }

            lock (_sync)
            {
                _downloads.Clear();
            }

            foreach (var cts in sources)
            {
                try
                {
                    cts.Dispose();
                }
                catch
                {
                    // ignorable
                }
            }

            var keepHashes = new HashSet<string>(
                keepIds.Select(Hash),
                StringComparer.OrdinalIgnoreCase);

            CleanupExcept(keepHashes, waitForCompletion ? 8 : 3);
        }

        /// <summary>
        /// Удаляет файлы кэша, кроме хэшей из keepHashes. Повторяет попытки,
        /// потому что WebView2 может ещё держать открытый файл.
        /// </summary>
        private void CleanupExcept(HashSet<string> keepHashes, int attempts)
        {
            try
            {
                var files = new List<string>();
                var directories = new List<string>();

                foreach (var file in System.IO.Directory.GetFiles(Directory, "*", SearchOption.TopDirectoryOnly))
                {
                    var name = Path.GetFileName(file);
                    if (string.Equals(name, "owners.tsv", StringComparison.OrdinalIgnoreCase))
                    {
                        continue;
                    }

                    var stem = name.EndsWith(".mp4", StringComparison.OrdinalIgnoreCase)
                        ? name.Substring(0, name.Length - 4)
                        : name;

                    if (!keepHashes.Contains(stem))
                    {
                        files.Add(file);
                    }
                }

                foreach (var sub in System.IO.Directory.GetDirectories(Directory, "*", SearchOption.TopDirectoryOnly))
                {
                    if (!keepHashes.Contains(Path.GetFileName(sub)))
                    {
                        directories.Add(sub);
                    }
                }

                for (var attempt = 0; attempt < attempts; attempt++)
                {
                    foreach (var file in files)
                    {
                        Delete(file);
                    }

                    foreach (var dir in directories)
                    {
                        DeleteDirectory(dir);
                    }

                    var left = files.Any(File.Exists) || directories.Any(System.IO.Directory.Exists);
                    if (!left || attempt + 1 >= attempts)
                    {
                        break;
                    }

                    Thread.Sleep(250);
                }
            }
            catch (Exception ex)
            {
                Debug.WriteLine("[media] keep only: " + ex.Message);
            }
        }

        /// <summary>Полная очистка кэша (смена качества/озвучки или выход).</summary>
        public void ClearAll(bool waitForCompletion = false)
        {
            List<CancellationTokenSource> sources;
            lock (_sync)
            {
                sources = new List<CancellationTokenSource>(_downloads.Values);
                _ready.Clear();
                _owners.Clear();
            }

            foreach (var cts in sources)
            {
                try
                {
                    cts.Cancel();
                }
                catch
                {
                    // ignorable
                }
            }

            if (waitForCompletion)
            {
                var deadline = DateTime.UtcNow.AddSeconds(2);
                while (DateTime.UtcNow < deadline)
                {
                    lock (_sync)
                    {
                        if (_downloads.Count == 0)
                        {
                            break;
                        }
                    }

                    Thread.Sleep(80);
                }
            }

            lock (_sync)
            {
                _downloads.Clear();
            }

            foreach (var cts in sources)
            {
                try
                {
                    cts.Dispose();
                }
                catch
                {
                    // ignorable
                }
            }

            CleanupDirectory();
        }

        /// <summary>
        /// Останавливает недокачанные серии, но оставляет готовые файлы на диске.
        /// Используется при выходе из приложения.
        /// </summary>
        public void CancelAll(bool waitForCompletion = false)
        {
            List<CancellationTokenSource> sources;
            lock (_sync)
            {
                sources = new List<CancellationTokenSource>(_downloads.Values);
            }

            foreach (var cts in sources)
            {
                try
                {
                    cts.Cancel();
                }
                catch
                {
                    // ignorable
                }
            }

            if (waitForCompletion)
            {
                var deadline = DateTime.UtcNow.AddSeconds(2);
                while (DateTime.UtcNow < deadline)
                {
                    lock (_sync)
                    {
                        if (_downloads.Count == 0)
                        {
                            break;
                        }
                    }

                    Thread.Sleep(50);
                }
            }

            lock (_sync)
            {
                _downloads.Clear();
            }

            foreach (var cts in sources)
            {
                try
                {
                    cts.Dispose();
                }
                catch
                {
                    // ignorable
                }
            }
        }

        /* ----------------------------- MP4 ----------------------------- */

        private async Task DownloadMp4Async(string id, string url, string relative, CancellationToken ct)
        {
            var path = Path.Combine(Directory, relative);
            var temp = path + ".part";
            Log("start mp4 " + id);

            try
            {
                using (var request = new HttpRequestMessage(HttpMethod.Get, url))
                {
                    request.Headers.TryAddWithoutValidation("Referer", "https://animevost.lol/");

                    using (var response = await Http.SendMediaAsync(request, ct).ConfigureAwait(false))
                    {
                        response.EnsureSuccessStatusCode();
                        var total = response.Content.Headers.ContentLength ?? 0;

                        using (var input = await response.Content.ReadAsStreamAsync().ConfigureAwait(false))
                        using (var output = new FileStream(temp, FileMode.Create, FileAccess.Write, FileShare.Read, 81920))
                        {
                            var buffer = new byte[81920];
                            long downloaded = 0;
                            var lastReport = DateTime.UtcNow.AddMilliseconds(-500);
                            int read;

                            while ((read = await input.ReadAsync(buffer, 0, buffer.Length, ct).ConfigureAwait(false)) > 0)
                            {
                                await output.WriteAsync(buffer, 0, read, ct).ConfigureAwait(false);
                                downloaded += read;

                                if (DateTime.UtcNow - lastReport > TimeSpan.FromMilliseconds(400))
                                {
                                    lastReport = DateTime.UtcNow;
                                    Progress?.Invoke(id, downloaded, total);
                                }
                            }
                        }
                    }
                }

                if (ct.IsCancellationRequested)
                {
                    Delete(temp);
                    return;
                }

                if (File.Exists(path))
                {
                    File.Delete(path);
                }

                File.Move(temp, path);

                var length = SafeLength(path);
                lock (_sync)
                {
                    _ready[id] = relative;
                }

                Progress?.Invoke(id, length, length);
                Ready?.Invoke(id, relative);
                TrimCache(id);
            }
            catch (Exception ex)
            {
                HandleError(id, temp, ex, ct);
            }
        }

        /* ----------------------------- HLS ----------------------------- */

        private async Task DownloadHlsAsync(string id, string masterUrl, int level, string relative, CancellationToken ct)
        {
            var dir = Path.Combine(Directory, Path.GetDirectoryName(relative));
            System.IO.Directory.CreateDirectory(dir);
            Log("start hls " + id);

            try
            {
                var referer = RefererFor(masterUrl);
                var master = await Http.GetStringAsync(masterUrl, referer, null, ct)
                    .ConfigureAwait(false);

                var video = PickVariant(master, masterUrl, level);
                var audio = PickAudio(master, masterUrl);

                string videoText;
                if (video.Uri == null)
                {
                    // Медиа-плейлист (Kodik и подобные) — без мастер-вариантов.
                    video = ("#EXT-X-STREAM-INF:BANDWIDTH=1000000", masterUrl);
                    videoText = master;
                }
                else
                {
                    videoText = await Http.GetStringAsync(video.Uri, RefererFor(video.Uri), null, ct)
                        .ConfigureAwait(false);
                }

                var files = new List<MediaFile>();
                var videoLocal = LocalizePlaylist(videoText, video.Uri, "v_", files);

                string audioLocal = null;
                if (audio.Uri != null)
                {
                    var audioText = await Http.GetStringAsync(audio.Uri, RefererFor(audio.Uri), null, ct)
                        .ConfigureAwait(false);
                    audioLocal = LocalizePlaylist(audioText, audio.Uri, "a_", files);
                }

                var done = 0;
                var gate = new SemaphoreSlim(4);
                var tasks = files.Select(async file =>
                {
                    await gate.WaitAsync().ConfigureAwait(false);
                    try
                    {
                        await DownloadFileAsync(file.Url, Path.Combine(dir, file.Name), ct).ConfigureAwait(false);
                        var current = Interlocked.Increment(ref done);
                        Progress?.Invoke(id, current, files.Count);
                    }
                    finally
                    {
                        gate.Release();
                    }
                }).ToList();

                await Task.WhenAll(tasks).ConfigureAwait(false);

                if (ct.IsCancellationRequested)
                {
                    return;
                }

                File.WriteAllText(Path.Combine(dir, "v.m3u8"), videoLocal, Encoding.UTF8);
                if (audioLocal != null)
                {
                    File.WriteAllText(Path.Combine(dir, "a.m3u8"), audioLocal, Encoding.UTF8);
                }

                File.WriteAllText(Path.Combine(dir, "master.m3u8"), BuildLocalMaster(video.Inf, audio.Inf), Encoding.UTF8);

                lock (_sync)
                {
                    _ready[id] = relative;
                }

                Progress?.Invoke(id, files.Count, files.Count);
                Ready?.Invoke(id, relative);
                TrimCache(id);
            }
            catch (Exception ex)
            {
                HandleError(id, null, ex, ct);
            }
        }

        private static (string Inf, string Uri) PickVariant(string master, string baseUrl, int level)
        {
            var lines = master.Replace("\r", string.Empty).Split('\n');
            var variants = new List<(string Inf, string Uri)>();

            for (var i = 0; i < lines.Length; i++)
            {
                var line = lines[i].Trim();
                if (!line.StartsWith("#EXT-X-STREAM-INF", StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }

                for (var j = i + 1; j < lines.Length; j++)
                {
                    var uri = lines[j].Trim();
                    if (uri.Length == 0)
                    {
                        continue;
                    }

                    if (uri.StartsWith("#", StringComparison.Ordinal))
                    {
                        break;
                    }

                    variants.Add((line, Resolve(baseUrl, uri)));
                    break;
                }
            }

            if (variants.Count == 0)
            {
                return (null, null);
            }

            var index = Math.Min(Math.Max(level, 0), variants.Count - 1);
            return variants[index];
        }

        private static (string Inf, string Uri) PickAudio(string master, string baseUrl)
        {
            foreach (var raw in master.Replace("\r", string.Empty).Split('\n'))
            {
                var line = raw.Trim();
                if (!line.StartsWith("#EXT-X-MEDIA", StringComparison.OrdinalIgnoreCase) ||
                    line.IndexOf("TYPE=AUDIO", StringComparison.OrdinalIgnoreCase) < 0)
                {
                    continue;
                }

                var match = Regex.Match(line, "URI=\"(?<u>[^\"]+)\"");
                if (match.Success)
                {
                    return (line, Resolve(baseUrl, match.Groups["u"].Value));
                }
            }

            return (null, null);
        }

        private static string LocalizePlaylist(string text, string baseUrl, string prefix, List<MediaFile> files)
        {
            var sb = new StringBuilder();

            foreach (var raw in text.Replace("\r", string.Empty).Split('\n'))
            {
                var line = raw.TrimEnd();
                var trimmed = line.Trim();

                if (trimmed.Length == 0)
                {
                    sb.AppendLine(line);
                    continue;
                }

                if (trimmed.StartsWith("#EXT-X-MAP", StringComparison.OrdinalIgnoreCase))
                {
                    var match = Regex.Match(line, "URI=\"(?<u>[^\"]+)\"");
                    if (match.Success)
                    {
                        var name = prefix + BaseName(Resolve(baseUrl, match.Groups["u"].Value));
                        files.Add(new MediaFile
                        {
                            Url = Resolve(baseUrl, match.Groups["u"].Value),
                            Name = name
                        });
                        sb.AppendLine(line.Replace(match.Groups["u"].Value, name));
                        continue;
                    }
                }

                if (trimmed.StartsWith("#", StringComparison.Ordinal))
                {
                    sb.AppendLine(line);
                    continue;
                }

                var absolute = Resolve(baseUrl, trimmed);
                var fileName = prefix + BaseName(absolute);
                files.Add(new MediaFile { Url = absolute, Name = fileName });
                sb.AppendLine(fileName);
            }

            return sb.ToString();
        }

        private static string BuildLocalMaster(string videoInf, string audioInf)
        {
            var sb = new StringBuilder();
            sb.AppendLine("#EXTM3U");
            sb.AppendLine("#EXT-X-VERSION:6");
            sb.AppendLine("#EXT-X-INDEPENDENT-SEGMENTS");

            if (!string.IsNullOrEmpty(audioInf))
            {
                sb.AppendLine("#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"audio0\",NAME=\"default\",DEFAULT=YES,AUTOSELECT=YES,URI=\"a.m3u8\"");
            }

            if (!string.IsNullOrEmpty(videoInf))
            {
                sb.AppendLine(videoInf);
            }

            sb.AppendLine("v.m3u8");
            return sb.ToString();
        }

        private async Task DownloadFileAsync(string url, string path, CancellationToken ct)
        {
            using (var request = new HttpRequestMessage(HttpMethod.Get, url))
            {
                var referer = RefererFor(url);
                if (!string.IsNullOrEmpty(referer))
                {
                    request.Headers.TryAddWithoutValidation("Referer", referer);
                }

                using (var response = await Http.SendMediaAsync(request, ct).ConfigureAwait(false))
                {
                    response.EnsureSuccessStatusCode();
                    var bytes = await response.Content.ReadAsByteArrayAsync().ConfigureAwait(false);
                    File.WriteAllBytes(path, bytes);
                }
            }
        }

        private static string RefererFor(string url)
        {
            return !string.IsNullOrEmpty(url) &&
                   url.IndexOf("dreamerscast", StringComparison.OrdinalIgnoreCase) >= 0
                ? "https://dreamerscast.com/"
                : null;
        }

        private static string BaseName(string url)
        {
            try
            {
                var path = new Uri(url).AbsolutePath;
                var name = path.Substring(path.LastIndexOf('/') + 1);
                if (string.IsNullOrEmpty(name))
                {
                    return Guid.NewGuid().ToString("N");
                }

                // В именах сегментов Kodik встречается «:» (720.mp4:hls:seg-1...),
                // а Windows такие имена не принимает.
                name = Regex.Replace(name, @"[\\/:*?""<>|]", "_");
                return name.Length == 0 ? Guid.NewGuid().ToString("N") : name;
            }
            catch
            {
                return Guid.NewGuid().ToString("N");
            }
        }

        private static string Resolve(string baseUrl, string uri)
        {
            if (uri.StartsWith("http://", StringComparison.OrdinalIgnoreCase) ||
                uri.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
            {
                return uri;
            }

            if (uri.StartsWith("//", StringComparison.Ordinal))
            {
                return "https:" + uri;
            }

            return new Uri(new Uri(baseUrl), uri).ToString();
        }

        /* ----------------------------- Общее ----------------------------- */

        private void HandleError(string id, string temp, Exception ex, CancellationToken ct)
        {
            var canceled = true;
            try
            {
                canceled = ct.IsCancellationRequested;
            }
            catch (ObjectDisposedException)
            {
                // Загрузку отменили и CTS уже освободили.
            }

            if (canceled)
            {
                if (!string.IsNullOrEmpty(temp))
                {
                    Delete(temp);
                }
            }

            Debug.WriteLine("[media] " + ex.Message);
            Log("error: " + ex.Message);

            if (!string.IsNullOrEmpty(temp))
            {
                Delete(temp);
            }

            lock (_sync)
            {
                if (_downloads.TryGetValue(id, out var cts))
                {
                    _downloads.Remove(id);
                    try
                    {
                        cts.Dispose();
                    }
                    catch
                    {
                        // ignorable
                    }
                }
            }

            if (!canceled)
            {
                Failed?.Invoke(id, ex.Message);
            }
        }

        /// <summary>
        /// Загружает привязку серий к тайтлам, чтобы очистка при закрытии
        /// вкладки работала и после перезапуска приложения.
        /// </summary>
        private void LoadOwners()
        {
            try
            {
                if (!File.Exists(_ownersPath))
                {
                    return;
                }

                foreach (var line in File.ReadAllLines(_ownersPath, Encoding.UTF8))
                {
                    if (string.IsNullOrWhiteSpace(line))
                    {
                        continue;
                    }

                    var tab = line.IndexOf('\t');
                    if (tab <= 0 || tab >= line.Length - 1)
                    {
                        continue;
                    }

                    var id = line.Substring(0, tab);
                    var owner = line.Substring(tab + 1).Trim();
                    if (id.Length > 0 && owner.Length > 0)
                    {
                        _owners[id] = owner;
                    }
                }
            }
            catch (Exception ex)
            {
                Debug.WriteLine("[media] owners load: " + ex.Message);
            }
        }

        private void SaveOwners()
        {
            try
            {
                List<string> lines;
                lock (_sync)
                {
                    lines = new List<string>(_owners.Count);
                    foreach (var pair in _owners)
                    {
                        lines.Add(pair.Key + "\t" + pair.Value);
                    }
                }

                lock (_ownersFileSync)
                {
                    var temp = _ownersPath + ".tmp";

                    if (lines.Count == 0)
                    {
                        Delete(_ownersPath);
                        Delete(temp);
                        return;
                    }

                    File.WriteAllLines(temp, lines, new UTF8Encoding(false));
                    if (File.Exists(_ownersPath))
                    {
                        File.Delete(_ownersPath);
                    }

                    File.Move(temp, _ownersPath);
                }
            }
            catch (Exception ex)
            {
                Debug.WriteLine("[media] owners save: " + ex.Message);
            }
        }

        /// <summary>Убирает из индекса записи, чьих файлов уже нет на диске.</summary>
        private void PruneOwners()
        {
            var changed = false;

            lock (_sync)
            {
                foreach (var id in _owners.Keys.ToList())
                {
                    if (_downloads.ContainsKey(id))
                    {
                        continue;
                    }

                    var hash = Hash(id);
                    var mp4 = Path.Combine(Directory, hash + ".mp4");
                    var dir = Path.Combine(Directory, hash);

                    if (!File.Exists(mp4) && !System.IO.Directory.Exists(dir))
                    {
                        _owners.Remove(id);
                        changed = true;
                    }
                }
            }

            if (changed)
            {
                SaveOwners();
            }
        }

        /// <summary>
        /// После аварийного закрытия чистим только недокачанные серии:
        /// незавершённые MP4 (.part) и HLS-папки без master.m3u8.
        /// Готовые серии остаются на диске для офлайн-просмотра.
        /// </summary>
        private void CleanupIncomplete()
        {
            try
            {
                foreach (var part in System.IO.Directory.GetFiles(Directory, "*.part", SearchOption.AllDirectories))
                {
                    Delete(part);
                }

                foreach (var sub in System.IO.Directory.GetDirectories(Directory, "*", SearchOption.TopDirectoryOnly))
                {
                    if (!File.Exists(Path.Combine(sub, "master.m3u8")))
                    {
                        DeleteDirectory(sub);
                    }
                }
            }
            catch (Exception ex)
            {
                Debug.WriteLine("[media] incomplete cleanup: " + ex.Message);
            }
        }

        /// <summary>
        /// Держит размер кэша в пределах лимита: удаляет самые старые серии,
        /// не трогая только что скачанную и занятые плеером файлы.
        /// </summary>
        private void TrimCache(string keepId)
        {
            try
            {
                var keep = Hash(keepId);
                var entries = new List<CacheEntry>();
                long total = 0;

                foreach (var file in System.IO.Directory.GetFiles(Directory, "*.mp4", SearchOption.TopDirectoryOnly))
                {
                    var info = new FileInfo(file);
                    entries.Add(new CacheEntry
                    {
                        Path = file,
                        IsDirectory = false,
                        Size = info.Length,
                        Time = info.LastWriteTimeUtc
                    });
                    total += info.Length;
                }

                foreach (var dir in System.IO.Directory.GetDirectories(Directory, "*", SearchOption.TopDirectoryOnly))
                {
                    var master = Path.Combine(dir, "master.m3u8");
                    if (!File.Exists(master))
                    {
                        continue;
                    }

                    var size = DirectorySize(dir);
                    entries.Add(new CacheEntry
                    {
                        Path = dir,
                        IsDirectory = true,
                        Size = size,
                        Time = System.IO.Directory.GetLastWriteTimeUtc(master)
                    });
                    total += size;
                }

                var count = entries.Count;
                var victims = entries
                    .Where(entry => !string.Equals(Path.GetFileName(entry.Path), keep, StringComparison.Ordinal) &&
                                    !string.Equals(Path.GetFileNameWithoutExtension(entry.Path), keep, StringComparison.Ordinal))
                    .OrderBy(entry => entry.Time)
                    .ToList();

                foreach (var victim in victims)
                {
                    if (total <= MaxCacheBytes && count <= MaxCacheItems)
                    {
                        break;
                    }

                    if (victim.IsDirectory)
                    {
                        DeleteDirectory(victim.Path);
                        if (System.IO.Directory.Exists(victim.Path))
                        {
                            // Серия занята плеером — попробуем в следующий раз.
                            continue;
                        }
                    }
                    else
                    {
                        Delete(victim.Path);
                        if (File.Exists(victim.Path))
                        {
                            continue;
                        }
                    }

                    total -= victim.Size;
                    count--;
                }
            }
            catch (Exception ex)
            {
                Debug.WriteLine("[media] trim: " + ex.Message);
            }

            PruneOwners();
        }

        private static long DirectorySize(string path)
        {
            try
            {
                long size = 0;
                foreach (var file in System.IO.Directory.GetFiles(path, "*", SearchOption.AllDirectories))
                {
                    try
                    {
                        size += new FileInfo(file).Length;
                    }
                    catch
                    {
                        // ignorable
                    }
                }

                return size;
            }
            catch
            {
                return 0;
            }
        }

        private bool Exists(string relative)
        {
            return File.Exists(Path.Combine(Directory, relative));
        }

        private void CleanupDirectory()
        {
            try
            {
                foreach (var file in System.IO.Directory.GetFiles(Directory, "*", SearchOption.AllDirectories))
                {
                    Delete(file);
                }

                foreach (var sub in System.IO.Directory.GetDirectories(Directory, "*", SearchOption.AllDirectories)
                    .OrderByDescending(p => p.Length))
                {
                    try
                    {
                        System.IO.Directory.Delete(sub, true);
                    }
                    catch
                    {
                        // ignorable
                    }
                }
            }
            catch (Exception ex)
            {
                Debug.WriteLine("[media] cleanup: " + ex.Message);
            }
        }

        private static void DeleteDirectory(string path)
        {
            try
            {
                if (System.IO.Directory.Exists(path))
                {
                    System.IO.Directory.Delete(path, true);
                }
            }
            catch
            {
                // ignorable
            }
        }

        private static long SafeLength(string path)
        {
            try
            {
                return File.Exists(path) ? new FileInfo(path).Length : 0;
            }
            catch
            {
                return 0;
            }
        }

        private static void Log(string message)
        {
            try
            {
                File.AppendAllText(
                    Path.Combine(Path.GetTempPath(), "animeagg-media.log"),
                    DateTime.Now.ToString("HH:mm:ss") + " " + message + Environment.NewLine);
            }
            catch
            {
                // лог не критичен
            }
        }

        private static void Delete(string path)
        {
            try
            {
                if (File.Exists(path))
                {
                    File.Delete(path);
                }
            }
            catch
            {
                // файл может быть занят плеером — удалим позже
            }
        }

        private static string Hash(string value)
        {
            using (var sha = SHA1.Create())
            {
                var bytes = sha.ComputeHash(Encoding.UTF8.GetBytes(value));
                var sb = new StringBuilder(bytes.Length * 2);
                foreach (var b in bytes)
                {
                    sb.Append(b.ToString("x2"));
                }

                return sb.ToString(0, 20);
            }
        }

        private sealed class MediaFile
        {
            public string Url { get; set; }
            public string Name { get; set; }
        }

        private sealed class CacheEntry
        {
            public string Path { get; set; }
            public bool IsDirectory { get; set; }
            public long Size { get; set; }
            public DateTime Time { get; set; }
        }
    }
}
