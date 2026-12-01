'use strict';

/**
 * Vacancy rule shared by the running service and the install-time adopter.
 *
 * A configured slot may be taken over by a newly discovered modem when it is
 * provably unusable for its own configured modem:
 *
 *   - its pins do not exist on disk (the stick was removed), or
 *   - every pinned port that does exist belongs to other hardware: the USB
 *     device answers with another IMEI, or another healthy slot already drives
 *     that device.
 *
 * Anything unprovable keeps the slot: a path that cannot be tied to a USB
 * device, a slot that is up, or a slot with calls. This asymmetry is the point
 * — wrongly reclaiming a slot drops a working line, while wrongly keeping it
 * only delays an adoption until the next pass.
 *
 * Ports are identified by their `/dev/serial/by-path/...:<dev>:1.<iface>-portN`
 * link, because that is the only stable name that carries the USB device.
 */

const SLOT_RE = /^dongle\d+$/i;

/** `pci-…-usb-0:2:1.2-port0` -> `pci-…-usb-0:2`, or null when not a by-path link. */
function usbDevicePrefix(link) {
    const match = /^(.*):\d+\.\d+-port\d+$/.exec(String(link || '').trim());
    return match ? match[1] : null;
}

/**
 * @param {Map<string, object>} sections configured slots
 * @param {Array<object>} probed modems reported by the serial probe (byInterface map)
 * @param {Map<string, string>} states slot -> chan_dongle state
 * @param {object} deps { exists, linkOf, isHealthy, isCall, disabled }
 * @returns {string[]} slots a new modem may take, lowest number first
 */
function findVacantSlots(sections, probed, states, deps) {
    const list = Array.isArray(probed) ? probed : [];
    const exists = deps && typeof deps.exists === 'function' ? deps.exists : () => false;
    const linkOf = deps && typeof deps.linkOf === 'function' ? deps.linkOf : value => value;
    const isHealthy = deps && typeof deps.isHealthy === 'function' ? deps.isHealthy : () => false;
    const isCall = deps && typeof deps.isCall === 'function' ? deps.isCall : () => false;
    const disabled = deps && typeof deps.disabled === 'function' ? deps.disabled : () => false;
    const stateOf = slot => (states && typeof states.get === 'function' ? states.get(slot) : undefined);
    const prefixOf = port => usbDevicePrefix(linkOf(port));

    const presentImeis = new Set();
    const liveByImei = new Map();
    const imeiByPrefix = new Map();
    for (const item of list) {
        const imei = String(item && item.imei || '').trim();
        if (imei) {
            presentImeis.add(imei);
            liveByImei.set(imei, item);
        }
        for (const value of Object.values((item && item.byInterface) || {})) {
            const prefix = prefixOf(value);
            if (prefix && imei) imeiByPrefix.set(prefix, imei);
        }
    }

    const healthyPrefixOwner = new Map();
    for (const [name, section] of sections) {
        if (!SLOT_RE.test(name) || !isHealthy(stateOf(name))) continue;
        for (const port of [section.audio, section.data]) {
            const prefix = prefixOf(port);
            if (prefix) healthyPrefixOwner.set(prefix, name);
        }
    }

    const vacant = [];
    for (const [slot, section] of sections) {
        if (!SLOT_RE.test(slot)) continue;
        if (disabled(section)) continue;
        const imei = String(section.imei || '').trim();
        if (imei && presentImeis.has(imei)) {
            // The same IMEI can be claimed by two sections after a shuffle; only
            // the one whose ports carry that modem keeps it.
            const live = liveByImei.get(imei);
            const sectionAudio = String(section.audio || '').trim();
            const liveAudio = String(live && live.audioPort || '').trim();
            const ownsIt = Boolean(sectionAudio && liveAudio && (
                sectionAudio === liveAudio || linkOf(sectionAudio) === linkOf(liveAudio)
            ));
            if (ownsIt) continue;
            const duplicate = [...sections.values()].some(other => (
                other !== section && String(other.imei || '').trim() === imei
                && String(other.audio || '').trim() === liveAudio
            ));
            if (!duplicate) continue;
            vacant.push(slot);
            continue;
        }
        if (isHealthy(stateOf(slot))) continue;
        if (isCall(stateOf(slot))) continue;
        const audio = String(section.audio || '').trim();
        const data = String(section.data || '').trim();
        const present = [audio, data].filter(port => port && exists(port));
        if (!present.length) {
            vacant.push(slot);
            continue;
        }
        const foreign = present.every(port => {
            const prefix = prefixOf(port);
            if (!prefix) return false;
            if (imei && imeiByPrefix.get(prefix) === imei) return false;
            const owner = healthyPrefixOwner.get(prefix);
            return Boolean(imeiByPrefix.get(prefix)) || Boolean(owner && owner !== slot);
        });
        if (foreign) vacant.push(slot);
    }
    return vacant.sort((a, b) => (
        Number(String(a).replace(/\D/g, '')) - Number(String(b).replace(/\D/g, ''))
    ));
}

module.exports = { findVacantSlots, usbDevicePrefix };
