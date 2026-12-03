'use strict';

/**
 * Persistent, append-only operational audit trail for authenticated dashboard
 * actions.
 *
 * Design rules:
 *  - Only authenticated principals are recorded (session, API key, signed
 *    federation peer, embed ticket, or a signed extension that authenticates
 *    later in the route chain).
 *  - The route template is stored, never the raw request URL.
 *  - Submitted payloads are allowlisted/redacted, bounded, and never stored as
 *    arbitrary nested blobs. Passwords, tokens, headers, session IDs,
 *    recordings, messages, and URLs are never persisted.
 *  - Response bodies are inspected ephemeral-only for known outcome flags and
 *    are never retained.
 *  - Audit failures are warnings. They never fail the business request.
 */

const TABLE_NAME = 'sokrat_user_action_audit';
const TABLE_REF = `\`${TABLE_NAME}\``;

const CREATE_TABLE_SQL = `
    CREATE TABLE IF NOT EXISTS \`${TABLE_NAME}\` (
        \`id\` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        \`created_at\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        \`actor\` VARCHAR(191) NOT NULL,
        \`actor_id\` VARCHAR(191) DEFAULT NULL,
        \`actor_type\` VARCHAR(32) NOT NULL,
        \`method\` VARCHAR(10) NOT NULL,
        \`route\` VARCHAR(255) NOT NULL,
        \`target\` MEDIUMTEXT DEFAULT NULL,
        \`category\` VARCHAR(64) NOT NULL DEFAULT 'application',
        \`status\` SMALLINT UNSIGNED NOT NULL,
        \`outcome\` VARCHAR(16) NOT NULL,
        \`duration_ms\` INT UNSIGNED NOT NULL DEFAULT 0,
        \`changes\` MEDIUMTEXT DEFAULT NULL,
        PRIMARY KEY (\`id\`),
        KEY \`idx_uaa_created_id\` (\`created_at\`, \`id\`),
        KEY \`idx_uaa_actor\` (\`actor\`, \`created_at\`),
        KEY \`idx_uaa_actor_id\` (\`actor_id\`),
        KEY \`idx_uaa_method\` (\`method\`),
        KEY \`idx_uaa_route\` (\`route\`(191)),
        KEY \`idx_uaa_category\` (\`category\`),
        KEY \`idx_uaa_outcome\` (\`outcome\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
`;

const AUDITED_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const FILTER_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
const MAX_LIMIT = 200;
const DEFAULT_LIMIT = 50;
const MAX_STRING = 200;
const MAX_KEY = 80;
const MAX_BODY_KEYS = 40;
const MAX_PARAM_KEYS = 24;
const MAX_ARRAY_ITEMS = 20;

// Public credential flows are never operational actions. Login credentials
// must not enter the audit trail even when a session already exists.
const SKIP_PATHS = new Set([
    '/login',
    '/forgot-password',
    '/reset-password',
    '/api/auth/login',
    '/api/auth/forgot-password',
    '/api/auth/reset-password'
]);

const SAFE_KEY_EXACT = new Set([
    'id', 'name', 'title', 'label', 'description', 'note', 'notes', 'comment', 'comments',
    'extension', 'number', 'phone', 'mobile', 'fax', 'group', 'groupId', 'role', 'status',
    'enabled', 'disabled', 'active', 'mode', 'type', 'category', 'value', 'option', 'options',
    'language', 'lang', 'theme', 'limit', 'perPage', 'page', 'offset', 'sort', 'order',
    'timeout', 'port', 'protocol', 'host', 'hostname', 'countryCode', 'prefix', 'suffix',
    'format', 'codec', 'priority', 'weight', 'retention', 'retentionDays', 'max', 'min',
    'size', 'duration', 'interval', 'schedule', 'timezone', 'destination', 'context', 'strategy',
    'ringtime', 'grptime', 'recording', 'voicemail', 'email', 'username', 'address', 'city',
    'company', 'department', 'position', 'website', 'masked', 'maskPhoneNumbers', 'campaign',
    'trunk', 'trunkId', 'route', 'routes', 'code', 'retries', 'delay', 'attempts', 'count',
    'volume', 'gain', 'channel', 'channelId', 'moh', 'announcement', 'sound', 'audio', 'video',
    'quality', 'resolution', 'bitrate', 'frameRate', 'maxChannels', 'maxMessages', 'maxDurationSec',
    'autoPurgeEnabled', 'checkIntervalSec', 'autoRestart', 'monitoredServices', 'emailRecipients',
    'telegramEnabled', 'emailEnabled', 'telegramChatId', 'tenantId', 'userId', 'groupId',
    'lead', 'disposition', 'callback', 'cooldown', 'start', 'end', 'day', 'days', 'time', 'date',
    'scope', 'direction', 'node', 'site', 'cluster', 'panel', 'target', 'action',
    // Common PBX / Issabel configuration fields.
    'grpnum', 'grplist', 'grppre', 'postdest', 'ringing', 'cwignore', 'cfignore', 'cpickup',
    'needsconf', 'alertinfo', 'remotealertId', 'toolateId', 'annmsgId', 'outcid', 'keepcid',
    'maxchans', 'failscript', 'dialoutprefix', 'usercontext', 'fromuser', 'fromdomain',
    'sendrpid', 'trustrpid', 'dtmfmode', 'disallow', 'allow', 'members', 'extensions',
    'selection', 'ivr_ret', 'seq', 'routeId', 'trunkid', 'timegroupid', 'displayname',
    'truegoto', 'falsegoto', 'directdial', 'timeout_time', 'timeout_loops', 'timeout_retry_recording',
    'timeout_destination', 'invalid_loops', 'invalid_retry_recording', 'invalid_destination',
    'tech', 'peername', 'insecure', 'qualify', 'nat', 'trunk_name'
]);

const SAFE_KEY_SEGMENTS = new Set([
    'name', 'title', 'label', 'description', 'note', 'notes', 'comment', 'comments',
    'extension', 'number', 'phone', 'mobile', 'group', 'role', 'status', 'enabled', 'disabled',
    'active', 'mode', 'type', 'category', 'value', 'option', 'options', 'language', 'lang',
    'theme', 'limit', 'perpage', 'pagesize', 'offset', 'sort', 'order', 'timeout', 'port',
    'protocol', 'host', 'hostname', 'country', 'code', 'prefix', 'suffix', 'format', 'codec',
    'priority', 'weight', 'retention', 'retentiondays', 'max', 'min', 'size', 'duration',
    'interval', 'schedule', 'timezone', 'destination', 'context', 'strategy', 'ringtime',
    'grptime', 'recording', 'voicemail', 'email', 'username', 'id', 'retries', 'delay',
    'attempts', 'count', 'volume', 'gain', 'channel', 'trunk', 'route', 'routes', 'moh',
    'announcement', 'sound', 'audio', 'video', 'quality', 'resolution', 'bitrate', 'framerate',
    'company', 'department', 'position', 'address', 'city', 'website', 'masked', 'campaign',
    'lead', 'disposition', 'callback', 'cooldown', 'start', 'end', 'day', 'days', 'time', 'date',
    'scope', 'direction', 'node', 'site', 'cluster', 'panel', 'target', 'action',
    'sec', 'seconds', 'ms', 'milliseconds', 'messages', 'services', 'recipients', 'restart',
    'purge', 'purged', 'bytes', 'page', 'by', 'grpnum', 'grplist', 'grppre', 'postdest',
    'ringing', 'cwignore', 'cfignore', 'cpickup', 'needsconf', 'alertinfo', 'outcid', 'keepcid',
    'maxchans', 'failscript', 'dialoutprefix', 'usercontext', 'fromuser', 'fromdomain',
    'sendrpid', 'trustrpid', 'dtmfmode', 'allow', 'disallow', 'members', 'extensions',
    'selection', 'seq', 'trunkid', 'timegroupid', 'displayname', 'truegoto', 'falsegoto',
    'directdial', 'loops', 'tech', 'peername', 'insecure', 'qualify', 'nat'
]);

const SENSITIVE_SEGMENTS = new Set([
    'password', 'passwd', 'pass', 'secret', 'secrets', 'token', 'tokens', 'key', 'apikey',
    'authorization', 'auth', 'cookie', 'cookies', 'session', 'sid', 'csrf', 'xsrf', 'otp',
    'pin', 'credential', 'credentials', 'private', 'signature', 'salt', 'hash', 'recording',
    'recordings', 'message', 'messages', 'sms', 'content', 'body', 'payload', 'attachment',
    'attachments', 'file', 'files', 'blob', 'raw', 'url', 'uri', 'endpoint', 'dsn', 'card',
    'cvv', 'ssn', 'bearer', 'webhook'
]);

const ensuredPools = new WeakSet();
const OMIT = Symbol('omit');
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

function assertPool(pool) {
    const usable = pool && (typeof pool.execute === 'function' || typeof pool.query === 'function');
    if (!usable) {
        throw new TypeError('user-action-audit requires a mysql2 pool/connection');
    }
}

async function runSql(pool, sql, params = []) {
    if (typeof pool.execute === 'function') return pool.execute(sql, params);
    return pool.query(sql, params);
}

/**
 * Create the audit table in the pool's default schema. Safe to call repeatedly.
 * @param {object} pool mysql2 pool or connection
 */
async function ensureUserActionAudit(pool) {
    assertPool(pool);
    if (ensuredPools.has(pool)) return;
    await runSql(pool, CREATE_TABLE_SQL, []);
    ensuredPools.add(pool);
}

function cleanString(value, maxLength = MAX_STRING) {
    let str = String(value);
    str = str.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    if (str.length > maxLength) {
        str = maxLength > 3 ? `${str.slice(0, maxLength - 3)}...` : str.slice(0, maxLength);
    }
    return str;
}

function normalizeKeySegments(key) {
    return String(key)
        .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(Boolean);
}

function isSensitiveKey(key) {
    const normalized = normalizeKeySegments(key).join('_');
    const segments = normalizeKeySegments(key);
    if (!segments.length) return true;

    // Counters such as max_messages are configuration values, not message
    // contents. Never let the prefix un-redact a credential-ish word though.
    const configPrefix = /^(max|min|limit|retention|total|count)_/i.test(normalized);
    const hardSecret = segments.some((segment) => (
        segment === 'password' || segment === 'passwd' || segment === 'secret' ||
        segment === 'token' || segment === 'credential' || segment === 'credentials' ||
        segment === 'authorization' || segment === 'cookie' || segment === 'session' ||
        segment === 'csrf' || segment === 'xsrf' || segment === 'otp' || segment === 'pin' ||
        segment === 'signature' || segment === 'salt' || segment === 'hash' || segment === 'cvv' ||
        segment === 'ssn' || segment === 'key' || segment === 'apikey'
    ));
    if (hardSecret) return true;
    if (configPrefix) return false;
    return segments.some((segment) => SENSITIVE_SEGMENTS.has(segment));
}

function isSafeChangeKey(key) {
    if (!key || key.length > MAX_KEY || isSensitiveKey(key)) return false;
    if (SAFE_KEY_EXACT.has(key)) return true;
    const segments = normalizeKeySegments(key);
    if (!segments.length) return false;
    return SAFE_KEY_SEGMENTS.has(segments[segments.length - 1]);
}

function sanitizePrimitive(value) {
    if (typeof value === 'string') {
        const str = cleanString(value);
        // URLs can carry credentials, API tokens, or signed query strings.
        if (/^[a-z][a-z0-9+.-]*:\/\//i.test(str) || str.startsWith('//')) return '[redacted]';
        return str;
    }
    if (typeof value === 'number') return Number.isFinite(value) ? value : OMIT;
    if (typeof value === 'boolean') return value;
    if (value === null) return null;
    return OMIT;
}

function sanitizeValue(key, value) {
    if (isSensitiveKey(key)) return '[redacted]';
    if (Array.isArray(value)) {
        const result = [];
        for (const item of value.slice(0, MAX_ARRAY_ITEMS)) {
            const safe = sanitizePrimitive(item);
            if (safe === OMIT) return OMIT; // no nested objects/arbitrary blobs
            result.push(safe);
        }
        return result;
    }
    return sanitizePrimitive(value);
}

function sanitizeTarget(params) {
    if (!params || typeof params !== 'object' || Array.isArray(params)) return null;
    const target = {};
    let count = 0;
    for (const key of Object.keys(params)) {
        if (count >= MAX_PARAM_KEYS) break;
        if (typeof key !== 'string' || !key || key.length > MAX_KEY || FORBIDDEN_KEYS.has(key)) continue;
        const safe = sanitizeValue(key, params[key]);
        if (safe === OMIT) continue;
        target[key] = safe;
        count += 1;
    }
    return count > 0 ? target : null;
}

function sanitizeSubmitted(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body) || Buffer.isBuffer(body)) return null;
    const changes = {};
    let count = 0;
    for (const key of Object.keys(body)) {
        if (count >= MAX_BODY_KEYS) break;
        if (typeof key !== 'string' || !key || key.length > MAX_KEY || FORBIDDEN_KEYS.has(key)) continue;
        if (isSensitiveKey(key)) {
            changes[key] = '[redacted]';
            count += 1;
            continue;
        }
        if (!isSafeChangeKey(key)) continue;
        const safe = sanitizeValue(key, body[key]);
        if (safe === OMIT) continue;
        changes[key] = safe;
        count += 1;
    }
    return count > 0 ? changes : null;
}

// Snapshot projections come from the host-provided snapshot agent and are
// expected to be fixed allowlists. Keep primitive values, redact sensitive
// keys, and drop anything nested so a bad projection cannot become a blob.
function sanitizeProjectedValues(values) {
    if (!values || typeof values !== 'object' || Array.isArray(values)) return null;
    const result = {};
    let count = 0;
    for (const key of Object.keys(values)) {
        if (count >= MAX_BODY_KEYS) break;
        if (typeof key !== 'string' || !key || key.length > MAX_KEY || FORBIDDEN_KEYS.has(key)) continue;
        const safe = sanitizeValue(key, values[key]);
        if (safe === OMIT) continue;
        result[key] = safe;
        count += 1;
    }
    return result;
}

function valuesEqual(a, b) {
    if (Array.isArray(a) && Array.isArray(b)) {
        return a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
    }
    return Object.is(a, b);
}

function buildObservedDiff(beforeRaw, afterRaw) {
    const before = sanitizeProjectedValues(beforeRaw);
    if (!before) return null;

    // A deleted/absent row after the response has no comparable after-state.
    // Keep the observed before values and an explicit null after value.
    if (afterRaw == null) {
        return Object.keys(before).length > 0 ? { before, after: null } : null;
    }

    const after = sanitizeProjectedValues(afterRaw);
    if (!after) return null;

    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    const changedBefore = {};
    const changedAfter = {};
    let changed = 0;

    for (const key of keys) {
        if (changed >= MAX_BODY_KEYS) break;
        const oldValue = Object.prototype.hasOwnProperty.call(before, key) ? before[key] : null;
        const newValue = Object.prototype.hasOwnProperty.call(after, key) ? after[key] : null;
        if (valuesEqual(oldValue, newValue)) continue;
        changedBefore[key] = oldValue;
        changedAfter[key] = newValue;
        changed += 1;
    }

    if (!changed) return null;
    // These values are observed after the response. They are not an atomic
    // transaction diff and must not be presented as one.
    return { before: changedBefore, after: changedAfter };
}

function normalizeSnapshot(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (!raw.values || typeof raw.values !== 'object' || Array.isArray(raw.values)) return null;
    return {
        values: raw.values,
        readAfter: typeof raw.readAfter === 'function' ? raw.readAfter : null
    };
}

function resolveActor(req) {
    if (!req || typeof req !== 'object') return null;
    try {
        if (req.isApiKeyAuthenticated && req.apiKey) {
            const key = req.apiKey;
            const actor = key.name
                ? cleanString(key.name, 191)
                : cleanString(key.key_prefix || (key.id != null ? `API key ${key.id}` : 'API key'), 191);
            return {
                actor,
                actorId: key.id != null ? String(key.id) : (key.key_prefix ? cleanString(key.key_prefix, 191) : null),
                actorType: 'api_key'
            };
        }
        if (req.isFederationAuthenticated) {
            const peer = req.federationPeer && typeof req.federationPeer === 'object' ? req.federationPeer : null;
            const site = req.federationSiteCode || (peer && peer.site_code) || null;
            const actor = site || (peer && (peer.node_name || peer.name)) || 'federation';
            return {
                actor: cleanString(actor, 191),
                actorId: peer && peer.id != null ? String(peer.id) : (site ? cleanString(site, 191) : null),
                actorType: 'federation'
            };
        }
        if (req.session && req.session.userId != null) {
            const actor = req.session.username || `session:${req.session.userId}`;
            return {
                actor: cleanString(actor, 191),
                actorId: String(req.session.userId),
                actorType: 'session'
            };
        }
        if (req.isEmbedAuthenticated && req.embedSession) {
            const embed = req.embedSession;
            const actor = embed.crm_user_name || embed.crm_user_id || 'crm_embed';
            return {
                actor: cleanString(actor, 191),
                actorId: embed.crm_user_id != null ? cleanString(embed.crm_user_id, 191) : null,
                actorType: 'crm_embed'
            };
        }
        // Public extension routes verify their signature inside the route.
        // req.sokratExtension is set only by lib/extension-auth.js.
        if (req.sokratExtension) {
            const extension = cleanString(req.sokratExtension, 191);
            return { actor: extension, actorId: extension, actorType: 'extension' };
        }
    } catch (_) {
        return null;
    }
    return null;
}

function routeTemplate(req) {
    if (!req || !req.route || typeof req.route !== 'object') return null;
    let path = req.route.path;
    if (Array.isArray(path)) path = path[0];
    if (typeof path !== 'string' || !path) return null;
    const base = typeof req.baseUrl === 'string' ? req.baseUrl : '';
    let full = `${base}${path}`.replace(/\/+/g, '/');
    if (!full.startsWith('/')) full = `/${full}`;
    if (full.length > 255) full = full.slice(0, 255);
    return full;
}

function deriveCategory(route) {
    const value = String(route || '');
    const rules = [
        [/^\/api\/config\/federation|^\/api\/federation/, 'federation'],
        [/^\/api\/admin\/api-keys|^\/api-keys/, 'api_keys'],
        [/^\/api\/config\/dongle|^\/api\/gsm-dongles|^\/gsm-dongles|^\/api\/config\/modem/, 'dongles'],
        [/^\/api\/config\/extension|^\/api\/extension-policy|^\/api\/extension-policies|^\/api\/ext-overview|^\/api\/ext-stats|^\/api\/extension/, 'extensions'],
        [/^\/api\/config\/recording|^\/api\/recordings|^\/api\/transcripts|^\/api\/voicemail|^\/vm-/, 'recordings'],
        [/^\/api\/config\/ringgroup|^\/api\/config\/queue|^\/api\/config\/ivr|^\/api\/config\/time|^\/api\/config\/announcement|^\/api\/config\/moh|^\/api\/config\/trunk|^\/api\/config\/route|^\/api\/config\/audio/, 'pbx_config'],
        [/^\/api\/config/, 'configuration'],
        [/^\/api\/settings/, 'settings'],
        [/^\/api\/user/, 'preferences'],
        [/^\/api\/contacts|^\/contacts/, 'contacts'],
        [/^\/api\/calls|^\/api\/cdr|^\/cdr/, 'calls'],
        [/^\/api\/dialer/, 'dialer'],
        [/^\/api\/chat/, 'chat'],
        [/^\/api\/system|^\/api\/network/, 'system'],
        [/^\/api\/telephony|^\/api\/supervisor|^\/supervise/, 'telephony'],
        [/^\/api\/employee/, 'employees'],
        [/^\/api\/tenants|^\/tenants/, 'tenants'],
        [/^\/customers/, 'customers'],
        [/^\/groups/, 'groups'],
        [/^\/users/, 'users'],
        [/^\/api\/integrations|^\/integrations/, 'integrations'],
        [/^\/api\/vpn|^\/vpn/, 'network'],
        [/^\/api\/laya/, 'laya'],
        [/^\/api\/blacklist/, 'blacklist']
    ];
    for (const [pattern, category] of rules) {
        if (pattern.test(value)) return category;
    }
    return 'application';
}

function inspectOutcomeBody(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
    if (body.success === false || body.ok === false) return 'failed';
    if (body.error && body.success !== true) return 'failed';
    if (body.applied === false) return 'partial';
    return null;
}

function computeOutcome(status, flag, aborted) {
    if (aborted) return 'aborted';
    if (flag === 'failed') return 'failed';
    if (Number(status) >= 400) return 'failed';
    if (flag === 'partial') return 'partial';
    return 'success';
}

function pad(value) {
    return String(value).padStart(2, '0');
}

// created_at is written by MySQL as server-local time (CURRENT_TIMESTAMP), and
// the audit page shows server-local time, so filter bounds are server-local too.
function toMysqlDateTime(date) {
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
        + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.`
        + `${String(date.getMilliseconds()).padStart(3, '0')}`;
}

function normalizeFilterDate(value, endOfDay) {
    const withYearBound = (date) => {
        if (!date || !Number.isFinite(date.getTime())) return null;
        const year = date.getFullYear();
        if (year < 2000 || year > 2100) return null;
        return date;
    };
    if (value == null || value === '') return null;
    if (value instanceof Date) return withYearBound(value);
    const raw = String(value).trim();
    if (!raw) return null;
    // "YYYY-MM-DD" or "YYYY-MM-DD HH:mm[:ss]" (also with "T") is server-local.
    const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/);
    if (m) {
        const [, y, mo, d, h, mi, sec] = m;
        if (h === undefined) {
            return withYearBound(endOfDay
                ? new Date(+y, +mo - 1, +d, 23, 59, 59, 999)
                : new Date(+y, +mo - 1, +d, 0, 0, 0, 0));
        }
        return withYearBound(new Date(+y, +mo - 1, +d, +h, +mi, sec === undefined ? (endOfDay ? 59 : 0) : +sec, endOfDay && sec === undefined ? 999 : 0));
    }
    // Anything with an explicit zone (ISO with Z or an offset) keeps that zone.
    return withYearBound(new Date(raw));
}

function normalizeLimit(value) {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isFinite(parsed)) return DEFAULT_LIMIT;
    return Math.min(MAX_LIMIT, Math.max(1, parsed));
}

function normalizeBefore(value) {
    if (value == null || value === '') return null;
    const raw = String(value).trim();
    if (!/^\d{1,20}$/.test(raw)) return null;
    try {
        const parsed = BigInt(raw);
        if (parsed < 0n || parsed > 18446744073709551615n) return null;
        return parsed.toString();
    } catch (_) {
        return null;
    }
}

function normalizeFilterText(value, maxLength) {
    if (value == null) return null;
    const raw = String(value).trim();
    if (!raw) return null;
    return raw.slice(0, maxLength);
}

function normalizeFilterMethod(value) {
    const raw = normalizeFilterText(value, 10);
    if (!raw) return null;
    const method = raw.toUpperCase();
    return FILTER_METHODS.has(method) ? method : null;
}

function parseJsonObject(value) {
    if (value == null) return null;
    if (typeof value === 'object' && !Array.isArray(value)) return value;
    if (typeof value !== 'string' || !value) return null;
    try {
        const parsed = JSON.parse(value);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch (_) {}
    return null;
}

function toIsoString(value) {
    if (value == null) return null;
    const date = value instanceof Date ? value : new Date(value);
    if (!Number.isFinite(date.getTime())) return null;
    return date.toISOString();
}

function mapRow(row) {
    return {
        id: String(row.id),
        createdAt: toIsoString(row.created_at),
        actor: String(row.actor || ''),
        actorId: row.actor_id == null ? null : String(row.actor_id),
        actorType: String(row.actor_type || ''),
        method: String(row.method || ''),
        route: String(row.route || ''),
        target: parseJsonObject(row.target),
        category: String(row.category || 'application'),
        status: Number(row.status) || 0,
        outcome: String(row.outcome || ''),
        durationMs: Number(row.duration_ms) || 0,
        changes: parseJsonObject(row.changes)
    };
}

/**
 * List audit entries newest-first with bounded filters and a stable cursor.
 *
 * @param {object} pool
 * @param {object} [options]
 * @param {string|number} [options.before] return entries with id < before
 * @param {number} [options.limit] 1..200 (default 50)
 * @param {string} [options.actor] exact actor match
 * @param {string} [options.method] HTTP method
 * @param {string} [options.resource] route template or category match
 * @param {string|Date} [options.from] inclusive lower bound (server-local time)
 * @param {string|Date} [options.to] inclusive upper bound (server-local time)
 * @returns {Promise<{entries: object[], nextCursor: string|null}>}
 */
async function listUserActionAudit(pool, options = {}) {
    assertPool(pool);
    await ensureUserActionAudit(pool);

    const opts = options && typeof options === 'object' ? options : {};
    const limit = normalizeLimit(opts.limit);
    const before = normalizeBefore(opts.before);
    const actor = normalizeFilterText(opts.actor, 191);
    const method = normalizeFilterMethod(opts.method);
    const resource = normalizeFilterText(opts.resource, 255);
    const from = normalizeFilterDate(opts.from, false);
    const to = normalizeFilterDate(opts.to, true);

    const where = [];
    const params = [];
    if (before) {
        where.push('`id` < ?');
        params.push(before);
    }
    if (actor) {
        where.push('`actor` = ?');
        params.push(actor);
    }
    if (method) {
        where.push('`method` = ?');
        params.push(method);
    }
    if (resource) {
        where.push('(`route` = ? OR `category` = ?)');
        params.push(resource, resource);
    }
    if (from) {
        where.push('`created_at` >= ?');
        params.push(toMysqlDateTime(from));
    }
    if (to) {
        where.push('`created_at` <= ?');
        params.push(toMysqlDateTime(to));
    }

    const fetchLimit = limit + 1;
    const sql = `SELECT CAST(\`id\` AS CHAR) AS \`id\`, \`created_at\`, \`actor\`, \`actor_id\`, `
        + '`actor_type`, `method`, `route`, `target`, `category`, `status`, `outcome`, '
        + '`duration_ms`, `changes` '
        + `FROM ${TABLE_REF}`
        + (where.length ? ` WHERE ${where.join(' AND ')}` : '')
        + ' ORDER BY `id` DESC LIMIT ?';
    params.push(fetchLimit);

    const [rows] = await runSql(pool, sql, params);
    const list = Array.isArray(rows) ? rows : [];
    const entries = list.slice(0, limit).map(mapRow);
    const nextCursor = entries.length === limit && list.length > limit
        ? entries[entries.length - 1].id
        : null;
    return { entries, nextCursor };
}

/**
 * Build Express middleware. Register it globally after authentication and
 * before tab/route permission handlers, so it observes both approved routes
 * and routes whose signed principal is verified later in the chain.
 *
 * @param {object} options
 * @param {Function|object} options.getPool returns the mysql2 pool
 * @param {Function} [options.onError] warning sink (error, {phase})
 * @param {Function} [options.captureSnapshot] async (req) => null | {values, readAfter}
 * @param {Function} [options.isAuditedGet] predicate for identified GET mutators
 * @returns {Function} Express middleware
 */
function createUserActionAudit(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const { getPool, onError, captureSnapshot, isAuditedGet } = opts;

    const report = (error, phase) => {
        if (typeof onError === 'function') {
            try {
                onError(error, { phase });
                return;
            } catch (_) {}
        }
        const message = error && error.message ? error.message : String(error || 'unknown error');
        console.warn(`[user-action-audit] ${phase} failed: ${message}`);
    };

    const resolvePool = async () => {
        const pool = typeof getPool === 'function' ? await getPool() : getPool;
        assertPool(pool);
        return pool;
    };

    return async function userActionAuditMiddleware(req, res, next) {
        const method = String(req && req.method ? req.method : '').toUpperCase();
        const requestPath = String(req && req.path ? req.path : '');
        if (SKIP_PATHS.has(requestPath)) return next();

        let auditedGet = false;
        if (method === 'GET' && typeof isAuditedGet === 'function') {
            try {
                auditedGet = Boolean(isAuditedGet(req));
            } catch (error) {
                report(error, 'isAuditedGet');
            }
        }
        if (!AUDITED_METHODS.has(method) && !auditedGet) return next();

        const startedAt = Date.now();
        const startActor = resolveActor(req);
        let submitted = sanitizeSubmitted(req && req.body);
        if (!submitted && auditedGet) {
            try {
                submitted = sanitizeSubmitted(req && req.query);
            } catch (_) {
                submitted = null;
            }
        }
        let outcomeFlag = null;
        let settled = false;

        const originalJson = typeof res.json === 'function' ? res.json : null;
        if (originalJson) {
            res.json = function auditedJson(body) {
                try {
                    const flag = inspectOutcomeBody(body);
                    if (flag) outcomeFlag = flag;
                } catch (_) {}
                return originalJson.apply(this, arguments);
            };
        }

        let snapshot = null;
        if (typeof captureSnapshot === 'function') {
            try {
                snapshot = normalizeSnapshot(await captureSnapshot(req));
            } catch (error) {
                snapshot = null;
                report(error, 'captureSnapshot');
            }
        }

        const persist = async ({ aborted }) => {
            try {
                const route = routeTemplate(req);
                if (!route) return; // never fall back to a raw URL
                const actor = startActor || resolveActor(req);
                if (!actor) return; // unsigned / unauthenticated

                const status = Number(res.statusCode) || 0;
                const outcome = computeOutcome(status, outcomeFlag, aborted);
                const durationMs = Math.max(0, Date.now() - startedAt);
                const target = sanitizeTarget(req && req.params);

                let changes = submitted;
                if (snapshot && snapshot.readAfter && !aborted) {
                    try {
                        const after = await snapshot.readAfter();
                        const observedDiff = buildObservedDiff(snapshot.values, after);
                        if (observedDiff) {
                            changes = Object.assign({}, submitted || {}, {
                                before: observedDiff.before,
                                after: observedDiff.after
                            });
                        }
                    } catch (error) {
                        report(error, 'readAfter');
                    }
                }

                const pool = await resolvePool();
                await ensureUserActionAudit(pool);
                await runSql(pool, `
                    INSERT INTO ${TABLE_REF}
                    (\`actor\`, \`actor_id\`, \`actor_type\`, \`method\`, \`route\`, \`target\`,
                     \`category\`, \`status\`, \`outcome\`, \`duration_ms\`, \`changes\`)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                `, [
                    actor.actor,
                    actor.actorId,
                    actor.actorType,
                    method,
                    route,
                    target ? JSON.stringify(target) : null,
                    deriveCategory(route),
                    status,
                    outcome,
                    durationMs,
                    changes ? JSON.stringify(changes) : null
                ]);
            } catch (error) {
                report(error, 'persist');
            }
        };

        const finalize = (aborted) => {
            if (settled) return;
            settled = true;
            void persist({ aborted });
        };

        res.once('finish', () => finalize(false));
        res.once('close', () => {
            if (!res.writableFinished) finalize(true);
        });

        return next();
    };
}

module.exports = {
    ensureUserActionAudit,
    createUserActionAudit,
    listUserActionAudit
};
