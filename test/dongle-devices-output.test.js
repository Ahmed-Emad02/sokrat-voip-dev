const test = require('node:test');
const assert = require('node:assert/strict');

const { parseDongleDevicesOutput } = require('../lib/dongle-devices-output');

test('parseDevicesOutput sets Number to Unknown for disconnected dongles even if slot mapping exists', () => {
    const mockOutput = [
        "ID           Group State      RSSI Mode Submode Provider Name  Model      Firmware          IMEI             IMSI             Number        ",
        "dongle0      0     Free       11   0    0       Orange EG      E173       21.157.71.00.272  868402004375084  602019529273991  Unknown       ",
        "dongle1      0     Not connec 0    0    0       NONE                                                                          Unknown       "
    ].join('\n');

    const astDbMappings = {
        'dongle0': '+201111111111',
        'dongle1': '+201275888396',
        '602019529273991': '+201275888396'
    };

    const parsed = parseDongleDevicesOutput(mockOutput, astDbMappings);
    assert.equal(parsed.length, 2);

    // Active dongle0 resolves number by IMSI mapping
    assert.equal(parsed[0].ID, 'dongle0');
    assert.equal(parsed[0].State, 'Free');
    assert.equal(parsed[0].Number, '+201275888396');

    // Disconnected dongle1 must strictly be Unknown
    assert.equal(parsed[1].ID, 'dongle1');
    assert.equal(parsed[1].State, 'Not Connected');
    assert.equal(parsed[1].Number, 'Unknown');
});

const header = 'ID           Group State      RSSI Mode Submode Provider Name  Model      Firmware          IMEI             IMSI             Number        ';
const columns = ['ID', 'Group', 'State', 'RSSI', 'Mode', 'Submode', 'Provider Name', 'Model', 'Firmware', 'IMEI', 'IMSI', 'Number'];

function deviceOutput(imsi, imei = '') {
    const values = { ID: 'dongle9', State: 'Free', IMEI: imei, IMSI: imsi };
    let line = '';
    for (const name of columns) {
        line = line.padEnd(header.indexOf(name), ' ') + (values[name] || '');
    }
    return `${header}\n${line}`;
}

test('preserves valid 350 and 352 IMSIs when the modem IMEI is missing', () => {
    for (const [imsi, imei] of [['350001000000001', ''], ['352001000000001', '-']]) {
        const [device] = parseDongleDevicesOutput(deviceOutput(imsi, imei), { [imsi]: '+15550100101' }, {
            dongle9: { imei: '351234567890123' }
        });
        assert.equal(device.IMEI, imei);
        assert.equal(device.IMSI, imsi);
        assert.equal(device.Number, '+15550100101');
    }
});

test('repairs a transposition only if the candidate matches the IMEI configured for that slot', () => {
    const imei = '861234567890123';
    const output = deviceOutput(imei, 'Unknown');
    const [unconfirmed] = parseDongleDevicesOutput(output, {}, { dongle8: { imei } });
    assert.equal(unconfirmed.IMEI, 'Unknown');
    assert.equal(unconfirmed.IMSI, imei);

    const [confirmed] = parseDongleDevicesOutput(output, { [imei]: '+15550100101' }, {
        dongle9: { imei, audio: '/dev/ttyUSB1', data: '/dev/ttyUSB2' }
    });
    assert.equal(confirmed.IMEI, imei);
    assert.equal(confirmed.IMSI, '');
    assert.equal(confirmed.Number, '+15550100101');
    assert.equal(confirmed.audio, '/dev/ttyUSB1');
    assert.equal(confirmed.data, '/dev/ttyUSB2');
});

test('does not replace an IMEI already reported in its own column', () => {
    const imei = '861234567890123';
    const configuredImei = '351234567890123';
    const [device] = parseDongleDevicesOutput(deviceOutput(configuredImei, imei), {}, {
        dongle9: { imei: configuredImei }
    });
    assert.equal(device.IMEI, imei);
    assert.equal(device.IMSI, configuredImei);
});
