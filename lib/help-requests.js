'use strict';

/**
 * "Request help" from an agent to the Group Admins of their employee group.
 *
 * An agent's admins are the extensions flagged `is_group_admin` in the same
 * `employee_extras`.emp_group bucket (blank group = the ungrouped bucket, same
 * rule as the pickup-group sync in server.js), excluding the agent itself.
 * The admin list is snapshotted on the request for display, but every action
 * recomputes it so a removed admin cannot act on a stale request.
 *
 * The module owns persistence and the state machine; server.js injects the
 * PBX side (supervise/hijack) and the socket fan-out so this stays testable.
 */

const TABLE = '`asterisk`.`sokrat_help_requests`';
const MESSAGE_MAX = 300;
const ADMINS_MAX = 512;
const EXPIRY_MS = 30 * 60 * 1000;
const RATE_LIMIT = 5;
const RATE_WINDOW_MS = 60 * 1000;
const UNGROUPED_KEY = '__ungrouped__';

const HELP_ACTIONS = ['listen', 'whisper', 'barge', 'hijack', 'call', 'chat', 'dismiss'];
const SUPERVISE_MODES = ['listen', 'whisper', 'barge', 'hijack'];
/** Modes that put the admin on the agent's call, so the agent is warned. */
const JOIN_MODES = ['whisper', 'barge', 'hijack'];

const SELECT_REQUEST = `
    SELECT h.id, h.extension, h.message, h.admins, h.call_peer, h.call_since,
           h.status, h.handled_by, h.handled_action, h.created_at, h.closed_at,
           COALESCE(u.name, '') AS agent_name
      FROM ${TABLE} h
      LEFT JOIN \`asterisk\`.\`users\` u ON u.extension = h.extension`;

async function ensureSchema(pool) {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS ${TABLE} (
            id BIGINT AUTO_INCREMENT PRIMARY KEY,
            extension VARCHAR(20) NOT NULL,
            admins VARCHAR(512) DEFAULT NULL,
            message VARCHAR(300) NOT NULL,
            call_peer VARCHAR(40) DEFAULT NULL,
            call_since BIGINT DEFAULT NULL,
            status ENUM('open','handled','dismissed','cancelled','expired') NOT NULL DEFAULT 'open',
            handled_by VARCHAR(20) DEFAULT NULL,
            handled_action VARCHAR(16) DEFAULT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            closed_at TIMESTAMP NULL DEFAULT NULL,
            KEY idx_help_extension_status (extension, status)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
}

// --- pure helpers -----------------------------------------------------------

function isAdminRow(row) {
    const value = row && row.is_group_admin;
    return value === 1 || value === '1' || value === true || value === 'true';
}

/** Blank or missing group is the ungrouped bucket, compared trimmed+lowercase. */
function groupKey(empGroup) {
    const raw = empGroup == null ? '' : String(empGroup).trim();
    return raw ? raw.toLowerCase() : UNGROUPED_KEY;
}

function sortedByExtension(a, b) {
    return a.extension.localeCompare(b.extension, undefined, { numeric: true });
}

/**
 * Admins of `extension`: Group Admins of its group, never itself.
 * An extension with no directory row has no admins.
 */
function resolveAdmins(rows, extension) {
    const list = Array.isArray(rows) ? rows : [];
    const ext = String(extension || '').trim();
    if (!ext) return [];
    const self = list.find((row) => row && String(row.extension || '').trim() === ext);
    if (!self) return [];
    const key = groupKey(self.emp_group);
    const seen = new Set();
    const admins = [];
    for (const row of list) {
        if (!row) continue;
        const candidate = String(row.extension || '').trim();
        if (!candidate || candidate === ext || seen.has(candidate)) continue;
        if (!isAdminRow(row) || groupKey(row.emp_group) !== key) continue;
        seen.add(candidate);
        admins.push({ extension: candidate, name: row.name ? String(row.name) : '' });
    }
    return admins.sort(sortedByExtension);
}

/** True when the caller is a Group Admin whose group has other members. */
function isGroupAdminOfGroupWithOthers(rows, extension) {
    const list = Array.isArray(rows) ? rows : [];
    const ext = String(extension || '').trim();
    if (!ext) return false;
    const self = list.find((row) => row && String(row.extension || '').trim() === ext);
    if (!self || !isAdminRow(self)) return false;
    const key = groupKey(self.emp_group);
    return list.some((row) => row && String(row.extension || '').trim() !== ext && groupKey(row.emp_group) === key);
}

function validateMessage(value) {
    const message = String(value == null ? '' : value).trim();
    if (!message) {
        return { ok: false, code: 'invalid_message', error: 'message is required.' };
    }
    if (message.length > MESSAGE_MAX) {
        return { ok: false, code: 'invalid_message', error: `message must be ${MESSAGE_MAX} characters or fewer.` };
    }
    return { ok: true, message };
}

function normalizeAction(value) {
    const action = String(value == null ? '' : value).trim().toLowerCase();
    return HELP_ACTIONS.includes(action) ? action : null;
}

function normalizeMode(value) {
    const mode = String(value == null ? '' : value).trim().toLowerCase();
    return SUPERVISE_MODES.includes(mode) ? mode : null;
}

function toMs(value) {
    if (value == null) return null;
    if (typeof value === 'number') return value;
    if (value instanceof Date) return value.getTime();
    const parsed = Date.parse(String(value));
    return Number.isFinite(parsed) ? parsed : null;
}

function serializeRequest(row) {
    if (!row) return null;
    const since = row.call_since == null ? null : Number(row.call_since);
    const peer = row.call_peer == null || row.call_peer === '' ? null : String(row.call_peer);
    return {
        id: Number(row.id),
        extension: String(row.extension || ''),
        agent_name: row.agent_name ? String(row.agent_name) : '',
        message: String(row.message || ''),
        admins: String(row.admins || '').split(',').map((ext) => ext.trim()).filter(Boolean),
        status: String(row.status || 'open'),
        handled_by: row.handled_by ? String(row.handled_by) : null,
        handled_action: row.handled_action ? String(row.handled_action) : null,
        call: peer || since ? { peer, since } : null,
        created_at: toMs(row.created_at)
    };
}

// --- rate limit -------------------------------------------------------------

const rateBuckets = new Map();

function rateLimited(key, nowMs = Date.now()) {
    const now = Number(nowMs);
    const bucket = (rateBuckets.get(key) || []).filter((ts) => now - ts < RATE_WINDOW_MS);
    bucket.push(now);
    rateBuckets.set(key, bucket);
    return bucket.length > RATE_LIMIT;
}

function resetRateLimits() {
    rateBuckets.clear();
}

// --- persistence ------------------------------------------------------------

async function loadDirectory(pool) {
    const [rows] = await pool.query(`
        SELECT u.extension, u.name, ee.emp_group, ee.is_group_admin
          FROM \`asterisk\`.\`users\` u
          LEFT JOIN \`asterisk\`.\`employee_extras\` ee ON u.extension = ee.extension
    `);
    return rows || [];
}

async function getRequestRow(pool, id) {
    const [rows] = await pool.query(`${SELECT_REQUEST} WHERE h.id = ? LIMIT 1`, [Number(id)]);
    return rows && rows[0] ? rows[0] : null;
}

async function findOpenByExtension(pool, extension) {
    const [rows] = await pool.query(
        `${SELECT_REQUEST} WHERE h.status = 'open' AND h.extension = ? ORDER BY h.id DESC LIMIT 1`,
        [String(extension || '').trim()]
    );
    return rows && rows[0] ? rows[0] : null;
}

async function listOpenRows(pool) {
    const [rows] = await pool.query(`${SELECT_REQUEST} WHERE h.status = 'open' ORDER BY h.id ASC LIMIT 500`);
    return rows || [];
}

async function insertRequest(pool, { extension, admins, message, call }) {
    const adminList = (admins || []).map((admin) => String(admin.extension)).join(',').slice(0, ADMINS_MAX);
    const [result] = await pool.query(
        `INSERT INTO ${TABLE} (extension, admins, message, call_peer, call_since) VALUES (?, ?, ?, ?, ?)`,
        [
            String(extension || '').slice(0, 20),
            adminList,
            message,
            call && call.peer ? String(call.peer).slice(0, 40) : null,
            call && call.since ? Number(call.since) : null
        ]
    );
    return result ? result.insertId : null;
}

/** First write wins: only an open row is closed, so a second admin is told so. */
async function closeOpenRequest(pool, id, { status, handledBy = null, handledAction = null }) {
    const [result] = await pool.query(
        `UPDATE ${TABLE}
            SET status = ?, handled_by = ?, handled_action = ?, closed_at = NOW()
          WHERE id = ? AND status = 'open'`,
        [status, handledBy, handledAction, Number(id)]
    );
    return Boolean(result && Number(result.affectedRows) > 0);
}

async function expireStale(pool, cutoff) {
    const [idRows] = await pool.query(
        `SELECT h.id FROM ${TABLE} h
          WHERE h.status = 'open' AND h.created_at < ?
          ORDER BY h.id ASC LIMIT 500`,
        [cutoff]
    );
    const ids = (idRows || []).map((row) => Number(row.id)).filter((id) => Number.isInteger(id) && id > 0);
    if (!ids.length) return [];
    await pool.query(`UPDATE ${TABLE} SET status = 'expired', closed_at = NOW() WHERE status = 'open' AND id IN (?)`, [ids]);
    const [rows] = await pool.query(`${SELECT_REQUEST} WHERE h.id IN (?) ORDER BY h.id ASC`, [ids]);
    return (rows || []).map(serializeRequest).filter(Boolean);
}

// --- service ----------------------------------------------------------------

/**
 * @param {object} deps
 * @param {object} deps.pool                     MySQL pool for the asterisk DB
 * @param {(ext: string) => ({peer: string|null, since: number|null}|null)} [deps.getActiveCall]
 * @param {(params: {supervisorExt: string, targetExt: string, mode: string}) => Promise<void>} [deps.supervise]
 * @param {() => number} [deps.now]
 * @param {(request: object) => any} [deps.onCreated]
 * @param {(request: object) => any} [deps.onUpdated]
 * @param {(payload: {admin: string, admin_name: string, mode: string, agent: string, request: object|null}) => any} [deps.onJoined]
 */
function createHelpService(deps = {}) {
    const {
        pool,
        getActiveCall = () => null,
        supervise = async () => {},
        now = () => Date.now(),
        onCreated = null,
        onUpdated = null,
        onJoined = null
    } = deps;
    if (!pool) throw new Error('createHelpService requires a pool');

    const fire = (handler, payload) => {
        if (!handler) return Promise.resolve();
        return Promise.resolve().then(() => handler(payload)).catch((err) => {
            console.error('[help-requests] notify:', err && err.message ? err.message : err);
        });
    };

    async function config(extension) {
        const ext = String(extension || '').trim();
        const rows = await loadDirectory(pool);
        const admins = resolveAdmins(rows, ext);
        return {
            enabled: admins.length > 0,
            admins,
            is_admin: isGroupAdminOfGroupWithOthers(rows, ext),
            open_request: serializeRequest(await findOpenByExtension(pool, ext))
        };
    }

    async function create(extension, rawMessage) {
        const ext = String(extension || '').trim();
        const checked = validateMessage(rawMessage);
        if (!checked.ok) return { ok: false, status: 400, code: checked.code, error: checked.error };
        if (rateLimited(`help:${ext}`, now())) {
            return { ok: false, status: 429, code: 'help_rate_limited', error: 'Too many help requests. Try again in a minute.' };
        }
        const existing = serializeRequest(await findOpenByExtension(pool, ext));
        if (existing) {
            return {
                ok: false,
                status: 409,
                code: 'help_already_open',
                error: 'You already have an open help request.',
                request: existing
            };
        }
        const admins = resolveAdmins(await loadDirectory(pool), ext);
        if (!admins.length) {
            return { ok: false, status: 403, code: 'help_no_admin', error: 'No Group Admin is available for your group.' };
        }
        const id = await insertRequest(pool, {
            extension: ext,
            admins,
            message: checked.message,
            call: getActiveCall(ext) || null
        });
        const request = serializeRequest(await getRequestRow(pool, id));
        if (request) await fire(onCreated, request);
        return { ok: true, status: 201, request };
    }

    async function cancel(extension, rawId) {
        const ext = String(extension || '').trim();
        const id = Number(rawId);
        if (!Number.isInteger(id) || id <= 0) {
            return { ok: false, status: 400, code: 'invalid_id', error: 'Invalid help request.' };
        }
        const row = await getRequestRow(pool, id);
        if (!row) return { ok: false, status: 404, code: 'not_found', error: 'Help request not found.' };
        if (String(row.extension || '').trim() !== ext) {
            return { ok: false, status: 403, code: 'not_owner', error: 'That help request belongs to another extension.' };
        }
        if (row.status !== 'open') {
            return { ok: true, request: serializeRequest(row), already_handled: true };
        }
        await closeOpenRequest(pool, id, { status: 'cancelled', handledBy: ext, handledAction: 'cancel' });
        const request = serializeRequest(await getRequestRow(pool, id));
        if (request) await fire(onUpdated, request);
        return { ok: true, request, already_handled: false };
    }

    async function act(extension, rawId, rawAction) {
        const ext = String(extension || '').trim();
        const action = normalizeAction(rawAction);
        if (!action) {
            return { ok: false, status: 400, code: 'invalid_action', error: 'action must be one of listen, whisper, barge, hijack, call, chat, dismiss.' };
        }
        const id = Number(rawId);
        if (!Number.isInteger(id) || id <= 0) {
            return { ok: false, status: 400, code: 'invalid_id', error: 'Invalid help request.' };
        }
        const row = await getRequestRow(pool, id);
        if (!row) return { ok: false, status: 404, code: 'not_found', error: 'Help request not found.' };

        const target = String(row.extension || '').trim();
        const admin = resolveAdmins(await loadDirectory(pool), target).find((entry) => entry.extension === ext);
        if (!admin) {
            return { ok: false, status: 403, code: 'not_group_admin', error: 'You are not a Group Admin for this agent.' };
        }

        if (SUPERVISE_MODES.includes(action)) {
            await supervise({ supervisorExt: ext, targetExt: target, mode: action });
            if (JOIN_MODES.includes(action)) {
                await fire(onJoined, {
                    admin: ext,
                    admin_name: admin.name,
                    mode: action,
                    agent: target,
                    request: serializeRequest(row)
                });
            }
        }

        let alreadyHandled = true;
        if (row.status === 'open') {
            alreadyHandled = !(await closeOpenRequest(pool, id, {
                status: action === 'dismiss' ? 'dismissed' : 'handled',
                handledBy: ext,
                handledAction: action
            }));
        }
        const request = serializeRequest(await getRequestRow(pool, id));
        if (!alreadyHandled && request) await fire(onUpdated, request);
        return { ok: true, request, already_handled: alreadyHandled };
    }

    async function superviseExtension(extension, rawTarget, rawMode) {
        const ext = String(extension || '').trim();
        const target = String(rawTarget || '').trim();
        const mode = normalizeMode(rawMode);
        if (!mode) {
            return { ok: false, status: 400, code: 'invalid_mode', error: 'mode must be one of listen, whisper, barge, hijack.' };
        }
        if (!/^\d{2,10}$/.test(target)) {
            return { ok: false, status: 400, code: 'invalid_target', error: 'target must be an extension number.' };
        }
        const admin = resolveAdmins(await loadDirectory(pool), target).find((entry) => entry.extension === ext);
        if (!admin) {
            return { ok: false, status: 403, code: 'not_group_admin', error: 'You are not a Group Admin for this extension.' };
        }
        await supervise({ supervisorExt: ext, targetExt: target, mode });
        if (JOIN_MODES.includes(mode)) {
            await fire(onJoined, { admin: ext, admin_name: admin.name, mode, agent: target, request: null });
        }
        return { ok: true, mode, target };
    }

    async function inbox(extension) {
        const ext = String(extension || '').trim();
        return (await listOpenRows(pool))
            .map(serializeRequest)
            .filter((request) => request && request.status === 'open' && request.admins.includes(ext));
    }

    /** `scopedExtensions` null/empty = unrestricted (super admin). */
    /** `scopedExtensions` null = super admin (all); an array (even empty) limits. */
    async function dashboardList(scopedExtensions) {
        if (Array.isArray(scopedExtensions) && !scopedExtensions.length) return [];
        const scoped = Array.isArray(scopedExtensions)
            ? new Set(scopedExtensions.map((ext) => String(ext).trim()).filter(Boolean))
            : null;
        return (await listOpenRows(pool))
            .map(serializeRequest)
            .filter((request) => request && request.status === 'open' && (!scoped || request.admins.some((ext) => scoped.has(ext))));
    }

    /**
     * Record a dashboard action. Supervision is done by the dashboard's own
     * call popup; here we only close the request.
     * `options.extensions` null = super admin (then `options.label` is used).
     */
    async function dashboardClose(rawId, rawAction, options = {}) {
        const action = normalizeAction(rawAction);
        if (!action) {
            return { ok: false, status: 400, code: 'invalid_action', error: 'action must be one of listen, whisper, barge, hijack, call, chat, dismiss.' };
        }
        const id = Number(rawId);
        if (!Number.isInteger(id) || id <= 0) {
            return { ok: false, status: 400, code: 'invalid_id', error: 'Invalid help request.' };
        }
        const row = await getRequestRow(pool, id);
        if (!row) return { ok: false, status: 404, code: 'not_found', error: 'Help request not found.' };

        const target = String(row.extension || '').trim();
        const admins = resolveAdmins(await loadDirectory(pool), target);
        const scoped = Array.isArray(options.extensions) && options.extensions.length
            ? options.extensions.map((ext) => String(ext).trim())
            : null;
        let actor = scoped ? admins.find((admin) => scoped.includes(admin.extension)) : null;
        if (!actor) {
            if (!scoped && options.label) actor = { extension: String(options.label), name: '' };
            else return { ok: false, status: 403, code: 'not_group_admin', error: 'You are not a Group Admin for this agent.' };
        }

        if (row.status !== 'open') {
            return { ok: true, request: serializeRequest(row), already_handled: true };
        }
        const handledBy = actor.extension.slice(0, 20);
        const changed = await closeOpenRequest(pool, id, {
            status: action === 'dismiss' ? 'dismissed' : 'handled',
            handledBy,
            handledAction: action
        });
        const request = serializeRequest(await getRequestRow(pool, id));
        if (changed && request) await fire(onUpdated, request);
        return { ok: true, request, already_handled: !changed };
    }

    async function sweep() {
        const expired = await expireStale(pool, new Date(Number(now()) - EXPIRY_MS));
        for (const request of expired) await fire(onUpdated, request);
        return expired;
    }

    return { config, create, cancel, act, superviseExtension, inbox, dashboardList, dashboardClose, sweep };
}

module.exports = {
    TABLE,
    HELP_ACTIONS,
    SUPERVISE_MODES,
    JOIN_MODES,
    MESSAGE_MAX,
    EXPIRY_MS,
    RATE_LIMIT,
    UNGROUPED_KEY,
    ensureSchema,
    groupKey,
    isAdminRow,
    resolveAdmins,
    isGroupAdminOfGroupWithOthers,
    validateMessage,
    normalizeAction,
    normalizeMode,
    serializeRequest,
    rateLimited,
    resetRateLimits,
    loadDirectory,
    expireStale,
    createHelpService
};
