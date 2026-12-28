using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using AnimeAgg.Core.Model;
using AnimeAgg.Core.Net;

namespace AnimeAgg.Core.Providers
{
    /// <summary>
    /// Источник aniliberty.top.
    /// Каталог и релизы берутся из публичного JSON API сайта (/api/v1),
    /// видео — нативный HLS AniLibria (480/720/1080). Для старых релизов
    /// без HLS пробуем разобрать Kodik, иначе показываем встроенный плеер.
    /// </summary>
    public sealed class AniLibertyProvider : IAnimeProvider
    {
        private const string SiteBase = "https://www.aniliberty.top/";
        private const string ApiBase = "https://www.aniliberty.top/api/v1";
        private const int PageSize = 20;
        private const int SearchLimit = 24;

        private const string VoiceStudio = "AniLibria";
        private const string VoiceType = "Многоголосая";

        private readonly JavaScriptSerializer _json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };
        private readonly ConcurrentDictionary<string, AlRelease> _releases =
            new ConcurrentDictionary<string, AlRelease>(StringComparer.OrdinalIgnoreCase);
        private readonly ConcurrentDictionary<string, Playlist> _playlists =
            new ConcurrentDictionary<string, Playlist>(StringComparer.OrdinalIgnoreCase);
        private readonly ConcurrentDictionary<string, KodikClient.KodikSerial> _kodik =
            new ConcurrentDictionary<string, KodikClient.KodikSerial>(StringComparer.OrdinalIgnoreCase);

        public string Id
        {
            get { return "aniliberty"; }
        }

        public string Name
        {
            get { return "AniLiberty"; }
        }

        public IReadOnlyList<CatalogSection> Sections
        {
            get { return CatalogSections.All; }
        }

        /* ----------------------------- Каталог ----------------------------- */

        public async Task<CatalogPageResult> GetCatalogPageAsync(
            CatalogSection section,
            int page,
            CancellationToken ct)
        {
            if (page < 1)
            {
                page = 1;
            }

            var sectionId = section != null ? section.Id : CatalogSections.Series.Id;

            try
            {
                var response = await LoadCatalogAsync(sectionId, page, PageSize, null, ct)
                    .ConfigureAwait(false);

                var result = new CatalogPageResult
                {
                    Page = page,
                    TotalPages = response != null && response.meta != null &&
                                 response.meta.pagination != null &&
                                 response.meta.pagination.total_pages > 0
                        ? response.meta.pagination.total_pages
                        : page
                };

                var items = response != null && response.data != null
                    ? response.data
                    : new List<AlRelease>();

                var status = string.Equals(
                    sectionId,
                    CatalogSections.Ongoing.Id,
                    StringComparison.OrdinalIgnoreCase)
                    ? "Онгоинг"
                    : string.Empty;

                var index = 0;
                foreach (var release in items)
                {
                    var entry = ToEntry(release, status, (page - 1) * PageSize + index + 1);
                    if (entry != null)
                    {
                        result.Items.Add(entry);
                    }

                    index++;
                }

                return result;
            }
            catch (OperationCanceledException)
            {
                throw;
            }
            catch (Exception ex)
            {
                Debug.WriteLine("[aniliberty] catalog: " + ex.Message);
                return new CatalogPageResult { Page = page, TotalPages = Math.Max(1, page - 1) };
            }
        }

        public async Task<IReadOnlyList<CatalogEntry>> SearchAsync(string query, CancellationToken ct)
        {
            var result = new List<CatalogEntry>();
            if (string.IsNullOrWhiteSpace(query) || query.Trim().Length < 2)
            {
                return result;
            }

            try
            {
                var response = await LoadCatalogAsync(
                    "search",
                    1,
                    SearchLimit,
                    query.Trim(),
                    ct).ConfigureAwait(false);

                var index = 0;
                foreach (var release in response != null && response.data != null
                    ? response.data
                    : new List<AlRelease>())
                {
                    var entry = ToEntry(release, string.Empty, index + 1);
                    if (entry != null)
                    {
                        result.Add(entry);
                    }

                    index++;
                }
            }
            catch (OperationCanceledException)
            {
                throw;
            }
            catch (Exception ex)
            {
                Debug.WriteLine("[aniliberty] search: " + ex.Message);
            }

            return result;
        }

        private async Task<AlCatalogResponse> LoadCatalogAsync(
            string sectionId,
            int page,
            int limit,
            string search,
            CancellationToken ct)
        {
            var url = new StringBuilder(ApiBase + "/anime/catalog/releases");
            url.Append("?page=").Append(page.ToString(CultureInfo.InvariantCulture));
            url.Append("&limit=").Append(limit.ToString(CultureInfo.InvariantCulture));
            url.Append("&f%5Bsorting%5D=FRESH_AT_DESC");

            if (string.Equals(sectionId, CatalogSections.Ongoing.Id, StringComparison.OrdinalIgnoreCase))
            {
                url.Append("&f%5Bpublish_statuses%5D=IS_ONGOING");
            }
            else if (string.Equals(sectionId, CatalogSections.Films.Id, StringComparison.OrdinalIgnoreCase))
            {
                url.Append("&f%5Btypes%5D=MOVIE");
            }
            else if (string.Equals(sectionId, CatalogSections.Series.Id, StringComparison.OrdinalIgnoreCase))
            {
                // В «Сериалы» не подмешиваем полнометражки — для них отдельный раздел.
                url.Append("&f%5Btypes%5D=TV,ONA,WEB,OVA,OAD,SPECIAL,DORAMA");
            }

            if (!string.IsNullOrWhiteSpace(search))
            {
                url.Append("&f%5Bsearch%5D=").Append(Uri.EscapeDataString(search.Trim()));
            }

            var json = await Http.GetStringAsync(url.ToString(), SiteBase, null, ct).ConfigureAwait(false);
            var response = _json.Deserialize<AlCatalogResponse>(json);

            if (response == null)
            {
                throw new InvalidOperationException("AniLiberty: пустой ответ каталога.");
            }

            return response;
        }

        private CatalogEntry ToEntry(AlRelease release, string status, int position)
        {
            if (release == null)
            {
                return null;
            }

            var title = DisplayTitle(release);
            if (string.IsNullOrWhiteSpace(title))
            {
                return null;
            }

            return new CatalogEntry
            {
                SourceId = Id,
                SourceName = Name,
                Title = title,
                Url = ReleaseUrl(release),
                CoverUrl = ImageUrl(release.poster),
                Status = release.is_ongoing ? "Онгоинг" : status,
                EpisodeLabel = release.episodes_total.HasValue && release.episodes_total.Value > 0
                    ? release.episodes_total.Value.ToString(CultureInfo.InvariantCulture) + " эп."
                    : string.Empty,
                Year = release.year.HasValue
                    ? release.year.Value.ToString(CultureInfo.InvariantCulture)
                    : string.Empty,
                SeasonLabel = release.type != null ? release.type.description : string.Empty,
                Position = position
            };
        }

        /* ----------------------------- Тайтл ----------------------------- */

        public async Task<PlaybackInfo> GetPlaybackInfoAsync(string detailUrl, CancellationToken ct)
        {
            var key = ExtractAlias(detailUrl);
            var release = await LoadReleaseAsync(key, ct).ConfigureAwait(false);

            var info = new PlaybackInfo
            {
                SourceId = Id,
                SiteUrl = ReleaseUrl(release),
                Title = DisplayTitle(release),
                TitleId = release.id.ToString(CultureInfo.InvariantCulture)
            };

            if (release.is_blocked_by_geo)
            {
                info.Blocked = true;
                info.BlockedReason =
                    "AniLiberty не отдаёт видео для этого тайтла в вашем регионе. " +
                    "Включите VPN, смените регион или выберите другой источник.";
                return info;
            }

            if (release.is_blocked_by_copyrights)
            {
                info.Notice = "Правообладатель ограничил показ этого тайтла на AniLiberty.";
                return info;
            }

            var publishedEpisodes = release.episodes != null ? release.episodes.Count : 0;
            var nativeEpisodes = release.episodes != null ? release.episodes.Count(HasHls) : 0;

            // Наш плеер включаем, когда HLS есть у всех опубликованных серий.
            if (publishedEpisodes > 0 && nativeEpisodes >= publishedEpisodes)
            {
                return info;
            }

            var external = NormalizeExternal(release.external_player);
            if (!string.IsNullOrEmpty(external))
            {
                if (external.IndexOf("kodik", StringComparison.OrdinalIgnoreCase) >= 0)
                {
                    var kodik = await KodikClient.LoadAsync(external, info.Title, ct).ConfigureAwait(false);
                    if (kodik != null && kodik.Translations.Count > 0)
                    {
                        _kodik[info.SiteUrl] = kodik;
                        info.Aggregator = "kodik";
                        return info;
                    }
                }

                // HLS нет или он неполный — единственный способ показать все
                // серии: встроенный плеер источника (крайний случай).
                info.EmbedUrl = external;
                return info;
            }

            if (nativeEpisodes > 0)
            {
                // Внешнего плеера нет — играем в нашем плеере доступные серии.
                return info;
            }

            if (release.episodes == null || release.episodes.Count == 0)
            {
                if (release.is_ongoing || release.is_in_production)
                {
                    info.Announcement = true;
                }
                else
                {
                    info.Notice = "На AniLiberty пока нет видео для этого тайтла.";
                }
            }
            else
            {
                info.Notice = "AniLiberty пока не добавил видео для этого тайтла.";
            }

            return info;
        }

        public async Task<string> GetDescriptionAsync(string detailUrl, CancellationToken ct)
        {
            try
            {
                var release = await LoadReleaseAsync(ExtractAlias(detailUrl), ct).ConfigureAwait(false);
                return release.description ?? string.Empty;
            }
            catch (OperationCanceledException)
            {
                throw;
            }
            catch (Exception ex)
            {
                Debug.WriteLine("[aniliberty] description: " + ex.Message);
                return string.Empty;
            }
        }

        public async Task<Playlist> GetPlaylistAsync(PlaybackInfo info, CancellationToken ct)
        {
            if (info == null)
            {
                return new Playlist();
            }

            var key = info.SiteUrl ?? string.Empty;
            if (!string.IsNullOrEmpty(key) && _playlists.TryGetValue(key, out var cached))
            {
                return cached;
            }

            if (!string.IsNullOrEmpty(key) && _kodik.TryGetValue(key, out var kodik))
            {
                var kodikPlaylist = BuildKodikPlaylist(kodik, info.Title);
                _playlists[key] = kodikPlaylist;
                return kodikPlaylist;
            }

            AlRelease release;
            try
            {
                release = await LoadReleaseAsync(ExtractAlias(key), ct).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                throw;
            }
            catch (Exception ex)
            {
                Debug.WriteLine("[aniliberty] playlist: " + ex.Message);
                return new Playlist();
            }

            var playlist = new Playlist
            {
                TitleName = info.Title,
                IsSerial = release.type == null ||
                           !string.Equals(release.type.value, "MOVIE", StringComparison.OrdinalIgnoreCase)
            };

            if (release.episodes != null)
            {
                var seen = new HashSet<int>();
                foreach (var episode in release.episodes
                    .Where(HasHls)
                    .OrderBy(e => e.sort_order)
                    .ThenBy(e => e.ordinal))
                {
                    var number = EpisodeNumber(episode.ordinal);
                    if (!seen.Add(number))
                    {
                        continue;
                    }

                    playlist.Items.Add(new PlaylistItem
                    {
                        Name = "Серия " + number.ToString(CultureInfo.InvariantCulture),
                        VkId = EncodeVkId(release.id, episode.id),
                        VoiceStudio = VoiceStudio,
                        VoiceType = VoiceType,
                        Season = 1,
                        Episode = number
                    });
                }
            }

            if (playlist.Items.Count > 0 && !string.IsNullOrEmpty(key))
            {
                _playlists[key] = playlist;
            }

            return playlist;
        }

        public async Task<VideoSources> GetVideoSourcesAsync(string vkId, CancellationToken ct)
        {
            if (KodikClient.IsKodik(vkId))
            {
                return await KodikClient.GetSourcesAsync(vkId, ct).ConfigureAwait(false);
            }

            var sources = new VideoSources();
            int releaseId;
            string episodeId;
            if (!TryParseVkId(vkId, out releaseId, out episodeId))
            {
                return sources;
            }

            AlRelease release;
            try
            {
                release = await LoadReleaseAsync(
                    releaseId.ToString(CultureInfo.InvariantCulture),
                    ct).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                throw;
            }
            catch (Exception ex)
            {
                Debug.WriteLine("[aniliberty] sources: " + ex.Message);
                return sources;
            }

            var episode = release.episodes != null
                ? release.episodes.FirstOrDefault(e =>
                    string.Equals(e.id, episodeId, StringComparison.OrdinalIgnoreCase))
                : null;

            if (episode != null)
            {
                sources.Duration = episode.duration;
                sources.ThumbUrl = ImageUrl(episode.preview);

                AddQuality(sources, "1080p", 1080, episode.hls_1080);
                AddQuality(sources, "720p", 720, episode.hls_720);
                AddQuality(sources, "480p", 480, episode.hls_480);
            }

            if (sources.Qualities.Count == 0)
            {
                var external = NormalizeExternal(release.external_player);
                if (!string.IsNullOrEmpty(external))
                {
                    sources.EmbedUrl = external;
                }
            }

            return sources;
        }

        /* ----------------------------- Разбор ----------------------------- */

        private async Task<AlRelease> LoadReleaseAsync(string idOrAlias, CancellationToken ct)
        {
            var key = (idOrAlias ?? string.Empty).Trim();
            if (key.Length == 0)
            {
                throw new InvalidOperationException("AniLiberty: не указан тайтл.");
            }

            if (_releases.TryGetValue(key, out var cached))
            {
                return cached;
            }

            var url = ApiBase + "/anime/releases/" + Uri.EscapeDataString(key);

            try
            {
                var json = await Http.GetStringAsync(url, SiteBase, null, ct).ConfigureAwait(false);
                var release = _json.Deserialize<AlRelease>(json);

                if (release == null || release.id <= 0)
                {
                    throw new InvalidOperationException("AniLiberty не вернул данные тайтла.");
                }

                StoreRelease(release, key);
                return release;
            }
            catch (OperationCanceledException)
            {
                throw;
            }
            catch (Exception ex)
            {
                throw new InvalidOperationException(
                    "Не удалось открыть тайтл на AniLiberty: " + ex.Message,
                    ex);
            }
        }

        private void StoreRelease(AlRelease release, string requestedKey)
        {
            var id = release.id.ToString(CultureInfo.InvariantCulture);
            _releases[id] = release;
            _releases[requestedKey] = release;

            if (!string.IsNullOrWhiteSpace(release.alias))
            {
                _releases[release.alias] = release;
            }
        }

        private static bool HasHls(AlEpisode episode)
        {
            return episode != null &&
                   (!string.IsNullOrWhiteSpace(episode.hls_480) ||
                    !string.IsNullOrWhiteSpace(episode.hls_720) ||
                    !string.IsNullOrWhiteSpace(episode.hls_1080));
        }

        private static void AddQuality(VideoSources sources, string label, int height, string url)
        {
            if (string.IsNullOrWhiteSpace(url))
            {
                return;
            }

            sources.Qualities.Add(new VideoQuality
            {
                Key = "hls" + height.ToString(CultureInfo.InvariantCulture),
                Label = label,
                Height = height,
                Url = url,
                Level = -1
            });
        }

        private static Playlist BuildKodikPlaylist(KodikClient.KodikSerial serial, string title)
        {
            var playlist = new Playlist
            {
                TitleName = title,
                IsSerial = serial != null && serial.IsSerial
            };

            if (serial == null)
            {
                return playlist;
            }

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

        private static string DisplayTitle(AlRelease release)
        {
            if (release == null || release.name == null)
            {
                return string.Empty;
            }

            if (!string.IsNullOrWhiteSpace(release.name.main))
            {
                return release.name.main.Trim();
            }

            if (!string.IsNullOrWhiteSpace(release.name.english))
            {
                return release.name.english.Trim();
            }

            return (release.name.alternative ?? string.Empty).Trim();
        }

        private static string ReleaseUrl(AlRelease release)
        {
            var key = release == null
                ? string.Empty
                : !string.IsNullOrWhiteSpace(release.alias)
                    ? release.alias
                    : release.id.ToString(CultureInfo.InvariantCulture);

            return SiteBase + "anime/releases/" + Uri.EscapeDataString(key);
        }

        private static string ImageUrl(AlImage image)
        {
            if (image == null)
            {
                return string.Empty;
            }

            var src = image.optimized != null && !string.IsNullOrWhiteSpace(image.optimized.src)
                ? image.optimized.src
                : image.src;

            if (string.IsNullOrWhiteSpace(src))
            {
                src = image.preview;
            }

            if (string.IsNullOrWhiteSpace(src))
            {
                return string.Empty;
            }

            return src.StartsWith("http://", StringComparison.OrdinalIgnoreCase) ||
                   src.StartsWith("https://", StringComparison.OrdinalIgnoreCase)
                ? src
                : SiteBase + src.TrimStart('/');
        }

        private static string ExtractAlias(string detailUrl)
        {
            if (string.IsNullOrWhiteSpace(detailUrl))
            {
                return string.Empty;
            }

            var text = detailUrl.Trim();
            var match = Regex.Match(
                text,
                @"/anime/releases/(?<a>[^/?#]+)",
                RegexOptions.IgnoreCase);

            var value = match.Success
                ? match.Groups["a"].Value
                : text.Trim('/');

            return Uri.UnescapeDataString(value);
        }

        private static string NormalizeExternal(string url)
        {
            if (string.IsNullOrWhiteSpace(url))
            {
                return string.Empty;
            }

            var value = url.Trim();
            if (value.StartsWith("//", StringComparison.Ordinal))
            {
                value = "https:" + value;
            }

            if (value.StartsWith("http://", StringComparison.OrdinalIgnoreCase))
            {
                value = "https://" + value.Substring(7);
            }

            // kodik.info в РФ не резолвится — используем рабочее зеркало.
            value = Regex.Replace(
                value,
                @"^https://(?:www\.)?kodik\.(?:info|top|biz|cc)/",
                "https://kodikplayer.com/",
                RegexOptions.IgnoreCase);

            return value;
        }

        private static int EpisodeNumber(double ordinal)
        {
            if (double.IsNaN(ordinal) || double.IsInfinity(ordinal) || ordinal <= 0)
            {
                return 1;
            }

            return (int)Math.Round(ordinal, MidpointRounding.AwayFromZero);
        }

        private static string EncodeVkId(int releaseId, string episodeId)
        {
            return "al|" + releaseId.ToString(CultureInfo.InvariantCulture) + "|" + episodeId;
        }

        private static bool TryParseVkId(string vkId, out int releaseId, out string episodeId)
        {
            releaseId = 0;
            episodeId = string.Empty;

            if (string.IsNullOrWhiteSpace(vkId))
            {
                return false;
            }

            var parts = vkId.Split('|');
            if (parts.Length < 3 || !string.Equals(parts[0], "al", StringComparison.OrdinalIgnoreCase))
            {
                return false;
            }

            if (!int.TryParse(parts[1], NumberStyles.Integer, CultureInfo.InvariantCulture, out releaseId))
            {
                return false;
            }

            episodeId = parts[2];
            return releaseId > 0 && episodeId.Length > 0;
        }

        /* ----------------------------- API-модели ----------------------------- */

        private sealed class AlCatalogResponse
        {
            public List<AlRelease> data { get; set; }
            public AlMeta meta { get; set; }
        }

        private sealed class AlMeta
        {
            public AlPagination pagination { get; set; }
        }

        private sealed class AlPagination
        {
            public int total_pages { get; set; }
        }

        private sealed class AlRelease
        {
            public int id { get; set; }
            public AlNamed type { get; set; }
            public int? year { get; set; }
            public AlName name { get; set; }
            public string alias { get; set; }
            public AlImage poster { get; set; }
            public bool is_ongoing { get; set; }
            public string description { get; set; }
            public int? episodes_total { get; set; }
            public string external_player { get; set; }
            public bool is_in_production { get; set; }
            public bool is_blocked_by_geo { get; set; }
            public bool is_blocked_by_copyrights { get; set; }
            public List<AlEpisode> episodes { get; set; }
        }

        private sealed class AlName
        {
            public string main { get; set; }
            public string english { get; set; }
            public string alternative { get; set; }
        }

        private sealed class AlNamed
        {
            public string value { get; set; }
            public string description { get; set; }
        }

        private sealed class AlImage
        {
            public string src { get; set; }
            public string preview { get; set; }
            public AlImage optimized { get; set; }
        }

        private sealed class AlEpisode
        {
            public string id { get; set; }
            public double ordinal { get; set; }
            public AlImage preview { get; set; }
            public string hls_480 { get; set; }
            public string hls_720 { get; set; }
            public string hls_1080 { get; set; }
            public double duration { get; set; }
            public int sort_order { get; set; }
        }
    }
}
