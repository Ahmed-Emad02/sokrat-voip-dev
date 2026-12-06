'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { once } = require('node:events');
const createRouter = require('../routes/agent-status-automation');
const { parseRule, createAgentStatusAutomationRules } = require('../lib/agent-status-automation-rules');

const rule = { scope_type: 'group', scope_value: 'Support', status_key: 'available', trigger_key: 'queue_end', duration_seconds: 45 };

test('a built-in status can be selected for any supported trigger', () => {
    for (const trigger_key of ['call_end', 'inbound_end', 'outbound_end', 'internal_end', 'queue_end']) {
        assert.deepEqual(parseRule({ ...rule, trigger_key }), { ...rule, trigger_key });
    }
});

test('rule validation rejects unsupported triggers, invalid scopes and non-integral/out-of-range timers', () => {
    for (const patch of [
        { trigger_key: 'anything' }, { scope_type: 'tenant' },
        { scope_type: 'extension', scope_value: '123/456' }, { scope_value: ' ' },
        { duration_seconds: 0 }, { duration_seconds: 3601 }, { duration_seconds: 1.5 }, { duration_seconds: '60' },
        { status_key: 'not a status' },
    ]) assert.equal(parseRule({ ...rule, ...patch }), null);
    assert.equal(parseRule(null), null);
});

test('a rule cannot be saved for a missing group', async () => {
    const rules = createAgentStatusAutomationRules({
        async query(sql) {
            assert.match(sql, /^SELECT name FROM asterisk\.employee_groups/);
            return [[]];
        },
    }, 'asterisk.employee_groups');
    assert.equal(await rules.save(rule), 'Unknown employee group');
});

test('the rule API refuses unprivileged requests and persists the selected trigger for admins', async (t) => {
    const app = express();
    app.use(express.json());
    const records = new Map();
    app.use(createRouter({
        canManage: req => req.get('x-test-role') === 'administrator',
        onError: error => assert.fail(error),
        rules: {
            list: async () => Array.from(records.values()),
            save: async body => { records.set(1, { id: 1, ...body }); return null; },
            remove: async id => records.delete(id),
        },
    }));
    const server = app.listen(0, '127.0.0.1');
    t.after(() => server.close());
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;
    const request = (method, path = '/', administrator = true, body) => fetch(base + path, {
        method,
        headers: { 'x-test-role': administrator ? 'administrator' : 'operator', 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.equal((await request('PUT', '/', false, rule)).status, 403);
    assert.equal((await request('PUT', '/', true, { ...rule, trigger_key: 'stray' })).status, 400);
    assert.equal((await request('PUT', '/', true, rule)).status, 200);
    assert.equal((await request('GET', '/', false)).status, 403);
    assert.deepEqual(await (await request('GET')).json(), { success: true, rules: [{ id: 1, ...rule }] });
    assert.equal((await request('DELETE', '/1', false)).status, 403);
    assert.equal((await request('DELETE', '/1')).status, 200);
    assert.equal((await request('DELETE', '/1')).status, 404);
});
