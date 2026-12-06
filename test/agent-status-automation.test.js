'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const agentStatus = require('../lib/agent-status');
const {
    createAgentStatusAutomation,
    triggerKeysForCallEnd,
    selectAutomationRule,
} = require('../lib/agent-status-automation');

function runtimePool(options = {}) {
    const statuses = options.statuses || new Map();
    const stateRows = options.stateRows || new Map();
    const history = [];
    const rules = options.rules || [];
    const group = options.group || '';
    const tech = options.tech === undefined ? 'sip' : options.tech;
    const definitions = options.definitions || [
        { key: 'meeting', label_ar: 'اجتماع', label_en: 'Meeting', color: '#8b5cf6', sort_order: 1 },
        { key: 'training', label_ar: 'تدريب', label_en: 'Training', color: '#3b82f6', sort_order: 2 },
    ];

    function query(sql, params = []) {
        if (/CREATE TABLE IF NOT EXISTS/.test(sql)) return [{}];

        if (sql.includes('synq_agent_status_automation_state') && sql.includes('DELETE')) {
            stateRows.delete(params[0]);
            return [{ affectedRows: 1 }];
        }
        if (sql.includes('synq_agent_status_automation_state') && sql.includes('INSERT INTO')) {
            stateRows.set(params[0], {
                extension: params[0],
                rule_id: params[1],
                status_key: params[2],
                trigger_key: params[3],
                previous_status: params[4],
                duration_seconds: params[5],
                dnd_owned: params[6],
                queue_owned: params[7],
                release_pending: 0,
                started_at: params[8],
                expires_at: params[9],
            });
            return [{ affectedRows: 1 }];
        }
        if (sql.includes('synq_agent_status_automation_state') && /^\s*UPDATE\b/i.test(sql)) {
            const row = stateRows.get(params[params.length - 1]);
            if (row) {
                if (sql.includes('release_pending = 1') && sql.includes('status_key = ?')) {
                    row.status_key = params[0];
                    row.previous_status = params[1];
                    row.release_pending = 1;
                    row.expires_at = new Date(0);
                } else if (sql.includes('dnd_owned = ?')) {
                    row.dnd_owned = params[0];
                    row.queue_owned = params[1];
                    if (sql.includes('release_pending = 1')) row.release_pending = 1;
                }
            }
            return [{ affectedRows: 1 }];
        }
        if (sql.includes('synq_agent_status_automation_state') && sql.includes('SELECT')) {
            if (sql.includes('release_pending = 1 OR expires_at <= NOW()')) {
                return [[...stateRows.values()].filter((item) =>
                    Number(item.release_pending) || new Date(item.expires_at).getTime() <= Date.now())];
            }
            const row = stateRows.get(params[0]);
            return [row ? [row] : []];
        }

        if (sql.includes('synq_agent_status_log') && sql.includes('INSERT INTO')) {
            history.push({
                extension: params[0],
                status: params[1],
                start_time: params[2],
                end_time: params[3],
            });
            return [{ insertId: history.length }];
        }
        if (sql.includes('synq_agent_status_log') && sql.includes('SELECT')) {
            return [[]];
        }

        if (sql.includes('synq_agent_status_automation_rules')) {
            const extension = params[0];
            const targetGroup = params[1];
            return [rules.filter((rule) =>
                (rule.scope_type === 'extension' && rule.scope_value === extension) ||
                (rule.scope_type === 'group' && targetGroup &&
                    String(rule.scope_value).toLowerCase() === String(targetGroup).toLowerCase()))];
        }

        if (sql.includes('`synq_agent_status`') && sql.includes('FOR UPDATE')) {
            const row = statuses.get(params[0]);
            return [row ? [row] : []];
        }
        if (sql.includes('`synq_agent_status`') && sql.includes('INSERT INTO')) {
            const extension = params[0];
            const previous = statuses.get(extension) || {};
            statuses.set(extension, {
                extension,
                status: params[2],
                display_name: params[1] || previous.display_name || extension,
                last_update: new Date(),
            });
            return [{ affectedRows: 1 }];
        }
        if (sql.includes('`synq_agent_status`') && sql.includes('SELECT')) {
            const row = statuses.get(params[0]);
            return [row ? [row] : []];
        }

        if (sql.includes('`devices`')) return [tech ? [{ tech }] : []];
        if (sql.includes('`ps_endpoints`')) return [[]];
        if (sql.includes('`sip`')) return [[]];
        if (sql.includes('employee_extras')) return [group ? [{ emp_group: group }] : []];
        if (sql.includes('synq_agent_status_definitions')) return [definitions];
        if (sql.includes('`users`')) {
            const extension = params[0];
            const row = statuses.get(extension);
            return [[{ name: row && row.display_name ? row.display_name : `Agent ${extension}` }]];
        }
        if (sql.includes('extension_policies')) return [[{ dnd: options.dndPolicy || 'user_choice' }]];
        if (sql.includes('queues_details')) return [[]];
        throw new Error('Unexpected runtime query: ' + sql);
    }

    return {
        statuses,
        stateRows,
        history,
        async query(sql, params) {
            return query(sql, params);
        },
        async getConnection() {
            return {
                async beginTransaction() {},
                async commit() {},
                async rollback() {},
                release() {},
                async query(sql, params) {
                    return query(sql, params);
                },
            };
        },
    };
}

function rule(overrides = {}) {
    return {
        id: 1,
        scope_type: 'extension',
        scope_value: '150',
        status_key: 'meeting',
        trigger_key: 'call_end',
        duration_seconds: 45,
        ...overrides,
    };
}

test('trigger keys prefer queue and direction specifics over call_end', () => {
    assert.deepEqual(triggerKeysForCallEnd({ direction: 'inbound', queue: 'support' }), [
        'queue_end', 'inbound_end', 'call_end',
    ]);
    assert.deepEqual(triggerKeysForCallEnd({ direction: 'outbound' }), ['outbound_end', 'call_end']);
    assert.deepEqual(triggerKeysForCallEnd({}), ['call_end']);
});

test('an extension rule wins over a group rule and a specific trigger wins over call_end', () => {
    const rules = [
        rule({ id: 1, scope_type: 'group', scope_value: 'Support', status_key: 'training', trigger_key: 'inbound_end' }),
        rule({ id: 2, scope_type: 'extension', scope_value: '150', status_key: 'meeting', trigger_key: 'call_end' }),
        rule({ id: 3, scope_type: 'extension', scope_value: '150', status_key: 'training', trigger_key: 'inbound_end' }),
    ];
    const selected = selectAutomationRule(rules, {
        extension: '150',
        group: 'Support',
        triggerKeys: ['inbound_end', 'call_end'],
    });
    assert.equal(selected.id, 3);
    assert.equal(selected.status_key, 'training');

    const genericExtension = selectAutomationRule(rules.slice(0, 2), {
        extension: '150',
        group: 'Support',
        triggerKeys: ['inbound_end', 'call_end'],
    });
    assert.equal(genericExtension.id, 2, 'extension call_end beats a group-specific trigger');
});

test('a group rule applies when the extension scope has no matching trigger', () => {
    const rules = [
        rule({ id: 1, scope_type: 'group', scope_value: 'Support', status_key: 'training', trigger_key: 'inbound_end' }),
        rule({ id: 2, scope_type: 'extension', scope_value: '150', status_key: 'meeting', trigger_key: 'outbound_end' }),
    ];
    const selected = selectAutomationRule(rules, {
        extension: '150',
        group: 'Support',
        triggerKeys: ['inbound_end', 'call_end'],
    });
    assert.equal(selected.id, 1);
});

test('handleCallEnd applies a configured status with an expiry and no hard-coded status key', async () => {
    const pool = runtimePool({
        group: 'Support',
        rules: [rule({ id: 7, status_key: 'training', trigger_key: 'inbound_end', duration_seconds: 30 })],
    });
    const automation = createAgentStatusAutomation({ pool });

    const result = await automation.handleCallEnd({ extension: '150', direction: 'inbound' });

    assert.equal(result.applied, true);
    assert.equal(result.status, 'training');
    assert.equal(result.automation.owner, 'automation');
    assert.equal(result.automation.trigger_key, 'inbound_end');
    assert.equal(result.automation.previous_status, 'available');
    assert.ok(result.expires_at);
    assert.equal(new Date(result.expires_at).getTime() > Date.now(), true);
    assert.equal(pool.stateRows.get('150').status_key, 'training');

    const read = await agentStatus.readAgentStatus(pool, '150');
    assert.equal(read.status, 'training');
    assert.equal(read.expires_at, result.expires_at);
    assert.equal(read.automation.trigger_key, 'inbound_end');
});

test('an automatic available status still creates an expiring ownership row', async () => {
    const pool = runtimePool({
        rules: [rule({ id: 9, status_key: 'available', duration_seconds: 10 })],
    });
    const automation = createAgentStatusAutomation({ pool });

    const result = await automation.handleCallEnd({ extension: '150', direction: 'outbound' });

    assert.equal(result.applied, true);
    assert.equal(result.status, 'available');
    assert.ok(result.expires_at);
    assert.equal(pool.stateRows.get('150').previous_status, 'available');
});

test('sweep restores the status owned before the automatic activation and records history', async () => {
    const pool = runtimePool({
        statuses: new Map([['150', {
            extension: '150', display_name: 'Agent 150', status: 'training', last_update: new Date(Date.now() - 60000),
        }]]),
        rules: [rule({ id: 4, status_key: 'meeting', duration_seconds: 15 })],
    });
    const automation = createAgentStatusAutomation({ pool });
    const applied = await automation.handleCallEnd({ extension: '150', direction: 'inbound' });
    assert.equal(applied.status, 'meeting');
    assert.equal(pool.stateRows.get('150').previous_status, 'training');

    pool.stateRows.get('150').expires_at = new Date(Date.now() - 1000);
    const swept = await automation.sweep();

    assert.equal(swept.expired, 1);
    assert.equal(pool.statuses.get('150').status, 'training');
    assert.equal(pool.stateRows.has('150'), false);
    assert.deepEqual(pool.history.map((entry) => entry.status), ['training', 'meeting']);
    assert.equal(await agentStatus.readAgentStatus(pool, '150').then((read) => read.expires_at), null);
});

test('a manual status change cancels the automatic expiry and owns the status', async () => {
    const pool = runtimePool({
        rules: [rule({ id: 4, status_key: 'meeting', duration_seconds: 60 })],
    });
    const automation = createAgentStatusAutomation({ pool });
    await automation.handleCallEnd({ extension: '150', direction: 'inbound' });
    assert.equal(pool.stateRows.has('150'), true);

    const execFileAsync = async () => ({ stdout: '' });
    await agentStatus.setAgentStatus(pool, '150', 'available', { execFileAsync });
    assert.equal(pool.stateRows.has('150'), false);

    const swept = await automation.sweep();
    assert.equal(swept.expired, 0);
    assert.equal(pool.statuses.get('150').status, 'available');
});

test('a busy extension is not given a new automatic status', async () => {
    const pool = runtimePool({ rules: [rule()] });
    const automation = createAgentStatusAutomation({ pool, isBusy: (extension) => extension === '150' });

    const result = await automation.handleCallEnd({ extension: '150', direction: 'inbound' });
    assert.equal(result.applied, false);
    assert.equal(result.reason, 'busy');
    assert.equal(pool.stateRows.size, 0);
});

test('automatic activation leaves DND policy and queue pause commands untouched', async () => {
    const pool = runtimePool({
        dndPolicy: 'force_off',
        rules: [rule({ status_key: 'meeting' })],
    });
    const automation = createAgentStatusAutomation({
        pool,
        readDnd: () => true,
        readQueuePaused: () => new Set(),
    });

    const result = await automation.handleCallEnd({ extension: '150', direction: 'inbound' });

    assert.equal(result.status, 'meeting');
    assert.equal(result.dnd_policy, 'force_off');
    assert.equal(result.queue_paused, undefined);
    assert.equal(pool.stateRows.get('150').status_key, 'meeting');
});

test('an unavailable automatic status enforces DND and pauses only the queue pairs it acquired', async () => {
    const iface = 'Local/150@from-queue/n';
    const pool = runtimePool({
        rules: [rule({ status_key: 'meeting', duration_seconds: 10 })],
    });
    const commands = [];
    const execFileAsync = async (_bin, args) => {
        commands.push(args[1]);
        return { stdout: '' };
    };
    const automation = createAgentStatusAutomation({
        pool,
        execFileAsync,
        readDnd: () => false,
        readQueuePaused: () => new Set(['q1\u0000' + iface]),
        members: [
            { queue: 'q1', interface: iface },
            { queue: 'q2', interface: iface },
        ],
    });

    const applied = await automation.handleCallEnd({ extension: '150', direction: 'inbound' });
    assert.equal(applied.status, 'meeting');
    assert.ok(commands.includes('database put DND 150 YES'));
    assert.ok(commands.includes(`queue pause member ${iface} queue q2`));
    assert.equal(commands.includes(`queue pause member ${iface} queue q1`), false,
        'an independently paused queue member is not claimed');
    const state = pool.stateRows.get('150');
    assert.equal(state.dnd_owned, 1);
    assert.deepEqual(JSON.parse(state.queue_owned), [{ queue: 'q2', interface: iface }]);

    commands.length = 0;
    state.expires_at = new Date(Date.now() - 1000);
    const swept = await automation.sweep();
    assert.equal(swept.expired, 1);
    assert.ok(commands.includes('database del DND 150'));
    assert.ok(commands.includes(`queue unpause member ${iface} queue q2`));
    assert.equal(commands.includes(`queue unpause member ${iface} queue q1`), false,
        'an operator-owned pause is preserved');
    assert.equal(pool.stateRows.has('150'), false);
});

test('a missing DND entry is observed as clear, not unreadable', async () => {
    const iface = 'Local/150@from-queue/n';
    const pool = runtimePool({
        rules: [rule({ status_key: 'meeting', duration_seconds: 10 })],
    });
    const commands = [];
    const execFileAsync = async (_bin, args) => {
        commands.push(args[1]);
        if (args[1].startsWith('database get DND')) {
            return { stdout: 'Database entry not found.\n' };
        }
        if (args[1] === 'queue show') {
            return { stdout: `q1 has 0 calls (max unlimited)\n   Members:\n      ${iface} (Not in use)\n` };
        }
        return { stdout: '' };
    };
    const automation = createAgentStatusAutomation({
        pool,
        execFileAsync,
        members: [{ queue: 'q1', interface: iface }],
    });

    const applied = await automation.handleCallEnd({ extension: '150', direction: 'inbound' });
    assert.equal(applied.warnings.length, 0);
    assert.ok(commands.includes('database put DND 150 YES'));
    assert.ok(commands.includes(`queue pause member ${iface} queue q1`));
    assert.equal(pool.stateRows.get('150').dnd_owned, 1);
});

test('unreadable DND or queue state fails safe with warnings and no ownership', async () => {
    const iface = 'Local/150@from-queue/n';
    const pool = runtimePool({
        rules: [rule({ status_key: 'meeting', duration_seconds: 10 })],
    });
    const commands = [];
    const execFileAsync = async (_bin, args) => {
        commands.push(args[1]);
        return { stdout: '' };
    };
    const automation = createAgentStatusAutomation({
        pool,
        execFileAsync,
        readDnd: () => null,
        readQueuePaused: () => null,
        members: [{ queue: 'q1', interface: iface }],
    });

    const applied = await automation.handleCallEnd({ extension: '150', direction: 'inbound' });
    assert.equal(applied.applied, true);
    assert.equal(applied.warnings.some((warning) => /DND state unreadable/.test(warning)), true);
    assert.equal(applied.warnings.some((warning) => /Queue pause state unreadable/.test(warning)), true);
    assert.deepEqual(commands, []);
    const state = pool.stateRows.get('150');
    assert.equal(state.dnd_owned, 0);
    assert.deepEqual(JSON.parse(state.queue_owned), []);

    state.expires_at = new Date(Date.now() - 1000);
    await automation.sweep();
    assert.deepEqual(commands, [], 'nothing was owned, so expiry releases nothing');
    assert.equal(pool.stateRows.has('150'), false);
});

test('an automatic Available choice does not clear unrelated DND or queue pause settings', async () => {
    const iface = 'Local/150@from-queue/n';
    const pool = runtimePool({
        statuses: new Map([['150', {
            extension: '150', display_name: 'Agent 150', status: 'training', last_update: new Date(),
        }]]),
        rules: [rule({ status_key: 'available', duration_seconds: 10 })],
    });
    const commands = [];
    const execFileAsync = async (_bin, args) => {
        commands.push(args[1]);
        return { stdout: '' };
    };
    const automation = createAgentStatusAutomation({
        pool,
        execFileAsync,
        readDnd: () => true,
        readQueuePaused: () => new Set(['q1\u0000' + iface]),
        members: [{ queue: 'q1', interface: iface }],
    });

    const applied = await automation.handleCallEnd({ extension: '150', direction: 'inbound' });
    assert.equal(applied.status, 'available');
    assert.deepEqual(commands, [], 'independent routing settings are left alone');

    const state = pool.stateRows.get('150');
    assert.equal(state.dnd_owned, 0);
    assert.deepEqual(JSON.parse(state.queue_owned), []);
    state.expires_at = new Date(Date.now() - 1000);
    await automation.sweep();
    assert.deepEqual(commands, [], 'expiry restores the prior status without touching them');
    assert.equal(pool.statuses.get('150').status, 'training');
});

test('a failed release keeps only the failed ownership and the next sweep retries it', async () => {
    const iface = 'Local/150@from-queue/n';
    const pool = runtimePool({
        rules: [rule({ status_key: 'meeting', duration_seconds: 10 })],
    });
    const commands = [];
    let failUnpause = true;
    const execFileAsync = async (_bin, args) => {
        commands.push(args[1]);
        if (failUnpause && args[1].includes('queue unpause')) {
            failUnpause = false;
            throw new Error('temporary Asterisk failure');
        }
        return { stdout: '' };
    };
    const automation = createAgentStatusAutomation({
        pool,
        execFileAsync,
        readDnd: () => false,
        readQueuePaused: () => new Set(),
        members: [{ queue: 'q1', interface: iface }],
    });

    await automation.handleCallEnd({ extension: '150', direction: 'inbound' });
    const state = pool.stateRows.get('150');
    state.expires_at = new Date(Date.now() - 1000);

    const first = await automation.sweep();
    assert.equal(first.expired, 1);
    assert.equal(pool.stateRows.get('150').release_pending, 1);
    assert.deepEqual(JSON.parse(pool.stateRows.get('150').queue_owned), [{ queue: 'q1', interface: iface }],
        'the failed unpause keeps its ownership for retry');
    assert.equal(pool.stateRows.get('150').dnd_owned, 0,
        'the successful DND release is not retried');

    const second = await automation.sweep();
    assert.equal(second.expired, 1);
    assert.equal(pool.stateRows.has('150'), false);
    assert.equal(commands.filter((command) => command === `queue unpause member ${iface} queue q1`).length, 2);
});
