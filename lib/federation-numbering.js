'use strict';

/**
 * Federation extension numbering.
 *
 * Two ways to reach a peer's extensions:
 * - `site_code` (default): dial <peer site code><native ext>; the prefix is
 *   stripped before the call crosses the IAX2 trunk.
 * - `range`: every server owns a block of extension numbers (e.g. 2000-2999)
 *   and peers' extensions are dialled by their native number, unchanged.
 *
 * Ranges never start with 0 or 9 (PSTN / federation egress `9<site>` prefix),
 * are 3-6 digits long (1-2 digit numbers belong to parking and short codes),
 * and may not contain numeric Asterisk/FreePBX feature codes or parking slots.
 */

const NUMBERING_MODES = Object.freeze(['site_code', 'range']);
const MIN_RANGE_DIGITS = 3;
const MAX_RANGE_DIGITS = 6;

// FreePBX/Issabel stock numeric feature codes, used when the featurecodes table
// cannot be read.
const DEFAULT_NUMERIC_FEATURE_CODES = Object.freeze({
    '411': 'Phonebook directory',
    '555': 'ChanSpy',
    '666': 'Simulate incoming fax',
    '7777': 'Simulate incoming call',
    '888': 'ZapBarge'
});
const DEFAULT_PARKING = Object.freeze({ parkext: 70, parkpos: 71, numslots: 8 });

function normalizeNumberingMode(mode) {
    return mode === 'range' ? 'range' : 'site_code';
}

/**
 * Parse a start/end pair. Both blank → `{ range: null }`.
 * Returns `{ range: { start, end, digits } }` or `{ error }`.
 */
function parseExtensionRange(start, end) {
    const s = start === undefined || start === null ? '' : String(start).trim();
    const e = end === undefined || end === null ? '' : String(end).trim();
    if (!s && !e) return { range: null };
    if (!s || !e) return { error: 'Both the first and the last extension of the range are required.' };
    if (!/^[0-9]+$/.test(s) || !/^[0-9]+$/.test(e)) return { error: 'Extension ranges must be numeric.' };
    if (s.length !== e.length) {
        return { error: `Range ${s}-${e} mixes ${s.length}- and ${e.length}-digit numbers; both ends need the same length.` };
    }
    if (s.length < MIN_RANGE_DIGITS || s.length > MAX_RANGE_DIGITS) {
        return { error: `Extension ranges must use ${MIN_RANGE_DIGITS}-${MAX_RANGE_DIGITS} digit numbers.` };
    }
    if (s[0] === '0' || s[0] === '9' || e[0] === '0' || e[0] === '9') {
        return { error: 'Extension ranges cannot start with 0 or 9 (reserved for outside lines and federation egress).' };
    }
    if (Number(s) > Number(e)) return { error: `Range start ${s} is greater than range end ${e}.` };
    return { range: { start: s, end: e, digits: s.length } };
}

function rangeFromRow(start, end) {
    const parsed = parseExtensionRange(start, end);
    return parsed.error ? null : parsed.range;
}

function rangeContains(range, ext) {
    if (!range) return false;
    const value = String(ext == null ? '' : ext).trim();
    if (!/^[0-9]+$/.test(value) || value.length !== range.digits) return false;
    const n = Number(value);
    return n >= Number(range.start) && n <= Number(range.end);
}

function rangesOverlap(a, b) {
    if (!a || !b || a.digits !== b.digits) return false;
    return Number(a.start) <= Number(b.end) && Number(b.start) <= Number(a.end);
}

function formatRange(range) {
    return range ? `${range.start}-${range.end}` : '';
}

function digitClass(lo, hi) {
    if (lo === hi) return String(lo);
    if (lo === 0 && hi === 9) return 'X';
    if (lo === 1 && hi === 9) return 'Z';
    if (lo === 2 && hi === 9) return 'N';
    return `[${lo}-${hi}]`;
}

function splitRange(lo, hi) {
    if (lo === hi) return [lo];
    let i = 0;
    while (lo[i] === hi[i]) i++;
    const prefix = lo.slice(0, i);
    const a = lo.slice(i);
    const b = hi.slice(i);
    const rest = a.length - 1;
    if (/^0+$/.test(a) && /^9+$/.test(b)) return [prefix + 'X'.repeat(a.length)];
    if (rest === 0) return [prefix + digitClass(Number(a), Number(b))];

    const a0 = Number(a[0]);
    const b0 = Number(b[0]);
    const out = [];
    if (/^0+$/.test(a.slice(1))) {
        out.push(prefix + a0 + 'X'.repeat(rest));
    } else {
        out.push(...splitRange(lo, prefix + a0 + '9'.repeat(rest)));
    }
    if (a0 + 1 <= b0 - 1) out.push(prefix + digitClass(a0 + 1, b0 - 1) + 'X'.repeat(rest));
    if (/^9+$/.test(b.slice(1))) {
        out.push(prefix + b0 + 'X'.repeat(rest));
    } else {
        out.push(...splitRange(prefix + b0 + '0'.repeat(rest), hi));
    }
    return out;
}

/**
 * Minimal Asterisk extension patterns covering a range exactly.
 * 2000-2999 → ['_2XXX']; 2050-2149 → ['_20[5-9]X', '_21[0-4]X'].
 */
function rangeToDialPatterns(range) {
    if (!range) return [];
    return splitRange(range.start, range.end)
        .map(p => (/^[0-9]+$/.test(p) ? p : `_${p}`));
}

/**
 * Read every local number a federation range must not swallow:
 * numeric feature codes, parking, and local destinations.
 */
async function loadNumberingInventory(pool) {
    const reserved = new Map();
    const localNumbers = new Map();
    const safeQuery = async (sql) => {
        try {
            const [rows] = await pool.query(sql);
            return Array.isArray(rows) ? rows : null;
        } catch (_) {
            return null;
        }
    };

    const featureRows = await safeQuery(
        "SELECT featurename, COALESCE(NULLIF(customcode, ''), defaultcode) AS code, enabled FROM `asterisk`.`featurecodes`"
    );
    if (featureRows) {
        for (const row of featureRows) {
            const code = String(row.code || '').trim();
            if (/^[0-9]+$/.test(code) && Number(row.enabled) !== 0) {
                reserved.set(code, `feature code ${row.featurename}`);
            }
        }
    } else {
        for (const [code, label] of Object.entries(DEFAULT_NUMERIC_FEATURE_CODES)) {
            reserved.set(code, `feature code ${label}`);
        }
    }

    const parkRows = await safeQuery('SELECT name, parkext, parkpos, numslots FROM `asterisk`.`parkplus`');
    for (const lot of (parkRows && parkRows.length ? parkRows : [DEFAULT_PARKING])) {
        const name = lot.name || 'Default Lot';
        if (/^[0-9]+$/.test(String(lot.parkext || ''))) reserved.set(String(lot.parkext), `parking lot ${name}`);
        const first = Number(lot.parkpos);
        const slots = Number(lot.numslots);
        if (Number.isFinite(first) && Number.isFinite(slots)) {
            for (let n = first; n < first + slots; n++) reserved.set(String(n), `parking slot (${name})`);
        }
    }

    const sources = [
        ['SELECT extension AS num FROM `asterisk`.`users`', 'extension'],
        ['SELECT grpnum AS num FROM `asterisk`.`ringgroups`', 'ring group'],
        ['SELECT extension AS num FROM `asterisk`.`queues_config`', 'queue'],
        ['SELECT exten AS num FROM `asterisk`.`meetme`', 'conference']
    ];
    for (const [sql, label] of sources) {
        const rows = await safeQuery(sql);
        for (const row of (rows || [])) {
            const num = String(row.num == null ? '' : row.num).trim();
            if (num && !localNumbers.has(num)) localNumbers.set(num, label);
        }
    }

    return { reserved, localNumbers };
}

function numbersInRange(map, range, limit = 5) {
    const hits = [];
    for (const [num, label] of map) {
        if (rangeContains(range, num)) {
            hits.push(`${num} (${label})`);
            if (hits.length >= limit) break;
        }
    }
    return hits;
}

/**
 * Validate a range against reserved numbers and other servers' ranges.
 *
 * @param {object} range parsed range
 * @param {object} ctx
 * @param {Map} ctx.reserved number → label (feature codes, parking)
 * @param {Map} ctx.localNumbers number → label (local destinations)
 * @param {Array<{label: string, range: object}>} ctx.claims ranges owned by other servers
 * @param {boolean} ctx.isLocal true when validating this server's own range
 */
function validateExtensionRange(range, { reserved = new Map(), localNumbers = new Map(), claims = [], isLocal = false } = {}) {
    const errors = [];
    const warnings = [];
    if (!range) return { errors, warnings };

    const reservedHits = numbersInRange(reserved, range);
    if (reservedHits.length) {
        errors.push(`Range ${formatRange(range)} contains reserved Asterisk numbers: ${reservedHits.join(', ')}.`);
    }
    for (const claim of claims) {
        if (claim && rangesOverlap(range, claim.range)) {
            errors.push(`Range ${formatRange(range)} overlaps ${claim.label} (${formatRange(claim.range)}).`);
        }
    }

    if (isLocal) {
        const outside = [];
        for (const [num, label] of localNumbers) {
            if (label === 'extension' && /^[0-9]+$/.test(num) && !rangeContains(range, num)) outside.push(num);
        }
        if (outside.length) {
            warnings.push(`${outside.length} local extension(s) fall outside ${formatRange(range)} and will not be reachable from range-mode peers (e.g. ${outside.slice(0, 5).join(', ')}).`);
        }
    } else {
        const localHits = numbersInRange(localNumbers, range);
        if (localHits.length) {
            errors.push(`Range ${formatRange(range)} contains numbers already used on this PBX: ${localHits.join(', ')}.`);
        }
    }
    return { errors, warnings };
}

/**
 * Map a peer's native extension to the number dialled from this PBX.
 * Returns null when range mode cannot reach it (outside the peer's range).
 */
function remoteDialAlias({ mode, siteCode, range }, nativeExtension) {
    const native = String(nativeExtension == null ? '' : nativeExtension).trim();
    if (!native) return null;
    if (normalizeNumberingMode(mode) === 'range') {
        return rangeContains(range, native) ? native : null;
    }
    return `${String(siteCode || '').trim()}${native}`;
}

/**
 * Build the alias policy for one peer from the database.
 */
async function loadRemoteAliasPolicy(pool, peerOrId) {
    let peer = peerOrId && typeof peerOrId === 'object' ? peerOrId : null;
    if (!peer || peer.ext_range_start === undefined) {
        const peerId = peer ? peer.id : peerOrId;
        const [rows] = await pool.query('SELECT * FROM `asterisk`.`sokrat_federation_peers` WHERE id = ? LIMIT 1', [peerId]);
        peer = { ...(peer || {}), ...((rows && rows[0]) || {}) };
    }
    let mode = 'site_code';
    try {
        const [rows] = await pool.query('SELECT numbering_mode FROM `asterisk`.`sokrat_federation_settings` WHERE id = 1');
        mode = normalizeNumberingMode(rows && rows[0] && rows[0].numbering_mode);
    } catch (_) {}
    return {
        mode,
        siteCode: String(peer.site_code || '').trim(),
        range: rangeFromRow(peer.ext_range_start, peer.ext_range_end)
    };
}

/**
 * Recompute every mirrored remote extension's dial alias after the numbering
 * mode or a range changed, instead of waiting for the next inventory sync.
 * Rows range mode cannot reach are dropped; the next sync restores them if the
 * policy changes back.
 */
async function refreshRemoteDialAliases(pool) {
    const [peers] = await pool.query('SELECT * FROM `asterisk`.`sokrat_federation_peers`');
    const [rows] = await pool.query('SELECT id, peer_id, native_extension FROM `asterisk`.`sokrat_federation_remote_extensions`');
    if (!rows || rows.length === 0) return { updated: 0, removed: 0 };
    const policies = new Map();
    for (const peer of (peers || [])) policies.set(Number(peer.id), await loadRemoteAliasPolicy(pool, peer));

    const conn = typeof pool.getConnection === 'function' ? await pool.getConnection() : null;
    const query = conn ? conn.query.bind(conn) : pool.query.bind(pool);
    let updated = 0;
    let removed = 0;
    try {
        if (conn) await conn.beginTransaction();
        // dial_alias is UNIQUE: park every row on a placeholder first so a
        // swap between two peers' aliases cannot collide mid-update.
        await query("UPDATE `asterisk`.`sokrat_federation_remote_extensions` SET dial_alias = CONCAT('~', id)");
        for (const row of rows) {
            const policy = policies.get(Number(row.peer_id));
            const alias = policy ? remoteDialAlias(policy, row.native_extension) : null;
            if (alias) {
                await query('UPDATE `asterisk`.`sokrat_federation_remote_extensions` SET dial_alias = ? WHERE id = ?', [alias.slice(0, 30), row.id]);
                updated++;
            } else {
                await query('DELETE FROM `asterisk`.`sokrat_federation_remote_extensions` WHERE id = ?', [row.id]);
                removed++;
            }
        }
        if (conn) await conn.commit();
    } catch (err) {
        if (conn) {
            try { await conn.rollback(); } catch (_) {}
        }
        throw err;
    } finally {
        if (conn) conn.release();
    }
    return { updated, removed };
}

module.exports = {
    NUMBERING_MODES,
    normalizeNumberingMode,
    parseExtensionRange,
    rangeFromRow,
    rangeContains,
    rangesOverlap,
    formatRange,
    rangeToDialPatterns,
    loadNumberingInventory,
    validateExtensionRange,
    remoteDialAlias,
    loadRemoteAliasPolicy,
    refreshRemoteDialAliases
};
