'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { validateAddRequest } = require('../lib/dongle-provisioning');

function sections() {
    return new Map([['dongle1', { name: 'dongle1', imei: '123456789012345' }]]);
}

test('an add without both serial ports is refused before anything is written', () => {
    const result = validateAddRequest({ slot: 'dongle2', imei: '555555555555555' }, sections());
    assert.equal(result.ok, false);
    assert.match(result.error, /ports are required/);
});

test('one missing port is refused too', () => {
    const result = validateAddRequest({
        slot: 'dongle2', imei: '555555555555555', audioPort: '/dev/serial/by-path/audio'
    }, sections());
    assert.equal(result.ok, false);
    assert.match(result.error, /ports are required/);
});

test('identical audio and data ports are refused', () => {
    const result = validateAddRequest({
        slot: 'dongle2', imei: '555555555555555',
        audioPort: '/dev/serial/by-path/same', dataPort: '/dev/serial/by-path/same'
    }, sections());
    assert.equal(result.ok, false);
    assert.match(result.error, /different ports/);
});

test('a resolved pair is written into the new section', () => {
    const result = validateAddRequest({
        slot: 'dongle2', imei: '555555555555555', imsi: '111111111111111',
        audioPort: '/dev/serial/by-path/pci-0000:00:14.0-usb-0:2:1.2-port0',
        dataPort: '/dev/serial/by-path/pci-0000:00:14.0-usb-0:2:1.3-port0'
    }, sections());
    assert.equal(result.ok, true);
    assert.match(result.section, /^\[dongle2\]/);
    assert.match(result.section, /audio=\/dev\/serial\/by-path\/pci-0000:00:14\.0-usb-0:2:1\.2-port0/);
    assert.match(result.section, /data=\/dev\/serial\/by-path\/pci-0000:00:14\.0-usb-0:2:1\.3-port0/);
});
