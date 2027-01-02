/* =========================================================
   Совместный просмотр.

   Транспорт:
   - сигнализация WebRTC — MQTT over WSS (публичный брокер);
   - сам обмен командами — WebRTC DataChannel (DTLS);
   - видео не передаётся, каждый играет со своего источника.

   Безопасность:
   - комната имеет случайный ID и случайный ключ;
   - ключ лежит только в ссылке и не уходит в сигнализацию;
   - сигнальные SDP/ICE-пакеты шифруются AES-GCM ключом комнаты;
   - подключение гостя подтверждается HMAC-челленджем;
   - DataChannel дополнительно проверяет HMAC-ключ в обе стороны;
   - принимаются только сообщения приложения и известные действия;
   - проверяются размеры, частота, номера серий и URL источников.
   Схема:
   - звезда: хост держит отдельное P2P-соединение с каждым гостем;
   - в комнате до 8 человек (хост + 7 гостей);
   - команды гостей проходят через хоста и рассылаются остальным;
   - если хост отключился, гости выбирают нового хоста из общего списка,
     а старый хост может вернуться по той же ссылке как гость.
    ========================================================= */

(function () {
    'use strict';

    const APP_ID = 'animeagg-party-v1';
    const BROKERS = [
        'wss://broker.hivemq.com:8884/mqtt',
        'wss://broker.emqx.io:8084/mqtt',
        'wss://test.mosquitto.org:8081/mqtt'
    ];
    const ROUTE_KEY = 'animeagg.party.route.v1';
    let brokerOrder = BROKERS.slice();

    /// Последний удачный брокер пробуем первым, остальные — как резерв.
    function resetBrokerOrder() {
        let preferred = '';
        try {
            preferred = localStorage.getItem(ROUTE_KEY) || '';
        } catch (error) {
            preferred = '';
        }

        brokerOrder = preferred && BROKERS.indexOf(preferred) >= 0
            ? [preferred].concat(BROKERS.filter((url) => url !== preferred))
            : BROKERS.slice();
    }

    function rememberBroker(url) {
        if (!url || BROKERS.indexOf(url) < 0) {
            return;
        }

        try {
            localStorage.setItem(ROUTE_KEY, url);
        } catch (error) {
            /* noop */
        }
    }
    const TOPIC_PREFIX = 'animeagg/party/v1/';
    const HEARTBEAT_MS = 5000;
    const CONNECT_TIMEOUT_MS = 20000;
    const JOIN_RETRY_MS = 4000;
    const MAX_MESSAGE = 32768;
    const RATE_WINDOW_MS = 10000;
    const RATE_LIMIT = 60;

    const ICE = {
        iceServers: [
            {
                urls: [
                    'stun:stun.l.google.com:19302',
                    'stun:stun1.l.google.com:19302',
                    'stun:stun.cloudflare.com:3478'
                ]
            },
            {
                urls: 'turn:openrelay.metered.ca:80',
                username: 'openrelayproject',
                credential: 'openrelayproject'
            },
            {
                urls: 'turn:openrelay.metered.ca:3478',
                username: 'openrelayproject',
                credential: 'openrelayproject'
            },
            {
                urls: 'turn:openrelay.metered.ca:443',
                username: 'openrelayproject',
                credential: 'openrelayproject'
            },
            {
                urls: 'turn:openrelay.metered.ca:443?transport=tcp',
                username: 'openrelayproject',
                credential: 'openrelayproject'
            }
        ]
    };

    let clients = new Map();
    let brokerIndex = 0;
    let ntfyActive = false;
    let ntfyTimer = 0;
    let ntfySeen = new Set();
    let role = '';
    let roomId = '';
    let hostId = '';
    let myId = '';
    let leaderId = '';
    let roomSecret = '';
    let signalKey = null;
    let topic = '';
    let peers = new Map();
    let lastOffers = new Map();
    let roster = new Set();
    let relayGuests = new Set();
    let relayActive = false;
    let relayTimer = 0;
    let active = false;
    let recovering = false;
    let recoveryCandidates = [];
    let recoveryIndex = 0;
    let recoveryTimer = 0;
    let hostWatch = 0;
    let lastHostSeen = 0;
    let link = '';
    let heartbeat = 0;
    let joinTimer = 0;
    let connectTimer = 0;
    let seen = new Set();
    let ui = null;
    let applyingRemote = false;
    let applyingRemoteTimer = 0;

    // Хост + до 7 гостей. Больше P2P-соединений на публичном брокере
    // и слабых машинах начинает мешать стабильности.
    const MAX_GUESTS = 7;

    function $(id) {
        return document.getElementById(id);
    }

    function partyLog(event, details) {
        try {
            let payload = '';
            if (details !== undefined && details !== null) {
                payload = typeof details === 'string' ? details : JSON.stringify(details);
            }

            if (payload.length > 2000) {
                payload = payload.slice(0, 2000) + '…';
            }

            const version = $('appVersion') ? $('appVersion').textContent : '';
            if (window.Bridge && window.Bridge.send) {
                window.Bridge.send('app.partyLog', {
                    message: '[' + version + '] ' + event +
                        (payload ? ' ' + payload : '')
                });
            }
        } catch (error) {
            /* noop */
        }
    }

    function randomId(length) {
        const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
        let value = '';
        for (let i = 0; i < (length || 10); i += 1) {
            value += alphabet[Math.floor(Math.random() * alphabet.length)];
        }

        return value;
    }

    function randomToken(bytes) {
        if (!window.crypto || !window.crypto.getRandomValues) {
            return '';
        }

        const data = new Uint8Array(bytes || 24);
        window.crypto.getRandomValues(data);
        return toBase64Url(data);
    }

    function toBase64Url(bytes) {
        let binary = '';
        bytes.forEach((byte) => {
            binary += String.fromCharCode(byte);
        });

        return btoa(binary)
            .replace(/\+/g, '-')
            .replace(/\//g, '_')
            .replace(/=+$/, '');
    }

    function fromBase64Url(value) {
        let base64 = String(value || '').replace(/-/g, '+').replace(/_/g, '/');
        while (base64.length % 4 !== 0) {
            base64 += '=';
        }

        const binary = atob(base64);
        return Uint8Array.from(binary, (char) => char.charCodeAt(0));
    }

    async function hmac(secret, text) {
        const encoder = new TextEncoder();
        const key = await window.crypto.subtle.importKey(
            'raw',
            encoder.encode(secret),
            { name: 'HMAC', hash: 'SHA-256' },
            false,
            ['sign']
        );

        const signature = await window.crypto.subtle.sign('HMAC', key, encoder.encode(text));
        return toBase64Url(new Uint8Array(signature));
    }

    async function deriveSignalKey(secret, room) {
        const encoder = new TextEncoder();
        const digest = await window.crypto.subtle.digest(
            'SHA-256',
            encoder.encode(secret + '|' + room)
        );

        return window.crypto.subtle.importKey(
            'raw',
            digest,
            { name: 'AES-GCM' },
            false,
            ['encrypt', 'decrypt']
        );
    }

    async function encryptSignal(payload) {
        const iv = window.crypto.getRandomValues(new Uint8Array(12));
        const encoder = new TextEncoder();
        const encrypted = await window.crypto.subtle.encrypt(
            { name: 'AES-GCM', iv: iv },
            signalKey,
            encoder.encode(JSON.stringify(payload))
        );

        return {
            iv: toBase64Url(iv),
            data: toBase64Url(new Uint8Array(encrypted))
        };
    }

    async function decryptSignal(envelope) {
        const iv = fromBase64Url(envelope && envelope.iv);
        const data = fromBase64Url(envelope && envelope.d);
        const decrypted = await window.crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: iv },
            signalKey,
            data
        );

        return JSON.parse(new TextDecoder().decode(decrypted));
    }

    function safeEqual(a, b) {
        const left = String(a || '');
        const right = String(b || '');
        if (left.length !== right.length) {
            return false;
        }

        let diff = 0;
        for (let i = 0; i < left.length; i += 1) {
            diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
        }

        return diff === 0;
    }

    function text(value, max) {
        return String(value == null ? '' : value).slice(0, max || 200);
    }

    function number(value, min, max, fallback) {
        const parsed = Number(value);
        if (!Number.isFinite(parsed)) {
            return fallback;
        }

        return Math.max(min, Math.min(max, parsed));
    }

    function cleanUrl(value) {
        const url = text(value, 2000);
        return /^https?:\/\//i.test(url) ? url : '';
    }

    function cleanSource(raw) {
        if (!raw || typeof raw !== 'object') {
            return null;
        }

        const sourceId = text(raw.sourceId, 40);
        const url = cleanUrl(raw.url);
        const allowed = window.AppPartyAllowedSource
            ? window.AppPartyAllowedSource(sourceId, url)
            : false;

        if (!allowed) {
            return null;
        }

        return {
            sourceId: sourceId,
            sourceName: text(raw.sourceName, 80),
            url: url,
            episode: text(raw.episode, 40),
            status: text(raw.status, 40),
            year: text(raw.year, 8),
            season: text(raw.season, 20),
            coverUrl: cleanUrl(raw.coverUrl)
        };
    }

    function cleanItem(raw) {
        if (!raw || typeof raw !== 'object') {
            return null;
        }

        return {
            id: text(raw.id, 80),
            title: text(raw.title, 300),
            coverUrl: cleanUrl(raw.coverUrl),
            status: text(raw.status, 40),
            episode: text(raw.episode, 40),
            year: text(raw.year, 8),
            season: text(raw.season, 20),
            sources: Array.isArray(raw.sources)
                ? raw.sources.map(cleanSource).filter(Boolean).slice(0, 10)
                : []
        };
    }

    function cleanState(raw) {
        if (!raw || typeof raw !== 'object') {
            return null;
        }

        const state = {
            sourceId: text(raw.sourceId, 40),
            detailUrl: cleanUrl(raw.detailUrl),
            item: cleanItem(raw.item),
            title: text(raw.title, 300),
            season: Math.round(number(raw.season, 1, 10000, 1)),
            episode: Math.round(number(raw.episode, 1, 10000, 1)),
            voiceKey: text(raw.voiceKey, 200),
            voice: text(raw.voice, 200),
            time: number(raw.time, 0, 24 * 60 * 60, 0),
            paused: !!raw.paused,
            quality: Math.round(number(raw.quality, 0, 4320, 0))
        };

        const allowed = window.AppPartyAllowedSource
            ? window.AppPartyAllowedSource(state.sourceId, state.detailUrl)
            : false;

        return allowed ? state : null;
    }

    function cleanControl(raw) {
        if (!raw || typeof raw !== 'object') {
            return null;
        }

        const action = text(raw.action, 10);
        if (action !== 'play' && action !== 'pause' && action !== 'seek') {
            return null;
        }

        return {
            action: action,
            time: number(raw.time, 0, 24 * 60 * 60, 0),
            paused: !!raw.paused
        };
    }

    function playerState() {
        return window.PlayerView && typeof window.PlayerView.getPartyState === 'function'
            ? window.PlayerView.getPartyState()
            : null;
    }

    /// Управление комнатой действует только в её вкладке.
    function partyScopeActive() {
        return !window.AppPartyIsCurrentTab || window.AppPartyIsCurrentTab();
    }

    function setStatus(content) {
        const value = String(content || '');
        partyLog('status', value);
        if (ui && ui.status) {
            ui.status.textContent = value;
        }

        if (ui && ui.statusBox) {
            ui.statusBox.classList.toggle(
                'is-loading',
                /Подключа|Пробуем|Создаём|Устанавливаем|проверяем|переподключ|Ждём/i.test(value)
            );
        }
    }

    function setBadge(content) {
        if (!ui || !ui.badge) {
            return;
        }

        if (!content) {
            ui.badge.hidden = true;
            ui.badge.textContent = '';
            return;
        }

        ui.badge.hidden = false;
        ui.badge.textContent = content;
    }

    function showModal(show) {
        if (ui && ui.modal) {
            ui.modal.hidden = !show;
        }
    }

    function updateLink(value) {
        link = value || '';

        if (!ui) {
            return;
        }

        if (ui.linkWrap) {
            ui.linkWrap.hidden = !link;
        }

        if (ui.link) {
            ui.link.value = link;
        }

        if (ui.copy) {
            ui.copy.hidden = !link;
        }
    }

    function authedPeers() {
        return Array.from(peers.values()).filter((entry) =>
            entry && entry.connected && entry._authed);
    }

    function peerCount() {
        return authedPeers().length;
    }

    function sendToPeer(entry, message) {
        if (!entry || !entry.connected) {
            return;
        }

        try {
            entry.send(JSON.stringify(message));
        } catch (error) {
            /* noop */
        }
    }

    function endPeers(exceptId) {
        Array.from(peers.entries()).forEach(([id, entry]) => {
            if (exceptId && id === exceptId) {
                return;
            }

            peers.delete(id);
            try {
                entry.destroy();
            } catch (error) {
                /* noop */
            }
        });

        lastOffers.clear();
    }

    function broadcastRoster() {
        if (role !== 'host') {
            return;
        }

        const ids = rosterIds();
        const message = {
            t: 'roster',
            app: APP_ID,
            host: myId,
            ids: ids,
            from: myId
        };

        sendData(message);
        relayGuests.forEach((id) => publishRelay(id, {
            op: 'roster',
            host: myId,
            ids: ids,
            from: myId
        }));
    }

    function relayCount() {
        return relayGuests.size;
    }

    function rosterIds() {
        const ids = new Set(Array.from(relayGuests));
        Array.from(peers.entries()).forEach(([id, entry]) => {
            if (entry && entry._authed && entry.connected) {
                ids.add(id);
            }
        });
        return Array.from(ids);
    }

    function publishRelay(to, payload) {
        if (!signalKey || !to || !roomId) {
            partyLog('relay.skip', { to: to, op: payload && payload.op });
            return Promise.resolve();
        }

        partyLog('relay.send', { to: to, op: payload && payload.op });
        return encryptSignal(payload).then((envelope) => {
            publish({
                t: 'relay',
                room: roomId,
                from: myId,
                to: to,
                id: randomId(18),
                iv: envelope.iv,
                d: envelope.data
            });
        }).catch((error) => {
            partyLog('relay.send-error', { to: to, error: String(error) });
        });
    }

    function startRelayFallback() {
        if (role !== 'guest' || active || relayTimer) {
            return;
        }

        partyLog('relay.start', { host: leaderId || hostId });
        const tick = () => {
            if (role !== 'guest' || active) {
                stopRelayFallback();
                return;
            }

            publishRelay(leaderId || hostId, {
                op: 'join',
                from: myId
            });
        };

        tick();
        relayTimer = setInterval(tick, 3000);
    }

    function stopRelayFallback() {
        if (relayTimer) {
            clearInterval(relayTimer);
            relayTimer = 0;
        }
    }

    function updatePeers() {
        if (!active) {
            setBadge('');
            return;
        }

        const count = role === 'host'
            ? 1 + rosterIds().length
            : Math.max(1 + roster.size, relayActive ? 2 : 1);
        setBadge('Совместный просмотр · ' + count);

        if (ui && ui.leave) {
            ui.leave.hidden = false;
        }

        if (role === 'host') {
            setStatus(rosterIds().length > 0
                ? 'В комнате: ' + count + '. Изменения синхронизируются.'
                : 'Комната создана. Отправьте ссылку друзьям.');
        } else {
            setStatus('Подключено к комнате. В комнате: ' + count + '.');
        }
    }

    function initUi() {
        ui = {
            btn: $('partyBtn'),
            badge: $('partyBadge'),
            modal: $('partyModal'),
            close: $('partyClose'),
            status: $('partyStatusText'),
            statusBox: $('partyStatus'),
            linkWrap: $('partyLinkWrap'),
            link: $('partyLink'),
            copy: $('partyCopy'),
            leave: $('partyLeave')
        };

        if (!ui.btn || !ui.modal) {
            return;
        }

        ui.btn.addEventListener('click', async () => {
            showModal(true);

            if (active) {
                updateLink(link);
                updatePeers();
                return;
            }

            const state = playerState();
            if (!state || !state.detailUrl) {
                setStatus('Сначала откройте тайтл — тогда можно создать комнату.');
                return;
            }

            await createRoom();
        });

        if (ui.badge) {
            ui.badge.addEventListener('click', () => {
                showModal(true);
                updateLink(link);
                updatePeers();
            });
        }

        if (ui.close) {
            ui.close.addEventListener('click', () => showModal(false));
        }

        if (ui.modal) {
            ui.modal.addEventListener('click', (event) => {
                if (event.target === ui.modal) {
                    showModal(false);
                }
            });
        }

        if (ui.copy) {
            ui.copy.addEventListener('click', () => {
                if (!link) {
                    return;
                }

                try {
                    if (window.Bridge) {
                        window.Bridge.send('app.copy', { text: link });
                    }
                } catch (error) {
                    /* noop */
                }

                try {
                    if (navigator.clipboard && navigator.clipboard.writeText) {
                        navigator.clipboard.writeText(link).catch(() => {});
                    }
                } catch (error) {
                    /* noop */
                }

                setStatus('Ссылка скопирована. Она содержит ключ доступа — не публикуйте её.');
            });
        }

        if (ui.leave) {
            ui.leave.addEventListener('click', () => {
                leave();
                updateLink('');
            });
        }

        document.addEventListener('keydown', (event) => {
            if (event.key === 'Escape' && ui.modal && !ui.modal.hidden) {
                showModal(false);
            }
        });

        partyLog('init', {
            mqtt: !!(window.mqtt && window.mqtt.connect),
            simplePeer: !!window.SimplePeer,
            crypto: !!(window.crypto && window.crypto.subtle),
            online: navigator.onLine,
            ua: navigator.userAgent
        });

        if (window.Bridge && window.Bridge.on) {
            window.Bridge.on('config', (message) => {
                partyLog('config', { version: message && message.version });
            });
        }

        window.addEventListener('online', () => partyLog('network', 'online'));
        window.addEventListener('offline', () => partyLog('network', 'offline'));
    }

    function destroySignalClient() {
        clients.forEach((entry) => {
            try {
                entry.end(true);
            } catch (error) {
                /* noop */
            }
        });
        clients.clear();
    }

    function connectSignal(room, brokerUrl) {
        return new Promise((resolve, reject) => {
            if (!window.mqtt || !window.mqtt.connect) {
                reject(new Error('MQTT-клиент не загружен'));
                return;
            }

            const signalTopic = TOPIC_PREFIX + room;
            let done = false;
            let instance;

            try {
                instance = window.mqtt.connect(brokerUrl, {
                    clientId: 'animeagg_' + randomId(18),
                    clean: true,
                    reconnectPeriod: 3000,
                    connectTimeout: 12000,
                    keepalive: 30
                });
            } catch (error) {
                partyLog('mqtt.throw', { url: brokerUrl, error: String(error) });
                reject(error);
                return;
            }

            partyLog('mqtt.start', { url: brokerUrl, room: room });

            const timer = setTimeout(() => {
                if (done) {
                    return;
                }

                done = true;
                try {
                    instance.end(true);
                } catch (error) {
                    /* noop */
                }

                partyLog('mqtt.timeout', { url: brokerUrl });
                reject(new Error('Сигнальный сервер не ответил.'));
            }, CONNECT_TIMEOUT_MS);

            instance.on('connect', () => {
                instance.subscribe(signalTopic, { qos: 1 }, () => {
                    if (done) {
                        return;
                    }

                    done = true;
                    clearTimeout(timer);
                    partyLog('mqtt.ok', { url: brokerUrl });
                    resolve(instance);
                });
            });

            instance.on('error', (error) => {
                if (done) {
                    /* reconnect handled by mqtt.js */
                    return;
                }

                done = true;
                clearTimeout(timer);
                partyLog('mqtt.fail', { url: brokerUrl, error: String(error || '') });
                reject(error || new Error('Ошибка сигнального сервера'));
            });
        });
    }

    function publish(message) {
        if (!topic) {
            return;
        }

        clients.forEach((entry) => {
            try {
                entry.publish(topic, JSON.stringify(message), { qos: 1 });
            } catch (error) {
                /* noop */
            }
        });

        publishNtfy(message);
    }

    function rememberSignal(id) {
        const key = String(id || '');
        if (!key || seen.has(key)) {
            return false;
        }

        seen.add(key);
        if (seen.size > 200) {
            const first = seen.values().next().value;
            if (first) {
                seen.delete(first);
            }
        }

        return true;
    }

    async function publishSignal(to, signal) {
        if (!signalKey) {
            return;
        }

        const envelope = await encryptSignal({ signal: signal });
        publish({
            t: 'sig',
            room: roomId,
            from: myId,
            to: to,
            id: randomId(18),
            iv: envelope.iv,
            d: envelope.data
        });
    }

    function sendData(message, exceptId) {
        Array.from(peers.entries()).forEach(([id, entry]) => {
            if (exceptId && id === exceptId) {
                return;
            }

            if (entry && entry.connected && entry._authed) {
                sendToPeer(entry, message);
            }
        });
    }

    function allowMessage(target) {
        if (!target) {
            return false;
        }

        const now = Date.now();
        if (!target._rateAt || now - target._rateAt > RATE_WINDOW_MS) {
            target._rateAt = now;
            target._rateCount = 0;
        }

        target._rateCount += 1;
        return target._rateCount <= RATE_LIMIT;
    }

    function validEnvelope(message) {
        if (!message || typeof message !== 'object' || Array.isArray(message)) {
            return false;
        }

        try {
            return JSON.stringify(message).length <= MAX_MESSAGE;
        } catch (error) {
            return false;
        }
    }

    function applyRemoteState(state) {
        if (!state) {
            return;
        }

        applyingRemote = true;
        if (applyingRemoteTimer) {
            clearTimeout(applyingRemoteTimer);
        }

        applyingRemoteTimer = setTimeout(() => {
            applyingRemote = false;
            applyingRemoteTimer = 0;
        }, 15000);

        if (window.AppPartyOpen) {
            window.AppPartyOpen(state);
        }

        if (state && partyScopeActive() && window.PlayerView && window.PlayerView.applyPartyState) {
            window.PlayerView.applyPartyState(state);
        }
    }

    function remoteApplied() {
        applyingRemote = false;
        if (applyingRemoteTimer) {
            clearTimeout(applyingRemoteTimer);
            applyingRemoteTimer = 0;
        }
    }

    function sendStateToPeer(entry) {
        if (!partyScopeActive()) {
            return;
        }

        const state = cleanState(playerState());
        if (!state || !entry) {
            return;
        }

        sendToPeer(entry, { t: 'state', app: APP_ID, s: state, from: myId });
    }

    function createHostPeer(guestId) {
        if (!window.SimplePeer) {
            setStatus('WebRTC-модуль не загружен.');
            return;
        }

        const id = String(guestId || '');
        if (!id) {
            return;
        }

        const existing = peers.get(id);
        if (existing) {
            if (!existing.connected && lastOffers.has(id)) {
                publishSignal(id, lastOffers.get(id)).catch(() => {});
            }

            return;
        }

        const entry = new window.SimplePeer({
            initiator: true,
            trickle: false,
            config: ICE
        });

        entry._authed = false;
        entry._id = id;
        entry._rateAt = 0;
        entry._rateCount = 0;
        peers.set(id, entry);

        entry.on('signal', (signal) => {
            lastOffers.set(id, signal);
            publishSignal(id, signal).catch(() => {});
        });

        entry.on('connect', () => {
            partyLog('webrtc.host.connect', { guest: id });
            setStatus('Гость подключается, проверяем ключ…');
        });

        entry.on('data', (raw) => onHostData(entry, raw));
        entry.on('close', () => onHostPeerClosed(id, entry));
        entry.on('error', (error) => {
            partyLog('webrtc.host.error', {
                guest: id,
                error: error && error.message ? error.message : String(error)
            });
            setStatus('Ошибка WebRTC: ' + (error && error.message ? error.message : error));
        });

        connectTimer = setTimeout(() => {
            if (entry && !entry.connected && peers.get(id) === entry) {
                setStatus('Гость не ответил. Ждём повторного подключения…');
            }
        }, CONNECT_TIMEOUT_MS);
    }

    function onHostPeerClosed(guestId, entry) {
        if (role !== 'host') {
            return;
        }

        if (peers.get(guestId) !== entry) {
            return;
        }

        peers.delete(guestId);
        lastOffers.delete(guestId);
        roster.delete(guestId);
        broadcastRoster();
        updatePeers();
        setStatus(peerCount() > 0
            ? 'Участник отключился. В комнате: ' + (peerCount() + 1) + '.'
            : 'Все гости отключились. Ждём подключения…');
    }

    function onHostData(entry, raw) {
        let message;
        try {
            message = JSON.parse(raw.toString());
        } catch (error) {
            return;
        }

        if (!validEnvelope(message)) {
            try {
                entry.destroy();
            } catch (error) {
                /* noop */
            }

            return;
        }

        if (!entry._authed) {
            if (message.t !== 'auth' || message.app !== APP_ID) {
                return;
            }

            hmac(roomSecret, 'guest|' + String(message.n || '')).then((expected) => {
                if (peers.get(entry._id) !== entry || !safeEqual(expected, message.p)) {
                    try {
                        entry.destroy();
                    } catch (error) {
                        /* noop */
                    }

                    return;
                }

                const nonce = randomToken(16);
                return hmac(roomSecret, 'host|' + nonce).then((proof) => {
                    if (peers.get(entry._id) !== entry) {
                        return;
                    }

                    entry._authed = true;
                    roster.add(entry._id);
                    partyLog('webrtc.host.auth-ok', { guest: entry._id });
                    sendToPeer(entry, {
                        t: 'auth-ok',
                        app: APP_ID,
                        n: nonce,
                        p: proof,
                        from: myId
                    });
                    updatePeers();
                    sendStateToPeer(entry);
                    broadcastRoster();
                    startHeartbeat();
                });
            }).catch(() => {
                try {
                    entry.destroy();
                } catch (error) {
                    /* noop */
                }
            });

            return;
        }

        if (!allowMessage(entry)) {
            try {
                entry.destroy();
            } catch (error) {
                /* noop */
            }

            return;
        }

        if (message.app !== APP_ID) {
            return;
        }

        if (message.t === 'control') {
            const control = cleanControl(message.c);
            if (control) {
                if (partyScopeActive() && window.PlayerView && window.PlayerView.applyPartyControl) {
                    window.PlayerView.applyPartyControl(control);
                }

                sendData({ t: 'control', app: APP_ID, c: control, from: myId }, entry._id);
                relayGuests.forEach((id) => publishRelay(id, {
                    op: 'control', c: control, from: myId
                }));
            }

            return;
        }

        if (message.t === 'state') {
            const state = cleanState(message.s);
            if (state) {
                applyRemoteState(state);
                sendData({ t: 'state', app: APP_ID, s: state, from: myId }, entry._id);
                relayGuests.forEach((id) => publishRelay(id, {
                    op: 'state', s: state, from: myId
                }));
            }
            return;
        }

        if (message.t === 'hello') {
            sendStateToPeer(entry);
        }
    }

    function onGuestPeerClosed(entry) {
        if (role !== 'guest' || peers.get(leaderId) !== entry) {
            return;
        }

        peers.delete(leaderId);

        if (relayActive) {
            setStatus('WebRTC потерян. Работаем через MQTT-резерв.');
            return;
        }

        if (!active) {
            startRelayFallback();
            return;
        }

        if (recovering) {
            return;
        }

        beginHostRecovery();
    }

    function onGuestData(entry, raw) {
        let message;
        try {
            message = JSON.parse(raw.toString());
        } catch (error) {
            return;
        }

        if (peers.get(leaderId) !== entry) {
            return;
        }

        if (!entry._authed) {
            if (!validEnvelope(message) || message.t !== 'auth-ok' || message.app !== APP_ID) {
                return;
            }

            hmac(roomSecret, 'host|' + String(message.n || '')).then((expected) => {
                if (peers.get(leaderId) !== entry || !safeEqual(expected, message.p)) {
                    setStatus('Ключ комнаты не совпал. Соединение отклонено.');
                    try {
                        entry.destroy();
                    } catch (error) {
                        /* noop */
                    }

                    return;
                }

                entry._authed = true;
                active = true;
                recovering = false;
                lastHostSeen = Date.now();
                roster.add(myId);
                partyLog('webrtc.guest.auth-ok', { host: leaderId });

                if (connectTimer) {
                    clearTimeout(connectTimer);
                    connectTimer = 0;
                }

                if (joinTimer) {
                    clearInterval(joinTimer);
                    joinTimer = 0;
                }

                clearRecoveryTimer();
                updatePeers();
                startGuestWatch();
                sendToPeer(entry, { t: 'hello', app: APP_ID, from: myId });
            }).catch(() => {
                setStatus('Ошибка проверки ключа комнаты.');
            });

            return;
        }

        if (!validEnvelope(message) || message.app !== APP_ID) {
            return;
        }

        if (!allowMessage(entry)) {
            try {
                entry.destroy();
            } catch (error) {
                /* noop */
            }

            return;
        }

        lastHostSeen = Date.now();

        if (message.t === 'roster') {
            const ids = Array.isArray(message.ids)
                ? message.ids.map((id) => text(id, 80)).filter(Boolean).slice(0, MAX_GUESTS)
                : [];
            roster = new Set(ids);
            roster.add(myId);
            if (message.host) {
                leaderId = text(message.host, 80);
            }

            updatePeers();
            return;
        }

        if (message.t === 'state') {
            const state = cleanState(message.s);
            if (state) {
                applyRemoteState(state);
            }
            return;
        }

        if (message.t === 'control') {
            const control = cleanControl(message.c);
            if (control && partyScopeActive() && window.PlayerView && window.PlayerView.applyPartyControl) {
                window.PlayerView.applyPartyControl(control);
            }
        }
    }

    function startJoinRetry() {
        stopJoinRetry();

        const attempt = async () => {
            if (role !== 'guest' || active) {
                stopJoinRetry();
                return;
            }

            const nonce = randomToken(12);
            let proof = '';
            partyLog('join.attempt', { broker: brokerOrder[brokerIndex], ntfy: ntfyActive });
            try {
                proof = await hmac(roomSecret, 'join|' + myId + '|' + nonce);
            } catch (error) {
                proof = '';
            }

            if (!proof) {
                return;
            }

            publish({
                t: 'join',
                room: roomId,
                from: myId,
                to: leaderId || hostId,
                n: nonce,
                p: proof
            });
        };

        attempt();
        joinTimer = setInterval(attempt, JOIN_RETRY_MS);

        connectTimer = setTimeout(() => {
            if (!active) {
                setStatus(recovering
                    ? 'Новый хост не отвечает. Пробуем резервный канал…'
                    : 'WebRTC не установился. Пробуем MQTT-резерв…');
                startRelayFallback();
                if (clients.size === 0) {
                    tryNextBroker();
                }
            }
        }, 15000);
    }

    function stopJoinRetry() {
        if (joinTimer) {
            clearInterval(joinTimer);
            joinTimer = 0;
        }

        if (connectTimer) {
            clearTimeout(connectTimer);
            connectTimer = 0;
        }
    }

    async function onSignalMessage(message) {
        if (!message || message.t !== 'sig' || message.room !== roomId) {
            return;
        }

        if (message.to && message.to !== myId) {
            return;
        }

        if (role === 'host') {
            const entry = peers.get(String(message.from || ''));
            if (!entry) {
                return;
            }

            if (!rememberSignal(message.id)) {
                return;
            }

            let payload;
            try {
                payload = await decryptSignal(message);
            } catch (error) {
                return;
            }

            if (!payload || !payload.signal) {
                return;
            }

            try {
                entry.signal(payload.signal);
            } catch (error) {
                /* noop */
            }

            return;
        }

        if (role !== 'guest' || message.from !== leaderId) {
            return;
        }

        if (!rememberSignal(message.id)) {
            return;
        }

        let payload;
        try {
            payload = await decryptSignal(message);
        } catch (error) {
            return;
        }

        if (!payload || !payload.signal) {
            return;
        }

        if (!peers.has(leaderId)) {
            if (!window.SimplePeer) {
                setStatus('WebRTC-модуль не загружен.');
                return;
            }

            const entry = new window.SimplePeer({
                initiator: false,
                trickle: false,
                config: ICE
            });

            entry._authed = false;
            entry._id = leaderId;
            entry._rateAt = 0;
            entry._rateCount = 0;
            peers.set(leaderId, entry);

            entry.on('signal', (signal) => {
                publishSignal(leaderId, signal).catch(() => {});
            });

            entry.on('connect', () => {
                partyLog('webrtc.guest.connect', { host: leaderId });
                const nonce = randomToken(16);
                hmac(roomSecret, 'guest|' + nonce).then((proof) => {
                    if (peers.get(leaderId) !== entry || !proof) {
                        return;
                    }

                    sendToPeer(entry, {
                        t: 'auth',
                        app: APP_ID,
                        n: nonce,
                        p: proof,
                        from: myId
                    });
                }).catch(() => {});
            });

            entry.on('data', (raw) => onGuestData(entry, raw));
            entry.on('close', () => onGuestPeerClosed(entry));
            entry.on('error', (error) => {
                partyLog('webrtc.guest.error', {
                    host: leaderId,
                    error: error && error.message ? error.message : String(error)
                });
                setStatus('Ошибка WebRTC: ' + (error && error.message ? error.message : error));
                startRelayFallback();
            });

            setStatus('Устанавливаем P2P-соединение…');
        }

        const target = peers.get(leaderId);
        if (!target) {
            return;
        }

        try {
            target.signal(payload.signal);
        } catch (error) {
            /* noop */
        }
    }

    async function onJoinMessage(message) {
        if (role !== 'host' || !message || message.t !== 'join' || message.room !== roomId) {
            return;
        }

        if (message.to && message.to !== hostId && message.to !== myId) {
            return;
        }

        const from = text(message.from, 80);
        if (!from || from === myId) {
            return;
        }

        let expected = '';
        try {
            expected = await hmac(roomSecret, 'join|' + from + '|' + String(message.n || ''));
        } catch (error) {
            expected = '';
        }

        if (!safeEqual(expected, message.p)) {
            partyLog('join.bad-proof', { from: from });
            return;
        }

        const existing = peers.get(from);
        if (existing) {
            partyLog('join.existing', { from: from });
            if (!existing.connected && lastOffers.has(from)) {
                publishSignal(from, lastOffers.get(from)).catch(() => {});
            }

            return;
        }

        partyLog('join.accepted', { from: from, peers: peers.size });

        if (peers.size >= MAX_GUESTS) {
            publish({ t: 'busy', room: roomId, to: from, from: myId });
            return;
        }

        await createHostPeer(from);
    }

    async function onRelayMessage(message) {
        if (!message || message.t !== 'relay' || message.room !== roomId) {
            return;
        }

        if (message.to && message.to !== myId) {
            return;
        }

        let payload;
        try {
            payload = await decryptSignal(message);
        } catch (error) {
            return;
        }

        if (!payload || typeof payload !== 'object') {
            return;
        }

        partyLog('relay.receive', {
            from: message.from,
            to: message.to,
            op: payload.op
        });

        if (role === 'host') {
            const from = text(message.from, 80);
            if (!from || from === myId) {
                return;
            }

            if (payload.op === 'join') {
                relayGuests.add(from);
                partyLog('relay.join', { guest: from });
                updatePeers();
                broadcastRoster();
                const state = cleanState(playerState());
                if (state) {
                    publishRelay(from, { op: 'state', s: state, from: myId });
                }
                startHeartbeat();

                // Повторяем состояние чуть позже: третий гость успевает
                // получить его даже при потере первого relay-пакета.
                setTimeout(() => {
                    if (role === 'host' && relayGuests.has(from)) {
                        broadcastRoster();
                        const repeat = cleanState(playerState());
                        if (repeat) {
                            publishRelay(from, { op: 'state', s: repeat, from: myId });
                        }
                    }
                }, 1500);
                return;
            }

            if (!relayGuests.has(from)) {
                return;
            }

            if (payload.op === 'state') {
                const state = cleanState(payload.s);
                if (state) {
                    applyRemoteState(state);
                    sendData({ t: 'state', app: APP_ID, s: state, from: myId }, from);
                    relayGuests.forEach((id) => {
                        if (id !== from) {
                            publishRelay(id, { op: 'state', s: state, from: myId });
                        }
                    });
                }
                return;
            }

            if (payload.op === 'control') {
                const control = cleanControl(payload.c);
                if (control) {
                    if (partyScopeActive() && window.PlayerView && window.PlayerView.applyPartyControl) {
                        window.PlayerView.applyPartyControl(control);
                    }
                    sendData({ t: 'control', app: APP_ID, c: control, from: myId }, from);
                    relayGuests.forEach((id) => {
                        if (id !== from) {
                            publishRelay(id, { op: 'control', c: control, from: myId });
                        }
                    });
                }
            }

            return;
        }

        if (role !== 'guest' || message.from !== leaderId) {
            return;
        }

        lastHostSeen = Date.now();

        if (payload.op === 'roster') {
            const ids = Array.isArray(payload.ids)
                ? payload.ids.map((id) => text(id, 80)).filter(Boolean)
                : [];
            roster = new Set(ids);
            roster.add(myId);
            if (payload.host) {
                leaderId = text(payload.host, 80);
            }
        }

        if (payload.op === 'join') {
            return;
        }

        const wasActive = active && relayActive;
        active = true;
        relayActive = true;
        if (!wasActive) {
            stopJoinRetry();
            stopRelayFallback();
            clearRecoveryTimer();
            startGuestWatch();
            updatePeers();
            setStatus('Подключено к комнате через резервный MQTT-канал. В комнате: ' +
                Math.max(roster.size + 1, 2) + '.');
        }

        if (payload.op === 'state') {
            const state = cleanState(payload.s);
            if (state) {
                applyRemoteState(state);
            }
            return;
        }

        if (payload.op === 'control') {
            const control = cleanControl(payload.c);
            if (control && partyScopeActive() && window.PlayerView && window.PlayerView.applyPartyControl) {
                window.PlayerView.applyPartyControl(control);
            }
        }
    }

    async function onMqttMessage(receivedTopic, payload) {
        if (receivedTopic !== topic) {
            return;
        }

        let message;
        try {
            message = JSON.parse(payload.toString());
        } catch (error) {
            return;
        }

        if (!message || typeof message !== 'object') {
            return;
        }

        try {
            if (message.t === 'join') {
                partyLog('mqtt.join', { from: message.from, to: message.to });
                await onJoinMessage(message);
            } else if (message.t === 'sig') {
                partyLog('mqtt.sig', { from: message.from, to: message.to });
                await onSignalMessage(message);
            } else if (message.t === 'relay') {
                partyLog('mqtt.relay', { from: message.from, to: message.to });
                await onRelayMessage(message);
            } else if (message.t === 'busy' && role === 'guest' && message.to === myId) {
                setStatus('В комнате нет свободных мест. Попросите владельца создать новую.');
            } else if (message.t === 'leader' && message.host) {
                const nextHost = text(message.host, 80);
                if (nextHost && nextHost !== myId) {
                    if (role === 'host') {
                        becomeGuestOf(nextHost);
                    } else if (role === 'guest' && recovering) {
                        leaderId = nextHost;
                    }
                }
            }
        } catch (error) {
            /* noop */
        }
    }

    function startHeartbeat() {
        stopHeartbeat();
        heartbeat = setInterval(() => {
            if (role === 'host' && (peerCount() > 0 || relayGuests.size > 0)) {
                sendState();
            }
        }, HEARTBEAT_MS);
    }

    function stopHeartbeat() {
        if (heartbeat) {
            clearInterval(heartbeat);
            heartbeat = 0;
        }
    }

    function startGuestWatch() {
        stopGuestWatch();
        lastHostSeen = Date.now();
        hostWatch = setInterval(() => {
            if (role === 'guest' && active && !recovering &&
                Date.now() - lastHostSeen > HEARTBEAT_MS * 3) {
                beginHostRecovery();
            }
        }, 2000);
    }

    function stopGuestWatch() {
        if (hostWatch) {
            clearInterval(hostWatch);
            hostWatch = 0;
        }
    }

    function clearRecoveryTimer() {
        if (recoveryTimer) {
            clearTimeout(recoveryTimer);
            recoveryTimer = 0;
        }
    }

    function beginHostRecovery() {
        if (role !== 'guest' || recovering || !roomId) {
            return;
        }

        recovering = true;
        active = false;
        stopGuestWatch();
        stopJoinRetry();
        clearRecoveryTimer();
        setBadge('Совместный просмотр · переподключение');
        setStatus('Хост отключился. Выбираем нового…');

        recoveryCandidates = Array.from(roster)
            .filter(Boolean)
            .sort();
        recoveryIndex = 0;
        endPeers();

        if (recoveryCandidates.length === 0) {
            recoveryCandidates = [myId];
        }

        const selfIndex = recoveryCandidates.indexOf(myId);
        if (selfIndex === 0) {
            promoteToHost();
            return;
        }

        attemptRecovery();
    }

    function attemptRecovery() {
        if (!recovering || role !== 'guest') {
            return;
        }

        if (recoveryIndex >= recoveryCandidates.length) {
            setStatus('Не удалось выбрать нового хоста. Откройте ссылку комнаты заново.');
            return;
        }

        const candidate = recoveryCandidates[recoveryIndex];
        if (candidate === myId) {
            promoteToHost();
            return;
        }

        leaderId = candidate;
        setStatus('Хост отключился. Подключаемся к участнику ' + candidate.slice(0, 4) + '…');
        startJoinRetry();

        recoveryTimer = setTimeout(() => {
            if (recovering && role === 'guest' && !active) {
                recoveryIndex += 1;
                attemptRecovery();
            }
        }, CONNECT_TIMEOUT_MS);
    }

    function promoteToHost() {
        if (role !== 'guest') {
            return;
        }

        recovering = false;
        active = true;
        clearRecoveryTimer();
        stopJoinRetry();
        stopGuestWatch();
        endPeers();
        role = 'host';
        leaderId = myId;
        roster = new Set();
        relayGuests = new Set();
        relayActive = false;
        startHeartbeat();
        updatePeers();
        setStatus('Вы стали хостом комнаты. Остальные участники переподключаются.');
        publish({ t: 'leader', room: roomId, host: myId, from: myId });
    }

    function becomeGuestOf(nextHost) {
        if (!nextHost || nextHost === myId || role !== 'host') {
            return;
        }

        stopHeartbeat();
        endPeers();
        role = 'guest';
        leaderId = nextHost;
        active = false;
        recovering = false;
        roster = new Set([myId]);
        setStatus('Хост переключился. Подключаемся к новому участнику…');
        startJoinRetry();
    }

    function ntfyTopic() {
        return 'animeagg-party-v1-' + roomId;
    }

    function startNtfy() {
        if (ntfyActive || !roomId) {
            return;
        }

        ntfyActive = true;
        ntfySeen = new Set();
        partyLog('ntfy.start', { topic: ntfyTopic() });
        setStatus('Подключаемся через резервный HTTPS-канал…');

        const poll = async () => {
            if (!ntfyActive) {
                return;
            }

            try {
                const response = await fetch(
                    'https://ntfy.sh/' + encodeURIComponent(ntfyTopic()) +
                    '/json?poll=1&since=all',
                    { headers: { 'Accept': 'application/x-ndjson' } }
                );

                if (response.ok) {
                    const body = await response.text();
                    body.split(/\r?\n/).forEach((line) => {
                        if (!line.trim()) {
                            return;
                        }

                        let item;
                        try {
                            item = JSON.parse(line);
                        } catch (error) {
                            return;
                        }

                        if (!item || item.event !== 'message' || !item.message || !item.id) {
                            return;
                        }

                        if (ntfySeen.has(item.id)) {
                            return;
                        }

                        ntfySeen.add(item.id);
                        if (ntfySeen.size > 400) {
                            ntfySeen.clear();
                        }

                        partyLog('ntfy.message', {
                            id: item.id,
                            size: String(item.message || '').length
                        });

                        try {
                            onMqttMessage(topic, item.message);
                        } catch (error) {
                            partyLog('ntfy.handle-error', String(error));
                        }
                    });
                }
            } catch (error) {
                partyLog('ntfy.poll-error', String(error));
            }

            if (ntfyActive) {
                ntfyTimer = setTimeout(poll, 1200);
            }
        };

        poll();
    }

    function stopNtfy() {
        ntfyActive = false;
        if (ntfyTimer) {
            clearTimeout(ntfyTimer);
            ntfyTimer = 0;
        }
        ntfySeen = new Set();
    }

    function publishNtfy(message) {
        if (!ntfyActive || !roomId) {
            return;
        }

        fetch('https://ntfy.sh/' + encodeURIComponent(ntfyTopic()), {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain' },
            body: JSON.stringify(message)
        }).then((response) => {
            if (!response.ok) {
                partyLog('ntfy.publish-fail', {
                    type: message && message.t,
                    status: response.status
                });
            }
        }).catch((error) => {
            partyLog('ntfy.publish-error', String(error));
        });
    }

    function attachSignal(url, instance) {
        clients.set(url, instance);
        instance.on('message', onMqttMessage);
        instance.on('connect', () => {
            clients.set(url, instance);
            partyLog('mqtt.reconnect', { url: url });
        });
        instance.on('offline', () => setStatus('Сигнальный сервер недоступен, переподключаемся…'));
        instance.on('close', () => {
            if (clients.get(url) !== instance) {
                return;
            }

            // MQTT.js переподключает тот же instance сам. Не выбрасываем
            // его из clients, иначе после реконнекта relay-ответы уходят
            // в пустоту.
            if (role === 'guest' && !active && !relayActive) {
                tryNextBroker();
            } else if (role) {
                setStatus('Сигнальное соединение закрыто.');
            }
        });
    }

    async function tryNextBroker() {
        if (role !== 'guest' || active || relayActive) {
            return;
        }

        stopJoinRetry();
        const current = clients.get(brokerOrder[brokerIndex]);
        if (current) {
            try {
                current.end(true);
            } catch (error) {
                /* noop */
            }
            clients.delete(brokerOrder[brokerIndex]);
        }

        brokerIndex += 1;
        partyLog('broker.next', { index: brokerIndex, total: brokerOrder.length });
        if (brokerIndex >= brokerOrder.length) {
            startNtfy();
            startJoinRetry();
            return;
        }

        try {
            const instance = await connectSignal(roomId, brokerOrder[brokerIndex]);
            attachSignal(brokerOrder[brokerIndex], instance);
            rememberBroker(brokerOrder[brokerIndex]);
            startJoinRetry();
        } catch (error) {
            tryNextBroker();
        }
    }

    async function connectGuestBroker() {
        if (brokerIndex >= brokerOrder.length) {
            startNtfy();
            return true;
        }

        try {
            const instance = await connectSignal(roomId, brokerOrder[brokerIndex]);
            attachSignal(brokerOrder[brokerIndex], instance);
            rememberBroker(brokerOrder[brokerIndex]);
            return true;
        } catch (error) {
            brokerIndex += 1;
            return connectGuestBroker();
        }
    }

    async function createRoom() {
        if (role === 'host' && active && link) {
            showModal(true);
            updateLink(link);
            updatePeers();
            return link;
        }

        leave(true);

        if (window.AppPartyBindCurrentTab) {
            window.AppPartyBindCurrentTab();
        }

        resetBrokerOrder();

        if (!window.PartyTransportAvailable()) {
            setStatus('Не загружены модули P2P (MQTT/WebRTC).');
            return '';
        }

        role = 'host';
        showModal(true);
        setStatus('Создаём комнату…');

        hostId = 'h' + randomId(14);
        myId = hostId;
        leaderId = hostId;
        roomId = randomId(20);
        roomSecret = randomToken(24);
        topic = TOPIC_PREFIX + roomId;
        partyLog('room.create', { host: hostId, room: roomId });
        peers = new Map();
        lastOffers = new Map();
        roster = new Set();
        relayGuests = new Set();
        relayActive = false;

        if (!roomSecret) {
            role = '';
            setStatus('Не удалось создать ключ комнаты.');
            return '';
        }

        try {
            signalKey = await deriveSignalKey(roomSecret, roomId);
        } catch (error) {
            role = '';
            setStatus('Не удалось подготовить шифрование комнаты.');
            return '';
        }

        clients = new Map();
        brokerIndex = 0;
        let connected = false;

        for (let index = 0; index < brokerOrder.length; index += 1) {
            try {
                const instance = await connectSignal(roomId, brokerOrder[index]);
                brokerIndex = index;
                attachSignal(brokerOrder[index], instance);
                rememberBroker(brokerOrder[index]);
                connected = true;
                break;
            } catch (error) {
                /* try next broker */
            }
        }

        startNtfy();

        // Остальные брокеры — резерв для гостей с другим сетевым доступом.
        brokerOrder.forEach((url) => {
            if (clients.has(url)) {
                return;
            }

            connectSignal(roomId, url).then((instance) => {
                attachSignal(url, instance);
            }).catch(() => {});
        });

        const state = playerState();
        if (!state || !state.detailUrl) {
            leave(true);
            setStatus('Сначала откройте тайтл — тогда можно создать комнату.');
            return '';
        }

        active = true;
        link = window.AppShare.encode({
            sourceId: state.sourceId,
            detailUrl: state.detailUrl,
            voice: state.voice || '',
            season: state.season,
            episode: state.episode,
            partyHost: hostId,
            partySecret: roomSecret,
            partyRoom: roomId
        });

        if (!link) {
            leave(true);
            setStatus('Не удалось сформировать ссылку комнаты.');
            return '';
        }

        updateLink(link);
        updatePeers();
        return link;
    }

    async function join(id, room, secret) {
        const target = text(id, 80);
        const roomKey = text(room, 80);
        const key = text(secret, 200);

        if (!target || !roomKey || key.length < 16) {
            setStatus('Ссылка не содержит ключ комнаты. Попросите владельца создать новую.');
            return;
        }

        if (role === 'guest' && hostId === target && roomId === roomKey && active) {
            return;
        }

        leave(true);
        resetBrokerOrder();

        if (!window.PartyTransportAvailable()) {
            setStatus('Не загружены модули P2P (MQTT/WebRTC).');
            return;
        }

        role = 'guest';
        hostId = target;
        leaderId = target;
        roomId = roomKey;
        roomSecret = key;
        myId = 'g' + randomId(14);
        topic = TOPIC_PREFIX + roomId;
        partyLog('join.start', { host: target, room: roomKey, myId: myId });
        peers = new Map();
        lastOffers = new Map();
        roster = new Set([myId]);
        relayGuests = new Set();
        relayActive = false;
        showModal(true);
        setStatus('Подключаемся к комнате…');

        try {
            signalKey = await deriveSignalKey(roomSecret, roomId);
        } catch (error) {
            role = '';
            setStatus('Не удалось подготовить шифрование комнаты.');
            return;
        }

        clients = new Map();
        brokerIndex = 0;

        if (!await connectGuestBroker()) {
            return;
        }

        active = false;
        startJoinRetry();
    }

    function leave(silent) {
        stopHeartbeat();
        stopJoinRetry();
        stopGuestWatch();
        stopNtfy();
        stopRelayFallback();
        clearRecoveryTimer();

        // Сбрасываем роль до закрытия соединений, чтобы их обработчики
        // не перезаписали статус «Вы вышли из комнаты».
        role = '';

        endPeers();
        destroySignalClient();

        roomId = '';
        hostId = '';
        leaderId = '';
        myId = '';
        roomSecret = '';
        signalKey = null;
        topic = '';
        active = false;
        recovering = false;
        recoveryCandidates = [];
        recoveryIndex = 0;
        peers = new Map();
        lastOffers = new Map();
        roster = new Set();
        relayGuests = new Set();
        relayActive = false;
        link = '';
        seen = new Set();

        if (window.AppPartyBindTab) {
            window.AppPartyBindTab('');
        }

        setBadge('');
        updateLink('');

        if (ui && ui.leave) {
            ui.leave.hidden = true;
        }

        if (!silent) {
            setStatus('Вы вышли из комнаты.');
        }
    }

    function sendState() {
        if (!active || !partyScopeActive()) {
            return;
        }

        const state = cleanState(playerState());
        if (!state) {
            return;
        }

        if (peerCount() > 0) {
            sendData({ t: 'state', app: APP_ID, s: state, from: myId });
        }

        if (role === 'host') {
            relayGuests.forEach((id) => publishRelay(id, { op: 'state', s: state, from: myId }));
        } else if (relayActive && peerCount() === 0) {
            publishRelay(leaderId, { op: 'state', s: state, from: myId });
        }
    }

    function sendControl(control) {
        if (!active || !partyScopeActive()) {
            return;
        }

        const clean = cleanControl(control);
        if (!clean) {
            return;
        }

        if (peerCount() > 0) {
            sendData({ t: 'control', app: APP_ID, c: clean, from: myId });
        }

        if (role === 'host') {
            relayGuests.forEach((id) => publishRelay(id, { op: 'control', c: clean, from: myId }));
        } else if (relayActive && peerCount() === 0) {
            publishRelay(leaderId, { op: 'control', c: clean, from: myId });
        }
    }

    window.PartyTransportAvailable = function () {
        return !!(window.mqtt && window.mqtt.connect && window.SimplePeer &&
            window.crypto && window.crypto.subtle);
    };

    window.Party = {
        createRoom: createRoom,
        join: join,
        leave: leave,
        sendState: sendState,
        sendControl: sendControl,
        isActive: () => active,
        isHost: () => role === 'host',
        isApplyingRemote: () => applyingRemote,
        remoteApplied: remoteApplied,
        getLink: () => link
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initUi);
    } else {
        initUi();
    }
})();
