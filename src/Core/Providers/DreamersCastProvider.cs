using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using AnimeAgg.Core.Model;
using AnimeAgg.Core.Net;
using AnimeAgg.Core.Text;

namespace AnimeAgg.Core.Providers
{
    /// <summary>
    /// Источник dreamerscast.com.
    /// Каталог сайта (POST-API) сейчас отвечает 500, поэтому список релизов
    /// строится по sitemap: ссылки + разбор страниц релизов (название, обложка,
    /// год, сезон, число серий). Индекс кэшируется на диск.
    /// Воспроизведение — нативный HLS в нашем плеере; встроенный iframe
    /// используется только для отдельных серий, где HLS нет.
    /// </summary>
    public sealed class DreamersCastProvider : IAnimeProvider
    {
        private const string BaseUrl = "https://dreamerscast.com/";
        private const string SitemapUrl = "https://dreamerscast.com/sitemap/releases/1/sitemap.xml";
        private const int PageSize = 20;
        private const int IndexConcurrency = 8;

        private static readonly TimeSpan IndexTtl = TimeSpan.FromHours(12);

        private static readonly Regex LocRegex = new Regex(@"<loc>(?<url>[^<]+)</loc>", RegexOptions.Compiled);
        private static readonly Regex ReleaseIdRegex = new Regex(@"/release/(?<id>\d+)-", RegexOptions.Compiled);
        private static readonly Regex OgTitleRegex = new Regex(
            @"<meta\s+property=""og:title""\s+content=""(?<v>[^""]*)""",
            RegexOptions.Compiled | RegexOptions.IgnoreCase);
        private static readonly Regex OgImageRegex = new Regex(
            @"<meta\s+property=""og:image""\s+content=""(?<v>[^""]*)""",
            RegexOptions.Compiled | RegexOptions.IgnoreCase);
        private static readonly Regex EpisodesRegex = new Regex(
            @"Эпизодов:\s*</span>\s*<span>(?<cur>\d+)\s*из\s*(?<total>\d+)</span>",
            RegexOptions.Compiled | RegexOptions.IgnoreCase);
        private static readonly Regex YearRegex = new Regex(
            @"Год:\s*</span>\s*<a[^>]*>(?<v>\d{4})</a>",
            RegexOptions.Compiled | RegexOptions.IgnoreCase);
        private static readonly Regex SeasonRegex = new Regex(
            @"Сезон:\s*</span>\s*<a[^>]*>(?<v>[^<]+)</a>",
            RegexOptions.Compiled | RegexOptions.IgnoreCase);
        private static readonly Regex EmbedRegex = new Regex(
            @"player\.dreamerscast\.com/embed/(?<id>[0-9a-fA-F\-]{36})",
            RegexOptions.Compiled);
        private static readonly Regex PlayerConfigRegex = new Regex(
            @"new Playerjs\(""#(?<b64>[^""]+)""",
            RegexOptions.Compiled);

        private readonly string _indexPath;
        private readonly JavaScriptSerializer _json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };
        private readonly object _sync = new object();
        private readonly List<DcRelease> _index = new List<DcRelease>();
        private readonly System.Collections.Concurrent.ConcurrentDictionary<string, List<DcEpisode>> _episodes =
            new System.Collections.Concurrent.ConcurrentDictionary<string, List<DcEpisode>>(StringComparer.OrdinalIgnoreCase);

        private Task _indexTask;
        private DateTime _indexedAt = DateTime.MinValue;

        public DreamersCastProvider()
        {
            var dir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "AnimeAgg",
                "cache");
            Directory.CreateDirectory(dir);
            _indexPath = Path.Combine(dir, "dreamerscast-index.json");
        }

        public string Id
        {
            get { return "dreamerscast"; }
        }

        public string Name
        {
            get { return "DreamersCast"; }
        }

        public IReadOnlyList<CatalogSection> Sections
        {
            get { return CatalogSections.All; }
        }

        /// <summary>Идёт ли сейчас построение индекса каталога.</summary>
        public bool IsIndexing
        {
            get
            {
                lock (_sync)
                {
                    return _indexTask != null && !_indexTask.IsCompleted;
                }
            }
        }

        public async Task<CatalogPageResult> GetCatalogPageAsync(CatalogSection section, int page, CancellationToken ct)
        {
            if (page < 1)
            {
                page = 1;
            }

            var sectionId = section != null ? section.Id : CatalogSections.Series.Id;
            await EnsureIndexAsync(ct).ConfigureAwait(false);

            List<DcRelease> filtered;
            lock (_sync)
            {
                filtered = _index
                    .Where(r => Matches(r, sectionId))
                    .OrderByDescending(r => r.Id)
                    .ToList();
            }

            var totalPages = Math.Max(1, (int)Math.Ceiling(filtered.Count / (double)PageSize));
            var result = new CatalogPageResult { Page = page, TotalPages = totalPages };

            var offset = (page - 1) * PageSize;
            foreach (var release in filtered.Skip(offset).Take(PageSize))
            {
                result.Items.Add(ToEntry(release, offset + result.Items.Count + 1));
            }

            return result;
        }

        private static bool Matches(DcRelease release, string sectionId)
        {
            switch (sectionId)
            {
                case "films":
                    return release.Total <= 1;

                case "ongoing":
                    return release.Total > 1 && release.Current < release.Total;

                default:
                    return release.Total > 1;
            }
        }

        /// <summary>Поиск по полному индексу релизов DreamersCast.</summary>
        public async Task<IReadOnlyList<CatalogEntry>> SearchAsync(string query, CancellationToken ct)
        {
            var result = new List<CatalogEntry>();
            var normalized = TextUtil.NormalizeTitle(query);
            if (normalized.Length < 2)
            {
                return result;
            }

            await EnsureIndexAsync(ct).ConfigureAwait(false);

            List<DcRelease> all;
            lock (_sync)
            {
                all = _index.ToList();
            }

            var matches = all
                .Select(release => new
                {
                    Release = release,
                    Title = TextUtil.NormalizeTitle(release.Title)
                })
                .Where(x => x.Title.IndexOf(normalized, StringComparison.Ordinal) >= 0 ||
                            TextUtil.Similarity(x.Title, normalized) >= 0.75)
                .OrderByDescending(x => x.Title.IndexOf(normalized, StringComparison.Ordinal) >= 0 ? 1 : 0)
                .ThenByDescending(x => TextUtil.Similarity(x.Title, normalized))
                .Take(60)
                .ToList();

            var index = 0;
            foreach (var match in matches)
            {
                result.Add(ToEntry(match.Release, ++index));
            }

            return result;
        }

        /// <summary>Описание со страницы релиза DreamersCast.</summary>
        public async Task<string> GetDescriptionAsync(string detailUrl, CancellationToken ct)
        {
            try
            {
                var html = await Http.GetStringAsync(detailUrl, BaseUrl, null, ct).ConfigureAwait(false);
                var decoded = TextUtil.Decode(html);

                var block = Regex.Match(
                    decoded,
                    @"<div\s+class=""postDesc""[^>]*>(?<body>[\s\S]*?)</div>",
                    RegexOptions.IgnoreCase);

                var text = block.Success ? TextUtil.StripTags(block.Groups["body"].Value) : string.Empty;

                if (string.IsNullOrWhiteSpace(text))
                {
                    var og = Regex.Match(
                        html,
                        @"<meta\s+property=""og:description""\s+content=""(?<v>[^""]*)""",
                        RegexOptions.IgnoreCase);
                    text = og.Success ? TextUtil.Decode(og.Groups["v"].Value) : string.Empty;
                }

                text = TextUtil.Decode(text);
                return text.Length <= 4000 ? text : text.Substring(0, 4000).TrimEnd() + "…";
            }
            catch (Exception ex)
            {
                Debug.WriteLine("[dreamerscast] description: " + ex.Message);
                return string.Empty;
            }
        }

        private CatalogEntry ToEntry(DcRelease release, int position)        {
            var status = release.Total <= 1
                ? "Фильм"
                : release.Current < release.Total
                    ? "Онгоинг"
                    : "Завершён";

            var episode = release.Current > 0 ? release.Current + " серия" : string.Empty;

            return new CatalogEntry
            {
                SourceId = Id,
                SourceName = Name,
                Title = release.Title,
                Url = release.Url,
                CoverUrl = release.Cover,
                Status = status,
                EpisodeLabel = episode,
                Year = release.Year,
                SeasonLabel = release.Season,
                Position = position
            };
        }

        /* ----------------------------- Индекс ----------------------------- */

        private Task EnsureIndexAsync(CancellationToken ct)
        {
            lock (_sync)
            {
                if (_indexTask != null && !_indexTask.IsCompleted)
                {
                    return _indexTask;
                }

                if (_index.Count > 0 && DateTime.UtcNow - _indexedAt < IndexTtl)
                {
                    return Task.FromResult(0);
                }

                _indexTask = Task.Run(() => BuildIndexAsync(), CancellationToken.None);
                return _indexTask;
            }
        }

        private async Task BuildIndexAsync()
        {
            try
            {
                if (TryLoadIndex())
                {
                    return;
                }

                string sitemap;
                try
                {
                    sitemap = await Http.GetStringAsync(SitemapUrl, BaseUrl, null, CancellationToken.None)
                        .ConfigureAwait(false);
                }
                catch (Exception ex)
                {
                    Debug.WriteLine("[dreamerscast] sitemap failed: " + ex.Message);
                    return;
                }

                var urls = LocRegex.Matches(sitemap)
                    .Cast<Match>()
                    .Select(m => m.Groups["url"].Value.Trim())
                    .Where(u => ReleaseIdRegex.IsMatch(u))
                    .Distinct()
                    .ToList();

                var results = new List<DcRelease>();
                var gate = new SemaphoreSlim(IndexConcurrency);
                var tasks = urls.Select(async url =>
                {
                    await gate.WaitAsync().ConfigureAwait(false);
                    try
                    {
                        var release = await ParseReleaseAsync(url).ConfigureAwait(false);
                        if (release != null)
                        {
                            lock (_sync)
                            {
                                results.Add(release);
                            }
                        }
                    }
                    catch (Exception ex)
                    {
                        Debug.WriteLine("[dreamerscast] " + url + ": " + ex.Message);
                    }
                    finally
                    {
                        gate.Release();
                    }
                }).ToList();

                await Task.WhenAll(tasks).ConfigureAwait(false);

                lock (_sync)
                {
                    _index.Clear();
                    _index.AddRange(results.OrderByDescending(r => r.Id));
                    _indexedAt = DateTime.UtcNow;
                }

                SaveIndex();
            }
            catch (Exception ex)
            {
                Debug.WriteLine("[dreamerscast] index failed: " + ex);
            }
        }

        private async Task<DcRelease> ParseReleaseAsync(string url)
        {
            var html = await Http.GetStringAsync(url, BaseUrl, null, CancellationToken.None).ConfigureAwait(false);
            return ParseRelease(url, html);
        }

        private static DcRelease ParseRelease(string url, string html)
        {
            var idMatch = ReleaseIdRegex.Match(url);
            if (!idMatch.Success)
            {
                return null;
            }

            var decoded = TextUtil.Decode(html);
            var title = string.Empty;
            var ogTitle = OgTitleRegex.Match(html);
            if (ogTitle.Success)
            {
                title = TextUtil.Decode(ogTitle.Groups["v"].Value);
                var slash = title.IndexOf(" / ", StringComparison.Ordinal);
                if (slash > 0)
                {
                    title = title.Substring(0, slash);
                }

                var suffix = title.LastIndexOf(" - Dream Cast", StringComparison.OrdinalIgnoreCase);
                if (suffix > 0)
                {
                    title = title.Substring(0, suffix);
                }

                title = title.Trim();
            }

            if (string.IsNullOrWhiteSpace(title))
            {
                return null;
            }

            var cover = string.Empty;
            var ogImage = OgImageRegex.Match(html);
            if (ogImage.Success)
            {
                cover = ogImage.Groups["v"].Value.Trim().Replace("http://", "https://");
            }

            var current = 0;
            var total = 0;
            var episodes = EpisodesRegex.Match(decoded);
            if (episodes.Success)
            {
                int.TryParse(episodes.Groups["cur"].Value, out current);
                int.TryParse(episodes.Groups["total"].Value, out total);
            }

            if (total == 0)
            {
                total = current > 1 ? current : 0;
            }

            var yearMatch = YearRegex.Match(decoded);
            var seasonMatch = SeasonRegex.Match(decoded);

            var embed = string.Empty;

            return new DcRelease
            {
                Id = int.Parse(idMatch.Groups["id"].Value),
                Url = url,
                Title = title,
                Cover = cover,
                Year = yearMatch.Success ? yearMatch.Groups["v"].Value : string.Empty,
                Season = seasonMatch.Success ? TextUtil.Decode(seasonMatch.Groups["v"].Value) : string.Empty,
                Current = current,
                Total = total,
                EmbedUrl = embed
            };
        }

        /// <summary>
        /// Конфиг плеера на странице релиза обфусцирован: base64 разбит на части,
        /// между которыми вставлен мусор вида «//...==» и односимвольные метки.
        /// Перебираем варианты удаления меток и берём первый, который декодируется в JSON.
        /// </summary>
        private static bool IsBlockedConfig(string config)
        {
            if (string.IsNullOrEmpty(config))
            {
                return false;
            }

            return config.IndexOf("-block", StringComparison.OrdinalIgnoreCase) >= 0 ||
                   config.IndexOf("/block,", StringComparison.OrdinalIgnoreCase) >= 0 ||
                   config.IndexOf("block,.mp4", StringComparison.OrdinalIgnoreCase) >= 0;
        }

        private static string DeobfuscatePlayerConfig(string html)
        {
            var match = PlayerConfigRegex.Match(html);
            if (!match.Success)
            {
                return null;
            }

            var segments = Regex.Split(match.Groups["b64"].Value, "==");
            var parts = new List<string>();

            for (var i = 0; i < segments.Length; i++)
            {
                var segment = segments[i];
                if (i < segments.Length - 1)
                {
                    var slash = segment.LastIndexOf("//", StringComparison.Ordinal);
                    if (slash >= 0)
                    {
                        segment = segment.Substring(0, slash);
                    }
                }

                if (segment.Length > 0)
                {
                    parts.Add(segment);
                }
            }

            if (parts.Count == 0)
            {
                return null;
            }

            var limit = Math.Min(parts.Count, 12);
            var masks = BuildMasks(limit);

            foreach (var mask in masks)
            {
                var sb = new StringBuilder();
                for (var j = 0; j < parts.Count; j++)
                {
                    var part = parts[j];
                    if (j < limit && (mask & (1 << j)) != 0 && part.Length > 0)
                    {
                        part = part.Substring(1);
                    }

                    sb.Append(part);
                }

                var json = TryDecodeJson(sb.ToString());
                if (json != null)
                {
                    return json;
                }
            }

            return null;
        }

        /// <summary>Маски перебираем по возрастанию числа удаляемых меток.</summary>
        private static List<int> BuildMasks(int limit)
        {
            var masks = new List<int> { 0 };

            for (var a = 0; a < limit; a++)
            {
                masks.Add(1 << a);
            }

            for (var a = 0; a < limit; a++)
            {
                for (var b = a + 1; b < limit; b++)
                {
                    masks.Add((1 << a) | (1 << b));
                }
            }

            for (var a = 0; a < limit; a++)
            {
                for (var b = a + 1; b < limit; b++)
                {
                    for (var c = b + 1; c < limit; c++)
                    {
                        masks.Add((1 << a) | (1 << b) | (1 << c));
                    }
                }
            }

            return masks;
        }

        private static string TryDecodeJson(string base64)
        {
            var filtered = new StringBuilder(base64.Length + 4);
            foreach (var c in base64)
            {
                if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
                    (c >= '0' && c <= '9') || c == '+' || c == '/')
                {
                    filtered.Append(c);
                }
            }

            var text = filtered.ToString();
            var mod = text.Length % 4;
            if (mod == 1)
            {
                return null;
            }

            if (mod > 0)
            {
                text += new string('=', 4 - mod);
            }

            try
            {
                var json = Encoding.UTF8.GetString(Convert.FromBase64String(text));
                return json.StartsWith("{\"id\":", StringComparison.Ordinal) ? json : null;
            }
            catch (FormatException)
            {
                return null;
            }
        }

        private bool TryLoadIndex()
        {
            try
            {
                if (!File.Exists(_indexPath))
                {
                    return false;
                }

                var json = File.ReadAllText(_indexPath, Encoding.UTF8);
                var cache = _json.Deserialize<DcIndexCache>(json);
                if (cache == null || cache.Items == null || cache.Items.Count == 0)
                {
                    return false;
                }

                if (DateTime.UtcNow - cache.SavedAt >= IndexTtl)
                {
                    return false;
                }

                lock (_sync)
                {
                    _index.Clear();
                    _index.AddRange(cache.Items);
                    _indexedAt = cache.SavedAt;
                }

                return true;
            }
            catch (Exception ex)
            {
                Debug.WriteLine("[dreamerscast] index cache read failed: " + ex.Message);
                return false;
            }
        }

        private void SaveIndex()
        {
            try
            {
                DcIndexCache cache;
                lock (_sync)
                {
                    cache = new DcIndexCache
                    {
                        SavedAt = _indexedAt,
                        Items = _index.ToList()
                    };
                }

                var json = _json.Serialize(cache);
                var temp = _indexPath + ".tmp";
                File.WriteAllText(temp, json, Encoding.UTF8);
                if (File.Exists(_indexPath))
                {
                    File.Delete(_indexPath);
                }

                File.Move(temp, _indexPath);
            }
            catch (Exception ex)
            {
                Debug.WriteLine("[dreamerscast] index cache write failed: " + ex.Message);
            }
        }

        /* ----------------------------- Плеер ----------------------------- */

        public async Task<PlaybackInfo> GetPlaybackInfoAsync(string detailUrl, CancellationToken ct)
        {
            var html = await Http.GetStringAsync(detailUrl, BaseUrl, null, ct).ConfigureAwait(false);
            var release = ParseRelease(detailUrl, html);

            if (release == null)
            {
                throw new InvalidOperationException("Не удалось разобрать страницу релиза DreamersCast.");
            }

            var season = ParseSeason(release.Title);
            var config = DeobfuscatePlayerConfig(html);
            if (IsBlockedConfig(config))
            {
                return new PlaybackInfo
                {
                    SourceId = Id,
                    SiteUrl = detailUrl,
                    Title = release.Title,
                    Blocked = true,
                    BlockedReason =
                        "DreamersCast не отдаёт видео для этого тайтла в РФ. " +
                        "Включите VPN, смените регион или выберите другой источник."
                };
            }

            var episodes = ParseEpisodes(html, season);
            if (episodes.Count > 0)
            {
                _episodes[detailUrl] = episodes;
            }

            var native = episodes.Any(e => !string.IsNullOrEmpty(e.HlsUrl));
            var embed = episodes
                .Where(e => !string.IsNullOrEmpty(e.Embed))
                .Select(e => e.Embed)
                .FirstOrDefault();

            if (!native && string.IsNullOrEmpty(embed))
            {
                throw new InvalidOperationException(
                    "Этот релиз на DreamersCast ещё не доступен для просмотра (плеер заблокирован).");
            }

            return new PlaybackInfo
            {
                SourceId = Id,
                SiteUrl = detailUrl,
                Title = release.Title,
                // EmbedUrl заполняем только если нативного HLS нет ни у одной серии.
                EmbedUrl = native ? null : embed
            };
        }

        /// <summary>
        /// Сезон определяется по названию: «2nd Season», «2 сезон» или цифра в конце
        /// («Название 2»); если ничего нет — первый сезон.
        /// </summary>
        private static int ParseSeason(string title)
        {
            if (string.IsNullOrWhiteSpace(title))
            {
                return 1;
            }

            var match = Regex.Match(title, @"(\d{1,2})\s*(?:nd|rd|th|st)?\s*season", RegexOptions.IgnoreCase);
            if (match.Success && int.TryParse(match.Groups[1].Value, out var season) && season > 0 && season < 20)
            {
                return season;
            }

            match = Regex.Match(title, @"(?:сезон|сез\.?)\s*(\d{1,2})", RegexOptions.IgnoreCase);
            if (match.Success && int.TryParse(match.Groups[1].Value, out season) && season > 0 && season < 20)
            {
                return season;
            }

            match = Regex.Match(title.Trim(), @"(\d{1,2})\s*$");
            if (match.Success && int.TryParse(match.Groups[1].Value, out season) && season > 0 && season < 20)
            {
                return season;
            }

            return 1;
        }

        /// <summary>Список серий из конфига плеера (HLS-поток и/или встроенный embed).</summary>
        private List<DcEpisode> ParseEpisodes(string html, int season)
        {
            var list = new List<DcEpisode>();
            var config = DeobfuscatePlayerConfig(html);
            if (string.IsNullOrEmpty(config))
            {
                return list;
            }

            Dictionary<string, object> root;
            try
            {
                root = _json.Deserialize<Dictionary<string, object>>(config);
            }
            catch (Exception ex)
            {
                Debug.WriteLine("[dreamerscast] player config: " + ex.Message);
                return list;
            }

            var files = JsonUtil.GetList(root, "file");
            for (var i = 0; i < files.Count; i++)
            {
                var file = files[i];
                var embed = JsonUtil.GetString(file, "embed");
                var hasEmbed = !string.IsNullOrWhiteSpace(embed) &&
                               Regex.IsMatch(embed, @"/embed/[0-9a-fA-F\-]{36}$");
                var hls = ExtractUrl(JsonUtil.GetString(file, "file"), ".m3u8");

                if (string.IsNullOrEmpty(hls) && !hasEmbed)
                {
                    continue;
                }

                var title = JsonUtil.GetString(file, "title");
                var number = ExtractEpisodeNumber(title, i + 1);

                if (list.Any(e => e.Number == number))
                {
                    continue;
                }

                list.Add(new DcEpisode
                {
                    Number = number,
                    Season = season,
                    Title = string.IsNullOrWhiteSpace(title) ? "Серия " + number : title,
                    Embed = hasEmbed ? embed : null,
                    HlsUrl = hls
                });
            }

            list.Sort((a, b) => a.Number.CompareTo(b.Number));
            return list;
        }

        private static string ExtractUrl(string field, string extension)
        {
            if (string.IsNullOrWhiteSpace(field))
            {
                return null;
            }

            foreach (var part in field.Split(new[] { " or " }, StringSplitOptions.RemoveEmptyEntries))
            {
                var url = part.Trim();
                if (url.StartsWith("http", StringComparison.OrdinalIgnoreCase) &&
                    url.EndsWith(extension, StringComparison.OrdinalIgnoreCase))
                {
                    return url;
                }
            }

            return null;
        }

        private static int ExtractEpisodeNumber(string title, int fallback)
        {
            if (string.IsNullOrWhiteSpace(title))
            {
                return fallback;
            }

            var match = Regex.Match(title, @"(\d+)");
            return match.Success && int.TryParse(match.Groups[1].Value, out var number) && number > 0
                ? number
                : fallback;
        }

        public Task<Playlist> GetPlaylistAsync(PlaybackInfo info, CancellationToken ct)
        {
            var playlist = new Playlist
            {
                TitleName = info != null ? info.Title : string.Empty,
                IsSerial = true
            };

            if (info != null && _episodes.TryGetValue(info.SiteUrl, out var episodes))
            {
                foreach (var episode in episodes)
                {
                    var id = !string.IsNullOrEmpty(episode.HlsUrl) ? episode.HlsUrl : episode.Embed;
                    if (string.IsNullOrEmpty(id))
                    {
                        continue;
                    }

                    playlist.Items.Add(new PlaylistItem
                    {
                        VkId = id,
                        Name = episode.Title,
                        Season = episode.Season,
                        Episode = episode.Number,
                        VoiceStudio = "DreamersCast",
                        VoiceType = "Онлайн"
                    });
                }
            }

            return Task.FromResult(playlist);
        }

        public async Task<VideoSources> GetVideoSourcesAsync(string vkId, CancellationToken ct)
        {
            var sources = new VideoSources();
            if (string.IsNullOrWhiteSpace(vkId))
            {
                return sources;
            }

            if (vkId.IndexOf(".m3u8", StringComparison.OrdinalIgnoreCase) >= 0)
            {
                try
                {
                    var master = await Http.GetStringAsync(vkId, BaseUrl, null, ct).ConfigureAwait(false);
                    var variants = ParseHlsMaster(master);
                    for (var i = 0; i < variants.Count; i++)
                    {
                        sources.Qualities.Add(new VideoQuality
                        {
                            Key = "hls" + i,
                            Label = variants[i].Label,
                            Height = variants[i].Height,
                            Url = vkId,
                            Level = i
                        });
                    }
                }
                catch (Exception ex)
                {
                    Debug.WriteLine("[dreamerscast] hls master: " + ex.Message);
                }

                if (sources.Qualities.Count == 0)
                {
                    sources.Qualities.Add(new VideoQuality
                    {
                        Key = "hls",
                        Label = "Авто",
                        Height = 0,
                        Url = vkId,
                        Level = -1
                    });
                }

                sources.Qualities.Sort((a, b) => b.Height.CompareTo(a.Height));
                return sources;
            }

            if (vkId.StartsWith("http", StringComparison.OrdinalIgnoreCase))
            {
                sources.EmbedUrl = vkId;
            }

            return sources;
        }

        private static List<(int Height, string Label)> ParseHlsMaster(string master)
        {
            var result = new List<(int Height, string Label)>();
            var expectUri = false;
            var height = 0;

            foreach (var raw in master.Split('\n'))
            {
                var line = raw.Trim();

                if (line.StartsWith("#EXT-X-STREAM-INF", StringComparison.OrdinalIgnoreCase))
                {
                    var match = Regex.Match(line, @"RESOLUTION=(\d+)x(\d+)", RegexOptions.IgnoreCase);
                    height = match.Success && int.TryParse(match.Groups[2].Value, out var h) ? h : 0;
                    expectUri = true;
                    continue;
                }

                if (!expectUri || line.Length == 0 || line.StartsWith("#", StringComparison.Ordinal))
                {
                    continue;
                }

                result.Add((height, height > 0 ? height + "p" : "Авто"));
                expectUri = false;
            }

            return result;
        }

        private sealed class DcIndexCache
        {
            public DateTime SavedAt { get; set; }
            public List<DcRelease> Items { get; set; }
        }

        private sealed class DcEpisode
        {
            public int Number { get; set; }
            public int Season { get; set; }
            public string Title { get; set; }
            public string Embed { get; set; }
            public string HlsUrl { get; set; }
        }

        private sealed class DcRelease
        {
            public int Id { get; set; }
            public string Url { get; set; }
            public string Title { get; set; }
            public string Cover { get; set; }
            public string Year { get; set; }
            public string Season { get; set; }
            public int Current { get; set; }
            public int Total { get; set; }
            public string EmbedUrl { get; set; }
        }
    }
}
