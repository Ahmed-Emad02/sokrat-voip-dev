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
const { findVacantSlots } = require('../lib/dongle-vacancy');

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
            encoding: 'utf8', timeout: 60000, maxBuffer: 1024 * 1024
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
    for (const line of String(output).split('\n').slice(1)) {
        const cols = line.trim().split(/\s+/);
        const slot = String(cols[0] || '').toLowerCase();
        if (!SLOT_RE.test(slot)) continue;
        // The State column is padded/truncated ("Not connec"), which is enough
        // for the healthy/call tests both sides share.
        states.set(slot, String(line).trim().split(/\s{2,}/)[1] || cols[2] || '');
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
    const roles = loadRoles(options.rolesFile);
    const modems = probe(options);
    const full = readDongleSections(options.conf);
    // Same rule as the running service: a slot whose pins provably belong to
    // other hardware is as good as empty, so a fresh install never keeps
    // retrying a stick that is no longer there.
    const reclaimable = findVacantSlots(parseConfiguredState(options.conf), modems, slotStates(options), {
        exists: port => fs.existsSync(port),
        linkOf,
        isHealthy: state => /^(free|ready|registered|idle)\b/i.test(String(state || '')),
        isCall: state => /(active|ring|dialing|incoming|alerting|waiting|held)/i.test(String(state || '')),
        disabled: section => !section || slotIntentionallyDisabled(full.get(section.name))
    });
    const available = [...new Set([...emptySlots(options.conf, runtimeSlots(options)), ...reclaimable])]
        .sort((a, b) => Number(a.slice(6)) - Number(b.slice(6)));
    summary.emptySlots = [...available];
    summary.reclaimable = [...reclaimable];
    const counts = new Map();
    for (const entry of modems) counts.set(entry.imei, (counts.get(entry.imei) || 0) + 1);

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
        if (!available.length) { skip('no empty slot left; add one from the dashboard'); continue; }
        const slot = available[0];
        const validation = validateAddRequest({
            slot, imei, imsi: entry.imsi, audioPort: pair.audioPort, dataPort: pair.dataPort, baud: pair.baud
        }, sections, [slot]);
        if (!validation.ok || !validation.fields) { skip(validation.error || 'slot is not fillable'); continue; }
        available.shift();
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

module.exports = { parseArgs, run, resolvePair, emptySlots };
