'use strict';

/**
 * Before/after snapshots for the PBX configuration writes that are most often
 * changed from the dashboard.
 *
 * The audit middleware calls `capturePbxAuditSnapshot(pool, req)` *before* the
 * route handler runs. It receives either `null` (route is not auditable) or:
 *
 *   {
 *     entity:   'ringgroup',
 *     identity: { grpnum: '600' },      // frozen, captured before the write
 *     values:   { ... },                // frozen, JSON-safe shallow object
 *     readAfter: async () => valuesAfter | null
 *   }
 *
 * `readAfter` deliberately closes over the identity, never over `req`, so it
 * can run after the HTTP response has been sent. A deleted entity resolves to
 * `null`; an absent before-row also makes the capture return `null` (there is
 * no before state to diff).
 *
 * Coverage (only well-supported, fixed queries):
 *   - PUT/DELETE /api/config/extensions/:extension
 *   - POST       /api/extension-policies/:extension
 *   - PUT/DELETE /api/config/ringgroups/:grpnum
 *   - PUT/DELETE /api/config/queues/:extension
 *   - POST/PUT/DELETE /api/config/routes/inbound
 *   - PUT/DELETE /api/config/routes/outbound/:route_id
 *   - PUT/DELETE /api/config/trunks/:trunkid
 *   - PUT/DELETE /api/config/ivrs/:id
 *   - PUT/DELETE /api/config/announcements/:id
 *   - PUT/DELETE /api/config/timeconditions/:id
 *   - PUT/DELETE /api/config/timegroups/:id
 *
 * Deliberate limitations:
 *   - No secrets, passwords, SIP/PJSIP peer credentials, API keys, TTS text or
 *     free-text notes are selected. Caller-ID *configuration* fields that are
 *     not needed to identify a row (inbound cidnum/extension, outbound outcid
 *     and pattern CID, trunk outcid) are kept out of `values`; inbound route
 *     keys remain only in the frozen `identity` so `readAfter` can find the row.
 *   - Bulk endpoints (`extensions/bulk`, `extension-policies-bulk`) do not map
 *     to one identity and are skipped.
 *   - Route reordering (`routes/outbound/reorder`) has no single entity
 *     snapshot and is skipped.
 *   - Employee extras (title/photo/group) are free-text/profile data, not PBX
 *     routing configuration, and are skipped.
 */

const MAX_LIST_ITEMS = 100;

const IDENTITY_ROUTES = [
    {
        entity: 'extension',
        methods: new Set(['PUT', 'DELETE']),
        pattern: /^\/api\/config\/extensions\/([^/]+)\/?$/i,
        read: readExtension,
        validId: isDigits
    },
    {
        entity: 'extension',
        methods: new Set(['POST']),
        pattern: /^\/api\/extension-policies\/([^/]+)\/?$/i,
        read: readExtension,
        validId: isDigits
    },
    {
        entity: 'ringgroup',
        methods: new Set(['PUT', 'DELETE']),
        pattern: /^\/api\/config\/ringgroups\/([^/]+)\/?$/i,
        read: readRingGroup,
        validId: isDigits
    },
    {
        entity: 'queue',
        methods: new Set(['PUT', 'DELETE']),
        pattern: /^\/api\/config\/queues\/([^/]+)\/?$/i,
        read: readQueue,
        validId: isDigits
    },
    {
        entity: 'outbound_route',
        methods: new Set(['PUT', 'DELETE']),
        pattern: /^\/api\/config\/routes\/outbound\/([^/]+)\/?$/i,
        read: readOutboundRoute,
        validId: isPositiveInteger
    },
    {
        entity: 'trunk',
        methods: new Set(['PUT', 'DELETE']),
        pattern: /^\/api\/config\/trunks\/([^/]+)\/?$/i,
        read: readTrunk,
        validId: isPositiveInteger
    },
    {
        entity: 'ivr',
        methods: new Set(['PUT', 'DELETE']),
        pattern: /^\/api\/config\/ivrs\/([^/]+)\/?$/i,
        read: readIvr,
        validId: isPositiveInteger
    },
    {
        entity: 'announcement',
        methods: new Set(['PUT', 'DELETE']),
        pattern: /^\/api\/config\/announcements\/([^/]+)\/?$/i,
        read: readAnnouncement,
        validId: isPositiveInteger
    },
    {
        entity: 'timecondition',
        methods: new Set(['PUT', 'DELETE']),
        pattern: /^\/api\/config\/timeconditions\/([^/]+)\/?$/i,
        read: readTimeCondition,
        validId: isPositiveInteger
    },
    {
        entity: 'timegroup',
        methods: new Set(['PUT', 'DELETE']),
        pattern: /^\/api\/config\/timegroups\/([^/]+)\/?$/i,
        read: readTimeGroup,
        validId: isPositiveInteger
    }
];

const INBOUND_ROUTE_PATH = /^\/api\/config\/routes\/inbound\/?$/i;

async function capturePbxAuditSnapshot(pool, req) {
    if (!pool || typeof pool.query !== 'function' || !req) return null;

    const method = String(req.method || '').toUpperCase();
    const path = requestPath(req);
    if (!path) return null;

    const target = resolveTarget(method, path, req);
    if (!target) return null;

    let values;
    try {
        values = await target.read(pool, target.beforeIdentity);
    } catch (_) {
        // A capture must never block the configuration write. If the lookup
        // fails there is no trustworthy before-state, so skip the audit entry.
        return null;
    }
    if (!values) return null;

    const identity = Object.freeze({ ...target.identity });
    const beforeValues = freezeValues(values);
    const afterIdentity = target.afterIdentity;
    const read = target.read;

    return Object.freeze({
        entity: target.entity,
        identity,
        values: beforeValues,
        readAfter: async () => {
            const after = await read(pool, afterIdentity);
            return after ? freezeValues(after) : null;
        }
    });
}

function resolveTarget(method, path, req) {
    if (INBOUND_ROUTE_PATH.test(path)) {
        return resolveInboundTarget(method, req);
    }

    for (const route of IDENTITY_ROUTES) {
        if (!route.methods.has(method)) continue;
        const match = path.match(route.pattern);
        if (!match) continue;
        const rawId = decodeURIComponentSafe(match[1]);
        if (!route.validId(rawId)) return null;
        const identity = Object.freeze(identityFor(route.entity, rawId));
        return {
            entity: route.entity,
            identity,
            beforeIdentity: identity,
            afterIdentity: identity,
            read: route.read
        };
    }

    return null;
}

function resolveInboundTarget(method, req) {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const has = key => Object.prototype.hasOwnProperty.call(body, key);

    let beforeRawExtension;
    let beforeRawCid;
    let afterRawExtension;
    let afterRawCid;

    if (method === 'PUT') {
        // The update identifies the existing row through the "original*"
        // fields; the new row is found through the submitted key.
        if (!has('originalExtension') && !has('originalCidnum')) return null;
        beforeRawExtension = body.originalExtension;
        beforeRawCid = body.originalCidnum;
        afterRawExtension = body.extension;
        afterRawCid = body.cidnum;
    } else if (method === 'DELETE') {
        // Without any key the handler targets the ANY/ANY row. Do not guess
        // that this was the operator's intent.
        if (!has('extension') && !has('cidnum')) return null;
        beforeRawExtension = body.extension;
        beforeRawCid = body.cidnum;
        afterRawExtension = beforeRawExtension;
        afterRawCid = beforeRawCid;
    } else if (method === 'POST') {
        // POST is an upsert. A missing key means the ANY/ANY row, exactly as
        // the handler normalizes it; a true create simply has no before-row.
        beforeRawExtension = body.extension;
        beforeRawCid = body.cidnum;
        afterRawExtension = beforeRawExtension;
        afterRawCid = beforeRawCid;
    } else {
        return null;
    }

    const beforeIdentity = inboundKey(beforeRawExtension, beforeRawCid);
    const afterIdentity = method === 'PUT'
        // The handler writes normalized values, so read the new row by them.
        ? inboundKey(body.extension, body.cidnum, { canonicalOnly: true })
        : beforeIdentity;

    return {
        entity: 'inbound_route',
        identity: Object.freeze({
            extension: beforeIdentity.extensionNorm,
            cidnum: beforeIdentity.cidNorm
        }),
        beforeIdentity,
        afterIdentity,
        read: readInboundRoute
    };
}

function identityFor(entity, rawId) {
    if (entity === 'extension') return { extension: rawId };
    if (entity === 'ringgroup') return { grpnum: rawId };
    if (entity === 'queue') return { extension: rawId };
    if (entity === 'outbound_route') return { route_id: Number(rawId) };
    if (entity === 'trunk') return { trunkid: Number(rawId) };
    if (entity === 'announcement') return { announcement_id: Number(rawId) };
    return { id: Number(rawId) };
}

function inboundKey(rawExtension, rawCid, options = {}) {
    const extensionRaw = String(rawExtension === undefined || rawExtension === null ? '' : rawExtension).trim();
    const cidRaw = String(rawCid === undefined || rawCid === null ? '' : rawCid).trim();
    const extensionNorm = normalizeDidNumber(extensionRaw);
    const cidNorm = normalizeCidNumber(cidRaw);
    if (options.canonicalOnly) {
        return {
            extensionRaw: extensionNorm,
            extensionNorm,
            cidRaw: cidNorm,
            cidNorm
        };
    }
    return { extensionRaw, extensionNorm, cidRaw, cidNorm };
}

async function readExtension(pool, identity) {
    const extension = identity.extension;
    const userRows = await select(pool,
        'SELECT extension, name, voicemail, recording FROM `asterisk`.`users` WHERE extension = ? LIMIT 1',
        [extension]);
    const deviceRows = await select(pool,
        'SELECT id, tech, dial, description FROM `asterisk`.`devices` WHERE id = ? LIMIT 1',
        [extension]);
    if (userRows.length === 0 && deviceRows.length === 0) return null;

    let policy = {};
    try {
        const policyRows = await select(pool,
            'SELECT auto_answer, dnd, disable_outbound_ringing_cancel, show_dongle_number, show_recordings FROM `asterisk`.`extension_policies` WHERE extension = ? LIMIT 1',
            [extension]);
        policy = policyRows[0] || {};
    } catch (_) {
        // Older installations may not have the policy table/columns yet.
    }

    const user = userRows[0] || {};
    const device = deviceRows[0] || {};
    return {
        extension,
        name: safeValue(user.name),
        voicemail: safeValue(user.voicemail),
        recording: safeValue(user.recording),
        tech: safeValue(device.tech),
        dial: safeValue(device.dial),
        description: safeValue(device.description),
        auto_answer: safeValue(policy.auto_answer),
        dnd: safeValue(policy.dnd),
        disable_outbound_ringing_cancel: safeValue(policy.disable_outbound_ringing_cancel),
        show_dongle_number: safeValue(policy.show_dongle_number),
        show_recordings: safeValue(policy.show_recordings)
    };
}

async function readRingGroup(pool, identity) {
    const rows = await select(pool,
        'SELECT grpnum, description, grplist, strategy, grptime, annmsg_id, ringing, postdest, cwignore, recording FROM `asterisk`.`ringgroups` WHERE grpnum = ? LIMIT 1',
        [identity.grpnum]);
    if (rows.length === 0) return null;
    const row = rows[0];
    return {
        grpnum: safeValue(row.grpnum),
        description: safeValue(row.description),
        grplist: safeValue(row.grplist),
        strategy: safeValue(row.strategy),
        grptime: safeValue(row.grptime),
        annmsg_id: safeValue(row.annmsg_id),
        ringing: safeValue(row.ringing),
        postdest: safeValue(row.postdest),
        cwignore: safeValue(row.cwignore),
        recording: safeValue(row.recording)
    };
}

const QUEUE_DETAIL_KEYS = [
    'strategy', 'autofill', 'ringinuse', 'music', 'timeout', 'retry',
    'monitor-format', 'joinempty', 'leavewhenempty'
];

async function readQueue(pool, identity) {
    const extension = identity.extension;
    const rows = await select(pool,
        'SELECT extension, descr, joinannounce_id, maxwait, dest, destcontinue, cwignore, monitor_type FROM `asterisk`.`queues_config` WHERE extension = ? LIMIT 1',
        [extension]);
    if (rows.length === 0) return null;
    const row = rows[0];

    const keywords = [...QUEUE_DETAIL_KEYS, 'member'];
    const placeholders = keywords.map(() => '?').join(', ');
    const detailRows = await select(pool,
        `SELECT keyword, data FROM \`asterisk\`.\`queues_details\` WHERE id = ? AND keyword IN (${placeholders}) ORDER BY keyword ASC, data ASC`,
        [extension, ...keywords]);

    const details = {};
    const members = [];
    for (const detail of detailRows) {
        const keyword = String(detail.keyword || '');
        const data = safeValue(detail.data);
        if (keyword === 'member') {
            if (data !== null) members.push(data);
        } else if (QUEUE_DETAIL_KEYS.includes(keyword) && !(keyword in details)) {
            details[keyword] = data;
        }
    }

    const values = {
        extension: safeValue(row.extension),
        descr: safeValue(row.descr),
        joinannounce_id: safeValue(row.joinannounce_id),
        maxwait: safeValue(row.maxwait),
        dest: safeValue(row.dest),
        destcontinue: safeValue(row.destcontinue),
        cwignore: safeValue(row.cwignore),
        monitor_type: safeValue(row.monitor_type)
    };
    for (const keyword of QUEUE_DETAIL_KEYS) {
        const key = keyword.replace(/-/g, '_');
        values[key] = keyword in details ? details[keyword] : null;
    }
    const uniqueMembers = [...new Set(members)].sort();
    values.members = canonicalList(uniqueMembers);
    values.member_count = uniqueMembers.length;
    return values;
}

async function readInboundRoute(pool, identity) {
    const rows = await select(pool, `
        SELECT destination, description, alertinfo, ringing, mohclass, grppre, delay_answer, pricid
        FROM \`asterisk\`.\`incoming\`
        WHERE (extension = ? OR extension = ? OR (extension IS NULL AND ? = ''))
          AND (cidnum = ? OR cidnum = ? OR (cidnum IS NULL AND ? = ''))
        LIMIT 1
    `, [
        identity.extensionRaw, identity.extensionNorm, identity.extensionRaw,
        identity.cidRaw, identity.cidNorm, identity.cidRaw
    ]);
    if (rows.length === 0) return null;
    const row = rows[0];
    return {
        destination: safeValue(row.destination),
        description: safeValue(row.description),
        alertinfo: safeValue(row.alertinfo),
        ringing: safeValue(row.ringing),
        mohclass: safeValue(row.mohclass),
        grppre: safeValue(row.grppre),
        delay_answer: safeValue(row.delay_answer),
        pricid: safeValue(row.pricid)
    };
}

async function readOutboundRoute(pool, identity) {
    const routeId = identity.route_id;
    const rows = await select(pool,
        'SELECT route_id, name, outcid_mode, emergency_route, intracompany_route, mohclass FROM `asterisk`.`outbound_routes` WHERE route_id = ? LIMIT 1',
        [routeId]);
    if (rows.length === 0) return null;
    const row = rows[0];

    const patternRows = await select(pool,
        'SELECT match_pattern_prefix, match_pattern_pass, prepend_digits FROM `asterisk`.`outbound_route_patterns` WHERE route_id = ? ORDER BY match_pattern_prefix ASC, match_pattern_pass ASC, prepend_digits ASC',
        [routeId]);
    const trunkRows = await select(pool,
        'SELECT trunk_id, seq FROM `asterisk`.`outbound_route_trunks` WHERE route_id = ? ORDER BY seq ASC, trunk_id ASC',
        [routeId]);

    let sequence = null;
    try {
        const sequenceRows = await select(pool,
            'SELECT MIN(seq) AS seq FROM `asterisk`.`outbound_route_sequence` WHERE route_id = ?',
            [routeId]);
        sequence = safeValue(sequenceRows[0] && sequenceRows[0].seq);
    } catch (_) {
        // The sequence table is optional on older installations.
    }

    // `match_cid` is a caller-ID restriction and is intentionally not stored.
    const patterns = patternRows.map(pattern => JSON.stringify([
        safeValue(pattern.match_pattern_prefix),
        safeValue(pattern.match_pattern_pass),
        safeValue(pattern.prepend_digits)
    ]));

    return {
        route_id: safeValue(row.route_id),
        name: safeValue(row.name),
        outcid_mode: safeValue(row.outcid_mode),
        emergency_route: safeValue(row.emergency_route),
        intracompany_route: safeValue(row.intracompany_route),
        mohclass: safeValue(row.mohclass),
        patterns: canonicalList(patterns),
        pattern_count: patterns.length,
        trunks: canonicalList(trunkRows.map(trunk => safeValue(trunk.trunk_id))),
        trunk_count: trunkRows.length,
        sequence
    };
}

async function readTrunk(pool, identity) {
    const rows = await select(pool,
        'SELECT trunkid, name, tech, keepcid, maxchans, dialoutprefix, disabled, `continue`, usercontext FROM `asterisk`.`trunks` WHERE trunkid = ? LIMIT 1',
        [identity.trunkid]);
    if (rows.length === 0) return null;
    const row = rows[0];
    return {
        trunkid: safeValue(row.trunkid),
        name: safeValue(row.name),
        tech: safeValue(row.tech),
        keepcid: safeValue(row.keepcid),
        maxchans: safeValue(row.maxchans),
        dialoutprefix: safeValue(row.dialoutprefix),
        disabled: safeValue(row.disabled),
        continue: safeValue(row.continue),
        usercontext: safeValue(row.usercontext)
    };
}

async function readIvr(pool, identity) {
    const id = identity.id;
    const rows = await select(pool,
        'SELECT id, name, description, announcement, directdial, timeout_time, timeout_loops, timeout_retry_recording, timeout_destination, invalid_loops, invalid_retry_recording, invalid_destination FROM `asterisk`.`ivr_details` WHERE id = ? LIMIT 1',
        [id]);
    if (rows.length === 0) return null;
    const row = rows[0];

    const entryRows = await select(pool,
        'SELECT selection, dest, ivr_ret FROM `asterisk`.`ivr_entries` WHERE ivr_id = ? ORDER BY selection ASC, dest ASC',
        [id]);
    const entries = entryRows.map(entry => JSON.stringify([
        safeValue(entry.selection),
        safeValue(entry.dest),
        safeValue(entry.ivr_ret)
    ]));

    return {
        id: safeValue(row.id),
        name: safeValue(row.name),
        description: safeValue(row.description),
        announcement: safeValue(row.announcement),
        directdial: safeValue(row.directdial),
        timeout_time: safeValue(row.timeout_time),
        timeout_loops: safeValue(row.timeout_loops),
        timeout_retry_recording: safeValue(row.timeout_retry_recording),
        timeout_destination: safeValue(row.timeout_destination),
        invalid_loops: safeValue(row.invalid_loops),
        invalid_retry_recording: safeValue(row.invalid_retry_recording),
        invalid_destination: safeValue(row.invalid_destination),
        entries: canonicalList(entries),
        entry_count: entries.length
    };
}

async function readAnnouncement(pool, identity) {
    const rows = await select(pool,
        'SELECT announcement_id, description, recording_id, allow_skip, post_dest, return_ivr, noanswer FROM `asterisk`.`announcement` WHERE announcement_id = ? LIMIT 1',
        [identity.announcement_id]);
    if (rows.length === 0) return null;
    const row = rows[0];
    return {
        announcement_id: safeValue(row.announcement_id),
        description: safeValue(row.description),
        recording_id: safeValue(row.recording_id),
        allow_skip: safeValue(row.allow_skip),
        post_dest: safeValue(row.post_dest),
        return_ivr: safeValue(row.return_ivr),
        noanswer: safeValue(row.noanswer)
    };
}

async function readTimeCondition(pool, identity) {
    const rows = await select(pool,
        'SELECT timeconditions_id, displayname, `time` AS timegroup_id, truegoto, falsegoto FROM `asterisk`.`timeconditions` WHERE timeconditions_id = ? LIMIT 1',
        [identity.id]);
    if (rows.length === 0) return null;
    const row = rows[0];
    return {
        timeconditions_id: safeValue(row.timeconditions_id),
        displayname: safeValue(row.displayname),
        timegroup_id: safeValue(row.timegroup_id),
        truegoto: safeValue(row.truegoto),
        falsegoto: safeValue(row.falsegoto)
    };
}

async function readTimeGroup(pool, identity) {
    const rows = await select(pool,
        'SELECT id, description FROM `asterisk`.`timegroups_groups` WHERE id = ? LIMIT 1',
        [identity.id]);
    if (rows.length === 0) return null;
    const row = rows[0];

    const detailRows = await select(pool,
        'SELECT time, name FROM `asterisk`.`timegroups_details` WHERE timegroupid = ? ORDER BY time ASC, name ASC',
        [identity.id]);
    const rules = detailRows.map(detail => JSON.stringify([
        safeValue(detail.time),
        safeValue(detail.name)
    ]));

    return {
        id: safeValue(row.id),
        description: safeValue(row.description),
        rules: canonicalList(rules),
        rule_count: rules.length
    };
}

async function select(pool, sql, params) {
    const result = await pool.query(sql, params);
    if (Array.isArray(result)) {
        // mysql2 returns [rows, fields]; small test doubles may return rows or
        // a one-element [rows] wrapper.
        if (result.length === 2 && Array.isArray(result[0])) return result[0];
        if (result.length === 1 && Array.isArray(result[0])) return result[0];
        return result;
    }
    if (result && Array.isArray(result.rows)) return result.rows;
    return [];
}

function requestPath(req) {
    let raw = '';
    if (req.baseUrl && req.path) {
        raw = String(req.baseUrl) + String(req.path);
    } else if (req.originalUrl) {
        raw = String(req.originalUrl);
    } else if (req.path) {
        raw = String(req.path);
    } else if (req.url) {
        raw = String(req.url);
    }
    return raw.split('?')[0].split('#')[0];
}

function normalizeDidNumber(raw) {
    if (!raw) return '';
    let value = String(raw).replace(/[\r\n\0;\x00-\x1F]/g, '').trim();
    value = value.replace(/[<>"'`\\]/g, '').replace(/\s+/g, '');
    return value;
}

function normalizeCidNumber(raw) {
    if (!raw) return '';
    let value = String(raw).replace(/[\r\n\0;\x00-\x1F]/g, '').trim();
    value = value.replace(/[<>"'`\\]/g, '').replace(/\s+/g, '');
    return value;
}

function safeValue(value) {
    if (value === undefined || value === null) return null;
    if (typeof value === 'string') return value;
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value === 'boolean') return value;
    if (value instanceof Date) return value.toISOString();
    return null;
}

function canonicalList(items) {
    // Lists are capped and serialized to a string so every snapshot value is a
    // primitive. The audit diff compares values with Object.is, and a fresh
    // array would look changed on every read even when its contents match.
    return JSON.stringify(items.slice(0, MAX_LIST_ITEMS));
}

function freezeValues(values) {
    return Object.freeze(values);
}

function isDigits(value) {
    return /^\d+$/.test(String(value));
}

function isPositiveInteger(value) {
    const text = String(value).trim();
    if (!/^\d+$/.test(text)) return false;
    const number = Number(text);
    return Number.isSafeInteger(number) && number > 0;
}

function decodeURIComponentSafe(value) {
    try {
        return decodeURIComponent(value);
    } catch (_) {
        return value;
    }
}

module.exports = { capturePbxAuditSnapshot };
