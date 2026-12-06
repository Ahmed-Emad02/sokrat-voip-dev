'use strict';

const agentStatus = require('./agent-status');

const TABLE = 'asterisk.synq_agent_status_automation_rules';
const TRIGGERS = new Set(['call_end', 'inbound_end', 'outbound_end', 'internal_end', 'queue_end']);

function parseRule(body) {
    if (!body || typeof body !== 'object') return null;
    const { scope_type, status_key, trigger_key } = body;
    const scope_value = typeof body.scope_value === 'string' ? body.scope_value.trim() : '';
    const duration_seconds = body.duration_seconds;
    if (!['extension', 'group'].includes(scope_type) || !scope_value || scope_value.length > 100 ||
        (scope_type === 'extension' && !/^[0-9A-Za-z*#._-]{1,64}$/.test(scope_value)) ||
        typeof status_key !== 'string' || !/^[a-z0-9_-]{1,50}$/.test(status_key) ||
        !TRIGGERS.has(trigger_key) || !Number.isInteger(duration_seconds) || duration_seconds < 1 || duration_seconds > 3600) return null;
    return { scope_type, scope_value, status_key, trigger_key, duration_seconds };
}

function createAgentStatusAutomationRules(pool, employeeGroupsTable) {
    let schema;
    function ensure() {
        if (!schema) schema = pool.query(`CREATE TABLE IF NOT EXISTS ${TABLE} (
            id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
            scope_type ENUM('extension','group') NOT NULL,
            scope_value VARCHAR(100) NOT NULL,
            status_key VARCHAR(50) NOT NULL,
            trigger_key VARCHAR(24) NOT NULL,
            duration_seconds SMALLINT UNSIGNED NOT NULL,
            UNIQUE KEY scope_trigger (scope_type, scope_value, trigger_key)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`).catch(error => {
            schema = undefined;
            throw error;
        });
        return schema;
    }
    async function list() {
        await ensure();
        const [rows] = await pool.query(`SELECT id, scope_type, scope_value, status_key, trigger_key, duration_seconds FROM ${TABLE} ORDER BY scope_type, scope_value, trigger_key`);
        return rows;
    }
    async function save(rule) {
        let group;
        if (rule.scope_type === 'group') {
            const [groups] = await pool.query(`SELECT name FROM ${employeeGroupsTable} WHERE name = ? LIMIT 1`, [rule.scope_value]);
            if (!groups.length) return 'Unknown employee group';
            group = groups[0].name;
        } else {
            const tech = String(await agentStatus.getExtensionTech(pool, rule.scope_value)).toLowerCase();
            if (tech !== 'sip' && !agentStatus.isPjsipTech(tech)) return 'Unknown or unsupported local extension';
            group = await agentStatus.getExtensionGroup(pool, rule.scope_value);
        }
        const definitions = await agentStatus.listDefinitions(pool, group);
        if (!definitions.some(def => def.key === rule.status_key)) return 'The selected status is not available for this target';
        await ensure();
        await pool.query(`INSERT INTO ${TABLE} (scope_type, scope_value, status_key, trigger_key, duration_seconds)
            VALUES (?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE status_key = VALUES(status_key), duration_seconds = VALUES(duration_seconds)`,
        [rule.scope_type, rule.scope_type === 'group' ? group : rule.scope_value, rule.status_key, rule.trigger_key, rule.duration_seconds]);
        return null;
    }
    async function remove(id) {
        await ensure();
        const [result] = await pool.query(`DELETE FROM ${TABLE} WHERE id = ?`, [id]);
        return result.affectedRows > 0;
    }
    return { ensure, list, save, remove };
}

module.exports = { createAgentStatusAutomationRules, parseRule };
