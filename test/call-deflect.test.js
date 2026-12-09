'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    normalizeAmiChannelRow,
    selectDeflectChannels,
    findDongleChannel,
    buildViaDongle,
    normalizeSimNumber,
    buildVoicemailRedirect
} = require('../lib/call-deflect');

const row = (channel, { linkedid, uniqueid, state = 'Ringing', application = '', data = '', bridgeId = '' } = {}) => ({
    channel,
    uniqueid: uniqueid || linkedid,
    linkedid,
    state,
    application,
    data,
    exten: '',
    bridgeId
});

test('deflect selects the dongle trunk for an inbound GSM call ringing an extension', () => {
    const rows = [
        row('Dongle/dongle3-0100000010', { linkedid: '1700000000.1', state: 'Ring', application: 'Dial', data: 'PJSIP/103,20,tr' }),
        row('PJSIP/103-00000002', { linkedid: '1700000000.1', uniqueid: '1700000000.2', state: 'Ringing', application: 'AppDial', data: '(Outgoing Line)' })
    ];
    assert.deepEqual(selectDeflectChannels(rows, '103'), {
        calleeChannel: 'PJSIP/103-00000002',
        callerChannel: 'Dongle/dongle3-0100000010',
        linkedid: '1700000000.1',
        reason: 'ok'
    });
});

test('deflect selects the internal caller when one extension rings another', () => {
    const rows = [
        row('PJSIP/104-00000001', { linkedid: '1700000001.1', state: 'Ring', application: 'Dial', data: 'PJSIP/103,20,tr' }),
        row('PJSIP/103-00000002', { linkedid: '1700000001.1', uniqueid: '1700000001.2', state: 'Ringing', application: 'AppDial', data: '(Outgoing Line)' })
    ];
    const selection = selectDeflectChannels(rows, '103');
    assert.equal(selection.calleeChannel, 'PJSIP/103-00000002');
    assert.equal(selection.callerChannel, 'PJSIP/104-00000001');
});

test('deflect selects the queue caller rather than the ringing member', () => {
    const rows = [
        row('SIP/trunk-00000001', { linkedid: '1700000002.1', state: 'Up', application: 'Queue', data: 'sales,,' }),
        row('PJSIP/105-00000002', { linkedid: '1700000002.1', uniqueid: '1700000002.2', state: 'Ringing', application: 'AppDial', data: '(Outgoing Line)' }),
        row('Local/105@from-queue-00000003;1', { linkedid: '1700000002.1', uniqueid: '1700000002.3', state: 'Ringing', application: 'AppDial', data: '(Outgoing Line)' }),
        row('Local/105@from-queue-00000003;2', { linkedid: '1700000002.1', uniqueid: '1700000002.4', state: 'Ringing', application: 'Dial', data: 'PJSIP/105,20,tr' })
    ];
    const selection = selectDeflectChannels(rows, '105');
    assert.equal(selection.calleeChannel, 'PJSIP/105-00000002');
    assert.equal(selection.callerChannel, 'SIP/trunk-00000001');
});

test('deflect rejects an already answered call', () => {
    const rows = [
        row('Dongle/dongle3-0100000010', { linkedid: '1700000003.1', state: 'Up', application: 'Dial', data: 'PJSIP/103' }),
        row('PJSIP/103-00000002', { linkedid: '1700000003.1', uniqueid: '1700000003.2', state: 'Up', application: 'AppDial', data: '(Outgoing Line)' })
    ];
    assert.deepEqual(selectDeflectChannels(rows, '103'), {
        calleeChannel: null,
        callerChannel: null,
        linkedid: '',
        reason: 'no_ringing_call'
    });
});

test('deflect falls back to a Dial/Queue caller without a shared uniqueid', () => {
    const rows = [
        row('SIP/provider-00000009', { linkedid: '1700000004.1', uniqueid: '1700000004.9', state: 'Up', application: 'Dial', data: 'PJSIP/103,20,tr' }),
        row('PJSIP/103-00000002', { linkedid: '1700000004.1', uniqueid: '1700000004.2', state: 'Ringing', application: 'AppDial', data: '(Outgoing Line)' })
    ];
    assert.equal(selectDeflectChannels(rows, '103').callerChannel, 'SIP/provider-00000009');
});

test('deflect ignores channels from another call', () => {
    const rows = [
        row('Dongle/dongle3-0100000010', { linkedid: '1700000005.1', state: 'Ring', application: 'Dial', data: 'PJSIP/103' }),
        row('PJSIP/103-00000002', { linkedid: '1700000005.1', uniqueid: '1700000005.2', state: 'Ringing', application: 'AppDial', data: '(Outgoing Line)' }),
        row('PJSIP/104-00000003', { linkedid: '1700000006.1', state: 'Ring', application: 'Dial', data: 'PJSIP/103' })
    ];
    assert.equal(selectDeflectChannels(rows, '103').callerChannel, 'Dongle/dongle3-0100000010');
});

test('via_dongle reports the dongle carrying an outbound call with its SIM number', () => {
    const rows = [
        row('PJSIP/103-00000001', { linkedid: '1700000010.1', uniqueid: '1700000010.1', state: 'Up', application: 'Dial', data: 'dongle/i:354300023801570/01012345678,300,Tr' }),
        row('Dongle/dongle3-0100000010', { linkedid: '1700000010.1', uniqueid: '1700000010.2', state: 'Up', application: 'AppDial', data: '(Outgoing Line)' })
    ];
    assert.deepEqual(buildViaDongle(rows, '103', { dongle3: '01012345678' }), {
        id: 'dongle3',
        number: '01012345678'
    });
});

test('via_dongle is null without a dongle channel in the call', () => {
    const rows = [
        row('PJSIP/103-00000001', { linkedid: '1700000011.1', state: 'Up', application: 'Dial', data: 'SIP/provider/01012345678' }),
        row('SIP/provider-00000002', { linkedid: '1700000011.1', uniqueid: '1700000011.2', state: 'Up', application: 'AppDial', data: '(Outgoing Line)' })
    ];
    assert.equal(buildViaDongle(rows, '103', { dongle3: '01012345678' }), null);
});

test('via_dongle returns an empty number when the dashboard has no SIM number', () => {
    const rows = [
        row('PJSIP/103-00000001', { linkedid: '1700000012.1', state: 'Up', application: 'Dial', data: 'dongle/i:354300023801570/01012345678' }),
        row('Dongle/dongle3-0100000010', { linkedid: '1700000012.1', uniqueid: '1700000012.2', state: 'Up', application: 'AppDial', data: '(Outgoing Line)' })
    ];
    assert.deepEqual(buildViaDongle(rows, '103', {}), { id: 'dongle3', number: '' });
});

test('via_dongle finds the dongle through the shared bridge when the linkedid differs', () => {
    const rows = [
        row('PJSIP/103-00000001', { linkedid: '1700000013.1', state: 'Up', application: 'AppDial', data: '(Outgoing Line)', bridgeId: 'bridge-7' }),
        row('Dongle/dongle4-0100000011', { linkedid: '1700000014.9', uniqueid: '1700000014.9', state: 'Up', application: 'AppDial', data: '(Outgoing Line)', bridgeId: 'bridge-7' })
    ];
    assert.deepEqual(findDongleChannel(rows, '103'), { id: 'dongle4', channel: 'Dongle/dongle4-0100000011' });
});

test('via_dongle labels the SIM number the modem reports, without the bogus +0', () => {
    const rows = [
        row('PJSIP/103-00000001', { linkedid: '1700000015.1', state: 'Up', application: 'Dial', data: 'dongle/i:352215044511010/01229769056' }),
        row('Dongle/dongle1-0100000012', { linkedid: '1700000015.1', uniqueid: '1700000015.2', state: 'Up', application: 'AppDial', data: '(Outgoing Line)' })
    ];
    assert.deepEqual(buildViaDongle(rows, '103', { dongle1: ' +01229769056 ' }), {
        id: 'dongle1',
        number: '01229769056'
    });
});

test('normalizeSimNumber drops placeholder numbers and trims real ones', () => {
    for (const empty of ['', '   ', '-', 'Unknown', 'unknown', 'None', 'NONE', null, undefined]) {
        assert.equal(normalizeSimNumber(empty), '', String(empty));
    }
    assert.equal(normalizeSimNumber(' +201275888396\n'), '+201275888396');
    assert.equal(normalizeSimNumber('+01229769056'), '01229769056');
    assert.equal(normalizeSimNumber('+0020100112233'), '0020100112233');
    assert.equal(normalizeSimNumber('01012345678'), '01012345678');
});

test('AMI CoreShowChannel rows normalize to the shared channel shape', () => {
    assert.deepEqual(normalizeAmiChannelRow({
        Channel: 'Dongle/dongle3-0100000010',
        Uniqueid: '1700000020.1',
        Linkedid: '1700000020.1',
        ChannelStateDesc: 'Ring',
        Application: 'Dial',
        ApplicationData: 'PJSIP/103',
        Exten: '103',
        BridgeId: '<none>'
    }), {
        channel: 'Dongle/dongle3-0100000010',
        uniqueid: '1700000020.1',
        linkedid: '1700000020.1',
        state: 'Ring',
        application: 'Dial',
        data: 'PJSIP/103',
        exten: '103',
        bridgeId: ''
    });
});

test('call waiting: voicemail deflect picks the ringing caller, never the established call', () => {
    const rows = [
        // Established call already Up on the same extension.
        row('PJSIP/103-00000010', { linkedid: '1700000030.1', uniqueid: '1700000030.2', state: 'Up', application: 'AppDial', data: '(Outgoing Line)' }),
        row('Dongle/dongle2-0100000020', { linkedid: '1700000030.1', uniqueid: '1700000030.1', state: 'Up', application: 'Dial', data: 'PJSIP/103,20,tr' }),
        // Second inbound call ringing the busy extension.
        row('Dongle/dongle1-0100000021', { linkedid: '1700000031.1', uniqueid: '1700000031.1', state: 'Ring', application: 'Dial', data: 'PJSIP/103,20,tr' }),
        row('PJSIP/103-00000011', { linkedid: '1700000031.1', uniqueid: '1700000031.2', state: 'Ringing', application: 'AppDial', data: '(Outgoing Line)' })
    ];
    assert.deepEqual(selectDeflectChannels(rows, '103'), {
        calleeChannel: 'PJSIP/103-00000011',
        callerChannel: 'Dongle/dongle1-0100000021',
        linkedid: '1700000031.1',
        reason: 'ok'
    });
});

test('voicemail redirect resolves to the FreePBX vmu extension in ext-local', () => {
    assert.deepEqual(buildVoicemailRedirect('150'), {
        context: 'ext-local',
        exten: 'vmu150',
        priority: 1
    });
    assert.equal(buildVoicemailRedirect('15a'), null);
    assert.equal(buildVoicemailRedirect(''), null);
});

