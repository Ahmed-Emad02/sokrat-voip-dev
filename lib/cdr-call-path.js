'use strict';

/**
 * Routing path of a call: every ring group or queue it passed through, in
 * order, and the extension that finally answered.
 *
 * Call History shows one CDR row per call, but a call that goes from one
 * ring group to another (a group's "no answer" destination, or a group that
 * has another group as a member) leaves one CDR leg per hop. A nested
 * member group runs on its own Local channel, so the extension that picked
 * up appears only on that channel's leg. All legs share the call's linkedid.
 */

// A real phone, not a Local helper channel: SIP/101-…, PJSIP/011841-…
const DEVICE_CHANNEL_RE = /^(?:SIP|PJSIP|IAX2)\/(\d{2,6})(?:[-@:;]|$)/i;

function deviceExtension(channel) {
    const m = String(channel || '').match(DEVICE_CHANNEL_RE);
    return m ? m[1] : null;
}

function isGroupLeg(leg, groupSet) {
    const dst = String(leg.dst || '').trim();
    const ctx = String(leg.dcontext || '');
    if (!dst || dst === 's') return false;
    if (groupSet && groupSet.has(dst)) return true;
    return ctx.startsWith('ext-group') || ctx.startsWith('ext-queues');
}

function legOrder(a, b) {
    const ta = new Date(a.calldate || 0).getTime();
    const tb = new Date(b.calldate || 0).getTime();
    if (ta !== tb) return ta - tb;
    return (Number(a.sequence) || 0) - (Number(b.sequence) || 0);
}

/**
 * @param {Array<object>} legs  all CDR rows of one call (any order)
 * @param {Set<string>} groupSet  ring group numbers
 * @returns {{groups: string[], answeredExt: string|null}}
 */
function buildCallPath(legs, groupSet = new Set()) {
    const ordered = [...(legs || [])].sort(legOrder);
    const groups = [];
    let answeredExt = null;
    for (const leg of ordered) {
        if (isGroupLeg(leg, groupSet)) {
            const dst = String(leg.dst).trim();
            if (groups[groups.length - 1] !== dst) groups.push(dst);
        }
        // The deepest answered leg that reached a phone is who took the call.
        if ((parseInt(leg.billsec, 10) || 0) > 0) {
            const ext = deviceExtension(leg.dstchannel);
            if (ext) answeredExt = ext;
        }
    }
    return { groups, answeredExt };
}

/**
 * Groups legs by linkedid and sets `row.callPath` on every row whose call
 * passed through at least one ring group or queue.
 */
function attachCallPaths(rows, legs, groupSet = new Set()) {
    const byCall = new Map();
    for (const leg of legs || []) {
        const key = String(leg.linkedid || leg.uniqueid || '');
        if (!key) continue;
        if (!byCall.has(key)) byCall.set(key, []);
        byCall.get(key).push(leg);
    }
    for (const row of rows || []) {
        const key = String(row.linkedid || row.uniqueid || '');
        const callLegs = byCall.get(key);
        if (!callLegs) continue;
        const path = buildCallPath(callLegs, groupSet);
        if (path.groups.length) row.callPath = path;
    }
    return rows;
}

/**
 * Text for the Destination column. Returns null when the row has no
 * multi-hop path, so the caller keeps its usual formatting.
 *   one group:  "600 (101 - Ahmed)"           (unchanged format)
 *   chained:    "601 → 600 → 101 (Ahmed)"
 */
function formatCallPath(row, resolveName) {
    const path = row && row.callPath;
    if (!path || !path.groups.length) return null;
    const dst = String(row.dst || '').trim();
    const ext = path.answeredExt && !path.groups.includes(path.answeredExt) ? path.answeredExt : null;
    const name = ext && typeof resolveName === 'function' ? resolveName(ext) : '';
    if (path.groups.length === 1 && path.groups[0] === dst) {
        if (!ext) return null;
        return name ? `${dst} (${ext} - ${name})` : `${dst} (${ext})`;
    }
    const hops = path.groups.join(' → ');
    if (!ext) return hops;
    return `${hops} → ${name ? `${ext} (${name})` : ext}`;
}

module.exports = { buildCallPath, attachCallPaths, formatCallPath, deviceExtension };
