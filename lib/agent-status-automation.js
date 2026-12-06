'use strict';

/**
 * Expiring automatic agent statuses.
 *
 * Rules are stored by the parent in
 * `asterisk.synq_agent_status_automation_rules`. This runtime resolves a rule
 * for a finished call, applies the configured status (which may be any status
 * in the extension catalogue, including `available`), and lets a later sweep
 * restore the status the agent owned before the automatic activation.
 *
 * Automatic statuses enforce their DND/queue effects only for state they
 * actually acquired. Already-on DND flags, already-paused queue members and
 * forced policies stay operator-owned; an automatic Available choice never
 * clears unrelated routing settings, and unreadable PBX state fails safe.
 */

const agentStatus = require('./agent-status');

const RULES_TABLE = '`asterisk`.`synq_agent_status_automation_rules`';
const TRIGGERS = new Set(['call_end', 'inbound_end', 'outbound_end', 'internal_end', 'queue_end']);
const STATUS_RE = /^[a-z0-9_-]{1,50}$/;
const MAX_SWEEP = 500;

function normalizeTrigger(value) {
    return String(value == null ? '' : value).trim().toLowerCase();
}

/**
 * Trigger candidates from most to least specific. The generic `call_end`
 * remains the fallback inside whichever scope wins (extension over group).
 */
function triggerKeysForCallEnd({ direction, queue } = {}) {
    const keys = [];
    const queueName = String(queue == null ? '' : queue).trim();
    if (queueName && queueName !== '0' && queueName.toLowerCase() !== 'false') {
        keys.push('queue_end');
    }
    const dir = normalizeTrigger(direction);
    if (dir === 'inbound' || dir === 'outbound' || dir === 'internal') {
        keys.push(`${dir}_end`);
    } else if (dir === 'queue') {
        keys.push('queue_end');
    }
    keys.push('call_end');
    return [...new Set(keys)];
}

function sanitizeRule(row) {
    if (!row) return null;
    const statusKey = agentStatus.normalizeStatus(row.status_key);
    const triggerKey = normalizeTrigger(row.trigger_key);
    const durationSeconds = Number(row.duration_seconds);
    if (!STATUS_RE.test(statusKey) || !TRIGGERS.has(triggerKey) ||
        !Number.isInteger(durationSeconds) || durationSeconds < 1 || durationSeconds > 3600) {
        return null;
    }
    return {
        id: row.id == null ? null : Number(row.id),
        scope_type: String(row.scope_type || '').trim().toLowerCase(),
        scope_value: String(row.scope_value == null ? '' : row.scope_value).trim(),
        status_key: statusKey,
        trigger_key: triggerKey,
        duration_seconds: durationSeconds,
    };
}

function pickTriggerRule(rules, triggerKeys) {
    for (const trigger of triggerKeys) {
        const rule = rules.find((item) => item.trigger_key === trigger);
        if (rule) return rule;
    }
    return null;
}

function selectAutomationRule(rules, { extension, group, triggerKeys }) {
    const ext = agentStatus.normalizeExtension(extension);
    const targetGroup = String(group == null ? '' : group).trim().toLowerCase();
    const extensionRules = (rules || [])
        .map(sanitizeRule)
        .filter((rule) => rule && rule.scope_type === 'extension' && rule.scope_value === ext);
    const groupRules = (rules || [])
        .map(sanitizeRule)
        .filter((rule) => rule && rule.scope_type === 'group' &&
            targetGroup && rule.scope_value.toLowerCase() === targetGroup);

    // Resolve trigger precedence inside each scope, then let the extension
    // scope win. If the extension has no applicable rule, the group applies.
    return pickTriggerRule(extensionRules, triggerKeys) ||
        pickTriggerRule(groupRules, triggerKeys);
}

function createAgentStatusAutomation(options = {}) {
    const pool = options.pool;
    const onChanged = typeof options.onChanged === 'function' ? options.onChanged : null;
    const isBusy = typeof options.isBusy === 'function' ? options.isBusy : null;
    const logger = options.logger || console;
    const execFileAsync = options.execFileAsync;
    const readDnd = typeof options.readDnd === 'function' ? options.readDnd : undefined;
    const readQueuePaused = typeof options.readQueuePaused === 'function'
        ? options.readQueuePaused
        : undefined;
    const members = Array.isArray(options.members)
        ? options.members
        : (Array.isArray(options.interfaces) ? options.interfaces : undefined);

    if (!pool || typeof pool.query !== 'function') {
        throw new TypeError('createAgentStatusAutomation requires a database pool');
    }

    function notify(payload) {
        if (!onChanged) return;
        try {
            const pending = onChanged(payload);
            if (pending && typeof pending.catch === 'function') pending.catch(() => {});
        } catch (_) {}
    }

    async function extensionIsBusy(extension) {
        if (!isBusy) return false;
        try {
            return Boolean(await isBusy(extension));
        } catch (_) {
            return false;
        }
    }

    async function loadRules(extension, group) {
        const params = [extension];
        let sql = `SELECT id, scope_type, scope_value, status_key, trigger_key, duration_seconds
                   FROM ${RULES_TABLE}
                   WHERE scope_type = 'extension' AND scope_value = ?`;
        const targetGroup = String(group == null ? '' : group).trim();
        if (targetGroup) {
            sql += " OR (scope_type = 'group' AND LOWER(scope_value) = LOWER(?))";
            params.push(targetGroup);
        }
        sql += ' ORDER BY id ASC';
        try {
            const [rows] = await pool.query(sql, params);
            return rows || [];
        } catch (error) {
            // The parent owns the rules table. Before it exists there simply
            // are no rules to apply.
            if (error && error.code === 'ER_NO_SUCH_TABLE') return [];
            throw error;
        }
    }

    async function handleCallEnd(payload = {}) {
        const extension = agentStatus.normalizeExtension(payload.extension);
        if (!agentStatus.isValidExtension(extension)) {
            return { success: false, applied: false, reason: 'invalid_extension' };
        }
        if (await extensionIsBusy(extension)) {
            return { success: true, applied: false, reason: 'busy', extension };
        }

        const triggerKeys = triggerKeysForCallEnd(payload);
        try {
            const snapshot = await agentStatus.getAgentStatusSnapshot(pool, extension);
            const group = await agentStatus.getExtensionGroup(pool, extension);
            const rules = await loadRules(extension, group);
            const rule = selectAutomationRule(rules, { extension, group, triggerKeys });

            if (!rule) {
                return {
                    success: true,
                    applied: false,
                    reason: 'no_rule',
                    extension,
                    trigger_keys: triggerKeys,
                };
            }

            const result = await agentStatus.applyAutomaticAgentStatus(
                pool,
                extension,
                rule.status_key,
                {
                    ruleId: rule.id,
                    triggerKey: rule.trigger_key,
                    durationSeconds: rule.duration_seconds,
                    expected: snapshot,
                    execFileAsync,
                    readDnd,
                    readQueuePaused,
                    members,
                },
            );

            if (!result || result.skipped) {
                return {
                    success: true,
                    applied: false,
                    reason: (result && result.skipped) || 'not_applied',
                    extension,
                    trigger_keys: triggerKeys,
                    rule,
                };
            }

            notify({
                extension,
                status: result.status,
                display_name: result.display_name,
                startTime: result.last_update,
                expires_at: result.expires_at || null,
                source: 'automation',
                automation: result.automation || null,
                rule_id: rule.id,
                trigger_key: rule.trigger_key,
                duration_seconds: rule.duration_seconds,
                previous_status: result.previous_status,
                warnings: result.warnings || [],
            });

            return {
                ...result,
                success: true,
                applied: true,
                reason: 'applied',
                extension,
                trigger_keys: triggerKeys,
                rule,
            };
        } catch (error) {
            logger.error('[agent-status-automation] call end:', error && error.message || error);
            return {
                success: false,
                applied: false,
                reason: 'error',
                extension,
                trigger_keys: triggerKeys,
                error: { message: error && error.message || String(error), code: error && error.code },
            };
        }
    }

    async function sweep() {
        try {
            await agentStatus.ensureAutomationStateSchema(pool);
            const [rows] = await pool.query(
                `SELECT extension, rule_id, status_key, trigger_key, previous_status,
                        duration_seconds, started_at, expires_at
                 FROM ${agentStatus.AUTOMATION_STATE_TABLE}
                 WHERE release_pending = 1 OR expires_at <= NOW()
                 ORDER BY expires_at ASC
                 LIMIT ${MAX_SWEEP}`,
            );
            const expired = [];
            const skipped = [];
            for (const row of rows || []) {
                const extension = agentStatus.normalizeExtension(row.extension);
                if (!agentStatus.isValidExtension(extension)) {
                    skipped.push({ extension, reason: 'invalid_extension' });
                    continue;
                }
                if (await extensionIsBusy(extension)) {
                    skipped.push({ extension, reason: 'busy' });
                    continue;
                }
                try {
                    const result = await agentStatus.expireAutomaticAgentStatus(pool, extension, {
                        expectedRuleId: row.rule_id,
                        expectedStatus: row.status_key,
                        expectedExpiresAt: row.expires_at,
                        execFileAsync,
                    });
                    if (!result || result.skipped) {
                        skipped.push({ extension, reason: (result && result.skipped) || 'not_expired' });
                        continue;
                    }
                    expired.push({
                        extension,
                        status: result.status,
                        previous_status: result.previous_status,
                        restored_status: result.restored_status,
                    });
                    notify({
                        extension,
                        status: result.status,
                        display_name: result.display_name,
                        startTime: result.last_update,
                        expires_at: null,
                        source: 'automation_expiry',
                        automation: null,
                        previous_status: result.previous_status,
                        restored_status: result.restored_status,
                        warnings: result.warnings || [],
                    });
                } catch (error) {
                    skipped.push({
                        extension,
                        reason: 'error',
                        error: error && error.message || String(error),
                    });
                }
            }
            return {
                success: true,
                checked: (rows || []).length,
                expired: expired.length,
                skipped: skipped.length,
                expired_extensions: expired,
                skipped_details: skipped,
            };
        } catch (error) {
            logger.error('[agent-status-automation] sweep:', error && error.message || error);
            return {
                success: false,
                checked: 0,
                expired: 0,
                skipped: 0,
                expired_extensions: [],
                skipped_details: [],
                error: { message: error && error.message || String(error), code: error && error.code },
            };
        }
    }

    return { handleCallEnd, sweep };
}

module.exports = {
    createAgentStatusAutomation,
    triggerKeysForCallEnd,
    selectAutomationRule,
};
