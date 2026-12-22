/* =========================================================
   AnimeAgg — вкладки каталога, поиск, ленивая подгрузка.
   ========================================================= */

(function () {
    'use strict';

    const PLAY_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.14v13.72L19 12 8 5.14Z"/></svg>';
    const ICON_BOOKMARK = '<svg viewBox="0 0 24 24" class="bm-outline" aria-hidden="true"><path d="M6.4 3.6c0-.9.7-1.6 1.6-1.6h8c.9 0 1.6.7 1.6 1.6v17.1l-5.6-3.6-5.6 3.6V3.6Z"/></svg>' +
        '<svg viewBox="0 0 24 24" class="bm-fill" aria-hidden="true"><path d="M6.4 3.6c0-.9.7-1.6 1.6-1.6h8c.9 0 1.6.7 1.6 1.6v17.1l-5.6-3.6-5.6 3.6V3.6Z"/></svg>';
    const ICON_TAB_BOOKMARK = '<svg class="tab__icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6.4 3.6c0-.9.7-1.6 1.6-1.6h8c.9 0 1.6.7 1.6 1.6v17.1l-5.6-3.6-5.6 3.6V3.6Z"/></svg>';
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
        search: { items: [], loading: false, query: '', visible: 60 },
        currentItem: null,
        currentSourceId: null,
        lastGoodSource: null,
        pendingScroll: null,
        statusShown: false
    };

    const el = {};
    const cardNodes = new Map();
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
        const match = String(label || '').match(/(\d+)/);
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

    function bookmarkItems() {
        const items = Bookmarks.all().map((entry) => {
            const current = findSectionItem(entry.id);
            const baseline = entry.episodeCount || 0;

            let currentCount = 0;
            if (current && current.sources) {
                current.sources.forEach((source) => {
                    currentCount = Math.max(currentCount, parseEpisodeNumber(source.episode));
                });
            }

            if (currentCount === 0) {
                currentCount = current ? parseEpisodeNumber(current.episode) : baseline;
            }

            const isNew = baseline > 0 && currentCount > baseline;

            // Первое появление новой серии (на любом источнике) поднимает закладку в топ.
            // Повторное появление того же эпизода на других источниках позицию не меняет.
            if (isNew && entry.newFor !== currentCount) {
                entry.newFor = currentCount;
                entry.sortAt = Date.now();
                Bookmarks.update(entry.id, { newFor: currentCount, sortAt: entry.sortAt });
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
                isNew: isNew,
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
                episodeCount: parseEpisodeNumber(item.episode),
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

    /* ------------------------- Каталог ------------------------- */

    function getFiltered() {
        const sourceOk = (item) => state.activeSource === 'all' ||
            item.sources.some((source) => source.sourceId === state.activeSource);

        if (state.mode === 'search') {
            return state.search.items
                .slice(0, Math.max(60, state.search.visible))
                .filter(sourceOk);
        }

        if (state.mode === 'bookmarks') {
            return bookmarkItems().filter(sourceOk);
        }

        const section = sec();
        if (!section) {
            return [];
        }

        const query = normalize(state.query);

        return section.items.filter((item) => {
            if (!sourceOk(item)) {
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

        const img = article.querySelector('.card__img');
        if (img) {
            const reveal = () => img.classList.add('is-loaded');
            if (img.complete) {
                reveal();
            } else {
                img.addEventListener('load', reveal, { once: true });
                img.addEventListener('error', reveal, { once: true });
            }
        }

        return article;
    }

    function cardSignature(item) {
        return state.activeSource + '|' + item.sources.map((source) => source.url).join('|');
    }

    function cardMarkup(item) {
        const filtered = state.activeSource && state.activeSource !== 'all'
            ? item.sources.find((source) => source.sourceId === state.activeSource)
            : null;
        const primary = filtered || item.sources[0] || {};
        const cover = item.coverUrl || PLACEHOLDER;
        const bookmarked = Bookmarks.has(item.id);

        const badges = [];
        if (item.status) {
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
            '<img class="card__img" src="' + escapeHtml(cover) + '" alt="' + escapeHtml(item.title) +
            '" loading="lazy" decoding="async">' +
            '<span class="card__shade"></span>' +
            (item.isNew ? '<span class="ribbon">Новинка</span>' : '') +
            badges.join('') +
            '<span class="card__play"><span>' + PLAY_ICON + '</span></span>' +
            '</button>' +
            '<div class="card__body">' +
            '<h3 class="card__title" data-action="open" data-source="' + escapeHtml(primary.sourceId || '') +
            '" data-url="' + escapeHtml(primary.url || '') + '">' + escapeHtml(item.title) + '</h3>' +
            (meta ? '<div class="card__meta">' + meta + '</div>' : '') +
            '<div class="card__sources">' + sources + '</div>' +
            '</div>';
    }

    function renderGrid() {
        const filtered = getFiltered();
        const wanted = new Set(filtered.map((item) => item.id));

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
        const bookmarksTab = '<button class="tab tab--bookmarks' +
            (state.mode === 'bookmarks' ? ' is-active' : '') +
            '" type="button" role="tab" aria-selected="' + (state.mode === 'bookmarks') +
            '" data-section="' + BOOKMARK_SECTION + '">' +
            ICON_TAB_BOOKMARK + 'Закладки' +
            (bookmarkCount > 0 ? '<span class="tab__count">' + bookmarkCount + '</span>' : '') +
            '</button>';

        el.tabs.innerHTML = sections + bookmarksTab;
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
        }

        el.emptyRetry.hidden = state.mode === 'bookmarks';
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

    function runSearch(query) {
        state.mode = 'search';
        document.body.classList.remove('is-bookmarks');
        state.search.items = [];
        state.search.loading = true;
        state.search.query = query;
        state.search.visible = 60;
        state.loaded = true;

        clearGrid();
        removeSkeletons();
        renderSkeletons(6);
        updateMeta();
        Bridge.send('catalog.search', { query: query });
    }

    function exitSearch() {
        state.mode = 'catalog';
        state.search.items = [];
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
            const tab = event.target.closest('.tab');
            if (tab) {
                switchSection(tab.getAttribute('data-section'));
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
            if (state.mode !== 'search' || message.query !== state.query) {
                return;
            }

            state.search.items = message.items || [];
            state.search.loading = false;
            state.search.visible = 60;
            removeSkeletons();
            renderGrid();
            updateMeta();
            maybeLoadMore();
        });

        Bridge.on('catalog.search.error', (message) => {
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

            const patch = {};
            if ((entry.watched || 0) < episode) {
                patch.watched = episode;
            }

            // Досмотрел до последней доступной — фиксируем новую базовую отметку.
            if (episode >= (entry.episodeCount || 0)) {
                patch.episodeCount = episode;
            }

            if (Object.keys(patch).length > 0) {
                Bookmarks.update(id, patch);
            }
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

        // Маршрут применяем после получения конфигурации источников.
        Bridge.send('ready');
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot);
    } else {
        boot();
    }
})();
