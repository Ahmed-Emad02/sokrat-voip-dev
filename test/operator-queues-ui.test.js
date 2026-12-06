'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ejs = require('ejs');
const vm = require('node:vm');

const rootDir = path.join(__dirname, '..');
const operatorViewPath = path.join(rootDir, 'views', 'operator.ejs');
const queueScriptPath = path.join(rootDir, 'public', 'js', 'views', 'operator-queues.js');
const queueScript = fs.readFileSync(queueScriptPath, 'utf8');
const queues = require(queueScriptPath);

const flush = () => new Promise(resolve => setImmediate(resolve));

function classList() {
    const values = new Set();
    return {
        add(...names) { names.forEach(name => values.add(name)); },
        remove(...names) { names.forEach(name => values.delete(name)); },
        toggle(name, force) {
            const enabled = force === undefined ? !values.has(name) : Boolean(force);
            if (enabled) values.add(name); else values.delete(name);
            return enabled;
        },
        contains(name) { return values.has(name); }
    };
}

function element(tagName) {
    const node = {
        tagName: String(tagName).toUpperCase(),
        className: '',
        textContent: '',
        children: [],
        attributes: {},
        classList: classList(),
        appendChild(child) { node.children.push(child); return child; },
        append(...children) { children.forEach(child => node.appendChild(child)); },
        replaceChildren(...children) {
            node.children.length = 0;
            children.forEach(child => node.appendChild(child));
        },
        setAttribute(name, value) { node.attributes[name] = String(value); },
        getAttribute(name) {
            return Object.prototype.hasOwnProperty.call(node.attributes, name) ? node.attributes[name] : null;
        }
    };
    return node;
}

function textOf(node) {
    if (!node) return '';
    let text = node.textContent || '';
    for (const child of node.children || []) text += ' ' + textOf(child);
    return text;
}

function makeDocument() {
    const listeners = {};
    return {
        hidden: false,
        createElement: element,
        addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
        removeEventListener(type, fn) {
            listeners[type] = (listeners[type] || []).filter(item => item !== fn);
        },
        dispatch(type) { (listeners[type] || []).slice().forEach(fn => fn({ type })); }
    };
}

function makeRoot() {
    const root = element('section');
    const nodes = {
        '#operatorQueuesGrid': element('div'),
        '#operatorQueuesCount': element('span'),
        '#operatorQueuesUpdated': element('span'),
        '#operatorQueuesStatus': element('div'),
        '#operatorQueuesDot': element('span')
    };
    root.querySelector = selector => nodes[selector] || null;
    root.nodes = nodes;
    root.attributes['data-endpoint'] = '/api/operator/queues';
    root.attributes['data-refresh-ms'] = '5000';
    return root;
}

function makeTimers() {
    const intervals = [];
    const timeouts = [];
    let nextId = 1;
    return {
        intervals,
        timeouts,
        setInterval(fn, ms) {
            const id = nextId++;
            intervals.push({ id, fn, ms, active: true });
            return id;
        },
        clearInterval(id) {
            const timer = intervals.find(item => item.id === id);
            if (timer) timer.active = false;
        },
        setTimeout(fn, ms) {
            const id = nextId++;
            timeouts.push({ id, fn, ms, active: true });
            return id;
        },
        clearTimeout(id) {
            const timer = timeouts.find(item => item.id === id);
            if (timer) timer.active = false;
        },
        runIntervals() {
            intervals.filter(item => item.active).forEach(item => item.fn());
        }
    };
}

function snapshot(overrides = {}) {
    return Object.assign({
        updatedAt: '2026-12-05T10:15:30.000Z',
        queues: [
            {
                id: '700',
                name: 'Sales <script>',
                available: true,
                waiting: [
                    { position: 1, caller: '+201000000001', name: 'Ahmed Emad', waitSeconds: 42 },
                    { position: 2, caller: 'Sara', name: '', waitSeconds: 3661 }
                ]
            },
            { id: '701', name: 'Support', available: true, waiting: [] },
            { id: '702', name: 'Closed', available: false, waiting: [] }
        ]
    }, overrides);
}

const controllerLabels = {
    lastUpdate: 'Last update',
    available: 'Live',
    unavailable: 'Unavailable',
    waiting: 'Waiting',
    caller: 'Caller',
    wait: 'Wait',
    noCallers: 'No callers waiting',
    queueUnavailable: 'Queue status unavailable',
    noQueues: 'No call queues configured.',
    liveUnavailable: 'Live queue status unavailable.',
    stale: 'Live queue status unavailable. Showing last update',
    unknownCaller: 'Unknown caller',
    unnamedQueue: 'Unnamed queue'
};

test('queue snapshot normalization keeps configured empty/unavailable queues', () => {
    const normalized = queues.normalizeSnapshot({
        updatedAt: '2026-12-05T10:15:30.000Z',
        queues: [
            { id: '700', name: 'Sales', available: true, waiting: [{ position: '2', caller: 20100, waitSeconds: '65' }] },
            { id: 701, name: '', available: false, waiting: [] }
        ]
    });

    assert.equal(normalized.updatedAt, '2026-12-05T10:15:30.000Z');
    assert.deepEqual(normalized.queues[0], {
        id: '700',
        name: 'Sales',
        available: true,
        waiting: [{ position: 2, caller: '20100', name: '', waitSeconds: 65 }]
    });
    assert.deepEqual(normalized.queues[1], {
        id: '701',
        name: '701',
        available: false,
        waiting: []
    });
    assert.throws(() => queues.normalizeSnapshot({ queues: 'nope' }), /Invalid queue snapshot/);
    assert.throws(() => queues.normalizeSnapshot(null), /Invalid queue snapshot/);
});

test('wait durations and clock labels stay stable for edge inputs', () => {
    assert.equal(queues.formatWaitSeconds(0), '00:00');
    assert.equal(queues.formatWaitSeconds(59), '00:59');
    assert.equal(queues.formatWaitSeconds(60), '01:00');
    assert.equal(queues.formatWaitSeconds(3661), '1:01:01');
    assert.equal(queues.formatWaitSeconds(-5), '00:00');
    assert.equal(queues.formatWaitSeconds('nope'), '00:00');
    assert.equal(queues.formatClock('not-a-date'), '');
});

test('controller renders queues, callers and wait times using text nodes', async () => {
    const doc = makeDocument();
    doc.hidden = true;
    const rootEl = makeRoot();
    const timers = makeTimers();
    const calls = [];
    const fetchImpl = (url, options) => {
        calls.push({ url, options });
        return Promise.resolve({ ok: true, json: async () => snapshot() });
    };
    const controller = queues.createController(rootEl, {
        document: doc,
        fetch: fetchImpl,
        labels: controllerLabels,
        timers,
        now: () => Date.parse('2026-12-05T10:15:31.000Z'),
        AbortController: null
    });

    doc.hidden = false;
    const ok = await controller.refresh();

    assert.equal(ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, '/api/operator/queues');
    assert.equal(calls[0].options.method, 'GET');
    assert.equal(calls[0].options.credentials, 'same-origin');
    assert.equal(calls[0].options.cache, 'no-store');

    const grid = rootEl.nodes['#operatorQueuesGrid'];
    assert.equal(grid.children.length, 3, 'one card per configured queue, including empty ones');
    assert.equal(rootEl.nodes['#operatorQueuesCount'].textContent, '3');
    assert.equal(rootEl.nodes['#operatorQueuesStatus'].textContent, '');
    assert.equal(rootEl.classList.contains('is-stale'), false);
    assert.equal(rootEl.nodes['#operatorQueuesDot'].classList.contains('is-error'), false);

    const rendered = textOf(grid);
    assert.match(rendered, /Sales <script>/, 'queue names are rendered as text, not interpreted HTML');
    assert.match(rendered, /Waiting: 2/);
    assert.match(rendered, /Ahmed Emad/);
    assert.match(rendered, /\+201000000001/, 'the number is still shown under the contact name');
    assert.match(rendered, /00:42/);
    assert.match(rendered, /1:01:01/);
    assert.match(rendered, /No callers waiting/);
    assert.match(rendered, /Waiting: —/, 'unavailable queues do not claim a known zero waiting count');
    assert.match(rendered, /Queue status unavailable/);
    assert.match(rendered, /\bLive\b/, 'available queues are labelled Live, not agent availability');
    assert.match(rendered, /Unavailable/);
});


test('waiting total is mirrored on the queue drawer button', async () => {
    const doc = makeDocument();
    doc.hidden = true;
    const rootEl = makeRoot();
    const badge = element('span');
    const toggle = element('button');
    doc.getElementById = id => id === 'operatorQueuesToggleCount' ? badge : (id === 'operatorQueuesToggleBtn' ? toggle : null);
    const controller = queues.createController(rootEl, {
        document: doc,
        fetch: () => Promise.resolve({ ok: true, json: async () => snapshot() }),
        labels: controllerLabels,
        timers: makeTimers(),
        AbortController: null
    });
    doc.hidden = false;
    await controller.refresh();
    assert.equal(badge.textContent, '2', 'button badge totals waiting callers across queues');
    assert.equal(badge.classList.contains('has-waiting'), true);

    doc.hidden = true;
    const failed = queues.createController(makeRoot(), {
        document: doc,
        fetch: () => Promise.reject(new Error('offline')),
        labels: controllerLabels,
        timers: makeTimers(),
        AbortController: null
    });
    doc.hidden = false;
    await failed.refresh();
    assert.equal(badge.textContent, '—', 'a failed first load does not claim zero waiting');
    assert.equal(badge.classList.contains('has-waiting'), false);
});

test('empty snapshots and failures are rendered as different states', async () => {
    const doc = makeDocument();
    doc.hidden = true;
    const rootEl = makeRoot();
    let response = { ok: true, json: async () => snapshot({ queues: [] }) };
    let shouldFail = false;
    const controller = queues.createController(rootEl, {
        document: doc,
        fetch: () => shouldFail ? Promise.reject(new Error('offline')) : Promise.resolve(response),
        labels: controllerLabels,
        timers: makeTimers(),
        AbortController: null
    });
    doc.hidden = false;

    await controller.refresh();
    const grid = rootEl.nodes['#operatorQueuesGrid'];
    assert.equal(rootEl.nodes['#operatorQueuesCount'].textContent, '0');
    assert.match(textOf(grid), /No call queues configured/);
    assert.equal(rootEl.nodes['#operatorQueuesStatus'].classList.contains('is-visible'), false);

    shouldFail = true;
    await controller.refresh();
    assert.equal(rootEl.classList.contains('is-stale'), true, 'previous good data is kept but marked stale');
    assert.match(textOf(grid), /No call queues configured/, 'stale data is not replaced by an error');
    assert.equal(rootEl.nodes['#operatorQueuesStatus'].classList.contains('is-warning'), true);
    assert.equal(rootEl.nodes['#operatorQueuesDot'].classList.contains('is-stale'), true);

    const fresh = queues.createController(makeRoot(), {
        document: Object.assign(makeDocument(), { hidden: false }),
        fetch: () => Promise.resolve({ ok: false, status: 503, json: async () => ({ error: 'internal detail' }) }),
        labels: controllerLabels,
        timers: makeTimers(),
        AbortController: null
    });
    await flush();
    const freshRoot = fresh.getSnapshot();
    assert.equal(freshRoot, null);
    assert.equal(fresh.getState().lastError instanceof Error, true);
    assert.equal(fresh.getState().lastError.message, 'Queue snapshot request failed', 'non-2xx never exposes the server body');
});

test('a failed first request shows an error, not an empty queue', async () => {
    const doc = makeDocument();
    doc.hidden = true;
    const rootEl = makeRoot();
    const controller = queues.createController(rootEl, {
        document: doc,
        fetch: () => Promise.resolve({ ok: false, status: 503, json: async () => ({ error: 'internal detail' }) }),
        labels: controllerLabels,
        timers: makeTimers(),
        AbortController: null
    });

    doc.hidden = false;
    await controller.refresh();

    const grid = rootEl.nodes['#operatorQueuesGrid'];
    assert.match(textOf(grid), /Live queue status unavailable/);
    assert.doesNotMatch(textOf(grid), /No call queues configured/);
    assert.equal(rootEl.nodes['#operatorQueuesCount'].textContent, '—');
    assert.equal(rootEl.nodes['#operatorQueuesStatus'].classList.contains('is-error'), true);
    assert.equal(rootEl.nodes['#operatorQueuesDot'].classList.contains('is-error'), true);
    assert.equal(rootEl.classList.contains('is-stale'), false);
});

test('refresh requests never overlap while one is still running', async () => {
    const doc = makeDocument();
    doc.hidden = true;
    const rootEl = makeRoot();
    let calls = 0;
    let resolveRequest;
    const pending = new Promise(resolve => { resolveRequest = resolve; });
    const controller = queues.createController(rootEl, {
        document: doc,
        fetch: () => {
            calls += 1;
            return pending;
        },
        labels: controllerLabels,
        timers: makeTimers(),
        AbortController: null
    });

    doc.hidden = false;
    const first = controller.refresh();
    await flush();
    const second = controller.refresh();
    assert.equal(calls, 1, 'the second tick is skipped while the first request is in flight');
    assert.equal(await second, false);

    resolveRequest({ ok: true, json: async () => snapshot() });
    assert.equal(await first, true);
    assert.equal(controller.getState().inFlight, false);

    const third = controller.refresh();
    await flush();
    assert.equal(calls, 2, 'a new request is allowed after the previous one settles');
    assert.equal(await third, true);
});

test('polling pauses while hidden and refreshes immediately on resume', async () => {
    const doc = makeDocument();
    const rootEl = makeRoot();
    const timers = makeTimers();
    let calls = 0;
    const controller = queues.createController(rootEl, {
        document: doc,
        fetch: () => {
            calls += 1;
            return Promise.resolve({ ok: true, json: async () => snapshot() });
        },
        labels: controllerLabels,
        timers,
        AbortController: null
    });

    await flush();
    assert.equal(calls, 1, 'starts with an immediate refresh');
    assert.equal(timers.intervals.length, 1);
    assert.equal(timers.intervals[0].ms, 5000);

    timers.runIntervals();
    await flush();
    assert.equal(calls, 2);

    doc.hidden = true;
    doc.dispatch('visibilitychange');
    timers.runIntervals();
    await flush();
    assert.equal(calls, 2, 'hidden tabs do not poll');

    doc.hidden = false;
    doc.dispatch('visibilitychange');
    await flush();
    assert.equal(calls, 3, 'resuming refreshes immediately');
    assert.equal(timers.intervals.filter(item => item.active).length, 1, 'exactly one poller remains');

    controller.destroy();
    assert.equal(timers.intervals.filter(item => item.active).length, 0);
});

test('queue script auto-initialises on a rendered operator page', () => {
    const doc = makeDocument();
    doc.hidden = true;
    const section = makeRoot();
    section.attributes.id = 'operatorQueuesSection';
    section.setAttribute('data-operator-queues-ready', '');
    doc.getElementById = id => id === 'operatorQueuesSection' ? section : null;

    const controller = queues.autoInit(doc);
    assert.ok(controller, 'autoInit must find the rendered queues section');
    assert.equal(controller.getState().endpoint, '/api/operator/queues');
    assert.equal(controller.getState().refreshMs, 5000);
    assert.equal(section.getAttribute('data-operator-queues-ready'), '1');
    assert.equal(queues.autoInit(doc), null, 'autoInit is idempotent');
    controller.destroy();
});

test('the real DOMContentLoaded callback ignores its Event argument', () => {
    const doc = makeDocument();
    doc.hidden = true;
    doc.readyState = 'loading';
    const section = makeRoot();
    section.attributes.id = 'operatorQueuesSection';
    doc.getElementById = id => id === 'operatorQueuesSection' ? section : null;

    const sandbox = { document: doc };
    sandbox.window = sandbox;
    vm.runInNewContext(queueScript, sandbox, { filename: 'operator-queues.js' });

    assert.equal(section.getAttribute('data-operator-queues-ready'), null, 'waits for DOMContentLoaded');
    doc.dispatch('DOMContentLoaded', { type: 'DOMContentLoaded' });
    assert.equal(section.getAttribute('data-operator-queues-ready'), '1',
        'an Event passed by DOMContentLoaded must not be mistaken for a Document');
    assert.equal(typeof sandbox.OperatorQueues.createController, 'function');
});

test('queues section is strictly opt-in and has no queue controls', async () => {
    const base = {
        currentLang: 'en',
        isRtl: false,
        currentPage: '/operator',
        isSuperAdmin: true,
        user: { username: 'admin' },
        activeCalls: {},
        roster: [{ extension: '101', name: 'Alice', online: true, emp_group: 'Support' }],
        employeeGroups: ['Support']
    };

    const hidden = await ejs.renderFile(operatorViewPath, base);
    assert.equal(hidden.includes('id="operatorQueuesSection"'), false, 'absent canViewOperatorQueues must hide the section');
    assert.equal(hidden.includes('/js/views/operator-queues.js'), false, 'the queue script must not load without opt-in');

    const disabled = await ejs.renderFile(operatorViewPath, Object.assign({}, base, { canViewOperatorQueues: false }));
    assert.equal(disabled.includes('id="operatorQueuesSection"'), false);

    const enabled = await ejs.renderFile(operatorViewPath, Object.assign({}, base, { canViewOperatorQueues: true }));
    assert.ok(enabled.includes('id="operatorQueuesSection"'));
    assert.ok(enabled.includes('/js/views/operator-queues.js'));
    assert.match(enabled, /<aside id="operatorQueuesRail"[^>]*>[\s\S]*id="operatorQueuesSection"[\s\S]*<\/aside>/,
        'queue section is rendered inside the drawer, not the scrolling switchboard');
    assert.match(enabled, /id="operatorQueuesToggleBtn"/, 'a button opens the queue drawer');
    assert.equal(enabled.includes('operatorQueuesBackdrop'), false, 'the queue panel stays in the page instead of overlaying it');
    assert.match(enabled, /class="operator-queues-rail-inner"/, 'the rail content lives in a fixed-width inner pane');
    assert.equal(enabled.includes('operatorQueuesCloseBtn'), false, 'no separate close button; the header toggle closes the panel');
    assert.match(enabled, /aria-hidden="true" aria-label="[^"]*"/, 'the closed drawer is hidden from assistive tech');
    assert.match(enabled, /window\.toggleOperatorQueues = function/, 'the toggle is wired');
    assert.match(enabled, /event\.key === 'Escape'/, 'Escape closes the drawer');
    assert.ok(enabled.includes('id="operatorQueuesI18n"'));
    assert.ok(enabled.indexOf('id="operatorQueuesSection"') < enabled.indexOf('/js/views/operator-queues.js'),
        'the section is in the document before the auto-init script runs');
    assert.equal(enabled.includes('<span class="operator-queues-scope"'), false, 'no federation label on a local-only PBX');
    const section = enabled.match(/<section id="operatorQueuesSection"[\s\S]*?<\/section>/);
    assert.ok(section, 'section should render');
    assert.equal(/<(button|input|select|textarea)\b/i.test(section[0]), false, 'queue display must not expose controls');

    const federated = await ejs.renderFile(operatorViewPath, Object.assign({}, base, {
        canViewOperatorQueues: true,
        federationPeers: [{ id: 1, node_name: 'Branch' }]
    }));
    assert.ok(federated.includes('<span class="operator-queues-scope"'), 'linked nodes need a local-scope label');
    assert.ok(federated.includes('Local PBX'));

    const arabic = await ejs.renderFile(operatorViewPath, Object.assign({}, base, {
        currentLang: 'ar',
        isRtl: true,
        canViewOperatorQueues: true
    }));
    assert.ok(arabic.includes('طوابير المكالمات'));
    assert.ok(arabic.includes('المقسم المحلي'), 'Arabic labels include the local scope name');
    assert.ok(arabic.includes('مباشر'), 'Arabic available state is labelled live');
});

test('queue script avoids innerHTML and uses same-origin protected polling', () => {
    assert.equal(/\.innerHTML/.test(queueScript), false, 'server data must never be injected as HTML');
    assert.match(queueScript, /textContent/);
    assert.match(queueScript, /credentials: 'same-origin'/);
    assert.match(queueScript, /visibilitychange/);
    assert.match(queueScript, /doc\.hidden/);
    assert.match(queueScript, /inFlight/);
    assert.match(queueScript, /DEFAULT_REFRESH_MS = 5000/);
});
