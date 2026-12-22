using System.Collections.Generic;
using AnimeAgg.Core.Model;

namespace AnimeAgg.Core.Providers
{
    /// <summary>
    /// Разделы каталога, общие для всех источников (вкладки приложения).
    /// </summary>
    public static class CatalogSections
    {
        public static readonly CatalogSection Series = new CatalogSection { Id = "series", Name = "Сериалы" };
        public static readonly CatalogSection Ongoing = new CatalogSection { Id = "ongoing", Name = "Онгоинги" };
        public static readonly CatalogSection Films = new CatalogSection { Id = "films", Name = "Полнометражные" };

        public static IReadOnlyList<CatalogSection> All { get; } = new[] { Series, Ongoing, Films };

        public static CatalogSection Get(string id)
        {
            foreach (var section in All)
            {
                if (string.Equals(section.Id, id, System.StringComparison.OrdinalIgnoreCase))
                {
                    return section;
                }
            }

            return Series;
        }
    }
}
