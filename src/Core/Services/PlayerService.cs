using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using AnimeAgg.Core.Model;
using AnimeAgg.Core.Providers;
using AnimeAgg.Core.Text;

namespace AnimeAgg.Core.Services
{
    /// <summary>Ссылка на тайтл конкретного источника (без показа выбора пользователю).</summary>
    public sealed class SourceRef
    {
        public string SourceId { get; set; }
        public string DetailUrl { get; set; }
    }

    /// <summary>Один источник, из которого удалось получить плейлист тайтла.</summary>
    public sealed class SourceEntry
    {
        public IAnimeProvider Provider { get; set; }
        public PlaybackInfo Info { get; set; }
        public Playlist Playlist { get; set; }
        public string Description { get; set; }
        public string DetailUrl { get; set; }
    }

    /// <summary>Поток конкретного источника, из которого можно играть озвучку.</summary>
    public sealed class VoiceCandidate
    {
        public string SourceId { get; set; }
        public string VkId { get; set; }
    }

    public sealed class VoiceGroup
    {
        /// <summary>Стабильный ключ озвучки, общий для всех источников (например, "anidub").</summary>
        public string Key { get; set; }

        /// <summary>Старое поле для совместимости с фронтендом: содержит <see cref="Key"/>.</summary>
        public string VkId { get; set; }

        public string Studio { get; set; }
        public string Type { get; set; }
        public string Label { get; set; }
        public List<VoiceCandidate> Candidates { get; set; }

        public VoiceGroup()
        {
            Candidates = new List<VoiceCandidate>();
        }
    }

    public sealed class EpisodeGroup
    {
        public int Season { get; set; }
        public int Episode { get; set; }
        public string Label { get; set; }
        public List<VoiceGroup> Voices { get; set; }

        public EpisodeGroup()
        {
            Voices = new List<VoiceGroup>();
        }
    }

    public sealed class SeasonGroup
    {
        public int Season { get; set; }
        public string Label { get; set; }
        public int EpisodeCount { get; set; }
    }

    /// <summary>Итог автоматического выбора потока: лучший источник для выбранной озвучки.</summary>
    public sealed class ResolvedVideoSources
    {
        public VideoSources Sources { get; set; }
        public string SourceId { get; set; }
        public string SourceName { get; set; }
        public string DetailUrl { get; set; }
    }

    /// <summary>
    /// Сессия просмотра конкретного тайтла. В тестовой сборке источник не выбирается
    /// пользователем: сессия объединяет плейлисты всех найденных источников, а озвучки
    /// склеиваются по студии. Поток берётся с того источника, где у выбранной озвучки
    /// максимальное доступное качество.
    /// </summary>
    public sealed class PlayerSession
    {
        public IAnimeProvider Provider { get; set; }
        public PlaybackInfo Info { get; set; }
        public Playlist Playlist { get; set; }
        public string Description { get; set; }
        public List<SeasonGroup> Seasons { get; set; }
        public List<EpisodeGroup> Episodes { get; set; }
        public string DefaultVkId { get; set; }
        public List<SourceEntry> Entries { get; set; }

        /// <summary>Номер сезона из названия карточки (0 — не определён).</summary>
        public int TitleSeason { get; set; }

        /// <summary>Есть ли у тайтла хотя бы одна серия/поток.</summary>
        public bool HasEpisodes { get; set; }

        public PlayerSession()
        {
            Seasons = new List<SeasonGroup>();
            Episodes = new List<EpisodeGroup>();
            Entries = new List<SourceEntry>();
        }

        public void Build()
        {
            Seasons.Clear();
            Episodes.Clear();
            DefaultVkId = null;
            HasEpisodes = false;

            if (Entries.Count == 0)
            {
                if (Provider != null && Info != null)
                {
                    Entries.Add(new SourceEntry
                    {
                        Provider = Provider,
                        Info = Info,
                        Playlist = Playlist,
                        Description = Description
                    });
                }
                else
                {
                    return;
                }
            }

            var withItems = Entries
                .Where(e => e.Playlist != null && e.Playlist.Items.Count > 0)
                .ToList();

            var primary = withItems.FirstOrDefault() ?? Entries[0];
            Provider = primary.Provider;
            Info = primary.Info;
            Playlist = primary.Playlist;
            Description = Entries
                .Select(e => e.Description)
                .FirstOrDefault(d => !string.IsNullOrWhiteSpace(d)) ?? string.Empty;
            HasEpisodes = withItems.Count > 0;

            if (!HasEpisodes)
            {
                return;
            }

            // Сезоны: объединение по всем источникам, число серий — максимум.
            // Сайты нумеруют сезоны по-разному (AniLiberty всегда «1»), поэтому
            // однозначные плейлисты сдвигаем к номеру сезона из названия карточки.
            var offsets = new Dictionary<SourceEntry, int>();
            foreach (var entry in withItems)
            {
                var numbers = entry.Playlist.Items
                    .Select(i => i.Season)
                    .Where(s => s > 0)
                    .Distinct()
                    .ToList();

                var offset = 0;
                if (numbers.Count == 1)
                {
                    if (TitleSeason > 0 && numbers[0] != TitleSeason)
                    {
                        offset = TitleSeason - numbers[0];
                    }
                    else if (TitleSeason <= 0 && numbers[0] != 1)
                    {
                        offset = 1 - numbers[0];
                    }
                }

                offsets[entry] = offset;
            }

            var seasonEpisodes = new SortedDictionary<int, HashSet<int>>();
            foreach (var entry in withItems)
            {
                var offset = offsets[entry];
                foreach (var item in entry.Playlist.Items)
                {
                    var season = item.Season > 0 ? item.Season + offset : item.Season;
                    if (!seasonEpisodes.TryGetValue(season, out var episodes))
                    {
                        episodes = new HashSet<int>();
                        seasonEpisodes[season] = episodes;
                    }

                    episodes.Add(item.Episode);
                }
            }

            foreach (var pair in seasonEpisodes)
            {
                Seasons.Add(new SeasonGroup
                {
                    Season = pair.Key,
                    Label = "Сезон " + pair.Key,
                    EpisodeCount = pair.Value.Count
                });
            }

            // Серии: объединение пар (сезон, серия) и озвучек по всем источникам.
            var seasonsByNumber = new SortedDictionary<int, SortedDictionary<int, EpisodeGroup>>();

            foreach (var entry in withItems)
            {
                var offset = offsets[entry];
                foreach (var item in entry.Playlist.Items)
                {
                    var seasonNumber = item.Season > 0 ? item.Season + offset : item.Season;
                    if (!seasonsByNumber.TryGetValue(seasonNumber, out var seasonMap))
                    {
                        seasonMap = new SortedDictionary<int, EpisodeGroup>();
                        seasonsByNumber[seasonNumber] = seasonMap;
                    }

                    if (!seasonMap.TryGetValue(item.Episode, out var group))
                    {
                        group = new EpisodeGroup
                        {
                            Season = seasonNumber,
                            Episode = item.Episode,
                            Label = "Серия " + item.Episode
                        };
                        seasonMap[item.Episode] = group;
                    }

                    var key = VoiceKey(item);
                    var voice = group.Voices.FirstOrDefault(v =>
                        string.Equals(v.Key, key, StringComparison.OrdinalIgnoreCase));

                    if (voice == null)
                    {
                        voice = new VoiceGroup
                        {
                            Key = key,
                            VkId = key,
                            Studio = string.IsNullOrWhiteSpace(item.VoiceStudio) ? string.Empty : item.VoiceStudio.Trim(),
                            Type = string.IsNullOrWhiteSpace(item.VoiceType) ? string.Empty : item.VoiceType.Trim(),
                            Label = BuildVoiceLabel(item)
                        };
                        group.Voices.Add(voice);
                    }

                    var sourceId = entry.Provider != null ? entry.Provider.Id : string.Empty;
                    if (voice.Candidates.All(c =>
                        !string.Equals(c.SourceId, sourceId, StringComparison.OrdinalIgnoreCase) ||
                        !string.Equals(c.VkId, item.VkId ?? string.Empty, StringComparison.Ordinal)))
                    {
                        voice.Candidates.Add(new VoiceCandidate
                        {
                            SourceId = sourceId,
                            VkId = item.VkId ?? string.Empty
                        });
                    }
                }
            }

            foreach (var season in seasonsByNumber.Values)
            {
                Episodes.AddRange(season.Values);
            }

            DefaultVkId = Episodes
                .SelectMany(e => e.Voices)
                .Select(v => v.Key)
                .FirstOrDefault();
        }

        /// <summary>Ключ озвучки: студия + признак субтитров, одинаковый на всех сайтах.</summary>
        public static string VoiceKey(PlaylistItem item)
        {
            var studio = CanonicalStudio(item.VoiceStudio);
            if (studio.Length == 0)
            {
                studio = CanonicalStudio(item.VoiceType);
            }

            if (studio.Length == 0)
            {
                studio = TextUtil.NormalizeTitle(item.Name ?? string.Empty).Replace(" ", string.Empty);
            }

            if (studio.Length == 0)
            {
                studio = "other";
            }

            if (IsSubtitles(item.VoiceStudio) || IsSubtitles(item.VoiceType))
            {
                return "sub";
            }

            return studio;
        }

        private static string CanonicalStudio(string value)
        {
            var normalized = TextUtil.NormalizeTitle(value ?? string.Empty).Replace(" ", string.Empty);
            if (normalized.Length == 0)
            {
                return string.Empty;
            }

            if (normalized.StartsWith("anilibria", StringComparison.Ordinal)) return "anilibria";
            if (normalized.StartsWith("anidub", StringComparison.Ordinal)) return "anidub";
            if (normalized.StartsWith("dreamcast", StringComparison.Ordinal) ||
                normalized.StartsWith("dreamerscast", StringComparison.Ordinal)) return "dreamcast";
            if (normalized.StartsWith("animevost", StringComparison.Ordinal)) return "animevost";
            if (normalized.StartsWith("freedub", StringComparison.Ordinal)) return "freedub";
            if (normalized.StartsWith("animaunt", StringComparison.Ordinal)) return "animaunt";
            if (normalized.StartsWith("anistar", StringComparison.Ordinal)) return "anistar";
            if (normalized.StartsWith("animego", StringComparison.Ordinal)) return "animego";
            if (normalized.StartsWith("aniliberty", StringComparison.Ordinal)) return "anilibria";

            return normalized;
        }

        private static bool IsSubtitles(string value)
        {
            var normalized = TextUtil.NormalizeTitle(value ?? string.Empty);
            return normalized.IndexOf("субтитр", StringComparison.Ordinal) >= 0 ||
                   normalized.IndexOf("subtitle", StringComparison.Ordinal) >= 0;
        }

        private static string BuildVoiceLabel(PlaylistItem item)
        {
            if (IsSubtitles(item.VoiceStudio) || IsSubtitles(item.VoiceType))
            {
                return "Субтитры";
            }

            var studio = string.IsNullOrWhiteSpace(item.VoiceStudio) ? "Без озвучки" : item.VoiceStudio.Trim();
            if (string.IsNullOrWhiteSpace(item.VoiceType))
            {
                return studio;
            }

            return studio + " · " + item.VoiceType.Trim();
        }
    }

    public sealed class PlayerService
    {
        private static readonly TimeSpan SourceTimeout = TimeSpan.FromSeconds(12);
        private static readonly TimeSpan StreamTimeout = TimeSpan.FromSeconds(12);

        private readonly IReadOnlyList<IAnimeProvider> _providers;

        public PlayerService(IReadOnlyList<IAnimeProvider> providers)
        {
            _providers = providers;
        }

        /// <summary>
        /// Открывает тайтл сразу на всех переданных источниках. Пользователь источник
        /// не выбирает: плейлисты объединяются, ошибки отдельных сайтов игнорируются,
        /// пока хотя бы один источник отдал серии.
        /// </summary>
        public async Task<PlayerSession> OpenAsync(IReadOnlyList<SourceRef> refs, int titleSeason, CancellationToken ct)
        {
            if (refs == null || refs.Count == 0)
            {
                throw new ArgumentException("Не указан ни один источник тайтла.", nameof(refs));
            }

            var failures = new List<string>();
            var tasks = refs
                .Where(r => r != null && !string.IsNullOrWhiteSpace(r.DetailUrl))
                .GroupBy(r => (r.SourceId ?? string.Empty) + "|" + r.DetailUrl, StringComparer.OrdinalIgnoreCase)
                .Select(g => g.First())
                .Select(r => LoadEntryAsync(r, failures, ct))
                .ToArray();

            var loaded = await Task.WhenAll(tasks).ConfigureAwait(false);
            var entries = loaded.Where(e => e != null).ToList();

            if (entries.Count == 0)
            {
                var reason = failures.FirstOrDefault();
                throw new InvalidOperationException(string.IsNullOrWhiteSpace(reason)
                    ? "Не удалось открыть тайтл ни с одного источника."
                    : "Не удалось открыть тайтл: " + reason);
            }

            var session = new PlayerSession
            {
                Entries = entries,
                TitleSeason = titleSeason
            };
            session.Build();
            return session;
        }

        private static async Task<SourceEntry> LoadEntryAsync(
            SourceRef reference,
            List<string> failures,
            CancellationToken ct)
        {
            var provider = ProviderRegistry.Get(reference.SourceId);
            if (provider == null)
            {
                return null;
            }

            try
            {
                using (var cts = CancellationTokenSource.CreateLinkedTokenSource(ct))
                {
                    cts.CancelAfter(SourceTimeout);

                    var info = await provider
                        .GetPlaybackInfoAsync(reference.DetailUrl, cts.Token)
                        .ConfigureAwait(false);

                    var description = string.Empty;
                    try
                    {
                        description = await provider
                            .GetDescriptionAsync(reference.DetailUrl, cts.Token)
                            .ConfigureAwait(false);
                    }
                    catch (OperationCanceledException) when (ct.IsCancellationRequested)
                    {
                        throw;
                    }
                    catch (Exception)
                    {
                        // Описание не критично: плеер работает и без него.
                    }

                    var playlist = await provider
                        .GetPlaylistAsync(info, cts.Token)
                        .ConfigureAwait(false);

                    return new SourceEntry
                    {
                        Provider = provider,
                        Info = info,
                        Playlist = playlist,
                        Description = description,
                        DetailUrl = reference.DetailUrl
                    };
                }
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                throw;
            }
            catch (Exception ex)
            {
                lock (failures)
                {
                    failures.Add(provider.Name + ": " + ex.Message);
                }

                return null;
            }
        }

        /// <summary>
        /// Для выбранной озвучки и серии опрашивает все источники, где эта озвучка есть,
        /// и возвращает поток с максимальным качеством.
        /// </summary>
        public async Task<ResolvedVideoSources> GetBestSourcesAsync(
            PlayerSession session,
            string voiceKey,
            int season,
            int episode,
            CancellationToken ct)
        {
            if (session == null)
            {
                throw new InvalidOperationException("Плеер не инициализирован.");
            }

            var group = session.Episodes.FirstOrDefault(e =>
                e.Season == season && e.Episode == episode);
            if (group == null)
            {
                throw new InvalidOperationException("Серия не найдена.");
            }

            var voice = group.Voices.FirstOrDefault(v =>
                            string.Equals(v.Key, voiceKey, StringComparison.OrdinalIgnoreCase)) ??
                        group.Voices.FirstOrDefault(v =>
                            string.Equals(v.VkId, voiceKey, StringComparison.OrdinalIgnoreCase)) ??
                        group.Voices.FirstOrDefault(v =>
                            string.Equals(v.Label, voiceKey, StringComparison.OrdinalIgnoreCase));

            if (voice == null && group.Voices.Count == 1)
            {
                voice = group.Voices[0];
            }

            if (voice == null || voice.Candidates.Count == 0)
            {
                throw new InvalidOperationException("Для этой серии озвучка недоступна.");
            }

            var tasks = voice.Candidates
                .Select(c => LoadCandidateAsync(session, c, ct))
                .ToArray();
            var results = await Task.WhenAll(tasks).ConfigureAwait(false);

            var best = results
                .Where(r => r != null && r.Score > 0)
                .OrderByDescending(r => r.Score)
                .FirstOrDefault();

            if (best == null)
            {
                throw new InvalidOperationException(
                    "Не удалось получить видеопоток для выбранной озвучки. Возможно, серия ещё не загружена.");
            }

            return new ResolvedVideoSources
            {
                Sources = best.Sources,
                SourceId = best.Entry.Provider != null ? best.Entry.Provider.Id : string.Empty,
                SourceName = best.Entry.Provider != null ? best.Entry.Provider.Name : string.Empty,
                DetailUrl = best.Entry.DetailUrl
            };
        }

        private static async Task<CandidateResult> LoadCandidateAsync(
            PlayerSession session,
            VoiceCandidate candidate,
            CancellationToken ct)
        {
            var entry = session.Entries.FirstOrDefault(e => e.Provider != null &&
                string.Equals(e.Provider.Id, candidate.SourceId, StringComparison.OrdinalIgnoreCase));
            if (entry == null || string.IsNullOrWhiteSpace(candidate.VkId))
            {
                return null;
            }

            try
            {
                using (var cts = CancellationTokenSource.CreateLinkedTokenSource(ct))
                {
                    cts.CancelAfter(StreamTimeout);

                    var sources = await entry.Provider
                        .GetVideoSourcesAsync(candidate.VkId, cts.Token)
                        .ConfigureAwait(false);

                    if (sources == null)
                    {
                        return null;
                    }

                    var score = 0;
                    if (sources.Qualities != null)
                    {
                        foreach (var quality in sources.Qualities)
                        {
                            if (quality == null)
                            {
                                continue;
                            }

                            var height = quality.Height > 0 ? quality.Height : 1;
                            if (height > score)
                            {
                                score = height;
                            }
                        }
                    }

                    if (score == 0 && !string.IsNullOrWhiteSpace(sources.EmbedUrl))
                    {
                        score = 1;
                    }

                    if (score == 0)
                    {
                        return null;
                    }

                    return new CandidateResult
                    {
                        Entry = entry,
                        Sources = sources,
                        Score = score
                    };
                }
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                throw;
            }
            catch (Exception)
            {
                return null;
            }
        }

        private sealed class CandidateResult
        {
            public SourceEntry Entry { get; set; }
            public VideoSources Sources { get; set; }
            public int Score { get; set; }
        }
    }
}
