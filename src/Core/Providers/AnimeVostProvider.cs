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
    /// Источник animevost.lol.
    /// Каталог — HTML-страницы разделов, плеер — публичный API cdnvideohub,
    /// который использует сам сайт.
    /// </summary>
    public sealed class AnimeVostProvider : IAnimeProvider
    {
        private const string PlayerApi = "https://plapi.cdnvideohub.com/api/v1";
        private const int CardsPerPage = 20;

        private static readonly Regex CardRegex = new Regex(
            @"<article\s+class=""tcard"">(?<card>[\s\S]*?)</article>",
            RegexOptions.Compiled | RegexOptions.IgnoreCase);

        private static readonly Regex PageNumberRegex = new Regex(
            @"/page/(?<num>\d+)/",
            RegexOptions.Compiled | RegexOptions.IgnoreCase);

        private static readonly Regex MetaSpanRegex = new Regex(
            @"<span[^>]*>(?<text>[^<]*)</span>",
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
            get { return "animevost"; }
        }

        public string Name
        {
            get { return "AnimeVost"; }
        }

        public IReadOnlyList<CatalogSection> Sections
        {
            get { return CatalogSections.All; }
        }

        private static string SectionUrl(string sectionId)
        {
            if (string.Equals(sectionId, CatalogSections.Films.Id, StringComparison.OrdinalIgnoreCase))
            {
                return "https://animevost.lol/animefilms/";
            }

            if (string.Equals(sectionId, CatalogSections.Series.Id, StringComparison.OrdinalIgnoreCase))
            {
                return "https://animevost.lol/anime-serialy/";
            }

            return "https://animevost.lol/ongoingi/";
        }

        public async Task<CatalogPageResult> GetCatalogPageAsync(CatalogSection section, int page, CancellationToken ct)
        {
            if (page < 1)
            {
                page = 1;
            }

            var sectionUrl = SectionUrl(section != null ? section.Id : CatalogSections.Ongoing.Id);
            var url = page == 1 ? sectionUrl : sectionUrl + "page/" + page + "/";

            string html;
            try
            {
                html = await Http.GetStringAsync(url, sectionUrl, null, ct).ConfigureAwait(false);
            }
            catch (System.Net.Http.HttpRequestException ex)
            {
                // 404 = страницы больше нет — это нормальный конец каталога.
                if (ex.Message.IndexOf("404", StringComparison.Ordinal) >= 0)
                {
                    return new CatalogPageResult { Page = page, TotalPages = Math.Max(1, page - 1) };
                }

                throw;
            }

            var result = new CatalogPageResult
            {
                Page = page,
                TotalPages = ParsePageCount(html)
            };

            var index = 0;
            foreach (Match match in CardRegex.Matches(html))
            {
                var entry = ParseCard(match.Groups["card"].Value, page, index);
                if (entry != null)
                {
                    result.Items.Add(entry);
                }

                index++;
            }

            return result;
        }

        private int ParsePageCount(string html)
        {
            var pagesBlock = Regex.Match(
                html,
                @"class=""pagination__pages[^""]*""(?<body>[\s\S]*?)</div>",
                RegexOptions.IgnoreCase);

            if (!pagesBlock.Success)
            {
                return 1;
            }

            var numbers = PageNumberRegex.Matches(pagesBlock.Groups["body"].Value)
                .Cast<Match>()
                .Select(m => int.TryParse(m.Groups["num"].Value, out var n) ? n : 0)
                .Where(n => n > 0)
                .ToList();

            return numbers.Count == 0 ? 1 : Math.Max(numbers.Max(), 1);
        }

        private CatalogEntry ParseCard(string card, int page, int index)
        {
            var link = Regex.Match(card, @"href=""(?<url>[^""]+)""", RegexOptions.IgnoreCase);
            if (!link.Success)
            {
                return null;
            }

            var titleMatch = Regex.Match(
                card,
                @"class=""tcard__title""[^>]*>\s*<a[^>]*>(?<title>[\s\S]*?)</a>",
                RegexOptions.IgnoreCase);

            var imgMatch = Regex.Match(card, @"<img[^>]*>", RegexOptions.IgnoreCase | RegexOptions.Singleline);
            var cover = string.Empty;
            var alt = string.Empty;
            if (imgMatch.Success)
            {
                var srcAttr = Regex.Match(imgMatch.Value, @"src=""(?<src>[^""]+)""", RegexOptions.IgnoreCase);
                var altAttr = Regex.Match(imgMatch.Value, @"alt=""(?<alt>[^""]*)""", RegexOptions.IgnoreCase);
                cover = srcAttr.Success
                    ? TextUtil.AbsoluteUrl("https://animevost.lol/", srcAttr.Groups["src"].Value)
                    : string.Empty;
                alt = altAttr.Success ? TextUtil.Decode(altAttr.Groups["alt"].Value) : string.Empty;
            }

            var title = titleMatch.Success ? TextUtil.StripTags(titleMatch.Groups["title"].Value) : alt;
            if (string.IsNullOrWhiteSpace(title))
            {
                return null;
            }

            var statusMatch = Regex.Match(
                card,
                @"class=""tcard__status""[^>]*>(?<text>[\s\S]*?)</span>",
                RegexOptions.IgnoreCase);

            var episodeMatch = Regex.Match(
                card,
                @"class=""tcard__ep""[^>]*>(?<text>[\s\S]*?)</span>",
                RegexOptions.IgnoreCase);

            var metaMatch = Regex.Match(
                card,
                @"class=""tcard__meta""[^>]*>(?<body>[\s\S]*?)</div>",
                RegexOptions.IgnoreCase);

            var year = string.Empty;
            var season = string.Empty;
            if (metaMatch.Success)
            {
                var spans = MetaSpanRegex.Matches(metaMatch.Groups["body"].Value)
                    .Cast<Match>()
                    .Select(m => TextUtil.Decode(m.Groups["text"].Value))
                    .Where(s => !string.IsNullOrWhiteSpace(s))
                    .ToList();

                if (spans.Count > 0)
                {
                    year = spans[0];
                }

                if (spans.Count > 1)
                {
                    season = spans[1];
                }
            }

            return new CatalogEntry
            {
                SourceId = Id,
                SourceName = Name,
                Title = title,
                Url = TextUtil.AbsoluteUrl("https://animevost.lol/", link.Groups["url"].Value),
                CoverUrl = cover,
                Status = statusMatch.Success ? TextUtil.Decode(statusMatch.Groups["text"].Value) : string.Empty,
                EpisodeLabel = episodeMatch.Success ? TextUtil.Decode(episodeMatch.Groups["text"].Value) : string.Empty,
                Year = year,
                SeasonLabel = season,
                Position = (page - 1) * CardsPerPage + index + 1
            };
        }

        /// <summary>Поиск по всему сайту через встроенный поиск DLE (со всеми страницами выдачи).</summary>
        public async Task<IReadOnlyList<CatalogEntry>> SearchAsync(string query, CancellationToken ct)
        {
            var result = new List<CatalogEntry>();
            if (string.IsNullOrWhiteSpace(query) || query.Trim().Length < 2)
            {
                return result;
            }

            var encoded = Uri.EscapeDataString(query.Trim());
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var index = 0;

            for (var page = 1; page <= 40; page++)
            {
                ct.ThrowIfCancellationRequested();

                var url = "https://animevost.lol/index.php?do=search&subaction=search" +
                          "&search_start=" + page + "&full_search=0&story=" + encoded;

                string html;
                try
                {
                    html = await Http.GetStringAsync(url, "https://animevost.lol/", null, ct).ConfigureAwait(false);
                }
                catch (Exception ex)
                {
                    Debug.WriteLine("[animevost] search page " + page + ": " + ex.Message);
                    break;
                }

                var cards = CardRegex.Matches(html);
                if (cards.Count == 0)
                {
                    break;
                }

                var added = 0;
                foreach (Match match in cards)
                {
                    var entry = ParseCard(match.Groups["card"].Value, 1, index);
                    index++;

                    if (entry == null || !seen.Add(entry.Url))
                    {
                        continue;
                    }

                    result.Add(entry);
                    added++;
                }

                if (added == 0)
                {
                    break;
                }
            }

            return result;
        }

        /// <summary>Описание (сюжет) со страницы тайтла.</summary>
        public async Task<string> GetDescriptionAsync(string detailUrl, CancellationToken ct)
        {
            try
            {
                var html = await Http.GetStringAsync(detailUrl, "https://animevost.lol/", null, ct)
                    .ConfigureAwait(false);

                var block = Regex.Match(
                    html,
                    @"<div\s+class=""sect__content[^""]*""[^>]*>(?<body>[\s\S]*?)</div>",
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

                return Trim(text, 4000);
            }
            catch (Exception ex)
            {
                Debug.WriteLine("[animevost] description: " + ex.Message);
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

        public async Task<PlaybackInfo> GetPlaybackInfoAsync(string detailUrl, CancellationToken ct)
        {
            var html = await Http.GetStringAsync(detailUrl, "https://animevost.lol/", null, ct).ConfigureAwait(false);

            var ogTitle = Regex.Match(
                html,
                @"<meta\s+property=""og:title""\s+content=""(?<title>[^""]*)""",
                RegexOptions.IgnoreCase);

            var info = new PlaybackInfo
            {
                SourceId = Id,
                SiteUrl = detailUrl,
                Title = ogTitle.Success ? TextUtil.Decode(ogTitle.Groups["title"].Value) : string.Empty
            };

            // У анонса на странице источника явно указан статус «Анонс».
            if (AnnouncementUtil.HasAnnouncementStatus(html))
            {
                info.Announcement = true;
                return info;
            }

            var embed = FindEmbedUrl(html);
            if (!string.IsNullOrEmpty(embed))
            {
                _detailEmbed[detailUrl] = embed;
            }

            var playerTag = Regex.Match(
                html,
                @"<video-player(?<attrs>[\s\S]*?)>",
                RegexOptions.IgnoreCase);

            if (playerTag.Success)
            {
                var attrs = playerTag.Groups["attrs"].Value;
                var titleId = GetAttribute(attrs, "data-title-id");
                var publisherId = GetAttribute(attrs, "data-publisher-id");
                var aggregator = GetAttribute(attrs, "data-aggregator");

                if (!string.IsNullOrEmpty(titleId) && !string.IsNullOrEmpty(publisherId))
                {
                    info.TitleId = titleId;
                    info.PublisherId = publisherId;
                    info.Aggregator = string.IsNullOrEmpty(aggregator) ? "mali" : aggregator;

                    var playlist = await TryLoadPlaylistAsync(info, ct).ConfigureAwait(false);
                    if (playlist != null && playlist.Items.Count > 0)
                    {
                        _playlists[detailUrl] = playlist;
                        RegisterFallback(playlist, embed);
                        return info;
                    }

                    // Основной плеер доступен не всегда (часть серий скрыта по региону) —
                    // пробуем второй, встроенный плеер со страницы.
                    info.TitleId = null;
                    info.PublisherId = null;
                    info.Aggregator = null;
                }
            }

            if (!string.IsNullOrEmpty(embed))
            {
                if (embed.IndexOf("kodikplayer.com", StringComparison.OrdinalIgnoreCase) >= 0)
                {
                    var kodik = await KodikClient.LoadAsync(embed, info.Title, ct).ConfigureAwait(false);
                    if (kodik != null)
                    {
                        _kodik[detailUrl] = kodik;
                        info.Aggregator = "kodik";
                        return info;
                    }
                }

                // Если Kodik разобрать не удалось — показываем встроенный плеер.
                info.EmbedUrl = embed;
                return info;
            }

            // Плеер не отдал поток. Если вместо него на странице трейлер с YouTube —
            // это анонс; иначе это ошибка источника, её показываем с «Повторить».
            if (AnnouncementUtil.HasYoutubeTrailer(html))
            {
                info.Announcement = true;
                return info;
            }

            throw new InvalidOperationException("AnimeVost: источник не отдал видео для этого тайтла.");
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

        /// <summary>Второй плеер страницы (обычно Kodik) — используется, если CVH пуст.</summary>
        private static string FindEmbedUrl(string html)
        {
            var start = html.IndexOf("id=\"player\"", StringComparison.OrdinalIgnoreCase);
            var end = start >= 0
                ? html.IndexOf("page__complaint", start, StringComparison.OrdinalIgnoreCase)
                : -1;

            var block = start >= 0
                ? html.Substring(start, (end > start ? end : Math.Min(html.Length, start + 12000)) - start)
                : html;

            var urls = new List<string>();
            foreach (Match match in Regex.Matches(
                block,
                @"<iframe[^>]*(?:data-src|src)=""(?<url>[^""]+)""",
                RegexOptions.IgnoreCase))
            {
                var url = TextUtil.Decode(match.Groups["url"].Value);
                if (string.IsNullOrWhiteSpace(url) ||
                    url.StartsWith("about:", StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }

                urls.Add(TextUtil.AbsoluteUrl("https://animevost.lol/", url));
            }

            return urls.FirstOrDefault(url => url.IndexOf("kodik", StringComparison.OrdinalIgnoreCase) >= 0)
                   ?? urls.FirstOrDefault();
        }

        private static string GetAttribute(string attrs, string name)
        {
            var match = Regex.Match(attrs, name + @"\s*=\s*""(?<value>[^""]*)""", RegexOptions.IgnoreCase);
            return match.Success ? match.Groups["value"].Value.Trim() : string.Empty;
        }

        public async Task<Playlist> GetPlaylistAsync(PlaybackInfo info, CancellationToken ct)
        {
            if (info == null)
            {
                return new Playlist();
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

            if (!string.IsNullOrEmpty(info.EmbedUrl) ||
                string.IsNullOrEmpty(info.TitleId) ||
                string.IsNullOrEmpty(info.PublisherId))
            {
                return new Playlist { TitleName = info.Title, IsSerial = true };
            }

            var playlist = await TryLoadPlaylistAsync(info, ct).ConfigureAwait(false);
            return playlist ?? new Playlist { TitleName = info.Title, IsSerial = true };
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
                var url = string.Format(
                    CultureInfo.InvariantCulture,
                    "{0}/player/sv/playlist?pub={1}&id={2}&aggr={3}&inct=true",
                    PlayerApi,
                    Uri.EscapeDataString(info.PublisherId),
                    Uri.EscapeDataString(info.TitleId),
                    Uri.EscapeDataString(info.Aggregator ?? "mali"));

                var json = await Http.GetStringAsync(url, info.SiteUrl, "https://animevost.lol", ct).ConfigureAwait(false);
                var root = _json.Deserialize<Dictionary<string, object>>(json);
                var playlist = new Playlist
                {
                    TitleName = JsonUtil.GetString(root, "titleName"),
                    IsSerial = JsonUtil.GetBool(root, "isSerial")
                };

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
                Debug.WriteLine("[animevost] playlist: " + ex.Message);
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
                Debug.WriteLine("[animevost] sources: " + ex.Message);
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
            var url = PlayerApi + "/player/sv/video/" + Uri.EscapeDataString(vkId);
            var json = await Http.GetStringAsync(url, "https://animevost.lol/", "https://animevost.lol", ct).ConfigureAwait(false);
            var root = _json.Deserialize<Dictionary<string, object>>(json);

            var sources = JsonUtil.GetDictionary(root, "sources");
            var result = new VideoSources
            {
                ThumbUrl = JsonUtil.GetString(root, "thumbUrl"),
                Duration = JsonUtil.GetDouble(root, "duration")
            };

            foreach (var quality in QualityMap)
            {
                var streamUrl = JsonUtil.GetString(sources, quality.Key);
                if (string.IsNullOrWhiteSpace(streamUrl))
                {
                    continue;
                }

                result.Qualities.Add(new VideoQuality
                {
                    Key = quality.Key,
                    Label = quality.Label,
                    Height = quality.Height,
                    Url = streamUrl,
                    Size = JsonUtil.GetLong(root, "size")
                });
            }

            // Отдаём от большего к меньшему, чтобы первым был лучший доступный вариант.
            result.Qualities.Sort((a, b) => b.Height.CompareTo(a.Height));
            return result;
        }
    }
}
