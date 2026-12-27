/* =========================================================
   Транспорт между SPA и хостом (WebView2).
   В обычном браузере работает демо-режим (Mock), чтобы можно
   было смотреть вёрстку без запуска приложения.
   ========================================================= */

(function () {
    'use strict';

    const hasNative = !!(window.chrome && window.chrome.webview && typeof window.chrome.webview.postMessage === 'function');
    const handlers = new Map();
    let mock = null;

    function dispatch(message) {
        if (!message || !message.type) {
            return;
        }

        const set = handlers.get(message.type);
        if (set) {
            set.forEach((fn) => {
                try {
                    fn(message);
                } catch (error) {
                    console.error('[bridge] handler failed:', message.type, error);
                }
            });
        }

        const all = handlers.get('*');
        if (all) {
            all.forEach((fn) => {
                try {
                    fn(message);
                } catch (error) {
                    console.error('[bridge] * handler failed:', error);
                }
            });
        }
    }

    const Bridge = {
        native: hasNative,

        on(type, handler) {
            if (!handlers.has(type)) {
                handlers.set(type, new Set());
            }

            handlers.get(type).add(handler);
            return () => handlers.get(type).delete(handler);
        },

        send(type, payload) {
            const message = Object.assign({ type }, payload || {});

            if (hasNative) {
                window.chrome.webview.postMessage(message);
                return;
            }

            if (!mock) {
                mock = createMock();
            }

            mock.handle(message);
        }
    };

    if (hasNative) {
        window.chrome.webview.addEventListener('message', (event) => dispatch(event.data));
    }

    /* ------------------------- Демо-режим ------------------------- */

    function createMock() {
        const titles = [
            ['Во всеоружии: Сила артефактов', 'Онгоинг', '12 серия'],
            ['Противостояние святого', 'Завершён', '172 серия'],
            ['Чёрный клевер 2', 'Онгоинг', '7 серия'],
            ['Извивающийся дракон', 'Онгоинг', '3 серия'],
            ['Свадьба светлячков', 'Онгоинг', '9 серия'],
            ['Монолог фармацевта 3', 'Онгоинг', '21 серия'],
            ['Стать королём за сто дней', 'Завершён', '24 серия'],
            ['Я ведьма, которую возлюбленный попросил создать любовное зелье', 'Онгоинг', '5 серия'],
            ['Перерождение в аристократа со способностью анализа 3', 'Онгоинг', '11 серия'],
            ['За гранью времени', 'Завершён', '13 серия'],
            ['Даже у студсовета есть косяки!', 'Завершён', '1 серия'],
            ['В поисках зомби', 'Онгоинг', '11 серия']
        ];

        const sections = [
            { id: 'series', name: 'Сериалы' },
            { id: 'ongoing', name: 'Онгоинги' },
            { id: 'films', name: 'Полнометражные' }
        ];

        const palette = [
            ['#7c3aed', '#ec4899'],
            ['#0ea5e9', '#22d3ee'],
            ['#f59e0b', '#ef4444'],
            ['#10b981', '#84cc16'],
            ['#6366f1', '#a855f7'],
            ['#f43f5e', '#fb923c']
        ];

        function cover(index, title) {
            const colors = palette[index % palette.length];
            const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="600">
                <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
                    <stop offset="0" stop-color="${colors[0]}"/><stop offset="1" stop-color="${colors[1]}"/>
                </linearGradient></defs>
                <rect width="400" height="600" fill="url(#g)"/>
                <circle cx="330" cy="90" r="140" fill="rgba(255,255,255,.13)"/>
                <circle cx="70" cy="520" r="180" fill="rgba(0,0,0,.18)"/>
                <text x="30" y="330" font-family="Segoe UI, sans-serif" font-size="30" font-weight="700" fill="#fff">
                    ${escapeXml(title.slice(0, 18))}
                </text>
                <text x="30" y="368" font-family="Segoe UI, sans-serif" font-size="22" fill="rgba(255,255,255,.75)">
                    ${escapeXml(title.slice(18, 38))}
                </text>
            </svg>`;

            return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
        }

        const items = titles.map((entry, index) => ({
            id: 'demo-' + index,
            title: entry[0],
            coverUrl: cover(index, entry[0]),
            status: entry[1],
            episode: entry[2],
            year: '2026',
            season: '1 сезон',
            sources: [
                {
                    sourceId: 'animevost',
                    sourceName: 'AnimeVost',
                    url: 'https://animevost.lol/demo-' + index + '.html',
                    position: index + 1,
                    episode: entry[2],
                    status: entry[1],
                    year: '2026',
                    season: '1 сезон'
                }
            ]
        }));

        items[3].sources.push({
            sourceId: 'animevost-mirror',
            sourceName: 'AnimeVost Mirror',
            url: 'https://example.org/demo-3.html',
            position: 41,
            episode: '3 серия',
            status: 'Онгоинг',
            year: '2026',
            season: '1 сезон'
        });

        items[5].sources.push({
            sourceId: 'dreamerscast',
            sourceName: 'DreamersCast',
            url: 'https://dreamerscast.com/home/release/604-demo',
            position: 12,
            episode: '5 серия',
            status: 'Онгоинг',
            year: '2026',
            season: '1 сезон'
        });

        const pageSize = 6;
        const totalPages = Math.ceil(items.length / pageSize);
        let timers = [];
        let activeSection = 'series';
        let currentPage = 0;

        function later(fn, delay) {
            timers.push(setTimeout(fn, delay));
        }

        function slicePage(page) {
            return items.slice((page - 1) * pageSize, page * pageSize);
        }

        function startSection(sectionId, force) {
            timers.forEach(clearTimeout);
            timers = [];
            activeSection = sectionId || 'series';
            currentPage = 0;

            later(() => dispatch({
                type: 'catalog.start',
                sectionId: activeSection,
                fromCache: false,
                totalPages
            }), 60);

            later(() => {
                currentPage = 1;
                dispatch({
                    type: 'catalog.page',
                    sectionId: activeSection,
                    page: 1,
                    totalPages,
                    hasMore: currentPage < totalPages,
                    items: slicePage(1)
                });
            }, 260);
        }

        return {
            handle(message) {
                switch (message.type) {
                    case 'ready':
                        later(() => dispatch({
                            type: 'config',
                            version: 'demo',
                            sources: [
                                { id: 'animevost', name: 'AnimeVost' },
                                { id: 'dreamerscast', name: 'DreamersCast' }
                            ],
                            sections,
                            defaultSectionId: 'series'
                        }), 20);
                        later(() => startSection('series'), 80);
                        break;

                    case 'catalog.load':
                        startSection(message.sectionId, message.force);
                        break;

                    case 'catalog.more':
                        if (currentPage < totalPages) {
                            const next = currentPage + 1;
                            later(() => {
                                currentPage = next;
                                dispatch({
                                    type: 'catalog.page',
                                    sectionId: activeSection,
                                    page: next,
                                    totalPages,
                                    hasMore: currentPage < totalPages,
                                    items: slicePage(next)
                                });
                            }, 350);
                        }

                        break;

                    case 'catalog.search': {
                        const query = String(message.query || '').toLowerCase().replace(/ё/g, 'е');
                        const found = items.filter((item) => item.title.toLowerCase().replace(/ё/g, 'е').indexOf(query) >= 0);
                        later(() => dispatch({
                            type: 'catalog.search.results',
                            query: message.query,
                            items: found
                        }), 400);
                        break;
                    }

                    case 'media.prefetch':
                        later(() => dispatch({ type: 'media.error', id: message.id, message: 'demo' }), 200);
                        break;

                    case 'media.lookup':
                        later(() => dispatch({
                            type: 'media.lookup.result',
                            request: message.request,
                            items: []
                        }), 30);
                        break;

                    case 'player.open': {
                        const item = items.find((entry) => entry.sources.some((source) => source.url === message.detailUrl)) || items[0];
                        const isEmbed = message.sourceId === 'dreamerscast';
                        const episodes = [];

                        for (let episode = 1; episode <= 12; episode++) {
                            episodes.push({
                                season: 1,
                                episode,
                                label: 'Серия ' + episode,
                                voices: [
                                    { vkId: 'v' + episode + '-1', label: 'Dream Cast · Многоголосый', studio: 'Dream Cast', type: 'Многоголосый' },
                                    { vkId: 'v' + episode + '-2', label: 'AniLiberty · Многоголосый', studio: 'AniLiberty', type: 'Многоголосый' },
                                    { vkId: 'v' + episode + '-3', label: 'AnimeVost · Одноголосый', studio: 'AnimeVost', type: 'Одноголосый' }
                                ]
                            });
                        }

                        if (isEmbed) {
                            episodes.forEach((episode) => {
                                episode.voices = [{
                                    vkId: 'https://player.dreamerscast.com/embed/16641e1c-c7ed-4c55-8e81-365e11ec1cb2?ep=' + episode.episode,
                                    label: 'DreamersCast · Встроенный плеер',
                                    studio: 'DreamersCast',
                                    type: 'Встроенный плеер'
                                }];
                            });
                        }

                        later(() => dispatch({
                            type: 'player.info',
                            sourceId: message.sourceId || 'animevost',
                            sourceName: isEmbed ? 'DreamersCast' : 'AnimeVost',
                            siteUrl: isEmbed ? 'https://dreamerscast.com/home/release/604-demo' : 'https://animevost.lol/',
                            title: item.title,
                            coverUrl: item.coverUrl,
                            description: 'Демонстрационное описание тайтла из источника. Оно показывается под плеером при прокрутке формы вниз и зависит от выбранного источника.',
                            embedUrl: isEmbed ? 'https://player.dreamerscast.com/embed/16641e1c-c7ed-4c55-8e81-365e11ec1cb2' : '',
                            isSerial: true,
                            defaultVkId: 'v1-1',
                            seasons: [{ season: 1, label: 'Сезон 1', episodeCount: 12 }],
                            episodes
                        }), 160);
                        break;
                    }

                    case 'player.sources':
                        later(() => dispatch({
                            type: 'player.sources',
                            vkId: message.vkId,
                            duration: 1427,
                            thumbUrl: '',
                            qualities: [
                                { label: '1080p', height: 1080, url: 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/BigBuckBunny.mp4' },
                                { label: '720p', height: 720, url: 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/BigBuckBunny.mp4' }
                            ]
                        }), 200);
                        break;

                    case 'window.state':
                    case 'window.minimize':
                    case 'window.toggleMaximize':
                    case 'window.close':
                    case 'window.drag':
                    case 'app.openExternal':
                    case 'app.log':
                        break;
                }
            }
        };
    }

    function escapeXml(value) {
        return String(value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    window.Bridge = Bridge;

    if (!hasNative) {
        console.info('[AnimeAgg] демо-режим: хост WebView2 не найден.');
    }
})();
