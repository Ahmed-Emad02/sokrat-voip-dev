/* Sokrat supervisor softphone launcher + Live Panel badge. */
(function () {
    'use strict';

    var BC = 'sokrat_supervise';
    var bc = null;
    try { bc = new BroadcastChannel(BC); } catch (_) {}

    var isRtl = document.documentElement.dir === 'rtl';
    var active = { leaseId: null, mode: '', target: '', startedAt: null };
    var tickTimer = null;
    var pendingLease = null;

    // Why a supervision attempt failed, for the panel toast (the popup shows
    // the same reason in place).
    var REASON_LABEL = {
        en: {
            micDenied: 'Microphone access is blocked for this site. Allow it in the address bar, then Retry in the supervisor window.',
            micMissing: 'No microphone was found. Connect one, then Retry in the supervisor window.',
            micBusy: 'The microphone is in use by another app. Close it, then Retry in the supervisor window.'
        },
        ar: {
            micDenied: 'تم حجب الوصول إلى الميكروفون لهذا الموقع. اسمح به من شريط العنوان ثم اضغط إعادة المحاولة.',
            micMissing: 'لم يتم العثور على ميكروفون. وصّل واحدًا ثم اضغط إعادة المحاولة.',
            micBusy: 'الميكروفون مستخدم في تطبيق آخر. أغلقه ثم اضغط إعادة المحاولة.'
        }
    };

    var MODE_LABEL = {
        en: { listen: 'Listen', whisper: 'Whisper', barge: 'Barge', hijack: 'Hijack' },
        ar: { listen: 'استماع', whisper: 'همس', barge: 'تدخل', hijack: 'سحب' }
    };

    function el(id) { return document.getElementById(id); }
    function modeLabel(mode) { return (MODE_LABEL[isRtl ? 'ar' : 'en'][mode]) || String(mode || ''); }

    function fmt(ms) {
        var total = Math.max(0, Math.floor((ms || 0) / 1000));
        var h = Math.floor(total / 3600);
        var m = Math.floor((total % 3600) / 60);
        var s = total % 60;
        var mm = String(m).padStart(2, '0');
        var ss = String(s).padStart(2, '0');
        return h > 0 ? h + ':' + mm + ':' + ss : mm + ':' + ss;
    }

    function badge() { return el('superviseBadge'); }
    function badgeText() { return el('superviseBadgeText'); }

    function hideBadge() {
        if (badge()) badge().classList.add('hidden');
        if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
    }

    function renderBadge() {
        if (!badge() || !badgeText()) return;
        if (!active.target) { hideBadge(); return; }
        badge().classList.remove('hidden');
        var time = active.startedAt ? fmt(Date.now() - active.startedAt) : '00:00';
        var prefix = isRtl ? 'مراقبة' : 'Supervising';
        badgeText().textContent = prefix + ' ' + '\u2066' + active.target + '\u2069' + ' \u00b7 ' + modeLabel(active.mode) + ' \u00b7 ' + time;
    }

    function startTicking() {
        if (tickTimer) clearInterval(tickTimer);
        tickTimer = setInterval(renderBadge, 1000);
    }

    function onStatus(msg) {
        if (!msg) return;
        if (msg.state === 'connected') {
            active = { leaseId: msg.leaseId || active.leaseId, mode: msg.mode, target: msg.target, startedAt: msg.startedAt || Date.now() };
            renderBadge();
            startTicking();
        } else if (msg.state === 'connecting' || msg.state === 'ringing') {
            active = { leaseId: msg.leaseId || active.leaseId, mode: msg.mode, target: msg.target, startedAt: null };
            renderBadge();
            if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
        } else {
            active = { leaseId: null, mode: '', target: '', startedAt: null };
            // The call is over: a reloaded popup must not replay its lease.
            if (msg.state === 'ended' || msg.state === 'failed') pendingLease = null;
            hideBadge();
            if (msg.state === 'failed') {
                var why = msg.extra && msg.extra.reason && REASON_LABEL[isRtl ? 'ar' : 'en'][msg.extra.reason];
                if (why && typeof window.showToast === 'function') window.showToast(why, 'error');
            }
        }
    }

    if (bc) {
        bc.onmessage = function (event) {
            var msg = event && event.data;
            if (!msg) return;
            if (msg.type === 'ready') {
                // The popup is now listening; re-send a lease it may have missed
                // while its page was still loading.
                if (pendingLease) {
                    try { bc.postMessage({ type: 'lease', lease: pendingLease }); } catch (_) {}
                }
            } else if (msg.type === 'status') {
                onStatus(msg);
            }
        };
        // Ask a popup that survived a dashboard navigation for its current state.
        try { bc.postMessage({ type: 'status-request' }); } catch (_) {}
    }

    function start(mode, ext, peerId) {
        var lang = isRtl ? 'ar' : 'en';
        // Open with an empty URL: that returns the existing named window
        // untouched (Chrome reloads it if given a URL, even the same one, which
        // would drop the call). Only a freshly created blank window is navigated;
        // a reused one is reloaded into the dashboard language only when idle.
        var url = '/supervise?lang=' + lang;
        var win = window.open('', 'sokratSupervise', 'width=380,height=520');
        if (!win) return false;
        var isFresh = true;
        try { isFresh = !win.location.pathname || win.location.href === 'about:blank'; } catch (_) {}
        if (isFresh) {
            win.location.href = url;
        } else {
            // The popup refuses while a call is active (a reload drops it).
            try {
                if (win.document.documentElement.lang !== lang && typeof win.sokratSuperviseReload === 'function') {
                    win.sokratSuperviseReload(lang);
                }
            } catch (_) {}
        }
        try { win.focus(); } catch (_) {}
        fetch('/api/supervise', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ mode: mode, targetExtension: ext, peerId: peerId || null })
        }).then(function (r) { return r.json().catch(function () { return {}; }).then(function (d) { return { ok: r.ok, data: d }; }); })
          .then(function (res) {
            if (!res.ok || !res.data.success) {
                var fallback = isRtl ? 'تعذّر بدء الإشراف' : 'Could not start supervision';
                if (typeof window.showToast === 'function') window.showToast((!isRtl && res.data.error) || fallback, 'error');
                return;
            }
            pendingLease = res.data;
            if (bc) { try { bc.postMessage({ type: 'lease', lease: res.data }); } catch (_) {} }
        }).catch(function () {});
        return true;
    }

    function hangupActive() {
        if (active.leaseId) {
            try {
                fetch('/api/supervise/' + encodeURIComponent(active.leaseId), { method: 'DELETE', keepalive: true }).catch(function () {});
            } catch (_) {}
        }
        if (bc) { try { bc.postMessage({ type: 'hangup' }); } catch (_) {} }
        hideBadge();
    }

    function init() {
        var hangupBtn = el('superviseBadgeHangup');
        if (hangupBtn) hangupBtn.addEventListener('click', hangupActive);
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();

    window.sokratSupervise = {
        start: start,
        hangup: hangupActive
    };
})();
