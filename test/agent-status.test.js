'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const agentStatus = require('../lib/agent-status');

test('interfaceExtension handles FreePBX Local members without treating 20-prefixed agents as the same extension', () => {
    assert.equal(agentStatus.interfaceExtension('Local/107@from-queue/n'), '107');
    assert.equal(agentStatus.interfaceExtension('PJSIP/107'), '107');
    assert.equal(agentStatus.interfaceExtension('SIP/101'), '101');
    assert.equal(agentStatus.interfaceExtension('Local/20107@from-queue/n'), '20107');
    assert.notEqual(agentStatus.interfaceExtension('Local/20107@from-queue/n'), '107');
});

test('resolveQueueInterfaces returns each exact queue member only once', async () => {
    const pool = {
        async query(sql) {
            assert.match(sql, /queues_details/);
            return [[
                { data: 'Local/107@from-queue/n,0' },
                { data: 'Local/107@from-queue/n,0' },
                { data: 'Local/20107@from-queue/n,0' },
                { data: 'PJSIP/107,0' },
                { data: 'Local/108@from-queue/n,0' },
            ]];
        },
    };
    assert.deepEqual(
        await agentStatus.resolveQueueInterfaces(pool, '107'),
        ['Local/107@from-queue/n', 'PJSIP/107'],
    );
});

test('applyAsteriskStatus preserves a forced admin DND policy', async () => {
    const commands = [];
    const execFileAsync = async (_bin, args) => {
        commands.push(args[1]);
        return { stdout: '' };
    };

    const result = await agentStatus.applyAsteriskStatus('107', 'meeting', {
        execFileAsync,
        policy: 'force_on',
        interfaces: ['Local/107@from-queue/n'],
    });

    assert.equal(result.policy, 'force_on');
    assert.deepEqual(result.warnings, []);
    assert.deepEqual(commands, ['queue pause member Local/107@from-queue/n']);
});

test('applyAsteriskStatus clears and pauses user-choice DND and queues', async () => {
    const commands = [];
    const execFileAsync = async (_bin, args) => {
        commands.push(args[1]);
        return { stdout: '' };
    };

    await agentStatus.applyAsteriskStatus('107', 'available', {
        execFileAsync,
        policy: 'user_choice',
        interfaces: ['Local/107@from-queue/n'],
    });

    assert.deepEqual(commands, [
        'database del DND 107',
        'queue unpause member Local/107@from-queue/n',
    ]);
});

test('listDefinitions keeps static statuses and filters group-specific statuses', async () => {
    const pool = {
        async query(_sql, params) {
            assert.deepEqual(params, ['Support']);
            return [[
                { key: 'meeting', label_ar: 'اجتماع', label_en: 'Meeting', color: '#8b5cf6', sort_order: 3 },
                { key: 'training', label_ar: 'تدريب', label_en: 'Training', color: '#3b82f6', sort_order: 4 },
            ]];
        },
    };
    const definitions = await agentStatus.listDefinitions(pool, 'Support');
    assert.deepEqual(definitions.map((definition) => definition.key), [
        'available', 'meeting', 'training', 'offline',
    ]);
});

function reportPool(metadata = {}) {
    return {
        async query(sql) {
            if (sql.includes('`devices`')) {
                return [metadata.tech ? [{ tech: metadata.tech }] : []];
            }
            if (sql.includes('`ps_endpoints`')) {
                return [metadata.endpoint ? [{ id: 'configured-endpoint' }] : []];
            }
            if (sql.includes('`sip`')) {
                return [metadata.webrtcFlag ? [{ found: 1 }] : []];
            }
            if (sql.includes('synq_agent_status_log')) {
                return [metadata.history ? [{
                    id: 1, status: 'available',
                    start_time: '2026-01-01T06:00:00Z',
                    end_time: '2026-01-01T06:10:00Z',
                    duration_seconds: 600,
                }] : []];
            }
            if (sql.includes('synq_agent_status_definitions') || sql.includes('employee_extras')) {
                return [[]];
            }
            if (sql.includes('synq_agent_status')) {
                return [metadata.history ? [{ status: 'available', last_update: null }] : []];
            }
            throw new Error('Unexpected report fixture query');
        },
    };
}

function reportFor(extension, metadata) {
    return agentStatus.getAgentStatusReport(
        reportPool(metadata), extension, '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z',
    );
}

test('an unknown extension cannot create agent status or history', async () => {
    const pool = statusPool({ tech: '' });
    await assert.rejects(
        agentStatus.setAgentStatus(pool, '998', 'available'),
        { code: 'agent_status_unsupported_extension' },
    );
});

function statusPool({ tech = 'sip' } = {}) {
    const statementLog = [];
    let storedStatus = null;
    let storedAt = null;
    const conn = {
        async beginTransaction() {},
        async commit() {},
        async rollback() {},
        release() {},
        async query(sql, params) {
            statementLog.push(sql);
            if (sql.includes('synq_agent_status_log')) return [{}];
            if (sql.includes('synq_agent_status') && sql.includes('FOR UPDATE')) {
                return [storedStatus ? [{ status: storedStatus, display_name: 'SIP Agent', last_update: storedAt }] : []];
            }
            if (sql.includes('`users`')) return [[{ name: 'SIP Agent' }]];
            if (sql.includes('extension_policies') && sql.includes('FOR UPDATE')) {
                return [[{ dnd: 'user_choice' }]];
            }
            if (sql.includes('INSERT INTO `asterisk`.`synq_agent_status`')) {
                storedStatus = params[2];
                storedAt = new Date();
                return [{}];
            }
            throw new Error('Unexpected status write query: ' + sql);
        },
    };

    return {
        statementLog,
        async getConnection() {
            return conn;
        },
        async query(sql, params) {
            statementLog.push(sql);
            if (sql.includes('`devices`')) return [[{ tech }]];
            if (sql.includes('`ps_endpoints`')) return [[]];
            if (sql.includes('employee_extras')) return [[]];
            if (sql.includes('synq_agent_status_definitions')) {
                return [[{
                    key: 'meeting', label_ar: 'اجتماع', label_en: 'Meeting',
                    color: '#8b5cf6', sort_order: 3,
                }]];
            }
            if (sql.includes('synq_agent_status') && sql.includes('LIMIT 1')) {
                return [storedStatus ? [{ extension: '150', display_name: 'SIP Agent', status: storedStatus, last_update: storedAt }] : []];
            }
            if (sql.includes('`users`')) return [[{ name: 'SIP Agent' }]];
            if (sql.includes('extension_policies')) return [[{ dnd: 'user_choice' }]];
            if (sql.includes('queues_details')) return [[]];
            if (sql.includes('`sip`')) return [[]];
            throw new Error('Unexpected status read query: ' + sql);
        },
    };
}

test('SIP extensions receive the full dynamic agent status catalogue', async () => {
    const result = await agentStatus.readAgentStatus(statusPool(), '150');

    assert.equal(result.tech, 'sip');
    assert.equal(result.is_pjsip, false);
    assert.equal(result.supportsAgentStatus, true);
    assert.deepEqual(result.definitions.map((definition) => definition.key), [
        'available', 'meeting', 'offline',
    ]);
});

test('setAgentStatus accepts SIP extensions and is not PJSIP-gated', async () => {
    const pool = statusPool();
    const commands = [];
    const execFileAsync = async (_bin, args) => {
        commands.push(args[1]);
        return { stdout: '' };
    };

    const result = await agentStatus.setAgentStatus(pool, '150', 'meeting', { execFileAsync });

    assert.equal(result.status, 'meeting');
    assert.equal(result.tech, 'sip');
    assert.equal(result.is_pjsip, false);
    assert.equal(result.supportsAgentStatus, true);
    assert.equal(result.unchanged, false);
    assert.equal(result.queue_paused, true);
    assert.ok(commands.includes('database put DND 150 YES'));
    assert.ok(pool.statementLog.some((sql) => sql.includes('INSERT INTO `asterisk`.`synq_agent_status`')));
});

test('SIP accounts get agent reports with transport metadata separate from status support', async () => {
    const report = await reportFor('150', { tech: 'sip' });
    assert.equal(report.isWebRTC, false);
    assert.equal(report.supportsAgentStatus, true);
    assert.equal(report.currentStatus.key, 'available');
    assert.ok(Array.isArray(report.totals));
    assert.deepEqual(report.history, []);
});

test('unknown accounts do not receive a fabricated agent report', async () => {
    assert.deepEqual(await reportFor('150'), await reportFor('2401'));
    const report = await reportFor('2401');
    assert.equal(report.isWebRTC, false);
    assert.equal(report.supportsAgentStatus, false);
    assert.equal(report.currentStatus, null);
});

test('configured PJSIP accounts retain agent reports after renumbering', async () => {
    const original = await reportFor('150', { tech: 'pjsip' });
    const renumbered = await reportFor('5072', { tech: 'pjsip' });
    assert.equal(original.isWebRTC, true);
    assert.equal(original.supportsAgentStatus, true);
    assert.deepEqual(renumbered, original);
});

test('WebRTC metadata and endpoint fallbacks remain number-independent', async () => {
    for (const metadata of [{ tech: 'webrtc' }, { endpoint: true }, { webrtcFlag: true }]) {
        assert.equal((await reportFor('150', metadata)).isWebRTC, true);
        assert.equal((await reportFor('2401', metadata)).isWebRTC, true);
        assert.equal((await reportFor('150', metadata)).supportsAgentStatus, true);
    }
});

test('historical agent records remain readable after renumbering without reclassifying SIP as WebRTC', async () => {
    const original = await reportFor('150', { history: true });
    const renumbered = await reportFor('2401', { history: true });
    assert.equal(original.isWebRTC, false);
    assert.equal(original.supportsAgentStatus, true);
    assert.deepEqual(renumbered, original);
    assert.equal(renumbered.history[0].durationSeconds, 600);
    assert.equal(renumbered.totalTrackedSeconds, 600);
});
