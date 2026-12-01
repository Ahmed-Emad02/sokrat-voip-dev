'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { parseDeviceState, kickDecision, slotsReturningOn, createHotplugKicker, KICK_OFFSETS_MS } = require('../lib/dongle-hotplug-kick');

const BY = '/dev/serial/by-path/pci-0000:00:1a.0-usb-0:1.3';

function stateOutput(slot, { state = 'Not connected Start scheduled', current = 'stop', desired = 'start', channels = 0 } = {}) {
    return [
        '-------------- Status -------------',
        `  Device                  : ${slot}`,
        `  State                   : ${state}`,
        `  Calls/Channels          : ${channels}`,
        `  Current device state    : ${current}`,
        `  Desired device state    : ${desired}`,
        'Asterisk ending (0).'
    ].join('\n');
}

function sections(entries) {
    return new Map(Object.entries(entries).map(([slot, section]) => [slot, { name: slot, ...section }]));
}

test('kicks only the state chan_dongle\'s own scan would start', () => {
    const kick = (opts, slot = 'dongle0') => kickDecision(parseDeviceState(stateOutput('dongle0', opts)), slot);
    assert.equal(kick({}).kick, true);
    assert.equal(kick({ desired: 'stop', current: 'stop', state: 'Stopped' }).kick, false, 'an operator stop is never overridden');
    assert.equal(kick({ desired: 'remove' }).kick, false);
    assert.equal(kick({ current: 'start', state: 'Free' }).kick, false, 'connected modems are left alone');
    assert.equal(kick({ current: 'start', state: 'Not initialized' }).kick, false, 'an initializing session is not restarted');
    assert.equal(kick({ channels: 1 }).kick, false);
    assert.equal(kick({}, 'dongle1').kick, false, 'output for another device is not trusted');
    assert.equal(kickDecision(parseDeviceState('No such device'), 'dongle0').kick, false);
});

test('matches a returning modem to its configured by-path slot only', () => {
    const conf = sections({
        dongle0: { audio: `${BY}:1.1-port0`, data: `${BY}:1.2-port0` },
        dongle1: { audio: '/dev/serial/by-path/pci-0000:00:1a.0-usb-0:1.2:1.1-port0', data: '/dev/serial/by-path/pci-0000:00:1a.0-usb-0:1.2:1.2-port0' },
        dongle2: { audio: `${BY}:1.1-port0`, data: `${BY}:1.2-port0`, initstate: 'stop' },
        dongle3: { audio: '/dev/ttyUSB4', data: '/dev/ttyUSB5' },
        dongle4: {},
        defaults: { audio: `${BY}:1.1-port0`, data: `${BY}:1.2-port0` }
    });
    const appeared = ['pci-0000:00:1a.0-usb-0:1.3:1.0-port0', 'pci-0000:00:1a.0-usb-0:1.3:1.1-port0', 'pci-0000:00:1a.0-usb-0:1.3:1.2-port0', 'ttyUSB5'];
    assert.deepEqual(slotsReturningOn(conf, appeared).map(item => item.slot), ['dongle0'],
        'stopped, unconfigured, raw-tty and non-slot sections are excluded');
    assert.deepEqual(slotsReturningOn(conf, []), []);
});

function harness({ states, exists = () => true, busy = () => false }) {
    const commands = [];
    const logs = [];
    const timers = [];
    const kicker = createHotplugKicker({
        run: async command => {
            commands.push(command);
            if (command.startsWith('dongle show device state ')) return states.shift() || stateOutput('dongle0', { current: 'start', state: 'Free' });
            if (command.startsWith('dongle start ')) return '[dongle0] Start scheduled\nAsterisk ending (0).';
            throw new Error(`unexpected ${command}`);
        },
        exists, busy,
        log: message => logs.push(message),
        schedule: (fn, ms) => timers.push({ fn, ms })
    });
    const flush = async () => { while (timers.length) { const { fn } = timers.shift(); await fn(); } };
    return { kicker, commands, logs, timers, flush };
}

test('kicks a returning modem once, then stops when it is connecting', async () => {
    const h = harness({ states: [stateOutput('dongle0'), stateOutput('dongle0', { current: 'start', state: 'Not initialized' })] });
    assert.equal(h.kicker.kick('dongle0', [`${BY}:1.1-port0`, `${BY}:1.2-port0`]), true);
    assert.equal(h.kicker.kick('dongle0', []), false, 'one kick sequence per slot at a time');
    assert.equal(h.timers[0].ms, KICK_OFFSETS_MS[0]);
    await h.flush();
    assert.deepEqual(h.commands, ['dongle show device state dongle0', 'dongle start dongle0', 'dongle show device state dongle0']);
    assert.match(h.logs[0], /dongle0 is back on its port; asked chan_dongle to connect now \(attempt 1\//);
    assert.deepEqual(h.kicker.pending(), []);
    assert.equal(h.kicker.kick('dongle0', []), true, 'a later return can kick again');
});

test('retries a lost open race but stays bounded', async () => {
    const notConnected = () => stateOutput('dongle0');
    const h = harness({ states: KICK_OFFSETS_MS.map(notConnected) });
    h.kicker.kick('dongle0', ['a', 'b']);
    const waits = [];
    while (h.timers.length) { const { fn, ms } = h.timers.shift(); waits.push(ms); await fn(); }
    assert.equal(h.commands.filter(c => c === 'dongle start dongle0').length, KICK_OFFSETS_MS.length);
    assert.deepEqual(waits, KICK_OFFSETS_MS.map((offset, i) => offset - (KICK_OFFSETS_MS[i - 1] || 0)));
    assert.deepEqual(h.kicker.pending(), []);
});

test('never kicks an operator-stopped slot, and waits out ports or provisioning', async () => {
    const stopped = harness({ states: [stateOutput('dongle0', { desired: 'stop', state: 'Stopped' })] });
    stopped.kicker.kick('dongle0', ['a', 'b']);
    await stopped.flush();
    assert.deepEqual(stopped.commands, ['dongle show device state dongle0']);

    let present = false;
    let provisioning = true;
    const waiting = harness({ states: [stateOutput('dongle0')], exists: () => present, busy: () => provisioning });
    waiting.kicker.kick('dongle0', ['a', 'b']);
    await waiting.timers.shift().fn();                  // provisioning pass running
    provisioning = false;
    await waiting.timers.shift().fn();                  // ports not all back yet
    assert.deepEqual(waiting.commands, []);
    present = true;
    await waiting.flush();
    assert.ok(waiting.commands.includes('dongle start dongle0'));
});

test('server wires the kick into the fast USB watcher', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    assert.match(source, /require\('\.\/lib\/dongle-hotplug-kick'\)/);
    assert.match(source, /busy: \(\) => adoptInFlight/);
    const watcher = source.slice(source.indexOf('fast watcher saw'), source.indexOf('fast watcher saw') + 300);
    assert.match(watcher, /kickReturningDongles\(appeared\)/);
});
