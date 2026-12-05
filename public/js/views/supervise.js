/* Sokrat built-in supervisor softphone popup client. */
(function () {
    'use strict';

    var I18N = (window.SUPERVISE_I18N && window.SUPERVISE_I18N.labels) ? window.SUPERVISE_I18N.labels : {};
    var lang = (window.SUPERVISE_I18N && window.SUPERVISE_I18N.lang === 'ar') ? 'ar' : 'en';
    function t(key) { return (I18N[lang] && I18N[lang][key]) || (I18N.en && I18N.en[key]) || key; }

    // Server errors are English-only: map known statuses to translated text and
    // never surface browser-generated messages (e.g. "Failed to fetch").
    var ERROR_KEYS = { 403: 'notAllowed', 404: 'notFound', 409: 'callChanged', 503: 'linesBusy' };
    function errorText(status, data, fallbackKey) {
        var key = (data && data.code === 'POOL_EXHAUSTED') ? 'linesBusy' : ERROR_KEYS[status];
        if (lang === 'en' && data && data.error) return data.error;
        return t(key || fallbackKey);
    }

    // Follow the dashboard theme live: it stores the choice in localStorage.
    function applyTheme(theme) {
        if (theme !== 'light' && theme !== 'dark') return;
        document.documentElement.classList.toggle('light-theme', theme === 'light');
        document.documentElement.classList.toggle('dark-theme', theme !== 'light');
    }
    var reloading = false;
    window.addEventListener('storage', function (event) {
        if (event.key === 'theme') applyTheme(event.newValue);
        else if (event.key === 'lang') window.sokratSuperviseReload(event.newValue);
    });

    var params = new URLSearchParams(window.location.search);
    var queryMode = params.get('mode') || '';
    var queryTarget = params.get('target') || '';

    var phoneEl = document.getElementById('phone');
    var insecureEl = document.getElementById('insecureNotice');
    var targetEl = document.getElementById('targetEl');
    var modeLabelEl = document.getElementById('modeLabel');
    var statusEl = document.getElementById('status');
    var timerEl = document.getElementById('timer');
    var chipsEl = document.getElementById('modeChips');
    var muteBtn = document.getElementById('muteBtn');
    var hangupBtn = document.getElementById('hangupBtn');
    var closeBtn = document.getElementById('closeBtn');
    var hijackBtn = document.getElementById('hijackBtn');
    var hijackDialog = document.getElementById('hijackDialog');
    var hijackLease = null;
    var retryBtn = document.getElementById('retryBtn');
    var hijackPending = false;
    var micDevice = document.getElementById('micDevice');
    var speakerDevice = document.getElementById('speakerDevice');
    var micLevel = document.getElementById('micLevel');
    var speakerLevel = document.getElementById('speakerLevel');
    var audioStatus = document.getElementById('audioStatus');
    var enableAudio = document.getElementById('enableAudio');
    var media = navigator.mediaDevices;
    var micId = '';
    var speakerId = '';
    var mic = null;
    var micPending = false;

    var bc = null;
    try { bc = new BroadcastChannel('sokrat_supervise'); } catch (_) {}

    var ua = null;
    var rtcSession = null;
    var lease = null;          // current lease (credentials + mode + target)
    var activeMode = '';       // listen | whisper | barge | hijack
    var activeTarget = '';
    var startedAt = null;
    var timer = null;
    var muted = false;
    var finished = false;
    var heartbeatTimer = null;
    var fetchedFor = '';       // dedupe key (mode + target) for the self-serve POST

    var audioEl = document.createElement('audio');
    audioEl.autoplay = true;
    audioEl.playsInline = true;
    audioEl.style.display = 'none';
    document.body.appendChild(audioEl);

    var canSelectSpeaker = typeof audioEl.setSinkId === 'function';
    enableAudio.addEventListener('click', function () {
        if (!mic) return;
        mic.context.resume().catch(() => showAudioStatus(t('audioFailed')));
        audioEl.play().catch(() => {});
    });

    function showAudioStatus(message) {
        if (!message && !canSelectSpeaker) message = t('speakerUnsupported');
        audioStatus.textContent = message || '';
        audioStatus.hidden = !message;
    }

    function fillDevices(select, devices, kind, current, key) {
        select.replaceChildren(new Option(t('defaultDevice'), ''));
        devices.filter(device => device.kind === kind && device.deviceId && device.deviceId !== 'default')
            .forEach((device, index) => select.add(new Option(device.label || `${t(key)} ${index + 1}`, device.deviceId)));
        if (current && !Array.from(select.options).some(option => option.value === current)) {
            select.add(new Option(t(key), current));
        }
        select.value = current;
    }

    async function refreshAudioDevices() {
        if (!media?.enumerateDevices) return;
        try {
            var devices = await media.enumerateDevices();
            fillDevices(micDevice, devices, 'audioinput', micId, 'micDevice');
            fillDevices(speakerDevice, devices, 'audiooutput', speakerId, 'speakerDevice');
        } catch (_) {}
    }

    function captureMic(id) {
        return media.getUserMedia({ audio: id ? { deviceId: { exact: id } } : true, video: false });
    }

    function stopStream(stream) {
        stream.getTracks().forEach(track => track.stop());
    }

    function stopMic() {
        if (!mic) return;
        stopStream(mic.source.mediaStream);
        stopStream(mic.destination.stream);
        void mic.context.close();
        mic = null;
        enableAudio.hidden = true;
    }

    function wireLevels(input, outputId, apply) {
        input.addEventListener('input', function () {
            document.getElementById(outputId).textContent = `${input.value}%`;
            apply(Number(input.value) / 100);
        });
    }
    wireLevels(micLevel, 'micLevelValue', value => {
        if (mic) mic.gain.gain.setTargetAtTime(value, mic.context.currentTime, .01);
    });
    wireLevels(speakerLevel, 'speakerLevelValue', value => { audioEl.volume = value; });
    micDevice.disabled = !media?.getUserMedia;
    speakerDevice.disabled = !canSelectSpeaker;
    fillDevices(micDevice, [], 'audioinput', '', 'micDevice');
    fillDevices(speakerDevice, [], 'audiooutput', '', 'speakerDevice');
    showAudioStatus();
    void refreshAudioDevices();
    media?.addEventListener('devicechange', refreshAudioDevices);

    micDevice.addEventListener('change', async function () {
        var selected = micDevice.value;
        if (!mic) { micId = selected; return; }
        var previous = mic;
        micDevice.disabled = true;
        try {
            var stream = await captureMic(selected);
            if (mic !== previous) { stopStream(stream); return; }
            var source;
            try {
                source = mic.context.createMediaStreamSource(stream);
                source.connect(mic.gain);
            } catch (error) { stopStream(stream); throw error; }
            mic.source.disconnect();
            stopStream(mic.source.mediaStream);
            mic.source = source;
            micId = selected;
            showAudioStatus();
        } catch (_) {
            micDevice.value = micId;
            showAudioStatus(t('audioFailed'));
        } finally {
            micDevice.disabled = micPending;
            void refreshAudioDevices();
        }
    });

    speakerDevice.addEventListener('change', async function () {
        var selected = speakerDevice.value;
        speakerDevice.disabled = true;
        try {
            await audioEl.setSinkId(selected);
            speakerId = selected;
            showAudioStatus();
        } catch (_) {
            speakerDevice.value = speakerId;
            showAudioStatus(t('audioFailed'));
        } finally {
            speakerDevice.disabled = false;
        }
    });
    // A microphone failure must not cost the admin the line: the popup stays
    // registered and leased, so allowing the mic and pressing Retry works
    // without going back to the panel.
    function micErrorKey(error) {
        var name = String((error && error.name) || '');
        if (name === 'NotAllowedError' || name === 'SecurityError') return 'micDenied';
        if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'micMissing';
        if (name === 'NotReadableError' || name === 'AbortError' || name === 'TrackStartError') return 'micBusy';
        return 'failed';
    }

    function showRetry(visible) {
        if (!retryBtn) return;
        retryBtn.hidden = !visible;
        retryBtn.disabled = !visible;
    }

    function handleMicFailure(error) {
        var key = micErrorKey(error);
        setStatus(t(key), true);
        showRetry(true);
        postStatus('failed', { reason: key });
    }

    function setStatus(text, isError) {
        statusEl.textContent = text || '';
        statusEl.classList.toggle('error', Boolean(isError));
        statusEl.dataset.connected = String(text === t('connected'));
    }

    function fmt(sec) {
        var total = Math.max(0, Math.floor(sec));
        var m = Math.floor(total / 60), s = total % 60;
        return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
    }

    function startTimer() {
        startedAt = Date.now();
        timerEl.textContent = '00:00';
        if (timer) clearInterval(timer);
        timer = setInterval(function () {
            if (!startedAt) return;
            timerEl.textContent = fmt((Date.now() - startedAt) / 1000);
        }, 500);
    }

    function stopTimer() {
        if (timer) clearInterval(timer);
        timer = null;
        startedAt = null;
    }

    function postStatus(state, extra) {
        if (!bc) return;
        try {
            bc.postMessage({
                type: 'status',
                state: state,
                mode: activeMode,
                target: activeTarget,
                leaseId: lease ? lease.lease_id : null,
                startedAt: startedAt,
                at: Date.now(),
                extra: extra || null
            });
        } catch (_) {}
    }

    function updateChips() {
        var connected = Boolean(rtcSession && startedAt);
        var supervising = connected && activeMode !== 'hijack';
        hijackBtn.hidden = !(supervising && lease?.can_hijack && lease.target_channel);
        hijackBtn.disabled = hijackPending;
        muteBtn.disabled = !connected;
        chipsEl.classList.toggle('hidden', !(supervising && lease?.allow_mode_switch));
        for (var chip of chipsEl.querySelectorAll('.chip')) {
            var selected = chip.dataset.mode === activeMode;
            chip.classList.toggle('active', selected);
            chip.setAttribute('aria-pressed', String(selected));
            chip.disabled = hijackPending;
        }
    }

    function updateMuteUi() {
        muteBtn.textContent = muted ? t('unmute') : t('mute');
        muteBtn.classList.toggle('is-muted', muted);
        muteBtn.setAttribute('aria-pressed', String(muted));
    }

    function renderTarget() {
        modeLabelEl.textContent = activeMode ? t(activeMode) : t('duration');
        if (targetEl) targetEl.textContent = activeTarget || '\u2014';
        updateChips();
    }

    function releaseLease() {
        if (lease && lease.lease_id) {
            var id = lease.lease_id;
            try {
                fetch('/api/supervise/' + encodeURIComponent(id), { method: 'DELETE', keepalive: true }).catch(function () {});
            } catch (_) {}
        }
    }

    function teardownCall() {
        stopTimer();
        // Detach listeners first: on re-point the old session's async 'ended'
        // event would otherwise run finish() and release the new lease.
        if (rtcSession) { try { rtcSession.removeAllListeners(); rtcSession.terminate(); } catch (_) {} rtcSession = null; }
        if (ua) { try { ua.removeAllListeners(); ua.stop(); } catch (_) {} ua = null; }
        stopMic();
        audioEl.srcObject = null;
        if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
        muted = false;
        updateMuteUi();
        hangupBtn.disabled = true;
        updateChips();
    }

    function finish(state, message, isError) {
        if (finished) return;
        finished = true;
        activationQueue = null;
        showRetry(false);
        teardownCall();
        releaseLease();
        lease = null;
        if (message) setStatus(message, isError);
        postStatus(state);
        hangupBtn.disabled = true;
        updateChips();
    }

    function startHeartbeat() {
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        heartbeatTimer = setInterval(function () {
            if (!lease || !lease.lease_id) return;
            fetch('/api/supervise/' + encodeURIComponent(lease.lease_id) + '/heartbeat', {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', keepalive: true
            }).catch(function () {});
        }, 60000);
    }

    function attachRemoteAudio(rtc) {
        function attach(pc) {
            pc.addEventListener('track', function (event) {
                if (event.track.kind !== 'audio') return;
                audioEl.srcObject = event.streams[0] || new MediaStream([event.track]);
                audioEl.play().catch(function () {});
            });
        }
        if (rtc.connection) attach(rtc.connection);
        else rtc.on('peerconnection', data => attach(data.peerconnection));
    }

    async function placeCall() {
        if (!ua?.isConnected() || !lease || rtcSession || micPending) return;
        var pendingLease = lease;
        var stream;
        var context;
        micPending = true;
        micDevice.disabled = true;
        try {
            stream = await captureMic(micId);
            if (lease !== pendingLease) { stopStream(stream); return; }
            context = new AudioContext();
            var source = context.createMediaStreamSource(stream);
            var gain = context.createGain();
            var destination = context.createMediaStreamDestination();
            gain.gain.value = Number(micLevel.value) / 100;
            source.connect(gain).connect(destination);
            mic = { context, source, gain, destination };
            context.onstatechange = () => {
                if (mic?.context === context) enableAudio.hidden = context.state === 'running';
            };
            enableAudio.hidden = context.state === 'running';
            context.resume().catch(() => {
                if (mic?.context === context) showAudioStatus(t('audioFailed'));
            });
            rtcSession = ua.call('sip:' + lease.dial + '@' + lease.sip_domain, {
                extraHeaders: ['X-Sokrat-Supervise: ' + lease.call_token],
                mediaStream: destination.stream,
                mediaConstraints: { audio: true, video: false },
                rtcOfferConstraints: { offerToReceiveAudio: true, offerToReceiveVideo: false },
                pcConfig: { iceServers: [], bundlePolicy: 'max-bundle', rtcpMuxPolicy: 'require' },
                sessionTimersExpires: 120
            });
        } catch (error) {
            if (lease === pendingLease) {
                if (!mic && stream) stopStream(stream);
                if (!mic && context) void context.close();
                handleMicFailure(error);
            }
            return;
        } finally {
            micPending = false;
            micDevice.disabled = !media?.getUserMedia;
            void refreshAudioDevices();
            if (lease && lease !== pendingLease && ua?.isRegistered()) void placeCall();
        }

        attachRemoteAudio(rtcSession);

        rtcSession.on('progress', function () {
            setStatus(t('ringing'));
            postStatus('ringing');
        });
        rtcSession.on('confirmed', function () {
            finished = false;
            showRetry(false);
            setStatus(t('connected'));
            startTimer();
            hangupBtn.disabled = false;
            updateChips();
            startHeartbeat();
            postStatus('connected');
        });
        rtcSession.on('ended', function () {
            finish('ended', t('ended'));
        });
        rtcSession.on('failed', function (event) {
            var cause = String((event && event.cause) || '');
            var status = Number(event && event.response && event.response.status_code) || 0;
            var msg = t('failed');
            if (/denied media|permission/i.test(cause)) msg = t('micDenied');
            else if (status) msg = t('pbxRefused') + ' (' + status + ')';
            finish('failed', msg, true);
        });
    }

    function startRegistration(leaseData) {
        teardownCall();
        finished = false;
        // Unconfigured servers send empty values: use the dashboard host, whose
        // Apache vhost proxies /ws to Asterisk (same as the main softphone).
        if (!leaseData.wss_url) leaseData.wss_url = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws';
        if (!leaseData.sip_domain) leaseData.sip_domain = location.hostname;
        lease = leaseData;
        activeMode = leaseData.mode || '';
        activeTarget = leaseData.target || '';
        renderTarget();
        setStatus(t('connecting'));
        postStatus('connecting');

        var socket = new JsSIP.WebSocketInterface(leaseData.wss_url);
        ua = new JsSIP.UA({
            sockets: [socket],
            uri: 'sip:' + leaseData.extension + '@' + leaseData.sip_domain,
            password: leaseData.password,
            register: true,
            register_expires: 60,
            session_timers: false
        });

        ua.on('registered', function () {
            placeCall();
        });
        ua.on('registrationFailed', function () {
            finish('failed', t('failed'), true);
        });
        ua.on('disconnected', function () {
            if (!finished && !rtcSession) finish('failed', t('failed'), true);
        });

        ua.start();
    }

    function beginFromQuery() {
        // Self-serve path: fetch credentials by POSTing /api/supervise directly.
        if (!queryMode || !queryTarget) return;
        if (!/^\d+$/.test(queryTarget)) return;
        var key = queryMode + ':' + queryTarget;
        if (fetchedFor === key && lease) return;
        fetchedFor = key;
        setStatus(t('connecting'));
        fetch('/api/supervise', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ mode: queryMode, targetExtension: queryTarget })
        }).then(function (r) { return r.json().catch(function () { return {}; }).then(function (d) { return { ok: r.ok, status: r.status, data: d }; }); })
          .then(function (res) {
            if (!res.ok || !res.data.success) {
                if (lease) return; // a BC message already started us
                setStatus(errorText(res.status, res.data, 'failed'), true);
                postStatus('failed');
                return;
            }
            activateLease(res.data);
        }).catch(function () {
            if (lease) return;
            setStatus(t('failed'), true);
            postStatus('failed');
        });
    }

    var activationQueue = null;

    function activateLease(leaseData) {
        if (!leaseData || !leaseData.lease_id || !leaseData.password) return;
        // A replay of the same instruction must not restart the live call.
        if (lease?.call_token === leaseData.call_token) return;
        // Settle the microphone first: a rejected permission then costs no
        // REGISTER, and the browser prompt happens before anything is set up.
        if (micPending) { activationQueue = leaseData; return; }
        micPending = true;
        var settleMic = window.sokratMic && window.sokratMic.ensure
            ? window.sokratMic.ensure(true)
            : Promise.resolve('granted');
        settleMic.then(function (result) {
            micPending = false;
            // A newer lease arrived while the browser was asking: it wins.
            var next = activationQueue || leaseData;
            activationQueue = null;
            if (result === 'denied') {
                lease = next;
                activeMode = next.mode || '';
                activeTarget = next.target || '';
                renderTarget();
                handleMicFailure({ name: 'NotAllowedError' });
                return;
            }
            if (result && /Error$/.test(String(result))) {
                lease = next;
                activeMode = next.mode || '';
                activeTarget = next.target || '';
                renderTarget();
                handleMicFailure({ name: result });
                return;
            }
            if (hijackDialog.open) hijackDialog.close();
            showRetry(false);
            startRegistration(next);
        }, function () {
            micPending = false;
            activationQueue = null;
            handleMicFailure({});
        });
    }

    function onLeaseMessage(leaseData) {
        activateLease(leaseData);
    }

    if (bc) {
        bc.onmessage = function (event) {
            var msg = event && event.data;
            if (!msg) return;
            if (msg.type === 'lease') {
                if (!reloading) onLeaseMessage(msg.lease);
            } else if (msg.type === 'status-request') {
                postStatus(rtcSession && startedAt ? 'connected' : (lease ? 'connecting' : 'idle'));
            } else if (msg.type === 'hangup') {
                finish('ended', t('ended'));
            }
        };
        // Announce that we are listening, so the opener can re-send a lease it
        // may have posted while this page was still loading.
        try { bc.postMessage({ type: 'ready' }); } catch (_) {}
    }

    muteBtn.addEventListener('click', function () {
        if (!rtcSession) return;
        try {
            if (muted) { rtcSession.unmute(); muted = false; }
            else { rtcSession.mute(); muted = true; }
            updateMuteUi();
        } catch (_) {}
    });

    hangupBtn.addEventListener('click', function () {
        finish('ended', t('ended'));
    });

    retryBtn?.addEventListener('click', function () {
        if (!lease || rtcSession || micPending) return;
        showRetry(false);
        setStatus(t('connecting'));
        // The line is still registered after a mic failure; only a dropped
        // socket needs a fresh registration.
        if (!ua || !ua.isConnected()) startRegistration(lease);
        else void placeCall();
    });


    hijackBtn.addEventListener('click', function () {
        hijackLease = lease;
        hijackDialog.returnValue = '';
        hijackDialog.showModal();
    });

    async function changeMode(mode, current) {
        if (hijackPending || !current?.target_channel || lease !== current || !startedAt || mode === activeMode) return;
        if (mode === 'hijack' ? !current.can_hijack : !current.allow_mode_switch) return;
        hijackPending = true;
        updateChips();
        var failKey = mode === 'hijack' ? 'hijackFailed' : 'failed';
        try {
            var response = await fetch('/api/supervise', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ mode, targetExtension: current.target, expectedChannel: current.target_channel, peerId: current.peer_id || null })
            });
            var data = await response.json().catch(() => ({}));
            if (!response.ok || !data.success) {
                if (lease === current) setStatus(errorText(response.status, data, failKey), true);
                return;
            }
            if (lease === current) activateLease(data);
        } catch (_) {
            if (lease === current) setStatus(t(failKey), true);
        } finally {
            hijackPending = false;
            updateChips();
        }
    }

    chipsEl.addEventListener('click', function (event) {
        var chip = event.target.closest('.chip');
        if (chip) void changeMode(chip.dataset.mode, lease);
    });

    hijackDialog.addEventListener('close', function () {
        var current = hijackLease;
        hijackLease = null;
        if (hijackDialog.returnValue === 'hijack') void changeMode('hijack', current);
    });

    closeBtn.addEventListener('click', function () {
        releaseLease();
        window.close();
    });

    window.addEventListener('pagehide', function () {
        releaseLease();
        teardownCall();
    });

    function isBusy() {
        return Boolean(lease || rtcSession || micPending || hijackPending);
    }

    // Reload into another language, but never while a call is set up or live:
    // a reload drops the call. Also used by the dashboard launcher. Returns
    // whether the reload started.
    window.sokratSuperviseReload = function (nextLang) {
        if ((nextLang !== 'ar' && nextLang !== 'en') || nextLang === lang || reloading || isBusy()) return false;
        reloading = true; // ignore leases posted to this dying document
        window.location.replace('/supervise?lang=' + nextLang);
        return true;
    };

    // Initial state.
    updateMuteUi();
    updateChips();

    if (!window.isSecureContext) {
        insecureEl.classList.remove('hidden');
        phoneEl.classList.add('hidden');
    } else {
        phoneEl.classList.remove('hidden');
        renderTarget();
        setStatus(t('waiting'));
        if (queryMode && queryTarget) {
            setTimeout(beginFromQuery, 30);
        }
    }
})();
