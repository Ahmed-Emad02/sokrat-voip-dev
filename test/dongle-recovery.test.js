'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const provisioning = require('../lib/dongle-provisioning');
const { autoProvisionAllowed } = require('../lib/dongle-lifecycle-policy');
const { readDongleSections, slotIntentionallyDisabled, recoveryEligible, createDongleRuntime } = require('../lib/dongle-recovery');

const CONFIG = '[general]\ninterval=15\n[defaults]\ncontext=from-dongle-custom\n\n[dongle0]\nimei=123456789012345\nimsi=111111111111111\naudio=/dev/ttyUSB1\ndata=/dev/ttyUSB2\n\n[dongle1]\nimei=987654321098765\nimsi=222222222222222\naudio=/dev/ttyUSB4\ndata=/dev/ttyUSB5\n';
const healthy = state => /^(free|ready|registered|idle)\b/i.test(String(state || ''));
const inCall = state => /outgoing|incoming|active|dialing|ring|waiting|held|busy/i.test(String(state || ''));
// Recovery-behaviour tests opt in explicitly; the production default is manual.
const AUTONOMOUS_POLICY = { mode: 'autonomous', autonomousRecovery: true, maxRecoveryAttempts: 4, backoffBaseMs: 60000, backoffMaxMs: 1800000, recoveryPauseMs: 1800000 };

function stateOutput(slot, state, overrides = {}) {
    return Object.entries({
        Device: slot, State: state, 'Current device state': state === 'Stopped' ? 'stop' : 'start',
        'Desired device state': state === 'Stopped' ? 'stop' : 'start',
        'Calls/Channels': 0, Active: 0, Held: 0, Dialing: 0, Alerting: 0,
        Incoming: 0, Waiting: 0, Releasing: 0, Initializing: 0,
        'Tasks in queue': 0, 'Commands in queue': 0, ...overrides
    }).map(([key, value]) => `  ${key} : ${value}`).join('\n');
}

function fixture(t, content = CONFIG) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dongle-recovery-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const configPath = path.join(directory, 'dongle.conf');
    fs.writeFileSync(configPath, content);
    const f = {
        configPath, commands: [], audit: [], usb: [], time: 0, policy: AUTONOMOUS_POLICY,
        states: new Map([['dongle0', 'Not connected'], ['dongle1', 'Free']]),
        details: new Map(), channels: '0 active channels\n0 active calls\n',
        beforeCommand: null, commandResult: null, inventoryError: false,
        bytes: () => fs.readFileSync(configPath, 'utf8'),
        setConfig: value => fs.writeFileSync(configPath, value),
        mutations: () => f.commands.filter(command => !/^(core show|dongle show)/.test(command)),
        async tick(ms = 0, supplied = f.states) {
            f.time += ms;
            await f.runtime.watchdog(new Map(supplied));
        }
    };
    f.run = async command => {
        f.commands.push(command);
        if (f.beforeCommand) await f.beforeCommand(command);
        if (f.commandResult) {
            const result = f.commandResult(command);
            if (result !== undefined) return result;
        }
        if (command === 'core show channels') return f.channels;
        const detail = /^dongle show device state (dongle\d+)$/.exec(command);
        if (detail) return f.details.get(detail[1]) ?? stateOutput(detail[1], f.states.get(detail[1]));
        const stop = /^dongle stop (?:now|gracefully) (dongle\d+)$/.exec(command);
        if (stop) {
            f.states.set(stop[1], 'Stopped');
            f.details.delete(stop[1]);
            return `[${stop[1]}] Stop scheduled\n`;
        }
        const restart = /^dongle restart gracefully (dongle\d+)$/.exec(command);
        if (restart) return `[${restart[1]}] Restart scheduled\n`;
        if (command === 'module reload chan_dongle.so') return "Module 'chan_dongle.so' reloaded successfully.\n";
        throw new Error(`Unexpected fake CLI command: ${command}`);
    };
    f.runtime = createDongleRuntime({
        configPath, run: f.run,
        readStates: async () => {
            if (f.inventoryError) throw new Error('Inventory unavailable');
            return new Map(f.states);
        },
        isHealthy: healthy, isCallState: inCall, now: () => f.time,
        audit: entry => f.audit.push(entry),
        usbTarget: slot => ({ device: `/fake/usb/${slot}` }),
        usbRebind: async device => { f.usb.push(device); return 'fake-rebind'; },
        lifecyclePolicy: () => f.policy
    });
    return f;
}

for (const policy of ['initstate=stop', 'initstate=remove', 'disable=yes']) {
    test(`watchdog preserves ${policy}, empty placeholders and runtime ghosts`, async t => {
        const f = fixture(t, `[defaults]\n[dongle0]\nimei=123456789012345\n${policy}\n[dongle1]\nimei=\n`);
        f.states.set('dongle9', 'Not initialized');
        f.states.set('dongle1', 'Not connected');
        await f.tick();
        await f.tick(100000);
        await f.tick(200000);
        assert.deepEqual(f.mutations(), []);
        assert.deepEqual(f.usb, []);
    });
}

test('default lifecycle policy is inherited but explicit slot start overrides it', t => {
    const f = fixture(t, '[defaults]\ninitstate=stop\n[dongle0]\nimei=123456789012345\n[dongle1]\nimei=987654321098765\ninitstate=start\n');
    const sections = readDongleSections(f.configPath);
    assert.equal(recoveryEligible(sections.get('dongle0')), false);
    assert.equal(recoveryEligible(sections.get('dongle1')), true);
});

for (const replacement of ['[defaults]\n', '[defaults]\n[dongle0]\nimei=123456789012345\ninitstate=stop\n']) {
    test('removing or stopping a slot clears a partially completed recovery', async t => {
        const f = fixture(t);
        await f.tick();
        await f.tick(90001);
        assert.deepEqual(f.mutations(), ['dongle restart gracefully dongle0']);
        f.setConfig(replacement);
        await f.tick(120001);
        assert.deepEqual(f.usb, []);
        f.setConfig(CONFIG);
        await f.tick();
        assert.equal(f.mutations().length, 1, 'restored config gets a fresh grace period');
        await f.tick(90001);
        assert.equal(f.mutations().length, 2);
        assert.deepEqual(f.usb, []);
    });
}

test('watchdog recovers a configured unhealthy slot and a lost runtime row', async t => {
    const f = fixture(t);
    f.states.delete('dongle0');
    await f.tick();
    await f.tick(90001);
    assert.deepEqual(f.mutations(), ['dongle restart gracefully dongle0']);
    await f.tick(120001);
    assert.deepEqual(f.usb, ['/fake/usb/dongle0']);
    assert.equal(f.audit.filter(entry => entry.phase === 'restart').length, 1);
});

for (const busy of ['pbx', 'radio', 'sms', 'queue', 'unknown', 'inventory']) {
    test(`watchdog defers ${busy} state without a restart or USB rebind`, async t => {
        const f = fixture(t);
        await f.tick();
        if (busy === 'pbx') f.channels = 'Dongle/dongle1-0001 Up AppDial\n1 active channel\n';
        if (busy === 'radio') f.details.set('dongle0', stateOutput('dongle0', 'Not connected', { Releasing: 1 }));
        if (busy === 'sms') f.details.set('dongle1', stateOutput('dongle1', 'Outgoing SMS'));
        if (busy === 'queue') f.details.set('dongle0', stateOutput('dongle0', 'Not connected', { 'Tasks in queue': 1 }));
        if (busy === 'unknown') f.details.set('dongle0', 'Device: dongle0\nState: Not connected\n');
        if (busy === 'inventory') f.inventoryError = true;
        await f.tick(90001);
        await f.tick(120001);
        assert.deepEqual(f.mutations(), []);
        assert.deepEqual(f.usb, []);
        assert.ok(f.audit.some(entry => entry.phase === 'deferred'));
    });
}

test('USB stage rechecks live channels and operator intent rather than the old table', async t => {
    const f = fixture(t);
    await f.tick();
    await f.tick(90001);
    f.channels = 'Dongle/dongle1-0001 Up AppDial\n1 active channel\n';
    await f.tick(120001);
    assert.deepEqual(f.usb, []);
    f.channels = '0 active channels\n';
    f.beforeCommand = command => {
        if (command === 'dongle show device state dongle1') f.setConfig(CONFIG.replace('[dongle0]\n', '[dongle0]\ninitstate=stop\n'));
    };
    await f.tick();
    assert.deepEqual(f.usb, []);
    assert.equal(f.mutations().length, 1);
});

test('runtime desired stop is respected even with an unhealthy table label', async t => {
    const f = fixture(t);
    await f.tick();
    f.details.set('dongle0', stateOutput('dongle0', 'Not connected', { 'Desired device state': 'stop' }));
    await f.tick(90001);
    assert.deepEqual(f.mutations(), []);
});

test('failed restart acknowledgements never advance or log a successful recovery', async t => {
    const f = fixture(t);
    f.commandResult = command => command.startsWith('dongle restart') ? '[dongle0] Device not found\n' : undefined;
    await f.tick();
    await f.tick(90001);
    await f.tick(120001);
    assert.deepEqual(f.usb, []);
    assert.equal(f.audit.some(entry => entry.phase === 'restart'), false);
    assert.ok(f.audit.some(entry => entry.phase === 'failed' && /not found/.test(entry.error)));
});

test('rollback restores only affected fields and never unloads or stops another slot', async t => {
    const f = fixture(t);
    const other = f.bytes().slice(f.bytes().indexOf('[dongle1]'));
    const result = await f.runtime.rollbackSlot({ slot: 'dongle0', previous: { imsi: '333333333333333' }, source: 'test' });
    assert.equal(result.success, true);
    assert.equal(readDongleSections(f.configPath).get('dongle0').imsi, '333333333333333');
    assert.equal(f.bytes().slice(f.bytes().indexOf('[dongle1]')), other);
    assert.deepEqual(f.mutations(), ['dongle stop gracefully dongle0', 'module reload chan_dongle.so']);
    assert.equal(f.states.get('dongle1'), 'Free');
});

test('busy rollback remains pending, preserves config, then retries only its slot when idle', async t => {
    const f = fixture(t);
    f.details.set('dongle1', stateOutput('dongle1', 'Free', { Active: 1 }));
    const before = f.bytes();
    const result = await f.runtime.rollbackSlot({ slot: 'dongle0', previous: null, source: 'test' });
    assert.equal(result.pending, true);
    assert.equal(f.bytes(), before);
    assert.deepEqual(f.mutations(), []);
    f.details.clear();
    const retried = await f.runtime.retryPendingRollbacks();
    assert.equal(retried[0].success, true);
    assert.equal(readDongleSections(f.configPath).has('dongle0'), false);
    assert.equal(f.states.get('dongle0'), 'Stopped', 'a ghost may remain until natural daemon restart');
    assert.equal(f.states.get('dongle1'), 'Free');
    assert.deepEqual(f.mutations(), ['dongle stop gracefully dongle0', 'module reload chan_dongle.so']);
});

for (const failure of ['stop', 'reload', 'throw']) {
    test(`rollback surfaces ${failure} command failures without a success audit`, async t => {
        const f = fixture(t);
        f.commandResult = command => {
            if (failure === 'stop' && command.startsWith('dongle stop')) return '[dongle0] Device not found\n';
            if (failure === 'reload' && command.startsWith('module reload')) return "Module 'chan_dongle.so' could not be reloaded.\n";
            if (failure === 'throw' && command.startsWith('dongle stop')) throw new Error('CLI unavailable');
        };
        const result = await f.runtime.rollbackSlot({ slot: 'dongle0', previous: { imsi: '333333333333333' }, source: 'test' });
        assert.equal(result.success, false);
        assert.ok(result.error);
        assert.equal(f.audit.some(entry => entry.phase === 'slot_rolled_back'), false);
        if (failure !== 'reload') assert.equal(f.bytes(), CONFIG);
        assert.equal(f.audit.some(entry => entry.phase === 'conf_reloaded'), false);
        assert.equal(f.states.get('dongle1'), 'Free');
    });
}

test('a call appearing after the stop acknowledgement defers the actual config mutation', async t => {
    const f = fixture(t);
    f.beforeCommand = command => {
        if (command.startsWith('dongle stop')) f.channels = 'Dongle/dongle1-0001 Up AppDial\n1 active channel\n';
    };
    const result = await f.runtime.rollbackSlot({ slot: 'dongle0', previous: null, source: 'test' });
    assert.equal(result.pending, true);
    assert.equal(f.bytes(), CONFIG);
    assert.deepEqual(f.mutations(), ['dongle stop gracefully dongle0']);
});

// Execute the production adoption function in an isolated dependency context, not
// the server entry point (which would connect to databases, timers and hardware).
function adoptionPass(f, { normalize = false, normalizedItem = null, reclaim = false, repair = false, overrides = {} } = {}) {
    const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    const start = server.indexOf('async function runAdoptionPass(trigger) {');
    assert.ok(start >= 0, 'runAdoptionPass anchor must exist');
    const end = server.indexOf('\n/**', start);
    assert.ok(end > start, 'runAdoptionPass end anchor must exist');
    return vm.runInNewContext(`${server.slice(start, end)}\nrunAdoptionPass;`, {
        DONGLE_CONF_PATH: f.configPath,
        readLifecyclePolicy: () => f.policy,
        autoProvisionAllowed,
        readDongleSections, slotIntentionallyDisabled, recoveryEligible,
        annotateCandidates: provisioning.annotateCandidates,
        planAdoption: provisioning.planAdoption,
        validateRefreshRequest: provisioning.validateRefreshRequest,
        upsertSection: provisioning.upsertSection,
        isHealthyDongleState: healthy, isCallStateValue: inCall,
        dongleRuntime: f.runtime,
        appendDongleRestartAudit: entry => f.audit.push(entry),
        scheduleAutoAdopt: () => ({ scheduledInMs: 1000 }),
        adoptionBackoffActive: slot => Boolean(f.backoff && f.backoff.has(slot) && f.backoff.get(slot) > Date.now()),
        noteAdoptionRollback: slot => { if (f.backoff) f.backoff.set(slot, Date.now() + 60000); },
        clearAdoptionBackoff: slot => { if (f.backoff) f.backoff.delete(slot); },
        probeUnconfiguredModems: async () => normalize || repair ? [] : [{ imei: reclaim ? '555555555555555' : '123456789012345', imsi: '444444444444444' }],
        dongleStates: async () => new Map(f.states),
        findVacantSlots: () => reclaim ? ['dongle0'] : [],
        pinningFieldsFor: async () => reclaim ? { audioPort: '/dev/ttyUSB8', dataPort: '/dev/ttyUSB9' } : {},
        repairPinningFields: async candidate => repair && candidate.slot === 'dongle0' ? { audioPort: '/dev/ttyUSB8', dataPort: '/dev/ttyUSB9' } : {},
        normalizeConfiguredSlots: async () => {
            if (!normalize) return [];
            if (normalizedItem) {
                provisioning.upsertSection(f.configPath, 'dongle0', normalizedItem.write);
                return [{ slot: 'dongle0', previous: normalizedItem.previous, respelledOnly: normalizedItem.respelledOnly }];
            }
            provisioning.upsertSection(f.configPath, 'dongle0', { audio: '/dev/ttyUSB9' });
            return [{ slot: 'dongle0', previous: { audio: '/dev/ttyUSB1' } }];
        },
        applyProvisionedSlots: async (slots, source, authority) => {
            const result = await f.runtime.reloadConfiguration(slots, 'test:apply', authority);
            return { reloaded: result.success, states: new Map(f.states), failed: [{ slot: 'dongle0', state: 'Not connected' }] };
        },
        ...overrides
    });
}

for (const normalize of [false, true]) {
    test(`production adoption ${normalize ? 'normalization' : 'refresh'} rollback keeps unrelated slot intact`, async t => {
        const f = fixture(t);
        const result = await adoptionPass(f, { normalize })('test');
        assert.equal(result.success, true);
        assert.equal(result.rolledBack.length, 1);
        assert.equal(result.rolledBack[0].slot, 'dongle0');
        const section = readDongleSections(f.configPath).get('dongle0');
        assert.equal(section.imsi, '111111111111111');
        assert.equal(section.audio, '/dev/ttyUSB1');
        assert.equal(f.states.get('dongle1'), 'Free');
        assert.deepEqual(f.mutations(), ['module reload chan_dongle.so', 'dongle stop gracefully dongle0', 'module reload chan_dongle.so']);
    });
}
test('production adoption reports pending rollback when another slot becomes busy after apply', async t => {
    const f = fixture(t);
    f.beforeCommand = command => {
        if (command === 'module reload chan_dongle.so') f.details.set('dongle1', stateOutput('dongle1', 'Outgoing SMS'));
    };
    const result = await adoptionPass(f)('test');
    assert.equal(result.success, false);
    assert.equal(result.pendingRollback.length, 1);
    assert.equal(result.rolledBack.length, 0);
    assert.equal(readDongleSections(f.configPath).get('dongle0').imsi, '444444444444444');
    assert.deepEqual(f.mutations(), ['module reload chan_dongle.so']);
});

test('production reclaim failure restores the original empty reserved section', async t => {
    const f = fixture(t, CONFIG.replace(/imei=123456789012345\nimsi=111111111111111\naudio=\/dev\/ttyUSB1\ndata=\/dev\/ttyUSB2/, 'imei='));
    const result = await adoptionPass(f, { reclaim: true })('test');
    assert.equal(result.success, true);
    assert.equal(result.rolledBack.length, 1);
    const section = readDongleSections(f.configPath).get('dongle0');
    assert.ok(section);
    assert.equal(recoveryEligible(section), false);
    assert.equal(f.states.get('dongle1'), 'Free');
    assert.deepEqual(f.mutations(), ['module reload chan_dongle.so', 'dongle stop gracefully dongle0', 'module reload chan_dongle.so']);
});

test('production repair failure restores only the affected port fields', async t => {
    const f = fixture(t);
    const result = await adoptionPass(f, { repair: true })('test');
    assert.equal(result.success, true);
    assert.equal(result.rolledBack.length, 1);
    const section = readDongleSections(f.configPath).get('dongle0');
    assert.equal(section.audio, '/dev/ttyUSB1');
    assert.equal(section.data, '/dev/ttyUSB2');
    assert.equal(section.imsi, '111111111111111');
    assert.equal(f.states.get('dongle1'), 'Free');
});

test('configuration reload preserves an unrelated runtime-only stop intent', async t => {
    const f = fixture(t);
    f.states.set('dongle1', 'Stopped');
    const result = await f.runtime.reloadConfiguration(['dongle0'], 'test');
    assert.equal(result.pending, true);
    assert.match(result.reason, /stopped at runtime/);
    assert.deepEqual(f.mutations(), []);
    assert.equal(f.states.get('dongle1'), 'Stopped');
});

test('unknown detail state is not made safe by zero numeric counters', async t => {
    const f = fixture(t);
    f.details.set('dongle0', stateOutput('dongle0', 'Unknown'));
    const result = await f.runtime.safety(['dongle0']);
    assert.equal(result.safe, false);
    assert.match(result.reason, /Unknown/);
});

function manualAddHandler(f, apply, candidates = []) {
    const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    const start = server.indexOf("app.post('/api/gsm-dongles/provision/add'");
    assert.ok(start >= 0, 'provision/add anchor must exist');
    const end = server.indexOf('// API Endpoint to reload specific dongle', start);
    assert.ok(end > start, 'provision/add end anchor must exist');
    let handler;
    const auth = () => {};
    const root = () => {};
    const helpers = server.slice(server.indexOf('function withTopologyPorts('), server.indexOf('/** Ports to pin for a configured-but-unbound'));
    vm.runInNewContext(helpers + '\nconst probeUnconfiguredModems = () => withTopologyPorts(candidates);\n' + server.slice(start, end), {
        app: { post(route, actualAuth, actualRoot, callback) {
            assert.equal(actualAuth, auth);
            assert.equal(actualRoot, root);
            handler = callback;
        } },
        requireAuth: auth, requireDongleRoot: root,
        canonicalPortPath: value => String(value || '').trim(),
        DONGLE_CONF_PATH: f.configPath,
        readDongleSections,
        validateAddRequest: provisioning.validateAddRequest,
        appendSection: provisioning.appendSection,
        upsertSection: provisioning.upsertSection,
        slotIntentionallyDisabled,
        candidates,
        fs: { realpathSync: port => port },
        candidateRoles: require('../lib/dongle-port-roles').candidateRoles,
        portRoles: () => ({ '12d1:1506': { variants: [{ interfaces: [0, 2, 3], audio: 2, data: 3 }] } }),
        stablePortLink: port => port,
        withProvisionLock: task => task(),
        appendDongleRestartAudit: entry => f.audit.push(entry),
        dongleRuntime: f.runtime,
        applyProvisionedSlots: apply
    });
    return handler;
}

for (const busy of [false, true]) {
    test(`manual add catch ${busy ? 'reports pending cleanup' : 'removes only its failed section'} without unloading the module`, async t => {
        const f = fixture(t);
        const handler = manualAddHandler(f, async () => {
            if (busy) f.details.set('dongle1', stateOutput('dongle1', 'Outgoing SMS'));
            throw new Error('Apply transport failed');
        });
        let response;
        const res = { status() { return this; }, json(value) { response = value; return this; } };
        await handler({ body: {
            slot: 'dongle2', imei: '555555555555555',
            audioPort: '/dev/ttyUSB8', dataPort: '/dev/ttyUSB9'
        } }, res);
        assert.equal(response.success, false);
        assert.match(response.error, /Apply transport failed/);
        assert.equal(readDongleSections(f.configPath).has('dongle2'), busy);
        assert.equal(response.pendingRollback.length, busy ? 1 : 0);
        assert.equal(f.states.get('dongle1'), 'Free');
        assert.deepEqual(f.mutations(), busy ? [] : ['module reload chan_dongle.so']);
    });
}

test('empty-port Add fills a reservation and a failed activation restores it', async t => {
    const reserved = CONFIG + '\n[dongle2]\nimei=\nrxgain=7\n';
    const ports = { 0: '/dev/serial/by-path/if0', 2: '/dev/serial/by-path/if2', 3: '/dev/serial/by-path/if3' };
    const imei = '555555555555555';
    const modem = { imei, product: '12d1:1506', byInterface: ports,
        ports: [{ port: ports[0], baud: 115200 }, { port: ports[3], baud: 57600 }] };
    for (const fail of [false, true]) {
        const f = fixture(t, reserved);
        const add = manualAddHandler(f, async () => {
            const slot = readDongleSections(f.configPath).get('dongle2');
            assert.equal(slot.imei, imei);
            assert.equal(slot.audio, ports[2]);
            assert.equal(slot.data, ports[3]);
            assert.equal(slot.baud, '57600');
            assert.equal(slot.rxgain, '7');
            return { failed: fail ? [{ slot: 'dongle2', state: 'Not connected' }] : [] };
        }, [modem]);
        let response;
        await add({ body: { imei } }, { status() { return this; }, json(value) { response = value; } });
        assert.equal(response.success, !fail, response.error);
        assert.equal(response.slot, 'dongle2');
        if (fail) assert.equal(f.bytes(), reserved);
    }
});

test('Add does not write a partial override or guess roles when the data interface did not answer', async t => {
    const imei = '555555555555555';
    const ports = { 0: '/dev/serial/by-path/if0', 2: '/dev/serial/by-path/if2', 3: '/dev/serial/by-path/if3' };
    const modem = { imei, product: '12d1:1506', byInterface: ports, ports: [{ port: ports[0], baud: 115200 }] };
    for (const body of [{ imei, audioPort: '/dev/ttyUSB42' }, { imei }]) {
        const f = fixture(t);
        const add = manualAddHandler(f, () => assert.fail('unexpected apply'), [modem]);
        let status;
        await add({ body }, { status(value) { status = value; return this; }, json() {} });
        assert.equal(status, 400);
        assert.equal(f.bytes(), CONFIG);
        assert.deepEqual(f.mutations(), []);
    }
});

test('USB recovery also defers new SMS work and unreadable live state', async t => {
    const f = fixture(t);
    await f.tick();
    await f.tick(90001);
    f.details.set('dongle0', stateOutput('dongle0', 'Outgoing SMS'));
    await f.tick(120001);
    assert.deepEqual(f.usb, []);
    f.details.set('dongle0', 'Unknown CLI response');
    await f.tick();
    assert.deepEqual(f.usb, []);
    f.details.clear();
    await f.tick();
    assert.deepEqual(f.usb, ['/fake/usb/dongle0']);
});

test('watchdog checks config again after the last safety query before a restart', async t => {
    const f = fixture(t);
    await f.tick();
    f.beforeCommand = command => {
        if (command === 'dongle show device state dongle1') f.setConfig(CONFIG.replace('[dongle0]\n', '[dongle0]\ndisable=yes\n'));
    };
    await f.tick(90001);
    assert.deepEqual(f.mutations(), []);
    assert.deepEqual(f.usb, []);
});

test('production adoption surfaces a rejected targeted stop instead of reporting rollback success', async t => {
    const f = fixture(t);
    f.commandResult = command => command.startsWith('dongle stop') ? '[dongle0] Device not found\n' : undefined;
    const result = await adoptionPass(f)('test');
    assert.equal(result.success, false);
    assert.equal(result.rolledBack.length, 0);
    assert.equal(result.rollbackFailures.length, 1);
    assert.match(result.rollbackFailures[0].error, /not found/);
    assert.equal(f.audit.some(entry => entry.phase === 'slot_rolled_back'), false);
    assert.equal(f.states.get('dongle1'), 'Free');
});

test('operator stop cancels pending rollback without overwriting newer config intent', async t => {
    const f = fixture(t);
    f.channels = 'Dongle/dongle1-0001 Up AppDial\n1 active channel\n';
    assert.equal((await f.runtime.rollbackSlot({ slot: 'dongle0', previous: null, source: 'test' })).pending, true);
    const stopped = CONFIG.replace('[dongle0]\n', '[dongle0]\ninitstate=stop\n');
    f.setConfig(stopped);
    f.channels = '0 active channels\n';
    const result = await f.runtime.retryPendingRollbacks();
    assert.equal(result[0].skipped, true);
    assert.equal(f.bytes(), stopped);
    assert.deepEqual(f.mutations(), []);
    assert.deepEqual(await f.runtime.retryPendingRollbacks(), []);
});

test('pending deletion never deletes a replacement assignment made by the operator', async t => {
    const f = fixture(t);
    f.channels = 'Dongle/dongle1-0001 Up AppDial\n1 active channel\n';
    assert.equal((await f.runtime.rollbackSlot({ slot: 'dongle0', source: 'test' })).pending, true);
    const replacement = CONFIG.replace('imei=123456789012345', 'imei=555555555555555');
    f.setConfig(replacement);
    f.channels = '0 active channels\n';
    const result = await f.runtime.retryPendingRollbacks();
    assert.equal(result[0].skipped, true);
    assert.equal(f.bytes(), replacement);
    assert.deepEqual(f.mutations(), []);
});

test('deferred reload after committed rollback cannot repeat removal of a newly created slot', async t => {
    const f = fixture(t);
    f.beforeCommand = command => {
        if (command === 'core show channels' && !readDongleSections(f.configPath).has('dongle0')) {
            f.details.set('dongle1', stateOutput('dongle1', 'Outgoing SMS'));
        }
    };
    const result = await f.runtime.rollbackSlot({ slot: 'dongle0', source: 'test' });
    assert.equal(result.pending, true);
    assert.equal(result.configRestored, true);
    assert.equal(readDongleSections(f.configPath).has('dongle0'), false);
    const replacement = CONFIG.replace('imei=123456789012345', 'imei=555555555555555');
    f.setConfig(replacement);
    f.beforeCommand = null;
    f.details.clear();
    const retried = await f.runtime.retryPendingRollbacks();
    assert.equal(retried[0].success, true);
    assert.equal(f.bytes(), replacement);
    assert.deepEqual(f.mutations(), ['dongle stop gracefully dongle0', 'module reload chan_dongle.so']);
});

test('a disabled unrelated slot is not restarted by a config-only rollback reload', async t => {
    const f = fixture(t, CONFIG.replace('[dongle1]\n', '[dongle1]\ndisable=yes\n'));
    f.states.set('dongle1', 'Stopped');
    const result = await f.runtime.reloadConfiguration(['dongle0'], 'test');
    assert.equal(result.pending, true);
    assert.deepEqual(f.mutations(), []);
});

// Fully manual operator: no restarts and no automatic adoption (autoProvision off).
const MANUAL_POLICY = { mode: 'manual', autonomousRecovery: false, autoProvision: false };
// Provisioning-only authority: no restarts/resets, but adoption may write,
// reload and roll back dongle.conf on its own.
const PROVISION_POLICY = { mode: 'manual', autonomousRecovery: false, autoProvision: true };

test('automatic reload loses authority during awaited safety checks; explicit reload still works', async t => {
    const f = fixture(t);
    f.beforeCommand = () => { f.policy = MANUAL_POLICY; };
    const result = await f.runtime.reloadConfiguration(['dongle0'], 'auto:test', { autonomous: true });
    assert.equal(result.pending, true);
    assert.deepEqual(f.mutations(), []);
    assert.equal((await f.runtime.reloadConfiguration(['dongle0'], 'operator')).success, true);
    assert.deepEqual(f.mutations(), ['module reload chan_dongle.so']);
});

test('automatic pending rollback remains read-only after policy revocation', async t => {
    const f = fixture(t);
    f.details.set('dongle1', stateOutput('dongle1', 'Active', { Active: 1 }));
    assert.equal((await f.runtime.rollbackSlot({ slot: 'dongle0', source: 'auto:test', autonomous: true })).pending, true);
    f.details.clear();
    f.policy = MANUAL_POLICY;
    for (let i = 0; i < 3; i++) {
        const [result] = await f.runtime.retryPendingRollbacks();
        assert.equal(result.pending, true);
        assert.equal(result.slot, 'dongle0');
    }
    assert.deepEqual(f.mutations(), []);
    assert.equal(f.bytes(), CONFIG);
    f.policy = AUTONOMOUS_POLICY;
    const [result] = await f.runtime.retryPendingRollbacks();
    assert.equal(result.success, true);
    assert.deepEqual(f.mutations(), ['dongle stop gracefully dongle0', 'module reload chan_dongle.so']);
});

test('policy-deferred rollback snapshots before an intervening operator edit', async t => {
    const f = fixture(t);
    f.policy = MANUAL_POLICY;
    assert.equal((await f.runtime.rollbackSlot({ slot: 'dongle0', source: 'auto:test', autonomous: true })).pending, true);
    f.setConfig(CONFIG.replace('imei=123456789012345', 'imei=555555555555555'));
    f.policy = AUTONOMOUS_POLICY;
    const [result] = await f.runtime.retryPendingRollbacks();
    assert.equal(result.skipped, true);
    assert.match(result.reason, /changed/);
    assert.match(f.bytes(), /imei=555555555555555/);
    assert.deepEqual(f.mutations(), []);
});

test('explicit operator pending rollback remains allowed in manual mode', async t => {
    const f = fixture(t);
    f.policy = MANUAL_POLICY;
    f.details.set('dongle1', stateOutput('dongle1', 'Active', { Active: 1 }));
    assert.equal((await f.runtime.rollbackSlot({ slot: 'dongle0', source: 'operator' })).pending, true);
    f.details.clear();
    assert.equal((await f.runtime.retryPendingRollbacks())[0].success, true);
    assert.deepEqual(f.mutations(), ['dongle stop gracefully dongle0', 'module reload chan_dongle.so']);
});

test('autoProvision alone authorizes adoption reload and rollback, never recovery restarts', async t => {
    const f = fixture(t);
    f.policy = PROVISION_POLICY;
    // Activation half of an adoption: must reload when only provisioning is allowed.
    assert.equal((await f.runtime.reloadConfiguration(['dongle0'], 'auto:test', { autonomous: true })).success, true);
    // Undo half: an adopted section must be restorable, not deferred forever.
    const rollback = await f.runtime.rollbackSlot({ slot: 'dongle0', source: 'auto:test', autonomous: true });
    assert.equal(rollback.pending, undefined);
    assert.equal(rollback.success, true);
    assert.deepEqual(f.mutations(), [
        'module reload chan_dongle.so', 'dongle stop gracefully dongle0', 'module reload chan_dongle.so'
    ]);
    // Restart/reset recovery is still gated on autonomousRecovery.
    const before = f.mutations().length;
    await f.tick();
    assert.equal(f.mutations().length, before);
});

test('automatic rollback rechecks authority after safety and after targeted stop', async t => {
    for (const revokeAt of ['safety', 'stop']) {
        const f = fixture(t);
        f.beforeCommand = command => {
            if ((revokeAt === 'safety' && command.startsWith('dongle show')) ||
                (revokeAt === 'stop' && command.startsWith('dongle stop'))) f.policy = MANUAL_POLICY;
        };
        const result = await f.runtime.rollbackSlot({ slot: 'dongle0', source: 'auto:test', autonomous: true });
        assert.equal(result.pending, true);
        assert.equal(f.bytes(), CONFIG);
        assert.deepEqual(f.mutations(), revokeAt === 'stop' ? ['dongle stop gracefully dongle0'] : []);
    }
});

test('automatic adoption rechecks authority after modem probe and idle awaits', async t => {
    for (const revokeAt of ['probe', 'idle']) {
        const f = fixture(t);
        let idleQueries = 0;
        if (revokeAt === 'idle') f.beforeCommand = command => {
            if (command === 'core show channels' && ++idleQueries === 2) f.policy = MANUAL_POLICY;
        };
        const overrides = revokeAt === 'probe' ? { probeUnconfiguredModems: async () => {
            f.policy = MANUAL_POLICY;
            return [{ imei: '123456789012345', imsi: '444444444444444' }];
        } } : {};
        const result = await adoptionPass(f, { overrides })('hotplug');
        assert.equal(result.policyRevoked, true);
        assert.equal(f.bytes(), CONFIG);
        assert.deepEqual(f.mutations(), []);
        assert.equal(result.retryInMs, null);
    }
});

test('production normalization retains completed metadata but never writes after revocation', async t => {
    const f = fixture(t);
    f.states.set('dongle0', 'Free');
    const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    const start = server.indexOf('async function normalizeConfiguredSlots(');
    const end = server.indexOf('\nasync function dongleStates()', start);
    const fn = vm.runInNewContext(`${server.slice(start, end)}\nnormalizeConfiguredSlots;`, {
        DONGLE_CONF_PATH: f.configPath, recoveryEligible, readDongleSections,
        isHealthyDongleState: healthy, upsertSection: provisioning.upsertSection,
        liveSlotPorts: async () => ({ audio: '/dev/ttyUSB8', data: '/dev/ttyUSB9' }),
        liveSlotIdentity: async () => ({}),
        pinningFieldsFor: async () => ({ audioPort: '/dev/ttyUSB8', dataPort: '/dev/ttyUSB9' }),
        samePhysicalPort: () => false,
        dongleRuntime: f.runtime, appendDongleRestartAudit: () => {}
    });
    f.beforeCommand = () => { f.policy = MANUAL_POLICY; };
    const result = await fn(readDongleSections(f.configPath), new Map(f.states), () => f.policy !== MANUAL_POLICY);
    assert.equal(result.length, 0);
    assert.equal(f.bytes(), CONFIG);
    assert.deepEqual(f.mutations(), []);
});

test('unreadable rollback snapshot reports failure instead of escaping the scheduler', async t => {
    const f = fixture(t);
    fs.unlinkSync(f.configPath);
    const result = await f.runtime.rollbackSlot({ slot: 'dongle0', source: 'auto:test', autonomous: true });
    assert.equal(result.success, false);
    assert.match(result.error, /ENOENT/);
    assert.deepEqual(f.mutations(), []);
});

// Regression: a slot pinned to raw /dev/ttyUSBn was respelled to its by-path
// link, the slow modem was not healthy within the apply window, the rollback
// restored ttyUSBn and the next pass respelled it again: an endless
// sync -> reload -> rollback -> reload loop that kept the modem disconnected.
const BY_PATH_AUDIO = '/dev/serial/by-path/pci-0000:00:14.0-usb-0:14.4.3:1.1-port0';
const BY_PATH_DATA = '/dev/serial/by-path/pci-0000:00:14.0-usb-0:14.4.3:1.2-port0';

test('a pure port respelling is kept, not rolled back, when the modem is slow to settle', async t => {
    const f = fixture(t);
    const result = await adoptionPass(f, {
        normalize: true,
        normalizedItem: {
            write: { audio: BY_PATH_AUDIO, data: BY_PATH_DATA },
            previous: { audio: '/dev/ttyUSB1', data: '/dev/ttyUSB2' },
            respelledOnly: true
        }
    })('test');
    assert.equal(result.rolledBack.length, 0);
    assert.ok(result.skipped.some(item => item.slot === 'dongle0' && /respelling kept/.test(item.reason)));
    const section = readDongleSections(f.configPath).get('dongle0');
    assert.equal(section.audio, BY_PATH_AUDIO);
    assert.equal(section.data, BY_PATH_DATA);
    // One reload to apply, no second reload to undo it.
    assert.deepEqual(f.mutations(), ['module reload chan_dongle.so']);
});

test('a respelling with an IMSI sync rolls back only the IMSI', async t => {
    const f = fixture(t);
    const result = await adoptionPass(f, {
        normalize: true,
        normalizedItem: {
            write: { audio: BY_PATH_AUDIO, data: BY_PATH_DATA, imsi: '999999999999999' },
            previous: { audio: '/dev/ttyUSB1', data: '/dev/ttyUSB2', imsi: '111111111111111' },
            respelledOnly: true
        }
    })('test');
    assert.equal(result.rolledBack.length, 1);
    assert.deepEqual([...result.rolledBack[0].restored], ['imsi']);
    const section = readDongleSections(f.configPath).get('dongle0');
    assert.equal(section.imsi, '111111111111111');
    assert.equal(section.audio, BY_PATH_AUDIO);
    assert.equal(section.data, BY_PATH_DATA);
});

test('a real port change on a failing slot is still rolled back', async t => {
    const f = fixture(t);
    const result = await adoptionPass(f, {
        normalize: true,
        normalizedItem: {
            write: { audio: '/dev/ttyUSB8', data: '/dev/ttyUSB9' },
            previous: { audio: '/dev/ttyUSB1', data: '/dev/ttyUSB2' },
            respelledOnly: false
        }
    })('test');
    assert.equal(result.rolledBack.length, 1);
    const section = readDongleSections(f.configPath).get('dongle0');
    assert.equal(section.audio, '/dev/ttyUSB1');
    assert.equal(section.data, '/dev/ttyUSB2');
});

function serverHelpers(names, context = {}) {
    const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    const bodies = names.map(name => {
        const start = server.indexOf(`function ${name}(`);
        assert.ok(start >= 0, `${name} must exist`);
        const end = server.indexOf('\n}\n', start);
        return server.slice(start, end + 3);
    });
    return vm.runInNewContext(`${bodies.join('\n')}\n({ ${names.join(', ')} });`, { fs, ...context });
}

test('normalization flags a raw tty -> by-path change of the same device as a respelling', async t => {
    const f = fixture(t);
    f.states.set('dongle0', 'Free');
    const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    const start = server.indexOf('async function normalizeConfiguredSlots(');
    const end = server.indexOf('\nasync function dongleStates()', start);
    const same = new Map([['/dev/ttyUSB1', BY_PATH_AUDIO], ['/dev/ttyUSB2', BY_PATH_DATA]]);
    const fn = vm.runInNewContext(`${server.slice(start, end)}\nnormalizeConfiguredSlots;`, {
        DONGLE_CONF_PATH: f.configPath, recoveryEligible, readDongleSections,
        isHealthyDongleState: healthy, upsertSection: provisioning.upsertSection,
        liveSlotPorts: async () => ({ audio: '/dev/ttyUSB1', data: '/dev/ttyUSB2' }),
        liveSlotIdentity: async () => ({}),
        pinningFieldsFor: async () => ({ audioPort: BY_PATH_AUDIO, dataPort: BY_PATH_DATA }),
        samePhysicalPort: (a, b) => a === b || same.get(a) === b,
        dongleRuntime: f.runtime, appendDongleRestartAudit: () => {}
    });
    const result = (await fn(readDongleSections(f.configPath), new Map(f.states))).filter(item => item.slot === 'dongle0');
    assert.equal(result.length, 1);
    assert.equal(result[0].respelledOnly, true);
    assert.deepEqual({ ...result[0].previous }, { audio: '/dev/ttyUSB1', data: '/dev/ttyUSB2' });
});

test('samePhysicalPort follows symlinks and canonicalPortPath prefers the stable link', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dongle-port-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const tty = path.join(dir, 'ttyUSB13');
    const other = path.join(dir, 'ttyUSB14');
    fs.writeFileSync(tty, '');
    fs.writeFileSync(other, '');
    const link = path.join(dir, 'by-path-1.1-port0');
    fs.symlinkSync(tty, link);
    const helpers = serverHelpers(['canonicalPortPath', 'samePhysicalPort'], {
        stablePortLink: value => (value === tty ? link : null)
    });
    assert.equal(helpers.samePhysicalPort(tty, link), true);
    assert.equal(helpers.samePhysicalPort(tty, other), false);
    assert.equal(helpers.samePhysicalPort('', tty), false);
    assert.equal(helpers.samePhysicalPort(path.join(dir, 'missing'), tty), false);
    assert.equal(helpers.canonicalPortPath(tty), link);
    assert.equal(helpers.canonicalPortPath('/dev/ttyUSB99'), '/dev/ttyUSB99');
    assert.equal(helpers.canonicalPortPath(''), '');
});

test('manual port writes store the stable link and refuse two spellings of one device', t => {
    const f = fixture(t);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dongle-port-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const audioTty = path.join(dir, 'ttyUSB13');
    const dataTty = path.join(dir, 'ttyUSB14');
    fs.writeFileSync(audioTty, '');
    fs.writeFileSync(dataTty, '');
    const audioLink = path.join(dir, 'by-path-1.1-port0');
    fs.symlinkSync(audioTty, audioLink);
    const links = new Map([[audioTty, audioLink]]);
    const helpers = serverHelpers(['canonicalPortPath', 'samePhysicalPort', 'updateDonglePortsInConf'], {
        DONGLE_CONF_PATH: f.configPath,
        upsertSection: (conf, slot, fields) => provisioning.upsertSection(conf, slot, fields),
        stablePortLink: value => links.get(value) || null
    });
    // isValidDevicePath only accepts /dev paths, so assert the resolved values
    // through a stubbed writer instead of the real file for temp paths.
    const writes = [];
    const recorder = serverHelpers(['canonicalPortPath', 'samePhysicalPort', 'updateDonglePortsInConf'], {
        DONGLE_CONF_PATH: f.configPath,
        upsertSection: (conf, slot, fields) => writes.push({ slot, fields }),
        stablePortLink: value => links.get(value) || null
    });
    const result = recorder.updateDonglePortsInConf('Dongle0', audioTty, dataTty);
    assert.deepEqual({ ...result }, { dongleName: 'dongle0', audio: audioLink, data: dataTty });
    assert.deepEqual(JSON.parse(JSON.stringify(writes)), [{ slot: 'dongle0', fields: { audio: audioLink, data: dataTty } }]);
    assert.throws(() => helpers.updateDonglePortsInConf('dongle0', audioTty, audioLink), /cannot be the same device/);
});

test('an autonomous pass leaves a rolled-back slot alone until its backoff expires', async t => {
    const f = fixture(t);
    f.backoff = new Map();
    const first = await adoptionPass(f, { repair: true })('test');
    assert.equal(first.rolledBack.length, 1);
    assert.ok(f.backoff.has('dongle0'), 'a rollback starts the slot backoff');
    const reloadsAfterFirst = f.mutations().length;
    const second = await adoptionPass(f, { repair: true })('test');
    assert.equal(second.rolledBack.length, 0);
    assert.ok(second.skipped.some(item => item.slot === 'dongle0' && /backing off/.test(item.reason)));
    assert.equal(f.mutations().length, reloadsAfterFirst, 'no write or reload while backing off');
    const section = readDongleSections(f.configPath).get('dongle0');
    assert.equal(section.audio, '/dev/ttyUSB1');
});

test('a manual pass ignores the backoff', async t => {
    const f = fixture(t);
    f.backoff = new Map([['dongle0', Date.now() + 600000]]);
    const result = await adoptionPass(f, { repair: true })('manual');
    assert.equal(result.repaired.length, 1);
    assert.equal(result.rolledBack.length, 1);
});
