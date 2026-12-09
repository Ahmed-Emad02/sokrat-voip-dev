#!/usr/bin/env node
'use strict';

/**
 * Install/upgrade-time adoption of modems that are plugged in but not yet in
 * dongle.conf.
 *
 * Under the manual lifecycle policy the running service never writes
 * dongle.conf on its own, so a freshly installed server with sticks already
 * attached shows only empty slots until someone clicks "Add" per modem. This
 * step runs only when an operator runs an installer or the upgrader, which is
 * itself the explicit operator action, and it is deliberately narrow:
 *
 *   - it fills reserved slots that are completely empty (no imei, imsi, audio
 *     or data), and reclaims a configured slot whose pins provably belong to
 *     other hardware (the stick it named was swapped out). The reservation rule
 *     is lib/dongle-vacancy, the same one the service runs;
 *   - it never creates a slot and never rewrites a slot whose pins could still
 *     be its own hardware;
 *   - a modem whose IMEI is already configured anywhere is left alone;
 *   - the audio/data pair comes from the exact USB interface topology table
 *     (lib/dongle-port-roles.js), and the data interface must have answered
 *     the AT probe; anything ambiguous is reported and skipped;
 *   - the serial probe already skips every interface of a modem owned by
 *     another process (chan_dongle included).
 *
 * Output: one `ADOPTED <slot> <imei> <audio> <data>` line per write, `SKIPPED
 * <imei> <reason>` per refused modem, and a final `SUMMARY {json}` line.
 * Exit status is 0 unless the run itself failed.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { parseConfiguredState, validateAddRequest, upsertSection } = require('../lib/dongle-provisioning');
const { candidateRoles, DEFAULT_PORT_ROLES } = require('../lib/dongle-port-roles');
const { readDongleSections, slotIntentionallyDisabled } = require('../lib/dongle-recovery');
const { findVacantSlots, usbDevicePrefix } = require('../lib/dongle-vacancy');

const SLOT_RE = /^dongle[0-9]+$/;

function parseArgs(argv) {
    const options = {
        conf: '/etc/asterisk/dongle.conf',
        rolesFile: '/etc/sokrat/dongle-port-roles.json',
        probeJson: null,
        runtimeSlots: null,
        dryRun: false
    };
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        const value = () => {
            if (i + 1 >= argv.length) throw new Error(`${arg} needs a value`);
            i += 1;
            return argv[i];
        };
        if (arg === '--conf') options.conf = value();
        else if (arg === '--roles-file') options.rolesFile = value();
        else if (arg === '--probe-json') options.probeJson = value();
        else if (arg === '--runtime-slots') options.runtimeSlots = value();
        else if (arg === '--dry-run') options.dryRun = true;
        else throw new Error(`Unknown argument: ${arg}`);
    }
    return options;
}

function loadRoles(file) {
    try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return { ...DEFAULT_PORT_ROLES, ...parsed };
        }
    } catch (_) { /* missing or invalid file: built-in table */ }
    return { ...DEFAULT_PORT_ROLES };
}

function probe(options) {
    const raw = options.probeJson
        ? fs.readFileSync(options.probeJson, 'utf8')
        : execFileSync('python3', [path.join(__dirname, 'probe-dongle-serial.py')], {
            encoding: 'utf8',
            // Many modems expose three serial ports each; 60s is too short on
            // an 8-20 modem PBX and made adoption silently skip.
            timeout: Number(process.env.SOKRAT_DONGLE_PROBE_TIMEOUT_MS) || 180000,
            maxBuffer: 1024 * 1024
        });
    const parsed = JSON.parse(String(raw || '[]'));
    return Array.isArray(parsed) ? parsed : [];
}

/** Slot names chan_dongle currently has a device for (any state but Stopped). */
function runtimeSlots(options) {
    if (options.runtimeSlots !== null) {
        return new Set(String(options.runtimeSlots).split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
    }
    let output = '';
    try {
        output = execFileSync('asterisk', ['-rx', 'dongle show devices'], { encoding: 'utf8', timeout: 10000 });
    } catch (_) {
        return new Set();
    }
    const busy = new Set();
    for (const line of output.split('\n')) {
        const cols = line.trim().split(/\s+/);
        if (SLOT_RE.test(String(cols[0] || '').toLowerCase()) && !/^stopped$/i.test(cols[2] || '')) {
            busy.add(cols[0].toLowerCase());
        }
    }
    return busy;
}

function realpath(port) {
    try { return fs.realpathSync(port); } catch (_) { return null; }
}

function emptySlots(conf, busy) {
    const full = readDongleSections(conf);
    return [...parseConfiguredState(conf)]
        .filter(([slot, section]) => SLOT_RE.test(slot)
            && !slotIntentionallyDisabled(full.get(slot))
            && ['imei', 'imsi', 'audio', 'data'].every(key => !section[key])
            && !busy.has(slot))
        .map(([slot]) => slot)
        .sort((a, b) => Number(a.slice(6)) - Number(b.slice(6)));
}

/** Slot -> chan_dongle state. `runtimeSlots` (tests/tools) marks slots healthy. */
function slotStates(options) {
    const states = new Map();
    if (options.runtimeSlots !== null) {
        for (const name of String(options.runtimeSlots).split(',').map(value => value.trim().toLowerCase()).filter(Boolean)) {
            states.set(name, 'Free');
        }
        return states;
    }
    let output = '';
    try {
        output = execFileSync('asterisk', ['-rx', 'dongle show devices'], { encoding: 'utf8', timeout: 10000 });
    } catch (_) {
        return states;
    }
    return parseDeviceStates(output);
}

/**
 * Slot -> State from `dongle show devices`. The table is fixed-width, so the
 * State column is cut at the header's offsets: splitting on whitespace would
 * land on Group ("0") and break multi-word states such as "Not connected".
 */
function parseDeviceStates(output) {
    const states = new Map();
    const lines = String(output || '').split('\n');
    const header = lines.find(line => /^\s*ID\s+Group\s+State\b/.test(line));
    if (!header) return states;
    const start = header.indexOf('State');
    const rssi = header.indexOf('RSSI', start);
    const end = rssi > start ? rssi : undefined;
    for (const line of lines) {
        if (line === header) continue;
        const slot = String(line.trim().split(/\s+/)[0] || '').toLowerCase();
        if (!SLOT_RE.test(slot)) continue;
        states.set(slot, line.slice(start, end).trim());
    }
    return states;
}

/** by-path link for a pinned port, so both sides name hardware the same way. */
let linkIndex = null;
function linkOf(port) {
    const value = String(port || '').trim();
    if (!value) return null;
    if (value.startsWith('/dev/serial/by-path/')) return value;
    if (linkIndex === null) {
        linkIndex = new Map();
        try {
            for (const name of fs.readdirSync('/dev/serial/by-path')) {
                const link = `/dev/serial/by-path/${name}`;
                const real = realpath(link);
                if (real) linkIndex.set(real, link);
            }
        } catch (_) { /* no by-path links on this host */ }
    }
    const real = realpath(value);
    return real ? linkIndex.get(real) || null : null;
}

/** Audio/data pair for one probed modem, or the reason it cannot be adopted. */
function resolvePair(entry, roles) {
    const pair = candidateRoles(entry, roles);
    if (!pair) return { reason: `no exact port-role topology for ${entry.product || 'unknown product'}` };
    const dataReal = realpath(pair.dataPort);
    const answered = (Array.isArray(entry.ports) ? entry.ports : [])
        .find(port => dataReal && realpath(port.port) === dataReal);
    if (!answered) return { reason: 'selected data interface did not answer the AT probe' };
    if (!realpath(pair.audioPort)) return { reason: 'audio interface link is missing' };
    return { audioPort: pair.audioPort, dataPort: pair.dataPort, baud: answered.baud };
}

function run(options) {
    const summary = { adopted: [], skipped: [], emptySlots: [], reclaimable: [], dryRun: options.dryRun };
    if (!fs.existsSync(options.conf)) {
        summary.skipped.push({ reason: `${options.conf} does not exist` });
        return summary;
    }
    linkIndex = null;
    const link = typeof options.linkOf === 'function' ? options.linkOf : linkOf;
    const roles = loadRoles(options.rolesFile);
    const modems = probe(options);
    const full = readDongleSections(options.conf);
    // Same rule as the running service: a slot whose pins provably belong to
    // other hardware is as good as empty, so a fresh install never keeps
    // retrying a stick that is no longer there.
    const empties = emptySlots(options.conf, runtimeSlots(options));
    const reclaimable = findVacantSlots(parseConfiguredState(options.conf), modems, slotStates(options), {
        exists: port => fs.existsSync(port),
        linkOf: link,
        isHealthy: state => /^(free|ready|registered|idle)\b/i.test(String(state || '')),
        isCall: state => /(active|ring|dialing|incoming|alerting|waiting|held)/i.test(String(state || '')),
        disabled: section => !section || slotIntentionallyDisabled(full.get(section.name))
    }).filter(slot => {
        // Blank reservations are filled through `empties` (which also honours
        // runtime-held slots); "reclaimed" means a configured slot is rewritten.
        const section = full.get(slot) || {};
        return ['imei', 'imsi', 'audio', 'data'].some(key => String(section[key] || '').trim());
    });
    const available = [...new Set([...empties, ...reclaimable])]
        .sort((a, b) => Number(a.slice(6)) - Number(b.slice(6)));
    summary.emptySlots = [...available];
    summary.reclaimable = [...reclaimable];
    const counts = new Map();
    for (const entry of modems) counts.set(entry.imei, (counts.get(entry.imei) || 0) + 1);

    // A reclaimed slot goes to the modem sitting on its pinned USB device when
    // that modem is here, so a stale identity is corrected in place instead of
    // the stick (and its SIM) moving to another slot's gains and routing.
    const prefixesOf = ports => new Set(ports.map(port => usbDevicePrefix(link(port))).filter(Boolean));
    const configured = parseConfiguredState(options.conf);
    const slotDevice = new Map(reclaimable.map(slot => {
        const section = configured.get(slot) || {};
        return [slot, prefixesOf([section.audio, section.data])];
    }));
    const modemDevice = entry => prefixesOf(Object.values((entry && entry.byInterface) || {}));
    const sitsOn = (entry, slot) => {
        const pins = slotDevice.get(slot);
        if (!pins || !pins.size) return false;
        return [...modemDevice(entry)].some(prefix => pins.has(prefix));
    };
    const pickSlot = entry => available.find(slot => sitsOn(entry, slot))
        || available.find(slot => !modems.some(other => other !== entry && sitsOn(other, slot)));

    for (const entry of modems) {
        const imei = String(entry && entry.imei || '').trim();
        const skip = reason => summary.skipped.push({ imei: imei || null, reason });
        if (!/^[0-9]{15}$/.test(imei)) { skip('no valid IMEI'); continue; }
        if (counts.get(entry.imei) !== 1) { skip('IMEI reported by more than one USB device'); continue; }
        const sections = parseConfiguredState(options.conf);
        const owner = [...sections.values()].find(section => section.imei === imei);
        if (owner) { skip(`already configured as ${owner.name}`); continue; }
        const pair = resolvePair(entry, roles);
        if (!pair.audioPort) { skip(pair.reason); continue; }
        const slot = pickSlot(entry);
        if (!slot) { skip('no empty slot left; add one from the dashboard'); continue; }
        const validation = validateAddRequest({
            slot, imei, imsi: entry.imsi, audioPort: pair.audioPort, dataPort: pair.dataPort, baud: pair.baud
        }, sections, [slot]);
        if (!validation.ok || !validation.fields) { skip(validation.error || 'slot is not fillable'); continue; }
        const index = available.indexOf(slot);
        if (index >= 0) available.splice(index, 1);
        const record = {
            slot, imei, imsi: validation.fields.imsi || '', audio: pair.audioPort, data: pair.dataPort,
            reclaimed: reclaimable.includes(slot)
        };
        if (!options.dryRun) record.backup = upsertSection(options.conf, slot, validation.fields).backup;
        summary.adopted.push(record);
    }
    return summary;
}

if (require.main === module) {
    try {
        const summary = run(parseArgs(process.argv.slice(2)));
        for (const item of summary.adopted) {
            console.log(`ADOPTED ${item.slot} ${item.imei} ${item.audio} ${item.data}`);
            if (item.reclaimed) console.log(`RECLAIMED ${item.slot} ${item.imei} (stale pins replaced)`);
        }
        for (const item of summary.skipped) console.log(`SKIPPED ${item.imei || '-'} ${item.reason}`);
        console.log(`SUMMARY ${JSON.stringify(summary)}`);
    } catch (error) {
        console.error(`dongle-adopt-present: ${error.message}`);
        process.exit(1);
    }
}

module.exports = { parseArgs, run, resolvePair, emptySlots, parseDeviceStates };
