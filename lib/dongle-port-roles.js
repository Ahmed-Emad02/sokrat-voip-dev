'use strict';

/**
 * Select serial roles from the interfaces actually exposed by one USB modem.
 * A product entry is valid only when one of its variants matches the complete
 * interface topology.  Product ID alone must never choose a pair.
 */
// Built-in topology table shared by the service and the install-time adopter.
// Each entry is matched against the complete USB interface topology. Never add
// a bare {audio, data} product rule: one product ID spans firmwares with
// different layouts. /etc/sokrat/dongle-port-roles.json overrides per product.
const DEFAULT_PORT_ROLES = Object.freeze({
    '12d1:1001': { variants: [{ interfaces: [0, 1, 2], audio: 1, data: 2 }] },
    '12d1:140c': { variants: [{ interfaces: [0, 2, 3], audio: 2, data: 3 }] },
    '12d1:14ac': { variants: [{ interfaces: [0, 3, 4], audio: 3, data: 4 }] },
    '12d1:1436': { variants: [{ interfaces: [0, 3, 4], audio: 3, data: 4 }] },
    // E173-class sticks in composite mode: serial interfaces 0/3/4 (0 = AT
    // control, 3 = PCM voice, 4 = AT data), verified on a live site where two
    // slots on this product run voice/SMS with audio=3, data=4.
    '12d1:1465': { variants: [{ interfaces: [0, 3, 4], audio: 3, data: 4 }] },
    '12d1:1506': { variants: [
        { interfaces: [0, 1, 2], audio: 1, data: 2 },
        { interfaces: [0, 2, 3], audio: 2, data: 3 }
    ] },
    '2c7c:0125': { variants: [] }
});

function interfaceNumbers(byInterface) {
    return [...byInterface.keys()].map(Number).filter(Number.isInteger).sort((a, b) => a - b);
}

function sameNumbers(a, b) {
    return a.length === b.length && a.every((value, index) => value === b[index]);
}

function validRole(variant, byInterface) {
    if (!variant || !Number.isInteger(variant.audio) || !Number.isInteger(variant.data)) return null;
    if (variant.audio === variant.data || !byInterface.has(variant.audio) || !byInterface.has(variant.data)) return null;
    return {
        audioPort: byInterface.get(variant.audio),
        dataPort: byInterface.get(variant.data),
        audioInterface: variant.audio,
        dataInterface: variant.data
    };
}

function topologyRole(roleEntry, byInterface) {
    const variants = Array.isArray(roleEntry)
        ? roleEntry
        : Array.isArray(roleEntry && roleEntry.variants) ? roleEntry.variants : [];
    const actual = interfaceNumbers(byInterface);
    for (const variant of variants) {
        const expected = Array.isArray(variant && variant.interfaces)
            ? variant.interfaces.map(Number).filter(Number.isInteger).sort((a, b) => a - b)
            : [];
        if (!expected.length || !sameNumbers(expected, actual)) continue;
        const role = validRole(variant, byInterface);
        if (role) return { ...role, topology: actual };
    }
    return null;
}

function observedRole(observed, byInterface) {
    if (!observed || !observed.audioPort || !observed.dataPort || observed.audioPort === observed.dataPort) return null;
    const links = new Set(byInterface.values());
    if (!links.has(observed.audioPort) || !links.has(observed.dataPort)) return null;
    return { audioPort: observed.audioPort, dataPort: observed.dataPort };
}

/**
 * Preserve a known-working pair first. For a new or unhealthy slot, select
 * only an exact topology variant; the conservative 0/1/2 default remains for
 * unlisted classic three-interface modems. Any other layout is unresolved.
 */
function resolveInterfaceRoles({ byInterface, roleEntry, observed, preserveObserved = false }) {
    const existing = preserveObserved ? observedRole(observed, byInterface) : null;
    if (existing) return { ...existing, source: 'existing-working' };

    const mapped = topologyRole(roleEntry, byInterface);
    if (mapped) return { ...mapped, source: 'topology' };

    const actual = interfaceNumbers(byInterface);
    if (sameNumbers(actual, [0, 1, 2])) {
        const fallback = validRole({ audio: 1, data: 2 }, byInterface);
        if (fallback) return { ...fallback, source: 'default:0/1/2' };
    }
    return { audioPort: null, dataPort: null, source: 'unresolved' };
}

/**
 * Resolve roles for a probed modem from its own USB interface topology.
 * The probe reports every tty of the device keyed by interface number, so a
 * tty that never answers AT (the PCM/audio port) can still be selected, and a
 * second AT port can never be mistaken for audio.
 * \return {{audioPort: string, dataPort: string, source: string} | null}
 */
function candidateRoles(candidate, roleTable) {
    const links = candidate && candidate.byInterface;
    if (!links || typeof links !== 'object') return null;
    const byInterface = new Map();
    for (const [key, value] of Object.entries(links)) {
        const number = Number(key);
        const port = String(value == null ? '' : value).trim();
        if (Number.isInteger(number) && port) byInterface.set(number, port);
    }
    if (!byInterface.size) return null;
    const product = String(candidate && candidate.product || '').trim().toLowerCase();
    const roleEntry = roleTable && product ? roleTable[product] : null;
    const resolved = resolveInterfaceRoles({ byInterface, roleEntry });
    return resolved.audioPort && resolved.dataPort
        ? { audioPort: resolved.audioPort, dataPort: resolved.dataPort, source: resolved.source }
        : null;
}

module.exports = { DEFAULT_PORT_ROLES, interfaceNumbers, topologyRole, observedRole, resolveInterfaceRoles, candidateRoles };
