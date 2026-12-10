'use strict';

/**
 * Multi-dongle automatic adoption.
 *
 * The service probe scans every tty of every unconfigured modem (two bauds per
 * silent interface), so its cost grows with the number of sticks on the bus:
 * ~8 s per modem here. A fixed 30 s exec timeout fits one or two modems and
 * times out on four; the failed pass then ended without a retry, so nothing was
 * ever adopted. These tests run the production scheduler, pass, probe and
 * apply code against four modems plugged together.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { createAdoptionSim, emptyReservedConfig } = require('./fixtures/dongle-adoption-sim');

const ROOT = path.join(__dirname, '..');

// dongle.conf only accepts /dev paths. The simulator resolves ports through
// its own hardware tables, so tty names do not have to exist in this container.
function hardware(count = 4) {
    const port = (index, iface) => `/dev/ttyUSB${index * 3 + iface}`;
    const bootMs = [22000, 27000, 32000, 38000];
    return Array.from({ length: count }, (_, index) => ({
        imei: String(352215044511000 + index),
        imsi: String(602000000000000 + index),
        appearAt: 500 + index * 400,
        bootMs: bootMs[index] || 30000,
        audioPort: port(index, 1),
        dataPort: port(index, 2),
        byInterface: { 0: port(index, 0), 1: port(index, 1), 2: port(index, 2) }
    }));
}

function assertAllAdopted(sim, modems) {
    const adopted = sim.adopted();
    assert.equal(adopted.length, modems.length, `adopted ${adopted.length}/${modems.length}: ${JSON.stringify(adopted)}`);
    for (const modem of modems) {
        const slot = adopted.find(item => item.imei === modem.imei);
        assert.ok(slot, `modem ${modem.imei} was not adopted`);
        assert.equal(slot.state, 'Free', `${slot.slot} is not active`);
    }
    assert.deepEqual(sim.errors, []);
    const mutatingAudit = sim.audit.filter(entry =>
        /adoption_backoff|rollback_pending|slot_rolled_back/.test(String(entry.phase)));
    assert.deepEqual(mutatingAudit, [], 'a modem that is still booting must never be rolled back');
}

test('four modems plugged together are adopted and active within 90 s in one reload', async t => {
    const modems = hardware(4);
    const sim = createAdoptionSim({
        modems,
        config: emptyReservedConfig(4),
        perModemScanMs: 8000 // 4 modems => 32 s serial scan
    });
    t.after(() => sim.cleanup());
    await sim.advance(180000, () => sim.adopted().length === 4 && sim.adopted().every(item => item.state === 'Free'));

    assertAllAdopted(sim, modems);
    assert.equal(sim.probeCalls, 1, 'one scan covers the whole bus');
    assert.equal(sim.probeFailures, 0, 'the scan budget must cover four modems');
    assert.equal(sim.reloads, 1, 'all four sections are applied by one coalesced reload');
    assert.ok(sim.now <= 90000, `adoption took ${sim.now.toFixed(1)} s (target 90 s)`);
    const sections = fs.readFileSync(sim.configPath, 'utf8');
    for (const modem of modems) assert.match(sections, new RegExp(`imei=${modem.imei}`));
});

test('a timed-out scan defers the pass and the scheduler retries it', async t => {
    const modems = hardware(4);
    const sim = createAdoptionSim({
        modems,
        config: emptyReservedConfig(4),
        perModemScanMs: 8000
    });
    t.after(() => sim.cleanup());
    sim.failNextProbe = true;
    await sim.advance(240000, () => sim.adopted().length === 4 && sim.adopted().every(item => item.state === 'Free'));

    assertAllAdopted(sim, modems);
    assert.equal(sim.probeFailures, 1, 'the first probe fails once');
    assert.ok(sim.probeCalls >= 2, 'the failed pass must not end adoption');
    assert.equal(sim.reloads, 1);
});

test('the serial probe budget grows with the bus and honors the environment override', () => {
    const source = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    const start = source.indexOf('function dongleProbePortCount() {');
    const end = source.indexOf('\nasync function probeUnconfiguredModems', start);
    assert.ok(start >= 0 && end > start, 'probe budget helpers must exist');
    const load = (ports, env = {}) => vm.runInNewContext(
        `${source.slice(start, end)}\n({ dongleProbeTimeoutMs, dongleProbePortCount });`,
        { fs: { readdirSync: () => Array.from({ length: ports }, (_, i) => `link-${i}`) }, process: { env } }
    );
    assert.equal(load(3).dongleProbeTimeoutMs(), 30000, 'a small bus keeps the 30 s floor');
    assert.equal(load(12).dongleProbeTimeoutMs(), 75000, 'four three-port modems get a 75 s budget');
    assert.equal(load(80).dongleProbeTimeoutMs(), 180000, 'the budget is capped at the install-time adopter budget');
    assert.equal(load(12, { SOKRAT_DONGLE_PROBE_TIMEOUT_MS: '120000' }).dongleProbeTimeoutMs(), 120000);
    assert.equal(load(12, { SOKRAT_DONGLE_PROBE_TIMEOUT_MS: '1' }).dongleProbeTimeoutMs(), 75000, 'absurd overrides are ignored');
});

test('a pass requested while another runs is queued instead of waiting for the retry cap', async () => {
    const source = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    const start = source.indexOf('async function adoptDiscoveredDongles(');
    const end = source.indexOf('\nlet autoAdoptFireAt = 0;', start);
    assert.ok(start >= 0 && end > start, 'adoptDiscoveredDongles anchor must exist');
    let release;
    const scheduled = [];
    const { fn } = vm.runInNewContext(`
let adoptInFlight=false, adoptQueued=false;
${source.slice(start, end)}
({ fn: adoptDiscoveredDongles });`, {
        autoProvisionAllowed: () => true,
        readLifecyclePolicy: () => ({ mode: 'manual', autoProvision: true }),
        withProvisionLock: task => task(),
        runAdoptionPass: () => new Promise(resolve => { release = resolve; }),
        AUTO_ADOPT_QUIET_MS: 1200,
        scheduleAutoAdopt: (trigger, options) => scheduled.push({ trigger, options })
    });

    const running = fn('hotplug');
    const overlapping = await fn('hotplug');
    assert.equal(overlapping.deferred, true);
    assert.equal(overlapping.reason, 'adoption already running');
    assert.deepEqual(scheduled, [], 'nothing is scheduled before the running pass ends');

    release({ success: true });
    await running;
    assert.equal(scheduled.length, 1, 'the overlapping request must survive the running pass');
    assert.equal(scheduled[0].trigger, 'deferred');
    assert.equal(scheduled[0].options.settleMs, 1200, 'it runs on the quiet-window tick, not the 15 s cap');
});

// ── empty slots only, busy PBX, staggered batches ─────

const BASE_CONFIG = '[general]\ninterval=15\n\n[defaults]\ncontext=from-dongle-custom\ninitstate=start\n';
const allFree = (sim, count) => () => sim.adopted().length === count && sim.adopted().every(item => item.state === 'Free');

test('with no empty slot a new modem is reported blocked and the config is not grown', async t => {
    const modems = hardware(3);
    const sim = createAdoptionSim({ modems, config: BASE_CONFIG, perModemScanMs: 8000 });
    t.after(() => sim.cleanup());
    const before = fs.readFileSync(sim.configPath, 'utf8');
    await sim.advance(150000);

    assert.equal(sim.adopted().length, 0, 'no slot may be created automatically');
    assert.equal(fs.readFileSync(sim.configPath, 'utf8'), before, 'dongle.conf is untouched');
    assert.equal(sim.reloads, 0, 'nothing to reload');
});

test('with fewer empty slots than modems only the empty slots are filled', async t => {
    const modems = hardware(3);
    const sim = createAdoptionSim({ modems, config: emptyReservedConfig(2), perModemScanMs: 8000 });
    t.after(() => sim.cleanup());
    await sim.advance(150000, allFree(sim, 2));
    await sim.advance(sim.now + 20000);

    assert.equal(sim.adopted().length, 2, 'only the two empty slots are used');
    assert.deepEqual(sim.adopted().map(item => item.slot).sort(), ['dongle0', 'dongle1']);
    assert.doesNotMatch(fs.readFileSync(sim.configPath, 'utf8'), /\[dongle2\]/);
});

test('a call on another dongle does not hold back new modems and is never restarted', async t => {
    const busy = {
        imei: '352215044519999', imsi: '602000000009999', appearAt: 0, bootMs: 0,
        audioPort: '/dev/ttyUSB31', dataPort: '/dev/ttyUSB32',
        byInterface: { 0: '/dev/ttyUSB30', 1: '/dev/ttyUSB31', 2: '/dev/ttyUSB32' }
    };
    const modems = hardware(3);
    const config = `${BASE_CONFIG}\n[dongle0]\ntxgain=3\nrxgain=3\nimei=${busy.imei}\naudio=${busy.audioPort}\ndata=${busy.dataPort}\n`
        + [1, 2, 3].map(index => `\n[dongle${index}]\ntxgain=3\nrxgain=3\nimei=\n`).join('');
    const sim = createAdoptionSim({ modems: [busy, ...modems], config, perModemScanMs: 8000 });
    t.after(() => sim.cleanup());
    sim.activeCall = { slot: 'dongle0', startAt: 0, endAt: 10 * 60 * 1000 };
    await sim.advance(180000, allFree(sim, 4));

    assertAllAdopted(sim, [busy, ...modems]);
    assert.ok(sim.callActive('dongle0'), 'the call is still up when the new modems are Free');
    assert.equal(sim.starts.get('dongle0'), 1, 'the dongle carrying the call was never restarted');
    assert.ok(sim.now <= 90000, `adoption took ${sim.now.toFixed(1)} s with a call up (target 90 s)`);
});

test('a second batch plugged while the first is still booting does not wait for it to settle', async t => {
    const modems = hardware(4).map((modem, index) => ({
        ...modem,
        // two sticks first, two more ~20 s later while the first two boot
        appearAt: index < 2 ? 500 + index * 400 : 20000 + (index - 2) * 400
    }));
    const sim = createAdoptionSim({ modems, config: emptyReservedConfig(4), perModemScanMs: 8000 });
    t.after(() => sim.cleanup());
    await sim.advance(200000, allFree(sim, 4));

    assertAllAdopted(sim, modems);
    // Waiting for the first batch to settle first would take ~100 s.
    assert.ok(sim.now <= 85000, `all four were Free only after ${sim.now.toFixed(1)} s`);
    await sim.advance(sim.now + 120000);
    assertAllAdopted(sim, modems);
});
