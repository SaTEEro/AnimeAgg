using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Linq;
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
    /// Источник animego.me.
    /// Каталог — HTML-страницы разделов (Turbo-фрейм со списком тайтлов),
    /// плеер — публичный API cdnvideohub, который использует сам сайт.
    /// Если у тайтла нет CVH-потока, показываем встроенный плеер сайта.
    /// </summary>
    public sealed class AnimeGoProvider : IAnimeProvider
    {
        private const string BaseUrl = "https://animego.me/";
        private const string PlayerApi = "https://plapi.cdnvideohub.com/api/v1";
        private const string CatalogQuery = "?sort=startDate&direction=desc";
        private const int CardsPerPage = 20;

        private static readonly Dictionary<string, string> SectionPaths =
            new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
            {
                { CatalogSections.Series.Id, "anime/filter/type-is-tv/status-is-released/apply" },
                { CatalogSections.Ongoing.Id, "anime/filter/status-is-ongoing/apply" },
                { CatalogSections.Films.Id, "anime/filter/type-is-movie/status-is-released/apply" }
            };

        private static readonly Regex ListCardRegex = new Regex(
            @"<div class=""ani-list__item d-flex g-col-12""[^>]*>(?<body>[\s\S]*?)(?=<div class=""ani-list__item d-flex g-col-12""|</turbo-frame>|$)",
            RegexOptions.Compiled | RegexOptions.IgnoreCase);

        private static readonly Regex GridCardRegex = new Regex(
            @"<div class=""ani-grid__item [^""]*""[^>]*>(?<body>[\s\S]*?)(?=<div class=""ani-grid__item |$)",
            RegexOptions.Compiled | RegexOptions.IgnoreCase);

        private static readonly Regex ProviderRegex = new Regex(
            @"data-anime-player-target=""provider""(?<attrs>[\s\S]*?)>",
            RegexOptions.Compiled | RegexOptions.IgnoreCase);

        private static readonly (string Key, string Label, int Height)[] QualityMap =
        {
            ("mpegTinyUrl", "144p", 144),
            ("mpegLowestUrl", "240p", 240),
            ("mpegLowUrl", "360p", 360),
            ("mpegMediumUrl", "480p", 480),
            ("mpegHighUrl", "720p", 720),
            ("mpegFullHdUrl", "1080p", 1080),
            ("mpeg2kUrl", "2K", 1440),
            ("mpegQhdUrl", "QHD", 1600),
            ("mpeg4kUrl", "4K", 2160)
        };

        private readonly JavaScriptSerializer _json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };
        private readonly System.Collections.Concurrent.ConcurrentDictionary<string, Playlist> _playlists =
            new System.Collections.Concurrent.ConcurrentDictionary<string, Playlist>(StringComparer.OrdinalIgnoreCase);
        private readonly System.Collections.Concurrent.ConcurrentDictionary<string, KodikClient.KodikSerial> _kodik =
            new System.Collections.Concurrent.ConcurrentDictionary<string, KodikClient.KodikSerial>(StringComparer.OrdinalIgnoreCase);
        private readonly System.Collections.Concurrent.ConcurrentDictionary<string, string> _detailEmbed =
            new System.Collections.Concurrent.ConcurrentDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        private readonly System.Collections.Concurrent.ConcurrentDictionary<string, string> _fallbackByVk =
            new System.Collections.Concurrent.ConcurrentDictionary<string, string>(StringComparer.OrdinalIgnoreCase);

        public string Id
        {
            get { return "animego"; }
        }

        public string Name
        {
            get { return "AnimeGO"; }
        }

        public IReadOnlyList<CatalogSection> Sections
        {
            get { return CatalogSections.All; }
        }

        /* ----------------------------- Каталог ----------------------------- */

        private static string SectionPath(CatalogSection section)
        {
            var id = section != null ? section.Id : CatalogSections.Series.Id;
            return SectionPaths.TryGetValue(id, out var path) ? path : SectionPaths[CatalogSections.Series.Id];
        }

        public async Task<CatalogPageResult> GetCatalogPageAsync(CatalogSection section, int page, CancellationToken ct)
        {
            if (page < 1)
            {
                page = 1;
            }

            var path = SectionPath(section);
            var sectionUrl = BaseUrl + path;
            var url = page == 1
                ? sectionUrl + CatalogQuery
                : sectionUrl + "/" + page.ToString(CultureInfo.InvariantCulture) + CatalogQuery;

            string html;
            try
            {
                html = await Http.GetStringAsync(url, sectionUrl, null, ct).ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                Debug.WriteLine("[animego] catalog: " + ex.Message);
                return new CatalogPageResult { Page = page, TotalPages = Math.Max(1, page - 1) };
            }

            var result = new CatalogPageResult
            {
                Page = page,
                TotalPages = ParsePageCount(html, path, page)
            };

            var status = string.Equals(section != null ? section.Id : string.Empty, CatalogSections.Ongoing.Id, StringComparison.OrdinalIgnoreCase)
                ? "Онгоинг"
                : string.Empty;

            var index = 0;
            foreach (Match match in ListCardRegex.Matches(html))
            {
                var entry = ParseListCard(match.Groups["body"].Value, status, (page - 1) * CardsPerPage + index + 1);
                if (entry != null)
                {
                    result.Items.Add(entry);
                }

                index++;
            }

            return result;
        }

        /// <summary>
        /// Сайт отдаёт только ссылку на следующую страницу, поэтому общее число
        /// страниц наращиваем по факту: есть «следующая» — текущая + 1.
        /// </summary>
        private static int ParsePageCount(string html, string path, int page)
        {
            var rx = new Regex(
                "/" + Regex.Escape(path) + @"/(?<num>\d+)(?:/|[""?#]|$)",
                RegexOptions.IgnoreCase);

            var max = rx.Matches(html)
                .Cast<Match>()
                .Select(m => int.TryParse(m.Groups["num"].Value, out var n) ? n : 0)
                .Where(n => n > 0)
                .DefaultIfEmpty(0)
                .Max();

            return Math.Max(page, max);
        }

        private static string FindTitleUrl(string body)
        {
            foreach (Match match in Regex.Matches(body, @"href=""(?<url>/anime/[^""#]+)""", RegexOptions.IgnoreCase))
            {
                var url = match.Groups["url"].Value;
                if (url.StartsWith("/anime/genre/", StringComparison.OrdinalIgnoreCase) ||
                    url.StartsWith("/anime/season/", StringComparison.OrdinalIgnoreCase) ||
                    url.StartsWith("/anime/type/", StringComparison.OrdinalIgnoreCase) ||
                    url.StartsWith("/anime/status/", StringComparison.OrdinalIgnoreCase) ||
                    url.StartsWith("/anime/random", StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }

                return url;
            }

            return string.Empty;
        }

        private static string FindCover(string body)
        {
            var img = Regex.Match(body, @"<img[^>]*>", RegexOptions.IgnoreCase);
            if (!img.Success)
            {
                return string.Empty;
            }

            var src = Regex.Match(img.Value, @"src=""(?<v>[^""]+)""", RegexOptions.IgnoreCase);
            return src.Success ? TextUtil.AbsoluteUrl(BaseUrl, src.Groups["v"].Value) : string.Empty;
        }

        private CatalogEntry ParseListCard(string body, string status, int position)
        {
            var url = FindTitleUrl(body);
            if (string.IsNullOrEmpty(url))
            {
                return null;
            }

            var titleMatch = Regex.Match(
                body,
                @"class=""ani-list__item-title[^""]*""[^>]*>(?<body>[\s\S]*?)</div>",
                RegexOptions.IgnoreCase);

            var title = titleMatch.Success ? TextUtil.StripTags(titleMatch.Groups["body"].Value) : string.Empty;
            if (string.IsNullOrWhiteSpace(title))
            {
                var alt = Regex.Match(body, @"<img[^>]*alt=""(?<v>[^""]*)""", RegexOptions.IgnoreCase);
                title = alt.Success ? TextUtil.Decode(alt.Groups["v"].Value) : string.Empty;
            }

            if (string.IsNullOrWhiteSpace(title))
            {
                return null;
            }

            var typeMatch = Regex.Match(
                body,
                @"href=""/anime/type/[^""]+""[^>]*>(?<v>[^<]*)</a>",
                RegexOptions.IgnoreCase);

            var yearMatch = Regex.Match(
                body,
                @"href=""/anime/season/(?<v>\d{4})""",
                RegexOptions.IgnoreCase);

            return new CatalogEntry
            {
                SourceId = Id,
                SourceName = Name,
                Title = title,
                Url = TextUtil.AbsoluteUrl(BaseUrl, url),
                CoverUrl = FindCover(body),
                Status = status,
                EpisodeLabel = string.Empty,
                Year = yearMatch.Success ? yearMatch.Groups["v"].Value : string.Empty,
                SeasonLabel = typeMatch.Success ? TextUtil.Decode(typeMatch.Groups["v"].Value) : string.Empty,
                Position = position
            };
        }

        private CatalogEntry ParseGridCard(string body, int position)
        {
            var url = FindTitleUrl(body);
            if (string.IsNullOrEmpty(url))
            {
                return null;
            }

            var titleMatch = Regex.Match(
                body,
                @"class=""ani-grid__item-title[^""]*""[^>]*>(?<body>[\s\S]*?)</div>",
                RegexOptions.IgnoreCase);

            var title = titleMatch.Success ? TextUtil.StripTags(titleMatch.Groups["body"].Value) : string.Empty;
            if (string.IsNullOrWhiteSpace(title))
            {
                var alt = Regex.Match(body, @"<img[^>]*alt=""(?<v>[^""]*)""", RegexOptions.IgnoreCase);
                title = alt.Success ? TextUtil.Decode(alt.Groups["v"].Value) : string.Empty;
            }

            if (string.IsNullOrWhiteSpace(title))
            {
                return null;
            }

            var year = string.Empty;
            var type = string.Empty;
            foreach (Match meta in Regex.Matches(
                body,
                @"<span[^>]*class=""ani-grid__item-genres__link""[^>]*>(?<v>[^<]*)</span>",
                RegexOptions.IgnoreCase))
            {
                var value = TextUtil.Decode(meta.Groups["v"].Value);
                if (Regex.IsMatch(value, @"^(19|20)\d{2}$"))
                {
                    year = value;
                }
                else if (!string.IsNullOrEmpty(value))
                {
                    type = value;
                }
            }

            return new CatalogEntry
            {
                SourceId = Id,
                SourceName = Name,
                Title = title,
                Url = TextUtil.AbsoluteUrl(BaseUrl, url),
                CoverUrl = FindCover(body),
                Status = string.Empty,
                EpisodeLabel = string.Empty,
                Year = year,
                SeasonLabel = type,
                Position = position
            };
        }

        /* ----------------------------- Поиск ----------------------------- */

        public async Task<IReadOnlyList<CatalogEntry>> SearchAsync(string query, CancellationToken ct)
        {
            var result = new List<CatalogEntry>();
            if (string.IsNullOrWhiteSpace(query) || query.Trim().Length < 2)
            {
                return result;
            }

            var url = BaseUrl + "search/all?q=" + Uri.EscapeDataString(query.Trim());

            string html;
            try
            {
                html = await Http.GetStringAsync(url, BaseUrl, null, ct).ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                Debug.WriteLine("[animego] search: " + ex.Message);
                return result;
            }

            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var index = 0;
            foreach (Match match in GridCardRegex.Matches(html))
            {
                var entry = ParseGridCard(match.Groups["body"].Value, ++index);
                if (entry != null && seen.Add(entry.Url))
                {
                    result.Add(entry);
                }
            }

            return result;
        }

        /* ----------------------------- Плеер ----------------------------- */

        public async Task<PlaybackInfo> GetPlaybackInfoAsync(string detailUrl, CancellationToken ct)
        {
            var html = await Http.GetStringAsync(detailUrl, BaseUrl, null, ct).ConfigureAwait(false);

            if (AnnouncementUtil.HasAnnouncementStatus(html))
            {
                return new PlaybackInfo
                {
                    SourceId = Id,
                    SiteUrl = detailUrl,
                    Title = ParseTitle(html),
                    Announcement = true
                };
            }

            var loader = Regex.Match(
                html,
                @"data-anime-player-loader-url-value=""(?<url>[^""]+)""",
                RegexOptions.IgnoreCase);

            var animeId = loader.Success
                ? Regex.Match(loader.Groups["url"].Value, @"(?<id>\d+)").Groups["id"].Value
                : Regex.Match(detailUrl, @"-(?<id>\d+)(?:[#?/]|$)").Groups["id"].Value;

            if (string.IsNullOrEmpty(animeId))
            {
                return new PlaybackInfo
                {
                    SourceId = Id,
                    SiteUrl = detailUrl,
                    Title = ParseTitle(html),
                    Notice = "AnimeGO пока не добавил видео для этого тайтла."
                };
            }

            string content;
            try
            {
                content = await LoadPlayerContentAsync(animeId, detailUrl, ct).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                throw;
            }
            catch (Exception ex)
            {
                Debug.WriteLine("[animego] player: " + ex.Message);
                return new PlaybackInfo
                {
                    SourceId = Id,
                    SiteUrl = detailUrl,
                    Title = ParseTitle(html),
                    Notice = "AnimeGO пока не добавил видео для этого тайтла."
                };
            }

            var providers = ParseProviders(content);

            // Сколько серий заявлено на странице (по расписанию серий).
            var expectedEpisodes = 0;
            foreach (Match number in Regex.Matches(html, @"data-number=""(?<n>\d+)"""))
            {
                int value;
                if (int.TryParse(number.Groups["n"].Value, out value) && value > expectedEpisodes)
                {
                    expectedEpisodes = value;
                }
            }

            var info = new PlaybackInfo
            {
                SourceId = Id,
                SiteUrl = detailUrl,
                Title = ParseTitle(html)
            };

            if (providers.Count > 0)
            {
                // Встроенный плеер сайта — запасной вариант, если поток не откроется.
                var fallback = providers.FirstOrDefault(p =>
                                   string.Equals(p.Slug, "kodik", StringComparison.OrdinalIgnoreCase))
                               ?? providers.FirstOrDefault(p =>
                                   string.Equals(p.Slug, "aniboom", StringComparison.OrdinalIgnoreCase))
                               ?? providers[0];

                if (!string.IsNullOrEmpty(fallback.Url))
                {
                    _detailEmbed[detailUrl] = fallback.Url;
                }

                // CVH — прямые потоки для нашего плеера. На странице может быть
                // несколько CVH-плееров (озвучек): собираем серии со всех.
                var cvhProviders = providers
                    .Where(p => string.Equals(p.Slug, "cvh", StringComparison.OrdinalIgnoreCase) &&
                                !string.IsNullOrEmpty(p.Url))
                    .ToList();

                if (cvhProviders.Count > 0)
                {
                    var merged = new Playlist { TitleName = info.Title, IsSerial = true };
                    var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                    CvhTarget first = null;

                    foreach (var provider in cvhProviders)
                    {
                        ct.ThrowIfCancellationRequested();

                        var target = await TryLoadCvhAsync(provider.Url, detailUrl, ct).ConfigureAwait(false);
                        if (target == null)
                        {
                            continue;
                        }

                        if (first == null)
                        {
                            first = target;
                        }

                        var probe = new PlaybackInfo
                        {
                            SiteUrl = info.SiteUrl,
                            Title = info.Title,
                            TitleId = target.TitleId,
                            PublisherId = target.PublisherId,
                            Aggregator = target.Aggregator
                        };

                        var playlist = await TryLoadPlaylistAsync(probe, ct).ConfigureAwait(false);
                        if (playlist == null || playlist.Items.Count == 0)
                        {
                            continue;
                        }

                        merged.IsSerial = playlist.IsSerial;
                        foreach (var item in playlist.Items)
                        {
                            if (seen.Add(item.VkId))
                            {
                                merged.Items.Add(item);
                            }
                        }
                    }

                    if (merged.Items.Count > 0 && first != null)
                    {
                        // Если плейлист источника короче списка серий на странице —
                        // сначала пробуем Kodik нативно (наш плеер), затем встроенный плеер.
                        if (expectedEpisodes > 0 && CountPlaylistEpisodes(merged) < expectedEpisodes)
                        {
                            if (string.Equals(fallback.Slug, "kodik", StringComparison.OrdinalIgnoreCase) &&
                                !string.IsNullOrEmpty(fallback.Url))
                            {
                                var kodik = await KodikClient.LoadAsync(fallback.Url, info.Title, ct).ConfigureAwait(false);
                                if (kodik != null && CountKodikEpisodes(kodik) > CountPlaylistEpisodes(merged))
                                {
                                    _kodik[detailUrl] = kodik;
                                    info.Aggregator = "kodik";
                                    return info;
                                }
                            }

                            if (!string.IsNullOrEmpty(fallback.Url))
                            {
                                // Нативный плейлист короче списка серий: чтобы все
                                // серии остались доступны, показываем плеер источника.
                                info.EmbedUrl = fallback.Url;
                                return info;
                            }
                        }

                        // Если на странице есть Kodik и у него серий больше — играем Kodik.
                        if (string.Equals(fallback.Slug, "kodik", StringComparison.OrdinalIgnoreCase) &&
                            !string.IsNullOrEmpty(fallback.Url))
                        {
                            var kodik = await KodikClient.LoadAsync(fallback.Url, info.Title, ct).ConfigureAwait(false);
                            if (kodik != null && CountKodikEpisodes(kodik) > CountPlaylistEpisodes(merged))
                            {
                                _kodik[detailUrl] = kodik;
                                info.Aggregator = "kodik";
                                return info;
                            }
                        }

                        info.TitleId = first.TitleId;
                        info.PublisherId = first.PublisherId;
                        info.Aggregator = first.Aggregator;
                        _playlists[detailUrl] = merged;
                        RegisterFallback(merged, fallback.Url);
                        return info;
                    }

                    // CVH-плееры есть, но видео в них нет — переходим к встроенному.
                    info.TitleId = null;
                    info.PublisherId = null;
                    info.Aggregator = null;
                }

                // Иначе — встроенный плеер сайта (Kodik / AniBoom).
                if (string.Equals(fallback.Slug, "kodik", StringComparison.OrdinalIgnoreCase))
                {
                    var kodik = await KodikClient.LoadAsync(fallback.Url, info.Title, ct).ConfigureAwait(false);
                    if (kodik != null)
                    {
                        _kodik[detailUrl] = kodik;
                        info.Aggregator = "kodik";
                        return info;
                    }
                }

                info.EmbedUrl = fallback.Url;
                return info;
            }

            if (AnnouncementUtil.HasYoutubeTrailer(html))
            {
                info.Announcement = true;
                return info;
            }

            info.Notice = "AnimeGO пока не добавил видео для этого тайтла.";
            return info;
        }

        private void RegisterFallback(Playlist playlist, string embed)
        {
            if (playlist == null || string.IsNullOrEmpty(embed))
            {
                return;
            }

            foreach (var item in playlist.Items)
            {
                if (!string.IsNullOrEmpty(item.VkId))
                {
                    _fallbackByVk[item.VkId] = embed;
                }
            }
        }

        private static string ParseTitle(string html)
        {
            var h1 = Regex.Match(html, @"<h1[^>]*>(?<t>[\s\S]*?)</h1>", RegexOptions.IgnoreCase);
            if (h1.Success)
            {
                var text = TextUtil.StripTags(h1.Groups["t"].Value);
                if (!string.IsNullOrWhiteSpace(text))
                {
                    return text;
                }
            }

            var og = Regex.Match(
                html,
                @"<meta\s+property=""og:title""\s+content=""(?<v>[^""]*)""",
                RegexOptions.IgnoreCase);

            return og.Success ? TextUtil.Decode(og.Groups["v"].Value) : string.Empty;
        }

        /// <summary>Забирает JSON плеера сайта и возвращает HTML-содержимое.</summary>
        private async Task<string> LoadPlayerContentAsync(string animeId, string detailUrl, CancellationToken ct)
        {
            var url = BaseUrl + "player/" + Uri.EscapeDataString(animeId);

            using (var request = new System.Net.Http.HttpRequestMessage(System.Net.Http.HttpMethod.Get, url))
            {
                request.Headers.TryAddWithoutValidation("X-Requested-With", "XMLHttpRequest");
                request.Headers.Referrer = new Uri(detailUrl);

                using (var response = await Http.SendAsync(request, ct).ConfigureAwait(false))
                {
                    response.EnsureSuccessStatusCode();
                    var json = await response.Content.ReadAsStringAsync().ConfigureAwait(false);
                    var root = _json.Deserialize<Dictionary<string, object>>(json);
                    var data = JsonUtil.GetDictionary(root, "data");
                    var content = JsonUtil.GetString(data, "content");

                    if (string.IsNullOrWhiteSpace(content))
                    {
                        throw new InvalidOperationException("AnimeGO: плеер не вернул разметку.");
                    }

                    return content;
                }
            }
        }

        private sealed class PlayerProvider
        {
            public string Slug { get; set; }
            public string Url { get; set; }
            public string Voice { get; set; }
        }

        private static List<PlayerProvider> ParseProviders(string content)
        {
            var result = new List<PlayerProvider>();

            foreach (Match match in ProviderRegex.Matches(content))
            {
                var attrs = match.Groups["attrs"].Value;
                var url = TextUtil.Decode(GetAttribute(attrs, "data-player"));
                if (string.IsNullOrEmpty(url))
                {
                    continue;
                }

                result.Add(new PlayerProvider
                {
                    Slug = GetAttribute(attrs, "data-provider-slug"),
                    Url = TextUtil.AbsoluteUrl(BaseUrl, url),
                    Voice = TextUtil.Decode(GetAttribute(attrs, "data-translation-title"))
                });
            }

            return result;
        }

        private static string GetAttribute(string attrs, string name)
        {
            var match = Regex.Match(attrs, name + @"=""(?<value>[^""]*)""", RegexOptions.IgnoreCase);
            return match.Success ? match.Groups["value"].Value.Trim() : string.Empty;
        }

        private sealed class CvhTarget
        {
            public string TitleId { get; set; }
            public string PublisherId { get; set; }
            public string Aggregator { get; set; }
        }

        /// <summary>Забирает идентификаторы CVH из iframe-страницы плеера.</summary>
        private async Task<CvhTarget> TryLoadCvhAsync(string embedUrl, string detailUrl, CancellationToken ct)
        {
            try
            {
                var embed = await Http.GetStringAsync(embedUrl, detailUrl, null, ct).ConfigureAwait(false);

                var tag = Regex.Match(embed, @"<video-player(?<attrs>[\s\S]*?)>", RegexOptions.IgnoreCase);
                if (!tag.Success)
                {
                    return null;
                }

                var attrs = tag.Groups["attrs"].Value;
                var titleId = GetAttribute(attrs, "data-title-id");
                var publisherId = GetAttribute(attrs, "data-publisher-id");
                if (string.IsNullOrEmpty(titleId) || string.IsNullOrEmpty(publisherId))
                {
                    return null;
                }

                var aggregator = GetAttribute(attrs, "data-aggregator");

                return new CvhTarget
                {
                    TitleId = titleId,
                    PublisherId = publisherId,
                    Aggregator = string.IsNullOrEmpty(aggregator) ? "mali" : aggregator
                };
            }
            catch (Exception ex)
            {
                Debug.WriteLine("[animego] cvh: " + ex.Message);
                return null;
            }
        }

        public async Task<Playlist> GetPlaylistAsync(PlaybackInfo info, CancellationToken ct)
        {
            if (info == null)
            {
                return new Playlist { IsSerial = true };
            }

            if (_playlists.TryGetValue(info.SiteUrl ?? string.Empty, out var cached))
            {
                return cached;
            }

            if (_kodik.TryGetValue(info.SiteUrl ?? string.Empty, out var kodik))
            {
                var kodikPlaylist = BuildKodikPlaylist(kodik, info.Title);
                _playlists[info.SiteUrl ?? string.Empty] = kodikPlaylist;

                if (_detailEmbed.TryGetValue(info.SiteUrl ?? string.Empty, out var embed))
                {
                    RegisterFallback(kodikPlaylist, embed);
                }

                return kodikPlaylist;
            }

            if (string.IsNullOrEmpty(info.TitleId) || string.IsNullOrEmpty(info.PublisherId))
            {
                // Встроенный плеер: список серий ведёт сам плеер источника.
                return new Playlist { TitleName = info.Title, IsSerial = true };
            }

            var playlist = await TryLoadPlaylistAsync(info, ct).ConfigureAwait(false);
            return playlist ?? new Playlist { TitleName = info.Title, IsSerial = true };
        }

        private static int CountPlaylistEpisodes(Playlist playlist)
        {
            if (playlist == null || playlist.Items.Count == 0)
            {
                return 0;
            }

            return playlist.Items
                .Select(item => item.Season + ":" + item.Episode)
                .Distinct()
                .Count();
        }

        private static int CountKodikEpisodes(KodikClient.KodikSerial serial)
        {
            if (serial == null)
            {
                return 0;
            }

            return serial.Translations
                .SelectMany(translation => translation.Episodes)
                .Select(episode => episode.Number)
                .Distinct()
                .Count();
        }

        private static Playlist BuildKodikPlaylist(KodikClient.KodikSerial serial, string title)
        {
            var playlist = new Playlist
            {
                TitleName = title,
                IsSerial = serial.IsSerial
            };

            foreach (var translation in serial.Translations)
            {
                foreach (var episode in translation.Episodes)
                {
                    playlist.Items.Add(new PlaylistItem
                    {
                        VkId = KodikClient.Encode(translation.PageUrl, episode.Id, episode.Hash),
                        Name = episode.Title,
                        VoiceStudio = translation.Title,
                        VoiceType = string.Empty,
                        Season = translation.Season,
                        Episode = episode.Number
                    });
                }
            }

            return playlist;
        }

        private async Task<Playlist> TryLoadPlaylistAsync(PlaybackInfo info, CancellationToken ct)
        {
            try
            {
                var playlist = new Playlist
                {
                    TitleName = info.Title,
                    IsSerial = true
                };

                var url = string.Format(
                    CultureInfo.InvariantCulture,
                    "{0}/player/sv/playlist?pub={1}&id={2}&aggr={3}&inct=true",
                    PlayerApi,
                    Uri.EscapeDataString(info.PublisherId),
                    Uri.EscapeDataString(info.TitleId),
                    Uri.EscapeDataString(info.Aggregator ?? "mali"));

                var json = await Http.GetStringAsync(url, info.SiteUrl, BaseUrl.TrimEnd('/'), ct).ConfigureAwait(false);
                var root = _json.Deserialize<Dictionary<string, object>>(json);

                playlist.IsSerial = JsonUtil.GetBool(root, "isSerial");

                foreach (var item in JsonUtil.GetList(root, "items"))
                {
                    var vkId = JsonUtil.GetString(item, "vkId");
                    if (string.IsNullOrWhiteSpace(vkId))
                    {
                        continue;
                    }

                    playlist.Items.Add(new PlaylistItem
                    {
                        CvhId = JsonUtil.GetString(item, "cvhId"),
                        Name = JsonUtil.GetString(item, "name"),
                        VkId = vkId,
                        VoiceStudio = JsonUtil.GetString(item, "voiceStudio"),
                        VoiceType = JsonUtil.GetString(item, "voiceType"),
                        Season = JsonUtil.GetInt(item, "season"),
                        Episode = JsonUtil.GetInt(item, "episode")
                    });
                }

                return playlist;
            }
            catch (Exception ex)
            {
                Debug.WriteLine("[animego] playlist: " + ex.Message);
                return null;
            }
        }

        public async Task<VideoSources> GetVideoSourcesAsync(string vkId, CancellationToken ct)
        {
            try
            {
                var sources = await LoadSourcesAsync(vkId, ct).ConfigureAwait(false);
                if (sources != null &&
                    (sources.Qualities.Count > 0 || !string.IsNullOrEmpty(sources.EmbedUrl)))
                {
                    return sources;
                }
            }
            catch (Exception ex)
            {
                Debug.WriteLine("[animego] sources: " + ex.Message);
                if (!_fallbackByVk.ContainsKey(vkId))
                {
                    throw;
                }
            }

            if (_fallbackByVk.TryGetValue(vkId, out var embed))
            {
                return new VideoSources { EmbedUrl = embed };
            }

            return new VideoSources();
        }

        private async Task<VideoSources> LoadSourcesAsync(string vkId, CancellationToken ct)
        {
            if (KodikClient.IsKodik(vkId))
            {
                return await KodikClient.GetSourcesAsync(vkId, ct).ConfigureAwait(false);
            }

            var sources = new VideoSources();
            if (string.IsNullOrWhiteSpace(vkId))
            {
                return sources;
            }

            if (vkId.StartsWith("http", StringComparison.OrdinalIgnoreCase))
            {
                sources.EmbedUrl = vkId;
                return sources;
            }

            var url = PlayerApi + "/player/sv/video/" + Uri.EscapeDataString(vkId);
            var json = await Http.GetStringAsync(url, BaseUrl, BaseUrl.TrimEnd('/'), ct).ConfigureAwait(false);
            var root = _json.Deserialize<Dictionary<string, object>>(json);

            var streams = JsonUtil.GetDictionary(root, "sources");
            sources.ThumbUrl = JsonUtil.GetString(root, "thumbUrl");
            sources.Duration = JsonUtil.GetDouble(root, "duration");

            foreach (var quality in QualityMap)
            {
                var streamUrl = JsonUtil.GetString(streams, quality.Key);
                if (string.IsNullOrWhiteSpace(streamUrl))
                {
                    continue;
                }

                sources.Qualities.Add(new VideoQuality
                {
                    Key = quality.Key,
                    Label = quality.Label,
                    Height = quality.Height,
                    Url = NormalizeStreamUrl(streamUrl)
                });
            }

            // Лучшее доступное качество — первым.
            sources.Qualities.Sort((a, b) => b.Height.CompareTo(a.Height));
            return sources;
        }

        /// <summary>
        /// CVH иногда отдаёт ссылку okcdn.ru без завершающего параметра, и CDN
        /// отвечает 400. Добавляем безопасный хвост — ссылка начинает играть.
        /// </summary>
        private static string NormalizeStreamUrl(string url)
        {
            if (string.IsNullOrWhiteSpace(url) ||
                url.IndexOf("okcdn.ru", StringComparison.OrdinalIgnoreCase) < 0 ||
                url.IndexOf("_=1", StringComparison.OrdinalIgnoreCase) >= 0)
            {
                return url;
            }

            return url + (url.IndexOf('?') >= 0 ? "&" : "?") + "_=1";
        }

        /* ----------------------------- Описание ----------------------------- */

        public async Task<string> GetDescriptionAsync(string detailUrl, CancellationToken ct)
        {
            try
            {
                var html = await Http.GetStringAsync(detailUrl, BaseUrl, null, ct).ConfigureAwait(false);

                var block = Regex.Match(
                    html,
                    @"(?s)<script[^>]*application/ld\+json[^>]*>(?<body>[\s\S]*?)</script>",
                    RegexOptions.IgnoreCase);

                if (block.Success)
                {
                    try
                    {
                        var root = _json.Deserialize<Dictionary<string, object>>(block.Groups["body"].Value);
                        var text = JsonUtil.GetString(root, "description");
                        if (!string.IsNullOrWhiteSpace(text))
                        {
                            return Trim(text, 4000);
                        }
                    }
                    catch (Exception ex)
                    {
                        Debug.WriteLine("[animego] description json: " + ex.Message);
                    }
                }

                var og = Regex.Match(
                    html,
                    @"<meta\s+property=""og:description""\s+content=""(?<v>[^""]*)""",
                    RegexOptions.IgnoreCase);

                return Trim(og.Success ? TextUtil.Decode(og.Groups["v"].Value) : string.Empty, 4000);
            }
            catch (Exception ex)
            {
                Debug.WriteLine("[animego] description: " + ex.Message);
                return string.Empty;
            }
        }

        private static string Trim(string text, int limit)
        {
            if (string.IsNullOrWhiteSpace(text))
            {
                return string.Empty;
            }

            text = text.Trim();
            return text.Length <= limit ? text : text.Substring(0, limit).TrimEnd() + "…";
        }
    }
}
