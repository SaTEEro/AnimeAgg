/* =========================================================
   Плеер: свой UI поверх HTML5 video + встроенный плеер источника.
   Запоминает позицию просмотра (по тайтлу/сезону/серии).
   ========================================================= */

(function () {
    'use strict';

    const ICONS = {
        play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.14v13.72L19 12 8 5.14Z"/></svg>',
        pause: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 5h4v14h-4V5Zm7 0h4v14h-4V5Z"/></svg>',
        prev: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 5h2v14H6V5Zm12 .5v13L9.5 12 18 5.5Z"/></svg>',
        next: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M16 5h2v14h-2V5ZM6 5.5 14.5 12 6 18.5v-13Z"/></svg>',
        volumeHigh: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9h3l4-3.5v13L7 15H4V9Zm11.5-1.2a5 5 0 0 1 0 8.4l-1.1-1.6a3 3 0 0 0 0-5.2l1.1-1.6Zm2.4-2.6a8 8 0 0 1 0 13.6l-1.2-1.7a6 6 0 0 0 0-10.2l1.2-1.7Z"/></svg>',
        volumeMute: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9h3l4-3.5v13L7 15H4V9Zm11.3-.8 1.2 1.2-2.1 2.1 2.1 2.1-1.2 1.2-2.1-2.1-2.1 2.1-1.2-1.2 2.1-2.1-2.1-2.1 1.2-1.2 2.1 2.1 2.1-2.1Z"/></svg>',
        fullscreen: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 4h6v2H6v4H4V4Zm10 0h6v6h-2V6h-4V4ZM4 14h2v4h4v2H4v-6Zm14 0h2v6h-6v-2h4v-4Z"/></svg>',
        bookmark: '<svg viewBox="0 0 24 24" class="bm-outline" aria-hidden="true"><path d="M6.4 3.6c0-.9.7-1.6 1.6-1.6h8c.9 0 1.6.7 1.6 1.6v17.1l-5.6-3.6-5.6 3.6V3.6Z"/></svg>' +
            '<svg viewBox="0 0 24 24" class="bm-fill" aria-hidden="true"><path d="M6.4 3.6c0-.9.7-1.6 1.6-1.6h8c.9 0 1.6.7 1.6 1.6v17.1l-5.6-3.6-5.6 3.6V3.6Z"/></svg>',
        pip: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 5h18v10h-8v4H3V5Zm2 2v10h6v-4h8V7H5Z"/></svg>'
    };

    const STORAGE_VOICE = 'animeagg.voice';
    const STORAGE_VOLUME = 'animeagg.volume';
    const STORAGE_PROGRESS = 'animeagg.progress:';
    const STORAGE_RESUME = 'animeagg.resume.v1:';

    let options = {
        onBack: function () {},
        onSourceChange: function () {},
        onSeasonSwitch: function () {}
    };
    let el = null;
    let info = null;
    let request = null;
    let qualities = [];
    let externalSeasons = [];
    let sharedResume = null;
    let currentVkId = null;
    let currentVoice = '';
    let titleVoice = '';
    let failedQualities = null;
    let currentSeason = 1;
    let currentEpisode = 1;
    let hideTimer = 0;
    let pendingTime = 0;
    let pendingResume = null;
    let pendingTitleResume = null;
    let lastSave = 0;
    let hls = null;
    let currentQuality = null;
    let pendingAutoplay = true;
    let cacheId = '';
    let playingLocal = false;
    let prefetchWaiter = null;
    let previewVideo = null;
    let previewHls = null;
    let previewSource = '';
    let previewReady = false;
    let previewSeeking = false;
    let previewRequest = 0;
    let previewVisible = false;
    let previewHoverTime = 0;
    let cacheLookup = null;
    let cacheLookupRequest = 0;
    let partyApplying = false;
    let partySuppressUntil = 0;
    let pendingPartyState = null;
    let partyTarget = null;
    let partySeek = 0;

    function getPreferredVoice() {
        try {
            return localStorage.getItem(STORAGE_VOICE) || '';
        } catch (error) {
            return '';
        }
    }

    function setPreferredVoice(value) {
        try {
            localStorage.setItem(STORAGE_VOICE, value || '');
        } catch (error) {
            /* noop */
        }
    }

    function formatTime(value) {
        if (!Number.isFinite(value) || value < 0) {
            value = 0;
        }

        const total = Math.floor(value);
        const hours = Math.floor(total / 3600);
        const minutes = Math.floor((total % 3600) / 60);
        const seconds = total % 60;
        const pad = (n) => String(n).padStart(2, '0');

        return hours > 0 ? hours + ':' + pad(minutes) + ':' + pad(seconds) : minutes + ':' + pad(seconds);
    }

    function setRangeFill(input, ratio) {
        const percent = Math.max(0, Math.min(1, ratio || 0)) * 100;
        input.style.setProperty('--fill', percent + '%');
    }

    /* ------------------------- Превью кадра ------------------------- */

    function ensurePreviewVideo() {
        if (previewVideo) {
            return previewVideo;
        }

        previewVideo = document.createElement('video');
        previewVideo.muted = true;
        previewVideo.playsInline = true;
        previewVideo.preload = 'auto';
        previewVideo.setAttribute('aria-hidden', 'true');
        previewVideo.style.cssText =
            'position:fixed;left:-10000px;top:-10000px;width:2px;height:2px;opacity:0;pointer-events:none;';
        previewVideo.addEventListener('loadeddata', onPreviewLoaded);
        previewVideo.addEventListener('seeked', onPreviewSeeked);
        document.body.appendChild(previewVideo);
        return previewVideo;
    }

    function destroyPreviewHls() {
        if (previewHls) {
            try {
                previewHls.destroy();
            } catch (error) {
                /* noop */
            }

            previewHls = null;
        }
    }

    // Отдельный скрытый видеоплеер отдаёт кадры для превью и не мешает основному.
    function setPreviewSource(url) {
        if (!url) {
            destroyPreview();
            return;
        }

        if (url === previewSource) {
            return;
        }

        previewSource = url;
        previewReady = false;
        previewSeeking = false;
        previewRequest += 1;
        const request = previewRequest;
        destroyPreviewHls();

        const video = ensurePreviewVideo();
        if (el && el.seekPreviewCanvas) {
            el.seekPreviewCanvas.classList.remove('is-ready');
        }

        if (/\.m3u8($|\?)/i.test(url)) {
            if (!window.Hls || !window.Hls.isSupported()) {
                return;
            }

            try {
                video.removeAttribute('src');
                video.load();
            } catch (error) {
                /* noop */
            }

            const instance = new window.Hls({
                enableWorker: true,
                lowLatencyMode: false,
                maxBufferLength: 8,
                maxMaxBufferLength: 12
            });

            previewHls = instance;
            instance.on(window.Hls.Events.MANIFEST_PARSED, () => {
                if (request !== previewRequest) {
                    return;
                }

                // Для превью хватает самого лёгкого качества.
                var levels = instance.levels || [];
                if (levels.length > 1) {
                    var lightest = 0;
                    for (var i = 1; i < levels.length; i++) {
                        if ((levels[i].height || 0) < (levels[lightest].height || 0)) {
                            lightest = i;
                        }
                    }
                    instance.currentLevel = lightest;
                }
            });
            instance.on(window.Hls.Events.ERROR, (event, data) => {
                if (request === previewRequest && data && data.fatal) {
                    previewReady = false;
                }
            });
            instance.loadSource(url);
            instance.attachMedia(video);
            return;
        }

        video.src = url;
        video.load();
    }

    function destroyPreview() {
        previewRequest += 1;
        previewSource = '';
        previewReady = false;
        previewSeeking = false;
        previewVisible = false;
        destroyPreviewHls();

        if (previewVideo) {
            try {
                previewVideo.pause();
                previewVideo.removeAttribute('src');
                previewVideo.load();
            } catch (error) {
                /* noop */
            }
        }

        if (el && el.seekPreview) {
            el.seekPreview.hidden = true;
        }
    }

    function onPreviewLoaded() {
        previewReady = true;
        if (el && el.seekPreviewCanvas) {
            el.seekPreviewCanvas.classList.add('is-ready');
        }

        if (previewVisible) {
            seekPreview(previewHoverTime);
        }
    }

    function onPreviewSeeked() {
        previewSeeking = false;
        drawPreviewFrame();

        // Пока шёл seek, курсор мог уехать дальше — догоняем новую позицию.
        if (previewVisible && previewVideo &&
            Math.abs(previewVideo.currentTime - previewHoverTime) > 0.3) {
            seekPreview(previewHoverTime);
        }
    }

    function seekPreview(time) {
        if (!previewVideo || !previewVisible) {
            return;
        }

        if (!previewReady && previewVideo.readyState < 2) {
            return;
        }

        if (!Number.isFinite(time) || time < 0) {
            return;
        }

        if (previewSeeking) {
            return;
        }

        if (Math.abs(previewVideo.currentTime - time) <= 0.2 && previewVideo.readyState >= 2) {
            drawPreviewFrame();
            return;
        }

        previewSeeking = true;
        try {
            previewVideo.currentTime = time;
        } catch (error) {
            previewSeeking = false;
        }
    }

    function drawPreviewFrame() {
        if (!el || !el.seekPreviewCanvas || !previewVideo || previewVideo.readyState < 2) {
            return;
        }

        const canvas = el.seekPreviewCanvas;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
            return;
        }

        const cw = canvas.width;
        const ch = canvas.height;
        const vw = previewVideo.videoWidth;
        const vh = previewVideo.videoHeight;

        ctx.fillStyle = '#000';
        ctx.fillRect(0, 0, cw, ch);

        if (!vw || !vh) {
            return;
        }

        const scale = Math.min(cw / vw, ch / vh);
        const w = vw * scale;
        const h = vh * scale;

        try {
            ctx.drawImage(previewVideo, (cw - w) / 2, (ch - h) / 2, w, h);
            canvas.classList.add('is-ready');
        } catch (error) {
            /* кадр ещё не готов */
        }
    }

    function updateSeekPreview(event) {
        if (!el || !el.seekPreview || !el.video) {
            return;
        }

        if (document.body.classList.contains('is-embed') ||
            document.body.classList.contains('is-announcement')) {
            hideSeekPreview();
            return;
        }

        const duration = el.video.duration;
        if (!Number.isFinite(duration) || duration <= 0) {
            return;
        }

        const rect = el.seek.getBoundingClientRect();
        if (rect.width <= 0) {
            return;
        }

        const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
        const time = ratio * duration;
        previewHoverTime = time;
        previewVisible = true;

        const host = el.seekPreview.parentElement.getBoundingClientRect();
        const width = el.seekPreview.offsetWidth || 170;
        const half = width / 2;
        const x = Math.min(Math.max(event.clientX - host.left, half), Math.max(half, host.width - half));

        el.seekPreview.style.left = x + 'px';
        el.seekPreview.hidden = false;
        el.seekPreviewTime.textContent = formatTime(time);
        seekPreview(time);
    }

    function hideSeekPreview() {
        previewVisible = false;
        if (el && el.seekPreview) {
            el.seekPreview.hidden = true;
        }
    }

    function clearSelect(select) {
        while (select.firstChild) {
            select.removeChild(select.firstChild);
        }
    }

    function fillSelect(select, entries, selectedValue, labelKey, valueKey) {
        clearSelect(select);
        entries.forEach((entry) => {
            const option = document.createElement('option');
            option.value = String(entry[valueKey]);
            option.textContent = entry[labelKey];
            option.selected = String(entry[valueKey]) === String(selectedValue);
            select.appendChild(option);
        });
    }

    function showSpinner(visible) {
        el.spinner.hidden = !visible;
    }

    function hideError() {
        el.stageError.hidden = true;
        el.stageError.classList.remove('is-notice');
        el.retryBtn.hidden = false;
        el.retryBtn.textContent = 'Повторить';
        el.switchSourceBtn.hidden = true;
        el.stageErrorTitle.textContent = 'Не удалось загрузить видео';
    }

    function showError(message) {
        el.stageErrorTitle.textContent = 'Не удалось загрузить видео';
        el.stageErrorText.textContent = message || 'Неизвестная ошибка';
        el.stageError.classList.remove('is-notice');
        el.retryBtn.hidden = false;
        el.retryBtn.textContent = 'Повторить';
        el.switchSourceBtn.hidden = true;
        el.stageError.hidden = false;
        showSpinner(false);
    }

    function showNotice(message, title) {
        el.stageErrorTitle.textContent = title || 'Анонс';
        el.stageErrorText.textContent = message || 'Добавьте в закладки, чтобы узнать о выходе';
        el.stageError.classList.add('is-notice');
        el.retryBtn.hidden = true;
        el.switchSourceBtn.hidden = true;
        el.stageError.hidden = false;
        showSpinner(false);
    }

    function canSwitchSource() {
        if (!request || !request.item || !Array.isArray(request.item.sources)) {
            return false;
        }

        return request.item.sources.some((source) => {
            if (!source || !source.url || !source.sourceId || source.sourceId === request.sourceId) {
                return false;
            }

            return String(source.status || '').toLowerCase().indexOf('анонс') < 0;
        });
    }

    function showBlocked(message) {
        el.stageErrorTitle.textContent = 'Источник недоступен в РФ';
        el.stageErrorText.textContent = message ||
            'Сайт отдаёт видео только за пределами РФ. Включите VPN, смените регион или выберите другой источник.';
        el.stageError.classList.add('is-notice');
        el.retryBtn.hidden = false;
        el.retryBtn.textContent = 'Повторить после смены региона';
        el.switchSourceBtn.hidden = !canSwitchSource();
        el.stageError.hidden = false;
        showSpinner(false);
    }

    // Сообщаем приложению, что источник открылся успешно.
    function notifyReady() {
        if (request && typeof options.onSourceReady === 'function') {
            options.onSourceReady(request.sourceId, request.detailUrl || (info && info.siteUrl) || '');
        }
    }

    // Сообщаем приложению, что источник не смог отдать видео.
    function notifyFailure(message) {
        if (request && typeof options.onSourceFailed === 'function') {
            options.onSourceFailed(request.sourceId, message || '');
        }
    }

    function isEmbedMode() {
        return document.body.classList.contains('is-embed');
    }

    function safeEmbedUrl(value) {
        const text = String(value || '').trim();
        return /^https?:\/\//i.test(text) ? text : '';
    }

    /* ------------------------- Закладки ------------------------- */

    function bookmarkId() {
        if (request && request.item && request.item.id) {
            return request.item.id;
        }

        if (info && info.title && window.AppBookmarks) {
            return window.AppBookmarks.normalize(info.title);
        }

        return '';
    }

    function maxEpisodeNumber() {
        if (!info || !info.episodes || info.episodes.length === 0) {
            return 0;
        }

        return info.episodes.reduce((max, episode) => Math.max(max, Number(episode.episode) || 0), 0);
    }

    function markEpisodeWatched() {
        if (!window.AppBookmarks) {
            return;
        }

        const id = bookmarkId();
        if (id) {
            window.AppBookmarks.watched(id, currentEpisode);
        }
    }

    function updateBookmarkUi() {
        if (!el || !el.bmBtn) {
            return;
        }

        const id = bookmarkId();
        const active = !!(id && window.AppBookmarks && window.AppBookmarks.has(id));
        el.bmBtn.classList.toggle('is-active', active);
        el.bmBtn.setAttribute('aria-label', active ? 'Убрать из закладок' : 'Добавить в закладки');
    }

    /* ------------------------- Позиция просмотра ------------------------- */

    function progressKey() {
        const site = info && info.siteUrl ? info.siteUrl : '';
        return STORAGE_PROGRESS + site + '|' + currentSeason + '|' + currentEpisode;
    }

    /// Ключ «где остановился пользователь» — по названию, общий для всех источников тайтла.
    function resumeKey() {
        const title = (request && request.item && request.item.title) ||
            (info && info.title) ||
            '';

        const key = window.AppBookmarks && window.AppBookmarks.normalize
            ? window.AppBookmarks.normalize(title)
            : String(title).trim().toLowerCase();

        return key ? STORAGE_RESUME + key : '';
    }

    function loadTitleResume() {
        const key = resumeKey();
        if (!key) {
            return null;
        }

        try {
            const data = JSON.parse(localStorage.getItem(key) || 'null');
            if (!data || !Number.isFinite(Number(data.e))) {
                return null;
            }

            return data;
        } catch (error) {
            return null;
        }
    }

    function saveTitleResume(time) {
        const key = resumeKey();
        if (!key) {
            return;
        }

        try {
            localStorage.setItem(key, JSON.stringify({
                s: currentSeason,
                e: currentEpisode,
                t: Math.max(0, Math.round(Number(time) || 0)),
                v: currentVkId || '',
                vn: titleVoice || currentVoice || '',
                src: info && info.sourceId ? info.sourceId : '',
                at: Date.now()
            }));
        } catch (error) {
            /* noop */
        }
    }

    /// Обновляет источник в уже сохранённой позиции, не трогая серию и время.
    function rememberResumeSource() {
        const key = resumeKey();
        if (!key || !info || !info.sourceId) {
            return;
        }

        try {
            const data = JSON.parse(localStorage.getItem(key) || 'null');
            if (!data || !Number.isFinite(Number(data.e))) {
                return;
            }

            data.src = info.sourceId;
            data.at = Date.now();
            localStorage.setItem(key, JSON.stringify(data));
        } catch (error) {
            /* noop */
        }
    }

    function loadProgress() {
        if (isEmbedMode()) {
            return null;
        }

        try {
            const raw = localStorage.getItem(progressKey());
            if (!raw) {
                return null;
            }

            const data = JSON.parse(raw);
            if (!data || !Number.isFinite(data.t) || data.t < 5) {
                return null;
            }

            return data;
        } catch (error) {
            return null;
        }
    }

    function saveProgress(force) {
        if (!info || isEmbedMode()) {
            return;
        }

        const duration = el.video.duration;
        if (!Number.isFinite(duration) || duration <= 0) {
            return;
        }

        const now = Date.now();
        if (!force && now - lastSave < 5000) {
            return;
        }

        lastSave = now;

        try {
            const time = el.video.currentTime;
            if (!Number.isFinite(time) || time < 5) {
                localStorage.removeItem(progressKey());
                saveTitleResume(0);
                return;
            }

            localStorage.setItem(progressKey(), JSON.stringify({
                t: Math.round(time),
                d: Math.round(duration),
                at: now
            }));

            // Запоминаем, на какой серии и моменте остановился пользователь.
            saveTitleResume(time);

            // Досмотрел до конца — серия считается просмотренной.
            if (time / duration >= 0.9) {
                markEpisodeWatched();
            }
        } catch (error) {
            /* noop */
        }
    }

    /* ------------------------- Управление ------------------------- */

    function updatePlayButton() {
        el.playBtn.innerHTML = el.video.paused ? ICONS.play : ICONS.pause;
        el.stage.classList.toggle('is-paused', el.video.paused);
    }

    function updateVolumeUi() {
        const muted = el.video.muted || el.video.volume === 0;
        el.muteBtn.innerHTML = muted ? ICONS.volumeMute : ICONS.volumeHigh;
        el.volume.value = String(muted ? 0 : el.video.volume);
        setRangeFill(el.volume, muted ? 0 : el.video.volume);
    }

    function currentEpisodeGroup() {
        if (!info) {
            return null;
        }

        return info.episodes.find((episode) => episode.season === currentSeason && episode.episode === currentEpisode) || null;
    }

    function episodePosition() {
        if (!info) {
            return { index: -1, total: 0 };
        }

        const index = info.episodes.findIndex((episode) => episode.season === currentSeason && episode.episode === currentEpisode);
        return { index, total: info.episodes.length };
    }

    function updateEpisodeNav() {
        const position = episodePosition();
        el.prevBtn.disabled = position.index <= 0;
        el.nextBtn.disabled = position.index < 0 || position.index >= position.total - 1;
        el.epBadge.textContent = 'S' + currentSeason + ' · E' + currentEpisode;
        el.epBadge.hidden = false;
    }

    function seasonNumberFromTitle(title) {
        const raw = String(title || '');
        const text = raw.toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-я0-9]+/gi, ' ').trim();
        if (!text) {
            return 0;
        }

        let match = text.match(/(\d{1,2})\s*(?:nd|rd|th|st)?\s*season\b/);
        if (match) {
            return Number(match[1]);
        }

        match = text.match(/(\d{1,2})\s*(?:й|я)?\s*сезон/);
        if (match) {
            return Number(match[1]);
        }

        match = text.match(/(?:^|\s)(\d{1,2})$/);
        if (match) {
            const number = Number(match[1]);
            if (number >= 1 && number <= 20) {
                return number;
            }
        }

        match = raw.match(/\b(II|III|IV|V|VI|VII|VIII|IX|X)\s*$/i);
        if (match) {
            const romans = { ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10 };
            return romans[match[1].toLowerCase()] || 0;
        }

        return 0;
    }

    function localSeasonOptions() {
        const seasons = info && info.seasons ? info.seasons : [];
        const titleNumber = seasonNumberFromTitle(info ? info.title : '');

        if (seasons.length === 1) {
            const number = titleNumber || Number(seasons[0].season) || 1;
            return [{
                value: seasons[0].season,
                label: 'Сезон ' + number,
                sortSeason: number
            }];
        }

        return seasons.map((season) => ({
            value: season.season,
            label: season.label || ('Сезон ' + season.season),
            sortSeason: Number(season.season) || 0
        }));
    }

    function renderSeasons() {
        if (!info) {
            return;
        }

        const local = localSeasonOptions();
        const external = externalSeasons.map((season) => ({
            value: 'ext:' + season.sourceId + '|' + season.url,
            label: season.label,
            sortSeason: Number(season.season) || 0
        }));

        const all = local.concat(external).sort((a, b) => a.sortSeason - b.sortSeason);
        if (all.length === 0) {
            el.seasonSelect.disabled = true;
            return;
        }

        fillSelect(el.seasonSelect, all, currentSeason, 'label', 'value');
        el.seasonSelect.disabled = all.length <= 1;
    }

    function renderEpisodes() {
        if (!info) {
            return;
        }

        const episodes = info.episodes.filter((episode) => episode.season === currentSeason);
        fillSelect(
            el.episodeSelect,
            episodes.map((episode) => ({ value: episode.episode, label: episode.label })),
            currentEpisode,
            'label',
            'value'
        );

        el.episodeSelect.disabled = episodes.length <= 1;
    }

    function renderVoices() {
        const group = currentEpisodeGroup();
        if (!group || group.voices.length === 0) {
            clearSelect(el.voiceSelect);
            el.voiceSelect.disabled = true;
            return null;
        }

        let selected = null;
        const saved = pendingTitleResume;

        // При открытии тайтла сначала берём сохранённую озвучку именно
        // для этой серии/тайтла, затем общую предпочтительную.
        if (saved) {
            selected = group.voices.find((voice) => saved.v && voice.vkId === saved.v) ||
                group.voices.find((voice) =>
                    saved.vn && (voice.studio === saved.vn || voice.label === saved.vn));
        }

        if (!selected && titleVoice) {
            selected = group.voices.find((voice) =>
                voice.studio === titleVoice || voice.label === titleVoice);
        }

        if (!selected) {
            const preferred = getPreferredVoice();
            selected = group.voices.find((voice) =>
                voice.studio === preferred || voice.label === preferred);
        }

        if (!selected) {
            selected = group.voices[0];
        }

        fillSelect(
            el.voiceSelect,
            group.voices.map((voice) => ({ value: voice.vkId, label: voice.label })),
            selected.vkId,
            'label',
            'value'
        );

        currentVoice = selected.studio || selected.label || '';
        titleVoice = currentVoice;
        el.voiceSelect.disabled = group.voices.length <= 1;
        return selected;
    }

    function applyEpisode(autoplay) {
        const voice = renderVoices();
        updateEpisodeNav();

        if (!voice) {
            showError('Для этой серии не найдено ни одной озвучки.');
            return;
        }

        currentVkId = voice.vkId;
        pendingAutoplay = autoplay;

        if (isEmbedMode()) {
            // Встроенный плеер источника: идентификатор серии — это адрес embed.
            showSpinner(false);
            hideError();
            if (voice.vkId && voice.vkId.indexOf('http') === 0) {
                const embedUrl = safeEmbedUrl(voice.vkId);
                if (embedUrl) {
                    el.embedFrame.hidden = false;
                    el.embedFrame.src = embedUrl;
                }
            }

            return;
        }

        cacheId = '';
        updateCacheBadge(null);
        pendingResume = resolveResume();
        requestSources(voice.vkId, autoplay);
    }

    /// Позиция для продолжения: своя отметка серии, иначе — где остановились в тайтле.
    function resolveResume() {
        const saved = loadProgress();
        if (saved && Number(saved.t) > 0) {
            return saved;
        }

        const resume = pendingTitleResume;
        pendingTitleResume = null;
        if (!resume || Number(resume.s) !== currentSeason || Number(resume.e) !== currentEpisode) {
            return null;
        }

        return Number(resume.t) > 0 ? { t: Number(resume.t) } : null;
    }

    function updateCacheBadge(percent, total, done, downloaded) {
        if (!el || !el.cacheBadge) {
            return;
        }

        if (percent === null) {
            el.cacheBadge.hidden = true;
            el.cacheBadge.textContent = '';
            return;
        }

        el.cacheBadge.hidden = false;
        el.cacheBadge.classList.toggle('is-done', !!done);

        if (done) {
            el.cacheBadge.textContent = 'Серия сохранена';
        } else if (percent >= 1) {
            el.cacheBadge.textContent = 'Загрузка ' + percent + '%';
        } else {
            el.cacheBadge.textContent = 'Загрузка…';
        }
    }

    // Идентификатор тайтла для очистки кэша при закрытии его вкладки.
    function cacheOwner() {
        if (request && request.item && request.item.id) {
            return String(request.item.id);
        }

        if (request && request.detailUrl) {
            return String(request.detailUrl);
        }

        if (info && info.siteUrl) {
            return String(info.siteUrl);
        }

        return '';
    }

    // Идентификатор кэша для конкретного качества. Должен совпадать
    // с тем, что использует загрузчик, иначе локальная копия не найдётся.
    function cacheIdFor(quality) {
        var isHls = /\.m3u8($|\?)/i.test(quality.url);
        var level = isHls ? Math.max(0, Number(quality.level) || 0) : -1;

        return {
            id: [info.siteUrl, currentVkId || '', currentSeason, currentEpisode, quality.height, level].join('|'),
            level: level
        };
    }

    // Запускает дозакачку серии. Если нужен «офлайн-первый» старт,
    // возвращает промис: готовый локальный URL или '' по таймауту.
    function startPrefetch(quality, waitForLocal) {
        if (!quality || !quality.url || !info) {
            return Promise.resolve('');
        }

        var key = cacheIdFor(quality);
        var owner = cacheOwner();
        cacheId = key.id;

        updateCacheBadge(0, 0, false);

        if (!waitForLocal) {
            Bridge.send('media.prefetch', { id: key.id, url: quality.url, level: key.level, owner: owner });
            return Promise.resolve('');
        }

        var id = key.id;
        return new Promise(function (resolve) {
            prefetchWaiter = { id: id, resolve: resolve };
            Bridge.send('media.prefetch', { id: id, url: quality.url, level: key.level, owner: owner });
            setTimeout(function () {
                if (prefetchWaiter && prefetchWaiter.id === id) {
                    prefetchWaiter = null;
                    resolve('');
                }
            }, 700);
        });
    }

    // Плеер получает управление, даже если локальная серия уже готова.
    function takePrefetchLocal(id) {
        if (prefetchWaiter && prefetchWaiter.id === id) {
            var waiter = prefetchWaiter;
            prefetchWaiter = null;
            return waiter.resolve;
        }

        return null;
    }

    // Ищет в кэше любую готовую озвучку/качество этой серии.
    // Ответ приходит быстро, без запуска загрузки.
    function lookupCache(candidates) {
        if (!candidates.length) {
            return Promise.resolve([]);
        }

        cacheLookupRequest += 1;
        var request = cacheLookupRequest;

        return new Promise(function (resolve) {
            cacheLookup = { request: request, candidates: candidates, resolve: resolve };
            Bridge.send('media.lookup', {
                request: request,
                owner: cacheOwner(),
                items: candidates.map(function (entry) {
                    return { id: entry.id, level: entry.level };
                })
            });
            setTimeout(function () {
                if (cacheLookup && cacheLookup.request === request) {
                    cacheLookup = null;
                    resolve([]);
                }
            }, 800);
        });
    }

    function applyCacheLookup(message) {
        if (!cacheLookup || message.request !== cacheLookup.request) {
            return;
        }

        var waiter = cacheLookup;
        cacheLookup = null;

        var urls = {};
        (message.items || []).forEach(function (entry) {
            if (entry && entry.id && entry.url) {
                urls[entry.id] = entry.url;
            }
        });

        var found = waiter.candidates.filter(function (entry) {
            return !!urls[entry.id];
        }).map(function (entry) {
            entry.url = urls[entry.id];
            return entry;
        });

        waiter.resolve(found);
    }

    function selectQualityOption(height) {
        if (el && el.qualitySelect) {
            el.qualitySelect.value = String(height);
        }
    }


    function requestSources(vkId, autoplay) {
        pendingTime = autoplay ? 0 : el.video.currentTime;
        failedQualities = null;
        showSpinner(true);
        hideError();
        el.video.pause();
        Bridge.send('player.sources', {
            vkId: vkId,
            voiceKey: vkId,
            season: currentSeason,
            episode: currentEpisode
        });
    }

    /* ------------------------- Совместный просмотр ------------------------- */

    function partyTitleKey(value) {
        return String(value || '')
            .toLowerCase()
            .replace(/ё/g, 'е')
            .replace(/[^a-zа-я0-9]+/gi, ' ')
            .trim();
    }

    function partyStateMatchesInfo(state) {
        if (!info || !state) {
            return false;
        }

        const urlA = String(info.siteUrl || '');
        const urlB = String(state.detailUrl || '');
        if (urlA && urlB && urlA === urlB) {
            return true;
        }

        const titleA = partyTitleKey(info.title || (request && request.item && request.item.title));
        const titleB = partyTitleKey(state.title || (state.item && state.item.title));
        return !!(titleA && titleB && titleA === titleB);
    }

    function partyCanSend() {
        return !partyApplying &&
            Date.now() > partySuppressUntil &&
            window.Party &&
            typeof window.Party.isActive === 'function' &&
            window.Party.isActive();
    }

    function partySendControl(control) {
        if (partyCanSend() && window.Party && window.Party.sendControl) {
            window.Party.sendControl(control);
        }
    }

    function partySendState() {
        if (partyCanSend() && window.Party && window.Party.sendState) {
            window.Party.sendState();
        }
    }

    function getPartyState() {
        if (!info || !el || !el.video) {
            return null;
        }

        return {
            sourceId: info.sourceId || (request && request.sourceId) || '',
            detailUrl: info.siteUrl || (request && request.detailUrl) || '',
            item: request && request.item ? request.item : null,
            title: info.title || (request && request.item && request.item.title) || '',
            season: currentSeason,
            episode: currentEpisode,
            voiceKey: currentVkId || '',
            voice: currentVoice || titleVoice || '',
            time: Number(el.video.currentTime) || 0,
            paused: !!el.video.paused,
            quality: currentQuality ? Number(currentQuality.height) || 0 : 0
        };
    }

    function applyPartyTargetNow() {
        const target = partyTarget;
        partyTarget = null;
        if (!target || !el || !el.video) {
            return;
        }

        const video = el.video;

        if (target.quality && qualities.length > 0 &&
            (!currentQuality || Number(currentQuality.height) !== Number(target.quality))) {
            const quality = qualities.find((item) => Number(item.height) === Number(target.quality));
            if (quality) {
                partyTarget = { time: target.time, paused: target.paused, quality: 0 };
                selectQualityOption(quality.height);
                el.qualitySelect.value = String(quality.height);
                el.qualitySelect.dispatchEvent(new Event('change', { bubbles: true }));
                return;
            }
        }

        if (target.time > 0 && Math.abs((video.currentTime || 0) - target.time) > 1.2) {
            try {
                video.currentTime = target.time;
            } catch (error) {
                /* noop */
            }
        }

        if (target.paused) {
            video.pause();
        } else {
            const promise = video.play();
            if (promise && typeof promise.catch === 'function') {
                promise.catch(() => {});
            }
        }

        partySuppressUntil = Date.now() + 1800;
    }

    function applyPartyState(state) {
        if (!state) {
            return false;
        }

        pendingPartyState = state;

        if (!partyStateMatchesInfo(state)) {
            return false;
        }

        pendingPartyState = null;

        const targetSeason = Number(state.season) || currentSeason;
        const targetEpisode = Number(state.episode) || currentEpisode;
        const group = info.episodes.find((item) =>
            Number(item.season) === Number(targetSeason) &&
            Number(item.episode) === Number(targetEpisode));

        const wantedVoice = group
            ? (group.voices.find((item) => item.vkId === state.voiceKey) ||
                group.voices.find((item) =>
                    item.studio === state.voice || item.label === state.voice) ||
                group.voices[0])
            : null;

        const voiceKey = wantedVoice ? wantedVoice.vkId : String(state.voiceKey || '');
        const episodeChanged = targetSeason !== currentSeason || targetEpisode !== currentEpisode;
        const voiceChanged = !!voiceKey && voiceKey !== currentVkId;

        partyApplying = true;
        partySuppressUntil = Date.now() + 3000;

        try {
            partyTarget = {
                time: Math.max(0, Number(state.time) || 0),
                paused: !!state.paused,
                quality: Number(state.quality) || 0
            };

            if (episodeChanged || voiceChanged) {
                currentSeason = targetSeason;
                currentEpisode = targetEpisode;
                titleVoice = (wantedVoice && (wantedVoice.studio || wantedVoice.label)) ||
                    state.voice || '';
                currentVoice = titleVoice;
                if (voiceKey) {
                    currentVkId = voiceKey;
                }

                pendingTitleResume = {
                    s: targetSeason,
                    e: targetEpisode,
                    v: voiceKey,
                    vn: state.voice || titleVoice,
                    t: partyTarget.time
                };

                renderSeasons();
                renderEpisodes();
                applyEpisode(false);
            } else {
                applyPartyTargetNow();
            }
        } finally {
            partyApplying = false;
        }

        if (window.Party && typeof window.Party.remoteApplied === 'function') {
            window.Party.remoteApplied();
        }

        return true;
    }

    function applyPartyControl(control) {
        if (!control || !el || !el.video) {
            return;
        }

        partyApplying = true;
        partySuppressUntil = Date.now() + 1800;

        try {
            const video = el.video;
            const time = Number(control.time);
            const hasTime = Number.isFinite(time) && time >= 0;

            if (hasTime) {
                if (video.readyState >= 1) {
                    if (Math.abs((video.currentTime || 0) - time) > 0.8) {
                        try {
                            video.currentTime = time;
                        } catch (error) {
                            /* noop */
                        }
                    }
                } else {
                    partySeek = time;
                }
            }

            if (control.action === 'pause') {
                video.pause();
            } else if (control.action === 'play') {
                const promise = video.play();
                if (promise && typeof promise.catch === 'function') {
                    promise.catch(() => {});
                }
            } else if (control.action === 'seek') {
                if (control.paused) {
                    video.pause();
                } else {
                    const promise = video.play();
                    if (promise && typeof promise.catch === 'function') {
                        promise.catch(() => {});
                    }
                }
            }
        } finally {
            partyApplying = false;
        }
    }

    function applyQualities() {
        // По умолчанию всегда выбираем максимальное доступное качество.
        // Пользователь может переключить его вручную для текущего потока.
        let selected = qualities.reduce((best, quality) =>
            Number(quality.height) > Number(best.height) ? quality : best, qualities[0]);

        if (partyTarget && partyTarget.quality) {
            const wanted = qualities.find((quality) =>
                Number(quality.height) === Number(partyTarget.quality));
            if (wanted) {
                selected = wanted;
            }
        }

        if (!selected) {
            selected = qualities[0];
        }

        fillSelect(
            el.qualitySelect,
            qualities.map((quality) => ({ value: quality.height, label: quality.label })),
            selected.height,
            'label',
            'value'
        );

        el.qualitySelect.disabled = qualities.length <= 1;
        return selected;
    }

    // Если конкретный URL качества не открылся (код 4, мёртвый CDN),
    // пробуем следующее доступное качество, прежде чем сдаваться.
    function tryNextQuality() {
        if (!qualities || qualities.length < 2) {
            return false;
        }

        if (!failedQualities) {
            failedQualities = new Set();
        }

        if (currentQuality) {
            failedQualities.add(Number(currentQuality.height));
        }

        const next = qualities.find((quality) => !failedQualities.has(Number(quality.height)));
        if (!next) {
            return false;
        }

        currentQuality = next;
        fillSelect(
            el.qualitySelect,
            qualities.map((quality) => ({ value: quality.height, label: quality.label })),
            next.height,
            'label',
            'value'
        );
        el.qualitySelect.disabled = qualities.length <= 1;
        showSpinner(true);
        hideError();
        playUrl(next.url, true);
        return true;
    }

    function playUrl(url, preserveTime) {
        if (!url) {
            showError('Источник не вернул ссылку на видеопоток.');
            return;
        }

        const party = partyTarget;
        partyTarget = null;

        let target;
        let shouldPlay;

        if (party) {
            target = Math.max(0, Number(party.time) || 0);
            shouldPlay = !party.paused;
            partySuppressUntil = Date.now() + 2500;
        } else {
            const time = preserveTime ? (pendingTime > 0 ? pendingTime : el.video.currentTime) : 0;
            pendingTime = 0;

            const resume = pendingResume;
            pendingResume = null;
            target = time > 0 ? time : resume && Number.isFinite(resume.t) ? resume.t : 0;

            if (resume && time === 0 && target > 0) {
                toastInfo('Продолжаем с ' + formatTime(target));
            }

            const wasPlaying = !el.video.paused;
            shouldPlay = pendingAutoplay || wasPlaying;
        }

        if (partySeek > 0) {
            target = partySeek;
            partySeek = 0;
        }

        pendingTime = 0;
        pendingAutoplay = true;
        playingLocal = false;

        const isHls = /\.m3u8($|\?)/i.test(url);
        setPreviewSource(url);

        if (isHls) {
            if (!window.Hls || !window.Hls.isSupported()) {
                showError('Этот источник отдаёт HLS, который не поддерживается этим плеером.');
                return;
            }

            destroyHls();
            el.video.removeAttribute('src');
            el.video.load();

            hls = new window.Hls({
                enableWorker: true,
                lowLatencyMode: false,
                backBufferLength: 120
            });

            hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
                const level = currentQuality ? Number(currentQuality.level) : -1;
                if (level >= 0 && level < hls.levels.length) {
                    hls.currentLevel = level;
                }

                if (party) {
                    partySuppressUntil = Date.now() + 2000;
                }

                if (target > 0) {
                    try {
                        el.video.currentTime = target;
                    } catch (error) {
                        /* noop */
                    }
                }

                if (shouldPlay) {
                    const playPromise = el.video.play();
                    if (playPromise && typeof playPromise.catch === 'function') {
                        playPromise.catch(() => updatePlayButton());
                    }
                } else {
                    updatePlayButton();
                }
            });

            hls.on(window.Hls.Events.ERROR, (event, data) => {
                if (data && data.fatal) {
                    const text = 'Не удалось воспроизвести HLS-поток. Пробуем другой источник.';
                    if (tryNextQuality()) {
                        return;
                    }

                    showError(text);
                    notifyFailure(text);
                }
            });

            hls.loadSource(url);
            hls.attachMedia(el.video);
            return;
        }

        destroyHls();

        el.video.src = url;
        el.video.load();

        const restore = () => {
            if (party) {
                partySuppressUntil = Date.now() + 2000;
            }

            if (target > 0) {
                try {
                    el.video.currentTime = target;
                } catch (error) {
                    /* noop */
                }
            }

            if (shouldPlay) {
                const playPromise = el.video.play();
                if (playPromise && typeof playPromise.catch === 'function') {
                    playPromise.catch(() => updatePlayButton());
                }
            }

            el.video.removeEventListener('loadedmetadata', restore);
        };

        el.video.addEventListener('loadedmetadata', restore);

        if (!shouldPlay) {
            updatePlayButton();
        }
    }

    function destroyHls() {
        if (hls) {
            try {
                hls.destroy();
            } catch (error) {
                /* noop */
            }

            hls = null;
        }
    }

    function toastInfo(message) {
        Bridge.send('toast', { kind: 'ok', message: message });
    }

    function copyShareLink() {
        if (!info || !window.AppShare) {
            return;
        }

        // В активной комнате кнопка «Поделиться» должна копировать именно
        // ссылку комнаты, а не обычную ссылку на тайтл: иначе друг откроет
        // тайтл, но не попадёт в совместный просмотр.
        if (window.Party && typeof window.Party.getLink === 'function') {
            const partyLink = window.Party.getLink();
            if (partyLink) {
                Bridge.send('app.copy', { text: partyLink });
                return;
            }
        }

        const sourceId = (request && request.sourceId) || info.sourceId || '';
        const detailUrl = (request && request.detailUrl) || info.siteUrl || '';
        const selectedVoice = el.voiceSelect && el.voiceSelect.options[el.voiceSelect.selectedIndex]
            ? el.voiceSelect.options[el.voiceSelect.selectedIndex].textContent
            : '';
        const voice = currentVoice || selectedVoice || '';

        const link = window.AppShare.encode({
            sourceId: sourceId,
            detailUrl: detailUrl,
            voice: voice,
            season: currentSeason,
            episode: currentEpisode
        });

        if (!link) {
            return;
        }

        Bridge.send('app.copy', { text: link });
    }

    function goToEpisode(index) {
        if (!info || index < 0 || index >= info.episodes.length) {
            return;
        }

        saveProgress(true);
        const episode = info.episodes[index];
        currentSeason = episode.season;
        currentEpisode = episode.episode;
        renderSeasons();
        renderEpisodes();
        applyEpisode(true);
        saveTitleResume(0);
        partySendState();
    }

    function showControls() {
        el.controls.classList.add('is-active');
        document.body.classList.remove('is-idle');
        clearTimeout(hideTimer);

        if (el.video.paused) {
            return;
        }

        hideTimer = setTimeout(() => {
            el.controls.classList.remove('is-active');
            if (document.body.classList.contains('is-fullscreen')) {
                document.body.classList.add('is-idle');
            }
        }, 2600);
    }

    /* ------------------------- Источник ------------------------- */

    function renderPlayerSources(list, activeId, url) {
        if (!el.playerSourceSelect) {
            return;
        }

        const entries = (list || []).map((source) => ({
            value: source.sourceId,
            label: source.sourceName,
            url: source.url
        }));

        const known = entries.some((entry) => entry.value === activeId);
        if (!known) {
            entries.unshift({ value: activeId, label: activeId, url: url });
        }

        fillSelect(el.playerSourceSelect, entries, activeId, 'label', 'value');
        el.playerSourceSelect.disabled = entries.length <= 1;
        el.playerSourceSelect.dataset.urls = JSON.stringify(entries.map((entry) => ({ id: entry.value, url: entry.url })));
    }

    function bindEvents() {
        el.playBtn.addEventListener('click', () => {
            if (el.video.paused) {
                el.video.play().catch(() => {});
            } else {
                el.video.pause();
            }
        });

        el.video.addEventListener('play', () => {
            partySendControl({
                action: 'play',
                time: Number(el.video.currentTime) || 0
            });
        });

        el.video.addEventListener('pause', () => {
            partySendControl({
                action: 'pause',
                time: Number(el.video.currentTime) || 0
            });
        });

        el.video.addEventListener('seeked', () => {
            partySendControl({
                action: 'seek',
                time: Number(el.video.currentTime) || 0,
                paused: !!el.video.paused
            });
        });

        el.stage.addEventListener('click', (event) => {
            if (event.target === el.video) {
                el.playBtn.click();
            }
        });

        el.stage.addEventListener('dblclick', (event) => {
            if (event.target === el.video) {
                toggleFullscreen();
            }
        });

        el.stage.addEventListener('mousemove', showControls);
        el.stage.addEventListener('mouseleave', () => {
            if (!el.video.paused) {
                el.controls.classList.remove('is-active');
            }
        });

        el.seek.addEventListener('input', () => {
            const duration = el.video.duration || 0;
            if (duration > 0) {
                el.video.currentTime = (Number(el.seek.value) / 1000) * duration;
            }

            setRangeFill(el.seek, Number(el.seek.value) / 1000);
        });

        el.seek.addEventListener('pointerenter', updateSeekPreview);
        el.seek.addEventListener('pointermove', updateSeekPreview);
        el.seek.addEventListener('pointerdown', updateSeekPreview);
        el.seek.addEventListener('pointerleave', hideSeekPreview);
        el.seek.addEventListener('blur', hideSeekPreview);

        el.volume.addEventListener('input', () => {
            el.video.muted = Number(el.volume.value) === 0;
            el.video.volume = Number(el.volume.value);
            try {
                localStorage.setItem(STORAGE_VOLUME, String(el.video.volume));
            } catch (error) {
                /* noop */
            }

            updateVolumeUi();
        });

        el.muteBtn.addEventListener('click', () => {
            el.video.muted = !el.video.muted;
            if (!el.video.muted && el.video.volume === 0) {
                el.video.volume = 0.6;
            }

            updateVolumeUi();
        });

        el.fsBtn.addEventListener('click', toggleFullscreen);

        el.pipBtn.addEventListener('click', () => {
            if (document.pictureInPictureElement) {
                document.exitPictureInPicture().catch(() => {});
            } else if (document.pictureInPictureEnabled) {
                el.video.requestPictureInPicture().catch(() => {});
            }
        });

        el.prevBtn.addEventListener('click', () => {
            const position = episodePosition();
            goToEpisode(position.index - 1);
        });

        el.nextBtn.addEventListener('click', () => {
            const position = episodePosition();
            goToEpisode(position.index + 1);
        });

        el.retryBtn.addEventListener('click', () => {
            if (currentVkId) {
                requestSources(currentVkId, true);
                return;
            }

            if (typeof options.onRetrySource === 'function') {
                options.onRetrySource();
            }
        });

        el.switchSourceBtn.addEventListener('click', () => {
            if (typeof options.onSwitchSource === 'function') {
                options.onSwitchSource();
            }
        });

        el.playerSourceSelect.addEventListener('change', () => {
            let urls = [];
            try {
                urls = JSON.parse(el.playerSourceSelect.dataset.urls || '[]');
            } catch (error) {
                urls = [];
            }

            const selected = urls.find((entry) => entry.id === el.playerSourceSelect.value);
            if (selected && selected.url) {
                saveProgress(true);
                options.onSourceChange(selected.id, selected.url);
            }
        });

        el.seasonSelect.addEventListener('change', () => {
            const value = el.seasonSelect.value;
            if (value.indexOf('ext:') === 0) {
                const entry = externalSeasons.find((season) =>
                    ('ext:' + season.sourceId + '|' + season.url) === value);

                if (entry && typeof options.onSeasonSwitch === 'function') {
                    saveProgress(true);
                    options.onSeasonSwitch(entry.sourceId, entry.url);
                } else {
                    el.seasonSelect.value = String(currentSeason);
                }

                return;
            }

            saveProgress(true);
            currentSeason = Number(value);
            const episodes = info.episodes.filter((episode) => episode.season === currentSeason);
            currentEpisode = episodes.length > 0 ? episodes[0].episode : 1;
            renderEpisodes();
            applyEpisode(true);
            saveTitleResume(0);
            partySendState();
        });

        el.episodeSelect.addEventListener('change', () => {
            saveProgress(true);
            currentEpisode = Number(el.episodeSelect.value);
            applyEpisode(true);
            saveTitleResume(0);
            partySendState();
        });

        el.voiceSelect.addEventListener('change', () => {
            const group = currentEpisodeGroup();
            const voice = group ? group.voices.find((item) => item.vkId === el.voiceSelect.value) : null;
            if (voice) {
                setPreferredVoice(voice.studio);
                currentVkId = voice.vkId;
                titleVoice = voice.studio || voice.label || '';
                currentVoice = titleVoice;
                saveProgress(true);

                const previousId = cacheId;
                cacheId = '';
                updateCacheBadge(null);

                requestSources(voice.vkId, false);
                partySendState();
            }
        });

        el.qualitySelect.addEventListener('change', () => {
            const height = Number(el.qualitySelect.value);
            const quality = qualities.find((item) => Number(item.height) === height);
            if (!quality) {
                return;
            }

            currentQuality = quality;
            if (failedQualities) {
                failedQualities.delete(height);
            }

            cacheId = '';
            updateCacheBadge(null);

            if (hls && Number(quality.level) >= 0 && !playingLocal) {                hls.currentLevel = Number(quality.level);
                startPrefetch(quality);
                return;
            }

            playUrl(quality.url, true);
            startPrefetch(quality);
            partySendState();
        });

        el.video.addEventListener('play', updatePlayButton);
        el.video.addEventListener('pause', () => {
            updatePlayButton();
            document.body.classList.remove('is-idle');
            el.controls.classList.add('is-active');
            saveProgress(true);
        });
        el.video.addEventListener('volumechange', updateVolumeUi);

        el.video.addEventListener('loadedmetadata', () => {
            el.timeTotal.textContent = formatTime(el.video.duration);
            showSpinner(false);
        });

        el.video.addEventListener('timeupdate', () => {
            const duration = el.video.duration || 0;
            if (duration > 0) {
                el.seek.value = String(Math.round((el.video.currentTime / duration) * 1000));
                setRangeFill(el.seek, el.video.currentTime / duration);
            }

            el.timeCurrent.textContent = formatTime(el.video.currentTime);
            saveProgress(false);
        });

        el.video.addEventListener('waiting', () => showSpinner(true));
        el.video.addEventListener('playing', () => {
            showSpinner(false);
            hideError();
        });

        el.video.addEventListener('canplay', () => showSpinner(false));

        el.video.addEventListener('error', () => {
            if (el.video.error) {
                const text = 'Не удалось воспроизвести видео. Пробуем другую озвучку или источник.';
                if (tryNextQuality()) {
                    return;
                }

                showError(text);
                notifyFailure(text);
            }
        });

        el.video.addEventListener('ended', () => {
            markEpisodeWatched();
            saveProgress(true);

            // Серия просмотрена — освобождаем место в кэше.
            if (cacheId) {
                Bridge.send('media.drop', { id: cacheId });
            }

            cacheId = '';
            updateCacheBadge(null);

            const position = episodePosition();
            if (position.index >= 0 && position.index < position.total - 1) {
                goToEpisode(position.index + 1);
            }
        });

        document.addEventListener('keydown', (event) => {
            if (el.playerView.hidden) {
                return;
            }

            const target = event.target;
            const tag = target && target.tagName;
            const textField = target && (target.isContentEditable ||
                tag === 'TEXTAREA' ||
                (tag === 'INPUT' && /^(text|search|email|password|url|tel|number)$/i.test(target.type || 'text')));

            if (textField) {
                return;
            }

            // Пробел работает как play/pause даже если фокус на кнопке,
            // селекте или ползунке плеера — в том числе в полноэкранном режиме.
            if (event.code === 'Space' || event.key === ' ') {
                event.preventDefault();
                if (!event.repeat) {
                    el.playBtn.click();
                    showControls();
                }

                return;
            }

            if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') {
                return;
            }

            switch (event.key) {
                case 'k':
                    event.preventDefault();
                    el.playBtn.click();
                    showControls();
                    break;
                case 'ArrowLeft':
                    event.preventDefault();
                    el.video.currentTime = Math.max(0, el.video.currentTime - 10);
                    showControls();
                    break;
                case 'ArrowRight':
                    event.preventDefault();
                    el.video.currentTime = Math.min(el.video.duration || 0, el.video.currentTime + 10);
                    showControls();
                    break;
                case 'ArrowUp':
                    event.preventDefault();
                    el.video.muted = false;
                    el.video.volume = Math.min(1, el.video.volume + 0.05);
                    updateVolumeUi();
                    break;
                case 'ArrowDown':
                    event.preventDefault();
                    el.video.volume = Math.max(0, el.video.volume - 0.05);
                    updateVolumeUi();
                    break;
                case 'm':
                    el.muteBtn.click();
                    break;
                case 'f':
                    toggleFullscreen();
                    break;
                case 'Escape':
                    if (document.body.classList.contains('is-fullscreen')) {
                        setFullscreen(false);
                    } else if (!document.fullscreenElement) {
                        options.onBack();
                    }
                    break;
            }
        });

        window.addEventListener('beforeunload', () => saveProgress(true));
    }

    function toggleFullscreen() {
        setFullscreen(!document.body.classList.contains('is-fullscreen'));
    }

    // Обновляет только оформление (без команды окну): используется и при
    // выходе из полноэкранного режима по Alt+Tab со стороны приложения.
    function applyFullscreenUi(on) {
        if (!el) {
            return;
        }

        document.body.classList.toggle('is-fullscreen', !!on);
        if (!on) {
            document.body.classList.remove('is-idle');
        } else {
            showControls();
        }

        if (el && el.fsBtn) {
            el.fsBtn.setAttribute('aria-label', on ? 'Выйти из полноэкранного режима' : 'Во весь экран');
        }
    }

    function setFullscreen(on) {
        applyFullscreenUi(on);
        Bridge.send('window.fullscreen', { on: on });
    }

    /* ------------------------- Страница тайтла (Shikimori) ------------------------- */

    const ABOUT_KINDS = {
        tv: 'ТВ',
        movie: 'Фильм',
        ova: 'OVA',
        ona: 'ONA',
        special: 'Спешл'
    };

    let aboutCoverTimer = 0;

    function clearAbout() {
        if (!el.about) {
            return;
        }

        clearInterval(aboutCoverTimer);
        aboutCoverTimer = 0;
        el.about.hidden = true;

        [el.aboutCover, el.aboutInfo, el.aboutRelatedList, el.aboutStaffList, el.aboutCharsList]
            .forEach((node) => {
                if (node) {
                    node.innerHTML = '';
                }
            });

        [el.aboutRelated, el.aboutStaff, el.aboutChars].forEach((node) => {
            if (node) {
                node.hidden = true;
            }
        });

        if (el.descBlock) {
            el.descBlock.hidden = true;
        }

        if (el.descText) {
            el.descText.textContent = '';
        }
    }

    function aboutCovers() {
        const covers = [];
        const push = (url) => {
            const value = String(url || '').trim();
            if (value && covers.indexOf(value) < 0) {
                covers.push(value);
            }
        };

        if (request && request.item) {
            push(request.item.coverUrl);
            (request.item.sources || []).forEach((source) => push(source.coverUrl));
        }

        (request && request.sources || []).forEach((source) => push(source.coverUrl));
        return covers;
    }

    function renderAboutCover() {
        if (!el.aboutCover) {
            return;
        }

        const covers = aboutCovers();
        el.aboutCover.innerHTML = '';
        clearInterval(aboutCoverTimer);
        aboutCoverTimer = 0;

        if (covers.length === 0) {
            return;
        }

        const img = document.createElement('img');
        img.className = 'about__cover-img';
        img.src = covers[0];
        img.alt = info && info.title ? info.title : '';
        el.aboutCover.appendChild(img);

        if (covers.length > 1) {
            let index = 0;
            aboutCoverTimer = setInterval(() => {
                if (!el.about || el.about.hidden) {
                    return;
                }

                index = (index + 1) % covers.length;
                img.style.opacity = '0';
                setTimeout(() => {
                    img.src = covers[index];
                    img.style.opacity = '1';
                }, 220);
            }, 4000);
        }
    }

    function renderAboutInfo(meta) {
        if (!el.aboutInfo) {
            return;
        }

        const fallbackEpisode = maxEpisodeNumber();
        const context = (request && request.item) || {
            episode: fallbackEpisode > 0 ? fallbackEpisode + ' серия' : ''
        };

        el.aboutInfo.innerHTML = meta && window.AppShiki && window.AppShiki.infoHtml
            ? window.AppShiki.infoHtml(meta, context)
            : '';
    }

    function renderAboutPage(page) {
        if (!page) {
            return;
        }

        if (el.aboutRelated && el.aboutRelatedList) {
            el.aboutRelatedList.innerHTML = '';
            el.aboutRelated.hidden = !(page.related && page.related.length > 0);

            (page.related || []).forEach((item) => {
                const row = document.createElement('div');
                row.className = 'about-row';

                const img = document.createElement('img');
                img.className = 'about-row__img';
                img.src = item.image || '';
                img.alt = '';

                const body = document.createElement('div');
                body.className = 'about-row__body';

                const title = document.createElement('div');
                title.className = 'about-row__title';
                title.textContent = item.title;

                const meta = document.createElement('div');
                meta.className = 'about-row__meta';
                meta.textContent = [item.relation, ABOUT_KINDS[item.kind] || item.kind, item.year]
                    .filter(Boolean).join(' · ');

                body.appendChild(title);
                body.appendChild(meta);
                row.appendChild(img);
                row.appendChild(body);
                el.aboutRelatedList.appendChild(row);
            });
        }

        if (el.aboutStaff && el.aboutStaffList) {
            el.aboutStaffList.innerHTML = '';
            el.aboutStaff.hidden = !(page.staff && page.staff.length > 0);

            (page.staff || []).forEach((person) => {
                const row = document.createElement('div');
                row.className = 'about-row';

                const img = document.createElement('img');
                img.className = 'about-row__img about-row__img--person';
                img.src = person.image || '';
                img.alt = '';

                const body = document.createElement('div');
                body.className = 'about-row__body';

                const name = document.createElement('div');
                name.className = 'about-row__title';
                name.textContent = person.name;

                const role = document.createElement('div');
                role.className = 'about-row__meta';
                role.textContent = person.role || '';

                body.appendChild(name);
                body.appendChild(role);
                row.appendChild(img);
                row.appendChild(body);
                el.aboutStaffList.appendChild(row);
            });
        }

        if (el.aboutChars && el.aboutCharsList) {
            el.aboutCharsList.innerHTML = '';
            el.aboutChars.hidden = !(page.characters && page.characters.length > 0);

            (page.characters || []).forEach((character) => {
                const card = document.createElement('div');
                card.className = 'about-char';

                const img = document.createElement('img');
                img.className = 'about-char__img';
                img.src = character.image || '';
                img.alt = '';

                const name = document.createElement('div');
                name.className = 'about-char__name';
                name.textContent = character.name;

                card.appendChild(img);
                card.appendChild(name);
                el.aboutCharsList.appendChild(card);
            });
        }
    }

    function renderAbout() {
        if (!el.about || !info) {
            return;
        }

        el.about.hidden = false;
        renderAboutCover();

        if (!window.AppShiki) {
            return;
        }

        const title = info.title;
        const applyMeta = () => {
            const meta = window.AppShiki.get(title);
            if (!meta) {
                return false;
            }

            renderAboutInfo(meta);

            if (meta.image && el.aboutCover && !el.aboutCover.querySelector('img')) {
                const img = document.createElement('img');
                img.className = 'about__cover-img';
                img.src = meta.image;
                img.alt = title;
                el.aboutCover.appendChild(img);
            }

            window.AppShiki.loadPage(title, (page) => {
                if (info && info.title === title) {
                    renderAboutPage(page);
                }
            });
            return true;
        };

        if (!applyMeta()) {
            window.AppShiki.ensure([(request && request.item) || {
                title: title,
                sources: (request && request.sources) || []
            }]);
            let tries = 8;
            const waitMeta = () => {
                if (!info || info.title !== title) {
                    return;
                }

                if (applyMeta()) {
                    return;
                }

                if (tries-- > 0) {
                    setTimeout(waitMeta, 1200);
                }
            };

            waitMeta();
        }
    }

    const PlayerView = {
        init(customOptions) {
            options = Object.assign(options, customOptions || {});
            el = {
                playerView: document.getElementById('playerView'),
                stage: document.getElementById('stage'),
                video: document.getElementById('video'),
                embedFrame: document.getElementById('embedFrame'),
                spinner: document.getElementById('spinner'),
                stageError: document.getElementById('stageError'),
                stageErrorTitle: document.getElementById('stageErrorTitle'),
                stageErrorText: document.getElementById('stageErrorText'),
                retryBtn: document.getElementById('retryBtn'),
                switchSourceBtn: document.getElementById('switchSourceBtn'),
                controls: document.getElementById('controls'),
                seek: document.getElementById('seek'),
                seekPreview: document.getElementById('seekPreview'),
                seekPreviewCanvas: document.getElementById('seekPreviewCanvas'),
                seekPreviewTime: document.getElementById('seekPreviewTime'),
                playBtn: document.getElementById('playBtn'),
                prevBtn: document.getElementById('prevBtn'),
                nextBtn: document.getElementById('nextBtn'),
                timeCurrent: document.getElementById('timeCurrent'),
                timeTotal: document.getElementById('timeTotal'),
                muteBtn: document.getElementById('muteBtn'),
                volume: document.getElementById('volume'),
                pipBtn: document.getElementById('pipBtn'),
                fsBtn: document.getElementById('fsBtn'),
                epBadge: document.getElementById('epBadge'),
                seasonSelect: document.getElementById('seasonSelect'),
                episodeSelect: document.getElementById('episodeSelect'),
                voiceSelect: document.getElementById('voiceSelect'),
                qualitySelect: document.getElementById('qualitySelect'),
                playerSourceSelect: document.getElementById('playerSourceSelect'),
                title: document.getElementById('playerTitle'),
                sub: document.getElementById('playerSub'),
                siteLink: document.getElementById('siteLink'),
                shareBtn: document.getElementById('shareBtn'),
                backBtn: document.getElementById('backBtn'),
                bmBtn: document.getElementById('bmBtn'),
                cacheBadge: document.getElementById('cacheBadge'),
                descBlock: document.getElementById('playerDescBlock'),
                descText: document.getElementById('playerDescText'),
                about: document.getElementById('playerAbout'),
                aboutCover: document.getElementById('aboutCover'),
                aboutInfo: document.getElementById('aboutInfo'),
                aboutRelated: document.getElementById('aboutRelated'),
                aboutRelatedList: document.getElementById('aboutRelatedList'),
                aboutStaff: document.getElementById('aboutStaff'),
                aboutStaffList: document.getElementById('aboutStaffList'),
                aboutChars: document.getElementById('aboutChars'),
                aboutCharsList: document.getElementById('aboutCharsList')
            };

            el.playBtn.innerHTML = ICONS.play;
            el.prevBtn.innerHTML = ICONS.prev;
            el.nextBtn.innerHTML = ICONS.next;
            el.muteBtn.innerHTML = ICONS.volumeHigh;
            el.fsBtn.innerHTML = ICONS.fullscreen;
            el.pipBtn.innerHTML = ICONS.pip;
            el.pipBtn.hidden = !document.pictureInPictureEnabled;
            el.bmBtn.innerHTML = ICONS.bookmark;

            try {
                const volume = Number(localStorage.getItem(STORAGE_VOLUME));
                el.video.volume = Number.isFinite(volume) && volume >= 0 && volume <= 1 ? volume : 1;
            } catch (error) {
                el.video.volume = 1;
            }

            updateVolumeUi();
            updatePlayButton();
            bindEvents();

            el.backBtn.addEventListener('click', () => options.onBack());
            el.bmBtn.addEventListener('click', () => {
                if (!info || !window.AppBookmarks) {
                    return;
                }

                const id = bookmarkId();
                if (!id) {
                    return;
                }

                const entry = {
                    id: id,
                    title: info.title,
                    coverUrl: request && request.item ? request.item.coverUrl : '',
                    episode: request && request.item ? request.item.episode : (maxEpisodeNumber() + ' серия'),
                    episodeCount: maxEpisodeNumber(),
                    watched: currentEpisode,
                    sources: request && request.item && request.item.sources && request.item.sources.length
                        ? request.item.sources
                        : [{ sourceId: info.sourceId, sourceName: info.sourceName, url: info.siteUrl }],
                    addedAt: Date.now(),
                    sortAt: Date.now()
                };

                const active = window.AppBookmarks.toggle(entry);
                el.bmBtn.classList.toggle('is-active', active);
                el.bmBtn.setAttribute('aria-label', active ? 'Убрать из закладок' : 'Добавить в закладки');
            });
            el.siteLink.addEventListener('click', () => {
                if (info && info.siteUrl) {
                    Bridge.send('app.openExternal', { url: info.siteUrl });
                }
            });

            el.shareBtn.addEventListener('click', copyShareLink);
        },

        open(nextRequest) {
            if (info) {
                saveProgress(true);
            }

            request = nextRequest;
            info = null;
            qualities = [];
            currentVkId = null;
            currentVoice = '';
            titleVoice = '';
            currentSeason = 1;
            currentEpisode = 1;
            pendingResume = null;
            pendingTitleResume = null;
            partyTarget = null;
            partySeek = 0;
            pendingPartyState = null;
            partySuppressUntil = 0;
            lastSave = 0;

            clearAbout();
            currentQuality = null;
            playingLocal = false;

            destroyHls();
            cacheId = '';
            updateCacheBadge(null);
            el.descBlock.hidden = true;
            el.descText.textContent = '';

            document.body.classList.remove('is-embed');
            document.body.classList.remove('is-announcement');
            el.embedFrame.hidden = true;
            el.embedFrame.src = 'about:blank';

            hideError();
            showSpinner(true);
            el.video.pause();
            el.video.removeAttribute('src');
            el.video.load();

            el.title.textContent = request.item ? request.item.title : 'Загрузка…';
            const pendingSource = (request.sources || []).find((source) => source.sourceId === request.sourceId);
            el.sub.textContent = pendingSource
                ? pendingSource.sourceName
                : (request.item && request.item.episode ? request.item.episode : '');
            el.video.poster = request.item && request.item.coverUrl ? request.item.coverUrl : '';
            el.timeCurrent.textContent = '0:00';
            el.timeTotal.textContent = '0:00';
            el.seek.value = '0';
            setRangeFill(el.seek, 0);
            updatePlayButton();

            clearSelect(el.seasonSelect);
            clearSelect(el.episodeSelect);
            clearSelect(el.voiceSelect);
            clearSelect(el.qualitySelect);
            renderPlayerSources(request.sources || [], request.sourceId, request.detailUrl);
            updateBookmarkUi();

            Bridge.send('player.open', {
                sourceId: request.sourceId,
                detailUrl: request.detailUrl,
                title: request.item ? request.item.title : '',
                coverUrl: request.item ? request.item.coverUrl : '',
                titleSeason: request.item ? (seasonNumberFromTitle(request.item.title) || 0) : 0,
                sources: (request.sources || [])
                    .filter((source) => source && source.sourceId && source.url)
                    .map((source) => ({ sourceId: source.sourceId, url: source.url }))
            });
        },

        handleInfo(message) {
            if (!el || el.playerView.hidden) {
                return;
            }

            info = message;
            externalSeasons = [];
            destroyPreview();
            rememberResumeSource();
            el.title.textContent = info.title || 'Без названия';
            updateBookmarkUi();
            renderAbout();

            const applyDescription = (text) => {
                const value = String(text || '').trim();
                el.descText.textContent = value;
                el.descBlock.hidden = value.length === 0;
            };

            let description = (info.description || '').trim();

            // Описание берём с Shikimori, если тайтл там найден.
            if (window.AppShiki) {
                const cached = window.AppShiki.description(info.title);
                if (cached) {
                    description = cached;
                } else {
                    const title = info.title;
                    window.AppShiki.loadDescription(title, (text) => {
                        if (text && info && info.title === title) {
                            applyDescription(text);
                        }
                    });
                }
            }

            applyDescription(description);

            const embed = !!info.embedUrl;
            document.body.classList.toggle('is-embed', embed);

            const announcement = !!info.announcement;
            document.body.classList.toggle('is-announcement', announcement);

            if (announcement) {
                el.video.pause();
                el.video.removeAttribute('src');
                el.video.load();
                el.embedFrame.hidden = true;
                el.embedFrame.src = 'about:blank';
                el.sub.textContent = [info.sourceName, 'анонс'].filter(Boolean).join(' · ');
                showNotice('Добавьте в закладки, чтобы узнать о выходе');
                return;
            }

            if (info.blocked) {
                el.video.pause();
                el.video.removeAttribute('src');
                el.video.load();
                el.embedFrame.hidden = true;
                el.embedFrame.src = 'about:blank';
                el.sub.textContent = [info.sourceName, 'недоступно в РФ'].filter(Boolean).join(' · ');
                showBlocked(info.blockedReason);
                return;
            }

            if (info.notice) {
                el.video.pause();
                el.video.removeAttribute('src');
                el.video.load();
                el.embedFrame.hidden = true;
                el.embedFrame.src = 'about:blank';
                el.sub.textContent = [info.sourceName, 'нет видео'].filter(Boolean).join(' · ');
                showNotice(info.notice, 'Видео пока нет');
                notifyFailure(info.notice);
                return;
            }

            if (embed) {
                const embedUrl = safeEmbedUrl(info.embedUrl);
                if (!embedUrl) {
                    showError('Источник вернул некорректный адрес встроенного плеера.');
                    return;
                }

                el.video.pause();
                el.video.removeAttribute('src');
                el.video.load();
                el.embedFrame.src = embedUrl;
                el.embedFrame.hidden = false;
                el.sub.textContent = [info.sourceName, 'встроенный плеер'].filter(Boolean).join(' · ');
                showSpinner(false);
                hideError();
            } else {
                el.embedFrame.hidden = true;
                el.embedFrame.src = 'about:blank';
                el.sub.textContent = [info.sourceName, info.isSerial ? 'сериал' : 'фильм'].filter(Boolean).join(' · ');
            }

            if (!info.episodes || info.episodes.length === 0) {
                if (!embed) {
                    const text = 'Источник не вернул список серий.';
                    showError(text);
                    notifyFailure(text);
                } else {
                    notifyReady();
                }

                return;
            }

            notifyReady();

            // Возвращаемся на серию и момент, где пользователь остановился.
            // Для ссылки «Поделиться» приоритет — переданные серия и озвучка.
            let shared = null;
            if (sharedResume) {
                if (!sharedResume.sourceId || sharedResume.sourceId === message.sourceId) {
                    shared = sharedResume;
                }

                sharedResume = null;
            }

            const resume = shared
                ? { s: shared.season, e: shared.episode, vn: shared.voice }
                : loadTitleResume();
            let target = info.episodes[0];
            if (resume) {
                const found = info.episodes.find((episode) =>
                    Number(episode.season) === Number(resume.s) &&
                    Number(episode.episode) === Number(resume.e));
                if (found) {
                    target = found;
                }
            }

            pendingTitleResume = resume;
            titleVoice = resume && resume.vn ? resume.vn : '';
            currentVoice = titleVoice;
            currentSeason = target.season;
            currentEpisode = target.episode;

            renderSeasons();
            renderEpisodes();
            applyEpisode(false);

            let openedFromParty = false;
            if (pendingPartyState && partyStateMatchesInfo(pendingPartyState)) {
                const state = pendingPartyState;
                pendingPartyState = null;
                openedFromParty = applyPartyState(state);
            }

            if (!openedFromParty && window.Party &&
                typeof window.Party.isActive === 'function' && window.Party.isActive() &&
                !(typeof window.Party.isApplyingRemote === 'function' && window.Party.isApplyingRemote())) {
                partySendState();
            }
        },

        handleSources(message) {
            if (!el || el.playerView.hidden) {
                return;
            }

            if (message.embedUrl) {
                const embedUrl = safeEmbedUrl(message.embedUrl);
                if (!embedUrl) {
                    notifyFailure('Источник вернул некорректный адрес встроенного плеера.');
                    return;
                }

                document.body.classList.remove('is-announcement');
                document.body.classList.add('is-embed');
                if (message.sourceId) {
                    info.sourceId = message.sourceId;
                }
                el.embedFrame.src = embedUrl;
                el.embedFrame.hidden = false;
                showSpinner(false);
                hideError();
                notifyReady();
                return;
            }

            // Вернулись с встроенного плеера на нативный поток (другая озвучка).
            if (isEmbedMode()) {
                document.body.classList.remove('is-embed');
                el.embedFrame.hidden = true;
                el.embedFrame.src = 'about:blank';
            }

            if (message.sourceId) {
                info.sourceId = message.sourceId;
            }

            qualities = (message.qualities || []).slice();
            failedQualities = null;
            if (qualities.length === 0) {
                const text = 'Не удалось получить видеопоток. Возможно, серия ещё не загружена.';
                showError(text);
                notifyFailure(text);
                return;
            }

            document.body.classList.remove('is-announcement');

            const selected = applyQualities();
            currentQuality = selected;

            const candidates = qualities.map((quality) => {
                const key = cacheIdFor(quality);
                return { id: key.id, level: key.level, height: Number(quality.height), quality: quality };
            });

            // Сначала ищем готовую копию любой озвучки/качества: если
            // серия уже скачана, плеер стартует с диска без интернета.
            lookupCache(candidates).then((found) => {
                if (!el || el.playerView.hidden || currentQuality !== selected) {
                    return;
                }

                if (found.length > 0) {
                    const best = found.reduce((top, entry) =>
                        entry.height > top.height ? entry : top, found[0]);

                    currentQuality = best.quality;
                    cacheId = best.id;
                    selectQualityOption(best.height);
                    updateCacheBadge(100, 0, true);
                    playUrl(best.url, pendingTime > 0);
                    showControls();
                    return;
                }

                startPrefetch(selected, true).then((localUrl) => {
                    if (!el || el.playerView.hidden || currentQuality !== selected) {
                        return;
                    }

                    playUrl(localUrl || selected.url, pendingTime > 0);
                    showControls();
                });
            });
        },

        handleError(message) {
            if (!el || el.playerView.hidden) {
                return;
            }

            const text = message.message || 'Ошибка загрузки плеера.';
            showError(text);
            notifyFailure(text);
        },

        handleMediaLookup(message) {
            applyCacheLookup(message);
        },

        handleMediaProgress(message) {
            if (!el || !cacheId || message.id !== cacheId) {
                return;
            }

            const percent = message.total > 0
                ? Math.round((message.downloaded / message.total) * 100)
                : 0;

            updateCacheBadge(Math.min(99, percent), message.total, false, message.downloaded);
        },

        handleMediaAbsent(message) {
            if (!cacheId || message.id !== cacheId) {
                return;
            }

            const resolveLocal = takePrefetchLocal(message.id);
            if (resolveLocal) {
                resolveLocal('');
            }
        },

        handleMediaReady(message) {
            if (!el || !cacheId || message.id !== cacheId || !message.url) {
                return;
            }

            updateCacheBadge(100, 0, true);

            // Если старт плеера ещё ждёт локальную копию — отдаём её туда,
            // чтобы сразу начать с диска, а не переключаться на ходу.
            const resolveLocal = takePrefetchLocal(message.id);
            if (resolveLocal) {
                resolveLocal(message.url);
                return;
            }

            if (el.video.src && el.video.src.indexOf('media.animeagg.local') >= 0) {
                return;
            }

            // Переключились на локальную копию — превью тоже берём с диска.
            setPreviewSource(message.url);

            const wasPlaying = !el.video.paused;
            const time = el.video.currentTime;

            if (/\.m3u8($|\?)/i.test(message.url)) {
                if (!window.Hls || !window.Hls.isSupported()) {
                    return;
                }

                destroyHls();
                hls = new window.Hls({
                    enableWorker: true,
                    lowLatencyMode: false,
                    backBufferLength: 120
                });

                hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
                    playingLocal = true;
                    if (time > 0) {
                        try {
                            el.video.currentTime = time;
                        } catch (error) {
                            /* noop */
                        }
                    }

                    if (wasPlaying) {
                        el.video.play().catch(() => {});
                    }
                });

                hls.loadSource(message.url);
                hls.attachMedia(el.video);
                return;
            }

            el.video.src = message.url;
            el.video.load();

            const restore = () => {
                if (time > 0) {
                    try {
                        el.video.currentTime = time;
                    } catch (error) {
                        /* noop */
                    }
                }

                if (wasPlaying) {
                    el.video.play().catch(() => {});
                }

                el.video.removeEventListener('loadedmetadata', restore);
            };

            el.video.addEventListener('loadedmetadata', restore);
        },

        handleMediaError(message) {
            if (!el || !cacheId || message.id !== cacheId) {
                return;
            }

            updateCacheBadge(null);
        },

        pause() {
            if (el && el.video && !el.video.paused) {
                el.video.pause();
            }
        },

        syncFullscreen(on) {
            applyFullscreenUi(on);
        },

        setExternalSeasons(list) {
            externalSeasons = Array.isArray(list) ? list.slice() : [];
            if (info) {
                renderSeasons();
            }
        },

        setSharedResume(data) {
            sharedResume = data && data.detailUrl
                ? {
                    sourceId: String(data.sourceId || ''),
                    detailUrl: String(data.detailUrl || ''),
                    voice: String(data.voice || ''),
                    season: Number(data.season) || 1,
                    episode: Number(data.episode) || 1
                }
                : null;
        },

        getPartyState() {
            return getPartyState();
        },

        applyPartyState(state) {
            return applyPartyState(state);
        },

        applyPartyControl(control) {
            applyPartyControl(control);
        },

        seasonNumber(title) {
            return seasonNumberFromTitle(title);
        },

        currentPosition() {
            return {
                season: currentSeason,
                episode: currentEpisode
            };
        },

        reset() {
            if (document.body.classList.contains('is-fullscreen')) {
                setFullscreen(false);
            }

            destroyHls();
            destroyPreview();
            externalSeasons = [];
            playingLocal = false;
            cacheId = '';
            updateCacheBadge(null);
            saveProgress(true);
            clearAbout();
            el.video.pause();
            el.video.removeAttribute('src');
            el.video.load();
            document.body.classList.remove('is-embed');
            document.body.classList.remove('is-idle');
            if (el.embedFrame) {
                el.embedFrame.hidden = true;
                el.embedFrame.src = 'about:blank';
            }

            info = null;
            request = null;
            qualities = [];
            currentVkId = null;
            hideError();
        }
    };

    window.PlayerView = PlayerView;

    window.AppShare = {
        encode(data) {
            try {
                const payload = [
                    String((data && data.sourceId) || ''),
                    String((data && data.detailUrl) || '').replace(/^https?:\/\//i, ''),
                    String((data && data.voice) || ''),
                    Number(data && data.season) || 1,
                    Number(data && data.episode) || 1
                ];

                if (data && data.partyHost) {
                    payload.push(String(data.partyHost));
                    payload.push(String(data.partySecret || ''));
                    payload.push(String(data.partyRoom || ''));
                }

                const bytes = new TextEncoder().encode(JSON.stringify(payload));
                let binary = '';
                bytes.forEach((byte) => {
                    binary += String.fromCharCode(byte);
                });

                return 'animeagg://open/' + btoa(binary)
                    .replace(/\+/g, '-')
                    .replace(/\//g, '_')
                    .replace(/=+$/, '');
            } catch (error) {
                return '';
            }
        },

        decode(text) {
            try {
                const raw = String(text || '').trim();
                let token = raw;

                const protocol = raw.match(/^animeagg:\/\/(?:open\/)?(.+)$/i);
                if (protocol) {
                    token = protocol[1];
                }

                token = token.replace(/^agg:/i, '').replace(/\/+$/, '');
                if (!/^[A-Za-z0-9_-]+$/.test(token)) {
                    return null;
                }

                let base64 = token.replace(/-/g, '+').replace(/_/g, '/');
                while (base64.length % 4 !== 0) {
                    base64 += '=';
                }

                const binary = atob(base64);
                const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
                const data = JSON.parse(new TextDecoder().decode(bytes));

                if (!Array.isArray(data) || data.length < 3) {
                    return null;
                }

                const sourceId = String(data[0] || '');
                let detailUrl = String(data[1] || '');
                if (!/^https?:\/\//i.test(detailUrl)) {
                    detailUrl = detailUrl.indexOf('//') === 0 ? 'https:' + detailUrl : 'https://' + detailUrl;
                }

                if (!sourceId || !detailUrl) {
                    return null;
                }

                const hosts = {
                    animego: /^(?:www\.)?animego\.me$/i,
                    aniliberty: /^(?:www\.)?aniliberty\.(?:top|club|org)$/i,
                    animevost: /^(?:(?:www\.)?animevost\.(?:su|org|lol|tv)|v\d+\.vost\.pw)$/i,
                    dreamerscast: /^(?:www\.)?dreamerscast\.com$/i
                };

                let parsed;
                try {
                    parsed = new URL(detailUrl);
                } catch (error) {
                    return null;
                }

                const allowed = hosts[sourceId];
                if (!allowed || !/^https?:$/.test(parsed.protocol) || !allowed.test(parsed.hostname)) {
                    return null;
                }

                return {
                    sourceId: sourceId,
                    detailUrl: detailUrl,
                    voice: String(data[2] || ''),
                    season: Number(data[3]) || 1,
                    episode: Number(data[4]) || 1,
                    partyHost: data[5] ? String(data[5]) : '',
                    partySecret: data[6] ? String(data[6]) : '',
                    partyRoom: data[7] ? String(data[7]) : ''
                };
            } catch (error) {
                return null;
            }
        }
    };
})();
