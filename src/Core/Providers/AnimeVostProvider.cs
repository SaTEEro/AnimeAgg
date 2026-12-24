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
    /// Источник AnimeVost и его зеркала.
    /// Каталог — HTML-страницы разделов, плеер — публичный API cdnvideohub,
    /// который использует сам сайт.
    /// </summary>
    public sealed class AnimeVostProvider : IAnimeProvider
    {
        private const string PlayerApi = "https://plapi.cdnvideohub.com/api/v1";
        private const int CardsPerPage = 20;

        // AnimeVost.su — живое зеркало с тем же каталогом и нативным плеером CVH.
        // Официальные v14/org оставляем запасными: их CDN roomfish сейчас не резолвится.
        private static readonly string[] Mirrors =
        {
            "https://www.animevost.su",
            "https://v14.vost.pw",
            "https://animevost.org",
            "https://animevost.lol"
        };

        private static readonly object MirrorLock = new object();
        private static int _mirror;

        private static string CurrentBase
        {
            get
            {
                lock (MirrorLock)
                {
                    return Mirrors[_mirror];
                }
            }
        }

        private static string PathOf(string url)
        {
            if (string.IsNullOrEmpty(url))
            {
                return "/";
            }

            var scheme = url.IndexOf("://", StringComparison.Ordinal);
            if (scheme < 0)
            {
                return url.StartsWith("/", StringComparison.Ordinal) ? url : "/" + url;
            }

            var slash = url.IndexOf('/', scheme + 3);
            return slash < 0 ? "/" : url.Substring(slash);
        }

        /// <summary>Запрос с перебором зеркал сайта.</summary>
        private static Task<string> GetFromMirrorsAsync(
            string path,
            CancellationToken ct,
            Func<string, bool> accept = null)
        {
            return GetFromMirrorsAsync(_ => path, ct, accept);
        }

        private static async Task<string> GetFromMirrorsAsync(
            Func<string, string> pathFor,
            CancellationToken ct,
            Func<string, bool> accept = null)
        {
            Exception last = null;
            int start;

            lock (MirrorLock)
            {
                start = _mirror;
            }

            for (var offset = 0; offset < Mirrors.Length; offset++)
            {
                var index = (start + offset) % Mirrors.Length;
                var baseUrl = Mirrors[index];

                try
                {
                    using (var attempt = CancellationTokenSource.CreateLinkedTokenSource(ct))
                    {
                        attempt.CancelAfter(TimeSpan.FromSeconds(8));

                        var html = await Http.GetStringAsync(baseUrl + pathFor(baseUrl), baseUrl + "/", null, attempt.Token)
                            .ConfigureAwait(false);

                        if (accept != null && !accept(html))
                        {
                            // 200, но это заглушка/челлендж, а не страница сайта.
                            last = new InvalidOperationException("AnimeVost: зеркало " + baseUrl + " вернуло не страницу");
                            Debug.WriteLine("[animevost] " + baseUrl + ": unexpected page");
                            continue;
                        }

                        lock (MirrorLock)
                        {
                            _mirror = index;
                        }

                        return html;
                    }
                }
                catch (Exception ex)
                {
                    if (last == null || ex.Message.IndexOf("404", StringComparison.Ordinal) >= 0)
                    {
                        last = ex;
                    }

                    Debug.WriteLine("[animevost] " + baseUrl + ": " + ex.Message);
                }
            }

            throw last ?? new InvalidOperationException("AnimeVost недоступен");
        }

        private static readonly Regex CardRegex = new Regex(
            @"<article\s+class=""tcard"">(?<card>[\s\S]*?)</article>",
            RegexOptions.Compiled | RegexOptions.IgnoreCase);

        private static readonly Regex SuCardMarkerRegex = new Regex(
            @"class=""item\s+item-main\s+item-card",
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

        private static bool IsOfficialBase(string baseUrl)
        {
            return baseUrl.IndexOf("vost.pw", StringComparison.OrdinalIgnoreCase) >= 0 ||
                   baseUrl.IndexOf("animevost.org", StringComparison.OrdinalIgnoreCase) >= 0;
        }

        private static bool IsSuBase(string baseUrl)
        {
            return baseUrl.IndexOf("animevost.su", StringComparison.OrdinalIgnoreCase) >= 0;
        }

        private static string SectionPath(string sectionId, int page, string baseUrl)
        {
            string path;
            var films = string.Equals(sectionId, CatalogSections.Films.Id, StringComparison.OrdinalIgnoreCase);
            var series = string.Equals(sectionId, CatalogSections.Series.Id, StringComparison.OrdinalIgnoreCase);

            if (IsSuBase(baseUrl))
            {
                path = films ? "/polnometrazhnyj/" : series ? "/anime-tv/" : "/ongoing/";
            }
            else if (IsOfficialBase(baseUrl))
            {
                path = films ? "/tip/polnometrazhnyy-film/" : series ? "/tip/tv/" : "/ongoing/";
            }
            else
            {
                path = films ? "/animefilms/" : series ? "/anime-serialy/" : "/ongoingi/";
            }

            return page <= 1 ? path : path + "page/" + page + "/";
        }

        public async Task<CatalogPageResult> GetCatalogPageAsync(CatalogSection section, int page, CancellationToken ct)
        {
            if (page < 1)
            {
                page = 1;
            }

            var sectionId = section != null ? section.Id : CatalogSections.Ongoing.Id;

            string html;
            try
            {
                html = await GetFromMirrorsAsync(
                        baseUrl => SectionPath(sectionId, page, baseUrl),
                        ct,
                        pageHtml => CardRegex.IsMatch(pageHtml) ||
                                    SuCardMarkerRegex.IsMatch(pageHtml) ||
                                    pageHtml.IndexOf("shortstory", StringComparison.OrdinalIgnoreCase) >= 0)
                    .ConfigureAwait(false);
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

            if (SuCardMarkerRegex.IsMatch(html))
            {
                ParseSuCards(html, page, result);
                return result;
            }

            if (html.IndexOf("tcard", StringComparison.OrdinalIgnoreCase) < 0 &&
                html.IndexOf("shortstory", StringComparison.OrdinalIgnoreCase) >= 0)
            {
                ParseOfficialCards(html, page, result);
                return result;
            }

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

        private static readonly (string Word, int Number)[] SeasonWords =
        {
            ("перв", 1),
            ("втор", 2),
            ("трет", 3),
            ("четв", 4),
            ("пят", 5),
            ("шест", 6),
            ("седьм", 7),
            ("восьм", 8),
            ("девят", 9),
            ("десят", 10)
        };

        private static string OfficialTitle(string raw)
        {
            var text = (raw ?? string.Empty).Trim();
            var slash = text.IndexOf(" / ", StringComparison.Ordinal);
            if (slash > 0)
            {
                text = text.Substring(0, slash).Trim();
            }

            var bracket = text.IndexOf(" [", StringComparison.Ordinal);
            if (bracket > 0)
            {
                text = text.Substring(0, bracket).Trim();
            }

            // «(второй сезон)» → «2», чтобы карточка склеивалась с «… 2» других источников.
            var seasonWord = Regex.Match(text, @"\(\s*(?<w>[а-яё]+)\s+сезон\s*\)", RegexOptions.IgnoreCase);
            if (seasonWord.Success)
            {
                var word = seasonWord.Groups["w"].Value.ToLowerInvariant().Replace('ё', 'е');
                foreach (var pair in SeasonWords)
                {
                    if (word.StartsWith(pair.Word, StringComparison.Ordinal))
                    {
                        text = text.Substring(0, seasonWord.Index).TrimEnd() +
                               " " + pair.Number +
                               text.Substring(seasonWord.Index + seasonWord.Length);
                        break;
                    }
                }
            }

            text = Regex.Replace(text, @"\(\s*(?<n>\d+)\s*сезон\s*\)", " $1", RegexOptions.IgnoreCase);
            text = Regex.Replace(text, @"\s+сезон\s*(?<n>\d+)", " $1", RegexOptions.IgnoreCase);
            text = Regex.Replace(text, @"(?<n>\d+)\s+сезон\b", " $1", RegexOptions.IgnoreCase);
            text = Regex.Replace(text, @"\s{2,}", " ").Trim();

            return text;
        }

        private void ParseOfficialCards(string html, int page, CatalogPageResult result)
        {
            var parts = html.Split(
                new[] { "<div class=\"shortstory\">" },
                StringSplitOptions.None);

            var index = 0;
            for (var i = 1; i < parts.Length; i++)
            {
                var part = parts[i];
                var head = Regex.Match(
                    part,
                    @"<div class=""shortstoryHead"">[\s\S]*?<a[^>]+href=""(?<url>[^""]+)""[^>]*>(?<title>[\s\S]*?)</a>",
                    RegexOptions.IgnoreCase);

                if (!head.Success)
                {
                    continue;
                }

                var rawTitle = TextUtil.StripTags(head.Groups["title"].Value).Trim();
                if (string.IsNullOrWhiteSpace(rawTitle))
                {
                    continue;
                }

                var cover = string.Empty;
                var image = Regex.Match(
                    part,
                    @"<div class=""shortstoryContent"">[\s\S]*?<img[^>]+(?:src|data-src)=""(?<src>[^""]+)""",
                    RegexOptions.IgnoreCase);

                if (image.Success)
                {
                    cover = TextUtil.AbsoluteUrl(CurrentBase + "/", image.Groups["src"].Value);
                }

                var episodeLabel = string.Empty;
                var range = Regex.Match(rawTitle, @"\[(?<from>\d+)-(?<to>\d+) из (?<total>\d+)\]");
                if (range.Success)
                {
                    episodeLabel = range.Groups["to"].Value + " серия";
                }
                else
                {
                    var single = Regex.Match(rawTitle, @"\[(?<n>\d+) серия");
                    if (single.Success)
                    {
                        episodeLabel = single.Groups["n"].Value + " серия";
                    }
                }

                result.Items.Add(new CatalogEntry
                {
                    SourceId = Id,
                    SourceName = Name,
                    Title = OfficialTitle(rawTitle),
                    Url = TextUtil.AbsoluteUrl(CurrentBase + "/", TextUtil.Decode(head.Groups["url"].Value)),
                    CoverUrl = cover,
                    Status = string.Empty,
                    EpisodeLabel = episodeLabel,
                    Year = string.Empty,
                    SeasonLabel = string.Empty,
                    Position = (page - 1) * CardsPerPage + (++index)
                });
            }
        }

        private static string SuTitle(string raw)
        {
            var text = (raw ?? string.Empty).Trim();
            text = Regex.Replace(text, @"\s*\(\s*\d{4}\s*\)\s*$", string.Empty);

            // «Детектив уже мертв, Сезон 2» → «Детектив уже мертв 2»:
            // так карточка склеивается с DreamersCast/AnimeGO и находится на Shikimori.
            var season = Regex.Match(
                text,
                @"[,\s]+сезон\s*(?<n>\d{1,2})\s*$",
                RegexOptions.IgnoreCase);
            if (season.Success && int.TryParse(season.Groups["n"].Value, out var number))
            {
                text = text.Substring(0, season.Index).Trim().TrimEnd(',', '.', '-').Trim();
                if (number > 1)
                {
                    text += " " + number.ToString(CultureInfo.InvariantCulture);
                }
            }

            text = Regex.Replace(text, @"\s*[,:]\s*все\s+(?:серии|сезоны)\s*$", string.Empty, RegexOptions.IgnoreCase);

            return Regex.Replace(text, @"\s{2,}", " ").Trim();
        }

        private void ParseSuCards(string html, int page, CatalogPageResult result)
        {
            var parts = html.Split(
                new[] { "<div class=\"item item-main item-card" },
                StringSplitOptions.None);

            var index = 0;
            for (var i = 1; i < parts.Length; i++)
            {
                var part = parts[i];

                string url = null;
                string rawTitle = null;
                foreach (Match link in Regex.Matches(
                    part,
                    @"<a(?<attrs>[^>]*)>(?<title>[\s\S]*?)</a>",
                    RegexOptions.IgnoreCase))
                {
                    var attrs = link.Groups["attrs"].Value;
                    if (attrs.IndexOf("item-main__title", StringComparison.OrdinalIgnoreCase) < 0)
                    {
                        continue;
                    }

                    var href = Regex.Match(attrs, @"href=""(?<u>[^""]+)""", RegexOptions.IgnoreCase);
                    if (href.Success)
                    {
                        url = TextUtil.Decode(href.Groups["u"].Value);
                        rawTitle = TextUtil.StripTags(link.Groups["title"].Value).Trim();
                    }

                    break;
                }

                if (string.IsNullOrWhiteSpace(url) || string.IsNullOrWhiteSpace(rawTitle))
                {
                    continue;
                }

                var cover = string.Empty;
                var image = Regex.Match(
                    part,
                    @"<img[^>]+(?:src|data-src)=""(?<src>[^""]+)""",
                    RegexOptions.IgnoreCase);
                if (image.Success)
                {
                    cover = TextUtil.AbsoluteUrl(CurrentBase + "/", TextUtil.Decode(image.Groups["src"].Value));
                }

                var label = Regex.Match(
                    part,
                    @"class=""item__label""[^>]*>(?<text>[\s\S]*?)</div>",
                    RegexOptions.IgnoreCase);

                var type = Regex.Match(
                    part,
                    @"<strong>Тип анимации</strong>\s*:\s*</span>\s*(?<text>[^<]+)",
                    RegexOptions.IgnoreCase);
                var typeText = type.Success ? TextUtil.Decode(type.Groups["text"].Value).Trim() : string.Empty;
                if (typeText.Equals("ТВ", StringComparison.OrdinalIgnoreCase))
                {
                    typeText = "Сериал";
                }

                var year = Regex.Match(
                    part,
                    @"<strong>Год выпуска</strong>\s*:\s*</span>\s*(?<text>\d{4})",
                    RegexOptions.IgnoreCase);

                var episodes = Regex.Match(
                    part,
                    @"<strong>Количество серий</strong>\s*:\s*</span>\s*(?<text>[^<]+)",
                    RegexOptions.IgnoreCase);
                var episodeLabel = string.Empty;
                if (episodes.Success)
                {
                    var number = Regex.Match(episodes.Groups["text"].Value, @"(?<n>\d+)\s+серия");
                    if (number.Success)
                    {
                        episodeLabel = number.Groups["n"].Value + " серия";
                    }
                }

                result.Items.Add(new CatalogEntry
                {
                    SourceId = Id,
                    SourceName = Name,
                    Title = SuTitle(rawTitle),
                    Url = TextUtil.AbsoluteUrl(CurrentBase + "/", url),
                    CoverUrl = cover,
                    Status = string.Empty,
                    EpisodeLabel = episodeLabel,
                    Year = year.Success ? year.Groups["text"].Value : string.Empty,
                    SeasonLabel = typeText,
                    Position = (page - 1) * CardsPerPage + (++index)
                });
            }
        }

        private int ParsePageCount(string html)
        {
            var pagesBlock = Regex.Match(
                html,
                @"class=""pagination__pages[^""]*""(?<body>[\s\S]*?)</div>",
                RegexOptions.IgnoreCase);

            // Клоны (.lol) — своя разметка пагинации; официальный сайт — ссылки /page/N/.
            var source = pagesBlock.Success ? pagesBlock.Groups["body"].Value : html;
            var numbers = PageNumberRegex.Matches(source)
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
                    ? TextUtil.AbsoluteUrl(CurrentBase + "/", srcAttr.Groups["src"].Value)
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
                Url = TextUtil.AbsoluteUrl(CurrentBase + "/", link.Groups["url"].Value),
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

                var path = "/index.php?do=search&subaction=search" +
                           "&search_start=" + page + "&full_search=0&story=" + encoded;

                string html;
                try
                {
                    html = await GetFromMirrorsAsync(path, ct).ConfigureAwait(false);
                }
                catch (Exception ex)
                {
                    Debug.WriteLine("[animevost] search page " + page + ": " + ex.Message);
                    break;
                }

                if (SuCardMarkerRegex.IsMatch(html))
                {
                    var suPage = new CatalogPageResult { Page = 1, TotalPages = 1 };
                    ParseSuCards(html, 1, suPage);

                    var suAdded = 0;
                    foreach (var entry in suPage.Items)
                    {
                        if (seen.Add(entry.Url))
                        {
                            result.Add(entry);
                            suAdded++;
                        }
                    }

                    if (suAdded == 0)
                    {
                        break;
                    }

                    continue;
                }

                if (html.IndexOf("tcard", StringComparison.OrdinalIgnoreCase) < 0 &&
                    html.IndexOf("shortstory", StringComparison.OrdinalIgnoreCase) >= 0)
                {
                    var officialPage = new CatalogPageResult { Page = 1, TotalPages = 1 };
                    ParseOfficialCards(html, 1, officialPage);

                    var officialAdded = 0;
                    foreach (var entry in officialPage.Items)
                    {
                        if (seen.Add(entry.Url))
                        {
                            result.Add(entry);
                            officialAdded++;
                        }
                    }

                    if (officialAdded == 0)
                    {
                        break;
                    }

                    continue;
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
                var html = await GetFromMirrorsAsync(PathOf(detailUrl), ct)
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

                if (string.IsNullOrWhiteSpace(text))
                {
                    var meta = Regex.Match(
                        html,
                        @"<meta\s+name=""description""\s+content=""(?<v>[^""]*)""",
                        RegexOptions.IgnoreCase);
                    text = meta.Success ? TextUtil.Decode(meta.Groups["v"].Value) : string.Empty;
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
            var path = PathOf(detailUrl);
            var html = await GetFromMirrorsAsync(
                    path,
                    ct,
                    pageHtml => pageHtml.IndexOf("og:title", StringComparison.OrdinalIgnoreCase) >= 0 ||
                                pageHtml.IndexOf("video-player", StringComparison.OrdinalIgnoreCase) >= 0 ||
                                pageHtml.IndexOf("kodikplayer.com", StringComparison.OrdinalIgnoreCase) >= 0)
                .ConfigureAwait(false);
            detailUrl = CurrentBase + path;

            var ogTitle = Regex.Match(
                html,
                @"<meta\s+property=""og:title""\s+content=""(?<title>[^""]*)""",
                RegexOptions.IgnoreCase);

            var title = ogTitle.Success ? TextUtil.Decode(ogTitle.Groups["title"].Value) : string.Empty;
            if (string.IsNullOrWhiteSpace(title))
            {
                var h1 = Regex.Match(html, @"<h1[^>]*>(?<title>[\s\S]*?)</h1>", RegexOptions.IgnoreCase);
                if (h1.Success)
                {
                    title = TextUtil.StripTags(h1.Groups["title"].Value);
                    title = Regex.Replace(title, @"\s+смотреть\s+онлайн.*$", string.Empty, RegexOptions.IgnoreCase);
                }
            }

            var info = new PlaybackInfo
            {
                SourceId = Id,
                SiteUrl = detailUrl,
                Title = title.Trim()
            };

            if (IsSuBase(CurrentBase))
            {
                info.Title = SuTitle(info.Title);
            }

            // У анонса на странице источника явно указан статус «Анонс».
            if (AnnouncementUtil.HasAnnouncementStatus(html))
            {
                info.Announcement = true;
                return info;
            }

            // Официальный сайт (DLE): серии лежат в var data = {"1 серия":"<id>", ...},
            // поток отдаёт /getlink.php?id=<id>.
            var dataMatch = Regex.Match(html, @"var\s+data\s*=\s*(?<json>\{[\s\S]*?\});");
            if (dataMatch.Success)
            {
                info.Title = OfficialTitle(info.Title);

                Dictionary<string, object> episodes = null;
                var rawEpisodes = Regex.Replace(dataMatch.Groups["json"].Value, @",\s*}", "}");
                try
                {
                    episodes = _json.Deserialize<Dictionary<string, object>>(rawEpisodes);
                }
                catch (Exception ex)
                {
                    Debug.WriteLine("[animevost] official data: " + ex.Message);
                }

                var officialPlaylist = new Playlist { TitleName = info.Title, IsSerial = true };

                if (episodes != null)
                {
                    foreach (var pair in episodes)
                    {
                        var episodeId = Convert.ToString(pair.Value, CultureInfo.InvariantCulture);
                        if (string.IsNullOrWhiteSpace(episodeId))
                        {
                            continue;
                        }

                        var number = 0;
                        var numberMatch = Regex.Match(pair.Key ?? string.Empty, @"(\d+)");
                        if (numberMatch.Success)
                        {
                            int.TryParse(numberMatch.Groups[1].Value, out number);
                        }

                        officialPlaylist.Items.Add(new PlaylistItem
                        {
                            VkId = "vost|" + episodeId,
                            Name = pair.Key,
                            VoiceStudio = "AnimeVost",
                            VoiceType = string.Empty,
                            Season = 1,
                            Episode = number
                        });
                    }
                }

                if (officialPlaylist.Items.Count > 0)
                {
                    _playlists[detailUrl] = officialPlaylist;
                    return info;
                }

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

                urls.Add(TextUtil.AbsoluteUrl(CurrentBase + "/", url));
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

                var json = await Http.GetStringAsync(url, info.SiteUrl, CurrentBase, ct).ConfigureAwait(false);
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

        private async Task<VideoSources> LoadOfficialSourcesAsync(string episodeId, CancellationToken ct)
        {
            var url = CurrentBase + "/getlink.php?id=" + Uri.EscapeDataString(episodeId);
            var text = await Http.GetStringAsync(url, CurrentBase + "/", CurrentBase, ct).ConfigureAwait(false);

            var result = new VideoSources();

            foreach (var raw in (text ?? string.Empty).Split(new[] { " or " }, StringSplitOptions.RemoveEmptyEntries))
            {
                var link = TextUtil.Decode(raw.Trim());
                if (!link.StartsWith("http", StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }

                result.Qualities.Add(new VideoQuality
                {
                    Key = "official",
                    Label = result.Qualities.Count == 0 ? "MP4" : "MP4 (зеркало)",
                    Height = 0,
                    Url = link
                });
            }

            return result;
        }

        private async Task<VideoSources> LoadSourcesAsync(string vkId, CancellationToken ct)
        {
            if (vkId != null && vkId.StartsWith("vost|", StringComparison.Ordinal))
            {
                return await LoadOfficialSourcesAsync(vkId.Substring(5), ct).ConfigureAwait(false);
            }

            if (KodikClient.IsKodik(vkId))
            {
                return await KodikClient.GetSourcesAsync(vkId, ct).ConfigureAwait(false);
            }
            var url = PlayerApi + "/player/sv/video/" + Uri.EscapeDataString(vkId);
            var json = await Http.GetStringAsync(url, CurrentBase + "/", CurrentBase, ct).ConfigureAwait(false);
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
                    Url = NormalizeStreamUrl(streamUrl),
                    Size = JsonUtil.GetLong(root, "size")
                });
            }

            // Отдаём от большего к меньшему, чтобы первым был лучший доступный вариант.
            result.Qualities.Sort((a, b) => b.Height.CompareTo(a.Height));
            return result;
        }
    }
}
