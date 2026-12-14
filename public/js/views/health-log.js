/* SysMon › Hardware & Crashes: reads /api/health-log (health logger events). */
(function () {
    'use strict';

    var panel = document.getElementById('panel-health');
    var list = document.getElementById('healthEventList');
    if (!panel || !list) return;

    var T = {};
    try { T = JSON.parse(panel.getAttribute('data-health-strings') || '{}'); } catch (_) {}
    var isRtl = document.documentElement.dir === 'rtl';
    var locale = isRtl ? 'ar-EG' : undefined;

    var el = function (id) { return document.getElementById(id); };
    var rangeSel = el('healthRange');
    var sevSel = el('healthSeverity');
    var catSel = el('healthCategory');
    var unackedBox = el('healthUnackedOnly');
    var loading = false;

    function make(tag, cls, text) {
        var node = document.createElement(tag);
        if (cls) node.className = cls;
        if (text != null) node.textContent = text;
        return node;
    }

    function fmtTime(ms) {
        try {
            return new Date(ms).toLocaleString(locale, {
                year: 'numeric', month: 'short', day: '2-digit',
                hour: '2-digit', minute: '2-digit', second: '2-digit'
            });
        } catch (_) {
            return new Date(ms).toISOString();
        }
    }

    function catLabel(cat) {
        return (T.categories && T.categories[cat]) || cat;
    }

    function query() {
        var params = new URLSearchParams();
        params.set('days', rangeSel.value || '7');
        if (sevSel.value) params.set('severity', sevSel.value);
        if (catSel.value) params.set('category', catSel.value);
        if (unackedBox.checked) params.set('unacked', '1');
        return params.toString();
    }

    function setBadge(summary) {
        var badge = el('healthTabBadge');
        var n = summary.critical + summary.warning;
        if (!badge) return;
        badge.textContent = n > 99 ? '99+' : String(n);
        badge.classList.toggle('hidden', n === 0);
        badge.classList.toggle('is-critical', summary.critical > 0);
    }

    function renderStatus(logger) {
        var pill = el('healthLoggerStatus');
        var warn = el('healthLoggerWarning');
        if (!pill || !logger) return;
        pill.className = 'health-status-pill ' + (logger.running ? 'is-on' : 'is-off');
        pill.textContent = logger.running ? T.running : (logger.installed ? T.notRunning : T.notInstalled);
        pill.title = logger.lastHeartbeat ? T.lastBeat + ': ' + fmtTime(logger.lastHeartbeat) : '';
        if (warn) {
            warn.textContent = logger.running ? '' : T.notRunningHelp;
            warn.classList.toggle('hidden', !!logger.running);
        }
    }

    function renderCategories(categories) {
        var current = catSel.value;
        var seen = {};
        Array.prototype.forEach.call(catSel.options, function (o) { seen[o.value] = true; });
        (categories || []).forEach(function (c) {
            if (seen[c]) return;
            var o = make('option', '', catLabel(c));
            o.value = c;
            catSel.appendChild(o);
        });
        catSel.value = current;
    }

    function renderEvents(data) {
        list.textContent = '';
        var events = data.events || [];
        el('healthShowing').textContent = events.length
            ? T.showing + ' ' + events.length + (data.total > events.length ? ' ' + T.of + ' ' + data.total : '')
            : '';
        if (!events.length) {
            var empty = make('div', 'health-empty panel-surface');
            empty.appendChild(make('div', 'health-empty-icon', '✓'));
            empty.appendChild(make('div', 'health-empty-title', T.emptyTitle));
            empty.appendChild(make('div', 'health-empty-text', T.emptyText));
            list.appendChild(empty);
            return;
        }
        events.forEach(function (e) {
            var row = make('div', 'health-event panel-surface is-' + e.severity + (e.acked ? ' is-acked' : ''));
            var head = make('div', 'health-event-head');

            var main = make('button', 'health-event-main');
            main.type = 'button';
            main.setAttribute('aria-expanded', 'false');
            var top = make('div', 'health-event-top');
            top.appendChild(make('span', 'health-sev is-' + e.severity, T[e.severity] || e.severity));
            top.appendChild(make('span', 'health-cat', catLabel(e.category)));
            var time = make('span', 'health-time', fmtTime(e.ts));
            time.dir = 'ltr';
            top.appendChild(time);
            if (e.count > 1) top.appendChild(make('span', 'health-count', '×' + e.count));
            main.appendChild(top);
            main.appendChild(make('div', 'health-title', e.title));
            head.appendChild(main);

            var ack = make('button', 'health-ack', e.acked ? T.acked : T.ack);
            ack.type = 'button';
            ack.disabled = !!e.acked;
            ack.addEventListener('click', function () { acknowledge([e.id], ack); });
            head.appendChild(ack);
            row.appendChild(head);

            var body = make('div', 'health-event-body hidden');
            if (e.message) body.appendChild(make('p', 'health-message', e.message));
            body.appendChild(make('p', 'health-meta', T.source + ': ' + e.source));
            if (e.details) {
                var pre = make('pre', 'health-details', e.details);
                pre.dir = 'ltr';
                body.appendChild(pre);
            }
            row.appendChild(body);
            main.addEventListener('click', function () {
                var open = body.classList.toggle('hidden') === false;
                main.setAttribute('aria-expanded', open ? 'true' : 'false');
            });
            list.appendChild(row);
        });
    }

    function loadSummary() {
        return fetch('/api/health-log/summary', { cache: 'no-store' })
            .then(function (r) { return r.json(); })
            .then(function (d) {
                if (!d || !d.success) return;
                el('healthCountCritical').textContent = d.unacked.critical;
                el('healthCountWarning').textContent = d.unacked.warning;
                el('healthCountInfo').textContent = d.unacked.info;
                setBadge(d.unacked);
                renderStatus(d.logger);
            })
            .catch(function () {});
    }

    function load() {
        if (loading) return;
        loading = true;
        el('healthExportBtn').href = '/api/health-log/export.csv?' + query();
        if (!list.childElementCount) list.appendChild(make('div', 'health-empty-text', T.loading));
        fetch('/api/health-log/events?' + query(), { cache: 'no-store' })
            .then(function (r) { return r.json(); })
            .then(function (d) {
                if (!d || !d.success) throw new Error('bad response');
                renderCategories(d.categories);
                renderStatus(d.logger);
                renderEvents(d);
            })
            .catch(function () {
                list.textContent = '';
                list.appendChild(make('div', 'health-logger-warning', T.loadFailed));
            })
            .then(function () { loading = false; });
        loadSummary();
    }

    function acknowledge(ids, button) {
        if (button) button.disabled = true;
        var body = ids === 'all' ? { all: true } : { ids: ids };
        fetch('/api/health-log/ack', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        })
            .then(function (r) { return r.json(); })
            .then(function (d) { if (d && d.success) load(); else if (button) button.disabled = false; })
            .catch(function () { if (button) button.disabled = false; });
    }

    [rangeSel, sevSel, catSel, unackedBox].forEach(function (input) {
        input.addEventListener('change', load);
    });
    el('healthRefreshBtn').addEventListener('click', load);
    el('healthAckAllBtn').addEventListener('click', function () { acknowledge('all', this); });
    document.querySelectorAll('[data-health-severity]').forEach(function (card) {
        card.addEventListener('click', function () {
            sevSel.value = card.getAttribute('data-health-severity');
            unackedBox.checked = true;
            load();
        });
    });

    window.sokratHealthLog = { load: load };

    // The tab badge is useful on every SysMon visit, not only on this tab.
    loadSummary();
    if (localStorage.getItem('activeStorageTab') === 'health') load();
})();
