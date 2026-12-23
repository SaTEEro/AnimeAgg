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
    const BOOKMARK_SECTION = '__bookmarks';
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
        search: { items: [], mainItems: [], extraItems: [], loading: false, query: '', visible: 60, extras: [] },
        currentItem: null,
        currentSourceId: null,
        lastGoodSource: null,
        pendingScroll: null,
        statusShown: false,
        filters: {
            open: false,
            kind: '',
            status: '',
            rating: '',
            year: '',
            score: 0,
            genres: []
        }
    };

    const el = {};
    const cardNodes = new Map();
    const rotatingCards = new Set();
    const COVER_SWAP_MS = 3500;
    let coverTimer = 0;
    let searchTimer = 0;

    /* ------------------------- Утилиты ------------------------- */

    function normalize(text) {
        return String(text || '')
            .toLowerCase()
            .replace(/ё/g, 'е')
            .replace(/[^a-zа-я0-9]+/gi, ' ')
            .trim();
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
    const SHIKI_KEY = 'animeagg.shiki.v4';
    const SHIKI_DESC_KEY = 'animeagg.shiki.desc.v1';
    const SHIKI_PAGE_KEY = 'animeagg.shiki.pages.v1';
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
        let busy = false;
        let genresPromise = null;
        let lastCall = 0;
        let notifyTimer = 0;
        let onChange = null;
        let pages = {};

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

        function saveMap() {
            try {
                localStorage.setItem(SHIKI_KEY, JSON.stringify(map));
            } catch (error) {
                /* noop */
            }
        }

        function savePages() {
            try {
                localStorage.setItem(SHIKI_PAGE_KEY, JSON.stringify(pages));
            } catch (error) {
                /* noop */
            }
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

        function pickTitle(list, normalized) {
            let best = null;
            let bestScore = 0;

            list.forEach((anime) => {
                const variants = [anime.russian, anime.name, anime.english, anime.japanese]
                    .concat(anime.synonyms || [])
                    .filter(Boolean);

                variants.forEach((variant) => {
                    const score = similarity(normalized, normalize(variant));
                    if (score > bestScore) {
                        bestScore = score;
                        best = anime;
                    }
                });
            });

            return bestScore >= 0.86 ? best : null;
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

            return {
                id: detail.id,
                name: detail.name || '',
                russian: detail.russian || '',
                kind: detail.kind || '',
                status: detail.status || '',
                episodes: Number(detail.episodes) || 0,
                episodesAired: Number(detail.episodes_aired) || 0,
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

        async function resolve(title) {
            const normalized = normalize(title);
            if (!normalized) {
                return null;
            }

            const list = await getJson(SHIKI_API + '/animes?search=' +
                encodeURIComponent(title) + '&limit=6');

            if (!Array.isArray(list) || list.length === 0) {
                return null;
            }

            const match = pickTitle(list, normalized);
            if (!match) {
                return null;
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
            saveMap();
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
            if (busy) {
                return;
            }

            busy = true;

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
                        saveMap();
                    } catch (error) {
                        // Сеть или лимит — попробуем в следующий раз.
                        delete pending[key];
                        continue;
                    }

                    delete pending[key];
                    notify();
                }
            } finally {
                busy = false;
            }
        }

        function ensureTitles(titles) {
            const now = Date.now();

            (titles || []).forEach((title) => {
                const key = normalize(title);
                if (!key || pending[key]) {
                    return;
                }

                const known = map[key];
                if (known && now - (known.at || 0) < SHIKI_TTL) {
                    return;
                }

                pending[key] = true;
                queue.push(title);
            });

            if (queue.length > 0) {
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
                        title: link.anime.russian || link.anime.name,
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
            onChange(callback) {
                onChange = callback;
            },

            get(title) {
                return entryFor(title);
            },

            /// Ставит в очередь тайтлы без метаданных (и устаревшие старше недели).
            ensure(titles) {
                ensureTitles(titles);
            },

            genres(callback) {
                ensureGenres().then((list) => callback(list || []));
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

                Promise.all([byCharacters(), byStudios(), byPeople()])
                    .then(() => callback(titles.slice(0, 8)))
                    .catch(() => callback(titles.slice(0, 8)));
            },

            loadPage(title, callback) {
                loadPageData(title, callback);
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

    function findSectionItem(id) {
        let found = null;
        state.data.forEach((section) => {
            if (!found && section.byId.has(id)) {
                found = section.byId.get(id);
            }
        });

        return found;
    }

    // Плашка «Новинка» живёт 2 дня с момента выхода новой серии.
    const NEW_BADGE_TTL = 2 * 24 * 60 * 60 * 1000;

    /// Отслеживает последнее известное число серий по каждому тайтлу.
    /// Плашка появляется, когда серий стало больше, и снимается через 2 дня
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

        return {
            /// Возвращает { at } для «Новинки» или null, если плашки нет.
            observe(item) {
                if (!item || !item.id) {
                    return null;
                }

                const episode = episodeOf(item);
                if (episode <= 0) {
                    return null;
                }

                const now = Date.now();
                const known = map[item.id];

                if (!known) {
                    map[item.id] = { ep: episode, at: 0 };
                    save();
                } else if (episode > known.ep) {
                    // Вышла новая серия — запоминаем момент появления.
                    map[item.id] = { ep: episode, at: now };
                    save();
                }

                const entry = map[item.id];
                if (!entry || !entry.at || now - entry.at >= NEW_BADGE_TTL) {
                    return null;
                }

                // Просмотрел последнюю серию — плашку снимаем.
                const bookmark = Bookmarks.get(item.id);
                if (bookmark && (Number(bookmark.watched) || 0) >= entry.ep) {
                    return null;
                }

                return { at: entry.at };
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
        renderTabs();
        renderGrid();
        updateMeta();
    }

    function toggleFilters() {
        state.filters.open = !state.filters.open;
        el.filtersRow.classList.toggle('is-open', state.filters.open);

        if (state.filters.open) {
            renderFilters();
            Shiki.genres((list) => {
                genreOptions = list;
                renderFilters();
            });
            Shiki.ensure((state.mode === 'search' ? state.search.items : (sec() ? sec().items : []))
                .map((item) => item.title));
        }

        renderTabs();
        renderGrid();
    }

    function resetFilters() {
        state.filters.kind = '';
        state.filters.status = '';
        state.filters.rating = '';
        state.filters.year = '';
        state.filters.score = 0;
        state.filters.genres = [];
        renderFilters();
        applyFilters();
    }

    /* ------------------------- Каталог ------------------------- */

    function getFiltered() {
        const sourceOk = (item) => state.activeSource === 'all' ||
            item.sources.some((source) => source.sourceId === state.activeSource);
        const accept = (item) => sourceOk(item) && matchesFilters(item);

        if (state.mode === 'search') {
            return state.search.items
                .slice(0, Math.max(60, state.search.visible))
                .filter(accept);
        }

        if (state.mode === 'bookmarks') {
            return bookmarkItems().filter(accept);
        }

        const section = sec();
        if (!section) {
            return [];
        }

        const query = normalize(state.query);

        return section.items.filter((item) => {
            if (!accept(item)) {
                return false;
            }

            if (!query) {
                return true;
            }

            if (normalize(item.title).indexOf(query) >= 0) {
                return true;
            }

            return item.sources.some((source) =>
                normalize(source.sourceName).indexOf(query) >= 0 || normalize(source.episode).indexOf(query) >= 0);
        });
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

    function cardShikiMarkup(meta) {
        const kind = SHIKI_KINDS[meta.kind] || '';
        const status = SHIKI_STATUSES[meta.status] || '';
        const rating = SHIKI_RATINGS[meta.rating] || '';
        const dates = [meta.airedOn, meta.releasedOn].map(shortDate).filter(Boolean);
        const dateText = dates.length === 2
            ? 'с ' + dates[0] + ' по ' + dates[1]
            : (dates[0] || '');
        const genres = (meta.genres || []);
        const themes = (meta.themes || []);

        const episodes = meta.episodesAired > 0 && meta.episodes > 0 && meta.episodesAired < meta.episodes
            ? meta.episodesAired + ' / ' + meta.episodes
            : (meta.episodes > 0 ? String(meta.episodes) : (meta.episodesAired > 0 ? String(meta.episodesAired) : ''));
        const nextEpisode = meta.status === 'ongoing' ? shortDateTime(meta.nextEpisodeAt) : '';

        const row = (label, value) => value
            ? '<div class="card__shiki-row"><span class="shiki-label">' + label + ':</span> ' + value + '</div>'
            : '';

        return '<div class="card__shiki">' +
            row('Тип', kind ? escapeHtml(kind) : '') +
            row('Эпизоды', episodes) +
            row('Следующий эпизод', escapeHtml(nextEpisode)) +
            row('Длительность эпизода', meta.duration > 0 ? meta.duration + ' мин.' : '') +
            row('Статус', (status
                ? '<span class="shiki-status shiki-status--' + escapeHtml(meta.status) + '">' +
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
        const primary = filtered || item.sources[0] || {};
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

        const badges = [];
        if (item.status && !announcement) {
            badges.push('<span class="card__badge card__badge--status" data-status="' + escapeHtml(item.status) + '">' +
                escapeHtml(item.status) + '</span>');
        }

        if (item.episode) {
            badges.push('<span class="card__badge card__badge--ep">' + escapeHtml(item.episode) + '</span>');
        }

        if (item.sources.length > 1) {
            badges.push('<span class="card__dupes" title="Найдено в ' + item.sources.length + ' ' +
                pluralize(item.sources.length, 'источнике', 'источниках', 'источниках') + '">' +
                item.sources.length + '</span>');
        }

        const sources = item.sources.map((source) => {
            const title = source.sourceName + (source.episode ? ' · ' + source.episode : '');
            return '<button class="src" type="button" data-action="open" data-source="' + escapeHtml(source.sourceId) +
                '" data-url="' + escapeHtml(source.url) + '" title="' + escapeHtml(title) + '">' +
                '<span class="src__dot"></span>' +
                '<span class="src__name">' + escapeHtml(source.sourceName) + '</span>' +
                '<span class="src__pos">#' + Number(source.position || 0) + '</span>' +
                '</button>';
        }).join('');

        const meta = [item.year, item.season, item.sources.length > 1 ? item.sources.length + ' ' +
        pluralize(item.sources.length, 'источник', 'источника', 'источников') : '']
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
            (shiki ? cardShikiMarkup(shiki) : '') +
            '<div class="card__sources">' + sources + '</div>' +
            '</div>';
    }

    function renderGrid() {
        const filtered = getFiltered();
        const wanted = new Set(filtered.map((item) => item.id));

        // Подтягиваем метаданные Shikimori для тех, кого ещё нет в кэше.
        Shiki.ensure(filtered.map((item) => item.title));

        cardNodes.forEach((node, id) => {
            if (!wanted.has(id)) {
                node.remove();
                cardNodes.delete(id);
            }
        });

        filtered.forEach((item, index) => {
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
    }

    function clearGrid() {
        cardNodes.forEach((node) => node.remove());
        cardNodes.clear();
        el.grid.innerHTML = '';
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

        const sections = state.sections.map((section) => {
            const data = state.data.get(section.id);
            const count = data && data.items.length > 0
                ? '<span class="tab__count">' + data.items.length + '</span>'
                : '';

            return '<button class="tab' + (section.id === state.activeSectionId && state.mode !== 'bookmarks' ? ' is-active' : '') +
                '" type="button" role="tab" aria-selected="' + (section.id === state.activeSectionId) +
                '" data-section="' + escapeHtml(section.id) + '">' +
                escapeHtml(section.name) + count + '</button>';
        }).join('');

        const bookmarkCount = Bookmarks.all().length;
        const filtersTab = '<button class="tab tab--filters' +
            (state.filters.open ? ' is-active' : '') +
            '" type="button" data-action="filters" aria-expanded="' + (state.filters.open ? 'true' : 'false') +
            '" title="Подобрать по параметрам Shikimori">' +
            ICON_TAB_FILTERS + 'Подобрать' +
            (filtersActive() ? '<span class="tab__count">' + activeFilterCount() + '</span>' : '') +
            '</button>';

        const bookmarksTab = '<button class="tab tab--bookmarks' +
            (state.mode === 'bookmarks' ? ' is-active' : '') +
            '" type="button" role="tab" aria-selected="' + (state.mode === 'bookmarks') +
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
            el.meta.textContent = 'Закладки: ' + list.length + ' ' +
                pluralize(list.length, 'тайтл', 'тайтла', 'тайтлов');
        } else if (state.mode === 'search') {
            const total = state.search.items.length;
            const shown = filtered.length;

            if (state.search.loading) {
                el.meta.textContent = 'Ищем «' + state.query + '» на сайтах…';
            } else {
                el.meta.textContent = 'Поиск «' + state.query + '»: ' +
                    (shown === total ? total : shown + ' из ' + total) + ' ' +
                    pluralize(total, 'результат', 'результата', 'результатов');
            }
        } else if (!section || (state.loading && items.length === 0)) {
            el.meta.textContent = 'Загрузка каталога…';
        } else if (filtersActive()) {
            el.meta.textContent = 'Подобрано ' + filtered.length + ' из ' + items.length + ' ' +
                pluralize(items.length, 'тайтла', 'тайтлов', 'тайтлов');
        } else if (state.query) {
            el.meta.textContent = 'Найдено ' + filtered.length + ' из ' + items.length + ' ' +
                pluralize(items.length, 'тайтла', 'тайтлов', 'тайтлов');
        } else {
            const page = Math.max(1, Math.min(section.nextPage - 1, section.totalPages));
            el.meta.textContent = items.length + ' ' + pluralize(items.length, 'тайтл', 'тайтла', 'тайтлов') +
                ' · стр. ' + page + ' из ' + Math.max(section.totalPages, 1);
        }

        el.empty.hidden = !(state.loaded && filtered.length === 0 && !state.search.loading);

        if (!el.empty.hidden && state.mode === 'bookmarks') {
            el.emptyText.textContent = 'Добавляйте тайтлы в закладки кнопкой на карточке или в плеере.';
        } else if (!el.empty.hidden && filtersActive()) {
            el.emptyText.textContent = 'Под эти фильтры ничего не подошло — попробуйте их изменить.';
        }

        el.emptyRetry.hidden = state.mode === 'bookmarks' || filtersActive();
    }

    function updateProgress() {
        const section = sec();
        const ratio = section && section.totalPages > 0
            ? Math.min(1, Math.max(0, section.nextPage - 1) / section.totalPages)
            : 0;

        el.progressBar.style.width = String(Math.round(ratio * 100)) + '%';
        el.progress.hidden = state.mode === 'bookmarks' || !state.loading || ratio >= 1;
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

        renderGrid();
        renderTabs();
        updateMeta();
    }

    function maybeLoadMore() {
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

        location.hash = hash;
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

        state.data.forEach((section) => {
            if (found) {
                return;
            }

            found = section.items.find((item) => item.sources.some((source) => source.url === url)) || null;
        });

        return found;
    }

    function applyRoute() {
        const hash = location.hash || '#/';
        const queryIndex = hash.indexOf('?');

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

    function showPlayer(sourceId, url) {
        const item = findItem(url);
        state.view = 'player';
        state.currentItem = item;
        state.currentSourceId = sourceId;

        el.catalogView.hidden = true;
        el.playerView.hidden = false;
        document.body.classList.add('is-player');
        document.title = (item ? item.title : 'Плеер') + ' — AnimeAgg';

        const sourceName = (state.sources.find((entry) => entry.id === sourceId) || {}).name || sourceId;
        const sources = item && item.sources.length > 0
            ? item.sources
            : [{ sourceId: sourceId, sourceName: sourceName, url: url }];

        PlayerView.open({
            item: item,
            sourceId: sourceId,
            detailUrl: url,
            sources: sources
        });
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

    // Источник не смог открыться — возвращаемся на предыдущий рабочий.
    function handleSourceFailed(sourceId, message) {
        const good = state.lastGoodSource;
        const itemId = state.currentItem ? state.currentItem.id : '';
        const reason = (message || 'источник недоступен').trim();

        if (!good || !itemId || good.id === sourceId || good.itemId !== itemId || state.currentSourceId !== sourceId) {
            return;
        }

        toast('error', sourceTitle(sourceId) + ': ' + reason + ' Возвращаемся на ' + sourceTitle(good.id) + '.');
        navigate(watchHash(good.id, good.url));
    }

    function showCatalog() {
        if (state.view === 'player') {
            PlayerView.reset();
            Bridge.send('player.close');
        }

        state.view = 'catalog';
        el.playerView.hidden = true;
        el.catalogView.hidden = false;
        document.body.classList.remove('is-player');
        document.body.classList.remove('is-embed');
        document.title = 'AnimeAgg';
    }

    function enterBookmarks() {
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

        if (sectionId === BOOKMARK_SECTION) {
            enterBookmarks();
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

        // Если нашлись тайтлы по герою/студии/автору — отбрасываем случайные
        // результаты источников, не относящиеся к запросу.
        const main = state.search.extras.length > 0
            ? state.search.mainItems.filter((item) => matches(item.title))
            : state.search.mainItems;

        const seen = new Set();
        state.search.items = [];

        main.concat(state.search.extraItems).forEach((item) => {
            if (!seen.has(item.id)) {
                seen.add(item.id);
                state.search.items.push(item);
            }
        });
    }

    function runSearch(query) {
        state.mode = 'search';
        document.body.classList.remove('is-bookmarks');
        state.search.items = [];
        state.search.mainItems = [];
        state.search.extraItems = [];
        state.search.loading = true;
        state.search.query = query;
        state.search.visible = 60;
        state.search.extras = [];
        state.loaded = true;

        clearGrid();
        removeSkeletons();
        renderSkeletons(6);
        updateMeta();
        Bridge.send('catalog.search', { query: query });

        // Если запрос — имя героя, Shikimori подскажет тайтлы с этим персонажем.
        if (window.AppShiki) {
            window.AppShiki.characters(query, (titles) => {
                if (state.mode !== 'search' || state.search.query !== query) {
                    return;
                }

                titles
                    .filter((title) => normalize(title) !== normalize(query))
                    .slice(0, 5)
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
        el.search.value = '';
        el.searchClear.hidden = true;
        state.query = '';
        exitSearch();
    }

    /* ------------------------- События UI ------------------------- */

    function bindUi() {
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

            const target = event.target.closest('[data-action="open"]');
            if (!target || !el.grid.contains(target)) {
                return;
            }

            const url = target.getAttribute('data-url');
            const sourceId = target.getAttribute('data-source') || 'animevost';
            if (url) {
                navigate(watchHash(sourceId, url));
            }
        });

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

        el.sourceSelect.addEventListener('change', () => {
            state.activeSource = el.sourceSelect.value || 'all';
            renderGrid();
            updateMeta();
        });

        el.catalogView.addEventListener('scroll', maybeLoadMore, { passive: true });

        el.search.addEventListener('input', () => {
            clearTimeout(searchTimer);
            const query = el.search.value.trim();
            el.searchClear.hidden = !el.search.value;

            if (query.length < 2) {
                clearTimeout(searchTimer);
                state.query = query;
                exitSearch();
                renderGrid();
                updateMeta();
                return;
            }

            state.query = query;
            searchTimer = setTimeout(() => runSearch(query), 450);
        });

        el.search.addEventListener('keydown', (event) => {
            if (event.key === 'Escape') {
                clearSearchInput();
                renderGrid();
                updateMeta();
            }
        });

        el.searchClear.addEventListener('click', () => {
            clearSearchInput();
            renderGrid();
            updateMeta();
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
            renderTabs();
            applyRoute();
        });

        Bridge.on('update.info', (message) => applyUpdateInfo(message));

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

                const wanted = normalize(message.query);
                const known = new Set(state.search.extraItems.map((item) => item.id));
                (message.items || []).forEach((item) => {
                    const title = normalize(item.title);
                    const relevant = title === wanted || title.indexOf(wanted) >= 0 || wanted.indexOf(title) >= 0;
                    if (relevant && !known.has(item.id)) {
                        known.add(item.id);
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

        Bridge.on('toast', (message) => toast(message.kind, message.message));

        Bridge.on('player.info', (message) => PlayerView.handleInfo(message));
        Bridge.on('player.sources', (message) => PlayerView.handleSources(message));
        Bridge.on('player.error', (message) => PlayerView.handleError(message));
        Bridge.on('media.progress', (message) => PlayerView.handleMediaProgress(message));
        Bridge.on('media.ready', (message) => PlayerView.handleMediaReady(message));
        Bridge.on('media.error', (message) => PlayerView.handleMediaError(message));

        Bridge.on('window.state', (message) => {
            const maximized = !!message.maximized;
            el.winMaxBtn.innerHTML = maximized ? ICON_RESTORE : ICON_MAXIMIZE;
            el.winMaxBtn.title = maximized ? 'Восстановить' : 'Развернуть';
            el.winMaxBtn.setAttribute('aria-label', el.winMaxBtn.title);
        });
    }

    /* ------------------------- Публичный API для плеера ------------------------- */

    window.AppShiki = Shiki;
    Shiki.infoHtml = cardShikiMarkup;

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
        el.filtersRow = document.getElementById('filtersRow');
        el.filtersInner = document.getElementById('filtersInner');
        el.sourceSelect = document.getElementById('sourceSelect');
        el.refresh = document.getElementById('refresh');
        el.brandBtn = document.getElementById('brandBtn');
        el.catalogView = document.getElementById('catalogView');
        el.playerView = document.getElementById('playerView');
        el.topbar = document.getElementById('topbar');
        el.winMinBtn = document.getElementById('winMinBtn');
        el.winMaxBtn = document.getElementById('winMaxBtn');
        el.winCloseBtn = document.getElementById('winCloseBtn');
        el.appVersion = document.getElementById('appVersion');
        el.updateBtn = document.getElementById('updateBtn');

        PlayerView.init({
            onBack: () => navigate('#/'),
            onSourceChange: (sourceId, url) => navigate(watchHash(sourceId, url)),
            onSourceReady: (sourceId, url) => rememberGoodSource(sourceId, url),
            onSourceFailed: (sourceId, message) => handleSourceFailed(sourceId, message)
        });

        bindUi();
        bindBridge();
        renderSkeletons();

        // Метаданные Shikimori подъехали — обновляем плитки.
        Shiki.onChange(() => {
            if (state.view === 'catalog') {
                renderGrid();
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
