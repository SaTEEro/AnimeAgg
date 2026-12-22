using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using AnimeAgg.Core.Model;
using AnimeAgg.Core.Providers;

namespace AnimeAgg.Core.Services
{
    public sealed class VoiceGroup
    {
        public string VkId { get; set; }
        public string Studio { get; set; }
        public string Type { get; set; }
        public string Label { get; set; }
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

    /// <summary>
    /// Сессия просмотра конкретного тайтла: провайдер, разобранная страница и сгруппированный плейлист.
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

        public PlayerSession()
        {
            Seasons = new List<SeasonGroup>();
            Episodes = new List<EpisodeGroup>();
        }

        public void Build()
        {
            Seasons.Clear();
            Episodes.Clear();
            DefaultVkId = null;

            if (Playlist == null || Playlist.Items.Count == 0)
            {
                return;
            }

            var seasons = Playlist.Items
                .GroupBy(i => i.Season)
                .OrderBy(g => g.Key)
                .ToList();

            foreach (var season in seasons)
            {
                Seasons.Add(new SeasonGroup
                {
                    Season = season.Key,
                    Label = "Сезон " + season.Key,
                    EpisodeCount = season.Select(i => i.Episode).Distinct().Count()
                });
            }

            var episodes = Playlist.Items
                .GroupBy(i => new { i.Season, i.Episode })
                .OrderBy(g => g.Key.Season)
                .ThenBy(g => g.Key.Episode)
                .ToList();

            foreach (var episode in episodes)
            {
                var group = new EpisodeGroup
                {
                    Season = episode.Key.Season,
                    Episode = episode.Key.Episode,
                    Label = "Серия " + episode.Key.Episode
                };

                foreach (var item in episode)
                {
                    group.Voices.Add(new VoiceGroup
                    {
                        VkId = item.VkId,
                        Studio = item.VoiceStudio,
                        Type = item.VoiceType,
                        Label = BuildVoiceLabel(item)
                    });
                }

                Episodes.Add(group);
            }

            DefaultVkId = Playlist.Items[0].VkId;
        }

        private static string BuildVoiceLabel(PlaylistItem item)
        {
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
        private readonly IReadOnlyList<IAnimeProvider> _providers;

        public PlayerService(IReadOnlyList<IAnimeProvider> providers)
        {
            _providers = providers;
        }

        public async Task<PlayerSession> OpenAsync(string sourceId, string detailUrl, CancellationToken ct)
        {
            if (string.IsNullOrWhiteSpace(detailUrl))
            {
                throw new ArgumentException("Не указана ссылка на тайтл.", nameof(detailUrl));
            }

            var provider = ProviderRegistry.Get(sourceId);
            if (provider == null)
            {
                throw new InvalidOperationException("Источник не найден: " + sourceId);
            }

            var info = await provider.GetPlaybackInfoAsync(detailUrl, ct).ConfigureAwait(false);
            var description = await provider.GetDescriptionAsync(detailUrl, ct).ConfigureAwait(false);
            var playlist = await provider.GetPlaylistAsync(info, ct).ConfigureAwait(false);

            var session = new PlayerSession
            {
                Provider = provider,
                Info = info,
                Playlist = playlist,
                Description = description
            };
            session.Build();
            return session;
        }

        public Task<VideoSources> GetSourcesAsync(PlayerSession session, string vkId, CancellationToken ct)
        {
            if (session == null)
            {
                throw new InvalidOperationException("Плеер не инициализирован.");
            }

            return session.Provider.GetVideoSourcesAsync(vkId, ct);
        }
    }
}
