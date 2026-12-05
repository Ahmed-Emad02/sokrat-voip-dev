'use strict';

const test = require('node:test');
const assert = require('node:assert');
const help = require('../lib/help-requests');

// Employees: two admins in Sales, one agent in Sales, one outsider admin in
// Support, and an ungrouped admin + ungrouped agent.
const USERS = [
    { extension: '100', name: 'Admin A', emp_group: 'Sales', is_group_admin: 1 },
    { extension: '101', name: 'Admin B', emp_group: ' sales ', is_group_admin: 1 },
    { extension: '102', name: 'Admin Silent', emp_group: 'Sales', is_group_admin: 0 },
    { extension: '200', name: 'Agent', emp_group: 'Sales', is_group_admin: 0 },
    { extension: '300', name: 'Outsider', emp_group: 'Support', is_group_admin: 1 },
    { extension: '400', name: 'Lone Admin', emp_group: 'Empty', is_group_admin: 1 },
    { extension: '600', name: 'Orphan Agent', emp_group: 'Other', is_group_admin: 0 },
    { extension: '500', name: 'Ungrouped Admin', emp_group: '', is_group_admin: 1 },
    { extension: '501', name: 'Ungrouped Agent', emp_group: null, is_group_admin: 0 }
];

function openRequest(overrides = {}) {
    return {
        id: 7,
        extension: '200',
        message: 'Customer is angry',
        admins: '100,101',
        call_peer: null,
        call_since: null,
        status: 'open',
        handled_by: null,
        handled_action: null,
        created_at: new Date('2026-12-05T10:00:00Z'),
        closed_at: null,
        agent_name: 'Agent',
        ...overrides
    };
}

function fakePool({ users = USERS, request = null } = {}) {
    const calls = [];
    let row = request ? { ...request } : null;
    return {
        calls,
        get row() {
            return row;
        },
        async query(sql, params) {
            calls.push({ sql, params });
            if (sql.includes('FROM `asterisk`.`users` u')) return [users];
            if (sql.includes('INSERT INTO `asterisk`.`sokrat_help_requests`')) {
                row = {
                    id: 9,
                    extension: params[0],
                    admins: params[1],
                    message: params[2],
                    call_peer: params[3],
                    call_since: params[4],
                    status: 'open',
                    handled_by: null,
                    handled_action: null,
                    created_at: new Date('2026-12-05T10:00:00Z'),
                    closed_at: null,
                    agent_name: 'Agent'
                };
                return [{ insertId: 9 }];
            }
            if (sql.trim().startsWith('UPDATE')) {
                if (row && row.status === 'open' && Number(params[3]) === Number(row.id)) {
                    row = { ...row, status: params[0], handled_by: params[1], handled_action: params[2] };
                    return [{ affectedRows: 1 }];
                }
                return [{ affectedRows: 0 }];
            }
            if (sql.includes("h.status = 'open' AND h.extension = ?")) {
                return [row && row.status === 'open' && row.extension === params[0] ? [row] : []];
            }
            if (sql.includes('h.id = ?') && sql.includes('LIMIT 1')) {
                return [row && Number(row.id) === Number(params[0]) ? [row] : []];
            }
            return [[]];
        }
    };
}

function serviceFor(pool, extra = {}) {
    const events = [];
    const service = help.createHelpService({
        pool,
        getActiveCall: extra.getActiveCall || (() => null),
        supervise: extra.supervise || (async () => {}),
        onCreated: (request) => events.push({ type: 'created', request }),
        onUpdated: (request) => events.push({ type: 'updated', request }),
        onJoined: (payload) => events.push({ type: 'joined', payload })
    });
    return { service, events };
}

test('admins are the group admins in the same bucket, never the agent', () => {
    assert.deepStrictEqual(
        help.resolveAdmins(USERS, '200').map((admin) => admin.extension),
        ['100', '101']
    );
    // Self-exclusion: an admin does not administer themselves.
    assert.deepStrictEqual(
        help.resolveAdmins(USERS, '100').map((admin) => admin.extension),
        ['101']
    );
    // Group names compare trimmed and lowercased; other groups are excluded.
    assert.deepStrictEqual(
        help.resolveAdmins(USERS, '300').map((admin) => admin.extension),
        []
    );
    assert.strictEqual(help.resolveAdmins(USERS, '999').length, 0);
});

test('blank or missing group is the ungrouped bucket', () => {
    assert.strictEqual(help.groupKey(''), help.UNGROUPED_KEY);
    assert.strictEqual(help.groupKey(null), help.UNGROUPED_KEY);
    assert.strictEqual(help.groupKey('  '), help.UNGROUPED_KEY);
    assert.deepStrictEqual(
        help.resolveAdmins(USERS, '501').map((admin) => admin.extension),
        ['500']
    );
    assert.deepStrictEqual(
        help.resolveAdmins(USERS, '500').map((admin) => admin.extension),
        []
    );
});

test('is_admin needs a group admin whose group has other members', () => {
    assert.strictEqual(help.isGroupAdminOfGroupWithOthers(USERS, '100'), true);
    assert.strictEqual(help.isGroupAdminOfGroupWithOthers(USERS, '400'), false);
    assert.strictEqual(help.isGroupAdminOfGroupWithOthers(USERS, '102'), false);
    assert.strictEqual(help.isGroupAdminOfGroupWithOthers(USERS, '200'), false);
});

test('act is refused for an extension that is not an admin of the agent', async () => {
    const pool = fakePool({ request: openRequest() });
    let supervised = 0;
    const { service, events } = serviceFor(pool, { supervise: async () => { supervised += 1; } });

    for (const actor of ['300', '200', '999']) {
        const result = await service.act(actor, 7, 'listen');
        assert.strictEqual(result.ok, false);
        assert.strictEqual(result.status, 403);
        assert.strictEqual(result.code, 'not_group_admin');
    }
    assert.strictEqual(supervised, 0);
    assert.strictEqual(pool.row.status, 'open');
    assert.strictEqual(events.length, 0);
});

test('first admin to act wins; a later admin is told it was already handled', async () => {
    const pool = fakePool({ request: openRequest() });
    const supervised = [];
    const { service, events } = serviceFor(pool, {
        supervise: async (params) => supervised.push(`${params.supervisorExt}:${params.mode}:${params.targetExt}`)
    });

    const first = await service.act('100', 7, 'listen');
    assert.strictEqual(first.ok, true);
    assert.strictEqual(first.already_handled, false);
    assert.strictEqual(pool.row.status, 'handled');
    assert.strictEqual(pool.row.handled_by, '100');
    assert.strictEqual(pool.row.handled_action, 'listen');
    assert.strictEqual(first.request.handled_by, '100');
    // listen never warns the agent.
    assert.deepStrictEqual(events.map((event) => event.type), ['updated']);

    const second = await service.act('101', 7, 'barge');
    assert.strictEqual(second.ok, true);
    assert.strictEqual(second.already_handled, true);
    assert.strictEqual(pool.row.handled_by, '100');
    assert.strictEqual(pool.row.status, 'handled');
    // The PBX action still happens even though the record was closed.
    assert.deepStrictEqual(supervised, ['100:listen:200', '101:barge:200']);
    const joined = events.filter((event) => event.type === 'joined');
    assert.strictEqual(joined.length, 1);
    assert.deepStrictEqual(
        { admin: joined[0].payload.admin, admin_name: joined[0].payload.admin_name, mode: joined[0].payload.mode, agent: joined[0].payload.agent },
        { admin: '101', admin_name: 'Admin B', mode: 'barge', agent: '200' }
    );
    assert.strictEqual(events.filter((event) => event.type === 'updated').length, 1);
});

test('whisper and barge notify the agent; dismiss closes without a PBX call', async () => {
    const pool = fakePool({ request: openRequest() });
    const supervised = [];
    const { service, events } = serviceFor(pool, {
        supervise: async (params) => supervised.push(params.mode)
    });

    const result = await service.act('101', 7, 'whisper');
    assert.strictEqual(result.ok, true);
    assert.deepStrictEqual(supervised, ['whisper']);
    assert.strictEqual(result.request.handled_by, '101');
    assert.strictEqual(result.request.handled_action, 'whisper');
    assert.strictEqual(events.filter((event) => event.type === 'joined').length, 1);

    const pooled = fakePool({ request: openRequest() });
    const second = serviceFor(pooled, { supervise: async () => { throw new Error('should not supervise'); } });
    const dismissed = await second.service.act('100', 7, 'dismiss');
    assert.strictEqual(dismissed.ok, true);
    assert.strictEqual(pooled.row.status, 'dismissed');
    assert.strictEqual(pooled.row.handled_action, 'dismiss');
});

test('supervise is refused for non-admins and allowed for group admins', async () => {
    const pool = fakePool();
    const supervised = [];
    const { service, events } = serviceFor(pool, {
        supervise: async (params) => supervised.push(`${params.supervisorExt}:${params.mode}:${params.targetExt}`)
    });

    const refused = await service.superviseExtension('300', '200', 'listen');
    assert.strictEqual(refused.ok, false);
    assert.strictEqual(refused.status, 403);
    assert.strictEqual(refused.code, 'not_group_admin');

    const self = await service.superviseExtension('200', '200', 'whisper');
    assert.strictEqual(self.ok, false);
    assert.strictEqual(self.code, 'not_group_admin');

    const invalid = await service.superviseExtension('100', '200', 'spy');
    assert.strictEqual(invalid.ok, false);
    assert.strictEqual(invalid.code, 'invalid_mode');

    const allowed = await service.superviseExtension('101', '200', 'hijack');
    assert.strictEqual(allowed.ok, true);
    assert.deepStrictEqual(supervised, ['101:hijack:200']);
    assert.deepStrictEqual(
        { admin: events[0].payload.admin, admin_name: events[0].payload.admin_name, mode: events[0].payload.mode, agent: events[0].payload.agent },
        { admin: '101', admin_name: 'Admin B', mode: 'hijack', agent: '200' }
    );
});

test('message validation trims and caps at 300 characters', () => {
    assert.deepStrictEqual(help.validateMessage('  hello  '), { ok: true, message: 'hello' });
    assert.strictEqual(help.validateMessage('   ').ok, false);
    assert.strictEqual(help.validateMessage(null).ok, false);
    assert.strictEqual(help.validateMessage('x'.repeat(301)).code, 'invalid_message');
    assert.strictEqual(help.validateMessage('x'.repeat(300)).ok, true);
});

test('create validates before touching the database', async () => {
    help.resetRateLimits();
    const pool = fakePool();
    const { service } = serviceFor(pool);
    const result = await service.create('200', '   ');
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.status, 400);
    assert.strictEqual(result.code, 'invalid_message');
    assert.strictEqual(pool.calls.length, 0);
});

test('create is refused when the extension has no group admin', async () => {
    help.resetRateLimits();
    const pool = fakePool();
    const { service } = serviceFor(pool);
    const result = await service.create('600', 'need help');
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.status, 403);
    assert.strictEqual(result.code, 'help_no_admin');
});

test('create snapshots admins and the live call, and returns an open request', async () => {
    help.resetRateLimits();
    const pool = fakePool();
    const { service, events } = serviceFor(pool, {
        getActiveCall: (extension) => (extension === '200' ? { peer: '01011714210', since: 1764920400000 } : null)
    });

    const created = await service.create('200', ' customer is angry ');
    assert.strictEqual(created.ok, true);
    assert.strictEqual(created.status, 201);
    assert.deepStrictEqual(created.request.admins, ['100', '101']);
    assert.strictEqual(created.request.message, 'customer is angry');
    assert.deepStrictEqual(created.request.call, { peer: '01011714210', since: 1764920400000 });
    assert.strictEqual(created.request.status, 'open');
    assert.strictEqual(created.request.agent_name, 'Agent');
    assert.deepStrictEqual(events.map((event) => event.type), ['created']);

    const again = await service.create('200', 'second request');
    assert.strictEqual(again.ok, false);
    assert.strictEqual(again.status, 409);
    assert.strictEqual(again.code, 'help_already_open');
    assert.strictEqual(again.request.id, 9);
});

test('config reports enabled/admins/is_admin and the caller own open request', async () => {
    const pool = fakePool({ request: openRequest() });
    const { service } = serviceFor(pool);

    const agent = await service.config('200');
    assert.strictEqual(agent.enabled, true);
    assert.deepStrictEqual(agent.admins, [
        { extension: '100', name: 'Admin A' },
        { extension: '101', name: 'Admin B' }
    ]);
    assert.strictEqual(agent.is_admin, false);
    assert.strictEqual(agent.open_request.id, 7);

    const admin = await service.config('100');
    assert.strictEqual(admin.is_admin, true);
    assert.deepStrictEqual(admin.admins.map((entry) => entry.extension), ['101']);
    assert.strictEqual(admin.open_request, null);
});

test('a non-owner cannot cancel the request', async () => {
    const pool = fakePool({ request: openRequest() });
    const { service } = serviceFor(pool);
    const refused = await service.cancel('100', 7);
    assert.strictEqual(refused.ok, false);
    assert.strictEqual(refused.status, 403);
    assert.strictEqual(pool.row.status, 'open');

    const cancelled = await service.cancel('200', 7);
    assert.strictEqual(cancelled.ok, true);
    assert.strictEqual(pool.row.status, 'cancelled');
    assert.strictEqual(cancelled.request.status, 'cancelled');
});

test('dashboard close needs a linked admin extension, or a super admin label', async () => {
    const pool = fakePool({ request: openRequest() });
    const { service } = serviceFor(pool);
    const refused = await service.dashboardClose(7, 'listen', { extensions: ['999'], label: null });
    assert.strictEqual(refused.ok, false);
    assert.strictEqual(refused.status, 403);
    assert.strictEqual(refused.code, 'not_group_admin');
    assert.strictEqual(pool.row.status, 'open');

    const byAdmin = await service.dashboardClose(7, 'listen', { extensions: ['999', '101'], label: null });
    assert.strictEqual(byAdmin.ok, true);
    assert.strictEqual(pool.row.status, 'handled');
    assert.strictEqual(pool.row.handled_by, '101');
    assert.strictEqual(pool.row.handled_action, 'listen');

    const superPool = fakePool({ request: openRequest() });
    const superService = serviceFor(superPool).service;
    const bySuper = await superService.dashboardClose(7, 'dismiss', { extensions: null, label: 'dashboard:root' });
    assert.strictEqual(bySuper.ok, true);
    assert.strictEqual(superPool.row.status, 'dismissed');
    assert.strictEqual(superPool.row.handled_by, 'dashboard:root');
});
