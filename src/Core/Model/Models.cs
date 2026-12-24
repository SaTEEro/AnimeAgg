using System.Collections.Generic;

namespace AnimeAgg.Core.Model
{
    /// <summary>
    /// Раздел каталога источника (вкладка приложения).
    /// </summary>
    public sealed class CatalogSection
    {
        public string Id { get; set; }
        public string Name { get; set; }
        public string Url { get; set; }
    }

    /// <summary>
    /// Одна страница каталога, полученная от источника.
    /// </summary>
    public sealed class CatalogPageResult
    {
        public int Page { get; set; }
        public int TotalPages { get; set; }
        public List<CatalogEntry> Items { get; set; }

        public CatalogPageResult()
        {
            Items = new List<CatalogEntry>();
        }
    }

    /// <summary>
    /// Одна запись каталога, полученная от конкретного источника (сайта).
    /// </summary>
    public sealed class CatalogEntry
    {
        public string SourceId { get; set; }
        public string SourceName { get; set; }
        public string Title { get; set; }
        public string Url { get; set; }
        public string CoverUrl { get; set; }
        public string Status { get; set; }
        public string EpisodeLabel { get; set; }
        public string Year { get; set; }
        public string SeasonLabel { get; set; }

        /// <summary>Позиция тайтла в выдаче источника (1-based).</summary>
        public int Position { get; set; }
    }

    /// <summary>
    /// Объединённый по нормализованному названию тайтл.
    /// Содержит все найденные источники, чтобы на главной форме не было дублей.
    /// </summary>
    public sealed class AggregatedTitle
    {
        public string Id { get; set; }
        public string Title { get; set; }
        public string CoverUrl { get; set; }
        public string Status { get; set; }
        public string EpisodeLabel { get; set; }
        public string Year { get; set; }
        public string SeasonLabel { get; set; }
        public List<CatalogEntry> Sources { get; set; }

        /// <summary>Нормализованное название (для быстрого сравнения дублей).</summary>
        public string NormalizedTitle { get; set; }

        public AggregatedTitle()
        {
            Sources = new List<CatalogEntry>();
        }
    }

    public sealed class PlaybackInfo
    {
        public string SourceId { get; set; }
        public string SiteUrl { get; set; }
        public string Title { get; set; }

        /// <summary>Внутренний идентификатор тайтла на стороне плеера источника.</summary>
        public string TitleId { get; set; }

        /// <summary>Идентификатор издателя (публикатора) на стороне плеера источника.</summary>
        public string PublisherId { get; set; }

        /// <summary>Агрегатор видео (mali, ...).</summary>
        public string Aggregator { get; set; }

        /// <summary>
        /// Адрес встроенного плеера источника. Если задан, приложение показывает
        /// плеер сайта в iframe вместо собственного видеоплеера.
        /// </summary>
        public string EmbedUrl { get; set; }

        /// <summary>Тайтл ещё не вышел (анонс) — видео пока нет.</summary>
        public bool Announcement { get; set; }

        /// <summary>
        /// Понятное пользователю сообщение, если источник не отдал видео
        /// (например, на странице источника ещё нет плеера).
        /// </summary>
        public string Notice { get; set; }

        /// <summary>Источник отдаёт видео только вне РФ (гео-блокировка).</summary>
        public bool Blocked { get; set; }

        /// <summary>Причина гео-блокировки для показа пользователю.</summary>
        public string BlockedReason { get; set; }
    }

    public sealed class PlaylistItem
    {
        public string CvhId { get; set; }
        public string Name { get; set; }
        public string VkId { get; set; }
        public string VoiceStudio { get; set; }
        public string VoiceType { get; set; }
        public int Season { get; set; }
        public int Episode { get; set; }
    }

    public sealed class Playlist
    {
        public string TitleName { get; set; }
        public bool IsSerial { get; set; }
        public List<PlaylistItem> Items { get; set; }

        public Playlist()
        {
            Items = new List<PlaylistItem>();
        }
    }

    public sealed class VideoQuality
    {
        public string Key { get; set; }
        public string Label { get; set; }
        public int Height { get; set; }
        public string Url { get; set; }
        public long Size { get; set; }

        /// <summary>Индекс варианта в HLS-мастере (-1, если качество не через hls.js).</summary>
        public int Level { get; set; } = -1;
    }

    public sealed class VideoSources
    {
        public List<VideoQuality> Qualities { get; set; }
        public string ThumbUrl { get; set; }
        public double Duration { get; set; }

        /// <summary>Адрес встроенного плеера (для источников, играющих через iframe).</summary>
        public string EmbedUrl { get; set; }

        public VideoSources()
        {
            Qualities = new List<VideoQuality>();
        }
    }
}
