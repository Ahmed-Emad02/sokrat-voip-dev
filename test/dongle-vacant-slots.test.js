'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// The vacancy rule decides which configured slots a newly plugged modem may
// take. It used to treat "any pinned port still exists" as "slot is taken",
// which wedged slots whose pins pointed at a different stick after a swap:
// the slot could never be reclaimed and its driver retried a foreign tty.
const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
const start = server.indexOf('function findVacantSlots(');
const end = server.indexOf('\nasync function dongleDeviceRows(', start);
assert.ok(start > 0 && end > start, 'findVacantSlots must be extractable from server.js');
const source = server.slice(start, end);

const P = (dev, iface) => `/dev/serial/by-path/pci-0000:00:14.0-usb-0:${dev}:1.${iface}-port0`;
const TTY = n => `/dev/ttyUSB${n}`;

/**
 * @param {object} opts
 *   existing  paths that exist on disk
 *   links     tty -> by-path link (stablePortLink result); by-path paths map to themselves
 */
function load({ existing = [], links = {} } = {}) {
    const onDisk = new Set(existing);
    const context = {
        fs: { existsSync: p => onDisk.has(p) },
        stablePortLink: port => (port.startsWith('/dev/serial/by-path/') ? port : links[port] || null),
        isHealthyDongleState: state => /^(free|ready|registered|idle)\b/i.test(String(state || '')),
        isCallStateValue: state => /(active|ring|dialing|incoming|waiting|held)/i.test(String(state || '')),
        slotIntentionallyDisabled: () => false
    };
    vm.createContext(context);
    vm.runInContext(`${source}\nfindVacantSlots;`, context);
    return context.findVacantSlots;
}

const sections = entries => new Map(entries.map(([name, fields]) => [name, { name, ...fields }]));

test('a slot pinned to another modem is reclaimable', () => {
    const find = load({ existing: [P(2, 2)] });
    const found = find(sections([
        ['dongle1', { imei: '359945031447504', audio: P(2, 1), data: P(2, 2) }]
    ]), [
        { imei: '868402004059530', byInterface: { 0: P(2, 0), 2: P(2, 2), 3: P(2, 3) } }
    ], new Map([['dongle1', 'Not connected']]));
    assert.deepEqual([...found], ['dongle1']);
});

test('a slot pinned to its own modem is kept even when the modem is not up', () => {
    const find = load({ existing: [P(3, 2)] });
    const found = find(sections([
        ['dongle1', { imei: '352215044511010', audio: P(3, 1), data: P(3, 2) }]
    ]), [
        { imei: '352215044511010', byInterface: { 0: P(3, 0), 1: P(3, 1), 2: P(3, 2) } }
    ], new Map([['dongle1', 'Not connected']]));
    assert.deepEqual([...found], []);
});

test('a slot pinned to a device another healthy slot drives is reclaimable', () => {
    const find = load({ existing: [P(2, 2)] });
    const found = find(sections([
        ['dongle1', { imei: '359945031447504', audio: P(2, 1), data: P(2, 2) }],
        ['dongle3', { imei: '868402004059530', audio: P(2, 2), data: P(2, 3) }]
    ]), [], new Map([['dongle1', 'Not connected'], ['dongle3', 'Free']]));
    assert.deepEqual([...found], ['dongle1']);
});

test('a healthy slot is never offered as vacant', () => {
    const find = load({ existing: [P(2, 2)] });
    const found = find(sections([
        ['dongle3', { imei: '868402004059530', audio: P(2, 2), data: P(2, 3) }]
    ]), [
        { imei: '868402004059530', byInterface: { 0: P(2, 0), 2: P(2, 2), 3: P(2, 3) } }
    ], new Map([['dongle3', 'Free']]));
    assert.deepEqual([...found], []);
});

test('absent pins stay reclaimable', () => {
    const find = load({ existing: [] });
    const found = find(sections([
        ['dongle2', { imei: '111111111111111', audio: P(7, 1), data: P(7, 2) }]
    ]), [], new Map([['dongle2', 'Not connected']]));
    assert.deepEqual([...found], ['dongle2']);
});

test('an unresolvable tty path is never assumed foreign', () => {
    const find = load({ existing: [TTY(5)] });
    const found = find(sections([
        ['dongle1', { imei: '359945031447504', audio: TTY(4), data: TTY(5) }]
    ]), [], new Map([['dongle1', 'Not connected']]));
    assert.deepEqual([...found], []);
});

test('a legacy tty pin that resolves to a foreign device is reclaimable', () => {
    const find = load({ existing: [TTY(5)], links: { [TTY(5)]: P(2, 2) } });
    const found = find(sections([
        ['dongle1', { imei: '359945031447504', audio: TTY(4), data: TTY(5) }]
    ]), [
        { imei: '868402004059530', byInterface: { 0: P(2, 0), 2: P(2, 2), 3: P(2, 3) } }
    ], new Map([['dongle1', 'Not connected']]));
    assert.deepEqual([...found], ['dongle1']);
});
