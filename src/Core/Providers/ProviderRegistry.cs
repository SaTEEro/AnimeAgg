using System;
using System.Collections.Generic;
using System.Linq;
using AnimeAgg.Core.Providers;

namespace AnimeAgg.Core.Providers
{
    /// <summary>
    /// Реестр источников. Новый сайт = новый <see cref="IAnimeProvider"/> + строка в списке ниже.
    /// </summary>
    public static class ProviderRegistry
    {
        private static readonly List<IAnimeProvider> Registry = new List<IAnimeProvider>
        {
            new AnimeVostProvider(),
            new DreamersCastProvider(),
            new AnimeGoProvider(),
            new AniLibertyProvider()
        };

        public static IReadOnlyList<IAnimeProvider> All
        {
            get { return Registry; }
        }

        public static IAnimeProvider Get(string id)
        {
            if (string.IsNullOrWhiteSpace(id))
            {
                return Registry.FirstOrDefault();
            }

            return Registry.FirstOrDefault(p => string.Equals(p.Id, id, StringComparison.OrdinalIgnoreCase))
                   ?? Registry.FirstOrDefault();
        }

        public static void Register(IAnimeProvider provider)
        {
            if (provider == null)
            {
                return;
            }

            if (Registry.All(p => !string.Equals(p.Id, provider.Id, StringComparison.OrdinalIgnoreCase)))
            {
                Registry.Add(provider);
            }
        }
    }
}
