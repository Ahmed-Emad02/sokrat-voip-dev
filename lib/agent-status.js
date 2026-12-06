'use strict';

/**
 * Server-side agent status for SIP, PJSIP and WebRTC extensions.
 *
 * The status is the Sokrat agent availability shown in the operator panel,
 * not the PJSIP registration state. It is persisted in
 * `asterisk.synq_agent_status` and also controls DND and queue pause state.
 * `is_pjsip`/`isWebRTC` describe the transport only; every extension that can
 * be mapped to an agent supports the status catalogue.
 *
 * Keep the Asterisk side-effect rules here so the dashboard, CRM integration,
 * Chrome extension and desktop all use the same behaviour.
 */

const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsyncDefault = promisify(execFile);
const ASTERISK_BIN = process.env.ASTERISK_BIN || '/usr/sbin/asterisk';

const EXTENSION_RE = /^[0-9A-Za-z*#._-]+$/;
const STATUS_RE = /^[a-z0-9_-]+$/;
const QUEUE_INTERFACE_RE = /^(?:Local|PJSIP|SIP|IAX2|DAHDI|Agent)\/[A-Za-z0-9*#._@\/-]+$/;

const AUTOMATION_STATE_TABLE = '`asterisk`.`synq_agent_status_automation_state`';
const automationSchemaByPool = new WeakMap();

/**
 * Automatic status activation is persisted separately from the current status
 * row so an operator's manual status change can always win. The row also owns
 * the status: a sweep only restores the previous status while the current
 * status still matches this row.
 */
function ensureAutomationStateSchema(pool) {
    if (!pool || typeof pool.query !== 'function') return Promise.resolve();
    let pending = automationSchemaByPool.get(pool);
    if (!pending) {
        pending = pool.query(`CREATE TABLE IF NOT EXISTS ${AUTOMATION_STATE_TABLE} (
            \`extension\` VARCHAR(64) NOT NULL,
            \`rule_id\` INT UNSIGNED DEFAULT NULL,
            \`status_key\` VARCHAR(50) NOT NULL,
            \`trigger_key\` VARCHAR(24) NOT NULL,
            \`previous_status\` VARCHAR(50) NOT NULL,
            \`duration_seconds\` SMALLINT UNSIGNED NOT NULL,
            \`dnd_owned\` TINYINT(1) NOT NULL DEFAULT 0,
            \`queue_owned\` TEXT DEFAULT NULL,
            \`release_pending\` TINYINT(1) NOT NULL DEFAULT 0,
            \`started_at\` DATETIME NOT NULL,
            \`expires_at\` DATETIME NOT NULL,
            \`updated_at\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (\`extension\`),
            KEY \`idx_expires_at\` (\`expires_at\`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`).then(async () => {
            // In-place upgrades may already have an older state table.
            for (const [column, definition] of [
                ['dnd_owned', 'TINYINT(1) NOT NULL DEFAULT 0'],
                ['queue_owned', 'TEXT DEFAULT NULL'],
                ['release_pending', 'TINYINT(1) NOT NULL DEFAULT 0'],
            ]) {
                try {
                    await pool.query(
                        `ALTER TABLE ${AUTOMATION_STATE_TABLE} ADD COLUMN \`${column}\` ${definition}`,
                    );
                } catch (_) {}
            }
        }).catch((error) => {
            automationSchemaByPool.delete(pool);
            throw error;
        });
        automationSchemaByPool.set(pool, pending);
    }
    return pending;
}

const STATIC_STATUSES = [
    {
        key: 'available',
        label_ar: 'متاح',
        label_en: 'Available',
        desc_ar: 'جاهز لاستقبال المكالمات',
        desc_en: 'Ready to receive calls',
        color: '#10b981',
        type: 'static',
        has_timer: false,
    },
    {
        key: 'offline',
        label_ar: 'غير متاح',
        label_en: 'Offline',
        desc_ar: 'حجب المكالمات مؤقتاً',
        desc_en: 'Temporarily not taking calls',
        color: '#94a3b8',
        type: 'static',
        has_timer: false,
    },
];

class AgentStatusError extends Error {
    constructor(message, statusCode = 500, code = 'agent_status_error') {
        super(message);
        this.name = 'AgentStatusError';
        this.statusCode = statusCode;
        this.code = code;
    }
}

function normalizeExtension(value) {
    return String(value == null ? '' : value).trim();
}

function normalizeStatus(value) {
    return String(value == null ? '' : value).trim().toLowerCase();
}

function isValidExtension(value) {
    return Boolean(value && EXTENSION_RE.test(value) && value.length <= 64);
}

function isPjsipTech(value) {
    const tech = String(value || '').trim().toLowerCase();
    return tech === 'pjsip' || tech === 'webrtc';
}

function supportsAgentStatus(tech) {
    return String(tech || '').trim().toLowerCase() === 'sip' || isPjsipTech(tech);
}

function isStaticStatus(value) {
    return value === 'available' || value === 'offline';
}

async function getExtensionTech(pool, extension) {
    try {
        const [rows] = await pool.query(
            'SELECT tech FROM `asterisk`.`devices` WHERE id = ? LIMIT 1',
            [extension],
        );
        if (rows && rows[0] && rows[0].tech) return String(rows[0].tech);
    } catch (_) {}

    try {
        const [rows] = await pool.query(
            'SELECT id FROM `asterisk`.`ps_endpoints` WHERE id = ? LIMIT 1',
            [extension],
        );
        if (rows && rows[0]) return 'pjsip';
    } catch (_) {}

    try {
        const [rows] = await pool.query(
            "SELECT id FROM `asterisk`.`sip` WHERE id = ? AND keyword = 'secret' LIMIT 1",
            [extension],
        );
        if (rows && rows[0]) return 'sip';
    } catch (_) {}
    return '';
}

async function getExtensionGroup(pool, extension) {
    try {
        const [rows] = await pool.query(
            'SELECT emp_group FROM `asterisk`.`employee_extras` WHERE extension = ? LIMIT 1',
            [extension],
        );
        return rows && rows[0] ? String(rows[0].emp_group || '').trim() : '';
    } catch (_) {
        return '';
    }
}

async function getExtensionDisplayName(pool, extension, fallback) {
    try {
        const [rows] = await pool.query(
            'SELECT name FROM `asterisk`.`users` WHERE extension = ? LIMIT 1',
            [extension],
        );
        const name = rows && rows[0] ? String(rows[0].name || '').trim() : '';
        if (name) return name;
    } catch (_) {}
    return String(fallback || extension);
}

async function listDefinitions(pool, group) {
    const definitions = [STATIC_STATUSES[0]];
    const targetGroup = String(group || '').trim();

    try {
        const params = [];
        let sql = `SELECT status_key AS \`key\`, label_ar, label_en, desc_ar, desc_en, color, target_group, sort_order
                   FROM \`asterisk\`.\`synq_agent_status_definitions\`
                   WHERE is_active = 1`;
        if (targetGroup) {
            sql += ` AND (
                target_group IS NULL
                OR TRIM(target_group) = ''
                OR LOWER(TRIM(target_group)) = 'all'
                OR LOWER(TRIM(target_group)) = LOWER(?)
            )`;
            params.push(targetGroup);
        } else {
            sql += ` AND (target_group IS NULL OR TRIM(target_group) = '' OR LOWER(TRIM(target_group)) = 'all')`;
        }
        sql += ' ORDER BY sort_order ASC, id ASC';

        const [rows] = await pool.query(sql, params);
        for (const row of rows || []) {
            const key = normalizeStatus(row.key);
            if (!key || isStaticStatus(key)) continue;
            definitions.push({
                key,
                label_ar: String(row.label_ar || row.key || key),
                label_en: String(row.label_en || row.key || key),
                desc_ar: row.desc_ar || '',
                desc_en: row.desc_en || '',
                color: normalizeColor(row.color),
                target_group: row.target_group || null,
                sort_order: Number(row.sort_order) || 10,
                type: 'dynamic',
                has_timer: true,
            });
        }
    } catch (_) {}

    definitions.push(STATIC_STATUSES[1]);
    return definitions;
}

function normalizeColor(value) {
    const color = String(value || '').trim();
    return /^#[0-9a-f]{6}$/i.test(color) ? color : '#f59e0b';
}

function definitionFor(definitions, status) {
    return (definitions || []).find((definition) => definition.key === status) || null;
}

function fallbackDefinition(status) {
    return {
        key: status,
        label_ar: status,
        label_en: status,
        desc_ar: '',
        desc_en: '',
        color: '#94a3b8',
        type: 'dynamic',
        has_timer: !isStaticStatus(status),
    };
}

async function getStatusRow(pool, extension) {
    try {
        const [rows] = await pool.query(
            `SELECT extension, display_name, status, last_update
             FROM \`asterisk\`.\`synq_agent_status\`
             WHERE extension = ? LIMIT 1`,
            [extension],
        );
        return rows && rows[0] ? rows[0] : null;
    } catch (_) {
        return null;
    }
}

async function getAgentStatusSnapshot(pool, extension) {
    const row = await getStatusRow(pool, extension);
    return {
        status: row && row.status ? normalizeStatus(row.status) : 'available',
        last_update: row ? toIso(row.last_update) : null,
    };
}

async function getAutomationState(queryable, extension, options = {}) {
    try {
        const [rows] = await queryable.query(
            `SELECT rule_id, status_key, trigger_key, previous_status, duration_seconds,
                    dnd_owned, queue_owned, release_pending, started_at, expires_at
             FROM ${AUTOMATION_STATE_TABLE}
             WHERE extension = ? LIMIT 1${options.forUpdate ? ' FOR UPDATE' : ''}`,
            [extension],
        );
        const row = rows && rows[0] ? rows[0] : null;
        if (!row) return null;
        let queueOwned = [];
        try {
            const parsed = row.queue_owned ? JSON.parse(String(row.queue_owned)) : [];
            if (Array.isArray(parsed)) {
                queueOwned = parsed.map((item) => {
                    if (typeof item === 'string') return { queue: null, interface: item };
                    if (!item || !item.interface) return null;
                    return {
                        queue: item.queue ? String(item.queue) : null,
                        interface: String(item.interface),
                    };
                }).filter(Boolean);
            }
        } catch (_) {}
        return {
            rule_id: row.rule_id == null ? null : Number(row.rule_id),
            status_key: normalizeStatus(row.status_key),
            trigger_key: String(row.trigger_key || '').trim().toLowerCase(),
            previous_status: normalizeStatus(row.previous_status) || 'available',
            duration_seconds: Number(row.duration_seconds) || 0,
            dnd_owned: Boolean(Number(row.dnd_owned)),
            queue_owned: queueOwned,
            release_pending: Boolean(Number(row.release_pending)),
            started_at: toIso(row.started_at),
            expires_at: toIso(row.expires_at),
        };
    } catch (_) {
        return null;
    }
}

async function deleteAutomationState(conn, extension) {
    try {
        await conn.query(
            `DELETE FROM ${AUTOMATION_STATE_TABLE} WHERE extension = ?`,
            [extension],
        );
        return true;
    } catch (_) {
        return false;
    }
}

function automationMetadata(state) {
    if (!state) return null;
    return {
        owner: 'automation',
        rule_id: state.rule_id,
        status_key: state.status_key,
        trigger_key: state.trigger_key,
        duration_seconds: state.duration_seconds,
        previous_status: state.previous_status,
        dnd_owned: Boolean(state.dnd_owned),
        queue_owned: Array.isArray(state.queue_owned) ? state.queue_owned.map((item) => ({ ...item })) : [],
        release_pending: Boolean(state.release_pending),
        started_at: state.started_at,
        expires_at: state.expires_at,
    };
}

async function getDndPolicy(pool, extension) {
    try {
        const [rows] = await pool.query(
            'SELECT dnd FROM `asterisk`.`extension_policies` WHERE extension = ? LIMIT 1',
            [extension],
        );
        const value = rows && rows[0] ? String(rows[0].dnd || '').trim() : '';
        if (value === 'force_on' || value === 'force_off' || value === 'user_choice') return value;
    } catch (_) {}
    return 'user_choice';
}

function toIso(value) {
    if (!value) return null;
    const date = value instanceof Date ? value : new Date(value);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function interfaceExtension(interfaceName) {
    const value = String(interfaceName || '').trim();
    const match = /^(?:Local|PJSIP|SIP|IAX2|DAHDI|Agent)\/([^@\/,]+)/i.exec(value);
    return match ? String(match[1]).trim() : '';
}

/**
 * Resolve the exact queue member interfaces belonging to an extension.
 *
 * FreePBX normally compiles queue members as `Local/107@from-queue/n`, while
 * other installations may use `PJSIP/107` or `SIP/107`. The old code always
 * assumed `PJSIP/<ext>`, which never matched the FreePBX members on this PBX.
 */
async function resolveQueueInterfaces(pool, extension) {
    const interfaces = new Set();
    try {
        const [rows] = await pool.query(
            "SELECT data FROM `asterisk`.`queues_details` WHERE keyword = 'member'",
        );
        for (const row of rows || []) {
            const data = String(row.data || '').trim();
            if (!data) continue;
            const interfaceName = data.split(',')[0].trim();
            if (!QUEUE_INTERFACE_RE.test(interfaceName)) continue;
            if (interfaceExtension(interfaceName) !== String(extension)) continue;
            interfaces.add(interfaceName);
        }
    } catch (_) {}
    return [...interfaces];
}

/**
 * Queue memberships as queue/interface pairs. A member can be paused in one
 * queue and ringing in another, so automation owns pause state per pair.
 */
async function resolveQueueMembership(pool, extension) {
    const members = new Map();
    const add = (queue, interfaceName) => {
        const iface = String(interfaceName || '').trim();
        if (!QUEUE_INTERFACE_RE.test(iface)) return;
        if (interfaceExtension(iface) !== String(extension)) return;
        const queueName = queue == null ? null : String(queue).trim() || null;
        const key = `${queueName || ''}\u0000${iface}`;
        if (!members.has(key)) members.set(key, { queue: queueName, interface: iface });
    };

    try {
        const [rows] = await pool.query(
            `SELECT q.extension AS queue_name, d.data
             FROM \`asterisk\`.\`queues_details\` d
             INNER JOIN \`asterisk\`.\`queues_config\` q ON q.extension = d.id
             WHERE d.keyword = 'member'`,
        );
        for (const row of rows || []) {
            const data = String(row.data || '').trim();
            if (!data) continue;
            add(row.queue_name, data.split(',')[0]);
        }
        return [...members.values()];
    } catch (_) {}

    try {
        const [rows] = await pool.query(
            "SELECT id, data FROM `asterisk`.`queues_details` WHERE keyword = 'member'",
        );
        for (const row of rows || []) {
            const data = String(row.data || '').trim();
            if (!data) continue;
            add(row.id, data.split(',')[0]);
        }
    } catch (_) {}
    return [...members.values()];
}

async function runAsteriskCommand(execFileAsync, command) {
    const result = await execFileAsync(ASTERISK_BIN, ['-rx', command]);
    const output = String((result && (result.stdout || result.stderr)) || '').trim();
    if (/\b(?:Unable|failed|No such|Invalid)\b/i.test(output)) {
        throw new Error(output || 'Asterisk command failed');
    }
    return output;
}

async function applyAsteriskStatus(extension, status, options = {}) {
    const warnings = [];
    const exec = options.execFileAsync || execFileAsyncDefault;
    const policy = options.policy || 'user_choice';
    const interfaces = Array.isArray(options.interfaces) ? options.interfaces : [];
    const isAvailable = status === 'available';

    // Preserve an administrator's force_on/force_off policy. Only the
    // user_choice policy is allowed to be changed by an agent status.
    if (policy === 'user_choice') {
        try {
            if (isAvailable) {
                await runAsteriskCommand(exec, `database del DND ${extension}`);
            } else {
                await runAsteriskCommand(exec, `database put DND ${extension} YES`);
            }
        } catch (error) {
            warnings.push(`DND update failed: ${error.message}`);
        }
    }

    const action = isAvailable ? 'unpause' : 'pause';
    for (const interfaceName of interfaces) {
        try {
            await runAsteriskCommand(exec, `queue ${action} member ${interfaceName}`);
        } catch (error) {
            warnings.push(`Queue ${action} failed for ${interfaceName}: ${error.message}`);
        }
    }

    return {
        policy,
        queue_interfaces: interfaces,
        queue_paused: !isAvailable,
        warnings,
    };
}

async function readDndState(execFileAsync, extension) {
    try {
        const result = await execFileAsync(ASTERISK_BIN, ['-rx', `database get DND ${extension}`]);
        const output = String((result && (result.stdout || result.stderr)) || '').trim();
        if (!output) return null;
        if (/Database entry not found|No Data/i.test(output)) return false;
        const match = /^Value:\s*(.*)$/im.exec(output);
        const value = String(match ? match[1] : output).trim().toLowerCase();
        if (!value) return null;
        if (value === 'yes' || value === '1' || value === 'true' || value === 'enabled' || value === 'on') {
            return true;
        }
        if (value === 'no' || value === '0' || value === 'false' || value === 'disabled' || value === 'off') {
            return false;
        }
        return null;
    } catch (_) {
        return null;
    }
}

function queueOwnershipKey(item) {
    return `${item && item.queue ? item.queue : ''}\u0000${item && item.interface ? item.interface : ''}`;
}

function normalizeQueueMembers(value) {
    const members = [];
    const seen = new Set();
    for (const item of Array.isArray(value) ? value : []) {
        const member = typeof item === 'string'
            ? { queue: null, interface: item }
            : { queue: item && item.queue ? String(item.queue) : null, interface: item && item.interface ? String(item.interface) : '' };
        if (!member.interface) continue;
        const key = queueOwnershipKey(member);
        if (seen.has(key)) continue;
        seen.add(key);
        members.push(member);
    }
    return members;
}

async function readQueuePausedMembers(execFileAsync, members) {
    if (!members.length) return new Set();
    try {
        const result = await execFileAsync(ASTERISK_BIN, ['-rx', 'queue show']);
        const output = String((result && (result.stdout || result.stderr)) || '');
        if (!output.trim()) return null;
        const paused = new Set();
        const seenQueues = new Set();
        let currentQueue = null;
        for (const line of output.split(/\r?\n/)) {
            const trimmed = line.trim();
            const header = /^([^\s]+)\s+has\s+\d+\s+calls\b/i.exec(trimmed);
            if (header) {
                currentQueue = header[1];
                seenQueues.add(currentQueue);
                continue;
            }
            if (!/paused/i.test(trimmed)) continue;
            for (const member of members) {
                const memberQueue = member.queue || currentQueue;
                if (memberQueue && currentQueue && memberQueue !== currentQueue) continue;
                if (trimmed.includes(`${member.interface} `) || trimmed.startsWith(member.interface)) {
                    paused.add(queueOwnershipKey({ queue: memberQueue, interface: member.interface }));
                }
            }
        }
        const requestedQueues = new Set(members.map((item) => item.queue).filter(Boolean));
        for (const queue of requestedQueues) {
            if (!seenQueues.has(queue)) return null;
        }
        if (!seenQueues.size) return null;
        return paused;
    } catch (_) {
        return null;
    }
}

/**
 * Decide which side effects automation may own. An already-on DND flag or an
 * already-paused queue member belongs to the operator, so automation records
 * no ownership for it and never clears/unpauses it later. Unreadable PBX state
 * is also treated as operator-owned: automation changes nothing and reports a
 * warning rather than risking a later clear. Available releases only effects
 * automation itself acquired.
 */
async function planAutomaticEffects(options) {
    const status = normalizeStatus(options.status);
    const policy = options.policy || 'user_choice';
    const members = normalizeQueueMembers(options.members || options.interfaces);
    const existing = options.existing || null;
    const exec = options.execFileAsync || execFileAsyncDefault;
    const warnings = [];
    const previousDndOwned = Boolean(existing && existing.dnd_owned);
    const previousQueueOwned = normalizeQueueMembers(existing && existing.queue_owned);
    const ownedQueue = new Map(previousQueueOwned.map((item) => [queueOwnershipKey(item), item]));
    const dndActions = [];
    const queueActions = [];

    if (status === 'available') {
        if (previousDndOwned && policy !== 'force_on') dndActions.push('del');
        for (const item of previousQueueOwned) {
            queueActions.push({ action: 'unpause', ...item });
        }
        return {
            dnd_owned: false,
            queue_owned: [],
            previous_dnd_owned: previousDndOwned,
            previous_queue_owned: previousQueueOwned,
            dnd_actions: dndActions,
            queue_actions: queueActions,
            warnings,
        };
    }

    let dndOwned = previousDndOwned;
    if (policy === 'force_on') {
        // The administrator owns DND; automation releases its claim but must
        // not clear the forced-on flag.
        dndOwned = false;
    } else if (policy === 'force_off') {
        if (previousDndOwned) dndActions.push('del');
        dndOwned = false;
    } else if (previousDndOwned) {
        // Reassert an owned flag in case something else turned it off.
        dndActions.push('set');
    } else {
        const current = typeof options.readDnd === 'function'
            ? await options.readDnd(options.extension)
            : await readDndState(exec, options.extension);
        if (current === false) {
            dndOwned = true;
            dndActions.push('set');
        } else if (current === null) {
            warnings.push('DND state unreadable; automatic DND left unchanged');
        }
        // true means the operator already owns DND: no action and no claim.
    }

    let paused = null;
    const needsObservation = members.some((item) => !ownedQueue.has(queueOwnershipKey(item)));
    if (needsObservation) {
        paused = typeof options.readQueuePaused === 'function'
            ? await options.readQueuePaused(members)
            : await readQueuePausedMembers(exec, members);
        if (paused === null) {
            warnings.push('Queue pause state unreadable; automatic queue pause left unchanged');
        }
    }

    for (const member of members) {
        const key = queueOwnershipKey(member);
        if (ownedQueue.has(key)) {
            queueActions.push({ action: 'pause', ...member });
            continue;
        }
        // A member paused independently is left untouched and not owned.
        if (paused && paused.has(key)) continue;
        if (paused === null) continue;
        ownedQueue.set(key, member);
        queueActions.push({ action: 'pause', ...member });
    }

    return {
        dnd_owned: dndOwned,
        queue_owned: [...ownedQueue.values()],
        previous_dnd_owned: previousDndOwned,
        previous_queue_owned: previousQueueOwned,
        dnd_actions: dndActions,
        queue_actions: queueActions,
        warnings,
    };
}

function queueCommand(action, item) {
    const queueSuffix = item && item.queue ? ` queue ${item.queue}` : '';
    return `queue ${action} member ${item.interface}${queueSuffix}`;
}

async function executeAutomaticEffectPlan(extension, plan, options = {}) {
    const warnings = [];
    const failedDnd = [];
    const failedQueue = [];
    const exec = options.execFileAsync || execFileAsyncDefault;
    for (const action of plan.dnd_actions || []) {
        try {
            await runAsteriskCommand(exec, action === 'set'
                ? `database put DND ${extension} YES`
                : `database del DND ${extension}`);
        } catch (error) {
            failedDnd.push(action);
            warnings.push(`DND ${action} failed: ${error.message}`);
        }
    }
    for (const item of plan.queue_actions || []) {
        try {
            await runAsteriskCommand(exec, queueCommand(item.action, item));
        } catch (error) {
            failedQueue.push(item);
            warnings.push(`Queue ${item.action} failed for ${item.interface}: ${error.message}`);
        }
    }
    return { warnings, failed_dnd: failedDnd, failed_queue: failedQueue };
}

/**
 * A failed Asterisk write must not leave phantom ownership behind. Failed
 * acquisitions are dropped; failed releases keep their claim so the next sweep
 * retries them.
 */
async function reconcileAppliedEffectOwnership(pool, extension, plan, outcome) {
    const state = await getAutomationState(pool, extension);
    if (!state) return;
    let dndOwned = Boolean(plan.dnd_owned);
    const queueOwned = new Map(normalizeQueueMembers(plan.queue_owned)
        .map((item) => [queueOwnershipKey(item), item]));
    for (const action of outcome.failed_dnd || []) {
        if (action === 'set') dndOwned = false;
        else dndOwned = Boolean(plan.previous_dnd_owned);
    }
    for (const item of outcome.failed_queue || []) {
        const key = queueOwnershipKey(item);
        if (item.action === 'pause') queueOwned.delete(key);
        else queueOwned.set(key, { queue: item.queue || null, interface: item.interface });
    }
    await pool.query(
        `UPDATE ${AUTOMATION_STATE_TABLE} SET dnd_owned = ?, queue_owned = ? WHERE extension = ?`,
        [dndOwned ? 1 : 0, JSON.stringify([...queueOwned.values()]), extension],
    );
}

async function retainFailedReleaseOwnership(pool, extension, state, plan, outcome) {
    let dndOwned = Boolean(state.dnd_owned);
    const queueOwned = new Map(normalizeQueueMembers(state.queue_owned)
        .map((item) => [queueOwnershipKey(item), item]));
    const failedDnd = new Set(outcome.failed_dnd || []);
    const failedQueue = new Set((outcome.failed_queue || []).map(queueOwnershipKey));
    for (const action of plan.dnd_actions || []) {
        if (action === 'del' && !failedDnd.has('del')) dndOwned = false;
    }
    for (const item of plan.queue_actions || []) {
        if (!failedQueue.has(queueOwnershipKey(item))) queueOwned.delete(queueOwnershipKey(item));
    }
    await pool.query(
        `UPDATE ${AUTOMATION_STATE_TABLE}
         SET dnd_owned = ?, queue_owned = ?, release_pending = 1
         WHERE extension = ?`,
        [dndOwned ? 1 : 0, JSON.stringify([...queueOwned.values()]), extension],
    );
}

function planAutomaticEffectRelease(restoredStatus, policy, state) {
    const status = normalizeStatus(restoredStatus) || 'available';
    const ownedDnd = Boolean(state && state.dnd_owned);
    const ownedQueue = normalizeQueueMembers(state && state.queue_owned);
    const dndActions = [];
    const queueActions = [];
    if (status === 'available') {
        if (ownedDnd && policy !== 'force_on') dndActions.push('del');
        for (const item of ownedQueue) {
            queueActions.push({ action: 'unpause', ...item });
        }
    } else if (policy === 'force_off' && ownedDnd) {
        // A newly enforced force_off policy wins over a previously owned flag.
        dndActions.push('del');
    }
    return { dnd_actions: dndActions, queue_actions: queueActions };
}

async function readAgentStatus(pool, extension, options = {}) {
    const ext = normalizeExtension(extension);
    if (!isValidExtension(ext)) {
        throw new AgentStatusError('Valid extension is required.', 400, 'agent_status_invalid_extension');
    }

    const tech = await getExtensionTech(pool, ext);
    const isPjsip = isPjsipTech(tech);
    const supported = supportsAgentStatus(tech);
    const group = await getExtensionGroup(pool, ext);
    const definitions = await listDefinitions(pool, group);
    const current = await getStatusRow(pool, ext);
    const status = current && current.status ? normalizeStatus(current.status) : 'available';
    const definition = definitionFor(definitions, status) || fallbackDefinition(status);
    const displayName = await getExtensionDisplayName(pool, ext, current && current.display_name);
    const policy = await getDndPolicy(pool, ext);
    const online = typeof options.getPresence === 'function'
        ? Boolean(options.getPresence(ext))
        : null;
    const automationState = await getAutomationState(pool, ext);
    const automationOwnsStatus = Boolean(
        automationState && !automationState.release_pending &&
        automationState.status_key && automationState.status_key === status,
    );

    return {
        success: true,
        extension: ext,
        display_name: displayName,
        tech: tech || 'unknown',
        is_pjsip: isPjsip,
        online,
        status,
        label_ar: definition.label_ar,
        label_en: definition.label_en,
        desc_ar: definition.desc_ar || '',
        desc_en: definition.desc_en || '',
        color: definition.color,
        has_timer: Boolean(definition.has_timer) && !isStaticStatus(status),
        last_update: toIso(current && current.last_update),
        expires_at: automationOwnsStatus ? automationState.expires_at : null,
        automation: automationOwnsStatus ? automationMetadata(automationState) : null,
        dnd_policy: policy,
        supportsAgentStatus: supported,
        definitions: supported ? definitions : definitions.filter((item) => item.type === 'static'),
        queue_interfaces: await resolveQueueInterfaces(pool, ext),
    };
}

async function setAgentStatus(pool, extension, requestedStatus, options = {}) {
    const ext = normalizeExtension(extension);
    if (!isValidExtension(ext)) {
        throw new AgentStatusError('Valid extension is required.', 400, 'agent_status_invalid_extension');
    }

    const status = normalizeStatus(requestedStatus);
    if (!status || !STATUS_RE.test(status) || status.length > 50) {
        throw new AgentStatusError('Valid agent status is required.', 400, 'agent_status_invalid');
    }

    if (!supportsAgentStatus(await getExtensionTech(pool, ext))) {
        throw new AgentStatusError(
            'Agent status is available only for configured SIP or PJSIP extensions.',
            409,
            'agent_status_unsupported_extension',
        );
    }

    const group = await getExtensionGroup(pool, ext);
    const definitions = await listDefinitions(pool, group);
    if (!definitionFor(definitions, status)) {
        throw new AgentStatusError('The selected agent status is not configured for this extension.', 400, 'agent_status_invalid');
    }

    const conn = await pool.getConnection();
    let previousStatus = null;
    let displayName = String(options.displayName || '').trim();
    let policy = 'user_choice';
    let unchanged = false;
    let lastUpdate = null;

    try {
        await conn.beginTransaction();

        const [rows] = await conn.query(
            `SELECT status, display_name, last_update
             FROM \`asterisk\`.\`synq_agent_status\`
             WHERE extension = ? LIMIT 1
             FOR UPDATE`,
            [ext],
        );
        const current = rows && rows[0] ? rows[0] : null;
        previousStatus = current && current.status ? normalizeStatus(current.status) : null;
        unchanged = (!current && status === 'available') || (previousStatus === status);

        const [userRows] = await conn.query(
            'SELECT name FROM `asterisk`.`users` WHERE extension = ? LIMIT 1',
            [ext],
        );
        if (!displayName) {
            displayName = userRows && userRows[0] && userRows[0].name
                ? String(userRows[0].name).trim()
                : (current && current.display_name ? String(current.display_name) : ext);
        }

        try {
            const [policyRows] = await conn.query(
                'SELECT dnd FROM `asterisk`.`extension_policies` WHERE extension = ? LIMIT 1 FOR UPDATE',
                [ext],
            );
            const storedPolicy = policyRows && policyRows[0] ? String(policyRows[0].dnd || '').trim() : '';
            if (storedPolicy === 'force_on' || storedPolicy === 'force_off' || storedPolicy === 'user_choice') {
                policy = storedPolicy;
            } else if (!policyRows || !policyRows.length) {
                policy = 'user_choice';
                await conn.query(
                    "INSERT INTO `asterisk`.`extension_policies` (extension, dnd) VALUES (?, 'user_choice')",
                    [ext],
                );
            }
        } catch (_) {
            policy = 'user_choice';
        }

        if (!unchanged) {
            if (current && previousStatus && previousStatus !== status) {
                await conn.query(
                    `INSERT INTO \`asterisk\`.\`synq_agent_status_log\`
                     (extension, status, start_time, end_time, duration_seconds)
                     VALUES (?, ?, ?, NOW(), GREATEST(0, TIMESTAMPDIFF(SECOND, ?, NOW())))`,
                    [ext, previousStatus, current.last_update || new Date(), current.last_update || new Date()],
                );
            }

            await conn.query(
                `INSERT INTO \`asterisk\`.\`synq_agent_status\`
                 (extension, display_name, status, last_update)
                 VALUES (?, ?, ?, NOW())
                 ON DUPLICATE KEY UPDATE status = VALUES(status),
                   display_name = VALUES(display_name), last_update = NOW()`,
                [ext, displayName, status],
            );
            lastUpdate = new Date();
        } else {
            lastUpdate = current && current.last_update ? current.last_update : null;
        }

        // A manual status change owns the status immediately: cancel any
        // pending automatic activation so a later sweep cannot revert it.
        await deleteAutomationState(conn, ext);

        await conn.commit();
    } catch (error) {
        await conn.rollback().catch(() => {});
        throw error;
    } finally {
        conn.release();
    }

    const interfaces = await resolveQueueInterfaces(pool, ext);
    const asterisk = await applyAsteriskStatus(ext, status, {
        execFileAsync: options.execFileAsync,
        policy,
        interfaces,
    });

    const result = await readAgentStatus(pool, ext, { getPresence: options.getPresence });
    return {
        ...result,
        unchanged,
        previous_status: previousStatus,
        updated_at: result.last_update || toIso(lastUpdate),
        warnings: asterisk.warnings,
        queue_interfaces: asterisk.queue_interfaces,
        queue_paused: asterisk.queue_paused,
    };
}

function timeValue(value) {
    if (!value) return null;
    const date = value instanceof Date ? value : new Date(value);
    return Number.isFinite(date.getTime()) ? date.getTime() : null;
}

/**
 * Activate an expiring automatic status.
 *
 * An unavailable status enforces DND and pauses the queue members it can
 * observe as active, but only records the changes it actually acquired. An
 * already-on DND flag or already-paused member stays operator-owned, and an
 * automatic Available choice never clears unrelated routing settings.
 * Unreadable PBX state is left untouched with a warning. The configured
 * status, history and ownership row are persisted exactly once.
 */
async function applyAutomaticAgentStatus(pool, extension, requestedStatus, options = {}) {
    const ext = normalizeExtension(extension);
    if (!isValidExtension(ext)) return { skipped: 'invalid_extension' };

    const status = normalizeStatus(requestedStatus);
    if (!status || !STATUS_RE.test(status) || status.length > 50) {
        return { skipped: 'invalid_status' };
    }

    const durationSeconds = Number(options.durationSeconds);
    if (!Number.isInteger(durationSeconds) || durationSeconds < 1 || durationSeconds > 3600) {
        return { skipped: 'invalid_duration' };
    }

    if (!supportsAgentStatus(await getExtensionTech(pool, ext))) {
        return { skipped: 'unsupported_extension' };
    }

    const group = await getExtensionGroup(pool, ext);
    const definitions = await listDefinitions(pool, group);
    if (!definitionFor(definitions, status)) {
        return { skipped: 'unknown_status' };
    }

    const policy = options.policy || await getDndPolicy(pool, ext);
    const members = Array.isArray(options.members)
        ? options.members
        : (Array.isArray(options.interfaces)
            ? options.interfaces
            : await resolveQueueMembership(pool, ext));
    const existingBefore = await getAutomationState(pool, ext);
    const effectPlan = await planAutomaticEffects({
        extension: ext,
        status,
        policy,
        members,
        existing: existingBefore,
        execFileAsync: options.execFileAsync,
        readDnd: options.readDnd,
        readQueuePaused: options.readQueuePaused,
    });

    await ensureAutomationStateSchema(pool);

    const conn = await pool.getConnection();
    let previousStatus = null;
    let displayName = String(options.displayName || '').trim();
    let unchanged = false;
    let lastUpdate = null;
    let startedAt = new Date();
    let expiresAt = new Date(Date.now() + durationSeconds * 1000);
    let state = null;

    try {
        await conn.beginTransaction();

        const [rows] = await conn.query(
            `SELECT status, display_name, last_update
             FROM \`asterisk\`.\`synq_agent_status\`
             WHERE extension = ? LIMIT 1
             FOR UPDATE`,
            [ext],
        );
        const current = rows && rows[0] ? rows[0] : null;
        const currentStatus = current && current.status ? normalizeStatus(current.status) : 'available';
        previousStatus = current && current.status ? normalizeStatus(current.status) : null;

        // The caller reads the status before resolving a rule. If a manual
        // change won the race, let that change stand instead of overwriting it.
        if (options.expected) {
            const expectedStatus = normalizeStatus(options.expected.status) || 'available';
            if (expectedStatus !== currentStatus ||
                timeValue(options.expected.last_update) !== timeValue(current && current.last_update)) {
                await conn.rollback();
                return { skipped: 'status_changed' };
            }
        }

        const existing = await getAutomationState(conn, ext, { forUpdate: true });
        if (existing && existing.status_key && existing.status_key !== currentStatus) {
            // A manual write bypassed the normal cancellation path. Manual
            // ownership wins; drop the orphaned automation row and stop.
            await deleteAutomationState(conn, ext);
            await conn.commit();
            return { skipped: 'status_changed' };
        }

        const [userRows] = await conn.query(
            'SELECT name FROM `asterisk`.`users` WHERE extension = ? LIMIT 1',
            [ext],
        );
        if (!displayName) {
            displayName = userRows && userRows[0] && userRows[0].name
                ? String(userRows[0].name).trim()
                : (current && current.display_name ? String(current.display_name) : ext);
        }

        const baseStatus = existing && existing.status_key === currentStatus && existing.previous_status
            ? existing.previous_status
            : (currentStatus || 'available');
        const extendingSameStatus = Boolean(
            existing && existing.status_key === status && currentStatus === status,
        );
        unchanged = Boolean(current && currentStatus === status) || (!current && status === 'available');

        if (existing) {
            startedAt = extendingSameStatus && existing.started_at
                ? new Date(existing.started_at)
                : new Date();
        } else {
            startedAt = new Date();
        }
        expiresAt = new Date(Date.now() + durationSeconds * 1000);

        if (!unchanged) {
            if (current && previousStatus && previousStatus !== status) {
                await conn.query(
                    `INSERT INTO \`asterisk\`.\`synq_agent_status_log\`
                     (extension, status, start_time, end_time, duration_seconds)
                     VALUES (?, ?, ?, NOW(), GREATEST(0, TIMESTAMPDIFF(SECOND, ?, NOW())))`,
                    [ext, previousStatus, current.last_update || new Date(), current.last_update || new Date()],
                );
            }

            await conn.query(
                `INSERT INTO \`asterisk\`.\`synq_agent_status\`
                 (extension, display_name, status, last_update)
                 VALUES (?, ?, ?, NOW())
                 ON DUPLICATE KEY UPDATE status = VALUES(status),
                   display_name = VALUES(display_name), last_update = NOW()`,
                [ext, displayName, status],
            );
            lastUpdate = new Date();
        } else {
            lastUpdate = current && current.last_update ? current.last_update : null;
        }

        const ruleId = Number.isInteger(options.ruleId) ? options.ruleId : null;
        const triggerKey = String(options.triggerKey || '').trim().toLowerCase() || 'call_end';
        const startedAtValue = extendingSameStatus && existing ? existing.started_at : startedAt;
        await conn.query(
            `INSERT INTO ${AUTOMATION_STATE_TABLE}
             (extension, rule_id, status_key, trigger_key, previous_status, duration_seconds,
              dnd_owned, queue_owned, release_pending, started_at, expires_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
             ON DUPLICATE KEY UPDATE rule_id = VALUES(rule_id), status_key = VALUES(status_key),
               trigger_key = VALUES(trigger_key), previous_status = VALUES(previous_status),
               duration_seconds = VALUES(duration_seconds), dnd_owned = VALUES(dnd_owned),
               queue_owned = VALUES(queue_owned), release_pending = 0,
               started_at = VALUES(started_at), expires_at = VALUES(expires_at)`,
            [ext, ruleId, status, triggerKey, baseStatus, durationSeconds,
                effectPlan.dnd_owned ? 1 : 0, JSON.stringify(effectPlan.queue_owned || []),
                new Date(startedAtValue || startedAt), expiresAt],
        );

        await conn.commit();
    } catch (error) {
        await conn.rollback().catch(() => {});
        throw error;
    } finally {
        conn.release();
    }

    const outcome = await executeAutomaticEffectPlan(ext, effectPlan, {
        execFileAsync: options.execFileAsync,
    });
    const warnings = [...(effectPlan.warnings || []), ...outcome.warnings];
    if (outcome.warnings.length) {
        try {
            await reconcileAppliedEffectOwnership(pool, ext, effectPlan, outcome);
        } catch (error) {
            warnings.push(`Automation ownership update failed: ${error.message}`);
        }
    }
    const result = await readAgentStatus(pool, ext, { getPresence: options.getPresence });
    state = await getAutomationState(pool, ext);
    return {
        ...result,
        source: 'automation',
        unchanged,
        previous_status: previousStatus,
        updated_at: result.last_update || toIso(lastUpdate),
        expires_at: state && state.status_key === status ? state.expires_at : toIso(expiresAt),
        automation: state && state.status_key === status ? automationMetadata(state) : null,
        warnings,
    };
}

/**
 * Expire one automatic status and restore the status the agent owned before
 * the automation row was created. The current-status match is the ownership
 * check: a manual status change (or another activation) always wins.
 */
async function expireAutomaticAgentStatus(pool, extension, options = {}) {
    const ext = normalizeExtension(extension);
    if (!isValidExtension(ext)) return { skipped: 'invalid_extension' };

    await ensureAutomationStateSchema(pool);
    const policy = options.policy || await getDndPolicy(pool, ext);

    const conn = await pool.getConnection();
    let previousStatus = null;
    let restoredStatus = null;
    let releasePlan = { dnd_actions: [], queue_actions: [] };

    try {
        await conn.beginTransaction();

        const [rows] = await conn.query(
            `SELECT status, display_name, last_update
             FROM \`asterisk\`.\`synq_agent_status\`
             WHERE extension = ? LIMIT 1
             FOR UPDATE`,
            [ext],
        );
        const current = rows && rows[0] ? rows[0] : null;
        const currentStatus = current && current.status ? normalizeStatus(current.status) : 'available';

        const state = await getAutomationState(conn, ext, { forUpdate: true });
        if (!state) {
            await conn.rollback();
            return { skipped: 'no_state' };
        }
        if (options.expectedRuleId != null && Number(options.expectedRuleId) !== state.rule_id) {
            await conn.rollback();
            return { skipped: 'stale_state' };
        }
        if (options.expectedStatus && normalizeStatus(options.expectedStatus) !== state.status_key) {
            await conn.rollback();
            return { skipped: 'stale_state' };
        }
        if (options.expectedExpiresAt &&
            timeValue(options.expectedExpiresAt) !== timeValue(state.expires_at)) {
            await conn.rollback();
            return { skipped: 'stale_state' };
        }
        if (state.status_key !== currentStatus) {
            await deleteAutomationState(conn, ext);
            await conn.commit();
            return { skipped: 'status_changed' };
        }

        previousStatus = currentStatus;
        restoredStatus = state.previous_status || 'available';
        releasePlan = planAutomaticEffectRelease(restoredStatus, policy, state);
        const hasReleaseActions = releasePlan.dnd_actions.length > 0 || releasePlan.queue_actions.length > 0;

        if (restoredStatus !== currentStatus) {
            if (current && currentStatus) {
                await conn.query(
                    `INSERT INTO \`asterisk\`.\`synq_agent_status_log\`
                     (extension, status, start_time, end_time, duration_seconds)
                     VALUES (?, ?, ?, NOW(), GREATEST(0, TIMESTAMPDIFF(SECOND, ?, NOW())))`,
                    [ext, currentStatus, current.last_update || new Date(), current.last_update || new Date()],
                );
            }
            await conn.query(
                `INSERT INTO \`asterisk\`.\`synq_agent_status\`
                 (extension, display_name, status, last_update)
                 VALUES (?, ?, ?, NOW())
                 ON DUPLICATE KEY UPDATE status = VALUES(status),
                   display_name = VALUES(display_name), last_update = NOW()`,
                [ext, (current && current.display_name) || ext, restoredStatus],
            );
        }

        if (hasReleaseActions) {
            // Keep the ownership row until the external release succeeds so a
            // failed Asterisk write can be retried by the next sweep. The row
            // no longer owns the visible status (release_pending = 1).
            await conn.query(
                `UPDATE ${AUTOMATION_STATE_TABLE}
                 SET status_key = ?, previous_status = ?, release_pending = 1, expires_at = NOW()
                 WHERE extension = ?`,
                [restoredStatus, restoredStatus, ext],
            );
        } else {
            await deleteAutomationState(conn, ext);
        }
        await conn.commit();
    } catch (error) {
        await conn.rollback().catch(() => {});
        throw error;
    } finally {
        conn.release();
    }

    let warnings = [];
    if (releasePlan.dnd_actions.length > 0 || releasePlan.queue_actions.length > 0) {
        const pendingState = await getAutomationState(pool, ext);
        const outcome = await executeAutomaticEffectPlan(ext, releasePlan, {
            execFileAsync: options.execFileAsync,
        });
        warnings = outcome.warnings;
        if (pendingState) {
            if (warnings.length) {
                try {
                    await retainFailedReleaseOwnership(pool, ext, pendingState, releasePlan, outcome);
                } catch (error) {
                    warnings.push(`Automation release retry state failed: ${error.message}`);
                }
            } else {
                await deleteAutomationState(pool, ext);
            }
        }
    }

    const result = await readAgentStatus(pool, ext, { getPresence: options.getPresence });
    return {
        ...result,
        source: 'automation_expiry',
        unchanged: !previousStatus || previousStatus === restoredStatus,
        previous_status: previousStatus,
        restored_status: restoredStatus,
        expires_at: null,
        automation: null,
        warnings,
    };
}

async function getAgentStatusReport(pool, extension, startDate, endDate, options = {}) {
    const ext = normalizeExtension(extension);
    if (!isValidExtension(ext)) return null;

    // Transport metadata only: SIP endpoints stay SIP even when they carry
    // agent status history. supportsAgentStatus covers catalogue/report gating.
    const tech = await getExtensionTech(pool, ext);
    let isWebRTC = isPjsipTech(tech);
    if (!isWebRTC) {
        try {
            const [rows] = await pool.query(
                `SELECT 1 FROM \`asterisk\`.\`sip\` WHERE id = ? AND (
                    (keyword = 'webrtc' AND data = 'yes') OR 
                    (keyword = 'transport' AND data LIKE '%ws%')
                ) LIMIT 1`,
                [ext],
            );
            if (rows && rows.length > 0) isWebRTC = true;
        } catch (_) {}
    }
    const currentStatusRow = await getStatusRow(pool, ext);
    if (!isWebRTC && !supportsAgentStatus(tech) && !currentStatusRow) {
        return { isWebRTC: false, supportsAgentStatus: false, totals: [], history: [], currentStatus: null };
    }

    const group = await getExtensionGroup(pool, ext);
    const definitions = await listDefinitions(pool, group);
    const defMap = new Map();
    for (const d of definitions) {
        defMap.set(d.key, d);
    }

    const currentKey = currentStatusRow ? normalizeStatus(currentStatusRow.status) : 'available';
    const currentDef = defMap.get(currentKey) || fallbackDefinition(currentKey);
    const lastUpdateDate = currentStatusRow && currentStatusRow.last_update ? new Date(currentStatusRow.last_update) : null;
    const nowMs = Date.now();
    const elapsedSec = lastUpdateDate ? Math.max(0, Math.floor((nowMs - lastUpdateDate.getTime()) / 1000)) : 0;

    const currentStatus = {
        key: currentKey,
        label_en: currentDef.label_en || currentKey,
        label_ar: currentDef.label_ar || currentKey,
        color: currentDef.color || '#10b981',
        lastUpdate: toIso(lastUpdateDate),
        elapsedSeconds: elapsedSec,
    };

    let logs = [];
    try {
        const [rows] = await pool.query(
            `SELECT id, status, start_time, end_time, duration_seconds
             FROM \`asterisk\`.\`synq_agent_status_log\`
             WHERE extension = ?
               AND (
                 (start_time <= ? AND end_time >= ?) OR
                 (start_time BETWEEN ? AND ?)
               )
             ORDER BY start_time DESC
             LIMIT 150`,
            [ext, endDate, startDate, startDate, endDate],
        );
        logs = rows || [];
    } catch (_) {}

    const startRangeMs = new Date(startDate).getTime();
    const endRangeMs = new Date(endDate).getTime();
    const totalsMap = new Map();

    for (const d of definitions) {
        totalsMap.set(d.key, {
            key: d.key,
            label_en: d.label_en,
            label_ar: d.label_ar,
            color: d.color,
            seconds: 0,
            count: 0,
        });
    }

    const history = [];
    for (const log of logs) {
        const statusKey = normalizeStatus(log.status);
        const def = defMap.get(statusKey) || fallbackDefinition(statusKey);
        const logStartMs = new Date(log.start_time).getTime();
        const logEndMs = log.end_time ? new Date(log.end_time).getTime() : nowMs;

        const effectiveStartMs = Math.max(startRangeMs, logStartMs);
        const effectiveEndMs = Math.min(endRangeMs, logEndMs);
        const clippedDuration = effectiveEndMs > effectiveStartMs ? Math.round((effectiveEndMs - effectiveStartMs) / 1000) : 0;

        if (!totalsMap.has(statusKey)) {
            totalsMap.set(statusKey, {
                key: statusKey,
                label_en: def.label_en,
                label_ar: def.label_ar,
                color: def.color,
                seconds: 0,
                count: 0,
            });
        }

        const entry = totalsMap.get(statusKey);
        entry.seconds += clippedDuration;
        entry.count += 1;

        history.push({
            id: log.id,
            status: statusKey,
            label_en: def.label_en,
            label_ar: def.label_ar,
            color: def.color,
            startTime: toIso(log.start_time),
            endTime: toIso(log.end_time),
            durationSeconds: log.duration_seconds || clippedDuration,
        });
    }

    if (lastUpdateDate) {
        const activeStartMs = lastUpdateDate.getTime();
        const effectiveStartMs = Math.max(startRangeMs, activeStartMs);
        const effectiveEndMs = Math.min(endRangeMs, nowMs);
        if (effectiveEndMs > effectiveStartMs) {
            const ongoingSec = Math.round((effectiveEndMs - effectiveStartMs) / 1000);
            if (!totalsMap.has(currentKey)) {
                totalsMap.set(currentKey, {
                    key: currentKey,
                    label_en: currentDef.label_en,
                    label_ar: currentDef.label_ar,
                    color: currentDef.color,
                    seconds: 0,
                    count: 0,
                });
            }
            const entry = totalsMap.get(currentKey);
            entry.seconds += ongoingSec;
        }
    }

    let totalSec = 0;
    for (const item of totalsMap.values()) {
        totalSec += item.seconds;
    }

    const totals = Array.from(totalsMap.values())
        .map((t) => ({
            ...t,
            percentage: totalSec > 0 ? Math.round((t.seconds / totalSec) * 100) : 0,
        }))
        .filter((t) => t.seconds > 0 || t.key === 'available' || t.key === currentKey);

    return {
        isWebRTC,
        supportsAgentStatus: true,
        currentStatus,
        totalTrackedSeconds: totalSec,
        totals,
        history,
    };
}

module.exports = {
    AgentStatusError,
    STATIC_STATUSES,
    AUTOMATION_STATE_TABLE,
    normalizeExtension,
    normalizeStatus,
    isValidExtension,
    isStaticStatus,
    isPjsipTech,
    getExtensionTech,
    getExtensionGroup,
    getExtensionDisplayName,
    listDefinitions,
    resolveQueueInterfaces,
    resolveQueueMembership,
    interfaceExtension,
    readAgentStatus,
    setAgentStatus,
    getAgentStatusSnapshot,
    getAutomationState,
    ensureAutomationStateSchema,
    applyAutomaticAgentStatus,
    expireAutomaticAgentStatus,
    applyAsteriskStatus,
    getAgentStatusReport,
    ASTERISK_BIN,
};
