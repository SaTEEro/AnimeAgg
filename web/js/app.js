/* =========================================================
   AnimeAgg — вкладки каталога, поиск, ленивая подгрузка.
   ========================================================= */

(function () {
    'use strict';

    const PLAY_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.14v13.72L19 12 8 5.14Z"/></svg>';
    const ICON_BOOKMARK = '<svg viewBox="0 0 24 24" class="bm-outline" aria-hidden="true"><path d="M6.4 3.6c0-.9.7-1.6 1.6-1.6h8c.9 0 1.6.7 1.6 1.6v17.1l-5.6-3.6-5.6 3.6V3.6Z"/></svg>' +
        '<svg viewBox="0 0 24 24" class="bm-fill" aria-hidden="true"><path d="M6.4 3.6c0-.9.7-1.6 1.6-1.6h8c.9 0 1.6.7 1.6 1.6v17.1l-5.6-3.6-5.6 3.6V3.6Z"/></svg>';
    const ICON_TAB_BOOKMARK = '<svg class="tab__icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6.4 3.6c0-.9.7-1.6 1.6-1.6h8c.9 0 1.6.7 1.6 1.6v17.1l-5.6-3.6-5.6 3.6V3.6Z"/></svg>';
    const ICON_TAB_FILTERS = '<svg class="tab__icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h10v2H4V6Zm12 0h4v2h-4V6ZM4 11h4v2H4v-2Zm6 0h10v2H10v-2ZM4 16h12v2H4v-2Zm14 0h2v2h-2v-2Z"/></svg>';
    const ICON_HOME = '<svg class="wtab__icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 3 10.5V21h6.5v-6h5v6H21V10.5L12 3Z"/></svg>';
    const BOOKMARK_SECTION = '__bookmarks';
    const STORAGE_TABS = 'animeagg.tabs.v1';
    const STORAGE_CHANGELOG = 'animeagg.changelog.seen';
    const ICON_MAXIMIZE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6h12v12H6V6Zm2 2v8h8V8H8Z"/></svg>';
    const ICON_RESTORE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 4h10v10h-2V6H8V4Zm-2 6h8v10H6V10Z"/></svg>';

    const PLACEHOLDER = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="600">' +
        '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">' +
        '<stop offset="0" stop-color="#1c2230"/><stop offset="1" stop-color="#12161f"/>' +
        '</linearGradient></defs><rect width="400" height="600" fill="url(#g)"/>' +
        '<circle cx="200" cy="270" r="54" fill="rgba(255,255,255,.06)"/>' +
        '<path d="M185 245v50l42-25-42-25Z" fill="rgba(255,255,255,.28)"/></svg>'
    );

    const state = {
        sources: [],
        sections: [],
        activeSectionId: null,
        data: new Map(),
        query: '',
        activeSource: 'all',
        loading: false,
        loaded: false,
        view: 'catalog',
        mode: 'catalog',
        search: { items: [], mainItems: [], extraItems: [], loading: false, query: '', visible: 60, extras: [], titles: [], titlesReady: false, fullLoaded: false, page: 0, total: 0 },
        currentItem: null,
        currentSourceId: null,
        playerTitle: '',
        lastGoodSource: null,
        failedSources: Object.create(null),
        fallbackPending: false,
        pendingScroll: null,
        statusShown: false,
        tabs: [{ id: 'home', kind: 'home', title: 'Каталог' }],
        activeTabId: 'home',
        tabSeq: 0,
        filters: {
            open: false,
            kind: '',
            status: '',
            rating: '',
            year: '',
            score: 0,
            genres: [],
            titles: null,
            titlesReady: false,
            results: [],
            loading: false,
            page: 0,
            total: 0,
            fullLoaded: false
        }
    };

    const el = {};
    const cardNodes = new Map();
    const rotatingCards = new Set();
    const COVER_SWAP_MS = 3500;
    let playerRequest = null;
    let coverTimer = 0;
    let searchTimer = 0;
    let tabsStorageReady = false;
    let currentFiltered = [];
    let virtualRaf = 0;
    let seasonLinkToken = 0;
    let chronologyToken = 0;
    let chronologyNodes = null;
    let chronologyKeep = null;
    let chronologyRequest = null;
    let chronologyRetryTimer = 0;
    let chronologyRetryCount = 0;
    let partyTabId = '';
    let seasonFindSeq = 0;
    const seasonFindWaiters = new Map();
    const seasonFindCache = new Map();
    const discoveredCards = new Map();

    /* ------------------------- Утилиты ------------------------- */

    function normalize(text) {
        return String(text || '')
            .toLowerCase()
            .replace(/ё/g, 'е')
            .replace(/[^a-zа-я0-9]+/gi, ' ')
            .trim();
    }

    // Тип из источника (для быстрого отсечения фильмов до ответа Shikimori).
    function sourceHintKind(source) {
        const text = normalize((source && source.season) || '');
        if (!text) {
            return '';
        }

        if (text.indexOf('фильм') >= 0 || text.indexOf('movie') >= 0) {
            return 'movie';
        }

        if (text.indexOf('ona') >= 0) {
            return 'ona';
        }

        if (text.indexOf('ova') >= 0) {
            return 'ova';
        }

        if (text.indexOf('спешл') >= 0 || text.indexOf('special') >= 0) {
            return 'special';
        }

        if (text === 'tv' || text.indexOf('сериал') >= 0) {
            return 'tv';
        }

        return '';
    }

    function escapeHtml(text) {
        return String(text == null ? '' : text)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function pluralize(count, one, few, many) {
        const mod10 = count % 10;
        const mod100 = count % 100;
        if (mod10 === 1 && mod100 !== 11) {
            return one;
        }

        if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) {
            return few;
        }

        return many;
    }

    function createSectionState() {
        return {
            items: [],
            byId: new Map(),
            nextPage: 1,
            totalPages: 1,
            hasMore: true,
            loaded: false,
            loadingMore: false,
            scrollTop: 0
        };
    }

    /* ------------------------- Shikimori ------------------------- */

    const SHIKI_API = 'https://shikimori.io/api';
    const SHIKI_KEY = 'animeagg.shiki.v10';
    const SHIKI_DESC_KEY = 'animeagg.shiki.desc.v1';
    const SHIKI_PAGE_KEY = 'animeagg.shiki.pages.v1';
    const SHIKI_FRANCHISE_KEY = 'animeagg.shiki.franchise.v3';
    const SHIKI_GENRES_KEY = 'animeagg.shiki.genres.v2';
    const SHIKI_TTL = 7 * 24 * 60 * 60 * 1000;
    const SHIKI_GAP = 300;

    /// Связка тайтлов с Shikimori: поиск по названию, кэш метаданных и описаний.
    const Shiki = (function () {
        let map = {};
        let desc = {};
        let genres = [];
        let queue = [];
        let pending = Object.create(null);
        let running = 0;
        const MAX_WORKERS = 2;
        let genresPromise = null;
        let lastCall = 0;
        let notifyTimer = 0;
        let saveMapTimer = 0;
        let onChange = null;
        let pages = {};
        let franchises = {};
        let origins = Object.create(null);
        let hints = Object.create(null);
        let years = Object.create(null);

        try {
            map = JSON.parse(localStorage.getItem(SHIKI_KEY) || '{}') || {};
        } catch (error) {
            map = {};
        }

        try {
            desc = JSON.parse(localStorage.getItem(SHIKI_DESC_KEY) || '{}') || {};
        } catch (error) {
            desc = {};
        }

        try {
            genres = JSON.parse(localStorage.getItem(SHIKI_GENRES_KEY) || '[]') || [];
        } catch (error) {
            genres = [];
        }

        try {
            pages = JSON.parse(localStorage.getItem(SHIKI_PAGE_KEY) || '{}') || {};
        } catch (error) {
            pages = {};
        }

        try {
            franchises = JSON.parse(localStorage.getItem(SHIKI_FRANCHISE_KEY) || '{}') || {};
        } catch (error) {
            franchises = {};
        }

        function saveMap() {
            try {
                localStorage.setItem(SHIKI_KEY, JSON.stringify(map));
            } catch (error) {
                /* noop */
            }
        }

        // Во время прокрутки метаданные приходят пачками. Писать весь JSON
        // в localStorage после каждого тайтла — лишние синхронные операции.
        function scheduleSaveMap() {
            if (saveMapTimer) {
                return;
            }

            saveMapTimer = setTimeout(() => {
                saveMapTimer = 0;
                saveMap();
            }, 1200);
        }

        window.addEventListener('beforeunload', () => {
            if (saveMapTimer) {
                clearTimeout(saveMapTimer);
                saveMapTimer = 0;
                saveMap();
            }
        });

        function savePages() {
            try {
                localStorage.setItem(SHIKI_PAGE_KEY, JSON.stringify(pages));
            } catch (error) {
                /* noop */
            }
        }

        function saveFranchises() {
            try {
                const ids = Object.keys(franchises);
                if (ids.length > 120) {
                    ids.slice(0, ids.length - 120).forEach((id) => {
                        delete franchises[id];
                    });
                }

                localStorage.setItem(SHIKI_FRANCHISE_KEY, JSON.stringify(franchises));
            } catch (error) {
                /* noop */
            }
        }

        function entryById(id) {
            const wanted = String(id || '');
            if (!wanted) {
                return null;
            }

            for (const key in map) {
                const entry = map[key];
                if (entry && String(entry.id) === wanted) {
                    return entry;
                }
            }

            return null;
        }

        function nodeFromAnime(anime) {
            const aired = String(anime.aired_on || anime.released_on || '');
            return {
                id: anime.id,
                title: anime.russian || anime.name || '',
                altTitle: anime.name || '',
                year: Number(aired.slice(0, 4)) || 0,
                date: aired,
                kind: anime.kind || '',
                status: anime.status || '',
                episodes: Number(anime.episodes) || 0,
                image: anime.image && anime.image.original
                    ? 'https://shikimori.io' + anime.image.original
                    : ''
            };
        }

        function nodeFromEntry(entry) {
            return {
                id: entry.id,
                title: entry.russian || entry.name || '',
                altTitle: entry.name || '',
                year: Number(String(entry.airedOn || '').slice(0, 4)) || 0,
                date: entry.airedOn || entry.releasedOn || '',
                kind: entry.kind || '',
                status: entry.status || '',
                episodes: Number(entry.episodes) || 0,
                image: entry.image || ''
            };
        }

        /// Собирает цепочку приквелов/сиквелов и связанные фильмы/OVA вокруг
        /// тайтла. Основной сюжет задаёт порядок, фильмы и спешлы добавляются
        /// к франшизе и сортируются по году или по расписанию показов.
        /// Ищет уже построенную франшизу, в которой есть этот тайтл.
        /// Так порядок не зависит от того, с какой вкладки/серии открыли хронологию.
        function findCachedFranchise(id) {
            const wanted = String(id || '');
            if (!wanted) {
                return null;
            }

            const keys = Object.keys(franchises);
            for (const key of keys) {
                const graph = franchises[key];
                if (!graph || Date.now() - (graph.at || 0) >= SHIKI_TTL) {
                    continue;
                }

                if ((graph.nodes || []).some((node) => String(node && node.id) === wanted)) {
                    return graph;
                }
            }

            return null;
        }

        async function loadFranchise(rootId) {
            const key = String(rootId || '');
            if (!key) {
                return null;
            }

            const cached = franchises[key] || findCachedFranchise(key);
            if (cached && Date.now() - (cached.at || 0) < SHIKI_TTL) {
                return cached;
            }

            const nodes = new Map();
            const edges = [];
            const seen = new Set([key]);
            const queue = [key];
            let incomplete = false;

            const rootEntry = entryById(key);
            if (rootEntry) {
                nodes.set(key, nodeFromEntry(rootEntry));
            }

            let guard = 0;
            while (queue.length > 0 && nodes.size < 80 && guard < 120) {
                guard += 1;
                const id = queue.shift();
                let related = [];
                let fetched = false;

                for (let attempt = 0; attempt < 3 && !fetched; attempt += 1) {
                    try {
                        related = await getJson(SHIKI_API + '/animes/' + id + '/related');
                        fetched = true;
                    } catch (error) {
                        related = [];
                        await new Promise((resolve) => setTimeout(resolve, 500 + attempt * 500));
                    }
                }

                if (!fetched) {
                    incomplete = true;
                    continue;
                }

                (related || []).forEach((link) => {
                    const anime = link && link.anime;
                    if (!anime || !anime.id) {
                        return;
                    }

                    const other = String(anime.id);
                    const relation = normalize(link.relation_russian || link.relation || '');
                    const isSequel = relation.indexOf('sequel') >= 0 ||
                        relation.indexOf('продолжение') >= 0;
                    const isPrequel = relation.indexOf('prequel') >= 0 ||
                        relation.indexOf('предыстория') >= 0;

                    // В хронологию попадают все связанные тайтлы (включая side story,
                    // recap и OVA), иначе у разных входных точек получался разный набор.
                    if (!nodes.has(other)) {
                        nodes.set(other, nodeFromAnime(anime));
                    }

                    if (isSequel) {
                        edges.push({ from: id, to: other });
                    } else if (isPrequel) {
                        edges.push({ from: other, to: id });
                    }

                    // Рекурсивно идём только по сюжетным связям: иначе через
                    // кроссоверы можно утащить в хронологию чужую франшизу.
                    if ((isSequel || isPrequel) && !seen.has(other) && nodes.size < 80) {
                        seen.add(other);
                        queue.push(other);
                    }
                });
            }

            const result = {
                at: Date.now(),
                nodes: Array.from(nodes.values()),
                edges: edges,
                incomplete: incomplete
            };

            if (incomplete) {
                // Неполную франшизу не кэшируем: иначе она закрепится на неделю.
                return cached || result;
            }

            franchises[key] = result;
            saveFranchises();
            return result;
        }

        function cleanText(text) {
            return String(text || '')
                .replace(/\[\/?[^\]]*\]/g, '')
                .replace(/&quot;/g, '"')
                .replace(/&amp;/g, '&')
                .replace(/&lt;/g, '<')
                .replace(/&gt;/g, '>')
                .replace(/&#39;/g, "'")
                .replace(/&nbsp;/g, ' ')
                .replace(/\r/g, '')
                .replace(/\n{3,}/g, '\n\n')
                .trim();
        }

        function entryFor(title) {
            const entry = map[normalize(title)];
            return entry && entry.id ? entry : null;
        }

        function saveDesc() {
            try {
                localStorage.setItem(SHIKI_DESC_KEY, JSON.stringify(desc));
            } catch (error) {
                /* noop */
            }
        }

        function notify() {
            if (notifyTimer) {
                return;
            }

            notifyTimer = setTimeout(() => {
                notifyTimer = 0;
                if (onChange) {
                    onChange();
                }
            }, 250);
        }

        function throttle() {
            const wait = Math.max(0, SHIKI_GAP - (Date.now() - lastCall));
            lastCall = Date.now() + wait;
            return new Promise((resolve) => setTimeout(resolve, wait));
        }

        async function getJson(url) {
            await throttle();

            let response = await fetch(url, {
                headers: { 'Accept': 'application/json' }
            });

            if (response.status === 429) {
                await new Promise((resolve) => setTimeout(resolve, 2000));
                response = await fetch(url, {
                    headers: { 'Accept': 'application/json' }
                });
            }

            if (!response.ok) {
                throw new Error('Shikimori: HTTP ' + response.status);
            }

            return response.json();
        }

        function similarity(a, b) {
            if (!a || !b) {
                return 0;
            }

            if (a === b) {
                return 1;
            }

            if (a.indexOf(b) >= 0 || b.indexOf(a) >= 0) {
                return 0.94;
            }

            const left = a.split(' ');
            const right = b.split(' ');
            const set = new Set(right);
            let common = 0;
            left.forEach((token) => {
                if (set.has(token)) {
                    common++;
                }
            });

            return (2 * common) / (left.length + right.length);
        }

        function hintKind(source) {
            return sourceHintKind(source);
        }

        function pickTitle(list, normalized, hint, year) {
            const ANIME_KIND_RANK = { tv: 5, ona: 4, ova: 3, movie: 2, special: 1, music: 0 };
            let best = null;
            let bestScore = 0;
            let bestRank = -Infinity;

            // Тип из источника (фильм/сериал) помогает выбрать правильную запись.
            const preferred = hint ? list.filter((anime) => anime && anime.kind === hint) : [];
            const pool = preferred.length > 0 ? preferred : list;

            pool.forEach((anime) => {
                const variants = [anime.russian, anime.name, anime.english, anime.japanese]
                    .concat(anime.synonyms || [])
                    .filter(Boolean);

                const aired = String(anime.aired_on || anime.airedOn || '');
                const animeYear = Number(aired.slice(0, 4)) || 0;

                variants.forEach((variant) => {
                    const variantNorm = normalize(variant);
                    let score = similarity(normalized, variantNorm);
                    const specificity = -Math.abs(normalized.length - variantNorm.length);
                    const kind = ANIME_KIND_RANK[anime && anime.kind] || 0;

                    // Год из карточки источника помогает отличить «Созданный в
                    // Бездне 2» от первого сезона, у которого в Shikimori
                    // название без цифры, и наоборот.
                    if (year && animeYear) {
                        if (animeYear === year) {
                            score += 0.08;
                        } else if (Math.abs(animeYear - year) <= 1) {
                            score += 0.04;
                        }
                    }

                    const rank = specificity * 100000 + kind * 100 + (Number(anime && anime.episodes) || 0);

                    if (score > bestScore) {
                        bestScore = score;
                        best = anime;
                        bestRank = rank;
                    } else if (score === bestScore && rank > bestRank) {
                        // При одинаковом сходстве выбираем более точное название,
                        // затем сериал (а не ONA/спешл).
                        best = anime;
                        bestRank = rank;
                    }
                });
            });

            return bestScore >= 0.86 ? best : null;
        }

        function baseTitle(title) {
            let text = String(title || '').trim();
            text = text
                .replace(/\s*[:\-–—]?\s*(?:сезон|season)\s*\d{1,2}\s*$/i, '')
                .replace(/\s*[:\-–—]?\s*\d{1,2}\s*(?:сезон|season)\s*$/i, '')
                .replace(/\s+\d{1,2}\s*$/i, '')
                .trim();
            return text;
        }

        function compact(detail, kindById) {
            const genres = [];
            const themes = [];

            (detail.genres || []).forEach((genre) => {
                const name = genre.russian || genre.name;
                if (!name) {
                    return;
                }

                const kind = kindById[genre.id] || 'genre';
                if (kind === 'theme') {
                    themes.push(name);
                } else {
                    genres.push(name);
                }
            });

            const episodes = Number(detail.episodes) || 0;
            let episodesAired = Number(detail.episodes_aired) || 0;

            // Shikimori иногда отстаёт с episodes_aired даже у завершённого
            // тайтла (например, «Кресло-танк»: 12 серий, 11/12). Если статус
            // released — все заявленные серии уже вышли.
            if (detail.status === 'released' && episodes > 0 && episodesAired < episodes) {
                episodesAired = episodes;
            }

            return {
                id: detail.id,
                name: detail.name || '',
                russian: detail.russian || '',
                kind: detail.kind || '',
                status: detail.status || '',
                episodes: episodes,
                episodesAired: episodesAired,
                duration: Number(detail.duration) || 0,
                rating: detail.rating || '',
                score: Number(detail.score) || 0,
                airedOn: detail.aired_on || '',
                releasedOn: detail.released_on || '',
                nextEpisodeAt: detail.next_episode_at || '',
                licenseName: detail.license_name_ru || '',
                source: '',
                premiere: '',
                synonyms: detail.synonyms || [],
                genres: genres,
                themes: themes,
                studios: (detail.studios || []).map((studio) => studio.russian || studio.name).filter(Boolean),
                image: detail.image && detail.image.original
                    ? 'https://shikimori.io' + detail.image.original
                    : '',
                at: Date.now()
            };
        }

        async function ensureGenres() {
            if (genres.length > 0) {
                return genres;
            }

            if (!genresPromise) {
                genresPromise = getJson(SHIKI_API + '/genres?kind=anime')
                    .then((list) => {
                        const seen = Object.create(null);
                        genres = (list || [])
                            .filter((genre) => genre.entry_type === 'Anime' &&
                                (genre.kind === 'genre' || genre.kind === 'theme'))
                            .map((genre) => ({
                                id: genre.id,
                                name: genre.russian || genre.name,
                                kind: genre.kind
                            }))
                            .filter((genre) => {
                                const key = normalize(genre.name);
                                if (!key || seen[key]) {
                                    return false;
                                }

                                seen[key] = true;
                                return true;
                            });

                        try {
                            localStorage.setItem(SHIKI_GENRES_KEY, JSON.stringify(genres));
                        } catch (error) {
                            /* noop */
                        }

                        return genres;
                    })
                    .catch(() => {
                        genresPromise = null;
                        return [];
                    });
            }

            return genresPromise;
        }

        async function pageInfo(id) {
            await throttle();

            try {
                const response = await fetch('https://shikimori.io/animes/' + id, {
                    headers: { 'Accept': 'text/html' }
                });

                if (!response.ok) {
                    return null;
                }

                const html = await response.text();
                const read = (label) => {
                    const match = html.match(new RegExp(
                        '>' + label + ':<\\/div>\\s*<div class="value">([\\s\\S]*?)<\\/div>\\s*<\\/div>'));
                    return match ? cleanText(match[1].replace(/<[^>]+>/g, ' ')) : '';
                };
                const readList = (label) => {
                    const match = html.match(new RegExp(
                        '>' + label + ':<\\/div>\\s*<div class="value">([\\s\\S]*?)<\\/div>\\s*<\\/div>'));
                    if (!match) {
                        return [];
                    }

                    const names = [];
                    const push = (name) => {
                        const value = cleanText(name);
                        if (value && names.indexOf(value) < 0) {
                            names.push(value);
                        }
                    };

                    const re = /<span class="genre-ru">([^<>]+)<\/span>/g;
                    let item = re.exec(match[1]);
                    while (item) {
                        push(item[1]);
                        item = re.exec(match[1]);
                    }

                    if (names.length === 0) {
                        const fallback = />([^<>]+)<\/a>/g;
                        item = fallback.exec(match[1]);
                        while (item) {
                            push(item[1]);
                            item = fallback.exec(match[1]);
                        }
                    }

                    return names;
                };

                return {
                    source: read('Первоисточник'),
                    premiere: read('Премьера в РФ'),
                    license: read('Лицензировано'),
                    genres: readList('Жанры'),
                    themes: readList('Темы')
                };
            } catch (error) {
                return null;
            }
        }

        function isSecondaryMatch(match, title) {
            const query = normalize(title);
            const candidate = normalize(match.russian || match.name);
            const extras = ['мини', 'mini', 'short', 'спешл', 'special', 'ova', 'recap', 'рекап', 'gekijou'];

            return extras.some((word) => candidate.indexOf(word) >= 0 && query.indexOf(word) < 0);
        }

        const ANILIST_KINDS = {
            TV: 'tv',
            MOVIE: 'movie',
            OVA: 'ova',
            ONA: 'ona',
            SPECIAL: 'special',
            MUSIC: 'music'
        };

        const ANILIST_STATUSES = {
            RELEASING: 'ongoing',
            FINISHED: 'released',
            NOT_YET_RELEASED: 'anons',
            CANCELLED: 'released',
            HIATUS: 'ongoing'
        };

        const ANILIST_SOURCES = {
            ORIGINAL: 'Оригинал',
            MANGA: 'Манга',
            LIGHT_NOVEL: 'Ранобэ',
            NOVEL: 'Новелла',
            VISUAL_NOVEL: 'Визуальная новелла',
            VIDEO_GAME: 'Игра',
            GAME: 'Игра',
            DOUJINSHI: 'Додзинси',
            ANIME: 'Аниме',
            WEB_NOVEL: 'Веб-новелла',
            COMIC: 'Комикс',
            MULTIMEDIA_PROJECT: 'Мультимедиа',
            PICTURE_BOOK: 'Книжка с картинками',
            OTHER: 'Другое'
        };

        const ANILIST_GENRES = {
            Action: 'Экшен',
            Adventure: 'Приключения',
            Comedy: 'Комедия',
            Drama: 'Драма',
            Ecchi: 'Этти',
            Fantasy: 'Фэнтези',
            Horror: 'Ужасы',
            'Mahou Shoujo': 'Махо-сёдзё',
            Mecha: 'Меха',
            Music: 'Музыка',
            Mystery: 'Детектив',
            Psychological: 'Психологическое',
            Romance: 'Романтика',
            'Sci-Fi': 'Фантастика',
            'Slice of Life': 'Повседневность',
            Sports: 'Спорт',
            Supernatural: 'Сверхъестественное',
            Thriller: 'Триллер',
            Demons: 'Демоны',
            Vampire: 'Вампиры',
            Historical: 'Исторический',
            Isekai: 'Исекай',
            Space: 'Космос',
            'Martial Arts': 'Боевые искусства',
            Military: 'Военное',
            School: 'Школа',
            Harem: 'Гарем',
            Josei: 'Дзёсэй',
            Seinen: 'Сэйнэн',
            Shoujo: 'Сёдзё',
            Shounen: 'Сёнэн'
        };

        function anilistDate(date) {
            if (!date || !date.year) {
                return '';
            }

            const month = String(date.month || 1).padStart(2, '0');
            const day = String(date.day || 1).padStart(2, '0');
            return date.year + '-' + month + '-' + day;
        }

        async function anilistRequest(term) {
            await throttle();

            try {
                const response = await fetch('https://graphql.anilist.co', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
                    body: JSON.stringify({
                        query: 'query($s:String){Page(perPage:8){media(search:$s,type:ANIME){id title{romaji english native} synonyms type status episodes duration seasonYear averageScore genres description source coverImage{extraLarge} studios(isMain:true){nodes{name}} startDate{year month day} endDate{year month day} nextAiringEpisode{airingAt episode}}}}',
                        variables: { s: term }
                    })
                });

                if (!response.ok) {
                    return [];
                }

                const json = await response.json();
                return (json && json.data && json.data.Page && json.data.Page.media) || [];
            } catch (error) {
                return [];
            }
        }

        async function sourceAltTitles(url) {
            if (!url) {
                return [];
            }

            await throttle();

            try {
                const response = await fetch(url, { headers: { 'Accept': 'text/html' } });
                if (!response.ok) {
                    return [];
                }

                const html = await response.text();
                const match = html.match(/Другие названия:<\/span>\s*([^<]+)</);
                if (!match) {
                    return [];
                }

                return match[1]
                    .split(/[\/;,]/)
                    .map((name) => name.trim())
                    .filter((name) => name.length > 2);
            } catch (error) {
                return [];
            }
        }

        function sourceSlugTitles(url) {
            if (!url) {
                return [];
            }

            try {
                const path = new URL(url).pathname;
                const last = path.replace(/\/+$/, '').split('/').pop() || '';
                const name = last
                    .replace(/\.html?$/i, '')
                    .replace(/^\d+-/, '')
                    .replace(/-/g, ' ')
                    .trim();

                return name.length > 3 ? [name] : [];
            } catch (error) {
                return [];
            }
        }

        async function findAniList(title) {
            const key = normalize(title);
            const origin = origins[key];
            const candidates = [];

            if (origin && origin.url) {
                sourceSlugTitles(origin.url).forEach((name) => candidates.push(name));
                (await sourceAltTitles(origin.url)).forEach((name) => candidates.push(name));
            }

            candidates.push(title);

            const normCandidates = candidates.map(normalize).filter(Boolean);
            let best = null;
            let bestScore = 0;

            for (const term of candidates.slice(0, 3)) {
                const list = await anilistRequest(term);
                list.forEach((media) => {
                    const variants = [
                        media.title && media.title.romaji,
                        media.title && media.title.english,
                        media.title && media.title.native
                    ].concat(media.synonyms || []).filter(Boolean);

                    variants.forEach((variant) => {
                        const normalized = normalize(variant);
                        normCandidates.forEach((candidate) => {
                            const score = similarity(candidate, normalized);
                            if (score > bestScore) {
                                bestScore = score;
                                best = media;
                            }
                        });
                    });
                });

                if (bestScore >= 0.96) {
                    break;
                }
            }

            if (!best || bestScore < 0.86) {
                return null;
            }

            const id = 'anilist:' + best.id;
            const description = cleanText(best.description || '');
            if (description) {
                desc[id] = description;
                saveDesc();
            }

            let episodesAired = best.episodes || 0;
            if (best.status === 'RELEASING' && best.nextAiringEpisode) {
                episodesAired = Math.max(0, best.nextAiringEpisode.episode - 1);
            }

            let nextEpisodeAt = '';
            if (best.nextAiringEpisode && best.nextAiringEpisode.airingAt) {
                const date = new Date(best.nextAiringEpisode.airingAt * 1000);
                const pad = (value) => String(value).padStart(2, '0');
                nextEpisodeAt = date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' +
                    pad(date.getDate()) + 'T' + pad(date.getHours()) + ':' + pad(date.getMinutes());
            }

            return {
                id: id,
                provider: 'anilist',
                name: best.title && best.title.romaji ? best.title.romaji : title,
                russian: title,
                kind: ANILIST_KINDS[best.type] || '',
                status: ANILIST_STATUSES[best.status] || '',
                episodes: Number(best.episodes) || 0,
                episodesAired: episodesAired,
                duration: Number(best.duration) || 0,
                rating: '',
                score: best.averageScore ? best.averageScore / 10 : 0,
                airedOn: anilistDate(best.startDate),
                releasedOn: anilistDate(best.endDate),
                nextEpisodeAt: nextEpisodeAt,
                licenseName: '',
                source: ANILIST_SOURCES[best.source] || '',
                premiere: '',
                synonyms: best.synonyms || [],
                genres: (best.genres || []).map((genre) => ANILIST_GENRES[genre] || genre),
                themes: [],
                studios: ((best.studios && best.studios.nodes) || []).map((studio) => studio.name),
                image: best.coverImage && best.coverImage.extraLarge ? best.coverImage.extraLarge : '',
                at: Date.now()
            };
        }

        async function resolve(title) {
            const normalized = normalize(title);
            if (!normalized) {
                return null;
            }

            const hint = hints[normalized];
            const year = years[normalized];
            let list = await getJson(SHIKI_API + '/animes?search=' +
                encodeURIComponent(title) + '&limit=6');

            let match = Array.isArray(list) && list.length > 0
                ? pickTitle(list, normalized, hint, year)
                : null;

            // «Созданный в Бездне 2» Shikimori знает как «...: Солнце,
            // вспыхнувшее в Золотом городе». Если по полному названию не
            // нашли — ищем по базовому названию и выбираем сезон по году.
            if (!match) {
                const base = baseTitle(title);
                if (base && normalize(base) !== normalized) {
                    list = await getJson(SHIKI_API + '/animes?search=' +
                        encodeURIComponent(base) + '&limit=8');
                    if (Array.isArray(list) && list.length > 0) {
                        match = pickTitle(list, normalize(base), hint, year);
                    }
                }
            }

            if (!match) {
                return await findAniList(title);
            }

            // Источник говорит «фильм», а Shikimori нашёл только сериал —
            // не подставляем 12 серий фильму.
            if (hint === 'movie' && match.kind !== 'movie') {
                return {
                    id: 'source:' + normalized,
                    provider: 'source',
                    name: title,
                    russian: title,
                    kind: 'movie',
                    status: '',
                    episodes: 1,
                    episodesAired: 1,
                    duration: 0,
                    rating: '',
                    score: 0,
                    airedOn: '',
                    releasedOn: '',
                    nextEpisodeAt: '',
                    licenseName: '',
                    source: '',
                    premiere: '',
                    synonyms: [],
                    genres: [],
                    themes: [],
                    studios: [],
                    image: '',
                    at: Date.now()
                };
            }

            // Shikimori скрывает часть тайтлов в РФ и отдаёт вместо них мини-аниме
            // или спешлы — в таком случае пробуем AniList.
            if (isSecondaryMatch(match, title)) {
                const fallback = await findAniList(title);
                if (fallback) {
                    return fallback;
                }
            }

            const catalog = await ensureGenres();
            const kindById = Object.create(null);
            catalog.forEach((genre) => {
                kindById[genre.id] = genre.kind;
            });

            const detail = await getJson(SHIKI_API + '/animes/' + match.id);
            const entry = compact(detail, kindById);

            // Показываем основные поля сразу, не дожидаясь страницы с первоисточником.
            map[normalized] = entry;
            scheduleSaveMap();
            notify();

            const page = await pageInfo(detail.id);
            if (page) {
                entry.source = page.source || '';
                entry.premiere = page.premiere || '';
                entry.licenseName = page.license || entry.licenseName;

                if (page.genres.length > 0) {
                    entry.genres = page.genres;
                }

                if (page.themes.length > 0) {
                    entry.themes = page.themes;
                }
            }

            return entry;
        }

        async function worker() {
            if (running >= MAX_WORKERS) {
                return;
            }

            running++;

            try {
                while (queue.length > 0) {
                    const title = queue.shift();
                    const key = normalize(title);
                    if (!key) {
                        continue;
                    }

                    try {
                        const entry = await resolve(title);
                        map[key] = entry || { id: 0, at: Date.now() };
                        scheduleSaveMap();
                    } catch (error) {
                        // Сеть или лимит — попробуем в следующий раз.
                        delete pending[key];
                        continue;
                    }

                    delete pending[key];
                    notify();
                }
            } finally {
                running--;
                if (queue.length > 0) {
                    worker();
                }
            }
        }

        function ensureTitles(titles, priority) {
            const now = Date.now();
            const additions = [];

            (titles || []).forEach((title) => {
                const key = normalize(title);
                if (!key || pending[key]) {
                    return;
                }

                const known = map[key];
                const ttl = known && !known.id ? 60 * 60 * 1000 : SHIKI_TTL;
                if (known && now - (known.at || 0) < ttl) {
                    return;
                }

                pending[key] = true;
                additions.push(title);
            });

            if (additions.length > 0) {
                queue = priority ? additions.concat(queue) : queue.concat(additions);
                worker();
            }
        }

        async function staffFor(id) {
            await throttle();

            try {
                const response = await fetch('https://shikimori.io/animes/' + id + '/staff', {
                    headers: { 'Accept': 'text/html' }
                });

                if (!response.ok) {
                    return [];
                }

                const html = await response.text();
                const parts = html.split('b-db_entry-variant-list_item').slice(1);
                const staff = [];

                parts.forEach((part) => {
                    const chunk = part.slice(0, 1500);
                    const ru = chunk.match(/<span class="name-ru">([^<]+)<\/span>/);
                    const en = chunk.match(/<span class="name-en">([^<]+)<\/span>/);
                    const role = chunk.match(/<div class="b-tag">([^<]+)<\/div>/);
                    const img = chunk.match(/<img src="([^"]+)"/);
                    const name = cleanText(ru ? ru[1] : (en ? en[1] : ''));

                    if (!name) {
                        return;
                    }

                    staff.push({
                        name: name,
                        role: role ? cleanText(role[1]) : '',
                        image: img ? img[1] : ''
                    });
                });

                return staff.slice(0, 10);
            } catch (error) {
                return [];
            }
        }

        function loadPageData(title, callback) {
            const entry = entryFor(title);
            if (!entry) {
                callback(null);
                return;
            }

            // У записей из AniList/источника нет связанного/авторов/героев Shikimori.
            if (entry.provider === 'anilist' || entry.provider === 'source') {
                callback({ at: Date.now(), related: [], staff: [], characters: [] });
                return;
            }

            const cached = pages[entry.id];
            if (cached && Date.now() - (cached.at || 0) < SHIKI_TTL) {
                callback(cached);
                return;
            }

            const result = { at: Date.now(), related: [], staff: [], characters: [] };
            const done = (ok) => {
                if (ok) {
                    pages[entry.id] = result;
                    const ids = Object.keys(pages);
                    if (ids.length > 200) {
                        delete pages[ids[0]];
                    }

                    savePages();
                }

                callback(result);
            };

            Promise.all([
                getJson(SHIKI_API + '/animes/' + entry.id + '/roles').catch(() => []),
                getJson(SHIKI_API + '/animes/' + entry.id + '/related').catch(() => [])
            ]).then(([roles, related]) => {
                result.characters = (roles || [])
                    .filter((role) => role && role.character && (role.roles || []).indexOf('Main') >= 0)
                    .map((role) => ({
                        name: role.character.russian || role.character.name,
                        image: role.character.image && role.character.image.original
                            ? 'https://shikimori.io' + role.character.image.original
                            : ''
                    }))
                    .slice(0, 12);

                result.related = (related || [])
                    .filter((link) => link && link.anime)
                    .map((link) => ({
                        id: link.anime.id || 0,
                        title: link.anime.russian || link.anime.name,
                        altTitle: link.anime.name || '',
                        relation: link.relation_russian || link.relation || '',
                        kind: link.anime.kind || '',
                        year: String(link.anime.aired_on || '').slice(0, 4),
                        status: link.anime.status || '',
                        image: link.anime.image && link.anime.image.original
                            ? 'https://shikimori.io' + link.anime.image.original
                            : ''
                    })).slice(0, 8);

                return staffFor(entry.id);
            }).then((staff) => {
                result.staff = staff || [];
                done(result.related.length > 0 || result.characters.length > 0 || result.staff.length > 0);
            }).catch(() => done(false));
        }

        return {
            similarity: similarity,

            onChange(callback) {
                onChange = callback;
            },

            get(title) {
                return entryFor(title);
            },

            /// Ставит в очередь тайтлы без метаданных (и устаревшие старше недели).
            /// Можно передавать как названия, так и элементы каталога (нужны для
            /// поиска оригинального названия при fallback на AniList).
            ensure(input, priority) {
                const titles = [];

                (input || []).forEach((entry) => {
                    if (typeof entry === 'string') {
                        titles.push(entry);
                        return;
                    }

                    if (!entry || !entry.title) {
                        return;
                    }

                    const key = normalize(entry.title);
                    const source = (entry.sources || [])[0];
                    if (key && source && source.url && !origins[key]) {
                        origins[key] = { url: source.url, sourceId: source.sourceId || '' };
                    }

                    const hint = hintKind(entry) || hintKind(source);
                    if (key && hint && !hints[key]) {
                        hints[key] = hint;
                    }

                    const year = Number(entry.year) || 0;
                    if (key && year && !years[key]) {
                        years[key] = year;
                    }

                    titles.push(entry.title);
                });

                ensureTitles(titles, priority);
            },

            genres(callback) {
                ensureGenres().then((list) => callback(list || []));
            },

            filterTitles(filters, callback) {
                const f = filters || {};
                const parts = [];

                if (f.kind) parts.push('kind=' + encodeURIComponent(f.kind));
                if (f.status) parts.push('status=' + encodeURIComponent(f.status));
                if (f.rating) parts.push('rating=' + encodeURIComponent(f.rating));
                if (f.score) parts.push('score=' + Number(f.score));
                if (f.year) parts.push('season=' + encodeURIComponent(f.year));

                ensureGenres().then((catalog) => {
                    const byName = Object.create(null);
                    (catalog || []).forEach((genre) => {
                        byName[genre.name] = genre.id;
                    });

                    const ids = (f.genres || [])
                        .map((name) => byName[name])
                        .filter(Boolean);

                    if (ids.length > 0) {
                        parts.push('genre=' + ids.join(','));
                    }

                    if (parts.length === 0) {
                        callback([]);
                        return;
                    }

                    const query = parts.join('&') + '&limit=50&order=ranked';
                    const titles = [];

                    const next = (page) => {
                        getJson(SHIKI_API + '/animes?' + query + '&page=' + page)
                            .then((list) => {
                                if (!Array.isArray(list) || list.length === 0) {
                                    callback(titles);
                                    return;
                                }

                                list.forEach((anime) => {
                                    const title = anime.russian || anime.name;
                                    if (title && titles.indexOf(title) < 0) {
                                        titles.push(title);
                                    }
                                });

                                if (list.length < 50 || page >= 6) {
                                    callback(titles);
                                    return;
                                }

                                next(page + 1);
                            })
                            .catch(() => callback(titles));
                    };

                    next(1);
                });
            },

            characters(query, callback) {
                const text = String(query || '').trim();
                if (text.length < 2) {
                    callback([]);
                    return;
                }

                const titles = [];
                const add = (title) => {
                    const value = String(title || '').trim();
                    if (!value || normalize(value) === normalize(text) || titles.indexOf(value) >= 0) {
                        return;
                    }

                    titles.push(value);
                };

                const byCharacters = async () => {
                    const list = await getJson(SHIKI_API + '/characters/search?search=' + encodeURIComponent(text));
                    const chars = (list || []).slice(0, 2);

                    for (const character of chars) {
                        try {
                            const detail = await getJson(SHIKI_API + '/characters/' + character.id);
                            (detail.animes || []).forEach((anime) => {
                                if ((anime.roles || []).indexOf('Main') >= 0) {
                                    add(anime.russian || anime.name);
                                }
                            });
                        } catch (error) {
                            /* noop */
                        }
                    }
                };

                // Названия с Shikimori — помогают найти тайтл по английскому
                // названию, когда источники ищут только по русскому.
                const byTitles = async () => {
                    const list = await getJson(SHIKI_API + '/animes?search=' +
                        encodeURIComponent(text) + '&limit=8');

                    (list || []).forEach((anime) => {
                        add(anime.russian);
                        add(anime.name);
                    });
                };

                const firstWord = normalize(text).split(' ')[0] || '';

                const byStudios = async () => {
                    await throttle();
                    const response = await fetch('https://shikimori.io/studios?search=' +
                        encodeURIComponent(text), { headers: { 'Accept': 'text/html' } });
                    if (!response.ok) {
                        return;
                    }

                    const html = await response.text();
                    const ids = [];
                    const re = /<a class="name" href="\/animes\/studio\/(\d+)-[^"]*" title="([^"]*)"/g;
                    let item = re.exec(html);
                    while (item && ids.length < 2) {
                        if (!firstWord || normalize(item[2]).indexOf(firstWord) >= 0) {
                            ids.push(item[1]);
                        }

                        item = re.exec(html);
                    }

                    for (const id of ids) {
                        const list = await getJson(SHIKI_API + '/animes?studio=' + id + '&limit=24')
                            .catch(() => []);
                        (list || []).slice(0, 6).forEach((anime) => add(anime.russian || anime.name));
                    }
                };

                const byPeople = async () => {
                    await throttle();
                    const response = await fetch('https://shikimori.io/people?search=' +
                        encodeURIComponent(text), { headers: { 'Accept': 'text/html' } });
                    if (!response.ok) {
                        return;
                    }

                    const html = await response.text();
                    const ids = [];
                    const blocks = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g) || [];

                    blocks.forEach((block) => {
                        try {
                            const json = JSON.parse(block.replace(/<\/?script[^>]*>/g, ''));
                            if (!json || json['@type'] !== 'ItemList' || !Array.isArray(json.itemListElement)) {
                                return;
                            }

                            json.itemListElement.forEach((element) => {
                                const match = /\/people\/(\d+)-/.exec(element.url || '');
                                if (!match) {
                                    return;
                                }

                                const name = normalize(element.name || '');
                                if (firstWord && name.indexOf(firstWord) < 0) {
                                    return;
                                }

                                if (ids.indexOf(match[1]) < 0 && ids.length < 2) {
                                    ids.push(match[1]);
                                }
                            });
                        } catch (error) {
                            /* noop */
                        }
                    });

                    for (const id of ids) {
                        const person = await getJson(SHIKI_API + '/people/' + id).catch(() => null);
                        (person && person.works ? person.works : []).forEach((work) => {
                            if (work.anime) {
                                add(work.anime.russian || work.anime.name);
                            }
                        });
                    }
                };

                Promise.all([byTitles(), byCharacters(), byStudios(), byPeople()])
                    .then(() => callback(titles.slice(0, 8)))
                    .catch(() => callback(titles.slice(0, 8)));
            },

            loadPage(title, callback) {
                loadPageData(title, callback);
            },

            franchise(title) {
                const entry = entryFor(title);
                if (!entry || !entry.id) {
                    return Promise.resolve(null);
                }

                return loadFranchise(entry.id).catch(() => null);
            },

            franchiseById(id) {
                return loadFranchise(id).catch(() => null);
            },

            description(title) {
                const entry = entryFor(title);
                if (!entry) {
                    return '';
                }

                return desc[entry.id] || '';
            },

            loadDescription(title, callback) {
                const retry = (tries) => {
                    const entry = entryFor(title);
                    if (!entry) {
                        if (tries > 0) {
                            setTimeout(() => retry(tries - 1), 1200);
                        } else {
                            callback('');
                        }

                        return;
                    }

                    if (desc[entry.id]) {
                        callback(desc[entry.id]);
                        return;
                    }

                    if (entry.provider === 'anilist' || entry.provider === 'source') {
                        callback('');
                        return;
                    }

                    getJson(SHIKI_API + '/animes/' + entry.id)
                        .then((detail) => {
                            const text = cleanText(detail.description);
                            if (!text) {
                                callback('');
                                return;
                            }

                            desc[entry.id] = text;

                            const ids = Object.keys(desc);
                            if (ids.length > 300) {
                                delete desc[ids[0]];
                            }

                            saveDesc();
                            callback(text);
                        })
                        .catch(() => callback(''));
                };

                if (!entryFor(title)) {
                    ensureTitles([title]);
                }

                retry(8);
            }
        };
    })();

    /* ------------------------- Закладки ------------------------- */

    const Bookmarks = (function () {
        const KEY = 'animeagg.bookmarks.v1';
        let items = [];

        try {
            items = JSON.parse(localStorage.getItem(KEY) || '[]') || [];
        } catch (error) {
            items = [];
        }

        function persist() {
            try {
                localStorage.setItem(KEY, JSON.stringify(items));
            } catch (error) {
                /* noop */
            }
        }

        // Оставляем в закладках только ссылки текущего источника AnimeGO.
        (function cleanSources() {
            let changed = false;
            items = items.filter((entry) => {
                if (!entry || !Array.isArray(entry.sources)) {
                    return true;
                }

                const next = entry.sources.filter((source) => {
                    if (!source || source.sourceId !== 'animego') {
                        return true;
                    }

                    return /^https?:\/\/animego\.me\//i.test(String(source.url || ''));
                });

                if (next.length !== entry.sources.length) {
                    entry.sources = next;
                    changed = true;
                }

                if (entry.sources.length === 0) {
                    changed = true;
                    return false;
                }

                return true;
            });

            if (changed) {
                persist();
            }
        })();

        return {
            all() {
                return items;
            },
            has(id) {
                return items.some((entry) => entry.id === id);
            },
            get(id) {
                return items.find((entry) => entry.id === id) || null;
            },
            add(entry) {
                if (!entry || !entry.id || items.some((b) => b.id === entry.id)) {
                    return false;
                }

                items.unshift(entry);
                persist();
                return true;
            },
            remove(id) {
                const before = items.length;
                items = items.filter((entry) => entry.id !== id);
                if (items.length !== before) {
                    persist();
                    return true;
                }

                return false;
            },
            update(id, patch) {
                const entry = items.find((b) => b.id === id);
                if (!entry) {
                    return;
                }

                Object.assign(entry, patch);
                persist();
            }
        };
    })();

    function parseEpisodeNumber(label) {
        const text = String(label || '');
        // «12 серия», «13 из 13 серий», «2 сезон 12 серия» — берём номер у слова «серия».
        const withWord = text.match(/(\d+)\s*(?:сери|серий|эп|episode|ep\b)/i);
        if (withWord) {
            return Number(withWord[1]);
        }

        const match = text.match(/(\d+)/);
        return match ? Number(match[1]) : 0;
    }

    // Источник с сериями предпочтительнее встроенного трейлера/анонса.
    function sourceScore(source) {
        let score = parseEpisodeNumber(source && source.episode) * 2;
        if (((source && source.episode) || '').trim()) {
            score += 200;
        }

        if (normalize(source && source.status) === 'анонс') {
            score -= 1000;
        }

        return score;
    }

    function findSectionItem(id) {
        let found = null;
        state.data.forEach((section) => {
            if (!found && section.byId.has(id)) {
                found = section.byId.get(id);
            }
        });

        return found;
    }

    // Плашка «Новинка» живёт 1 день с момента выхода новой серии.
    const NEW_BADGE_TTL = 24 * 60 * 60 * 1000;

    /// Отслеживает последнее известное число серий по каждому тайтлу.
    /// Плашка появляется, когда серий стало больше, и снимается через 1 день
    /// или когда последняя серия просмотрена (для закладок).
    const NewBadges = (function () {
        const KEY = 'animeagg.episodes.v1';
        let map = {};

        try {
            map = JSON.parse(localStorage.getItem(KEY) || '{}') || {};
        } catch (error) {
            map = {};
        }

        function save() {
            try {
                localStorage.setItem(KEY, JSON.stringify(map));
            } catch (error) {
                /* noop */
            }
        }

        function episodeOf(item) {
            let max = parseEpisodeNumber(item && item.episode);
            const sources = (item && item.sources) || [];
            sources.forEach((source) => {
                max = Math.max(max, parseEpisodeNumber(source.episode));
            });

            return max;
        }

        let dirty = false;

        function process(item, now) {
            if (!item || !item.id) {
                return null;
            }

            const episode = episodeOf(item);
            if (episode <= 0) {
                item._newAt = 0;
                return null;
            }

            const known = map[item.id];
            if (!known) {
                map[item.id] = { ep: episode, at: 0 };
                dirty = true;
            } else if (episode > known.ep) {
                // Вышла новая серия — запоминаем момент появления.
                map[item.id] = { ep: episode, at: now };
                dirty = true;
            }

            const entry = map[item.id];
            let at = 0;

            if (entry && entry.at && now - entry.at < NEW_BADGE_TTL) {
                // Просмотрел последнюю серию — плашку снимаем.
                const bookmark = Bookmarks.get(item.id);
                if (!bookmark || (Number(bookmark.watched) || 0) < entry.ep) {
                    at = entry.at;
                }
            }

            item._newAt = at;
            return at ? { at: at } : null;
        }

        return {
            /// Возвращает { at } для «Новинки» или null, если плашки нет.
            observe(item) {
                dirty = false;
                const badge = process(item, Date.now());
                if (dirty) {
                    save();
                    dirty = false;
                }

                return badge;
            },

            /// Пакетная проверка страницы: одна запись в localStorage вместо
            /// отдельного сохранения на каждую карточку.
            annotate(items) {
                const now = Date.now();
                dirty = false;
                (items || []).forEach((item) => process(item, now));

                if (dirty) {
                    save();
                    dirty = false;
                }
            }
        };
    })();

    function bookmarkItems() {
        const items = Bookmarks.all().map((entry) => {
            const current = findSectionItem(entry.id);
            const badge = NewBadges.observe(current || {
                id: entry.id,
                episode: entry.episode,
                sources: entry.sources || []
            });

            // Первое появление новой серии поднимает закладку в топ.
            if (badge && (entry.sortAt || 0) < badge.at) {
                entry.sortAt = badge.at;
                Bookmarks.update(entry.id, { sortAt: badge.at });
            }

            return {
                id: entry.id,
                title: entry.title,
                coverUrl: (current && current.coverUrl) || entry.coverUrl,
                status: current ? current.status : '',
                episode: current ? current.episode : entry.episode,
                year: current ? current.year : '',
                season: current ? current.season : '',
                sources: current && current.sources && current.sources.length
                    ? current.sources
                    : (entry.sources || []),
                isNew: !!badge,
                _newAt: badge ? badge.at : 0,
                sortAt: entry.sortAt || 0,
                addedAt: entry.addedAt || 0
            };
        });

        items.sort((a, b) => (b.sortAt || b.addedAt || 0) - (a.sortAt || a.addedAt || 0));
        return items;
    }

    function updateBookmarkButtons() {
        document.querySelectorAll('[data-action="bookmark"]').forEach((button) => {
            const id = button.getAttribute('data-id');
            const active = Bookmarks.has(id);
            button.classList.toggle('is-active', active);
            button.title = active ? 'Убрать из закладок' : 'Добавить в закладки';
        });
    }

    function toggleBookmark(item) {
        if (!item || !item.id) {
            return false;
        }

        if (Bookmarks.has(item.id)) {
            Bookmarks.remove(item.id);
        } else {
            Bookmarks.add({
                id: item.id,
                title: item.title,
                coverUrl: item.coverUrl || '',
                episode: item.episode || '',
                watched: 0,
                sources: item.sources || [],
                addedAt: Date.now(),
                sortAt: Date.now()
            });
        }

        renderTabs();
        updateBookmarkButtons();

        if (state.mode === 'bookmarks') {
            renderGrid();
            updateMeta();
        }

        return Bookmarks.has(item.id);
    }

    function sec() {
        if (!state.activeSectionId) {
            return null;
        }

        if (!state.data.has(state.activeSectionId)) {
            state.data.set(state.activeSectionId, createSectionState());
        }

        return state.data.get(state.activeSectionId);
    }

    /* ------------------------- Тосты ------------------------- */

    function changelogMarkup(markdown) {
        const inline = (text) => escapeHtml(text)
            .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
            .replace(/`([^`]+)`/g, '<code>$1</code>');

        let html = '';
        let inList = false;
        let skipSection = false;
        const closeList = () => {
            if (inList) {
                html += '</ul>';
                inList = false;
            }
        };

        String(markdown || '').replace(/\r/g, '').split('\n').forEach((raw) => {
            const line = raw.trim();
            if (!line) {
                closeList();
                return;
            }

            if (line.indexOf('## ') === 0 || line.indexOf('# ') === 0) {
                closeList();
                const heading = line.replace(/^#+\s*/, '').trim();
                skipSection = /^сборка$/i.test(heading);
                if (!skipSection) {
                    html += '<h3>' + inline(heading) + '</h3>';
                }

                return;
            }

            if (skipSection) {
                return;
            }

            if (/^[-*]\s+/.test(line)) {
                if (!inList) {
                    html += '<ul>';
                    inList = true;
                }

                html += '<li>' + inline(line.replace(/^[-*]\s+/, '')) + '</li>';
                return;
            }

            closeList();
            html += '<p>' + inline(line) + '</p>';
        });

        closeList();
        return html;
    }

    function closeChangelog() {
        if (!el.changelogModal) {
            return;
        }

        el.changelogModal.hidden = true;
        document.body.classList.remove('has-changelog');
        if (el.changelogModal.dataset.version) {
            try {
                localStorage.setItem(STORAGE_CHANGELOG, el.changelogModal.dataset.version);
            } catch (error) {
                /* noop */
            }
        }
    }

    function showChangelog(message) {
        if (!message || !message.version || !message.body || !el.changelogModal) {
            return;
        }

        let seen = '';
        try {
            seen = localStorage.getItem(STORAGE_CHANGELOG) || '';
        } catch (error) {
            seen = '';
        }

        if (seen === String(message.version)) {
            return;
        }

        el.changelogModal.dataset.version = String(message.version);
        el.changelogTitle.textContent = 'Что нового в v' + message.version;
        el.changelogBody.innerHTML = changelogMarkup(message.body);
        el.changelogModal.hidden = false;
        document.body.classList.add('has-changelog');
        el.changelogOk.focus();
    }

    function toast(kind, message) {
        if (!message || !el.toasts) {
            return;
        }

        const node = document.createElement('div');
        node.className = 'toast toast--' + (kind || 'info');
        node.innerHTML = '<span class="toast__dot"></span><span class="toast__text">' + escapeHtml(message) + '</span>';
        el.toasts.appendChild(node);

        setTimeout(() => {
            node.classList.add('is-hiding');
            setTimeout(() => node.remove(), 260);
        }, 6000);

        while (el.toasts.children.length > 4) {
            el.toasts.firstChild.remove();
        }
    }

    /* ------------------------- Фильтры ------------------------- */

    let genreOptions = [];

    function filtersActive() {
        const f = state.filters;
        return !!(f.kind || f.status || f.rating || f.year || f.score || f.genres.length > 0);
    }

    function activeFilterCount() {
        const f = state.filters;
        let count = 0;
        if (f.kind) count++;
        if (f.status) count++;
        if (f.rating) count++;
        if (f.year) count++;
        if (f.score) count++;
        if (f.genres.length > 0) count++;
        return count;
    }

    function matchesFilters(item) {
        if (!filtersActive()) {
            return true;
        }

        const meta = Shiki.get(item.title);
        if (!meta) {
            return false;
        }

        const f = state.filters;

        if (f.kind && meta.kind !== f.kind) {
            return false;
        }

        if (f.status && meta.status !== f.status) {
            return false;
        }

        if (f.rating && meta.rating !== f.rating) {
            return false;
        }

        if (f.year && String(meta.airedOn || '').slice(0, 4) !== f.year) {
            return false;
        }

        if (f.score && meta.score < f.score) {
            return false;
        }

        if (f.genres.length > 0) {
            const genres = (meta.genres || []).concat(meta.themes || []);
            if (!f.genres.every((genre) => genres.indexOf(genre) >= 0)) {
                return false;
            }
        }

        return true;
    }

    const FILTER_KINDS = [['', 'Все'], ['tv', 'ТВ'], ['movie', 'Фильм'], ['ova', 'OVA'], ['ona', 'ONA'], ['special', 'Спешл']];
    const FILTER_STATUSES = [['', 'Все'], ['ongoing', 'Онгоинг'], ['released', 'Вышло'], ['anons', 'Анонс']];
    const FILTER_RATINGS = [['', 'Все'], ['g', 'G'], ['pg', 'PG'], ['pg_13', 'PG-13'], ['r', 'R'], ['r_plus', 'R+'], ['rx', 'RX']];
    const FILTER_SCORES = [[0, 'Любая'], [6, 'от 6'], [7, 'от 7'], [8, 'от 8'], [9, 'от 9']];

    function filterOptions(options, current) {
        return options.map((option) => '<option value="' + escapeHtml(option[0]) + '"' +
            (String(current) === String(option[0]) ? ' selected' : '') + '>' +
            escapeHtml(option[1]) + '</option>').join('');
    }

    function filterSelect(label, id, options, current) {
        return '<label class="fselect">' +
            '<span class="fselect__label">' + escapeHtml(label) + '</span>' +
            '<span class="fselect__control">' +
                '<select id="' + id + '">' + filterOptions(options, current) + '</select>' +
                '<svg class="field__arrow" viewBox="0 0 24 24" aria-hidden="true">' +
                '<path d="M7.4 9.3 12 13.9l4.6-4.6 1.4 1.4-6 6-6-6 1.4-1.4Z"/></svg>' +
            '</span>' +
            '</label>';
    }

    function renderFilters() {
        if (!el.filtersInner) {
            return;
        }

        const f = state.filters;
        const years = [['', 'Любой']];
        for (let year = 2027; year >= 1990; year--) {
            years.push([String(year), String(year)]);
        }

        const genreChecks = genreOptions.map((genre) =>
            '<label class="fcheck"><input type="checkbox" data-genre-check value="' +
            escapeHtml(genre.name) + '"' + (f.genres.indexOf(genre.name) >= 0 ? ' checked' : '') +
            '><span>' + escapeHtml(genre.name) + '</span></label>').join('');

        const genreLabel = f.genres.length === 0
            ? 'Все жанры'
            : (f.genres.length === 1 ? f.genres[0] : 'Выбрано: ' + f.genres.length);

        el.filtersInner.innerHTML =
            '<div class="filters__head">' +
                '<span class="filters__title">ФИЛЬТРЫ</span>' +
                '<button class="filters__reset" type="button" data-action="filters-reset">Сбросить</button>' +
            '</div>' +
            '<div class="filters__grid">' +
                filterSelect('Тип', 'filterKind', FILTER_KINDS, f.kind) +
                filterSelect('Статус', 'filterStatus', FILTER_STATUSES, f.status) +
                filterSelect('Рейтинг', 'filterRating', FILTER_RATINGS, f.rating) +
                filterSelect('Оценка', 'filterScore', FILTER_SCORES, f.score) +
                filterSelect('Год', 'filterYear', years, f.year) +
                '<div class="fselect fselect--genres">' +
                    '<span class="fselect__label">Жанры</span>' +
                    '<button class="fselect__control fselect__button" type="button" ' +
                        'data-action="genres-toggle" aria-haspopup="true">' +
                        '<span>' + escapeHtml(genreLabel) + '</span>' +
                        '<svg class="field__arrow" viewBox="0 0 24 24" aria-hidden="true">' +
                        '<path d="M7.4 9.3 12 13.9l4.6-4.6 1.4 1.4-6 6-6-6 1.4-1.4Z"/></svg>' +
                    '</button>' +
                    '<div class="fselect__menu">' +
                        (genreChecks || '<div class="fselect__empty">Загрузка…</div>') +
                    '</div>' +
                '</div>' +
            '</div>';
    }

    function updateGenresButton() {
        const label = el.filtersInner.querySelector('[data-action="genres-toggle"] span');
        if (!label) {
            return;
        }

        const f = state.filters;
        label.textContent = f.genres.length === 0
            ? 'Все жанры'
            : (f.genres.length === 1 ? f.genres[0] : 'Выбрано: ' + f.genres.length);
    }

    function applyFilters() {
        if (state.activeTabId !== 'home') {
            activateTab('home');
        }

        if (!filtersActive()) {
            const section = sec();
            const wasFull = state.filters.fullLoaded || (section && section.nextPage > 2);
            state.filters.titles = null;
            state.filters.titlesReady = false;
            state.filters.results = [];
            state.filters.loading = false;
            state.filters.fullLoaded = false;
            renderTabs();

            if (state.mode === 'search' || state.mode === 'bookmarks') {
                renderGrid();
                updateMeta();
                updateProgress();
                return;
            }

            if (wasFull) {
                resetCatalogView();
            } else {
                renderGrid();
                updateMeta();
            }

            return;
        }

        if (state.mode !== 'catalog' && state.mode !== 'search' && state.mode !== 'bookmarks') {
            state.mode = 'catalog';
            document.body.classList.remove('is-bookmarks');
        }

        // Во время поиска и в закладках фильтры применяются к уже найденным
        // результатам, а не запускают повторный обход всего каталога.
        if (state.mode === 'search' || state.mode === 'bookmarks') {
            state.filters.results = [];
            state.filters.loading = false;
            state.filters.fullLoaded = false;
            el.catalogView.scrollTop = 0;
            renderTabs();
            renderGrid();
            updateMeta();
            updateProgress();
            return;
        }

        startFilterSearch();
    }

    function startFilterSearch() {
        state.filters.results = [];
        state.filters.loading = true;
        state.filters.fullLoaded = false;
        state.filters.page = 0;
        state.filters.total = 0;
        state.filters.titles = null;
        state.filters.titlesReady = false;

        const section = sec();
        if (!section) {
            return;
        }

        renderTabs();
        el.catalogView.scrollTop = 0;
        clearGrid();
        removeSkeletons();
        renderSkeletons(6);
        updateProgress();
        updateMeta();

        if (window.AppShiki) {
            window.AppShiki.filterTitles(state.filters, (titles) => {
                if (!filtersActive()) {
                    return;
                }

                state.filters.titles = titles || [];
                state.filters.titlesReady = true;
                matchFilterItems(section.items);
                renderGrid();
                updateMeta();
                maybeFinishFilterLoad();
            });
        }

        if (section.loaded && !section.hasMore) {
            state.filters.fullLoaded = true;
            maybeFinishFilterLoad();
        } else {
            requestNextCatalogPage();
        }
    }

    function requestNextCatalogPage() {
        const section = sec();
        if (!section || !filtersActive()) {
            return;
        }

        if (state.loading || section.loadingMore) {
            return;
        }

        if (!section.hasMore) {
            state.filters.fullLoaded = true;
            return;
        }

        section.loadingMore = true;
        Bridge.send('catalog.more', { count: 4 });
    }

    function maybeFinishFilterLoad() {
        const section = sec();
        if (!section || !filtersActive()) {
            return;
        }

        if (!state.filters.titlesReady || !section.loaded || section.hasMore) {
            return;
        }

        state.filters.loading = false;
        state.filters.fullLoaded = true;
        updateProgress();
        updateMeta();
        renderGrid();
    }

    function filterTitleMatches(title, value) {
        if (value === title) {
            return true;
        }

        // Короткие названия сравниваем только целиком: иначе «ре» из списка
        // Shikimori совпадает с «Кресло», «Псайрен» и половиной каталога.
        if (value.length < 4 || title.length < 4) {
            return false;
        }

        // «Блич» / «Блич: ...» — короткое название может быть началом.
        if (title.indexOf(value) === 0 || value.indexOf(title) === 0) {
            return true;
        }

        if (value.length < 6 || title.length < 6) {
            return false;
        }

        if (Math.abs(title.length - value.length) > 32) {
            return false;
        }

        // Совпадение целыми словами, а не случайной подстрокой внутри слова.
        return (' ' + title + ' ').indexOf(' ' + value + ' ') >= 0;
    }

    function matchFilterItems(items) {
        if (!state.filters.titlesReady) {
            return;
        }

        const titles = (state.filters.titles || []).map(normalize).filter(Boolean);
        if (titles.length === 0) {
            return;
        }

        const known = new Set(state.filters.results.map((item) => item.id));

        (items || []).forEach((item) => {
            if (known.has(item.id)) {
                return;
            }

            const title = normalize(item.title);
            const meta = Shiki.get(item.title);

            // Если метаданные уже есть — доверяем им больше, чем названию.
            if (meta) {
                if (!matchesFilters(item)) {
                    return;
                }

                known.add(item.id);
                state.filters.results.push(item);
                return;
            }

            const hit = titles.some((value) => filterTitleMatches(title, value));
            if (hit) {
                known.add(item.id);
                state.filters.results.push(item);
            }
        });
    }

    function resetCatalogView() {
        const section = sec();
        if (!section) {
            return;
        }

        state.loading = true;
        state.loaded = false;
        state.pendingScroll = null;
        section.items = [];
        section.byId = new Map();
        section.nextPage = 1;
        section.hasMore = true;
        section.loaded = false;
        section.loadingMore = false;

        clearGrid();
        renderSkeletons();
        renderTabs();
        updateMeta();
        updateProgress();
        Bridge.send('catalog.load', { sectionId: state.activeSectionId, force: false });
    }

    function toggleFilters() {
        if (state.activeTabId !== 'home') {
            activateTab('home');
        }

        state.filters.open = !state.filters.open;
        el.filtersRow.classList.toggle('is-open', state.filters.open);

        if (state.filters.open) {
            renderFilters();
            Shiki.genres((list) => {
                genreOptions = list;
                renderFilters();
            });
            const metaItems = state.mode === 'search'
                ? state.search.items
                : (state.mode === 'bookmarks' ? bookmarkItems() : (sec() ? sec().items : []));
            Shiki.ensure(metaItems);
        }

        renderTabs();
        renderGrid();
    }

    function clearFilterState() {
        const f = state.filters;
        f.kind = '';
        f.status = '';
        f.rating = '';
        f.year = '';
        f.score = 0;
        f.genres = [];
        f.titles = null;
        f.titlesReady = false;
        f.results = [];
        f.loading = false;
        f.page = 0;
        f.total = 0;
        f.fullLoaded = false;
    }

    function resetFilters() {
        clearFilterState();
        renderFilters();
        applyFilters();
    }

    /* ------------------------- Каталог ------------------------- */

    /// Соответствие тайтла активному разделу (по данным Shikimori).
    function itemSectionFit(item) {
        const meta = Shiki.get(item.title);
        const sourceKinds = [sourceHintKind(item)]
            .concat((item.sources || []).map((source) => sourceHintKind(source)))
            .filter(Boolean);
        const sourceKind = sourceKinds.indexOf('movie') >= 0
            ? 'movie'
            : (sourceKinds[0] || '');

        // Источник уже знает, что это фильм, — не ждём Shikimori и не
        // показываем его в «Сериалах»/«Онгоингах».
        if (sourceKind === 'movie') {
            return state.activeSectionId === 'films';
        }

        if (!meta) {
            // Тип пока неизвестен — в «Сериалах» оставляем, в узких разделах скрываем.
            return state.activeSectionId === 'series';
        }

        const kind = meta.kind;
        const status = meta.status;

        if (state.activeSectionId === 'films') {
            return kind === 'movie';
        }

        if (state.activeSectionId === 'ongoing') {
            return status === 'ongoing' && kind !== 'movie';
        }

        return kind !== 'movie';
    }

    function matchesItemQuery(item, rawQuery) {
        const query = normalize(rawQuery);
        if (!query) {
            return true;
        }

        if (normalize(item.title).indexOf(query) >= 0) {
            return true;
        }

        return (item.sources || []).some((source) =>
            normalize(source.sourceName).indexOf(query) >= 0 ||
            normalize(source.episode).indexOf(query) >= 0);
    }

    function newFirst(items) {
        return items.slice().sort((a, b) =>
            (Number(b._newAt) || 0) - (Number(a._newAt) || 0));
    }

    function getFiltered() {
        const sourceOk = (item) => state.activeSource === 'all' ||
            item.sources.some((source) => source.sourceId === state.activeSource);

        if (filtersActive() && state.mode === 'catalog') {
            return newFirst(state.filters.results.filter(sourceOk));
        }

        const accept = (item) => sourceOk(item) && matchesFilters(item);

        if (state.mode === 'search') {
            return newFirst(state.search.items)
                .slice(0, Math.max(60, state.search.visible))
                .filter(accept)
                .filter(itemSectionFit);
        }

        if (state.mode === 'bookmarks') {
            return newFirst(bookmarkItems()
                .filter(accept)
                .filter((item) => matchesItemQuery(item, state.query)));
        }

        const section = sec();
        if (!section) {
            return [];
        }

        return newFirst(section.items.filter((item) => accept(item) && matchesItemQuery(item, state.query)));
    }

    function createCard(item) {
        const article = document.createElement('article');
        article.className = 'card';
        article.dataset.id = item.id;
        article.dataset.signature = cardSignature(item);
        article.innerHTML = cardMarkup(item);

        const imgs = article.querySelectorAll('.card__img');
        Array.prototype.forEach.call(imgs, (img) => {
            const reveal = () => img.classList.add('is-loaded');
            if (img.complete) {
                reveal();
            } else {
                img.addEventListener('load', reveal, { once: true });
                img.addEventListener('error', reveal, { once: true });
            }
        });

        registerCovers(article, itemCovers(item));

        return article;
    }

    function cardSignature(item) {
        const episodes = item.sources
            .map((source) => source.url + '~' + (source.episode || '') + '~' + (source.status || ''))
            .join('|');
        const shiki = Shiki.get(item.title);

        return state.activeSource + '|' + (isNewItem(item) ? '1' : '0') + '|' +
            (shiki ? shiki.id : '') + '|' + episodes;
    }

    function isNewItem(item) {
        return item.isNew !== undefined ? item.isNew : !!NewBadges.observe(item);
    }

    /// Обложки всех источников тайтла: плитка перелистывает их, если их больше одной.
    function itemCovers(item) {
        const covers = [];
        const push = (url) => {
            const value = String(url || '').trim();
            if (!value || covers.indexOf(value) >= 0) {
                return;
            }

            covers.push(value);
        };

        push(item.coverUrl);
        (item.sources || []).forEach((source) => push(source.coverUrl));

        return covers;
    }

    const SHIKI_KINDS = {
        tv: 'TV Сериал',
        movie: 'Фильм',
        ova: 'OVA',
        ona: 'ONA',
        special: 'Спешл',
        music: 'Клип'
    };

    const SHIKI_STATUSES = {
        ongoing: 'онгоинг',
        released: 'завершено',
        anons: 'анонс'
    };

    const SHIKI_RATINGS = {
        g: 'G',
        pg: 'PG',
        pg_13: 'PG-13',
        r: 'R',
        r_plus: 'R+',
        rx: 'RX'
    };

    const MONTHS_SHORT = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];

    function shortDate(value) {
        const parts = String(value || '').split('-');
        if (parts.length < 3) {
            return '';
        }

        const month = MONTHS_SHORT[Number(parts[1]) - 1] || '';
        return Number(parts[2]) + ' ' + month + '. ' + parts[0];
    }

    function shortDateTime(value) {
        const match = String(value || '').match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
        if (!match) {
            return '';
        }

        const month = MONTHS_SHORT[Number(match[2]) - 1] || '';
        return Number(match[3]) + ' ' + month + '. ' + match[4] + ':' + match[5];
    }

    function maxSourceEpisode(item) {
        if (!item) {
            return 0;
        }

        const values = [item.episode];
        (item.sources || []).forEach((source) => {
            if (source) {
                values.push(source.episode);
            }
        });

        let max = 0;
        values.forEach((value) => {
            const match = String(value || '').match(/(\d{1,4})/);
            if (match) {
                max = Math.max(max, Number(match[1]) || 0);
            }
        });

        return max;
    }

    function isOngoingStatus(value) {
        const text = normalize(value);
        return text.indexOf('онгоинг') >= 0 ||
            text.indexOf('ongoing') >= 0 ||
            text.indexOf('выходит') >= 0;
    }

    function cardShikiMarkup(meta, item) {
        const kind = SHIKI_KINDS[meta.kind] || '';
        const rating = SHIKI_RATINGS[meta.rating] || '';
        const dates = [meta.airedOn, meta.releasedOn].map(shortDate).filter(Boolean);
        const dateText = dates.length === 2
            ? 'с ' + dates[0] + ' по ' + dates[1]
            : (dates[0] || '');
        const genres = (meta.genres || []);
        const themes = (meta.themes || []);

        // Источник может уже отдать серию, которую Shikimori ещё не отметил
        // вышедшей. Показываем большее из двух, чтобы «10 серия» на постере
        // не спорила с «9 / 10» в инфоблоке.
        const sourceEpisode = maxSourceEpisode(item);
        const aired = Math.max(
            meta.status === 'released' && meta.episodes > 0 ? meta.episodes : (Number(meta.episodesAired) || 0),
            sourceEpisode
        );
        const total = Math.max(Number(meta.episodes) || 0, aired);
        const episodes = total > 0
            ? (aired > 0 && aired < total ? aired + ' / ' + total : String(total))
            : (aired > 0 ? String(aired) : '');

        const allAired = Number(meta.episodes) > 0 && aired >= Number(meta.episodes);
        const statusKey = allAired && meta.status === 'ongoing' ? 'released' : meta.status;
        const status = SHIKI_STATUSES[statusKey] || '';
        const nextEpisode = meta.status === 'ongoing' && !allAired
            ? shortDateTime(meta.nextEpisodeAt)
            : '';

        const row = (label, value) => value
            ? '<div class="card__shiki-row"><span class="shiki-label">' + label + ':</span> ' + value + '</div>'
            : '';

        return '<div class="card__shiki">' +
            row('Тип', kind ? escapeHtml(kind) : '') +
            row('Эпизоды', episodes) +
            row('Следующий эпизод', escapeHtml(nextEpisode)) +
            row('Длительность эпизода', meta.duration > 0 ? meta.duration + ' мин.' : '') +
            row('Статус', (status
                ? '<span class="shiki-status shiki-status--' + escapeHtml(statusKey) + '">' +
                    escapeHtml(status) + '</span>'
                : '') +
                (dateText ? '<span class="shiki-dates">' + escapeHtml(dateText) + '</span>' : '')) +
            row('Жанры', genres.length > 0
                ? '<span class="shiki-genres">' + genres.map((genre) => escapeHtml(genre)).join(', ') + '</span>'
                : '') +
            row('Темы', themes.length > 0
                ? '<span class="shiki-genres">' + themes.map((theme) => escapeHtml(theme)).join(', ') + '</span>'
                : '') +
            row('Рейтинг', rating ? escapeHtml(rating) : '') +
            row('Первоисточник', meta.source ? escapeHtml(meta.source) : '') +
            row('Лицензировано', meta.licenseName ? escapeHtml(meta.licenseName) : '') +
            row('Премьера в РФ', meta.premiere ? escapeHtml(meta.premiere) : '') +
            '</div>';
    }

    function rotateCovers() {
        if (document.hidden) {
            return;
        }

        rotatingCards.forEach((article) => {
            if (!article.isConnected) {
                rotatingCards.delete(article);
                return;
            }

            const covers = article._covers || [];
            const imgs = article._coverImgs || [];
            if (covers.length < 2 || imgs.length < 2) {
                return;
            }

            const front = article._coverFront === 1 ? imgs[1] : imgs[0];
            const back = front === imgs[0] ? imgs[1] : imgs[0];

            article._coverIndex = ((article._coverIndex || 0) + 1) % covers.length;
            back.src = covers[article._coverIndex];
            back.classList.add('is-loaded');

            // Новый кадр уже стоит справа за краем — плавно выкатываем его,
            // пока предыдущий уходит влево.
            requestAnimationFrame(() => {
                back.classList.remove('is-off-right');
                front.classList.add('is-off-left');
                article._coverFront = back === imgs[1] ? 1 : 0;

                setTimeout(() => {
                    if (!front.isConnected) {
                        return;
                    }

                    // Возвращаем ушедшую обложку за правый край без анимации.
                    front.classList.add('is-snap');
                    front.classList.remove('is-off-left');
                    front.classList.add('is-off-right');
                    void front.offsetWidth;
                    front.classList.remove('is-snap');
                }, 700);
            });
        });
    }

    function registerCovers(article, covers) {
        article._covers = covers;
        article._coverIndex = 0;
        article._coverFront = 0;
        article._coverImgs = Array.prototype.slice.call(article.querySelectorAll('.card__img'));

        if (covers.length < 2 || article._coverImgs.length < 2) {
            return;
        }

        covers.forEach((url) => {
            const preload = new Image();
            preload.src = url;
        });

        rotatingCards.add(article);
        if (!coverTimer) {
            coverTimer = setInterval(rotateCovers, COVER_SWAP_MS);
        }
    }

    function cardMarkup(item) {
        const filtered = state.activeSource && state.activeSource !== 'all'
            ? item.sources.find((source) => source.sourceId === state.activeSource)
            : null;

        // Для открытия предпочитаем источник с сериями, а не встроенный
        // трейлер/анонс без списка эпизодов. Чем больше номер серии — тем выше.
        const ordered = item.sources.slice().sort((a, b) => sourceScore(b) - sourceScore(a));
        const primary = filtered || ordered[0] || {};
        const covers = itemCovers(item);
        const cover = covers[0] || PLACEHOLDER;
        const secondCover = covers[1] || cover;
        const shiki = Shiki.get(item.title);
        const bookmarked = Bookmarks.has(item.id);
        // «Анонс» — тайтл без серий, у которого источник прямо указал статус «Анонс».
        const hasEpisodes = item.sources.some((source) => !!(source.episode || '').trim());
        const hasAnnouncement = item.sources.some((source) => normalize(source.status) === 'анонс');
        const announcement = hasAnnouncement && !hasEpisodes;

        // «Новинка» — недавно вышла новая серия (закладки считают её при сборке списка).
        const isNew = isNewItem(item);

        // Если источник уже отдал все серии, а Shikimori ещё держит «онгоинг»,
        // показываем статус завершённого тайтла — иначе бейдж «10 серия»
        // спорит с «Онгоинг» на постере.
        const sourceMax = maxSourceEpisode(item);
        const shikiAired = shiki && shiki.status === 'released'
            ? Number(shiki.episodes) || 0
            : (shiki ? Number(shiki.episodesAired) || 0 : 0);
        const finished = !!(shiki && Number(shiki.episodes) > 0 &&
            Math.max(shikiAired, sourceMax) >= Number(shiki.episodes));
        const displayStatus = finished && isOngoingStatus(item.status) ? 'Завершён' : item.status;

        const itemEpisodeMatch = String(item.episode || '').match(/(\d{1,4})/);
        const itemEpisode = itemEpisodeMatch ? Number(itemEpisodeMatch[1]) || 0 : 0;
        const latestEpisode = Math.max(itemEpisode, shikiAired, sourceMax);
        const serialKind = !shiki || ['tv', 'ona', 'ova', 'tv_special', 'special'].indexOf(shiki.kind) >= 0;
        const episodeLabel = !announcement && serialKind && latestEpisode > 0
            ? latestEpisode + ' серия'
            : (item.episode || '');

        const badges = [];
        if (displayStatus && !announcement) {
            badges.push('<span class="card__badge card__badge--status" data-status="' + escapeHtml(displayStatus) + '">' +
                escapeHtml(displayStatus) + '</span>');
        }

        if (episodeLabel) {
            badges.push('<span class="card__badge card__badge--ep">' + escapeHtml(episodeLabel) + '</span>');
        }

        const meta = [item.year, item.season]
            .filter(Boolean)
            .map((part) => '<span>' + escapeHtml(part) + '</span>')
            .join('');
        return '' +
            '<button class="bookmark-btn card__fav' + (bookmarked ? ' is-active' : '') + '" type="button" ' +
            'data-action="bookmark" data-id="' + escapeHtml(item.id) + '" title="' +
            (bookmarked ? 'Убрать из закладок' : 'Добавить в закладки') + '">' + ICON_BOOKMARK + '</button>' +
            '<button class="card__poster" type="button" data-action="open" data-source="' + escapeHtml(primary.sourceId || '') +
            '" data-url="' + escapeHtml(primary.url || '') + '" aria-label="Смотреть: ' + escapeHtml(item.title) + '">' +
            '<span class="card__media">' +
            '<img class="card__img" src="' + escapeHtml(cover) + '" alt="' + escapeHtml(item.title) +
            '" loading="lazy" decoding="async">' +
            (covers.length > 1
                ? '<img class="card__img is-off-right" src="' + escapeHtml(secondCover) +
                    '" alt="" aria-hidden="true" loading="lazy" decoding="async">'
                : '') +
            '</span>' +
            '<span class="card__shade"></span>' +
            (announcement ? '<span class="ribbon ribbon--announce">Анонс</span>' : '') +
            (isNew ? '<span class="ribbon">Новинка</span>' : '') +
            badges.join('') +
            '<span class="card__play"><span>' + PLAY_ICON + '</span></span>' +
            '</button>' +
            '<div class="card__body">' +
            '<h3 class="card__title" data-action="open" data-source="' + escapeHtml(primary.sourceId || '') +
            '" data-url="' + escapeHtml(primary.url || '') + '">' + escapeHtml(item.title) + '</h3>' +
            (meta && !shiki ? '<div class="card__meta">' + meta + '</div>' : '') +
            (shiki ? cardShikiMarkup(shiki, item) : '') +
            '</div>';
    }

    function getVirtualRange(list) {
        const style = window.getComputedStyle(el.grid);
        const columns = String(style.gridTemplateColumns || '')
            .split(/\s+/)
            .filter(Boolean).length || 1;
        const rowHeight = parseFloat(style.gridAutoRows) || 290;
        const rowGap = parseFloat(style.rowGap) || 16;
        const stride = rowHeight + rowGap;
        const totalRows = Math.max(1, Math.ceil(list.length / columns));
        const base = Math.max(0, el.grid.offsetTop - (el.catalogView.offsetTop || 0));
        const scroll = Math.max(0, el.catalogView.scrollTop - base);
        const visibleRows = Math.max(1, Math.ceil((el.catalogView.clientHeight || 0) / stride));
        const anchor = Math.floor(scroll / stride);
        const firstRow = Math.max(0, Math.min(totalRows - 1, anchor - 2));
        const lastRow = Math.max(firstRow + 1, Math.min(totalRows, anchor + visibleRows + 3));

        return {
            columns,
            stride,
            totalRows,
            firstRow,
            lastRow,
            start: Math.min(list.length, firstRow * columns),
            end: Math.min(list.length, lastRow * columns)
        };
    }

    function renderVirtualWindow(list) {
        const range = getVirtualRange(list);
        const visible = list.slice(range.start, range.end);
        const wanted = new Set(visible.map((item) => item.id));

        // Метаданные нужны только видимым карточкам. Иначе при 3000 тайтлов
        // Shikimori-очередь и DOM растягиваются на весь раздел.
        Shiki.ensure(visible, state.mode === 'search');

        cardNodes.forEach((node, id) => {
            if (!wanted.has(id)) {
                rotatingCards.delete(node);
                node.remove();
                cardNodes.delete(id);
            }
        });

        visible.forEach((item, index) => {
            let node = cardNodes.get(item.id);
            const reference = el.grid.children[index] || null;

            if (!node) {
                node = createCard(item);
                cardNodes.set(item.id, node);
                el.grid.insertBefore(node, reference);
                return;
            }

            if (node.dataset.signature !== cardSignature(item)) {
                const fresh = createCard(item);
                node.replaceWith(fresh);
                cardNodes.set(item.id, fresh);
            } else if (node !== reference) {
                el.grid.insertBefore(node, reference);
            }
        });

        el.grid.style.paddingTop = (14 + range.firstRow * range.stride) + 'px';
        el.grid.style.paddingBottom =
            (44 + Math.max(0, range.totalRows - range.lastRow) * range.stride) + 'px';
    }

    function renderGrid() {
        const filtered = getFiltered();
        currentFiltered = filtered;

        // Во время поиска фильтр должен знать тип/год/жанры всех кандидатов,
        // поэтому метаданные грузим для всего небольшого результата поиска.
        // В обычном каталоге — только для видимого окна.
        if (filtersActive() && state.mode === 'search') {
            Shiki.ensure(state.search.items, true);
        }

        removeSkeletons();
        renderVirtualWindow(filtered);
    }

    function scheduleVirtualRender() {
        if (virtualRaf) {
            return;
        }

        virtualRaf = requestAnimationFrame(() => {
            virtualRaf = 0;
            renderVirtualWindow(currentFiltered);
        });
    }

    function clearGrid() {
        cardNodes.forEach((node) => {
            rotatingCards.delete(node);
            node.remove();
        });
        cardNodes.clear();
        el.grid.innerHTML = '';
        el.grid.style.paddingTop = '';
        el.grid.style.paddingBottom = '';
        currentFiltered = [];
    }

    function renderSkeletons(count) {
        const total = count || 9;
        for (let index = 0; index < total; index++) {
            const card = document.createElement('article');
            card.className = 'card card--skeleton';
            card.innerHTML = '<div class="skeleton skeleton--poster"></div>' +
                '<div class="skeleton__body">' +
                '<div class="skeleton skeleton--line"></div>' +
                '<div class="skeleton skeleton--line short"></div>' +
                '<div class="skeleton skeleton--chip"></div>' +
                '</div>';
            el.grid.appendChild(card);
        }
    }

    function removeSkeletons() {
        el.grid.querySelectorAll('.card--skeleton').forEach((node) => node.remove());
    }

    function renderTabs() {
        if (!el.tabs) {
            return;
        }

        // Подсветка меню только когда открыта главная вкладка.
        const onHome = state.activeTabId === 'home';

        const sections = state.sections.map((section) => {
            const data = state.data.get(section.id);
            const count = data && data.items.length > 0
                ? '<span class="tab__count">' + data.items.length + '</span>'
                : '';
            const active = onHome && section.id === state.activeSectionId && state.mode !== 'bookmarks';

            return '<button class="tab' + (active ? ' is-active' : '') +
                '" type="button" role="tab" aria-selected="' + active +
                '" data-section="' + escapeHtml(section.id) + '">' +
                escapeHtml(section.name) + count + '</button>';
        }).join('');

        const bookmarkCount = Bookmarks.all().length;
        const filtersTab = '<button class="tab tab--filters' +
            (onHome && state.filters.open ? ' is-active' : '') +
            '" type="button" data-action="filters" aria-expanded="' + (state.filters.open ? 'true' : 'false') +
            '" title="Подобрать по параметрам Shikimori">' +
            ICON_TAB_FILTERS + 'Подобрать' +
            (filtersActive() ? '<span class="tab__count">' + activeFilterCount() + '</span>' : '') +
            '</button>';

        const bookmarksActive = onHome && state.mode === 'bookmarks';
        const bookmarksTab = '<button class="tab tab--bookmarks' +
            (bookmarksActive ? ' is-active' : '') +
            '" type="button" role="tab" aria-selected="' + bookmarksActive +
            '" data-section="' + BOOKMARK_SECTION + '">' +
            ICON_TAB_BOOKMARK + 'Закладки' +
            (bookmarkCount > 0 ? '<span class="tab__count">' + bookmarkCount + '</span>' : '') +
            '</button>';

        el.tabs.innerHTML = sections + filtersTab + bookmarksTab;
    }

    function renderSourceSelect() {
        if (!el.sourceSelect) {
            return;
        }

        const options = ['<option value="all">Все источники</option>'];
        state.sources.forEach((source) => {
            options.push('<option value="' + escapeHtml(source.id) + '">' + escapeHtml(source.name) + '</option>');
        });

        el.sourceSelect.innerHTML = options.join('');
        el.sourceSelect.value = state.activeSource;
    }

    function updateMeta() {
        const section = sec();
        const items = section ? section.items : [];
        const filtered = getFiltered();

        if (state.mode === 'bookmarks') {
            const list = bookmarkItems();
            const shown = filtered.length;
            const narrowed = state.query || filtersActive();
            el.meta.textContent = 'Закладки: ' + (narrowed ? shown + ' из ' + list.length : list.length) + ' ' +
                pluralize(list.length, 'тайтл', 'тайтла', 'тайтлов');
        } else if (state.mode === 'search') {
            const total = state.search.items.length;
            const shown = filtered.length;
            const sectionName = (state.sections.find((section) => section.id === state.activeSectionId) || {}).name || '';
            const where = sectionName ? ' в разделе «' + sectionName + '»' : '';

            if (state.search.loading) {
                el.meta.textContent = 'Ищем «' + state.query + '»' + where + ' на сайтах…';
            } else {
                el.meta.textContent = 'Поиск «' + state.query + '»' + where + ': ' +
                    (shown === total ? total : shown + ' из ' + total) + ' ' +
                    pluralize(total, 'результат', 'результата', 'результатов');
            }
        } else if (!section || (state.loading && items.length === 0) || (filtersActive() && state.filters.loading && state.filters.results.length === 0)) {
            el.meta.textContent = filtersActive()
                ? ('Подбираем по всему каталогу: ' +
                    (state.filters.total > 0
                        ? (state.filters.page || 1) + ' из ' + state.filters.total + ' стр.'
                        : '…'))
                : 'Загрузка каталога…';
        } else if (filtersActive()) {
            el.meta.textContent = 'Подобрано ' + filtered.length + ' ' +
                pluralize(filtered.length, 'тайтл', 'тайтла', 'тайтлов') +
                ' по всему каталогу';
        } else if (state.query) {
            el.meta.textContent = 'Найдено ' + filtered.length + ' из ' + items.length + ' ' +
                pluralize(items.length, 'тайтла', 'тайтлов', 'тайтлов');
        } else {
            const page = Math.max(1, Math.min(section.nextPage - 1, section.totalPages));
            el.meta.textContent = items.length + ' ' + pluralize(items.length, 'тайтл', 'тайтла', 'тайтлов') +
                ' · стр. ' + page + ' из ' + Math.max(section.totalPages, 1);
        }

        const filtering = filtersActive() && state.filters.loading;
        el.empty.hidden = !(state.loaded && filtered.length === 0 && !state.search.loading && !filtering);

        if (!el.empty.hidden && state.mode === 'bookmarks') {
            el.emptyText.textContent = state.query || filtersActive()
                ? 'В закладках ничего не найдено — измените запрос или фильтры.'
                : 'Добавляйте тайтлы в закладки кнопкой на карточке или в плеере.';
        } else if (!el.empty.hidden && filtersActive()) {
            el.emptyText.textContent = 'Под эти фильтры ничего не подошло — попробуйте их изменить.';
        }

        el.emptyRetry.hidden = state.mode === 'bookmarks' || filtersActive();
    }

    function updateProgress() {
        const section = sec();
        const filtering = filtersActive() && state.filters.loading;
        const ratio = filtering
            ? (state.filters.total > 0
                ? Math.min(1, Math.max(0, (state.filters.page || 0) / state.filters.total))
                : 0)
            : (section && section.totalPages > 0
                ? Math.min(1, Math.max(0, section.nextPage - 1) / section.totalPages)
                : 0);

        el.progressBar.style.width = String(Math.round(ratio * 100)) + '%';
        el.progress.hidden = state.mode === 'bookmarks' ||
            !(state.loading || filtering) || ratio >= 1;
    }

    function addItems(items) {
        const section = sec();
        if (!section) {
            return;
        }

        items.forEach((item) => {
            if (section.byId.has(item.id)) {
                const index = section.items.findIndex((entry) => entry.id === item.id);
                if (index >= 0) {
                    section.items[index] = item;
                }
            } else {
                section.byId.set(item.id, item);
                section.items.push(item);
            }
        });

        NewBadges.annotate(items);
        renderGrid();
        renderTabs();
        updateMeta();
    }

    function maybeLoadMore() {
        if (filtersActive()) {
            return;
        }

        if (state.mode === 'search') {
            const view = el.catalogView;
            if (state.search.visible < state.search.items.length &&
                view.scrollTop + view.clientHeight >= view.scrollHeight - 700) {
                state.search.visible += 60;
                renderGrid();
                updateMeta();
            }

            return;
        }

        const section = sec();
        if (!section || state.view !== 'catalog' || state.loading || section.loadingMore || !section.hasMore) {
            return;
        }

        const view = el.catalogView;
        if (view.scrollTop + view.clientHeight >= view.scrollHeight - 700) {
            section.loadingMore = true;
            Bridge.send('catalog.more');
        }
    }

    /* ------------------------- Роутинг ------------------------- */

    function watchHash(sourceId, url) {
        return '#/watch?src=' + encodeURIComponent(sourceId || '') + '&url=' + encodeURIComponent(url || '');
    }

    function navigate(hash) {
        if (location.hash === hash) {
            applyRoute();
            return;
        }

        // Внутренние переходы не пишем в историю браузера: иначе кнопка
        // «Назад» возвращает к состояниям закрытых вкладок и открывает их заново.
        try {
            history.replaceState(null, '', hash);
        } catch (error) {
            location.hash = hash;
            return;
        }

        applyRoute();
    }

    /// Держит адрес страницы в соответствии с активной вкладкой, чтобы
    /// «Обновить» открывало текущую вкладку, а не последнюю закрытую.
    function syncHashForTab(tab) {
        let hash = '#/';
        if (tab && tab.kind === 'title' && tab.request && tab.request.detailUrl) {
            hash = watchHash(tab.request.sourceId || '', tab.request.detailUrl);
        }

        try {
            if (location.hash !== hash) {
                history.replaceState(null, '', hash);
            }
        } catch (error) {
            /* noop */
        }
    }

    function findItem(url) {
        let found = null;

        found = state.search.items.find((item) => item.sources.some((source) => source.url === url)) || null;
        if (found) {
            return found;
        }

        // Закладка может быть открыта раньше, чем её страница каталога.
        found = bookmarkItems().find((item) => item.sources.some((source) => source.url === url)) || null;
        if (found) {
            return found;
        }

        // Карточка сезона, найденная поиском по Shikimori, но ещё не
        // загруженная в текущую ленту.
        for (const item of discoveredCards.values()) {
            if (item.sources && item.sources.some((source) => source.url === url)) {
                return item;
            }
        }

        state.data.forEach((section) => {
            if (found) {
                return;
            }

            found = section.items.find((item) => item.sources.some((source) => source.url === url)) || null;
        });

        return found;
    }

    /* ------------------------- Связка сезонов (Shikimori) ------------------------- */

    function seasonNumberFromTitle(title) {
        return window.PlayerView && typeof window.PlayerView.seasonNumber === 'function'
            ? window.PlayerView.seasonNumber(title)
            : 0;
    }

    function loadedCards() {
        const cards = [];
        const seen = new Set();

        const push = (item) => {
            if (!item || !item.id || seen.has(item.id)) {
                return;
            }

            seen.add(item.id);
            cards.push(item);
        };

        state.data.forEach((section) => (section.items || []).forEach(push));
        (state.search.items || []).forEach(push);
        (state.search.mainItems || []).forEach(push);
        (state.search.extraItems || []).forEach(push);

        for (const item of discoveredCards.values()) {
            push(item);
        }

        try {
            bookmarkItems().forEach(push);
        } catch (error) {
            /* noop */
        }

        return cards;
    }

    function matchSeasonCard(cards, titles, expectedSeason) {
        const wanted = (titles || []).filter(Boolean);
        let best = null;
        let bestScore = 0;

        wanted.forEach((title) => {
            const target = normalize(title);
            if (!target) {
                return;
            }

            (cards || []).forEach((card) => {
                const key = normalize(card.title);
                if (!key) {
                    return;
                }

                if (state.currentItem && card.id === state.currentItem.id) {
                    return;
                }

                if (state.playerTitle && key === normalize(state.playerTitle)) {
                    return;
                }

                const cardSeason = seasonNumberFromTitle(card.title);
                if (expectedSeason > 0 && cardSeason > 0 && cardSeason !== expectedSeason) {
                    return;
                }

                let score = key === target ? 1 : window.AppShiki.similarity(key, target);
                if (expectedSeason > 0 && cardSeason === 0) {
                    score -= 0.06;
                }

                if (score > bestScore) {
                    bestScore = score;
                    best = card;
                }
            });
        });

        return bestScore >= 0.82 ? best : null;
    }

    function findCardsByQuery(query) {
        const key = normalize(query);
        if (!key) {
            return Promise.resolve([]);
        }

        if (seasonFindCache.has(key)) {
            return Promise.resolve(seasonFindCache.get(key));
        }

        return new Promise((resolve) => {
            seasonFindSeq += 1;
            const request = seasonFindSeq;
            const timer = setTimeout(() => {
                seasonFindWaiters.delete(request);
                resolve([]);
            }, 15000);

            seasonFindWaiters.set(request, { resolve: resolve, timer: timer });
            Bridge.send('catalog.find', { request: request, query: query });
        }).then((items) => {
            (items || []).forEach((item) => {
                if (!item || !item.id) {
                    return;
                }

                discoveredCards.set(item.id, item);
                if (discoveredCards.size > 80) {
                    const first = discoveredCards.keys().next().value;
                    if (first) {
                        discoveredCards.delete(first);
                    }
                }
            });

            if (items && items.length > 0) {
                if (seasonFindCache.size > 30) {
                    seasonFindCache.clear();
                }

                seasonFindCache.set(key, items);
            }

            return items || [];
        });
    }

    async function loadSeasonLinks(message) {
        const title = message && message.title;
        if (!title || !window.AppShiki) {
            return;
        }

        const token = ++seasonLinkToken;
        const tab = activeTab();
        const item = tab && tab.request ? tab.request.item : null;
        const sources = tab && tab.request ? (tab.request.sources || []) : [];
        window.AppShiki.ensure([item || { title: title, sources: sources }], true);

        let page = null;
        for (let attempt = 0; attempt < 12; attempt++) {
            try {
                page = await new Promise((resolve) => window.AppShiki.loadPage(title, resolve));
            } catch (error) {
                page = null;
            }

            if (token !== seasonLinkToken || state.playerTitle !== title) {
                return;
            }

            if (page && page.related) {
                break;
            }

            await new Promise((resolve) => setTimeout(resolve, 350));
        }

        if (!page || !page.related || page.related.length === 0) {
            return;
        }

        const baseCards = loadedCards();
        const seasons = message.seasons || [];
        const titleSeason = seasonNumberFromTitle(title);
        const currentNumber = titleSeason || (seasons.length === 1 ? 1 : 0);

        const localNumbers = new Set();
        seasons.forEach((season) => {
            const value = seasons.length === 1
                ? (currentNumber || 1)
                : Number(season.season) || 0;
            localNumbers.add(value);
        });

        const result = [];
        const used = new Set();

        for (const related of page.related) {
            if (token !== seasonLinkToken || state.playerTitle !== title) {
                return;
            }

            const relation = normalize(related.relation);
            const isSequel = relation.indexOf('sequel') >= 0 || relation.indexOf('продолжение') >= 0;
            const isPrequel = relation.indexOf('prequel') >= 0 || relation.indexOf('предыстория') >= 0;
            if (!isSequel && !isPrequel) {
                continue;
            }

            let seasonNumber = seasonNumberFromTitle(related.title) ||
                seasonNumberFromTitle(related.altTitle);
            if (!seasonNumber) {
                const base = currentNumber || 1;
                seasonNumber = isSequel ? base + 1 : base - 1;
            }

            if (seasonNumber <= 0 || localNumbers.has(seasonNumber) || used.has(seasonNumber)) {
                continue;
            }

            const titles = [related.title, related.altTitle];
            let card = matchSeasonCard(baseCards, titles, seasonNumber);

            if (!card) {
                const found = await findCardsByQuery(related.title);
                if (token !== seasonLinkToken || state.playerTitle !== title) {
                    return;
                }

                card = matchSeasonCard(found, titles, seasonNumber);
            }

            if (!card && related.altTitle && related.altTitle !== related.title) {
                const found = await findCardsByQuery(related.altTitle);
                if (token !== seasonLinkToken || state.playerTitle !== title) {
                    return;
                }

                card = matchSeasonCard(found, titles, seasonNumber);
            }

            if (!card) {
                continue;
            }

            baseCards.push(card);

            if (state.currentItem && card.id === state.currentItem.id) {
                continue;
            }

            const cardSources = (card.sources || []).filter((source) =>
                source && source.url && source.sourceId);
            if (cardSources.length === 0) {
                continue;
            }

            const sameSource = cardSources.find((source) => source.sourceId === message.sourceId);
            const best = cardSources.slice().sort((a, b) => sourceScore(b) - sourceScore(a))[0];
            const selected = sameSource || best;
            if (!selected) {
                continue;
            }

            used.add(seasonNumber);
            result.push({
                season: seasonNumber,
                label: 'Сезон ' + seasonNumber + ' — ' + (related.title || related.altTitle),
                sourceId: selected.sourceId,
                url: selected.url
            });
        }

        result.sort((a, b) => a.season - b.season);

        if (token === seasonLinkToken && state.playerTitle === title && window.PlayerView) {
            window.PlayerView.setExternalSeasons(result);
        }
    }

    /* ------------------------- Хронология франшизы ------------------------- */

    const CHRONO_KIND_RANK = { tv: 5, ona: 4, ova: 3, movie: 2, special: 1, music: 0 };

    function chronoKindLabel(kind) {
        const labels = {
            tv: 'ТВ Сериал',
            movie: 'Фильм',
            ova: 'OVA',
            ona: 'ONA',
            special: 'Спешл',
            music: 'Клип',
            tv_special: 'ТВ Спешл'
        };

        return labels[kind] || kind || '';
    }

    function chronoCompare(a, b) {
        const ya = Number(a.year) || 9999;
        const yb = Number(b.year) || 9999;
        if (ya !== yb) {
            return ya - yb;
        }

        const da = String(a.date || '');
        const db = String(b.date || '');
        if (da && db && da !== db) {
            return da < db ? -1 : 1;
        }

        const ka = CHRONO_KIND_RANK[a.kind] || 0;
        const kb = CHRONO_KIND_RANK[b.kind] || 0;
        if (ka !== kb) {
            return kb - ka;
        }

        return String(a.title || '').localeCompare(String(b.title || ''), 'ru');
    }

    /// Порядок как на странице хронологии Shikimori: от новых к старым.
    /// Не зависит от связей графа, поэтому не «прыгает» между вкладками.
    function chronoSortByDate(nodes) {
        return (nodes || []).slice().sort((a, b) => {
            const da = String(a.date || '');
            const db = String(b.date || '');
            if (da && db && da !== db) {
                return da < db ? 1 : -1;
            }

            const ya = Number(a.year) || 0;
            const yb = Number(b.year) || 0;
            if (ya !== yb) {
                return yb - ya;
            }

            return String(a.title || '').localeCompare(String(b.title || ''), 'ru');
        });
    }

    /// Топологический порядок: приквел всегда раньше сиквела.
    /// Среди свободных узлов — сначала более ранний год.
    function chronoOrder(nodes, edges) {
        const list = (nodes || []).slice();
        const byId = new Map();
        const indegree = new Map();
        const next = new Map();

        list.forEach((node) => {
            const id = String(node.id);
            byId.set(id, node);
            indegree.set(id, 0);
            next.set(id, []);
        });

        const seenEdges = new Set();
        (edges || []).forEach((edge) => {
            const from = String(edge.from);
            const to = String(edge.to);
            if (from === to || !byId.has(from) || !byId.has(to)) {
                return;
            }

            const key = from + '>' + to;
            if (seenEdges.has(key)) {
                return;
            }

            seenEdges.add(key);
            next.get(from).push(to);
            indegree.set(to, indegree.get(to) + 1);
        });

        const ready = list.filter((node) => indegree.get(String(node.id)) === 0).sort(chronoCompare);
        const result = [];

        while (ready.length > 0) {
            const node = ready.shift();
            result.push(node);

            next.get(String(node.id)).forEach((to) => {
                const value = indegree.get(to) - 1;
                indegree.set(to, value);
                if (value === 0 && byId.has(to)) {
                    ready.push(byId.get(to));
                    ready.sort(chronoCompare);
                }
            });
        }

        if (result.length < list.length) {
            // Цикл или битая связь: остаток просто по году.
            const used = new Set(result.map((node) => String(node.id)));
            list.filter((node) => !used.has(String(node.id)))
                .sort(chronoCompare)
                .forEach((node) => result.push(node));
        }

        return result;
    }

    /// Расписание фильмов One Piece: после какой серии сериала их смотреть.
    /// Значения — из общепринятого порядка просмотра; используются, когда
    /// Shikimori не даёт более точной привязки к эпизодам.
    const CHRONO_ONE_PIECE_AFTER = {
        2000: 18,
        2001: 52,
        2002: 102,
        2003: 130,
        2004: 143,
        2005: 224,
        2006: 228,
        2007: 130,
        2008: 325,
        2009: 381,
        2011: 381,
        2012: 578,
        2016: 750,
        2019: 896,
        2022: 1085
    };

    const CHRONO_SERIES_SCHEDULES = [
        {
            test: /one piece|ван пис/,
            movies: CHRONO_ONE_PIECE_AFTER
        }
    ];

    function chronoScheduleFor(nodes) {
        return CHRONO_SERIES_SCHEDULES.find((schedule) => (nodes || []).some((node) =>
            node && node.kind === 'tv' &&
            schedule.test.test(normalize((node.title || '') + ' ' + (node.altTitle || ''))))) || null;
    }

    function chronoSegmentNode(series, from, to) {
        return Object.assign({}, series, {
            key: String(series.id) + ':' + from + '-' + (to || 'end'),
            fromEpisode: from,
            toEpisode: to || 0
        });
    }

    /// Разбивает длинный сериал на отрезки между фильмами и вставляет фильмы
    /// в нужные места. Для остальных франшиз порядок остаётся по годам.
    function chronoApplyMovieSchedule(nodes, maxEpisode) {
        const schedule = chronoScheduleFor(nodes);
        if (!schedule) {
            return nodes;
        }

        const series = (nodes || [])
            .filter((node) => node && node.kind === 'tv' &&
                schedule.test.test(normalize((node.title || '') + ' ' + (node.altTitle || ''))))
            .sort((a, b) => (Number(b.episodes) || 0) - (Number(a.episodes) || 0))[0];

        if (!series) {
            return nodes;
        }

        const movies = (nodes || []).filter((node) =>
            node && node.kind === 'movie' && schedule.movies[node.year] != null);

        if (movies.length === 0) {
            return nodes;
        }

        const cuts = new Map();
        movies.forEach((movie) => {
            const cut = Number(schedule.movies[movie.year]) || 0;
            if (!cuts.has(cut)) {
                cuts.set(cut, []);
            }

            cuts.get(cut).push(Object.assign({}, movie, {
                key: 'movie:' + movie.id
            }));
        });

        const result = [];
        let start = 1;

        Array.from(cuts.keys()).sort((a, b) => a - b).forEach((cut) => {
            if (cut >= start) {
                result.push(chronoSegmentNode(series, start, cut));
            }

            cuts.get(cut).sort(chronoCompare).forEach((movie) => result.push(movie));
            start = Math.max(start, cut + 1);
        });

        const end = Math.max(Number(series.episodes) || 0, Number(maxEpisode) || 0);
        result.push(chronoSegmentNode(series, start, end >= start ? end : 0));
        return result;
    }

    function chronoNumbers(value) {
        return normalize(value)
            .split(' ')
            .filter((part) => /^\d{1,2}$/.test(part))
            .sort()
            .join(',');
    }

    function chronoFindCard(node, cards) {
        const targets = [node.title, node.altTitle]
            .filter(Boolean)
            .map(normalize)
            .filter(Boolean);

        if (targets.length === 0) {
            return null;
        }

        const nodeYear = Number(node.year) || 0;
        let best = null;
        let bestScore = 0;

        (cards || []).forEach((card) => {
            if (!card || !card.title || !Array.isArray(card.sources) || card.sources.length === 0) {
                return;
            }

            const key = normalize(card.title);
            if (!key) {
                return;
            }

            const keyNumbers = chronoNumbers(card.title);
            const cardYear = Number(card.year) || 0;
            targets.forEach((target) => {
                // «Ванпанчмен 3» и «Ванпанчмен 3. Часть 2» — разные тайтлы,
                // даже если один заголовок является подстрокой другого.
                if (chronoNumbers(target) !== keyNumbers) {
                    return;
                }

                let score = key === target ? 1 : window.AppShiki.similarity(key, target);
                if (nodeYear && cardYear) {
                    if (cardYear === nodeYear) {
                        score += 0.08;
                    } else if (Math.abs(cardYear - nodeYear) <= 1) {
                        score += 0.04;
                    } else if (Math.abs(cardYear - nodeYear) > 3) {
                        score -= 0.12;
                    }
                }

                if (score > bestScore) {
                    bestScore = score;
                    best = card;
                }
            });
        });

        return bestScore >= 0.84 ? best : null;
    }

    function chronoPickSource(card) {
        const list = ((card && card.sources) || []).filter((source) =>
            source && source.url && source.sourceId);
        if (list.length === 0) {
            return null;
        }

        const playing = list.filter((source) => normalize(source.status) !== 'анонс');
        const pool = playing.length > 0 ? playing : list;
        return pool.slice().sort((a, b) => sourceScore(b) - sourceScore(a))[0] || null;
    }

    function clearChronology() {
        chronologyNodes = null;
        if (el && el.chrono) {
            el.chrono.hidden = true;
        }

        if (el && el.chronoRail) {
            el.chronoRail.innerHTML = '';
        }
    }

    function resetChronology() {
        chronologyToken += 1;
        chronologyRequest = null;
        chronologyRetryCount = 0;
        clearTimeout(chronologyRetryTimer);
        clearChronology();
    }

    function chronoMarkupItem(node, index, currentId, currentEpisode, fallbackCover) {
        const id = String(node.id);
        const episode = Number(currentEpisode) || 0;
        const from = Number(node.fromEpisode) || 0;
        const to = Number(node.toEpisode) || 0;
        const inSegment = !from || (episode >= from && (!to || episode <= to));
        const current = id === String(currentId) && inSegment;
        const source = chronoPickSource(node.card);
        const available = !!source;
        const title = node.title || node.altTitle || 'Без названия';
        const cover = (node.card && node.card.coverUrl) || node.image || fallbackCover || PLACEHOLDER;
        const range = from
            ? ('серии ' + from + (to ? '–' + to : '+'))
            : '';
        const meta = [node.year || '', chronoKindLabel(node.kind)].filter(Boolean).join(' · ');

        const state = current
            ? '<span class="chrono__state">Вы здесь</span>'
            : (!available
                ? '<span class="chrono__state chrono__state--missing" title="На поддерживаемых источниках не найдено">Нет на источниках</span>'
                : '');

        const body = '' +
            '<span class="chrono__year">' + escapeHtml(node.year || '') + '</span>' +
            '<span class="chrono__track"><span class="chrono__dot">' + (index + 1) + '</span></span>' +
            '<span class="chrono__poster"><img src="' + escapeHtml(cover) + '" alt="' +
            escapeHtml(title) + '" loading="lazy" decoding="async" draggable="false"></span>' +
            '<span class="chrono__name">' + escapeHtml(title) + '</span>' +
            (meta ? '<span class="chrono__meta">' + escapeHtml(meta) + '</span>' : '<span class="chrono__meta"></span>') +
            '<span class="chrono__range">' + escapeHtml(range) + '</span>' +
            '<span class="chrono__state-slot">' + state + '</span>';

        const classes = 'chrono__item' + (current ? ' is-current' : '') +
            (!available ? ' is-missing' : '');

        if (current) {
            return '<div class="' + classes + '" aria-current="true">' + body + '</div>';
        }

        if (!available) {
            return '<div class="' + classes + '" title="На поддерживаемых источниках не найдено">' +
                body + '</div>';
        }

        return '<button class="' + classes + '" type="button" data-chrono-open="1" data-chrono-id="' +
            escapeHtml(node.id) + '" data-source="' +
            escapeHtml(source.sourceId) + '" data-url="' + escapeHtml(source.url) +
            (from ? '" data-season="1" data-episode="' + from : '') +
            '" title="Открыть: ' + escapeHtml(title + (range ? ' · ' + range : '')) + '">' + body + '</button>';
    }

    function renderChronology(nodes, currentId, currentEpisode) {
        if (!el || !el.chrono || !el.chronoRail) {
            return;
        }

        chronologyNodes = nodes;
        el.chrono.hidden = false;
        if (el.chronoCount) {
            el.chronoCount.textContent = nodes.length + ' ' +
                pluralize(nodes.length, 'тайтл', 'тайтла', 'тайтлов');
        }

        const main = nodes.find((node) => node.fromEpisode) ||
            nodes.find((node) => node.kind === 'tv') ||
            nodes[0] ||
            null;
        const fallbackCover = (main && main.card && main.card.coverUrl) ||
            (main && main.image) ||
            '';

        el.chronoRail.innerHTML = nodes
            .map((node, index) => chronoMarkupItem(node, index, currentId, currentEpisode, fallbackCover))
            .join('');
    }

    async function resolveChronologyCards(nodes, currentId, token, currentEpisode) {
        const cards = loadedCards();
        nodes.forEach((node) => {
            node.card = chronoFindCard(node, cards);
        });

        if (token !== chronologyToken) {
            return;
        }

        renderChronology(nodes, currentId, currentEpisode);

        const missing = nodes.filter((node) => !node.card);
        const started = Date.now();
        let searched = 0;

        for (const node of missing) {
            if (token !== chronologyToken || Date.now() - started > 45000 || searched >= 24) {
                break;
            }

            searched += 1;
            const queries = [node.title, node.altTitle]
                .filter(Boolean)
                .filter((value, index, list) => list.indexOf(value) === index);

            for (const query of queries) {
                if (token !== chronologyToken) {
                    return;
                }

                let found = [];
                try {
                    found = await findCardsByQuery(query);
                } catch (error) {
                    found = [];
                }

                if (token !== chronologyToken) {
                    return;
                }

                node.card = chronoFindCard(node, found) ||
                    chronoFindCard(node, loadedCards());

                if (node.card) {
                    break;
                }
            }

            renderChronology(nodes, currentId, currentEpisode);
        }
    }

    function scheduleChronologyRetry() {
        if (!chronologyRequest) {
            return;
        }

        if (chronologyRetryCount >= 20) {
            chronologyRequest = null;
            clearChronology();
            return;
        }

        chronologyRetryCount += 1;
        clearTimeout(chronologyRetryTimer);
        const request = chronologyRequest;
        chronologyRetryTimer = setTimeout(() => {
            if (chronologyRequest === request) {
                loadChronology(request, true).catch(() => {});
            }
        }, 1200);
    }

    async function loadChronology(message, retry) {
        if (!retry) {
            chronologyRequest = message;
            chronologyRetryCount = 0;
            clearTimeout(chronologyRetryTimer);
        }

        const token = ++chronologyToken;
        const title = (message && message.title) || '';
        const item = state.currentItem || null;
        const shikiTitle = title || (item && item.title) || '';

        if (!shikiTitle || !window.AppShiki) {
            clearChronology();
            return;
        }

        // Переход по хронологии: список уже построен, показываем его же,
        // только переносим отметку «Вы здесь».
        if (!retry && chronologyKeep && chronologyKeep.nodes && chronologyKeep.nodes.length > 0) {
            const keep = chronologyKeep;
            chronologyKeep = null;
            chronologyRequest = null;

            const position = window.PlayerView && typeof window.PlayerView.currentPosition === 'function'
                ? window.PlayerView.currentPosition()
                : { episode: 0 };
            const episode = Number(keep.episode) || Number(position && position.episode) || 0;
            renderChronology(keep.nodes, keep.id, episode);
            return;
        }

        // Показываем блок сразу, чтобы не дёргался интерфейс.
        if (el && el.chrono && el.chronoRail) {
            el.chrono.hidden = false;
            if (el.chronoCount) {
                el.chronoCount.textContent = 'Загрузка…';
            }

            el.chronoRail.innerHTML =
                '<div class="chrono__empty">Строим хронологию по связям Shikimori…</div>';
        }

        const sources = (activeTab() && activeTab().request && activeTab().request.sources) || [];
        window.AppShiki.ensure([item || { title: shikiTitle, sources: sources }], true);

        let entry = null;
        for (let attempt = 0; attempt < 16; attempt++) {
            entry = window.AppShiki.get(shikiTitle) ||
                (item ? window.AppShiki.get(item.title) : null);

            if (entry && entry.id) {
                break;
            }

            await new Promise((resolve) => setTimeout(resolve, 300));
            if (token !== chronologyToken) {
                return;
            }
        }

        if (!entry || !entry.id) {
            // Shikimori ещё не ответил — попробуем позже, блок не скрываем.
            scheduleChronologyRetry();
            return;
        }

        const graph = await window.AppShiki.franchiseById(entry.id);
        if (token !== chronologyToken) {
            return;
        }

        if (!graph || !Array.isArray(graph.nodes) || graph.nodes.length === 0) {
            scheduleChronologyRetry();
            return;
        }

        const ordered = chronoScheduleFor(graph.nodes)
            ? chronoOrder(graph.nodes, graph.edges)
            : chronoSortByDate(graph.nodes);
        const position = window.PlayerView && typeof window.PlayerView.currentPosition === 'function'
            ? window.PlayerView.currentPosition()
            : { season: 1, episode: 0 };
        const currentEpisode = Number(position && position.episode) || 0;
        const maxEpisode = (message && Array.isArray(message.episodes) ? message.episodes : [])
            .reduce((max, episode) => Math.max(max, Number(episode && episode.episode) || 0), 0);
        const nodes = chronoApplyMovieSchedule(ordered, maxEpisode);

        if (nodes.length < 2) {
            chronologyRequest = null;
            clearChronology();
            return;
        }

        chronologyRequest = null;
        chronologyRetryCount = 0;
        await resolveChronologyCards(nodes, entry.id, token, currentEpisode);
    }

    function savedSourceFor(item) {
        if (!item || !item.title || !window.AppBookmarks) {
            return null;
        }

        try {
            const key = 'animeagg.resume.v1:' + window.AppBookmarks.normalize(item.title);
            const data = JSON.parse(localStorage.getItem(key) || 'null');
            if (!data || !data.src) {
                return null;
            }

            return (item.sources || []).find((source) =>
                source && source.url && source.sourceId === data.src) || null;
        } catch (error) {
            return null;
        }
    }

    function applyRoute() {
        const hash = location.hash || '#/';
        const queryIndex = hash.indexOf('?');

        if (hash.indexOf('#/open/') === 0) {
            if (openSharedLink(hash.slice('#/open/'.length))) {
                return;
            }
        }

        if (hash.indexOf('#/watch') === 0 && queryIndex >= 0) {
            const params = new URLSearchParams(hash.slice(queryIndex + 1));
            const sourceId = params.get('src') || 'animevost';
            const url = params.get('url');

            if (url) {
                showPlayer(sourceId, url);
                return;
            }
        }

        showCatalog();
    }

    function cloneTabValue(value) {
        try {
            return JSON.parse(JSON.stringify(value));
        } catch (error) {
            return null;
        }
    }

    function isGenericTabTitle(title) {
        const text = String(title || '').trim().toLowerCase();
        return !text ||
            text === 'плеер' ||
            text === 'тайтл' ||
            text === 'загрузка…' ||
            text === 'загрузка...';
    }

    function saveTabs() {
        if (!tabsStorageReady) {
            return;
        }

        try {
            const tabs = state.tabs
                .filter((tab) => tab.kind === 'title' && tab.request && tab.request.detailUrl)
                .slice(0, 30)
                .map((tab) => ({
                    id: tab.id,
                    sourceId: tab.request.sourceId || '',
                    detailUrl: tab.request.detailUrl || '',
                    title: tab.title || '',
                    item: cloneTabValue(tab.request.item),
                    sources: cloneTabValue(tab.request.sources || (tab.request.item && tab.request.item.sources) || [])
                }));

            localStorage.setItem(STORAGE_TABS, JSON.stringify({
                activeId: state.activeTabId,
                tabSeq: state.tabSeq,
                tabs: tabs
            }));
        } catch (error) {
            /* noop */
        }

        reportOpenTitles();
    }

    function restoreTabs() {
        const home = { id: 'home', kind: 'home', title: 'Каталог' };
        const restored = [home];
        let stored = null;

        try {
            stored = JSON.parse(localStorage.getItem(STORAGE_TABS) || 'null');
        } catch (error) {
            stored = null;
        }

        let tabSeq = stored && Number(stored.tabSeq) ? Number(stored.tabSeq) : 0;
        const entries = stored && Array.isArray(stored.tabs) ? stored.tabs.slice(0, 30) : [];

        entries.forEach((entry) => {
            if (!entry || !entry.detailUrl || !entry.sourceId) {
                return;
            }

            let id = entry.id;
            if (!id || id === 'home' || restored.some((tab) => tab.id === id)) {
                tabSeq += 1;
                id = 'tab' + tabSeq;
            }

            const sources = Array.isArray(entry.sources)
                ? entry.sources
                : ((entry.item && entry.item.sources) || []);
            let item = entry.item || null;
            if (!item && sources.length > 0) {
                item = {
                    id: 'restored:' + entry.detailUrl,
                    title: entry.title || entry.detailUrl,
                    sources: sources
                };
            }

            restored.push({
                id: id,
                kind: 'title',
                title: !isGenericTabTitle(entry.title)
                    ? entry.title
                    : ((item && !isGenericTabTitle(item.title)) ? item.title : 'Загрузка…'),
                request: {
                    item: item,
                    sourceId: entry.sourceId,
                    detailUrl: entry.detailUrl,
                    sources: sources
                }
            });
        });

        state.tabs = restored;
        state.tabSeq = Math.max(tabSeq, restored.length);
        state.activeTabId = stored && restored.some((tab) => tab.id === stored.activeId)
            ? stored.activeId
            : 'home';
        tabsStorageReady = true;
        return state.activeTabId;
    }

    function showPlayer(sourceId, url, options) {
        const item = findItem(url);
        let tab = state.tabs.find((entry) => entry.kind === 'title' && (
            (item && entry.request.item && entry.request.item.id === item.id) ||
            (entry.request.sourceId === sourceId && entry.request.detailUrl === url)));

        if (!tab) {
            state.tabSeq += 1;
            const sourceName = (state.sources.find((entry) => entry.id === sourceId) || {}).name || sourceId;
            const sources = item && item.sources.length > 0
                ? item.sources
                : [{ sourceId: sourceId, sourceName: sourceName, url: url }];

            tab = {
                id: 'tab' + state.tabSeq,
                kind: 'title',
                title: item ? item.title : 'Загрузка…',
                request: { item: item, sourceId: sourceId, detailUrl: url, sources: sources }
            };
            state.tabs.push(tab);
        } else if (tab.request.detailUrl !== url || tab.request.sourceId !== sourceId) {
            tab.request = Object.assign({}, tab.request, { sourceId: sourceId, detailUrl: url });
            playerRequest = null;
        }

        if (options && options.background) {
            renderWindowTabs();
            renderTabs();
            saveTabs();
            return;
        }

        activateTab(tab.id);
    }

    function openSeasonInCurrentTab(sourceId, url) {
        const tab = activeTab();
        if (!tab || tab.kind !== 'title') {
            showPlayer(sourceId, url);
            return;
        }

        const oldOwner = (tab.request && tab.request.item && tab.request.item.id) ||
            (tab.request && tab.request.detailUrl) ||
            '';

        const item = findItem(url);
        const sourceName = (state.sources.find((entry) => entry.id === sourceId) || {}).name || sourceId;
        const sources = item && item.sources && item.sources.length > 0
            ? item.sources
            : [{ sourceId: sourceId, sourceName: sourceName, url: url }];
        const newOwner = (item && item.id) || url || '';

        // Старый сезон больше не нужен этой вкладке — освобождаем его кэш.
        if (oldOwner && oldOwner !== newOwner) {
            if (window.PlayerView && typeof window.PlayerView.pause === 'function') {
                window.PlayerView.pause();
            }

            Bridge.send('media.clearTitle', { owner: oldOwner });
        }

        tab.request = { item: item, sourceId: sourceId, detailUrl: url, sources: sources };
        tab.title = item ? item.title : 'Загрузка…';
        playerRequest = null;

        // Не даём старой загрузке сезонов применить данные к новой карточке.
        seasonLinkToken += 1;
        state.playerTitle = '';

        // Обновляем адрес без нового перехода и без создания вкладки.
        try {
            history.replaceState(null, '', watchHash(sourceId, url));
        } catch (error) {
            /* noop */
        }

        activateTab(tab.id);
    }

    function openChronoNode(sourceId, url, season, episode, chronoId) {
        const target = Number(episode) || 0;

        if (chronoId && chronologyNodes && chronologyNodes.length > 0) {
            // Порядок хронологии не пересобираем: запоминаем текущий список,
            // чтобы после перехода только сдвинуть отметку «Вы здесь».
            chronologyKeep = {
                nodes: chronologyNodes,
                id: String(chronoId),
                episode: target
            };
        }

        if (target > 0 && window.PlayerView &&
            typeof window.PlayerView.setSharedResume === 'function') {
            window.PlayerView.setSharedResume({
                sourceId: sourceId,
                detailUrl: url,
                voice: '',
                season: Number(season) || 1,
                episode: target
            });
        }

        openSeasonInCurrentTab(sourceId, url);
    }

    function activeTab() {
        return state.tabs.find((tab) => tab.id === state.activeTabId) || state.tabs[0];
    }

    /// Комната «Смотреть вместе» живёт в своей вкладке: остальные вкладки,
    /// открытые до/после создания комнаты, она не трогает.
    function partyTab() {
        return state.tabs.find((tab) => tab.id === partyTabId) || null;
    }

    function partyIsCurrentTab() {
        return !!partyTabId && state.activeTabId === partyTabId;
    }

    function bindPartyTab(id) {
        partyTabId = id || '';
    }

    window.AppPartyIsCurrentTab = partyIsCurrentTab;
    window.AppPartyBindCurrentTab = () => bindPartyTab(state.activeTabId);
    window.AppPartyBindTab = (id) => bindPartyTab(id);
    window.AppPartyTabId = () => partyTabId;

    function renderWindowTabs() {
        if (!el.windowTabs) {
            return;
        }

        // Главная вкладка есть всегда и не закрывается.
        if (!state.tabs.some((tab) => tab.kind === 'home')) {
            state.tabs.unshift({ id: 'home', kind: 'home', title: 'Каталог' });
        }

        el.windowTabs.innerHTML = state.tabs.map((tab) => {
            const active = tab.id === state.activeTabId;
            const title = tab.kind === 'home'
                ? 'Каталог'
                : (!isGenericTabTitle(tab.title)
                    ? tab.title
                    : ((tab.request && tab.request.item && tab.request.item.title) || 'Тайтл'));

            return '<button class="wtab' + (active ? ' is-active' : '') +
                (tab.kind === 'home' ? ' wtab--home' : '') + '" type="button" role="tab" ' +
                'aria-selected="' + (active ? 'true' : 'false') + '" data-tab="' + escapeHtml(tab.id) + '" ' +
                'title="' + escapeHtml(title) + '">' +
                (tab.kind === 'home' ? ICON_HOME : '') +
                '<span class="wtab__title">' + escapeHtml(title) + '</span>' +
                (tab.kind === 'home'
                    ? ''
                    : '<span class="wtab__close" data-close="' + escapeHtml(tab.id) + '" title="Закрыть вкладку">×</span>') +
                '</button>';
        }).join('');
    }

    function tabCacheOwner(tab) {
        if (!tab || tab.kind !== 'title' || !tab.request) {
            return '';
        }

        return (tab.request.item && tab.request.item.id) ||
            tab.request.detailUrl ||
            '';
    }

    function reportOpenTitles() {
        const owners = [];
        const seen = new Set();

        state.tabs.forEach((tab) => {
            const owner = tabCacheOwner(tab);
            if (owner && !seen.has(owner)) {
                seen.add(owner);
                owners.push({ owner: owner });
            }
        });

        Bridge.send('app.openTitles', { owners: owners });
    }

    function activateTab(id) {
        const tab = state.tabs.find((entry) => entry.id === id);
        if (!tab) {
            return;
        }

        state.activeTabId = id;
        renderWindowTabs();
        renderTabs();
        saveTabs();
        syncHashForTab(tab);

        if (tab.kind === 'home') {
            showHomeView();
        } else {
            openTitleTab(tab);
        }
    }

    function showHomeView() {
        state.view = 'catalog';
        el.playerView.hidden = true;
        el.catalogView.hidden = false;
        document.body.classList.remove('is-player');
        document.body.classList.remove('is-embed');
        document.title = 'AnimeAgg';

        if (PlayerView.pause) {
            PlayerView.pause();
        }

        resetChronology();

        renderTabs();
        updateMeta();
    }

    function openTitleTab(tab) {
        state.view = 'player';
        const nextItem = tab.request.item || null;
        const nextId = nextItem ? nextItem.id : '';
        if (!state.currentItem || state.currentItem.id !== nextId) {
            state.failedSources = Object.create(null);
        }

        state.currentItem = nextItem;
        state.currentSourceId = tab.request.sourceId || '';
        state.fallbackPending = false;

        el.catalogView.hidden = true;
        el.playerView.hidden = false;
        document.body.classList.add('is-player');
        document.title = (!isGenericTabTitle(tab.title)
            ? tab.title
            : ((tab.request.item && tab.request.item.title) || 'Тайтл')) + ' — AnimeAgg';

        if (playerRequest !== tab.request) {
            if (PlayerView.pause) {
                PlayerView.pause();
            }

            resetChronology();
            PlayerView.open(tab.request);
            playerRequest = tab.request;
        }
    }

    function closeTab(id) {
        if (id === 'home') {
            return;
        }

        const index = state.tabs.findIndex((entry) => entry.id === id);
        if (index < 0) {
            return;
        }

        const tab = state.tabs[index];
        if (tab.kind === 'home') {
            return;
        }

        state.tabs.splice(index, 1);

        if (playerRequest === tab.request) {
            playerRequest = null;
            PlayerView.reset();
            Bridge.send('player.close');
            resetChronology();
            seasonLinkToken += 1;
            state.playerTitle = '';
        }

        // Закрыли вкладку тайтла — удаляем все его скачанные серии.
        const cacheOwner = (tab.request && tab.request.item && tab.request.item.id) ||
            (tab.request && tab.request.detailUrl) || '';
        if (cacheOwner) {
            Bridge.send('media.clearTitle', { owner: cacheOwner });
        }

        if (state.activeTabId === id) {
            const next = state.tabs[Math.min(index, state.tabs.length - 1)] || state.tabs[0];
            activateTab(next.id);
        } else {
            renderWindowTabs();
            saveTabs();
        }
    }

    function sourceTitle(sourceId) {
        const entry = state.sources.find((item) => item.id === sourceId);
        return entry ? entry.name : sourceId;
    }

    function rememberGoodSource(sourceId, url) {
        state.lastGoodSource = {
            id: sourceId,
            url: url,
            itemId: state.currentItem ? state.currentItem.id : ''
        };
    }

    function nextSourceFor(item, sourceId) {
        const itemId = item ? item.id : '';
        if (!itemId) {
            return null;
        }

        return (item.sources || [])
            .filter((source) => source && source.url && source.sourceId &&
                source.sourceId !== sourceId &&
                normalize(source.status) !== 'анонс' &&
                !state.failedSources[itemId + '|' + source.sourceId])
            .sort((a, b) => sourceScore(b) - sourceScore(a))[0] || null;
    }

    function switchToNextSource() {
        const item = state.currentItem;
        if (!item) {
            return;
        }

        const next = nextSourceFor(item, state.currentSourceId);
        if (!next) {
            toast('info', 'Другого источника с видео для этого тайтла нет.');
            return;
        }

        state.fallbackPending = true;
        navigate(watchHash(next.sourceId, next.url));
    }

    // Источник не смог открыться — пробуем другой источник этого же тайтла,
    // а если ничего не вышло, возвращаемся на последний рабочий.
    function handleSourceFailed(sourceId, message) {
        const item = state.currentItem;
        const itemId = item ? item.id : '';
        const reason = (message || 'источник недоступен').trim();

        if (!itemId || !sourceId || state.fallbackPending) {
            return;
        }

        state.failedSources[itemId + '|' + sourceId] = true;

        const good = state.lastGoodSource;
        if (good && good.itemId === itemId && good.id !== sourceId &&
            !state.failedSources[itemId + '|' + good.id]) {
            state.fallbackPending = true;
            toast('error', sourceTitle(sourceId) + ': ' + reason + ' Возвращаемся на ' + sourceTitle(good.id) + '.');
            navigate(watchHash(good.id, good.url));
            return;
        }

        const next = nextSourceFor(item, sourceId);

        if (next) {
            state.fallbackPending = true;
            toast('error', sourceTitle(sourceId) + ': ' + reason + ' Пробуем ' + sourceTitle(next.sourceId) + '.');
            navigate(watchHash(next.sourceId, next.url));
            return;
        }

        toast('error', sourceTitle(sourceId) + ': ' + reason + ' Больше источников с видео нет.');
    }

    function showCatalog() {
        activateTab('home');
    }

    function enterBookmarks(resetFiltersOnEnter) {
        if (resetFiltersOnEnter) {
            clearFilterState();
            if (state.filters.open) {
                renderFilters();
            }
        }

        clearSearchInput();

        const current = sec();
        if (current) {
            current.scrollTop = el.catalogView.scrollTop;
        }

        state.mode = 'bookmarks';
        state.loaded = true;
        document.body.classList.add('is-bookmarks');
        el.emptyText.textContent = 'Добавляйте тайтлы в закладки кнопкой на карточке или в плеере.';

        clearGrid();
        removeSkeletons();
        el.catalogView.scrollTop = 0;
        renderTabs();
        renderGrid();
        updateMeta();
        updateProgress();
    }

    function switchSection(sectionId) {
        if (!sectionId) {
            return;
        }

        const resetBookmarkFilters = sectionId === BOOKMARK_SECTION &&
            (state.activeTabId !== 'home' || state.mode !== 'bookmarks');

        if (state.activeTabId !== 'home') {
            activateTab('home');
        }

        if (sectionId === BOOKMARK_SECTION) {
            enterBookmarks(resetBookmarkFilters);
            return;
        }

        // Если открыт поиск — меняем только раздел, запрос сохраняется.
        if (state.query && state.mode === 'search') {
            state.activeSectionId = sectionId;
            document.body.classList.remove('is-bookmarks');
            renderTabs();
            renderGrid();
            updateMeta();
            return;
        }

        const wasBookmarks = state.mode === 'bookmarks';
        clearSearchInput();
        document.body.classList.remove('is-bookmarks');
        el.emptyText.textContent = 'Попробуйте изменить запрос или обновите каталог.';
        state.mode = 'catalog';

        const current = sec();
        if (current) {
            current.scrollTop = el.catalogView.scrollTop;
        }

        if (sectionId === state.activeSectionId && current && current.loaded) {
            if (filtersActive()) {
                startFilterSearch();
                return;
            }

            if (!wasBookmarks) {
                return;
            }

            // Вернулись из закладок на ту же вкладку — перерисовываем каталог из памяти.
            clearGrid();
            removeSkeletons();
            el.catalogView.scrollTop = current.scrollTop || 0;
            renderTabs();
            renderGrid();
            updateMeta();
            updateProgress();
            return;
        }

        if (state.view === 'player') {
            navigate('#/');
        }

        state.activeSectionId = sectionId;
        state.loading = true;
        state.loaded = false;
        state.pendingScroll = null;

        if (filtersActive()) {
            state.filters.results = [];
            state.filters.loading = true;
            state.filters.page = 0;
            state.filters.total = 0;
            state.filters.fullLoaded = false;
        }

        const section = sec();
        section.scrollTop = 0;
        clearGrid();
        renderSkeletons();
        renderTabs();
        updateMeta();
        updateProgress();
        el.catalogView.scrollTop = 0;

        Bridge.send('catalog.load', { sectionId: sectionId, force: false });
    }

    function mergeSearchSources(target, item) {
        if (!target || !item) {
            return;
        }

        if ((item.sources || []).length > (target.sources || []).length) {
            target.sources = item.sources;
            target.coverUrl = item.coverUrl || target.coverUrl;
            target.status = item.status || target.status;
            target.episode = item.episode || target.episode;
            target.season = item.season || target.season;
            target.year = item.year || target.year;
        }
    }

    function rebuildSearchItems() {
        const queries = [state.search.query]
            .concat(state.search.extras)
            .map(normalize)
            .filter(Boolean);

        const matches = (title) => {
            const value = normalize(title);
            return queries.some((query) =>
                value === query || value.indexOf(query) >= 0 || query.indexOf(value) >= 0);
        };

        // Если обычный поиск уже нашёл тайтлы по запросу — не отбрасываем их.
        const query = normalize(state.search.query);
        const mainHasMatches = state.search.mainItems.some((item) => {
            const value = normalize(item.title);
            return query && (value.indexOf(query) >= 0 || query.indexOf(value) >= 0);
        });

        // Отбрасываем случайные результаты источников только когда запрос
        // похож на имя героя/студии/автора и по названиям ничего не нашлось.
        const main = state.search.extras.length > 0 && !mainHasMatches
            ? state.search.mainItems.filter((item) => matches(item.title))
            : state.search.mainItems;

        const seen = new Set();
        state.search.items = [];

        main.concat(state.search.extraItems).forEach((item) => {
            const existing = state.search.items.find((entry) => entry.id === item.id);
            if (existing) {
                mergeSearchSources(existing, item);
                return;
            }

            state.search.items.push(item);
        });

        NewBadges.annotate(state.search.items);
    }

    function runSearch(query) {
        if (openSharedLink(query)) {
            return;
        }

        if (state.activeTabId !== 'home') {
            activateTab('home');
        }

        state.mode = 'search';
        document.body.classList.remove('is-bookmarks');
        state.search.items = [];
        state.search.mainItems = [];
        state.search.extraItems = [];
        state.search.loading = true;
        state.search.query = query;
        state.search.visible = 60;
        state.search.extras = [];
        state.search.titles = [];
        state.search.titlesReady = false;
        state.loaded = true;

        el.catalogView.scrollTop = 0;
        clearGrid();
        removeSkeletons();
        renderSkeletons(6);
        updateMeta();
        Bridge.send('catalog.search', { query: query });

        // Shikimori подсказывает варианты названия (в т.ч. русское для
        // английского запроса) и тайтлы по героям/студиям/авторам.
        if (window.AppShiki) {
            window.AppShiki.characters(query, (titles) => {
                if (state.mode !== 'search' || state.search.query !== query) {
                    return;
                }

                state.search.titles = titles;

                titles
                    .filter((title) => title !== query)
                    .slice(0, 6)
                    .forEach((title) => {
                        state.search.extras.push(title);
                        Bridge.send('catalog.search.extra', { query: title });
                    });

                if (state.search.extras.length > 0) {
                    rebuildSearchItems();
                    renderGrid();
                    updateMeta();
                }
            });
        }
    }

    function openSharedTitle(shared) {
        clearTimeout(searchTimer);
        clearSearchInput();

        if (window.PlayerView && typeof window.PlayerView.setSharedResume === 'function') {
            window.PlayerView.setSharedResume(shared);
        }

        // Если карточка уже открыта, принудительно перечитываем её,
        // чтобы применить озвучку и серию из ссылки.
        playerRequest = null;
        navigate(watchHash(shared.sourceId, shared.detailUrl));
        toast('ok', 'Открываем тайтл из ссылки');
    }

    function partyMatchesCurrent(partyState) {
        if (!partyState) {
            return false;
        }

        const tab = activeTab();
        if (tab && tab.kind === 'title' && tab.request) {
            if (partyState.item && tab.request.item && partyState.item.id &&
                tab.request.item.id === partyState.item.id) {
                return true;
            }

            if (partyState.detailUrl && tab.request.detailUrl === partyState.detailUrl) {
                return true;
            }
        }

        return !!(partyState.title && state.playerTitle &&
            normalize(partyState.title) === normalize(state.playerTitle));
    }

    function partyAllowedSource(sourceId, url) {
        const hosts = {
            animego: /^(?:www\.)?animego\.me$/i,
            aniliberty: /^(?:www\.)?aniliberty\.(?:top|club|org)$/i,
            animevost: /^(?:(?:www\.)?animevost\.(?:su|org|lol|tv)|v\d+\.vost\.pw)$/i,
            dreamerscast: /^(?:www\.)?dreamerscast\.com$/i
        };

        const allowed = hosts[String(sourceId || '')];
        if (!allowed) {
            return false;
        }

        try {
            const parsed = new URL(String(url || ''));
            return /^https?:$/.test(parsed.protocol) && allowed.test(parsed.hostname);
        } catch (error) {
            return false;
        }
    }

    /// Открывает тайтл, которым управляет другой участник, в текущей вкладке.
    function openPartyTitle(partyState) {
        if (!partyState || partyMatchesCurrent(partyState)) {
            return false;
        }

        const found = partyState.item && partyState.item.title
            ? partyState.item
            : findItem(partyState.detailUrl);

        const rawSources = found && Array.isArray(found.sources) && found.sources.length > 0
            ? found.sources
            : [{
                sourceId: partyState.sourceId || '',
                sourceName: '',
                url: partyState.detailUrl || ''
            }];

        // Соединение защищено ключом комнаты, но адреса всё равно проверяем:
        // принимать произвольные URL от собеседника нельзя.
        const sources = rawSources.filter((source) =>
            source && partyAllowedSource(source.sourceId, source.url));

        const sourceId = partyState.sourceId || (sources[0] && sources[0].sourceId) || '';
        const detailUrl = partyState.detailUrl || (sources[0] && sources[0].url) || '';

        if (!partyAllowedSource(sourceId, detailUrl)) {
            return false;
        }

        const item = found || {
            id: 'party:' + normalize(partyState.title || detailUrl),
            title: partyState.title || 'Тайтл',
            coverUrl: '',
            status: '',
            episode: '',
            year: '',
            season: '',
            sources: sources
        };

        const request = {
            item: item,
            sourceId: sourceId,
            detailUrl: detailUrl,
            sources: sources
        };

        // Комната управляет только своей вкладкой. Остальные вкладки
        // (в том числе открытые до создания комнаты) не трогаем.
        const bound = partyTab();
        if (bound) {
            bound.request = request;
            bound.title = item.title || partyState.title || 'Тайтл';

            if (state.activeTabId === bound.id) {
                playerRequest = null;
                resetChronology();
                seasonLinkToken += 1;
                state.playerTitle = '';

                try {
                    history.replaceState(null, '', watchHash(sourceId, detailUrl));
                } catch (error) {
                    /* noop */
                }

                activateTab(bound.id);
            } else {
                renderWindowTabs();
                saveTabs();
            }

            return true;
        }

        state.tabSeq += 1;
        const nextTab = {
            id: 'tab' + state.tabSeq,
            kind: 'title',
            title: item.title || partyState.title || 'Тайтл',
            request: request
        };
        state.tabs.push(nextTab);
        bindPartyTab(nextTab.id);

        try {
            history.replaceState(null, '', watchHash(sourceId, detailUrl));
        } catch (error) {
            /* noop */
        }

        activateTab(nextTab.id);
        return true;
    }

    function openSharedLink(text) {
        const shared = window.AppShare ? window.AppShare.decode(text) : null;
        if (!shared) {
            return false;
        }

        if (shared.partyHost && window.Party) {
            window.Party.join(shared.partyHost, shared.partyRoom, shared.partySecret);
        }

        openSharedTitle(shared);

        // Гость привязывает комнату к вкладке, в которой открылся тайтл.
        if (shared.partyHost) {
            bindPartyTab(state.activeTabId);
        }

        return true;
    }

    function ensureActiveSectionLoaded() {
        const section = sec();
        if (!section || section.loaded || state.loading) {
            return false;
        }

        state.loading = true;
        state.loaded = false;
        clearGrid();
        removeSkeletons();
        renderSkeletons();
        updateMeta();
        updateProgress();
        Bridge.send('catalog.load', { sectionId: state.activeSectionId, force: false });
        return true;
    }

    function exitSearch() {
        state.mode = 'catalog';
        state.search.items = [];
        state.search.mainItems = [];
        state.search.extraItems = [];
        state.search.extras = [];
        state.search.loading = false;
        state.search.query = '';
        removeSkeletons();
    }

    function clearSearchInput() {
        clearTimeout(searchTimer);
        const wasBookmarks = state.mode === 'bookmarks';
        el.search.value = '';
        el.searchClear.hidden = true;
        state.query = '';

        if (!wasBookmarks) {
            exitSearch();
        }
    }

    /* ------------------------- События UI ------------------------- */

    function bindUi() {
        el.grid.addEventListener('mousedown', (event) => {
            if (event.button === 1) {
                event.preventDefault();
            }
        });

        // Средняя кнопка мыши: открыть тайтл в новой вкладке, не переключая фокус.
        el.grid.addEventListener('auxclick', (event) => {
            if (event.button !== 1) {
                return;
            }

            const target = event.target.closest('[data-action="open"]');
            if (!target || !el.grid.contains(target)) {
                return;
            }

            event.preventDefault();

            let url = target.getAttribute('data-url');
            let sourceId = target.getAttribute('data-source') || 'animevost';
            if (!target.classList.contains('src') && target.getAttribute('data-explicit') !== '1') {
                const item = findItem(url);
                const saved = savedSourceFor(item);
                if (saved) {
                    sourceId = saved.sourceId;
                    url = saved.url;
                }
            }

            if (url) {
                showPlayer(sourceId, url, { background: true });
            }
        });

        el.grid.addEventListener('click', (event) => {
            const bookmarkButton = event.target.closest('[data-action="bookmark"]');
            if (bookmarkButton) {
                event.preventDefault();
                event.stopPropagation();

                const id = bookmarkButton.getAttribute('data-id');
                const item = findSectionItem(id) || bookmarkItems().find((entry) => entry.id === id);
                if (item) {
                    toggleBookmark(item);
                }

                return;
            }

            const sourcesToggle = event.target.closest('[data-action="sources"]');
            if (sourcesToggle) {
                event.preventDefault();
                event.stopPropagation();

                const group = sourcesToggle.closest('.src-group');
                if (group) {
                    const willOpen = !group.classList.contains('is-open');
                    el.grid.querySelectorAll('.src-group.is-open').forEach((other) => {
                        if (other !== group) {
                            other.classList.remove('is-open');
                            const btn = other.querySelector('[data-action="sources"]');
                            if (btn) {
                                btn.setAttribute('aria-expanded', 'false');
                            }
                        }
                    });

                    group.classList.toggle('is-open', willOpen);
                    sourcesToggle.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
                }

                return;
            }

            const target = event.target.closest('[data-action="open"]');
            if (!target || !el.grid.contains(target)) {
                return;
            }

            let url = target.getAttribute('data-url');
            let sourceId = target.getAttribute('data-source') || 'animevost';

            // Клик по самой карточке открывает сохранённый источник.
            // Клик по конкретному источнику — всегда явный выбор.
            if (!target.classList.contains('src') && target.getAttribute('data-explicit') !== '1') {
                const item = findItem(url);
                const saved = savedSourceFor(item);
                if (saved) {
                    sourceId = saved.sourceId;
                    url = saved.url;
                }
            }

            if (url) {
                navigate(watchHash(sourceId, url));
            }
        });

        document.addEventListener('click', (event) => {
            if (event.target.closest('.src-group')) {
                return;
            }

            document.querySelectorAll('.src-group.is-open').forEach((group) => {
                group.classList.remove('is-open');
                const btn = group.querySelector('[data-action="sources"]');
                if (btn) {
                    btn.setAttribute('aria-expanded', 'false');
                }
            });
        });

        if (el.chronoRail) {
            let chronoDrag = null;
            let chronoDragMoved = false;

            el.chronoRail.addEventListener('pointerdown', (event) => {
                if (event.button !== 0 || event.pointerType === 'touch') {
                    return;
                }

                chronoDragMoved = false;
                chronoDrag = {
                    id: event.pointerId,
                    x: event.clientX,
                    left: el.chronoRail.scrollLeft,
                    moved: false
                };
            });

            el.chronoRail.addEventListener('pointermove', (event) => {
                if (!chronoDrag || event.pointerId !== chronoDrag.id) {
                    return;
                }

                const dx = event.clientX - chronoDrag.x;
                if (!chronoDrag.moved && Math.abs(dx) < 4) {
                    return;
                }

                chronoDrag.moved = true;
                chronoDragMoved = true;
                el.chronoRail.classList.add('is-dragging');

                if (!el.chronoRail.hasPointerCapture(event.pointerId)) {
                    try {
                        el.chronoRail.setPointerCapture(event.pointerId);
                    } catch (error) {
                        /* noop */
                    }
                }

                el.chronoRail.scrollLeft = chronoDrag.left - dx;
                event.preventDefault();
            });

            const endDrag = (event) => {
                if (!chronoDrag || event.pointerId !== chronoDrag.id) {
                    return;
                }

                const moved = chronoDrag.moved;
                chronoDrag = null;
                el.chronoRail.classList.remove('is-dragging');

                try {
                    el.chronoRail.releasePointerCapture(event.pointerId);
                } catch (error) {
                    /* noop */
                }

                if (moved) {
                    chronoDragMoved = true;
                }
            };

            el.chronoRail.addEventListener('pointerup', endDrag);
            el.chronoRail.addEventListener('pointercancel', endDrag);

            el.chronoRail.addEventListener('click', (event) => {
                if (chronoDragMoved) {
                    chronoDragMoved = false;
                    event.preventDefault();
                    return;
                }

                const target = event.target.closest('[data-chrono-open]');
                if (!target) {
                    return;
                }

                const sourceId = target.getAttribute('data-source');
                const url = target.getAttribute('data-url');
                if (sourceId && url) {
                    openChronoNode(
                        sourceId,
                        url,
                        target.getAttribute('data-season'),
                        target.getAttribute('data-episode'),
                        target.getAttribute('data-chrono-id')
                    );
                }
            });
        }

        el.tabs.addEventListener('click', (event) => {
            const filtersBtn = event.target.closest('[data-action="filters"]');
            if (filtersBtn) {
                toggleFilters();
                return;
            }

            const tab = event.target.closest('.tab');
            if (tab) {
                switchSection(tab.getAttribute('data-section'));
            }
        });

        el.filtersInner.addEventListener('click', (event) => {
            if (event.target.closest('[data-action="filters-reset"]')) {
                resetFilters();
                return;
            }

            const toggle = event.target.closest('[data-action="genres-toggle"]');
            if (toggle) {
                const box = toggle.closest('.fselect--genres');
                if (box) {
                    box.classList.toggle('is-open');
                }
            }
        });

        el.filtersInner.addEventListener('change', (event) => {
            const target = event.target;

            if (target.id === 'filterKind') {
                state.filters.kind = target.value || '';
                applyFilters();
            } else if (target.id === 'filterStatus') {
                state.filters.status = target.value || '';
                applyFilters();
            } else if (target.id === 'filterRating') {
                state.filters.rating = target.value || '';
                applyFilters();
            } else if (target.id === 'filterScore') {
                state.filters.score = Number(target.value) || 0;
                applyFilters();
            } else if (target.id === 'filterYear') {
                state.filters.year = target.value || '';
                applyFilters();
            } else if (target.hasAttribute('data-genre-check')) {
                const name = target.value;
                const index = state.filters.genres.indexOf(name);

                if (target.checked && index < 0) {
                    state.filters.genres.push(name);
                } else if (!target.checked && index >= 0) {
                    state.filters.genres.splice(index, 1);
                }

                updateGenresButton();
                applyFilters();
            }
        });

        document.addEventListener('click', (event) => {
            const open = el.filtersInner.querySelector('.fselect--genres.is-open');
            if (open && !event.target.closest('.fselect--genres')) {
                open.classList.remove('is-open');
            }
        });

        if (el.sourceSelect) {
            el.sourceSelect.addEventListener('change', () => {
                state.activeSource = el.sourceSelect.value || 'all';
                renderGrid();
                updateMeta();
            });
        }

        el.catalogView.addEventListener('scroll', () => {
            scheduleVirtualRender();
            maybeLoadMore();
        }, { passive: true });

        el.search.addEventListener('input', () => {
            clearTimeout(searchTimer);

            if (state.activeTabId !== 'home') {
                activateTab('home');
            }

            const query = el.search.value.trim();
            el.searchClear.hidden = !el.search.value;

            if (state.mode === 'bookmarks') {
                state.query = query;
                renderGrid();
                updateMeta();
                updateProgress();
                return;
            }

            if (query.length < 2) {
                clearTimeout(searchTimer);
                state.query = query;
                exitSearch();

                if (filtersActive()) {
                    applyFilters();
                    return;
                }

                if (!ensureActiveSectionLoaded()) {
                    renderGrid();
                    updateMeta();
                }

                return;
            }

            state.query = query;
            searchTimer = setTimeout(() => runSearch(query), 450);
        });

        el.search.addEventListener('keydown', (event) => {
            if (event.key === 'Escape') {
                clearSearchInput();

                if (state.mode === 'bookmarks') {
                    renderGrid();
                    updateMeta();
                    updateProgress();
                    return;
                }

                if (filtersActive()) {
                    applyFilters();
                    return;
                }

                if (!ensureActiveSectionLoaded()) {
                    renderGrid();
                    updateMeta();
                }
            }

            if (event.key === 'Enter') {
                const query = el.search.value.trim();
                if (query.length >= 2) {
                    event.preventDefault();
                    clearTimeout(searchTimer);
                    runSearch(query);
                }
            }
        });

        el.searchClear.addEventListener('click', () => {
            clearSearchInput();

            if (state.mode === 'bookmarks') {
                renderGrid();
                updateMeta();
                updateProgress();
                el.search.focus();
                return;
            }

            if (filtersActive()) {
                applyFilters();
                return;
            }

            if (!ensureActiveSectionLoaded()) {
                renderGrid();
                updateMeta();
            }

            el.search.focus();
        });

        const reload = () => {
            clearSearchInput();
            state.loading = true;
            state.loaded = false;
            clearGrid();
            renderSkeletons();
            updateMeta();
            updateProgress();
            Bridge.send('catalog.load', { sectionId: state.activeSectionId, force: true });
        };

        el.refresh.addEventListener('click', reload);
        el.emptyRetry.addEventListener('click', reload);
        el.brandBtn.addEventListener('click', () => navigate('#/'));

        el.windowTabs.addEventListener('click', (event) => {
            const close = event.target.closest('[data-close]');
            if (close) {
                event.stopPropagation();
                closeTab(close.getAttribute('data-close'));
                return;
            }

            const tab = event.target.closest('[data-tab]');
            if (tab) {
                activateTab(tab.getAttribute('data-tab'));
            }
        });

        let resizeTimer = 0;
        window.addEventListener('resize', () => {
            clearTimeout(resizeTimer);
            resizeTimer = setTimeout(() => {
                if (state.view === 'catalog') {
                    renderGrid();
                }
            }, 120);
        });

        window.addEventListener('hashchange', applyRoute);

        // --- Перетаскивание и кнопки окна (безрамочный режим) ---
        el.topbar.addEventListener('mousedown', (event) => {
            if (event.button !== 0) {
                return;
            }

            if (event.target.closest('button, input, select, a, .search, .window-controls')) {
                return;
            }

            Bridge.send('window.drag');
        });

        el.topbar.addEventListener('dblclick', (event) => {
            if (event.target.closest('button, input, select, a, .search, .window-controls')) {
                return;
            }

            Bridge.send('window.toggleMaximize');
        });

        el.winMinBtn.addEventListener('click', () => Bridge.send('window.minimize'));
        el.winMaxBtn.addEventListener('click', () => Bridge.send('window.toggleMaximize'));
        el.winCloseBtn.addEventListener('click', () => Bridge.send('window.close'));

        if (el.appVersion) {
            el.appVersion.addEventListener('click', () => {
                if (el.updateBtn && !el.updateBtn.hidden) {
                    el.updateBtn.click();
                    return;
                }

                Bridge.send('update.check');
            });
        }

        if (el.updateBtn) {
            el.updateBtn.addEventListener('click', () => {
                el.updateBtn.disabled = true;
                el.updateBtn.textContent = 'Обновляем…';
                Bridge.send('update.apply');

                setTimeout(() => {
                    if (el.updateBtn && !el.updateBtn.hidden) {
                        el.updateBtn.disabled = false;
                        el.updateBtn.textContent = 'Обновить ещё раз';
                    }
                }, 6000);
            });
        }
    }

    function applyUpdateInfo(message) {
        if (!el.appVersion) {
            return;
        }

        const current = message.current || '1.0.0';
        const canUpdate = !!message.canUpdate && !!message.available;

        el.appVersion.textContent = 'v' + current;
        el.appVersion.classList.toggle('has-update', canUpdate);
        el.appVersion.title = canUpdate
            ? 'Доступна версия v' + message.available + ' — нажмите, чтобы обновить'
            : (message.reason || 'Проверить обновления');

        if (el.updateBtn) {
            el.updateBtn.hidden = !canUpdate;
            if (canUpdate) {
                el.updateBtn.disabled = false;
                el.updateBtn.textContent = 'Обновить до v' + message.available;
            }
        }
    }

    function bindBridge() {
        Bridge.on('config', (message) => {
            state.sources = message.sources || [];
            state.sections = message.sections || [];
            state.activeSectionId = message.defaultSectionId || (state.sections[0] ? state.sections[0].id : null);
            if (el.appVersion) {
                el.appVersion.textContent = 'v' + (message.version || '1.0.0');
                el.appVersion.title = 'Версия ' + (message.version || '1.0.0') + ' — проверить обновления';
            }

            renderSourceSelect();
            const restoredActive = restoreTabs();
            renderWindowTabs();
            renderTabs();
            reportOpenTitles();
            const hasWatchRoute = location.hash.indexOf('#/watch') === 0;
            applyRoute();

            if (!hasWatchRoute && restoredActive && restoredActive !== 'home') {
                const tab = state.tabs.find((entry) => entry.id === restoredActive);
                if (tab && tab.kind === 'title') {
                    activateTab(tab.id);
                }
            }
        });

        Bridge.on('update.info', (message) => applyUpdateInfo(message));
        Bridge.on('changelog', (message) => showChangelog(message));

        Bridge.on('catalog.start', (message) => {
            if (message.sectionId !== state.activeSectionId) {
                return;
            }

            const section = sec();
            if (!section) {
                return;
            }

            state.loading = true;
            state.loaded = false;
            section.items = [];
            section.byId = new Map();
            section.nextPage = 1;
            section.totalPages = Math.max(message.totalPages || 1, 1);
            section.hasMore = true;
            section.loadingMore = false;
            section.loaded = false;

            clearGrid();
            renderSkeletons();
            renderTabs();
            updateMeta();
            updateProgress();
        });

        Bridge.on('catalog.status', (message) => {
            if (message.sectionId !== state.activeSectionId || !message.busy) {
                return;
            }

            if (!state.statusShown && message.message) {
                state.statusShown = true;
                toast('info', message.message);
            }
        });

        Bridge.on('catalog.page', (message) => {
            if (message.sectionId !== state.activeSectionId) {
                return;
            }

            const section = sec();
            if (!section) {
                return;
            }

            section.loadingMore = false;
            section.loaded = true;
            section.totalPages = Math.max(message.totalPages || 1, 1);
            section.hasMore = !!message.hasMore;
            section.nextPage = (message.page || 0) + 1;

            removeSkeletons();
            addItems(message.items || []);

            state.loaded = true;
            state.loading = false;
            updateProgress();
            updateMeta();

            if (filtersActive() && state.mode === 'catalog') {
                state.filters.page = message.page || 0;
                state.filters.total = section.totalPages;
                matchFilterItems(message.items || []);
                updateProgress();
                updateMeta();
                renderGrid();

                if (section.hasMore) {
                    requestNextCatalogPage();
                } else {
                    maybeFinishFilterLoad();
                }

                return;
            }

            if (state.pendingScroll !== null) {
                el.catalogView.scrollTop = state.pendingScroll;
                state.pendingScroll = null;
            }

            maybeLoadMore();
        });

        Bridge.on('catalog.error', (message) => {
            state.loading = false;
            state.loaded = true;

            const section = sec();
            if (section) {
                section.loadingMore = false;
            }

            el.refresh.classList.remove('is-busy');
            removeSkeletons();
            updateProgress();
            updateMeta();
            toast('error', 'Не удалось загрузить каталог: ' + (message.message || 'неизвестная ошибка'));
            el.emptyText.textContent = message.message || 'Проверьте подключение к интернету и попробуйте снова.';
        });

        Bridge.on('catalog.search.results', (message) => {
            if (message.extra) {
                if (state.mode !== 'search' || state.search.extras.indexOf(message.query) < 0) {
                    return;
                }

                const variants = [state.search.query]
                    .concat(state.search.titles || [])
                    .map(normalize)
                    .filter(Boolean);

                (message.items || []).forEach((item) => {
                    const title = normalize(item.title);
                    const relevant = variants.some((value) =>
                        value === title ||
                        (value.length >= 3 && title.indexOf(value) >= 0) ||
                        (title.length >= 3 && value.indexOf(title) >= 0));

                    if (!relevant) {
                        return;
                    }

                    const existing = state.search.extraItems.find((entry) => entry.id === item.id) ||
                        state.search.mainItems.find((entry) => entry.id === item.id) ||
                        state.search.items.find((entry) => entry.id === item.id);

                    if (existing) {
                        mergeSearchSources(existing, item);
                    } else {
                        state.search.extraItems.push(item);
                    }
                });

                rebuildSearchItems();
                renderGrid();
                updateMeta();
                return;
            }

            if (state.mode !== 'search' || message.query !== state.query) {
                return;
            }

            state.search.mainItems = message.items || [];
            state.search.loading = false;
            state.search.visible = 60;
            removeSkeletons();
            rebuildSearchItems();
            renderGrid();
            updateMeta();
            maybeLoadMore();
        });

        Bridge.on('catalog.search.error', (message) => {
            if (message.extra) {
                return;
            }

            if (message.query !== state.query) {
                return;
            }

            state.search.loading = false;
            toast('error', 'Поиск не удался: ' + (message.message || 'неизвестная ошибка'));
            exitSearch();
            renderGrid();
            updateMeta();
        });

        Bridge.on('catalog.find.result', (message) => {
            const waiter = seasonFindWaiters.get(message.request);
            if (!waiter) {
                return;
            }

            seasonFindWaiters.delete(message.request);
            clearTimeout(waiter.timer);
            waiter.resolve(message.items || []);
        });

        Bridge.on('toast', (message) => toast(message.kind, message.message));

        Bridge.on('app.link', (message) => {
            const link = message.token || message.url || '';
            if (!openSharedLink(link)) {
                toast('error', 'Ссылка не распознана');
            }
        });
        Bridge.on('player.info', (message) => {
            state.playerTitle = message.title || '';
            const tab = activeTab();
            if (tab && tab.kind === 'title' && message.title) {
                tab.title = message.title;
                document.title = message.title + ' — AnimeAgg';
                renderWindowTabs();
                saveTabs();
            }
            PlayerView.handleInfo(message);
            loadSeasonLinks(message).catch(() => {});
            loadChronology(message).catch(() => {});
        });
        Bridge.on('player.sources', (message) => PlayerView.handleSources(message));
        Bridge.on('player.error', (message) => PlayerView.handleError(message));
        Bridge.on('media.progress', (message) => PlayerView.handleMediaProgress(message));
        Bridge.on('media.ready', (message) => PlayerView.handleMediaReady(message));
        Bridge.on('media.absent', (message) => PlayerView.handleMediaAbsent(message));
        Bridge.on('media.lookup.result', (message) => PlayerView.handleMediaLookup(message));
        Bridge.on('media.error', (message) => PlayerView.handleMediaError(message));

        Bridge.on('window.state', (message) => {
            const maximized = !!message.maximized;
            el.winMaxBtn.innerHTML = maximized ? ICON_RESTORE : ICON_MAXIMIZE;
            el.winMaxBtn.title = maximized ? 'Восстановить' : 'Развернуть';
            el.winMaxBtn.setAttribute('aria-label', el.winMaxBtn.title);

            if (window.PlayerView && typeof window.PlayerView.syncFullscreen === 'function') {
                window.PlayerView.syncFullscreen(!!message.fullscreen);
            }
        });
    }

    /* ------------------------- Публичный API для плеера ------------------------- */

    window.AppShiki = Shiki;
    Shiki.infoHtml = cardShikiMarkup;
    window.AppOpenLink = openSharedLink;
    window.AppPartyOpen = openPartyTitle;
    window.AppPartyAllowedSource = partyAllowedSource;

    window.AppBookmarks = {
        has(id) {
            return Bookmarks.has(id);
        },
        normalize: normalize,
        toggle(entry) {
            if (!entry || !entry.id) {
                return false;
            }

            const active = Bookmarks.has(entry.id);
            if (active) {
                Bookmarks.remove(entry.id);
            } else {
                Bookmarks.add(entry);
            }

            renderTabs();
            updateBookmarkButtons();

            if (state.mode === 'bookmarks') {
                renderGrid();
                updateMeta();
            }

            return !active;
        },
        seen(id, count) {
            // Базовая отметка обновляется в watched(), когда пользователь досматривает
            // последнюю доступную серию.
        },
        watched(id, episode) {
            if (!id || !episode) {
                return;
            }

            const entry = Bookmarks.get(id);
            if (!entry) {
                return;
            }

            // Запоминаем последнюю просмотренную серию: достигли новой — плашка снимается.
            if ((Number(entry.watched) || 0) >= episode) {
                return;
            }

            Bookmarks.update(id, { watched: episode });
        }
    };

    /* ------------------------- Старт ------------------------- */

    function boot() {
        el.toasts = document.getElementById('toasts');
        el.changelogModal = document.getElementById('changelogModal');
        el.changelogTitle = document.getElementById('changelogTitle');
        el.changelogBody = document.getElementById('changelogBody');
        el.changelogOk = document.getElementById('changelogOk');
        el.changelogClose = document.getElementById('changelogClose');

        if (el.changelogOk) {
            el.changelogOk.addEventListener('click', closeChangelog);
        }

        if (el.changelogClose) {
            el.changelogClose.addEventListener('click', closeChangelog);
        }

        if (el.changelogModal) {
            el.changelogModal.addEventListener('click', (event) => {
                if (event.target === el.changelogModal) {
                    closeChangelog();
                }
            });
        }

        document.addEventListener('keydown', (event) => {
            if (el.changelogModal && !el.changelogModal.hidden && event.key === 'Escape') {
                closeChangelog();
            }
        });
        el.grid = document.getElementById('grid');
        el.empty = document.getElementById('empty');
        el.emptyText = document.getElementById('emptyText');
        el.emptyRetry = document.getElementById('emptyRetry');
        el.meta = document.getElementById('catalogMeta');
        el.progress = document.getElementById('progress');
        el.progressBar = document.getElementById('progressBar');
        el.search = document.getElementById('search');
        el.searchClear = document.getElementById('searchClear');
        el.searchWrap = document.getElementById('searchWrap');
        el.tabs = document.getElementById('tabs');
        el.windowTabs = document.getElementById('windowTabs');
        el.filtersRow = document.getElementById('filtersRow');
        el.filtersInner = document.getElementById('filtersInner');
        el.sourceSelect = document.getElementById('sourceSelect');
        el.refresh = document.getElementById('refresh');
        el.brandBtn = document.getElementById('brandBtn');
        el.catalogView = document.getElementById('catalogView');
        el.playerView = document.getElementById('playerView');
        el.chrono = document.getElementById('playerChrono');
        el.chronoRail = document.getElementById('chronoRail');
        el.chronoCount = document.getElementById('chronoCount');
        el.topbar = document.getElementById('topbar');
        el.winMinBtn = document.getElementById('winMinBtn');
        el.winMaxBtn = document.getElementById('winMaxBtn');
        el.winCloseBtn = document.getElementById('winCloseBtn');
        el.appVersion = document.getElementById('appVersion');
        el.updateBtn = document.getElementById('updateBtn');

        PlayerView.init({
            onBack: () => {
                if (location.hash !== '#/' && location.hash !== '') {
                    navigate('#/');
                } else {
                    activateTab('home');
                }
            },
            onSourceChange: (sourceId, url) => {
                state.failedSources = Object.create(null);
                state.fallbackPending = false;
                const tab = activeTab();
                if (tab && tab.kind === 'title') {
                    tab.request = Object.assign({}, tab.request, { sourceId: sourceId, detailUrl: url });
                    playerRequest = null;
                    activateTab(tab.id);
                    return;
                }

                navigate(watchHash(sourceId, url));
            },
            onSeasonSwitch: (sourceId, url) => {
                openSeasonInCurrentTab(sourceId, url);
            },
            onSourceReady: (sourceId, url) => rememberGoodSource(sourceId, url),
            onSourceFailed: (sourceId, message) => handleSourceFailed(sourceId, message),
            onRetrySource: () => {
                const tab = activeTab();
                if (tab && tab.kind === 'title') {
                    playerRequest = null;
                    activateTab(tab.id);
                }
            },
            onSwitchSource: () => switchToNextSource()
        });

        bindUi();
        bindBridge();
        renderSkeletons();
        renderWindowTabs();

        window.addEventListener('beforeunload', saveTabs);
        window.addEventListener('pagehide', saveTabs);

        // Метаданные Shikimori подъехали — обновляем плитки.
        Shiki.onChange(() => {
            if (state.view === 'catalog') {
                renderGrid();
                updateMeta();
                updateProgress();
            }

            if (chronologyRequest) {
                clearTimeout(chronologyRetryTimer);
                const request = chronologyRequest;
                chronologyRetryTimer = setTimeout(() => {
                    if (chronologyRequest === request) {
                        loadChronology(request, true).catch(() => {});
                    }
                }, 400);
            }
        });

        // Маршрут применяем после получения конфигурации источников.
        Bridge.send('ready');
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot);
    } else {
        boot();
    }
})();
