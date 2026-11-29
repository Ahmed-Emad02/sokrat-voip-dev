'use strict';

/**
 * Keep IMEI-pinned dongle trunks attached to their slot when the modem in that
 * slot is replaced.
 *
 * A custom trunk dialing `dongle/i:<IMEI>/...` follows one physical modem. When
 * the reconcile pass sees a slot's IMEI change from OLD to NEW and OLD is no
 * longer answering on any slot, the old modem has left the box and the trunk
 * would otherwise fail every outbound call. Retarget it to NEW. A modem that
 * merely moved to another slot is still observed, so its trunk is untouched.
 */

const IMEI_RE = /^[0-9]{15}$/;

function cleanImei(value) {
    const text = String(value || '').trim();
    return IMEI_RE.test(text) ? text : null;
}

/**
 * \param previousRows gsm_dongles rows before this pass ({dongle_name, imei})
 * \param slots        rows this pass writes ({dongle_name, imei})
 * \param trunks       custom trunks ({trunkid, channelid})
 * \return [{trunkid, dongleName, from, to, channelid}]
 */
function planTrunkRetargets({ previousRows = [], slots = [], trunks = [] } = {}) {
    const previousBySlot = new Map();
    for (const row of previousRows) {
        const name = String(row && row.dongle_name || '').trim().toLowerCase();
        const imei = cleanImei(row && row.imei);
        if (name && imei) previousBySlot.set(name, imei);
    }
    const observed = new Set(slots.map(slot => cleanImei(slot && slot.imei)).filter(Boolean));
    const changes = new Map();
    for (const slot of slots) {
        const name = String(slot && slot.dongle_name || '').trim().toLowerCase();
        const next = cleanImei(slot && slot.imei);
        const previous = previousBySlot.get(name);
        if (!next || !previous || previous === next || observed.has(previous)) continue;
        changes.set(previous, { dongleName: name, to: next });
    }
    const retargets = [];
    for (const trunk of trunks) {
        const channelid = String(trunk && trunk.channelid || '');
        const match = channelid.match(/^dongle\/i:([0-9]{15})(\/.*)?$/i);
        if (!match) continue;
        const change = changes.get(match[1]);
        if (!change) continue;
        retargets.push({
            trunkid: trunk.trunkid,
            dongleName: change.dongleName,
            from: match[1],
            to: change.to,
            channelid: `dongle/i:${change.to}${match[2] || ''}`
        });
    }
    return retargets;
}

module.exports = { planTrunkRetargets };
