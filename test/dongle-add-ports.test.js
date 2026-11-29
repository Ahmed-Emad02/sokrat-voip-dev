'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseConfiguredState, validateAddRequest } = require('../lib/dongle-provisioning');

const CONFIG = '; operator settings\n[general]\ninterval=15\n[defaults]\ncallwaiting=yes\n[dongle1]\ntxgain=3\nrxgain=3\nimei=123456789012345\naudio=/dev/serial/by-path/a\ndata=/dev/serial/by-path/b\n';

function sections() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dongle-add-'));
    const file = path.join(dir, 'dongle.conf');
    fs.writeFileSync(file, CONFIG);
    return parseConfiguredState(file);
}

test('an add without both serial ports is refused before anything is written', () => {
    const result = validateAddRequest({ slot: 'dongle2', imei: '868402001657641' }, sections());
    assert.equal(result.ok, false);
    assert.match(result.error, /ports are required/);
});

test('one missing port is refused too', () => {
    const result = validateAddRequest({
        slot: 'dongle2', imei: '868402001657641', audioPort: '/dev/serial/by-path/audio'
    }, sections());
    assert.equal(result.ok, false);
    assert.match(result.error, /ports are required/);
});

test('identical audio and data ports are refused', () => {
    const result = validateAddRequest({
        slot: 'dongle2', imei: '868402001657641',
        audioPort: '/dev/serial/by-path/same', dataPort: '/dev/serial/by-path/same'
    }, sections());
    assert.equal(result.ok, false);
    assert.match(result.error, /different ports/);
});

test('a resolved pair is written into the new section', () => {
    const result = validateAddRequest({
        slot: 'dongle2', imei: '868402001657641', imsi: '602030125503183',
        audioPort: '/dev/serial/by-path/pci-0000:00:14.0-usb-0:2:1.2-port0',
        dataPort: '/dev/serial/by-path/pci-0000:00:14.0-usb-0:2:1.3-port0'
    }, sections());
    assert.equal(result.ok, true);
    assert.match(result.section, /^\[dongle2\]/);
    assert.match(result.section, /audio=\/dev\/serial\/by-path\/pci-0000:00:14\.0-usb-0:2:1\.2-port0/);
    assert.match(result.section, /data=\/dev\/serial\/by-path\/pci-0000:00:14\.0-usb-0:2:1\.3-port0/);
});
