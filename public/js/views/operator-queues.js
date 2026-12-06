/*
 * Live operator queues strip.
 *
 * Reads GET /api/operator/queues (same origin) and renders configured queues
 * without injecting server data as HTML. Polling pauses while the tab is
 * hidden and never overlaps a request that is still in flight.
 */
(function (global) {
    'use strict';

    var DEFAULT_ENDPOINT = '/api/operator/queues';
    var DEFAULT_REFRESH_MS = 5000;
    var DEFAULT_REQUEST_TIMEOUT_MS = 4500;

    var DEFAULT_LABELS = {
        loading: 'Loading queue status...',
        lastUpdate: 'Last update',
        available: 'Live',
        unavailable: 'Unavailable',
        waiting: 'Waiting',
        caller: 'Caller',
        wait: 'Wait',
        position: '#',
        noCallers: 'No callers waiting',
        queueUnavailable: 'Queue status unavailable',
        noQueues: 'No call queues configured.',
        liveUnavailable: 'Live queue status unavailable.',
        stale: 'Live queue status unavailable. Showing last update',
        unknownCaller: 'Unknown caller',
        unnamedQueue: 'Unnamed queue'
    };

    function textValue(value) {
        if (typeof value === 'string') return value.trim();
        if (typeof value === 'number' && Number.isFinite(value)) return String(value);
        return '';
    }

    function wholeSeconds(value) {
        var number = Number(value);
        if (!Number.isFinite(number) || number < 0) return 0;
        return Math.floor(number);
    }

    function positiveInteger(value, fallback) {
        var number = Number(value);
        if (!Number.isFinite(number) || number <= 0) return fallback;
        return Math.floor(number);
    }

    function formatWaitSeconds(value) {
        var total = wholeSeconds(value);
        var hours = Math.floor(total / 3600);
        var minutes = Math.floor((total % 3600) / 60);
        var seconds = total % 60;
        var mm = minutes < 10 ? '0' + minutes : String(minutes);
        var ss = seconds < 10 ? '0' + seconds : String(seconds);
        return hours > 0 ? hours + ':' + mm + ':' + ss : mm + ':' + ss;
    }

    function formatClock(value) {
        var date = value instanceof Date ? value : new Date(value);
        if (Number.isNaN(date.getTime())) return '';
        function pad(number) { return number < 10 ? '0' + number : String(number); }
        return pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds());
    }

    function normalizeSnapshot(payload) {
        if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !Array.isArray(payload.queues)) {
            throw new Error('Invalid queue snapshot payload');
        }

        var updatedAt = null;
        if (typeof payload.updatedAt === 'string' && payload.updatedAt.trim()) {
            var parsed = new Date(payload.updatedAt);
            if (!Number.isNaN(parsed.getTime())) updatedAt = parsed.toISOString();
        }

        var queues = payload.queues.filter(function (queue) {
            return queue && typeof queue === 'object' && !Array.isArray(queue);
        }).map(function (queue) {
            var id = textValue(queue.id);
            var name = textValue(queue.name) || id;
            var waiting = Array.isArray(queue.waiting) ? queue.waiting.filter(function (caller) {
                return caller && typeof caller === 'object' && !Array.isArray(caller);
            }).map(function (caller, index) {
                var position = positiveInteger(caller.position, index + 1);
                return {
                    position: position,
                    caller: textValue(caller.caller),
                    name: textValue(caller.name),
                    waitSeconds: wholeSeconds(caller.waitSeconds)
                };
            }) : [];

            return {
                id: id,
                name: name,
                available: queue.available === true,
                waiting: waiting
            };
        });

        return { updatedAt: updatedAt, queues: queues };
    }

    function readLabels(doc, rootEl) {
        var node = null;
        if (rootEl && typeof rootEl.querySelector === 'function') {
            node = rootEl.querySelector('#operatorQueuesI18n');
        }
        if (!node && doc && typeof doc.getElementById === 'function') {
            node = doc.getElementById('operatorQueuesI18n');
        }
        if (!node || typeof node.textContent !== 'string' || !node.textContent) {
            return Object.assign({}, DEFAULT_LABELS);
        }
        try {
            var parsed = JSON.parse(node.textContent);
            return parsed && typeof parsed === 'object'
                ? Object.assign({}, DEFAULT_LABELS, parsed)
                : Object.assign({}, DEFAULT_LABELS);
        } catch (error) {
            return Object.assign({}, DEFAULT_LABELS);
        }
    }

    function createController(rootEl, options) {
        if (!rootEl) throw new Error('Queue section root is required');

        options = options || {};
        var doc = options.document || global.document || rootEl;
        var win = options.window || global;
        var fetchImpl = options.fetch || (win && typeof win.fetch === 'function' ? win.fetch.bind(win) : null);
        var labels = options.labels
            ? Object.assign({}, DEFAULT_LABELS, options.labels)
            : readLabels(doc, rootEl);
        var endpoint = options.endpoint || (typeof rootEl.getAttribute === 'function'
            ? rootEl.getAttribute('data-endpoint')
            : '') || DEFAULT_ENDPOINT;
        var attrRefresh = typeof rootEl.getAttribute === 'function'
            ? rootEl.getAttribute('data-refresh-ms')
            : null;
        var refreshMs = positiveInteger(options.refreshMs || attrRefresh, DEFAULT_REFRESH_MS);
        var timeoutMs = positiveInteger(options.timeoutMs, DEFAULT_REQUEST_TIMEOUT_MS);
        var now = options.now || function () { return Date.now(); };
        var AbortCtor = options.AbortController
            || (win && typeof win.AbortController === 'function' ? win.AbortController : null);
        var timers = options.timers || {
            setInterval: function (fn, ms) { return win.setInterval(fn, ms); },
            clearInterval: function (id) { return win.clearInterval(id); },
            setTimeout: function (fn, ms) { return win.setTimeout(fn, ms); },
            clearTimeout: function (id) { return win.clearTimeout(id); }
        };

        var els = {
            grid: rootEl.querySelector('#operatorQueuesGrid'),
            count: rootEl.querySelector('#operatorQueuesCount'),
            updated: rootEl.querySelector('#operatorQueuesUpdated'),
            status: rootEl.querySelector('#operatorQueuesStatus'),
            dot: rootEl.querySelector('#operatorQueuesDot')
        };

        var snapshot = null;
        var lastSuccessAt = 0;
        var lastError = null;
        var intervalId = null;
        var activeAbort = null;
        var inFlight = false;
        var destroyed = false;
        var isHidden = function () { return Boolean(doc && doc.hidden); };

        function make(tag, className, text) {
            var node = doc.createElement(tag);
            if (className) node.className = className;
            if (text !== undefined) node.textContent = text;
            return node;
        }

        function replaceChildren(target, nodes) {
            if (!target) return;
            target.replaceChildren.apply(target, nodes);
        }

        function setStatus(text, kind) {
            if (!els.status) return;
            els.status.textContent = text || '';
            if (els.status.classList) {
                els.status.classList.toggle('is-visible', Boolean(text));
                els.status.classList.toggle('is-warning', kind === 'warning');
                els.status.classList.toggle('is-error', kind === 'error');
            }
        }

        function setDot(kind) {
            if (!els.dot || !els.dot.classList) return;
            els.dot.classList.toggle('is-stale', kind === 'stale');
            els.dot.classList.toggle('is-error', kind === 'error');
        }

        function setCount(value) {
            if (els.count) els.count.textContent = value;
        }

        function setUpdated(date) {
            if (!els.updated) return;
            var clock = date ? formatClock(date) : '';
            els.updated.textContent = clock ? labels.lastUpdate + ' ' + clock : '';
        }

        function setToggleCount() {
            if (!doc || typeof doc.getElementById !== 'function') return;
            var badge = doc.getElementById('operatorQueuesToggleCount');
            if (!badge) return;
            var total = snapshot ? snapshot.queues.reduce(function (sum, queue) {
                return sum + queue.waiting.length;
            }, 0) : null;
            badge.textContent = total === null ? '—' : String(total);
            if (badge.classList) badge.classList.toggle('has-waiting', Boolean(total));
        }

        function createQueueCard(queue) {
            var card = make('article', 'operator-queue-card panel-surface' + (queue.available ? '' : ' is-unavailable'));
            card.setAttribute('data-queue-id', queue.id);

            var head = make('div', 'operator-queue-head');
            var titleWrap = make('div', 'operator-queue-title-wrap');
            titleWrap.appendChild(make('h4', 'operator-queue-name', queue.name || labels.unnamedQueue));
            if (queue.id) titleWrap.appendChild(make('span', 'operator-queue-id', '#' + queue.id));
            head.appendChild(titleWrap);
            head.appendChild(make(
                'span',
                'operator-queue-badge ' + (queue.available ? 'is-available' : 'is-unavailable'),
                queue.available ? labels.available : labels.unavailable
            ));
            card.appendChild(head);

            var meta = make('div', 'operator-queue-meta');
            var waitingCount = make(
                'span',
                'operator-queue-waiting-count' + (queue.available && queue.waiting.length > 0 ? ' has-waiting' : ''),
                labels.waiting + ': ' + (queue.available ? queue.waiting.length : '—')
            );
            meta.appendChild(waitingCount);
            card.appendChild(meta);

            if (queue.waiting.length > 0) {
                var columns = make('div', 'operator-queue-waiting-head');
                columns.appendChild(make('span', 'operator-queue-col-pos', labels.position));
                columns.appendChild(make('span', 'operator-queue-col-caller', labels.caller));
                columns.appendChild(make('span', 'operator-queue-col-wait', labels.wait));
                card.appendChild(columns);

                var list = make('ol', 'operator-queue-waiting');
                queue.waiting.forEach(function (caller, index) {
                    var row = make('li', 'operator-queue-waiting-row');
                    row.appendChild(make('span', 'operator-queue-position', String(caller.position || (index + 1))));
                    var callerCell = make('span', 'operator-queue-caller');
                    var displayName = caller.name || '';
                    callerCell.appendChild(make(
                        'span',
                        'operator-queue-caller-name',
                        displayName || caller.caller || labels.unknownCaller
                    ));
                    if (displayName && caller.caller) {
                        callerCell.appendChild(make('span', 'operator-queue-caller-num', caller.caller));
                    }
                    row.appendChild(callerCell);
                    row.appendChild(make('span', 'operator-queue-wait', formatWaitSeconds(caller.waitSeconds)));
                    list.appendChild(row);
                });
                card.appendChild(list);
            } else {
                card.appendChild(make(
                    'div',
                    'operator-queue-empty',
                    queue.available ? labels.noCallers : labels.queueUnavailable
                ));
            }

            return card;
        }

        function renderSnapshot() {
            if (!snapshot) return;
            rootEl.classList.remove('is-stale');
            setDot('ok');
            setStatus('', null);
            setCount(String(snapshot.queues.length));
            setUpdated(snapshot.updatedAt ? new Date(snapshot.updatedAt) : new Date(lastSuccessAt));
            setToggleCount();
            if (!els.grid) return;

            if (snapshot.queues.length === 0) {
                replaceChildren(els.grid, [make('div', 'operator-queues-empty', labels.noQueues)]);
                return;
            }

            replaceChildren(els.grid, snapshot.queues.map(createQueueCard));
        }

        function renderFailure() {
            if (snapshot) {
                rootEl.classList.add('is-stale');
                setDot('stale');
                setStatus(labels.stale + ' ' + formatClock(new Date(lastSuccessAt)), 'warning');
                setToggleCount();
                return;
            }

            rootEl.classList.remove('is-stale');
            setDot('error');
            setCount('—');
            setUpdated(null);
            setToggleCount();
            setStatus(labels.liveUnavailable, 'error');
            if (els.grid) {
                replaceChildren(els.grid, [make('div', 'operator-queues-empty is-error', labels.liveUnavailable)]);
            }
        }

        function refresh() {
            if (destroyed || inFlight || isHidden()) return Promise.resolve(false);

            inFlight = true;
            var abort = AbortCtor ? new AbortCtor() : null;
            activeAbort = abort;
            var timeoutId = timers.setTimeout(function () {
                if (abort) abort.abort();
            }, timeoutMs);
            var requestOptions = {
                method: 'GET',
                credentials: 'same-origin',
                cache: 'no-store',
                headers: { Accept: 'application/json' }
            };
            if (abort) requestOptions.signal = abort.signal;

            return Promise.resolve().then(function () {
                if (typeof fetchImpl !== 'function') throw new Error('Queue snapshot fetch is unavailable');
                return fetchImpl(endpoint, requestOptions);
            }).then(function (response) {
                if (destroyed) return false;
                if (!response || !response.ok) throw new Error('Queue snapshot request failed');
                return response.json();
            }).then(function (payload) {
                if (destroyed) return false;
                var normalized = normalizeSnapshot(payload);
                snapshot = normalized;
                lastSuccessAt = now();
                lastError = null;
                renderSnapshot();
                return true;
            }).catch(function (error) {
                if (destroyed) return false;
                lastError = error || new Error('Queue snapshot request failed');
                renderFailure();
                return false;
            }).then(function (result) {
                timers.clearTimeout(timeoutId);
                activeAbort = null;
                inFlight = false;
                return result;
            });
        }

        function start() {
            if (destroyed || intervalId !== null || isHidden()) return;
            intervalId = timers.setInterval(function () {
                if (!isHidden()) refresh();
            }, refreshMs);
        }

        function stop() {
            if (intervalId === null) return;
            timers.clearInterval(intervalId);
            intervalId = null;
        }

        function onVisibilityChange() {
            if (destroyed) return;
            if (isHidden()) {
                stop();
            } else {
                start();
                refresh();
            }
        }

        if (doc && typeof doc.addEventListener === 'function') {
            doc.addEventListener('visibilitychange', onVisibilityChange);
        }

        if (!isHidden()) {
            refresh();
            start();
        }

        return {
            refresh: refresh,
            start: start,
            stop: stop,
            destroy: function () {
                destroyed = true;
                stop();
                if (activeAbort) activeAbort.abort();
                if (doc && typeof doc.removeEventListener === 'function') {
                    doc.removeEventListener('visibilitychange', onVisibilityChange);
                }
            },
            getSnapshot: function () { return snapshot; },
            getState: function () {
                return {
                    endpoint: endpoint,
                    refreshMs: refreshMs,
                    timeoutMs: timeoutMs,
                    inFlight: inFlight,
                    lastSuccessAt: lastSuccessAt,
                    lastError: lastError
                };
            }
        };
    }

    function autoInit(doc) {
        // DOMContentLoaded passes an Event, not a Document. Only accept an
        // explicit document argument when it actually looks like one.
        var targetDoc = (doc && typeof doc.getElementById === 'function')
            ? doc
            : (typeof document !== 'undefined' ? document : null);
        if (!targetDoc) return null;
        var section = targetDoc.getElementById('operatorQueuesSection');
        if (!section || section.getAttribute('data-operator-queues-ready') === '1') return null;
        section.setAttribute('data-operator-queues-ready', '1');
        var controller = createController(section, doc && typeof doc.getElementById === 'function' ? { document: doc } : undefined);
        if (global) global.OperatorQueuesController = controller;
        return controller;
    }

    var api = {
        DEFAULT_ENDPOINT: DEFAULT_ENDPOINT,
        DEFAULT_REFRESH_MS: DEFAULT_REFRESH_MS,
        DEFAULT_REQUEST_TIMEOUT_MS: DEFAULT_REQUEST_TIMEOUT_MS,
        formatWaitSeconds: formatWaitSeconds,
        formatClock: formatClock,
        normalizeSnapshot: normalizeSnapshot,
        createController: createController,
        autoInit: autoInit
    };

    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    if (global) global.OperatorQueues = api;

    if (typeof window !== 'undefined' && typeof document !== 'undefined') {
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', function () { autoInit(); }, { once: true });
        } else {
            autoInit();
        }
    }
})(typeof window !== 'undefined' ? window : globalThis);
