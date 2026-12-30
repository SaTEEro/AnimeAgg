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
   ========================================================= */

(function () {
    'use strict';

    const APP_ID = 'animeagg-party-v1';
    const BROKER = 'wss://broker.hivemq.com:8884/mqtt';
    const TOPIC_PREFIX = 'animeagg/party/v1/';
    const HEARTBEAT_MS = 5000;
    const CONNECT_TIMEOUT_MS = 20000;
    const JOIN_RETRY_MS = 4000;
    const MAX_MESSAGE = 32768;
    const RATE_WINDOW_MS = 10000;
    const RATE_LIMIT = 60;

    const ICE = {
        iceServers: [
            { urls: 'stun:stun.l.google.com:19302' }
        ]
    };

    let client = null;
    let role = '';
    let roomId = '';
    let hostId = '';
    let guestId = '';
    let myId = '';
    let roomSecret = '';
    let signalKey = null;
    let topic = '';
    let peer = null;
    let peersAuthed = false;
    let guestAuthed = false;
    let active = false;
    let link = '';
    let heartbeat = 0;
    let joinTimer = 0;
    let connectTimer = 0;
    let lastOffer = null;
    let seen = new Set();
    let ui = null;
    let applyingRemote = false;
    let applyingRemoteTimer = 0;

    function $(id) {
        return document.getElementById(id);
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

    function setStatus(content) {
        if (ui && ui.status) {
            ui.status.textContent = String(content || '');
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

    function updatePeers() {
        if (!active) {
            setBadge('');
            return;
        }

        const count = role === 'host' ? (guestAuthed ? 2 : 1) : 2;
        setBadge('Совместный просмотр · ' + count);

        if (ui && ui.leave) {
            ui.leave.hidden = false;
        }

        if (role === 'host') {
            setStatus(guestAuthed
                ? 'В комнате: 2. Изменения синхронизируются.'
                : 'Комната создана. Отправьте ссылку другу.');
        } else {
            setStatus('Подключено к комнате. Изменения синхронизируются.');
        }
    }

    function initUi() {
        ui = {
            btn: $('partyBtn'),
            badge: $('partyBadge'),
            modal: $('partyModal'),
            close: $('partyClose'),
            status: $('partyStatus'),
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
    }

    function destroySignalClient() {
        if (!client) {
            return;
        }

        try {
            client.end(true);
        } catch (error) {
            /* noop */
        }

        client = null;
    }

    function connectSignal(room) {
        return new Promise((resolve, reject) => {
            if (!window.mqtt || !window.mqtt.connect) {
                reject(new Error('MQTT-клиент не загружен'));
                return;
            }

            const signalTopic = TOPIC_PREFIX + room;
            let done = false;
            let instance;

            try {
                instance = window.mqtt.connect(BROKER, {
                    clientId: 'animeagg_' + randomId(18),
                    clean: true,
                    reconnectPeriod: 3000,
                    connectTimeout: 12000,
                    keepalive: 30
                });
            } catch (error) {
                reject(error);
                return;
            }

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

                reject(new Error('Сигнальный сервер не ответил.'));
            }, CONNECT_TIMEOUT_MS);

            instance.on('connect', () => {
                instance.subscribe(signalTopic, { qos: 1 }, () => {
                    if (done) {
                        return;
                    }

                    done = true;
                    clearTimeout(timer);
                    resolve(instance);
                });
            });

            instance.on('error', (error) => {
                if (done) {
                    return;
                }

                done = true;
                clearTimeout(timer);
                reject(error || new Error('Ошибка сигнального сервера'));
            });
        });
    }

    function publish(message) {
        if (!client || !topic) {
            return;
        }

        try {
            client.publish(topic, JSON.stringify(message), { qos: 1 });
        } catch (error) {
            /* noop */
        }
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

    function sendData(message) {
        if (!peer || !peer.connected || !peer._authed) {
            return;
        }

        try {
            peer.send(JSON.stringify(message));
        } catch (error) {
            /* noop */
        }
    }

    function sendRawData(message) {
        if (!peer || !peer.connected) {
            return;
        }

        try {
            peer.send(JSON.stringify(message));
        } catch (error) {
            /* noop */
        }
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

        if (window.PlayerView && window.PlayerView.applyPartyState) {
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

    function sendStateToPeer() {
        const state = cleanState(playerState());
        if (!state) {
            return;
        }

        sendData({ t: 'state', app: APP_ID, s: state, from: myId });
    }

    async function createGuestPeer() {
        if (!window.SimplePeer) {
            setStatus('WebRTC-модуль не загружен.');
            return;
        }

        endPeer();
        guestAuthed = false;

        peer = new window.SimplePeer({
            initiator: true,
            trickle: false,
            config: ICE
        });

        peer._authed = false;
        peer._rateAt = 0;
        peer._rateCount = 0;

        peer.on('signal', (signal) => {
            lastOffer = signal;
            publishSignal(guestId, signal).catch(() => {});
        });

        peer.on('connect', () => {
            setStatus('Гость подключён, проверяем ключ…');
        });

        peer.on('data', onHostData);
        peer.on('close', onPeerClosed);
        peer.on('error', (error) => {
            setStatus('Ошибка WebRTC: ' + (error && error.message ? error.message : error));
        });

        connectTimer = setTimeout(() => {
            if (!peer || !peer.connected) {
                setStatus('Гость не ответил. Ждём повторного подключения…');
            }
        }, 20000);
    }

    function onPeerClosed() {
        if (!role) {
            return;
        }

        if (connectTimer) {
            clearTimeout(connectTimer);
            connectTimer = 0;
        }

        peersAuthed = false;
        guestAuthed = false;
        peer = null;
        lastOffer = null;

        if (role === 'guest') {
            active = false;
            setBadge('');
            setStatus('Соединение с комнатой потеряно.');
        } else {
            updatePeers();
            setStatus('Гость отключился. Ждём подключения…');
        }
    }

    function onHostData(raw) {
        let message;
        try {
            message = JSON.parse(raw.toString());
        } catch (error) {
            return;
        }

        if (!validEnvelope(message)) {
            try {
                peer.destroy();
            } catch (error) {
                /* noop */
            }

            return;
        }

        if (!peer._authed) {
            if (message.t !== 'auth' || message.app !== APP_ID) {
                return;
            }

            hmac(roomSecret, 'guest|' + String(message.n || '')).then((expected) => {
                if (!peer || !safeEqual(expected, message.p)) {
                    try {
                        peer.destroy();
                    } catch (error) {
                        /* noop */
                    }

                    return;
                }

                const nonce = randomToken(16);
                return hmac(roomSecret, 'host|' + nonce).then((proof) => {
                    if (!peer) {
                        return;
                    }

                    peer._authed = true;
                    guestAuthed = true;
                    peersAuthed = true;
                    sendData({
                        t: 'auth-ok',
                        app: APP_ID,
                        n: nonce,
                        p: proof,
                        from: myId
                    });
                    updatePeers();
                    sendStateToPeer();
                    startHeartbeat();
                });
            }).catch(() => {
                try {
                    peer.destroy();
                } catch (error) {
                    /* noop */
                }
            });

            return;
        }

        if (!allowMessage(peer)) {
            try {
                peer.destroy();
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
            if (control && window.PlayerView && window.PlayerView.applyPartyControl) {
                window.PlayerView.applyPartyControl(control);
            }

            return;
        }

        if (message.t === 'state') {
            const state = cleanState(message.s);
            if (state) {
                applyRemoteState(state);
            }
            return;
        }

        if (message.t === 'hello') {
            sendStateToPeer();
        }
    }

    function onGuestData(raw) {
        let message;
        try {
            message = JSON.parse(raw.toString());
        } catch (error) {
            return;
        }

        if (!peer || !peer._authed) {
            if (!validEnvelope(message) || message.t !== 'auth-ok' || message.app !== APP_ID) {
                return;
            }

            hmac(roomSecret, 'host|' + String(message.n || '')).then((expected) => {
                if (!peer || !safeEqual(expected, message.p)) {
                    setStatus('Ключ комнаты не совпал. Соединение отклонено.');
                    try {
                        peer.destroy();
                    } catch (error) {
                        /* noop */
                    }

                    return;
                }

                peer._authed = true;
                peersAuthed = true;
                active = true;
                if (connectTimer) {
                    clearTimeout(connectTimer);
                    connectTimer = 0;
                }

                if (joinTimer) {
                    clearInterval(joinTimer);
                    joinTimer = 0;
                }

                updatePeers();
                sendRawData({ t: 'hello', app: APP_ID, from: myId });
            }).catch(() => {
                setStatus('Ошибка проверки ключа комнаты.');
            });

            return;
        }

        if (!validEnvelope(message) || message.app !== APP_ID) {
            return;
        }

        if (!allowMessage(peer)) {
            try {
                peer.destroy();
            } catch (error) {
                /* noop */
            }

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
            if (control && window.PlayerView && window.PlayerView.applyPartyControl) {
                window.PlayerView.applyPartyControl(control);
            }
        }
    }

    function startJoinRetry() {
        stopJoinRetry();

        const attempt = async () => {
            if (role !== 'guest' || peersAuthed || peer) {
                stopJoinRetry();
                return;
            }

            const nonce = randomToken(12);
            let proof = '';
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
                to: hostId,
                n: nonce,
                p: proof
            });
        };

        attempt();
        joinTimer = setInterval(attempt, JOIN_RETRY_MS);

        connectTimer = setTimeout(() => {
            if (!peersAuthed) {
                setStatus('Владелец комнаты не ответил. Проверьте ссылку и сеть.');
            }
        }, CONNECT_TIMEOUT_MS + 10000);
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

        if (role === 'host' && message.from !== guestId) {
            return;
        }

        if (role === 'guest' && message.from !== hostId) {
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

        if (role === 'guest' && !peer) {
            if (!window.SimplePeer) {
                setStatus('WebRTC-модуль не загружен.');
                return;
            }

            peer = new window.SimplePeer({
                initiator: false,
                trickle: false,
                config: ICE
            });

            peer._authed = false;
            peer._rateAt = 0;
            peer._rateCount = 0;

            peer.on('signal', (signal) => {
                publishSignal(hostId, signal).catch(() => {});
            });

            peer.on('connect', () => {
                const nonce = randomToken(16);
                hmac(roomSecret, 'guest|' + nonce).then((proof) => {
                    if (!peer || !proof) {
                        return;
                    }

                    sendRawData({
                        t: 'auth',
                        app: APP_ID,
                        n: nonce,
                        p: proof,
                        from: myId
                    });
                }).catch(() => {});
            });

            peer.on('data', onGuestData);
            peer.on('close', onPeerClosed);
            peer.on('error', (error) => {
                setStatus('Ошибка WebRTC: ' + (error && error.message ? error.message : error));
            });

            setStatus('Устанавливаем P2P-соединение…');
        }

        if (!peer) {
            return;
        }

        try {
            peer.signal(payload.signal);
        } catch (error) {
            /* noop */
        }
    }

    async function onJoinMessage(message) {
        if (role !== 'host' || !message || message.t !== 'join' || message.room !== roomId) {
            return;
        }

        if (message.to && message.to !== hostId) {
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
            return;
        }

        if (guestAuthed && guestId && from !== guestId) {
            publish({ t: 'busy', room: roomId, to: from, from: myId });
            return;
        }

        if (guestId && guestId === from && peer) {
            if (!peer.connected && lastOffer) {
                publishSignal(guestId, lastOffer).catch(() => {});
            }

            return;
        }

        if (guestId && guestId !== from && peer && !guestAuthed) {
            try {
                peer.destroy();
            } catch (error) {
                /* noop */
            }
        }

        guestId = from;
        await createGuestPeer();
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
                await onJoinMessage(message);
            } else if (message.t === 'sig') {
                await onSignalMessage(message);
            } else if (message.t === 'busy' && role === 'guest' && message.to === myId) {
                setStatus('В комнате уже есть участник. Попросите владельца создать новую.');
            }
        } catch (error) {
            /* noop */
        }
    }

    function startHeartbeat() {
        stopHeartbeat();
        heartbeat = setInterval(() => {
            if (role === 'host' && peersAuthed) {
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

    function endPeer() {
        if (peer) {
            try {
                peer.destroy();
            } catch (error) {
                /* noop */
            }
        }

        peer = null;
        peersAuthed = false;
        guestAuthed = false;
        lastOffer = null;
    }

    async function createRoom() {
        if (role === 'host' && active && link) {
            showModal(true);
            updateLink(link);
            updatePeers();
            return link;
        }

        leave(true);

        if (!window.PartyTransportAvailable()) {
            setStatus('Не загружены модули P2P (MQTT/WebRTC).');
            return '';
        }

        role = 'host';
        showModal(true);
        setStatus('Создаём комнату…');

        hostId = 'h' + randomId(14);
        myId = hostId;
        roomId = randomId(20);
        roomSecret = randomToken(24);
        topic = TOPIC_PREFIX + roomId;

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

        try {
            client = await connectSignal(roomId);
        } catch (error) {
            role = '';
            setStatus('Не удалось подключиться к сигнальному серверу: ' +
                (error && error.message ? error.message : 'ошибка сети'));
            return '';
        }

        client.on('message', onMqttMessage);
        client.on('offline', () => setStatus('Сигнальный сервер недоступен, переподключаемся…'));
        client.on('close', () => setStatus('Сигнальное соединение закрыто.'));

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

        if (role === 'guest' && hostId === target && roomId === roomKey && (peersAuthed || peer)) {
            return;
        }

        leave(true);

        if (!window.PartyTransportAvailable()) {
            setStatus('Не загружены модули P2P (MQTT/WebRTC).');
            return;
        }

        role = 'guest';
        hostId = target;
        roomId = roomKey;
        roomSecret = key;
        guestId = 'g' + randomId(14);
        myId = guestId;
        topic = TOPIC_PREFIX + roomId;
        showModal(false);
        setStatus('Подключаемся к комнате…');

        try {
            signalKey = await deriveSignalKey(roomSecret, roomId);
        } catch (error) {
            role = '';
            setStatus('Не удалось подготовить шифрование комнаты.');
            return;
        }

        try {
            client = await connectSignal(roomId);
        } catch (error) {
            role = '';
            setStatus('Не удалось подключиться к сигнальному серверу: ' +
                (error && error.message ? error.message : 'ошибка сети'));
            return;
        }

        client.on('message', onMqttMessage);
        client.on('offline', () => setStatus('Сигнальный сервер недоступен, переподключаемся…'));
        client.on('close', () => setStatus('Сигнальное соединение закрыто.'));

        active = false;
        startJoinRetry();
    }

    function leave(silent) {
        stopHeartbeat();
        stopJoinRetry();

        // Сбрасываем роль до закрытия соединений, чтобы их обработчики
        // не перезаписали статус «Вы вышли из комнаты».
        role = '';

        endPeer();
        destroySignalClient();

        roomId = '';
        hostId = '';
        guestId = '';
        myId = '';
        roomSecret = '';
        signalKey = null;
        topic = '';
        active = false;
        peersAuthed = false;
        guestAuthed = false;
        link = '';
        lastOffer = null;
        seen = new Set();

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
        if (!peersAuthed || !peer || !peer._authed) {
            return;
        }

        const state = cleanState(playerState());
        if (!state) {
            return;
        }

        sendData({ t: 'state', app: APP_ID, s: state, from: myId });
    }

    function sendControl(control) {
        if (!peersAuthed || !peer) {
            return;
        }

        const clean = cleanControl(control);
        if (!clean) {
            return;
        }

        sendData({ t: 'control', app: APP_ID, c: clean, from: myId });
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
