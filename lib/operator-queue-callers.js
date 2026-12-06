'use strict';

const { getPhoneVariants } = require('./phone-normalization');

// Queue callers are phone numbers from Asterisk. The address book is keyed by
// the same variants used for inbound caller-ID, so reuse that matching here.
function contactNameForNumber(number, contactMap) {
    if (!contactMap || typeof contactMap.get !== 'function') return null;
    const raw = String(number == null ? '' : number).trim();
    if (!raw) return null;
    if (contactMap.has(raw)) return contactMap.get(raw);
    const digits = raw.replace(/\D/g, '');
    if (digits && contactMap.has(digits)) return contactMap.get(digits);
    if (typeof getPhoneVariants === 'function') {
        for (const variant of getPhoneVariants(raw)) {
            if (contactMap.has(variant)) return contactMap.get(variant);
        }
    }
    return null;
}

function enrichQueueSnapshot(snapshot, contactMap) {
    if (!snapshot || !Array.isArray(snapshot.queues)) return snapshot;
    return {
        ...snapshot,
        queues: snapshot.queues.map(queue => ({
            ...queue,
            waiting: (Array.isArray(queue.waiting) ? queue.waiting : []).map(waiter => ({
                ...waiter,
                name: contactNameForNumber(waiter.caller, contactMap)
            }))
        }))
    };
}

module.exports = { contactNameForNumber, enrichQueueSnapshot };
