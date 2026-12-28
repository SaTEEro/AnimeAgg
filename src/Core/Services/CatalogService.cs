using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using AnimeAgg.Core.Model;
using AnimeAgg.Core.Providers;
using AnimeAgg.Core.Text;

namespace AnimeAgg.Core.Services
{
    public sealed class CatalogStartInfo
    {
        public string SectionId { get; set; }
        public bool FromCache { get; set; }
        public DateTime? CachedAt { get; set; }
        public int TotalPages { get; set; }
    }

    public sealed class CatalogPageInfo
    {
        public string SectionId { get; set; }
        public int Page { get; set; }
        public int TotalPages { get; set; }
        public List<AggregatedTitle> Items { get; set; }
        public bool HasMore { get; set; }
    }

    public sealed class CatalogStatusInfo
    {
        public string SectionId { get; set; }
        public string Message { get; set; }
        public bool Busy { get; set; }
    }

    /// <summary>
    /// Загружает каталог активного раздела сразу со всех источников, склеивает
    /// тайтлы по названию (в т.ч. нечётким совпадением ≥ 80%), лениво подгружает
    /// страницы при прокрутке и кэширует каждый раздел на диск.
    /// </summary>
    public sealed class CatalogService
    {
        private const int CacheVersion = 11;
        private static readonly TimeSpan CacheTtl = TimeSpan.FromHours(3);

        private readonly IReadOnlyList<IAnimeProvider> _providers;
        private readonly object _sync = new object();
        private readonly Dictionary<string, SectionState> _states =
            new Dictionary<string, SectionState>(StringComparer.OrdinalIgnoreCase);
        private readonly JavaScriptSerializer _json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };
        private readonly string _cacheDir;

        private CancellationTokenSource _cts;
        private string _currentSectionId;
        private int _generation;
        private bool _busy;
        private int _pendingMore;
        private readonly object _searchLock = new object();
        private readonly Dictionary<string, SearchCacheEntry> _searchCache =
            new Dictionary<string, SearchCacheEntry>(StringComparer.OrdinalIgnoreCase);

        public CatalogService(IReadOnlyList<IAnimeProvider> providers)
        {
            _providers = providers;
            _cacheDir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "AnimeAgg",
                "cache");
            Directory.CreateDirectory(_cacheDir);
        }

        public event Action<CatalogStartInfo> Started;
        public event Action<CatalogPageInfo> PageLoaded;
        public event Action<CatalogStatusInfo> Status;
        public event Action<string> Failed;

        public IReadOnlyList<CatalogSection> Sections
        {
            get { return CatalogSections.All; }
        }

        public string DefaultSectionId
        {
            get { return CatalogSections.Series.Id; }
        }

        /// <summary>Открывает раздел: сначала пробует кэш, иначе грузит первую страницу.</summary>
        public void LoadSection(string sectionId, bool force)
        {
            var section = CatalogSections.Get(sectionId);
            CancellationToken token;
            int generation;

            lock (_sync)
            {
                _currentSectionId = section.Id;
                if (_cts != null)
                {
                    _cts.Cancel();
                    _cts.Dispose();
                }

                _cts = new CancellationTokenSource();
                token = _cts.Token;
                generation = ++_generation;
                _pendingMore = 0;
                _busy = true;
            }

            Task.Run(() => LoadSectionCoreAsync(section, force, generation, token));
        }

        /// <summary>Догружает следующую страницу активного раздела.</summary>
        public void LoadMore()
        {
            LoadMore(1);
        }

        /// <summary>
        /// Догружает сразу несколько следующих страниц (для фильтра по всему
        /// каталогу). Страницы качаются параллельно, склейка идёт по порядку.
        /// </summary>
        public void LoadMore(int count)
        {
            SectionState state;
            CancellationToken token;
            int generation;
            int firstPage;
            int lastPage;

            count = Math.Max(1, Math.Min(6, count));

            lock (_sync)
            {
                if (_busy || string.IsNullOrEmpty(_currentSectionId))
                {
                    if (_busy)
                    {
                        _pendingMore = Math.Max(_pendingMore, count);
                    }

                    return;
                }

                if (!_states.TryGetValue(_currentSectionId, out state))
                {
                    return;
                }

                if (state.NextPage > state.TotalPages)
                {
                    return;
                }

                if (_cts == null)
                {
                    _cts = new CancellationTokenSource();
                }

                token = _cts.Token;
                generation = _generation;
                firstPage = state.NextPage;
                lastPage = Math.Min(state.TotalPages, firstPage + count - 1);
                _busy = true;
            }

            if (lastPage <= firstPage)
            {
                Task.Run(() => LoadPageCoreAsync(state, firstPage, false, generation, token));
                return;
            }

            Task.Run(() => LoadPagesCoreAsync(state, firstPage, lastPage, generation, token));
        }

        public void Cancel()
        {
            lock (_sync)
            {
                if (_cts != null)
                {
                    _cts.Cancel();
                }
            }
        }

        /// <summary>Поиск по всем источникам с той же склейкой дублей, что и в каталоге.</summary>
        public async Task<List<AggregatedTitle>> SearchAsync(string query, CancellationToken ct)
        {
            var merged = new List<AggregatedTitle>();
            if (string.IsNullOrWhiteSpace(query) || query.Trim().Length < 2)
            {
                return merged;
            }

            var key = query.Trim().ToLowerInvariant();
            lock (_searchLock)
            {
                if (_searchCache.TryGetValue(key, out var cached) &&
                    DateTime.UtcNow - cached.SavedAt < TimeSpan.FromMinutes(5))
                {
                    return cached.Items;
                }
            }

            var tasks = _providers.Select(provider => SearchProviderAsync(provider, query.Trim(), ct)).ToList();
            var results = await Task.WhenAll(tasks).ConfigureAwait(false);

            var state = new SectionState { Section = CatalogSections.Series, NextPage = 1, TotalPages = 1 };

            foreach (var entries in results)
            {
                if (entries == null || entries.Count == 0)
                {
                    continue;
                }

                foreach (var item in Merge(state, entries))
                {
                    if (!merged.Contains(item))
                    {
                        merged.Add(item);
                    }
                }
            }

            lock (_searchLock)
            {
                if (_searchCache.Count > 40)
                {
                    _searchCache.Clear();
                }

                _searchCache[key] = new SearchCacheEntry { SavedAt = DateTime.UtcNow, Items = merged };
            }

            return merged;
        }

        private static async Task<IReadOnlyList<CatalogEntry>> SearchProviderAsync(
            IAnimeProvider provider,
            string query,
            CancellationToken ct)
        {
            try
            {
                return await provider.SearchAsync(query, ct).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                throw;
            }
            catch (Exception ex)
            {
                Debug.WriteLine("[search] " + provider.Id + ": " + ex.Message);
                return null;
            }
        }

        private async Task LoadSectionCoreAsync(CatalogSection section, bool force, int generation, CancellationToken ct)
        {
            var state = GetState(section);

            try
            {
                if (!force && TryLoadCache(state))
                {
                    if (generation != _generation)
                    {
                        return;
                    }

                    Started?.Invoke(new CatalogStartInfo
                    {
                        SectionId = section.Id,
                        FromCache = true,
                        CachedAt = state.SavedAt,
                        TotalPages = state.TotalPages
                    });

                    PageLoaded?.Invoke(new CatalogPageInfo
                    {
                        SectionId = section.Id,
                        Page = 0,
                        TotalPages = state.TotalPages,
                        Items = Snapshot(state),
                        HasMore = state.NextPage <= state.TotalPages
                    });

                    return;
                }

                Reset(state);
                Started?.Invoke(new CatalogStartInfo
                {
                    SectionId = section.Id,
                    FromCache = false,
                    TotalPages = state.TotalPages
                });

                await LoadPageCoreAsync(state, 1, true, generation, ct).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                // раздел переключили — это не ошибка
            }
            catch (Exception ex)
            {
                if (generation == _generation)
                {
                    Failed?.Invoke(Describe(ex));
                }
            }
            finally
            {
                lock (_sync)
                {
                    if (generation == _generation)
                    {
                        _busy = false;
                    }
                }
            }
        }

        private async Task LoadPageCoreAsync(SectionState state, int page, bool first, int generation, CancellationToken ct)
        {
            try
            {
                if (_providers.Any(p => string.Equals(p.Id, "dreamerscast", StringComparison.OrdinalIgnoreCase)))
                {
                    Status?.Invoke(new CatalogStatusInfo
                    {
                        SectionId = state.Section.Id,
                        Message = first ? "Загружаем каталог источников…" : "Загружаем ещё…",
                        Busy = true
                    });
                }

                var tasks = _providers
                    .Select(provider => LoadProviderPageAsync(provider, state.Section, page, ct))
                    .ToList();

                var pages = await Task.WhenAll(tasks).ConfigureAwait(false);

                if (generation != _generation || ct.IsCancellationRequested)
                {
                    return;
                }

                var totalPages = 1;
                var hasMore = false;
                var merged = new List<AggregatedTitle>();

                foreach (var result in pages)
                {
                    if (result == null)
                    {
                        continue;
                    }

                    totalPages = Math.Max(totalPages, Math.Max(result.TotalPages, page));
                    hasMore = hasMore || page < result.TotalPages;

                    foreach (var item in Merge(state, result.Items))
                    {
                        if (!merged.Contains(item))
                        {
                            merged.Add(item);
                        }
                    }
                }

                state.TotalPages = totalPages;
                state.NextPage = page + 1;
                state.SavedAt = DateTime.UtcNow;

                PageLoaded?.Invoke(new CatalogPageInfo
                {
                    SectionId = state.Section.Id,
                    Page = page,
                    TotalPages = totalPages,
                    Items = merged,
                    HasMore = hasMore
                });

                WriteCacheIfDue(state);
            }
            catch (OperationCanceledException)
            {
                // переключили раздел
            }
            catch (Exception ex)
            {
                if (generation == _generation)
                {
                    Failed?.Invoke(Describe(ex));
                }
            }
            finally
            {
                var nextCount = 0;
                lock (_sync)
                {
                    if (generation == _generation)
                    {
                        _busy = false;
                        if (_pendingMore > 0)
                        {
                            nextCount = _pendingMore;
                            _pendingMore = 0;
                        }
                    }
                }

                if (nextCount > 0)
                {
                    LoadMore(nextCount);
                }
            }
        }

        private async Task LoadPagesCoreAsync(
            SectionState state,
            int firstPage,
            int lastPage,
            int generation,
            CancellationToken ct)
        {
            try
            {
                if (_providers.Any(p => string.Equals(p.Id, "dreamerscast", StringComparison.OrdinalIgnoreCase)))
                {
                    Status?.Invoke(new CatalogStatusInfo
                    {
                        SectionId = state.Section.Id,
                        Message = "Загружаем каталог источников…",
                        Busy = true
                    });
                }

                var pageNumbers = Enumerable.Range(firstPage, lastPage - firstPage + 1).ToList();
                var tasks = pageNumbers
                    .Select(page => LoadProviderPagesAsync(state.Section, page, ct))
                    .ToList();
                var pages = await Task.WhenAll(tasks).ConfigureAwait(false);

                if (generation != _generation || ct.IsCancellationRequested)
                {
                    return;
                }

                var totalPages = 1;
                var merged = new List<AggregatedTitle>();

                for (var i = 0; i < pageNumbers.Count; i++)
                {
                    foreach (var result in pages[i])
                    {
                        if (result == null)
                        {
                            continue;
                        }

                        totalPages = Math.Max(totalPages, Math.Max(result.TotalPages, pageNumbers[i]));

                        foreach (var item in Merge(state, result.Items))
                        {
                            if (!merged.Contains(item))
                            {
                                merged.Add(item);
                            }
                        }
                    }
                }

                totalPages = Math.Max(totalPages, lastPage);
                state.TotalPages = totalPages;
                state.NextPage = lastPage + 1;
                state.SavedAt = DateTime.UtcNow;

                PageLoaded?.Invoke(new CatalogPageInfo
                {
                    SectionId = state.Section.Id,
                    Page = lastPage,
                    TotalPages = totalPages,
                    Items = merged,
                    HasMore = lastPage < totalPages
                });

                WriteCacheIfDue(state);
            }
            catch (OperationCanceledException)
            {
                // переключили раздел
            }
            catch (Exception ex)
            {
                if (generation == _generation)
                {
                    Failed?.Invoke(Describe(ex));
                }
            }
            finally
            {
                var nextCount = 0;
                lock (_sync)
                {
                    if (generation == _generation)
                    {
                        _busy = false;
                        if (_pendingMore > 0)
                        {
                            nextCount = _pendingMore;
                            _pendingMore = 0;
                        }
                    }
                }

                if (nextCount > 0)
                {
                    LoadMore(nextCount);
                }
            }
        }

        private async Task<CatalogPageResult[]> LoadProviderPagesAsync(
            CatalogSection section,
            int page,
            CancellationToken ct)
        {
            var tasks = _providers
                .Select(provider => LoadProviderPageAsync(provider, section, page, ct))
                .ToList();

            return await Task.WhenAll(tasks).ConfigureAwait(false);
        }

        private static async Task<CatalogPageResult> LoadProviderPageAsync(
            IAnimeProvider provider,
            CatalogSection section,
            int page,
            CancellationToken ct)
        {
            try
            {
                return await provider.GetCatalogPageAsync(section, page, ct).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                throw;
            }
            catch (Exception ex)
            {
                Debug.WriteLine("[catalog] " + provider.Id + " page " + page + ": " + ex.Message);
                return null;
            }
        }

        private SectionState GetState(CatalogSection section)
        {
            lock (_sync)
            {
                if (!_states.TryGetValue(section.Id, out var state))
                {
                    state = new SectionState
                    {
                        Section = section,
                        NextPage = 1,
                        TotalPages = 1
                    };
                    _states[section.Id] = state;
                }

                return state;
            }
        }

        private static void Reset(SectionState state)
        {
            state.Items.Clear();
            state.Index.Clear();
            state.FuzzyIndex.Clear();
            state.NextPage = 1;
            state.TotalPages = 1;
            state.SavedAt = DateTime.MinValue;
        }

        /// <summary>
        /// Объединяет записи страницы с уже загруженными тайтлами.
        /// Точное совпадение названия — дубль; для разных источников дополнительно
        /// допускается нечёткое совпадение (≥ 80%).
        /// </summary>
        private static List<AggregatedTitle> Merge(SectionState state, IReadOnlyList<CatalogEntry> entries)
        {
            var affected = new List<AggregatedTitle>();

            foreach (var entry in entries)
            {
                var key = TextUtil.NormalizeTitle(entry.Title);
                if (string.IsNullOrEmpty(key))
                {
                    key = entry.Url;
                }

                AggregatedTitle aggregated = null;
                if (!state.Index.TryGetValue(key, out aggregated))
                {
                    aggregated = FindFuzzy(state, entry, key);
                }

                if (aggregated == null)
                {
                    aggregated = new AggregatedTitle
                    {
                        Id = key,
                        Title = entry.Title,
                        NormalizedTitle = key,
                        CoverUrl = entry.CoverUrl,
                        Status = entry.Status,
                        EpisodeLabel = entry.EpisodeLabel,
                        Year = entry.Year,
                        SeasonLabel = entry.SeasonLabel
                    };
                    state.Index[key] = aggregated;
                    state.Items.Add(aggregated);

                    var fuzzyKey = FuzzyKey(key);
                    if (!state.FuzzyIndex.TryGetValue(fuzzyKey, out var bucket))
                    {
                        bucket = new List<AggregatedTitle>();
                        state.FuzzyIndex[fuzzyKey] = bucket;
                    }

                    bucket.Add(aggregated);
                }
                else
                {
                    if (string.IsNullOrEmpty(aggregated.CoverUrl))
                    {
                        aggregated.CoverUrl = entry.CoverUrl;
                    }

                    if (string.IsNullOrEmpty(aggregated.EpisodeLabel))
                    {
                        aggregated.EpisodeLabel = entry.EpisodeLabel;
                    }

                    if (string.IsNullOrEmpty(aggregated.Status))
                    {
                        aggregated.Status = entry.Status;
                    }
                }

                var exists = aggregated.Sources.Exists(s =>
                    string.Equals(s.Url, entry.Url, StringComparison.OrdinalIgnoreCase) &&
                    string.Equals(s.SourceId, entry.SourceId, StringComparison.OrdinalIgnoreCase));

                if (!exists)
                {
                    aggregated.Sources.Add(entry);
                }

                if (!affected.Contains(aggregated))
                {
                    affected.Add(aggregated);
                }
            }

            return affected;
        }

        private static AggregatedTitle FindFuzzy(SectionState state, CatalogEntry entry, string normalizedTitle)
        {
            if (normalizedTitle.Length < 4)
            {
                return null;
            }

            if (!state.FuzzyIndex.TryGetValue(FuzzyKey(normalizedTitle), out var candidates))
            {
                return null;
            }

            foreach (var candidate in candidates)
            {
                if (candidate.Sources.Count == 0)
                {
                    continue;
                }

                var sameSourceOnly = candidate.Sources.All(s =>
                    string.Equals(s.SourceId, entry.SourceId, StringComparison.OrdinalIgnoreCase));
                if (sameSourceOnly)
                {
                    continue;
                }

                var candidateTitle = candidate.NormalizedTitle ?? TextUtil.NormalizeTitle(candidate.Title);
                if (candidateTitle.Length == 0)
                {
                    continue;
                }

                if (!string.Equals(
                        TextUtil.NumericKey(candidateTitle),
                        TextUtil.NumericKey(normalizedTitle),
                        StringComparison.Ordinal))
                {
                    continue;
                }

                // «Название» и «Название: подзаголовок» из разных источников —
                // это один тайтл, даже если подзаголовок длинный.
                if (TextUtil.IsSubtitleExtension(candidate.Title, entry.Title) ||
                    TextUtil.IsSubtitleExtension(entry.Title, candidate.Title))
                {
                    return candidate;
                }

                var max = Math.Max(candidateTitle.Length, normalizedTitle.Length);
                if (Math.Abs(candidateTitle.Length - normalizedTitle.Length) > max * 0.5)
                {
                    continue;
                }

                if (TextUtil.Similarity(candidateTitle, normalizedTitle) >=
                    (Math.Min(candidateTitle.Length, normalizedTitle.Length) < 8 ? 0.9 : TextUtil.DuplicateThreshold))
                {
                    return candidate;
                }
            }

            return null;
        }

        private static string FuzzyKey(string normalizedTitle)
        {
            if (string.IsNullOrEmpty(normalizedTitle))
            {
                return string.Empty;
            }

            return TextUtil.NumericKey(normalizedTitle) + "|" + normalizedTitle[0];
        }

        private static List<AggregatedTitle> Snapshot(SectionState state)
        {
            var copy = new List<AggregatedTitle>(state.Items.Count);
            foreach (var item in state.Items)
            {
                copy.Add(new AggregatedTitle
                {
                    Id = item.Id,
                    Title = item.Title,
                    NormalizedTitle = item.NormalizedTitle,
                    CoverUrl = item.CoverUrl,
                    Status = item.Status,
                    EpisodeLabel = item.EpisodeLabel,
                    Year = item.Year,
                    SeasonLabel = item.SeasonLabel,
                    Sources = new List<CatalogEntry>(item.Sources)
                });
            }

            return copy;
        }

        private string CachePath(string sectionId)
        {
            return Path.Combine(_cacheDir, "catalog-" + sectionId + ".json");
        }

        private bool TryLoadCache(SectionState state)
        {
            try
            {
                var path = CachePath(state.Section.Id);
                if (!File.Exists(path))
                {
                    return false;
                }

                var json = File.ReadAllText(path, System.Text.Encoding.UTF8);
                var cache = _json.Deserialize<CatalogCache>(json);
                if (cache == null || cache.Items == null || cache.Items.Count == 0)
                {
                    return false;
                }

                if (cache.Version != CacheVersion)
                {
                    return false;
                }

                if (DateTime.UtcNow - cache.SavedAt >= CacheTtl)
                {
                    return false;
                }

                state.Items.Clear();
                state.Index.Clear();
                state.FuzzyIndex.Clear();
                foreach (var item in cache.Items)
                {
                    if (string.IsNullOrEmpty(item.NormalizedTitle))
                    {
                        item.NormalizedTitle = TextUtil.NormalizeTitle(item.Title);
                    }

                    state.Items.Add(item);
                    state.Index[item.Id] = item;

                    var fuzzyKey = FuzzyKey(item.NormalizedTitle);
                    if (!state.FuzzyIndex.TryGetValue(fuzzyKey, out var bucket))
                    {
                        bucket = new List<AggregatedTitle>();
                        state.FuzzyIndex[fuzzyKey] = bucket;
                    }

                    bucket.Add(item);
                }

                state.NextPage = Math.Max(cache.NextPage, 1);
                state.TotalPages = Math.Max(cache.TotalPages, 1);
                state.SavedAt = cache.SavedAt;
                return true;
            }
            catch (Exception ex)
            {
                Debug.WriteLine("[cache] read failed: " + ex);
                return false;
            }
        }

        /// <summary>
        /// Пишем кэш не после каждой страницы: при полном подборе по разделу
        /// это десятки сериализаций растущего списка. Первая страница и конец
        /// раздела сохраняются всегда, промежуточные — раз в пять страниц.
        /// </summary>
        private void WriteCacheIfDue(SectionState state)
        {
            if (state.NextPage <= 2 || state.NextPage > state.TotalPages || state.NextPage % 5 == 0)
            {
                WriteCache(state);
            }
        }

        private void WriteCache(SectionState state)
        {
            try
            {
                var cache = new CatalogCache
                {
                    Version = CacheVersion,
                    SavedAt = state.SavedAt,
                    NextPage = state.NextPage,
                    TotalPages = state.TotalPages,
                    Items = Snapshot(state)
                };

                var json = _json.Serialize(cache);
                var path = CachePath(state.Section.Id);
                var temp = path + ".tmp";
                File.WriteAllText(temp, json, System.Text.Encoding.UTF8);

                if (File.Exists(path))
                {
                    File.Delete(path);
                }

                File.Move(temp, path);
            }
            catch (Exception ex)
            {
                Debug.WriteLine("[cache] write failed: " + ex);
            }
        }

        private static string Describe(Exception ex)
        {
            var message = ex.Message;
            if (ex.InnerException != null)
            {
                message += " (" + ex.InnerException.Message + ")";
            }

            return message;
        }

        private sealed class SectionState
        {
            public CatalogSection Section { get; set; }
            public List<AggregatedTitle> Items { get; } = new List<AggregatedTitle>();
            public Dictionary<string, AggregatedTitle> Index { get; } =
                new Dictionary<string, AggregatedTitle>(StringComparer.Ordinal);
            public Dictionary<string, List<AggregatedTitle>> FuzzyIndex { get; } =
                new Dictionary<string, List<AggregatedTitle>>(StringComparer.Ordinal);
            public int NextPage { get; set; }
            public int TotalPages { get; set; }
            public DateTime SavedAt { get; set; }
        }

        private sealed class CatalogCache
        {
            public int Version { get; set; }
            public DateTime SavedAt { get; set; }
            public int NextPage { get; set; }
            public int TotalPages { get; set; }
            public List<AggregatedTitle> Items { get; set; }
        }

        private sealed class SearchCacheEntry
        {
            public DateTime SavedAt { get; set; }
            public List<AggregatedTitle> Items { get; set; }
        }
    }
}
