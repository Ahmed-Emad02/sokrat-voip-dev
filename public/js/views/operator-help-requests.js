/*
 * Live operator "help requests" strip.
 *
 * Agents ask their Group Admins for help from the desktop app; the backend
 * scopes GET /api/help-requests to the admin extensions this session is linked
 * to. Cards never inject server text as HTML (message text goes through
 * textContent), and the four supervision actions reuse the page's existing
 * window.handleSelectAction() flow so the same permission checks and the same
 * supervise popup apply.
 */
(function (global) {
    'use strict';

    var cfg = global.HelpRequestsConfig || {};
    var isRtl = cfg.isRtl === true;
    var perms = cfg.perms || {};
    var L = cfg.text || {};

    var ENDPOINT = '/api/help-requests';
    var HANDLED_HOLD_MS = 4000;
    var SUPERVISE_MODES = ['listen', 'whisper', 'barge', 'hijack'];

    var stripEl = null;
    var listEl = null;
    var countEl = null;
    var requests = new Map();
    var cardRefs = new Map();
    var tickTimer = null;
    var socketRef = null;
    var loading = false;
    var audioCtx = null;
    var pendingAction = null;

    function make(tag, className, text) {
        var node = document.createElement(tag);
        if (className) node.className = className;
        if (text != null) node.textContent = text;
        return node;
    }

    function num(value, className) {
        var node = make('bdi', 'ltr-num' + (className ? ' ' + className : ''), value == null ? '' : String(value));
        node.setAttribute('dir', 'ltr');
        return node;
    }

    function label(key, fallback) {
        var value = L[key];
        return typeof value === 'string' && value ? value : fallback;
    }

    function actionLabel(action) {
        switch (action) {
            case 'listen': return label('listen', 'Listen');
            case 'whisper': return label('whisper', 'Whisper');
            case 'barge': return label('barge', 'Barge');
            case 'hijack': return label('hijack', 'Hijack');
            case 'dismiss': return label('dismiss', 'Dismiss');
            case 'call': return label('call', 'Call');
            default: return action || '';
        }
    }

    function formatDuration(sinceMs) {
        var total = Math.max(0, Math.floor((Date.now() - sinceMs) / 1000));
        var h = Math.floor(total / 3600);
        var m = Math.floor((total % 3600) / 60);
        var s = total % 60;
        var mm = m < 10 ? '0' + m : String(m);
        var ss = s < 10 ? '0' + s : String(s);
        return h > 0 ? h + ':' + mm + ':' + ss : mm + ':' + ss;
    }

    // Relative "time since created". One number and unit only: inside Arabic
    // the digits stay an isolated LTR run, the unit word stays RTL context.
    function agoText(createdAt) {
        var total = Math.max(0, Math.floor((Date.now() - createdAt) / 1000));
        var minutes = Math.floor(total / 60);
        if (total < 60) return { text: isRtl ? 'الآن' : 'now' };
        if (minutes < 60) return { num: String(minutes), unit: isRtl ? 'د' : 'm' };
        var hours = Math.floor(minutes / 60);
        if (hours < 24) return { num: String(hours), unit: isRtl ? 'س' : 'h' };
        return { num: String(Math.floor(hours / 24)), unit: isRtl ? 'ي' : 'd' };
    }

    function writeAgo(node, createdAt) {
        var ago = agoText(createdAt);
        node.textContent = '';
        if (ago.text) {
            node.textContent = ago.text;
            return;
        }
        if (isRtl) {
            node.appendChild(document.createTextNode('منذ '));
            node.appendChild(num(ago.num));
            node.appendChild(document.createTextNode(' ' + ago.unit));
        } else {
            node.appendChild(num(ago.num + ago.unit));
            node.appendChild(document.createTextNode(' ' + label('ago', 'ago')));
        }
    }

    function normalize(raw) {
        if (!raw || raw.id == null) return null;
        var call = raw.call && typeof raw.call === 'object' ? {
            peer: raw.call.peer == null ? '' : String(raw.call.peer),
            since: Number(raw.call.since) || 0
        } : null;
        return {
            id: String(raw.id),
            extension: raw.extension == null ? '' : String(raw.extension),
            agent_name: raw.agent_name == null ? '' : String(raw.agent_name),
            message: typeof raw.message === 'string' ? raw.message : '',
            status: typeof raw.status === 'string' ? raw.status : 'open',
            handled_by: raw.handled_by == null ? '' : String(raw.handled_by),
            handled_action: raw.handled_action == null ? '' : String(raw.handled_action),
            call: call && call.since ? call : null,
            created_at: Number(raw.created_at) || Date.now()
        };
    }

    /* ---------- toasts / sound ---------- */

    function toast(message, type) {
        if (typeof global.showToast === 'function') {
            global.showToast(message, type || 'info');
            return;
        }
        var host = document.getElementById('toastContainer');
        if (!host) return;
        var el = make('div', 'help-req-toast', message);
        el.style.transform = 'translateX(120%)';
        el.style.opacity = '0';
        host.appendChild(el);
        requestAnimationFrame(function () {
            el.style.transform = 'translateX(0)';
            el.style.opacity = '1';
        });
        setTimeout(function () {
            el.style.transform = 'translateX(120%)';
            el.style.opacity = '0';
            setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, 300);
        }, 5000);
        if (type === 'error') el.classList.add('is-error');
    }

    function beep() {
        try {
            var Ctx = global.AudioContext || global.webkitAudioContext;
            if (!Ctx) return;
            audioCtx = audioCtx || new Ctx();
            if (audioCtx.state === 'suspended' && audioCtx.resume) audioCtx.resume().catch(function () {});
            var start = audioCtx.currentTime;
            [880, 1174].forEach(function (freq, index) {
                var osc = audioCtx.createOscillator();
                var gain = audioCtx.createGain();
                var at = start + index * 0.16;
                osc.type = 'sine';
                osc.frequency.value = freq;
                gain.gain.setValueAtTime(0.0001, at);
                gain.gain.exponentialRampToValueAtTime(0.12, at + 0.02);
                gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.14);
                osc.connect(gain);
                gain.connect(audioCtx.destination);
                osc.start(at);
                osc.stop(at + 0.15);
            });
        } catch (_) {}
    }

    /* ---------- rendering ---------- */

    function setStripVisible(visible) {
        if (!stripEl) return;
        stripEl.classList.toggle('hidden', !visible);
    }

    function buildCard(req) {
        var card = make('article', 'help-req-card');
        card.setAttribute('data-help-id', req.id);
        if (req.status !== 'open') card.classList.add('is-handled');

        var head = make('div', 'help-req-head');
        var flag = make('span', 'help-req-flag', label('needs', 'Needs help'));
        head.appendChild(flag);
        if (req.agent_name) head.appendChild(make('span', 'help-req-name', req.agent_name));
        if (req.extension) head.appendChild(num(req.extension, 'help-req-ext'));
        var ago = make('span', 'help-req-ago');
        writeAgo(ago, req.created_at);
        head.appendChild(ago);
        card.appendChild(head);

        var message = make('p', 'help-req-msg', req.message.trim() ? req.message : label('noMessage', 'No message'));
        message.setAttribute('dir', 'auto');
        card.appendChild(message);

        var durationEl = null;
        if (req.call) {
            var callRow = make('div', 'help-req-call');
            callRow.appendChild(make('span', 'help-req-call-label', label('call', 'Call')));
            if (req.call.peer) callRow.appendChild(num(req.call.peer));
            durationEl = make('span', 'help-req-duration', formatDuration(req.call.since));
            durationEl.setAttribute('dir', 'ltr');
            callRow.appendChild(durationEl);
            card.appendChild(callRow);
        }

        var note = make('div', 'help-req-note hidden');
        card.appendChild(note);

        var actions = make('div', 'help-req-actions');
        if (req.status === 'open') {
            SUPERVISE_MODES.forEach(function (mode) {
                if (perms[mode] !== true) return;
                var btn = make('button', 'help-req-btn', actionLabel(mode));
                btn.type = 'button';
                btn.setAttribute('data-help-action', mode);
                btn.setAttribute('aria-label', actionLabel(mode) + ' \u2066' + req.extension + '\u2069');
                actions.appendChild(btn);
            });
            var dismiss = make('button', 'help-req-btn help-req-btn--danger', actionLabel('dismiss'));
            dismiss.type = 'button';
            dismiss.setAttribute('data-help-action', 'dismiss');
            actions.appendChild(dismiss);
        }
        card.appendChild(actions);

        cardRefs.set(req.id, { ago: ago, duration: durationEl, note: note, actions: actions });
        return card;
    }

    function render() {
        if (!listEl) return;
        var items = Array.from(requests.values()).sort(function (a, b) {
            // Oldest waiting request first: it waited longest.
            return a.created_at - b.created_at;
        });
        cardRefs.clear();
        listEl.textContent = '';
        items.forEach(function (req) {
            listEl.appendChild(buildCard(req));
        });
        if (countEl) countEl.textContent = String(items.length);
        setStripVisible(items.length > 0);
        if (!items.length) stopTicking();
        else startTicking();
    }

    function startTicking() {
        if (tickTimer) return;
        tickTimer = setInterval(function () {
            requests.forEach(function (req) {
                var refs = cardRefs.get(req.id);
                if (!refs) return;
                if (refs.ago) writeAgo(refs.ago, req.created_at);
                if (refs.duration && req.call) refs.duration.textContent = formatDuration(req.call.since);
            });
        }, 1000);
    }

    function stopTicking() {
        if (!tickTimer) return;
        clearInterval(tickTimer);
        tickTimer = null;
    }

    /* ---------- state ---------- */

    function showHandled(req) {
        var refs = cardRefs.get(req.id);
        if (!refs || !refs.note) return false;
        var by = req.handled_by;
        var note = label('handledBy', 'Handled by');
        refs.note.textContent = '';
        refs.note.appendChild(document.createTextNode(note + ' '));
        refs.note.appendChild(num(by));
        if (req.handled_action) {
            refs.note.appendChild(document.createTextNode(' (' + actionLabel(req.handled_action) + ')'));
        }
        refs.note.classList.remove('hidden');
        if (refs.actions) refs.actions.classList.add('hidden');
        return true;
    }

    function holdHandled(req) {
        requests.set(req.id, req);
        render();
        if (!showHandled(req)) {
            removeRequest(req);
            return;
        }
        setTimeout(function () {
            requests.delete(req.id);
            render();
        }, HANDLED_HOLD_MS);
    }

    function removeRequest(req) {
        if (!requests.has(req.id)) return;
        requests.delete(req.id);
        render();
    }

    function applyNew(raw) {
        var req = normalize(raw);
        if (!req || req.status !== 'open') return;
        var isNew = !requests.has(req.id);
        requests.set(req.id, req);
        render();
        if (!isNew) return;
        beep();
        var who = req.agent_name || req.extension || '';
        var text = isRtl
            ? (who + ' يحتاج مساعدة')
            : (who + ' needs help');
        toast(text, 'info');
    }

    function applyUpdate(raw) {
        var req = normalize(raw);
        if (!req) return;
        if (req.status === 'open') {
            if (!requests.has(req.id)) return;
            requests.set(req.id, req);
            render();
            return;
        }
        if (requests.has(req.id)) {
            if (req.status === 'handled' && req.handled_by) {
                holdHandled(req);
                return;
            }
            removeRequest(req);
            return;
        }
        // Already gone locally: surface who resolved it instead of a silent
        // no-op, so a second admin knows the request was taken.
        if (req.status === 'handled' && req.handled_by) {
            var note = label('handledBy', 'Handled by') + ' \u2066' + req.handled_by + '\u2069' +
                (req.handled_action ? ' (' + actionLabel(req.handled_action) + ')' : '');
            toast(note, 'info');
        }
    }

    /* ---------- network ---------- */

    function load() {
        if (loading) return;
        loading = true;
        fetch(ENDPOINT, { headers: { Accept: 'application/json' }, cache: 'no-store' })
            .then(function (res) {
                // Backend not deployed yet: stay hidden, no error surfaces.
                if (res.status === 404 || !res.ok) return null;
                return res.json();
            })
            .then(function (data) {
                if (!data || data.success === false || !Array.isArray(data.requests)) return;
                var next = new Map();
                data.requests.forEach(function (raw) {
                    var req = normalize(raw);
                    if (req && req.status === 'open') next.set(req.id, req);
                });
                // Keep a card that is showing its "handled by" note until its
                // hold timer expires instead of resurrecting it as open.
                requests.forEach(function (req, id) {
                    if (req.status !== 'open' && !next.has(id)) next.set(id, req);
                });
                requests = next;
                render();
            })
            .catch(function () {})
            .then(function () { loading = false; });
    }

    function closeRequest(id, action) {
        var refs = cardRefs.get(String(id));
        if (refs && refs.actions) {
            Array.prototype.forEach.call(refs.actions.querySelectorAll('button'), function (btn) {
                btn.disabled = true;
            });
        }
        fetch(ENDPOINT + '/' + encodeURIComponent(id) + '/close', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ action: action })
        })
            .then(function (res) { return res.json().catch(function () { return {}; }).then(function (d) { return { ok: res.ok, data: d }; }); })
            .then(function (out) {
                if (out.ok && out.data && out.data.success) {
                    var req = out.data.request ? normalize(out.data.request) : null;
                    if (req) applyUpdate(req);
                    else {
                        // No body echoed back: the caller already acted, so drop
                        // the card without waiting for the broadcast.
                        requests.delete(String(id));
                        render();
                    }
                    return;
                }
                throw new Error((out.data && out.data.error) || label('closeError', 'Could not close the request'));
            })
            .catch(function (err) {
                toast(err.message || label('closeError', 'Could not close the request'), 'error');
                var current = cardRefs.get(String(id));
                if (current && current.actions) {
                    Array.prototype.forEach.call(current.actions.querySelectorAll('button'), function (btn) {
                        btn.disabled = false;
                    });
                }
            });
    }

    /* ---------- actions ---------- */

    function onListClick(event) {
        var btn = event.target.closest ? event.target.closest('button[data-help-action]') : null;
        if (!btn || btn.disabled || !listEl.contains(btn)) return;
        var card = btn.closest('.help-req-card');
        if (!card) return;
        var id = card.getAttribute('data-help-id');
        var action = btn.getAttribute('data-help-action');
        var req = requests.get(id);
        if (!req) return;
        if (action === 'dismiss') {
            closeRequest(id, 'dismiss');
            return;
        }
        if (SUPERVISE_MODES.indexOf(action) === -1) return;
        if (typeof global.handleSelectAction !== 'function') {
            toast(label('actionUnavailable', 'Supervision action unavailable'), 'error');
            return;
        }
        // Reuse the Live Panel's own supervise flow; closing the help request
        // waits for the popup's start to actually open (see wrapSupervise()).
        pendingAction = { id: id, action: action, extension: req.extension };
        global.handleSelectAction(req.extension, action);
    }

    function wrapSupervise() {
        var api = global.sokratSupervise;
        if (!api || typeof api.start !== 'function' || api.__helpRequestsWrapped) return;
        var original = api.start;
        api.start = function (mode, extension, peerId) {
            var started = original.apply(this, arguments);
            if (started && pendingAction && pendingAction.action === mode &&
                String(pendingAction.extension) === String(extension)) {
                var done = pendingAction;
                pendingAction = null;
                closeRequest(done.id, done.action);
            }
            return started;
        };
        api.__helpRequestsWrapped = true;
    }

    function watchLaunchDialog() {
        var dialog = document.getElementById('superviseLaunchDialog');
        if (!dialog) return;
        // Cancelled or dismissed without starting: don't close the request and
        // don't leave a stale pending action behind.
        dialog.addEventListener('close', function () { pendingAction = null; });
    }

    /* ---------- socket ---------- */

    function attach(socket) {
        if (!socket || socketRef === socket) return;
        socketRef = socket;
        socket.on('helpRequest', function (payload) {
            applyNew(payload && payload.request);
        });
        socket.on('helpRequestUpdate', function (payload) {
            applyUpdate(payload && payload.request);
        });
        socket.on('connect', load);
        if (socket.connected) load();
    }

    function init() {
        stripEl = document.getElementById('helpRequestsStrip');
        listEl = document.getElementById('helpRequestsList');
        countEl = document.getElementById('helpRequestsCount');
        if (!stripEl || !listEl) return;
        listEl.addEventListener('click', onListClick);
        wrapSupervise();
        watchLaunchDialog();
        if (global.operatorSocket) attach(global.operatorSocket);
        else load();
    }

    global.HelpRequests = { attach: attach };

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
})(window);
