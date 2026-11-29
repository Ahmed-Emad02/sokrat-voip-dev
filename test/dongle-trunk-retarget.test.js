'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { planTrunkRetargets } = require('../lib/dongle-trunk-retarget');

const OLD = '359574035892190';
const NEW = '868402004059530';
const OTHER = '359945031447504';

test('replaced modem: IMEI-pinned trunk follows the slot to the new modem', () => {
    const result = planTrunkRetargets({
        previousRows: [{ dongle_name: 'dongle3', imei: OLD }, { dongle_name: 'dongle1', imei: OTHER }],
        slots: [{ dongle_name: 'dongle3', imei: NEW }, { dongle_name: 'dongle1', imei: OTHER }],
        trunks: [
            { trunkid: 15, channelid: `dongle/i:${OLD}/$OUTNUM$` },
            { trunkid: 6, channelid: `dongle/i:${OTHER}/$OUTNUM$` }
        ]
    });
    assert.deepEqual(result, [{
        trunkid: 15, dongleName: 'dongle3', from: OLD, to: NEW, channelid: `dongle/i:${NEW}/$OUTNUM$`
    }]);
});

test('modem moved to another slot keeps its trunk', () => {
    const result = planTrunkRetargets({
        previousRows: [{ dongle_name: 'dongle1', imei: OLD }, { dongle_name: 'dongle3', imei: NEW }],
        slots: [{ dongle_name: 'dongle1', imei: NEW }, { dongle_name: 'dongle3', imei: OLD }],
        trunks: [{ trunkid: 15, channelid: `dongle/i:${OLD}/$OUTNUM$` }]
    });
    assert.deepEqual(result, []);
});

test('slot without a live IMEI does not retarget', () => {
    const result = planTrunkRetargets({
        previousRows: [{ dongle_name: 'dongle3', imei: OLD }],
        slots: [{ dongle_name: 'dongle3', imei: null }],
        trunks: [{ trunkid: 15, channelid: `dongle/i:${OLD}/$OUTNUM$` }]
    });
    assert.deepEqual(result, []);
});
