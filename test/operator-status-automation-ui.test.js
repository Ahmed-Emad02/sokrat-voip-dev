'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ejs = require('./fixtures/view-source').ejs;

const rootDir = path.join(__dirname, '..');
const operatorPath = path.join(rootDir, 'views', 'operator.ejs');
const automationScriptPath = path.join(rootDir, 'public', 'js', 'views', 'operator-status-automation.js');
const automation = require(automationScriptPath);
const operatorView = fs.readFileSync(operatorPath, 'utf8');
const operatorCss = fs.readFileSync(path.join(rootDir, 'public', 'css', 'views', 'operator-2.css'), 'utf8');

function renderLocals(overrides = {}) {
    return Object.assign({
        currentLang: 'en',
        isRtl: false,
        currentPage: '/operator',
        isSuperAdmin: true,
        user: { username: 'admin' },
        activeCalls: {},
        roster: [
            {
                extension: '101', name: 'Ahmed Emad', title: 'Tech Lead', emp_group: 'Support',
                online: true, ip: null, photo: null,
                agentStatus: 'meeting', agentStatusTime: '2026-12-05T16:00:00.000Z',
                agentStatusExpiresAt: '2026-12-05T16:10:00.000Z'
            },
            {
                extension: '102', name: 'Sara Mohamed', title: 'Agent', emp_group: 'Sales',
                online: true, ip: null, photo: null,
                agentStatus: 'available', agentStatusTime: null, agentStatusExpiresAt: null
            }
        ],
        employeeGroups: ['Support', 'Sales'],
        canManageAgentStatusAutomation: true
    }, overrides);
}

test('Pin: automation tab is admin-only and renders add/list controls', async () => {
    const html = await ejs.renderFile(operatorPath, renderLocals());

    assert.match(html, /id="tabBtnAutomation"[^>]*onclick="switchGroupModalTab\('automation'\)"/);
    assert.match(html, /id="statusAutomationSection"/);
    assert.match(html, /id="statusAutomationForm"/);
    assert.match(html, /id="automationScopeType"/);
    assert.match(html, /id="automationScopeValue"/);
    assert.match(html, /id="automationStatus"/);
    assert.match(html, /id="automationTrigger"/);
    assert.match(html, /id="automationDuration"[^>]*min="1"[^>]*max="3600"/);
    assert.match(html, /id="statusAutomationRulesList"/);

    const hidden = await ejs.renderFile(operatorPath, renderLocals({ canManageAgentStatusAutomation: false }));
    assert.doesNotMatch(hidden, /id="tabBtnAutomation"/);
    assert.doesNotMatch(hidden, /id="statusAutomationSection"/);
});

test('Pin: automation UI is translated for Arabic RTL panels', async () => {
    const html = await ejs.renderFile(operatorPath, renderLocals({
        currentLang: 'ar',
        isRtl: true
    }));

    assert.match(html, /id="tabBtnAutomation"[^>]*>\s*الأتمتة\s*</);
    assert.match(html, /id="statusAutomationSection"/);
    assert.match(html, /أتمتة حالات الوكلاء/);
    assert.match(html, /قواعد الأتمتة/);
    assert.match(html, /أي مكالمة تم الرد عليها وتنتهي/);
});

test('Pin: roster expiry renders a separate countdown and leaves the manual elapsed timer alone', async () => {
    const html = await ejs.renderFile(operatorPath, renderLocals());
    const expectedExpiry = String(new Date('2026-12-05T16:10:00.000Z').getTime());

    assert.match(html, new RegExp(`id="agentStatusBadge-101"[^>]*data-start="${new Date('2026-12-05T16:00:00.000Z').getTime()}"`));
    assert.match(html, new RegExp(`id="agentStatusBadge-101"[^>]*data-expires="${expectedExpiry}"`));
    assert.match(html, new RegExp(`id="agentStatusTimer-101"[^>]*>00:00<`));
    assert.match(html, new RegExp(`id="agentStatusCountdown-101"[^>]*data-expires="${expectedExpiry}"`));
    assert.match(html, /id="agentStatusCountdown-101"[^>]*title="Status automation ends in"/);
});

test('Pin: socket payload expiry drives the countdown without rewriting data-start', () => {
    assert.match(operatorView, /const expiresMs = readStatusExpiry\(payload\.expires_at \|\| payload\.expiresAt\);/);
    assert.match(operatorView, /badge\.setAttribute\('data-expires', expiresMs \|\| ''\);/);
    assert.match(operatorView, /initStatusAutomationCountdowns\(\);/);
    assert.match(operatorView, /function initStatusAutomationCountdowns\(\)/);
    assert.match(operatorView, /window\.statusAutomationCountdownTimers\[cardId\] = window\.sokratPoll\(update, 1000\);/);
    assert.match(operatorCss, /\.agent-status-badge-btn \.agent-status-countdown/);
});

test('Pin: expiry parsing accepts both ISO payloads and client millisecond attributes', () => {
    const match = operatorView.match(/function readStatusExpiry\(value\) \{[\s\S]*?\n            \}/);
    assert.ok(match, 'readStatusExpiry must exist in views/operator.ejs');
    // eslint-disable-next-line no-new-func
    const readStatusExpiry = new Function(`${match[0]}; return readStatusExpiry;`)();
    const iso = '2026-12-05T16:10:00.000Z';
    const millis = new Date(iso).getTime();

    assert.equal(readStatusExpiry(iso), millis);
    assert.equal(readStatusExpiry(String(millis)), millis, 'a socket-updated data-expires is a numeric string');
    assert.equal(readStatusExpiry(millis), millis);
    assert.equal(readStatusExpiry(''), null);
    assert.equal(readStatusExpiry('not-a-date'), null);
});

test('Pin: rules normalize to the API contract and support every trigger', () => {
    assert.deepEqual(automation.TRIGGER_KEYS, ['call_end', 'inbound_end', 'outbound_end', 'internal_end', 'queue_end']);

    const rules = automation.normalizeRules({
        success: true,
        rules: [
            { id: 3, scope_type: 'extension', scope_value: '101', status_key: 'meeting', trigger_key: 'call_end', duration_seconds: 30 },
            { id: 4, scope_type: 'group', scope_value: 'Support', status_key: 'available', trigger_key: 'queue_end', duration_seconds: 120 },
            { id: 5, scope_type: 'extension', scope_value: '', status_key: 'meeting', trigger_key: 'call_end', duration_seconds: 30 }
        ]
    });

    assert.equal(rules.length, 2);
    assert.deepEqual(rules[0], {
        id: 3, scope_type: 'extension', scope_value: '101', status_key: 'meeting',
        trigger_key: 'call_end', duration_seconds: 30
    });
    assert.equal(rules[1].scope_type, 'group');
    assert.equal(rules[1].status_key, 'available', 'built-in statuses can be selected');
    assert.equal(automation.formatDuration(90), '01:30');
    assert.equal(automation.formatDuration(3600), '1:00:00');
});

test('Pin: validation follows the server bounds and remote extensions are not targetable', () => {
    assert.equal(automation.validateRule({
        scope_type: 'extension', scope_value: '101', status_key: 'meeting', trigger_key: 'call_end', duration_seconds: 1
    }, [{ key: 'call_end' }]).duration_seconds, 1);

    for (const duration of [0, 3601, 1.5, 'abc']) {
        assert.equal(automation.validateRule({
            scope_type: 'extension', scope_value: '101', status_key: 'meeting', trigger_key: 'call_end', duration_seconds: duration
        }, [{ key: 'call_end' }]), null, `duration ${duration} must be rejected`);
    }
    assert.equal(automation.validateRule({
        scope_type: 'extension', scope_value: '101', status_key: 'meeting', trigger_key: 'bogus', duration_seconds: 30
    }, [{ key: 'call_end' }]), null);

    const extensions = automation.normalizeExtensions([
        { extension: '101', name: 'Local', group: 'Support' },
        { extension: '201', name: 'Remote', group: 'Support', isRemote: true }
    ]);
    assert.deepEqual(extensions.map(item => item.extension), ['101']);
});

test('Pin: status choices include built-ins and respect status-definition group gating', () => {
    const statuses = automation.normalizeStatuses({
        success: true,
        static: [
            { key: 'available', label_en: 'Available', label_ar: 'متاح' },
            { key: 'offline', label_en: 'Offline', label_ar: 'غير متاح' }
        ],
        statuses: [
            { status_key: 'meeting', label_en: 'Meeting', target_group: '' },
            { status_key: 'support_acw', label_en: 'Support ACW', target_group: 'Support' },
            { status_key: 'sales_acw', label_en: 'Sales ACW', target_group: 'Sales' },
            { status_key: 'disabled', label_en: 'Disabled', target_group: '', is_active: 0 }
        ]
    });

    assert.deepEqual(
        automation.filterStatusesForTarget(statuses, 'Support').map(item => item.key),
        ['available', 'offline', 'meeting', 'support_acw'],
        'inactive definitions are not offered'
    );
    assert.deepEqual(
        automation.filterStatusesForTarget(statuses, '').map(item => item.key),
        ['available', 'offline', 'meeting'],
        'an ungrouped target sees built-ins and global definitions only'
    );
});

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
    const listeners = {};
    const node = {
        tagName: String(tagName).toUpperCase(),
        className: '',
        textContent: '',
        innerHTML: '',
        value: '',
        disabled: false,
        type: '',
        style: {},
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
        },
        addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
        fire(type, event) {
            (listeners[type] || []).slice().forEach(fn => fn(event || { type, preventDefault() {} }));
        }
    };
    return node;
}

function response(data) {
    return Promise.resolve({ ok: true, status: 200, json: async () => data });
}

test('Pin: controller upserts a rule with PUT and disables it with DELETE', async () => {
    const nodes = {
        statusAutomationForm: element('form'),
        automationScopeType: element('select'),
        automationScopeValue: element('select'),
        automationStatus: element('select'),
        automationTrigger: element('select'),
        automationDuration: element('input'),
        automationSubmitBtn: element('button'),
        statusAutomationRulesList: element('div'),
        statusAutomationFeedback: element('span'),
        statusAutomationCount: element('span')
    };
    nodes.automationScopeType.value = 'extension';
    nodes.automationDuration.value = '30';
    nodes.automationSubmitBtn.textContent = 'Save rule';

    const root = element('div');
    root.attributes['data-endpoint'] = '/api/employee/status-automation';
    root.attributes['data-statuses-endpoint'] = '/api/employee/statuses';
    root.attributes['data-groups-endpoint'] = '/api/employee/groups';
    root.querySelector = selector => (selector.charAt(0) === '#' ? nodes[selector.slice(1)] || null : null);

    const doc = {
        hidden: false,
        createElement: element,
        getElementById: id => nodes[id] || null
    };

    const calls = [];
    let putBody = null;
    const fetchImpl = (url, options = {}) => {
        calls.push({ url, options });
        if (url === '/api/employee/status-automation' && options.method === 'PUT') {
            putBody = JSON.parse(options.body);
            return response({ success: true });
        }
        if (url === '/api/employee/status-automation' && (!options.method || options.method === 'GET')) {
            return response({
                success: true,
                rules: [
                    { id: 4, scope_type: 'group', scope_value: 'Support', status_key: 'meeting', trigger_key: 'call_end', duration_seconds: 60 },
                    { id: 7, scope_type: 'extension', scope_value: '101', status_key: 'available', trigger_key: 'queue_end', duration_seconds: 15 }
                ]
            });
        }
        if (url.startsWith('/api/employee/status-automation/') && options.method === 'DELETE') {
            return response({ success: true });
        }
        if (url === '/api/employee/statuses') {
            return response({
                success: true,
                static: [
                    { key: 'available', label_en: 'Available', label_ar: 'متاح' },
                    { key: 'offline', label_en: 'Offline', label_ar: 'غير متاح' }
                ],
                statuses: [
                    { status_key: 'meeting', label_en: 'Meeting', label_ar: 'اجتماع', target_group: '' },
                    { status_key: 'sales_acw', label_en: 'Sales ACW', label_ar: 'مبيعات', target_group: 'Sales' }
                ]
            });
        }
        if (url === '/api/employee/groups') {
            return response({
                success: true,
                groups: [
                    { name: 'Support', name_en: 'Support', name_ar: 'الدعم' },
                    { name: 'Sales', name_en: 'Sales', name_ar: 'المبيعات' }
                ]
            });
        }
        throw new Error('Unexpected fetch: ' + url + ' ' + options.method);
    };

    const controller = automation.createController(root, {
        document: doc,
        fetch: fetchImpl,
        confirm: () => true,
        isRtl: false,
        triggers: [
            { key: 'call_end', label: 'Any answered call ends' },
            { key: 'inbound_end', label: 'Inbound call ends' },
            { key: 'outbound_end', label: 'Outbound call ends' },
            { key: 'internal_end', label: 'Internal call ends' },
            { key: 'queue_end', label: 'Queue call ends' }
        ],
        extensions: [
            { extension: '101', name: 'Ahmed Emad', group: 'Support' },
            { extension: '201', name: 'Remote', group: 'Support', isRemote: true }
        ],
        groups: ['Support']
    });

    assert.equal(await controller.refresh(), true);
    assert.equal(nodes.statusAutomationRulesList.children.length, 2, 'one row per configured rule');
    assert.equal(nodes.statusAutomationCount.textContent, '2');
    assert.deepEqual(controller.getState().extensions.map(item => item.extension), ['101'], 'remote extensions stay out of the target picker');

    const statusValues = nodes.automationStatus.children.map(option => option.value);
    assert.ok(statusValues.includes('available'), 'built-in status is selectable');
    assert.ok(statusValues.includes('offline'), 'built-in status is selectable');
    assert.ok(statusValues.includes('meeting'));
    assert.equal(statusValues.includes('sales_acw'), false, 'another group\'s status is gated out');

    nodes.automationScopeType.value = 'group';
    nodes.automationScopeType.fire('change');
    assert.deepEqual(nodes.automationScopeValue.children.map(option => option.textContent), ['Support', 'Sales']);

    nodes.automationScopeValue.value = 'Support';
    nodes.automationScopeValue.fire('change');
    nodes.automationStatus.value = 'meeting';
    nodes.automationTrigger.value = 'outbound_end';
    nodes.automationDuration.value = '45';

    assert.equal(await controller.submit(), true);
    assert.deepEqual(putBody, {
        scope_type: 'group',
        scope_value: 'Support',
        status_key: 'meeting',
        trigger_key: 'outbound_end',
        duration_seconds: 45
    });
    assert.equal(calls.filter(call => call.options.method === 'PUT').length, 1);

    assert.equal(await controller.deleteRule({ id: 7 }), true);
    const deleteCall = calls.find(call => call.options.method === 'DELETE');
    assert.ok(deleteCall);
    assert.equal(deleteCall.url, '/api/employee/status-automation/7');
});
