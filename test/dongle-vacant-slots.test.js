'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { findVacantSlots, usbDevicePrefix } = require('../lib/dongle-vacancy');

const P = (dev, iface) => `/dev/serial/by-path/pci-0000:00:14.0-usb-0:${dev}:1.${iface}-port0`;
const TTY = n => `/dev/ttyUSB${n}`;

/**
 * The rule is shared by the service and the install-time adopter, so it takes
 * its filesystem/state access as dependencies and is tested on its own.
 */
function deps({ existing = [], links = {} } = {}) {
    const onDisk = new Set(existing);
    return {
        exists: port => onDisk.has(port),
        linkOf: port => (port.startsWith('/dev/serial/by-path/') ? port : links[port] || null),
        isHealthy: state => /^(free|ready|registered|idle)\b/i.test(String(state || '')),
        isCall: state => /(active|ring|dialing|incoming|waiting|held)/i.test(String(state || '')),
        disabled: () => false
    };
}

const sections = entries => new Map(entries.map(([name, fields]) => [name, { name, ...fields }]));

test('usbDevicePrefix groups every interface of one modem under one device', () => {
    assert.equal(usbDevicePrefix(P(2, 2)), usbDevicePrefix(P(2, 3)));
    assert.notEqual(usbDevicePrefix(P(2, 2)), usbDevicePrefix(P(3, 2)));
    assert.equal(usbDevicePrefix(TTY(5)), null);
});

test('a slot pinned to another modem is reclaimable', () => {
    const found = findVacantSlots(
        sections([['dongle1', { imei: '359945031447504', audio: P(2, 1), data: P(2, 2) }]]),
        [{ imei: '868402004059530', byInterface: { 0: P(2, 0), 2: P(2, 2), 3: P(2, 3) } }],
        new Map([['dongle1', 'Not connected']]),
        deps({ existing: [P(2, 2)] })
    );
    assert.deepEqual(found, ['dongle1']);
});

test('a slot pinned to its own modem is kept even when the modem is not up', () => {
    const found = findVacantSlots(
        sections([['dongle1', { imei: '352215044511010', audio: P(3, 1), data: P(3, 2) }]]),
        [{ imei: '352215044511010', byInterface: { 0: P(3, 0), 1: P(3, 1), 2: P(3, 2) } }],
        new Map([['dongle1', 'Not connected']]),
        deps({ existing: [P(3, 2)] })
    );
    assert.deepEqual(found, []);
});

test('a slot pinned to a device another healthy slot drives is reclaimable', () => {
    const found = findVacantSlots(
        sections([
            ['dongle1', { imei: '359945031447504', audio: P(2, 1), data: P(2, 2) }],
            ['dongle3', { imei: '868402004059530', audio: P(2, 2), data: P(2, 3) }]
        ]),
        [],
        new Map([['dongle1', 'Not connected'], ['dongle3', 'Free']]),
        deps({ existing: [P(2, 2)] })
    );
    assert.deepEqual(found, ['dongle1']);
});

test('a healthy slot is never offered as vacant', () => {
    const found = findVacantSlots(
        sections([['dongle3', { imei: '868402004059530', audio: P(2, 2), data: P(2, 3) }]]),
        [{ imei: '868402004059530', byInterface: { 0: P(2, 0), 2: P(2, 2), 3: P(2, 3) } }],
        new Map([['dongle3', 'Free']]),
        deps({ existing: [P(2, 2)] })
    );
    assert.deepEqual(found, []);
});

test('a slot with a call in progress is never offered as vacant', () => {
    const found = findVacantSlots(
        sections([['dongle1', { imei: '359945031447504', audio: P(2, 1), data: P(2, 2) }]]),
        [{ imei: '868402004059530', byInterface: { 0: P(2, 0), 2: P(2, 2), 3: P(2, 3) } }],
        new Map([['dongle1', 'Active']]),
        deps({ existing: [P(2, 2)] })
    );
    assert.deepEqual(found, []);
});

test('absent pins stay reclaimable', () => {
    const found = findVacantSlots(
        sections([['dongle2', { imei: '111111111111111', audio: P(7, 1), data: P(7, 2) }]]),
        [],
        new Map([['dongle2', 'Not connected']]),
        deps()
    );
    assert.deepEqual(found, ['dongle2']);
});

test('an unresolvable tty path is never assumed foreign', () => {
    const found = findVacantSlots(
        sections([['dongle1', { imei: '359945031447504', audio: TTY(4), data: TTY(5) }]]),
        [],
        new Map([['dongle1', 'Not connected']]),
        deps({ existing: [TTY(5)] })
    );
    assert.deepEqual(found, []);
});

test('a legacy tty pin that resolves to a foreign device is reclaimable', () => {
    const found = findVacantSlots(
        sections([['dongle1', { imei: '359945031447504', audio: TTY(4), data: TTY(5) }]]),
        [{ imei: '868402004059530', byInterface: { 0: P(2, 0), 2: P(2, 2), 3: P(2, 3) } }],
        new Map([['dongle1', 'Not connected']]),
        deps({ existing: [TTY(5)], links: { [TTY(5)]: P(2, 2) } })
    );
    assert.deepEqual(found, ['dongle1']);
});

test('slots are returned in numeric order', () => {
    const found = findVacantSlots(
        sections([
            ['dongle10', { imei: '', audio: P(9, 1), data: P(9, 2) }],
            ['dongle2', { imei: '', audio: P(8, 1), data: P(8, 2) }]
        ]),
        [],
        new Map(),
        deps()
    );
    assert.deepEqual(found, ['dongle2', 'dongle10']);
});
