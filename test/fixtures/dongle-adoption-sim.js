'use strict';

/**
 * Deterministic multi-modem adoption simulator.
 *
 * Runs the production adoption path from server.js unchanged in a VM with
 * injected hardware, config file, clock and timers:
 *   scheduleAutoAdopt -> adoptDiscoveredDongles -> runAdoptionPass
 *   -> probeUnconfiguredModems -> applyProvisionedSlots
 *   -> createDongleRuntime (real lib/dongle-recovery.js)
 *
 * The hardware model mirrors chan_dongle: a configured section starts on
 * `module reload chan_dongle.so`, reports "Not connected" while it opens its
 * ports, then "Not initialized" for the modem's boot time (the driver's whole
 * init sequence is one queued AT task, so safety() refuses fleet mutations
 * during it), then "Free". A reload only restarts a section whose config
 * changed.
 *
 * The serial probe model costs a fixed time per modem and enforces the
 * `timeout` option the production code passes to execFile, so a budget that is
 * too small for the bus fails exactly like the real ETIMEDOUT.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..', '..');
const provisioning = require(path.join(ROOT, 'lib', 'dongle-provisioning'));
const {
    readDongleSections, recoveryEligible, slotIntentionallyDisabled, createDongleRuntime
} = require(path.join(ROOT, 'lib', 'dongle-recovery'));
const { autoProvisionAllowed } = require(path.join(ROOT, 'lib', 'dongle-lifecycle-policy'));
const { nextFireAt } = require(path.join(ROOT, 'lib', 'dongle-hotplug'));
const { findVacantSlots } = require(path.join(ROOT, 'lib', 'dongle-vacancy'));

const HEALTHY = state => /^(free|ready|registered|idle)\b/i.test(String(state || ''));
const IN_CALL = state => /(outgoing|incoming|active|dialing|alerting|ring|waiting|held|busy|hook)/i.test(String(state || ''));
const POLICY = {
    mode: 'manual', autonomousRecovery: false, autoProvision: true,
    maxRecoveryAttempts: 3, backoffBaseMs: 60000, backoffMaxMs: 1800000, recoveryPauseMs: 1800000
};

function serverSource() {
    return fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
}

function sliceBetween(source, from, to) {
    const start = source.indexOf(from);
    if (start < 0) throw new Error(`anchor missing: ${from}`);
    const end = source.indexOf(to, start);
    if (end < 0) throw new Error(`end anchor missing: ${to}`);
    return source.slice(start, end);
}

async function flush() {
    for (let i = 0; i < 25; i += 1) await new Promise(resolve => setImmediate(resolve));
}

class AdoptionSim {
    constructor({ modems, config, perModemScanMs = 8000 }) {
        this.now = 0;
        this.timers = [];
        this.sequence = 0;
        this.errors = [];
        this.modems = modems.map(modem => ({ ...modem }));
        this.byPort = new Map();
        for (const modem of this.modems) {
            for (const port of Object.values(modem.byInterface)) this.byPort.set(port, modem);
        }
        this.perModemScanMs = perModemScanMs;
        this.probeFailures = 0;
        this.probeCalls = 0;
        this.failNextProbe = false;
        this.reloads = 0;
        this.audit = [];
        this.activeCall = null;
        this.directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dongle-adopt-sim-'));
        this.configPath = path.join(this.directory, 'dongle.conf');
        fs.writeFileSync(this.configPath, config);
        this.loaded = new Map();
        this.starts = new Map();
        this.scheduler = null;
        this._loadInitial();
        for (const modem of this.modems) {
            this.setTimeout(() => {
                modem.present = true;
                if (this.scheduler) this.scheduler.schedule('hotplug', { settleMs: 1200, waitForComplete: true });
            }, modem.appearAt);
        }
    }

    cleanup() {
        fs.rmSync(this.directory, { recursive: true, force: true });
    }

    _loadInitial() {
        for (const [slot, section] of readDongleSections(this.configPath)) {
            if (!/^dongle\d+$/.test(slot)) continue;
            this.loaded.set(slot, null);
            if (section.imei && section.audio && section.data) this._start(slot, section);
        }
    }

    _modemFor(imei) {
        return this.modems.find(modem => modem.imei === imei) || null;
    }

    _start(slot, section) {
        const modem = this._modemFor(String(section.imei || '').trim());
        if (!modem) {
            this.loaded.set(slot, null);
            return;
        }
        this.starts.set(slot, (this.starts.get(slot) || 0) + 1);
        this.loaded.set(slot, {
            imei: modem.imei,
            audio: String(section.audio || '').trim(),
            data: String(section.data || '').trim(),
            startedAt: this.now,
            bootUntil: this.now + modem.bootMs,
            stopped: false
        });
    }

    applyReload() {
        this.reloads += 1;
        const sections = readDongleSections(this.configPath);
        for (const slot of [...this.loaded.keys()]) if (!sections.has(slot)) this.loaded.delete(slot);
        for (const [slot, section] of sections) {
            if (!/^dongle\d+$/.test(slot)) continue;
            const previous = this.loaded.get(slot);
            if (!section.imei || !section.audio || !section.data) {
                this.loaded.set(slot, null);
                continue;
            }
            if (previous
                && previous.imei === String(section.imei).trim()
                && previous.audio === String(section.audio).trim()
                && previous.data === String(section.data).trim()) {
                continue; // module reload leaves an unchanged section running
            }
            this._start(slot, section);
        }
    }

    stateOf(slot) {
        const live = this.loaded.get(slot);
        if (!live) return 'Not connected';
        if (live.stopped) return 'Stopped';
        if (this.now < live.startedAt + 0.5) return 'Not connected';
        if (this.now < live.bootUntil) return 'Not initialized';
        return 'Free';
    }

    devicesTable() {
        const columns = [
            ['ID', 12], ['Group', 5], ['State', 10], ['RSSI', 4], ['Mode', 4], ['Submode', 7],
            ['Provider Name', 14], ['Model', 10], ['Firmware', 17], ['IMEI', 16], ['IMSI', 16], ['Number', 14]
        ];
        const line = values => columns.map(([, width], index) => String(values[index]).slice(0, width).padEnd(width)).join(' ');
        const rows = [line(columns.map(([name]) => name))];
        for (const [slot] of [...this.loaded].sort((a, b) => Number(a[0].slice(6)) - Number(b[0].slice(6)))) {
            const live = this.loaded.get(slot);
            rows.push(line([slot, 0, this.stateOf(slot), 0, 0, 0, 'NONE', 'E173', '-', live ? live.imei : '-', '-', '-']));
        }
        return `${rows.join('\n')}\n`;
    }

    detail(slot) {
        const state = this.stateOf(slot);
        const live = this.loaded.get(slot);
        const initializing = state === 'Not initialized';
        const inCall = this.callActive(slot);
        const fields = {
            Device: slot,
            State: state,
            Audio: live ? live.audio : '-',
            Data: live ? live.data : '-',
            IMEI: live ? live.imei : '-',
            IMSI: '-',
            'Current device state': live && live.stopped ? 'stop' : 'start',
            'Desired device state': live && live.stopped ? 'stop' : 'start',
            'Calls/Channels': inCall ? 1 : 0, Active: inCall ? 1 : 0, Held: 0, Dialing: 0, Alerting: 0, Incoming: 0,
            Waiting: 0, Releasing: 0, Initializing: 0,
            // chan_dongle enqueues the whole initialization as AT tasks.
            'Tasks in queue': initializing ? 1 : 0,
            'Commands in queue': initializing ? 8 : 0
        };
        return `${Object.entries(fields).map(([key, value]) => `  ${key} : ${value}`).join('\n')}\n`;
    }

    presentLinks() {
        const links = [];
        for (const modem of this.modems) {
            if (modem.present) links.push(...Object.values(modem.byInterface).map(port => path.basename(port)));
        }
        return links;
    }

    ownedImeis() {
        const owned = new Set();
        for (const live of this.loaded.values()) if (live && !live.stopped) owned.add(live.imei);
        return owned;
    }

    visibleModems() {
        const owned = this.ownedImeis();
        return this.modems.filter(modem => modem.present && !owned.has(modem.imei));
    }

    callActive(slot) {
        const call = this.activeCall;
        return Boolean(call && this.now >= call.startAt && this.now < call.endAt && (!slot || slot === (call.slot || 'dongle0')));
    }

    run = async command => {
        if (command === 'core show channels') {
            return this.callActive()
                ? `Dongle/${this.activeCall.slot || 'dongle0'}-0001 Up AppDial\n1 active channel\n`
                : '0 active channels\n0 active calls\n';
        }
        if (command === 'dongle show devices') return this.devicesTable();
        const detail = /^dongle show device state (dongle\d+)$/.exec(command);
        if (detail) return this.detail(detail[1]);
        if (command === 'module reload chan_dongle.so') {
            this.applyReload();
            return "Module 'chan_dongle.so' reloaded successfully.\n";
        }
        const stop = /^dongle stop (?:now|gracefully) (dongle\d+)$/.exec(command);
        if (stop) {
            const live = this.loaded.get(stop[1]);
            if (live) live.stopped = true;
            return `[${stop[1]}] Stop scheduled\n`;
        }
        const start = /^dongle start (dongle\d+)$/.exec(command);
        if (start) return `[${start[1]}] Start scheduled\n`;
        throw new Error(`unexpected Asterisk command: ${command}`);
    };

    setTimeout(fn, milliseconds) {
        const timer = { id: ++this.sequence, at: this.now + Math.max(0, milliseconds || 0), fn };
        this.timers.push(timer);
        return timer;
    }

    clearTimeout(timer) {
        if (!timer) return;
        const index = this.timers.indexOf(timer);
        if (index >= 0) this.timers.splice(index, 1);
    }

    sleep(milliseconds) {
        return new Promise(resolve => this.setTimeout(resolve, milliseconds));
    }

    async step(until) {
        let next = null;
        for (const timer of this.timers) {
            if (timer.at > until) continue;
            if (!next || timer.at < next.at || (timer.at === next.at && timer.id < next.id)) next = timer;
        }
        if (!next) {
            this.now = Math.min(until, this.now + 1000);
            return false;
        }
        this.timers.splice(this.timers.indexOf(next), 1);
        this.now = Math.max(this.now, next.at);
        try {
            const pending = next.fn();
            if (pending && typeof pending.then === 'function') pending.catch(error => this.errors.push(error));
        } catch (error) {
            this.errors.push(error);
        }
        await flush();
        return true;
    }

    async advance(untilMs = 240000, isDone = () => false) {
        let steps = 0;
        await flush();
        while (this.now < untilMs && steps < 50000) {
            steps += 1;
            await this.step(untilMs);
            if (isDone()) break;
        }
        await flush();
        return this;
    }
}

/**
 * Build one simulator wired to the production functions.
 * \param {{modems: Array, config: string, perModemScanMs?: number}} options
 */
function createAdoptionSim(options) {
    const sim = new AdoptionSim(options);
    const source = serverSource();

    // ── serial probe (production function + its timeout budget) ──────────
    const probeSource = source.includes('function dongleProbePortCount() {')
        ? sliceBetween(source, 'function dongleProbePortCount() {', '\nasync function countActiveChannels')
        : sliceBetween(source, 'async function probeUnconfiguredModems() {', '\nasync function countActiveChannels');
    const execFileAsync = async (command, args, execOptions) => {
        if (command !== 'python3') throw new Error(`unexpected exec: ${command}`);
        sim.probeCalls += 1;
        if (sim.failNextProbe) {
            sim.failNextProbe = false;
            sim.probeFailures += 1;
            await sim.sleep(25);
            const error = new Error('Command failed: python3 probe-dongle-serial.py\nETIMEDOUT');
            error.killed = true;
            error.signal = 'SIGTERM';
            throw error;
        }
        const visible = sim.visibleModems();
        const scanMs = visible.length * sim.perModemScanMs;
        if (scanMs > execOptions.timeout) {
            await sim.sleep(execOptions.timeout);
            sim.probeFailures += 1;
            const error = new Error('Command failed: python3 probe-dongle-serial.py\nETIMEDOUT');
            error.killed = true;
            error.signal = 'SIGTERM';
            throw error;
        }
        await sim.sleep(scanMs);
        return JSON.stringify(visible.map(modem => ({
            imei: modem.imei, imsi: modem.imsi, model: 'E173', baud: 115200,
            ports: Object.values(modem.byInterface).map(port => ({ port, baud: 115200 })),
            byInterface: modem.byInterface,
            audioPort: modem.audioPort,
            dataPort: modem.dataPort,
            simReady: true
        })));
    };
    const probeUnconfiguredModems = vm.runInNewContext(`${probeSource}\nprobeUnconfiguredModems;`, {
        execFileAsync,
        path,
        __dirname: ROOT,
        fs: { readdirSync: () => sim.presentLinks() },
        process: { env: {} },
        withTopologyPorts: candidates => candidates
    });

    // ── driver runtime and apply/settle ─────────────────────────────────
    const readStates = async () => new Map([...sim.loaded.keys()].map(slot => [slot, sim.stateOf(slot)]));
    const dongleRuntime = createDongleRuntime({
        configPath: sim.configPath,
        run: sim.run,
        readStates,
        isHealthy: HEALTHY,
        isCallState: IN_CALL,
        now: () => sim.now,
        audit: entry => sim.audit.push(entry),
        lifecyclePolicy: () => POLICY,
        usbTarget: slot => ({ device: `/fake/usb/${slot}` }),
        usbRebind: async () => 'fake-rebind'
    });
    const applySource = sliceBetween(source, 'async function applyProvisionedSlots(', '\n// ── Automatic adoption');
    const applyProvisionedSlots = vm.runInNewContext(`${applySource}\napplyProvisionedSlots;`, {
        dongleRuntime,
        dongleStates: readStates,
        isHealthyDongleState: HEALTHY,
        isCallStateValue: IN_CALL,
        DONGLE_APPLY_SETTLE_MS: 90000,
        Date: { now: () => sim.now },
        setTimeout: (fn, milliseconds) => sim.setTimeout(fn, milliseconds),
        io: { emit() {} },
        cachedDevicesOutput: null,
        lastDevicesOutputFetch: 0,
        cachedEnrichedDevices: null
    });

    // ── adoption pass ───────────────────────────────────────────────────
    const passSource = sliceBetween(source, 'async function runAdoptionPass(trigger) {', '\n/**');
    const backoff = new Map();
    let adoptContext = null;
    const passContext = {
        adoptionVerifying: new Map(),
        Date: { now: () => sim.now },
        adoptionRequestedDuringPass: () => Boolean(adoptContext && adoptContext.adoptQueued),
        DONGLE_MAX_AUTO_SLOTS: options.maxAutoSlots || 64,
        appendSection: provisioning.appendSection,
        buildSectionBlock: provisioning.buildSectionBlock,
        DONGLE_CONF_PATH: sim.configPath,
        fs,
        samePhysicalPort: (left, right) => Boolean(left) && left === right,
        liveSlotPorts: async slot => {
            const live = sim.loaded.get(slot);
            return { audio: live ? live.audio : null, data: live ? live.data : null };
        },
        adoptionPendingActivation: new Set(),
        readLifecyclePolicy: () => POLICY,
        autoProvisionAllowed,
        readDongleSections,
        slotIntentionallyDisabled,
        recoveryEligible,
        annotateCandidates: provisioning.annotateCandidates,
        planAdoption: provisioning.planAdoption,
        validateRefreshRequest: provisioning.validateRefreshRequest,
        buildReclaimFields: provisioning.buildReclaimFields,
        upsertSection: provisioning.upsertSection,
        isHealthyDongleState: HEALTHY,
        isCallStateValue: IN_CALL,
        dongleRuntime,
        appendDongleRestartAudit: entry => sim.audit.push(entry),
        scheduleAutoAdopt: (trigger, scheduleOptions) => sim.scheduler.schedule(trigger, scheduleOptions),
        adoptionBackoffActive: (slot, now = sim.now) => {
            const entry = backoff.get(slot);
            return Boolean(entry && entry.until > now);
        },
        noteAdoptionRollback: (slot, now = sim.now) => {
            backoff.set(slot, { failures: (backoff.get(slot)?.failures || 0) + 1, until: now + 60000 });
        },
        clearAdoptionBackoff: slot => backoff.delete(slot),
        probeUnconfiguredModems,
        dongleStates: readStates,
        findVacantSlots: (sections, probed, states) => findVacantSlots(sections, probed, states, {
            exists: port => sim.byPort.has(port) && sim.byPort.get(port).present,
            linkOf: port => port,
            isHealthy: HEALTHY,
            isCall: IN_CALL,
            disabled: slotIntentionallyDisabled
        }),
        pinningFieldsFor: async candidate => (candidate.audioPort && candidate.dataPort
            ? { audioPort: candidate.audioPort, dataPort: candidate.dataPort }
            : {}),
        repairPinningFields: async () => ({}),
        normalizeConfiguredSlots: async () => [],
        applyProvisionedSlots
    };
    const runAdoptionPass = vm.runInNewContext(`${passSource}\nrunAdoptionPass;`, passContext);

    // ── scheduler ───────────────────────────────────────────────────────
    const scheduleSource = sliceBetween(
        source, 'function scheduleAutoAdopt(trigger, options = {}) {',
        "\napp.get('/api/gsm-dongles/provision/auto'"
    );
    const adoptSource = sliceBetween(source, 'async function adoptDiscoveredDongles(', '\nlet autoAdoptFireAt = 0;');
    adoptContext = {
        autoProvisionAllowed,
        readLifecyclePolicy: () => POLICY,
        withProvisionLock: task => task(),
        runAdoptionPass,
        scheduleAutoAdopt: (trigger, scheduleOptions) => sim.scheduler.schedule(trigger, scheduleOptions)
    };
    // `var` so the pass can read the queued flag through the context object.
    const adoptDiscoveredDongles = vm.runInNewContext(`
var adoptInFlight=false, adoptQueued=false, autoAdoptTimer=null, autoAdoptFireAt=0, autoAdoptDeadline=0;
const AUTO_ADOPT_CAP_MS=15000, AUTO_ADOPT_QUIET_MS=1200;
${adoptSource}
adoptDiscoveredDongles;`, adoptContext);
    const scheduler = vm.runInNewContext(`
let autoAdoptTimer=null, autoAdoptFireAt=0, autoAdoptDeadline=0;
const AUTO_ADOPT_CAP_MS=15000, AUTO_ADOPT_QUIET_MS=1200;
${scheduleSource}
scheduleAutoAdopt;`, {
        readLifecyclePolicy: () => POLICY,
        autoProvisionAllowed,
        readAutoAdoptConfig: () => ({ enabled: true, settleSeconds: 45 }),
        nextFireAt,
        usbEnumerationPending: () => false,
        listSerialByPathLinks: () => sim.presentLinks(),
        adoptDiscoveredDongles,
        console: { log() {}, error(error) { sim.errors.push(error); } },
        setTimeout: (fn, milliseconds) => sim.setTimeout(fn, milliseconds),
        clearTimeout: timer => sim.clearTimeout(timer),
        Date: { now: () => sim.now },
        Math
    });
    sim.scheduler = { schedule: scheduler };
    sim.adopted = () => [...sim.loaded.entries()]
        .filter(([, live]) => live)
        .map(([slot, live]) => ({ slot, imei: live.imei, state: sim.stateOf(slot) }));
    return sim;
}

/** Config with `count` empty reserved slots and no hardware bindings. */
function emptyReservedConfig(count) {
    const slots = [];
    for (let index = 0; index < count; index += 1) {
        slots.push(`\n[dongle${index}]\ntxgain=3\nrxgain=3\nimei=\n`);
    }
    return `[general]\ninterval=15\n\n[defaults]\ncontext=from-dongle-custom\ninitstate=start\n${slots.join('')}`;
}

module.exports = { createAdoptionSim, emptyReservedConfig };
