'use strict';

/*
 * Bring a returning modem online as soon as its serial ports reappear.
 *
 * chan_dongle only re-scans stopped devices every `interval` seconds (15 by
 * default), so a modem reseated into its own port sat "Not connected" for up
 * to 15s after the kernel had it ready. When a configured slot's port comes
 * back, ask chan_dongle to connect it now with `dongle start <slot>`.
 *
 * The kick never changes intent: it is sent only while chan_dongle itself
 * reports the slot as desired=start / current=stop / "Not connected", which is
 * exactly the state its own next scan would start. Slots stopped on purpose,
 * slots already connecting or connected, and slots with calls are left alone.
 * Each return gets a few bounded attempts (the first open can lose the race
 * with the option driver); after that the normal scan takes over.
 */

const path = require('path');
const { slotIntentionallyDisabled } = require('./dongle-recovery');

const SLOT_RE = /^dongle\d+$/;
const BY_PATH_DIR = '/dev/serial/by-path/';
const KICK_OFFSETS_MS = [1500, 4000, 8000, 12000];

function parseDeviceState(output) {
    const fields = new Map();
    for (const line of String(output || '').split('\n')) {
        const match = /^\s*([^:]+?)\s*:\s*(.*?)\s*$/.exec(line);
        if (match) fields.set(match[1].toLowerCase(), match[2]);
    }
    return {
        device: String(fields.get('device') || '').toLowerCase(),
        state: fields.get('state') || '',
        current: String(fields.get('current device state') || '').toLowerCase(),
        desired: String(fields.get('desired device state') || '').toLowerCase(),
        channels: fields.get('calls/channels')
    };
}

/** { kick: true } only for the state chan_dongle's own scan would start. */
function kickDecision(parsed, slot) {
    if (!parsed || parsed.device !== slot) return { kick: false, done: true, reason: 'unknown device state' };
    if (parsed.desired !== 'start') return { kick: false, done: true, reason: `desired state is ${parsed.desired || 'unknown'}` };
    if (parsed.current !== 'stop') return { kick: false, done: true, reason: 'already connecting or connected' };
    if (!/^not connected\b/i.test(parsed.state)) return { kick: false, done: true, reason: `state is ${parsed.state || 'unknown'}` };
    if (parsed.channels !== undefined && parsed.channels !== '0') return { kick: false, done: true, reason: 'channels present' };
    return { kick: true, done: false, reason: 'stopped while meant to run' };
}

/** Configured, enabled slots whose stable by-path port is among `appearedLinks` (basenames). */
function slotsReturningOn(sections, appearedLinks) {
    const appeared = new Set((appearedLinks || []).map(link => path.basename(String(link))));
    const result = [];
    for (const [slot, section] of sections || []) {
        if (!SLOT_RE.test(slot) || slotIntentionallyDisabled(section)) continue;
        const ports = [section.audio, section.data].map(port => String(port || '').trim());
        if (ports.some(port => !port.startsWith(BY_PATH_DIR))) continue;
        if (ports.some(port => appeared.has(path.basename(port)))) result.push({ slot, ports });
    }
    return result;
}

function createHotplugKicker({
    run,
    exists,
    log = () => {},
    busy = () => false,
    schedule = (fn, ms) => { const timer = setTimeout(fn, ms); if (timer.unref) timer.unref(); return timer; },
    offsets = KICK_OFFSETS_MS
}) {
    const pending = new Set();

    async function attempt(slot, ports, index) {
        try {
            if (busy()) return true;                           // a provisioning pass owns the config right now
            if (!ports.every(port => exists(port))) return true; // interfaces still enumerating
            const decision = kickDecision(parseDeviceState(await run(`dongle show device state ${slot}`)), slot);
            if (decision.done) return false;
            const output = String(await run(`dongle start ${slot}`) || '').trim();
            log(`DONGLE-HOTPLUG: ${slot} is back on its port; asked chan_dongle to connect now (attempt ${index + 1}/${offsets.length}): ${output || 'no output'}`);
            return true;                                       // the next attempt confirms or retries
        } catch (error) {
            log(`DONGLE-HOTPLUG: ${slot} connect kick failed: ${error.message}`);
            return true;
        }
    }

    function kick(slot, ports) {
        if (!SLOT_RE.test(slot) || pending.has(slot)) return false;
        pending.add(slot);
        let index = 0;
        let elapsed = 0;
        const next = () => {
            if (index >= offsets.length) { pending.delete(slot); return; }
            const wait = Math.max(0, offsets[index] - elapsed);
            elapsed = offsets[index];
            schedule(async () => {
                const keepGoing = await attempt(slot, ports, index);
                index += 1;
                if (keepGoing) next();
                else pending.delete(slot);
            }, wait);
        };
        next();
        return true;
    }

    return { kick, pending: () => [...pending] };
}

module.exports = { KICK_OFFSETS_MS, parseDeviceState, kickDecision, slotsReturningOn, createHotplugKicker };
