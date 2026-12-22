using System.Collections.Generic;
using System.Threading;
using System.Threading.Tasks;
using AnimeAgg.Core.Model;

namespace AnimeAgg.Core.Providers
{
    /// <summary>
    /// Контракт источника аниме. Чтобы добавить новый сайт, достаточно реализовать этот
    /// интерфейс и зарегистрировать провайдер в <see cref="ProviderRegistry"/>.
    /// </summary>
    public interface IAnimeProvider
    {
        /// <summary>Стабильный идентификатор (латиница), например "animevost".</summary>
        string Id { get; }

        /// <summary>Отображаемое имя источника.</summary>
        string Name { get; }

        /// <summary>Разделы каталога источника (вкладки приложения).</summary>
        IReadOnlyList<CatalogSection> Sections { get; }

        /// <summary>Загружает одну страницу раздела каталога (нумерация с 1).</summary>
        Task<CatalogPageResult> GetCatalogPageAsync(CatalogSection section, int page, CancellationToken ct);

        /// <summary>Ищет тайтлы по запросу на стороне источника.</summary>
        Task<IReadOnlyList<CatalogEntry>> SearchAsync(string query, CancellationToken ct);

        /// <summary>Описание тайтла для страницы источника.</summary>
        Task<string> GetDescriptionAsync(string detailUrl, CancellationToken ct);

        /// <summary>Разбирает страницу тайтла и достаёт идентификаторы плеера.</summary>
        Task<PlaybackInfo> GetPlaybackInfoAsync(string detailUrl, CancellationToken ct);

        /// <summary>Возвращает список озвучек и серий для тайтла.</summary>
        Task<Playlist> GetPlaylistAsync(PlaybackInfo info, CancellationToken ct);

        /// <summary>Возвращает прямые ссылки на видеопоток по идентификатору озвучки/серии.</summary>
        Task<VideoSources> GetVideoSourcesAsync(string vkId, CancellationToken ct);
    }
}
