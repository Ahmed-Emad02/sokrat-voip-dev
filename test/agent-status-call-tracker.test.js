'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAgentStatusCallTracker } = require('../lib/agent-status-call-tracker');

const EXTENSIONS = new Set(['101', '102', '107', '305']);

function getExtension(value) {
    const clean = String(value == null ? '' : value).trim();
    if (!clean) return '';
    if (EXTENSIONS.has(clean)) return clean;

    let match = /^(?:SIP|PJSIP)\/([^@\/,;-]+)/i.exec(clean);
    if (match && EXTENSIONS.has(match[1])) return match[1];

    match = /^Local[0-9]?\/([^@\/,;-]+)/i.exec(clean);
    if (match && EXTENSIONS.has(match[1])) return match[1];

    return '';
}

function makeTracker() {
    const ended = [];
    const tracker = createAgentStatusCallTracker({
        getExtension,
        onCallEnd(payload) { ended.push(payload); }
    });
    return { tracker, ended };
}

function event(name, channel, extra = {}) {
    return { Event: name, Channel: channel, ...extra };
}

function inboundAnswered(tracker, linkedid = 'in.1') {
    tracker.handleEvent(event('Newchannel', 'PJSIP/trunk-00000001', {
        Uniqueid: `${linkedid}.1`,
        Linkedid: linkedid,
        Context: 'from-trunk',
        Exten: '101',
        CallerIDNum: '5550100',
        ChannelState: '6',
        ChannelStateDesc: 'Up'
    }));
    tracker.handleEvent(event('Newchannel', 'PJSIP/101-00000002', {
        Uniqueid: `${linkedid}.2`,
        Linkedid: linkedid,
        Context: 'from-internal',
        Exten: '101',
        CallerIDNum: '5550100',
        ChannelState: '5',
        ChannelStateDesc: 'Ringing'
    }));
    tracker.handleEvent(event('Newstate', 'PJSIP/101-00000002', {
        Uniqueid: `${linkedid}.2`,
        Linkedid: linkedid,
        ChannelState: '6',
        ChannelStateDesc: 'Up'
    }));
}

function outboundAnswered(tracker, linkedid = 'out.1') {
    tracker.handleEvent(event('Newchannel', 'PJSIP/101-00000011', {
        Uniqueid: linkedid,
        Linkedid: linkedid,
        Context: 'from-internal',
        Exten: '5550199',
        CallerIDNum: '101',
        ChannelState: '6',
        ChannelStateDesc: 'Up'
    }));
    tracker.handleEvent(event('Newchannel', 'PJSIP/trunk-00000012', {
        Uniqueid: `${linkedid}.2`,
        Linkedid: linkedid,
        Context: 'from-internal',
        Exten: '5550199',
        CallerIDNum: '101',
        ChannelState: '5',
        ChannelStateDesc: 'Ringing'
    }));
    tracker.handleEvent(event('Newstate', 'PJSIP/trunk-00000012', {
        Uniqueid: `${linkedid}.2`,
        Linkedid: linkedid,
        ChannelState: '6',
        ChannelStateDesc: 'Up'
    }));
}

test('an inbound call becomes busy when the agent answers, then reports inbound exactly once', () => {
    const { tracker, ended } = makeTracker();

    tracker.handleEvent(event('Newchannel', 'PJSIP/trunk-00000001', {
        Uniqueid: '100.1', Linkedid: '100',
        Context: 'from-trunk', Exten: '101', CallerIDNum: '5550100',
        ChannelState: '6', ChannelStateDesc: 'Up'
    }));
    assert.equal(tracker.isBusy('101'), false, 'an answered trunk leg is not an agent call');

    tracker.handleEvent(event('Newchannel', 'PJSIP/101-00000002', {
        Uniqueid: '100.2', Linkedid: '100',
        Context: 'from-internal', Exten: '101', CallerIDNum: '5550100',
        ChannelState: '5', ChannelStateDesc: 'Ringing'
    }));
    assert.equal(tracker.isBusy('101'), false, 'a ringing endpoint is not connected');

    tracker.handleEvent(event('Newstate', 'PJSIP/101-00000002', {
        Uniqueid: '100.2', Linkedid: '100',
        ChannelState: '6', ChannelStateDesc: 'Up'
    }));
    assert.equal(tracker.isBusy('101'), true);

    tracker.handleEvent(event('Hangup', 'PJSIP/trunk-00000001', {
        Uniqueid: '100.1', Linkedid: '100', Cause: '16'
    }));
    assert.equal(tracker.isBusy('101'), true, 'the caller leg ending does not release the agent leg');

    tracker.handleEvent(event('Hangup', 'PJSIP/101-00000002', {
        Uniqueid: '100.2', Linkedid: '100', Cause: '16'
    }));
    tracker.handleEvent(event('Hangup', 'PJSIP/101-00000002', {
        Uniqueid: '100.2', Linkedid: '100', Cause: '16'
    }));
    tracker.handleEvent(event('ChannelDestroy', 'PJSIP/101-00000002', {
        Uniqueid: '100.2', Linkedid: '100'
    }));

    assert.equal(tracker.isBusy('101'), false);
    assert.deepEqual(ended, [{ extension: '101', direction: 'inbound', queue: false }]);
});

test('an outbound call is not connected until the trunk answers', () => {
    const { tracker, ended } = makeTracker();

    tracker.handleEvent(event('Newchannel', 'PJSIP/101-00000011', {
        Uniqueid: '200', Linkedid: '200',
        Context: 'from-internal', Exten: '5550199', CallerIDNum: '101',
        ChannelState: '6', ChannelStateDesc: 'Up'
    }));
    tracker.handleEvent(event('Newchannel', 'PJSIP/trunk-00000012', {
        Uniqueid: '200.2', Linkedid: '200',
        Context: 'from-internal', Exten: '5550199', CallerIDNum: '101',
        ChannelState: '5', ChannelStateDesc: 'Ringing'
    }));
    assert.equal(tracker.isBusy('101'), false, 'the agent endpoint being Up is not a trunk answer');

    tracker.handleEvent(event('Newstate', 'PJSIP/trunk-00000012', {
        Uniqueid: '200.2', Linkedid: '200',
        ChannelState: '6', ChannelStateDesc: 'Up'
    }));
    assert.equal(tracker.isBusy('101'), true);

    tracker.handleEvent(event('Hangup', 'PJSIP/101-00000011', {
        Uniqueid: '200', Linkedid: '200'
    }));
    assert.deepEqual(ended, [{ extension: '101', direction: 'outbound', queue: false }]);
});

test('an internal call keeps both agents busy and reports internal for both', () => {
    const { tracker, ended } = makeTracker();

    tracker.handleEvent(event('Newchannel', 'PJSIP/101-00000021', {
        Uniqueid: '300', Linkedid: '300',
        Context: 'from-internal', Exten: '102', CallerIDNum: '101',
        ChannelState: '6', ChannelStateDesc: 'Up'
    }));
    tracker.handleEvent(event('Newchannel', 'PJSIP/102-00000022', {
        Uniqueid: '300.2', Linkedid: '300',
        Context: 'from-internal', Exten: '102', CallerIDNum: '101',
        ChannelState: '5', ChannelStateDesc: 'Ringing'
    }));
    assert.equal(tracker.isBusy('101'), false, 'the caller is not connected while the callee rings');
    assert.equal(tracker.isBusy('102'), false);

    tracker.handleEvent(event('Newstate', 'PJSIP/102-00000022', {
        Uniqueid: '300.2', Linkedid: '300',
        ChannelState: '6', ChannelStateDesc: 'Up'
    }));
    assert.equal(tracker.isBusy('101'), true);
    assert.equal(tracker.isBusy('102'), true);

    tracker.handleEvent(event('Hangup', 'PJSIP/101-00000021', {
        Uniqueid: '300', Linkedid: '300'
    }));
    assert.deepEqual(ended, [{ extension: '101', direction: 'internal', queue: false }]);
    assert.equal(tracker.isBusy('102'), true, 'the callee remains in the call');

    tracker.handleEvent(event('Hangup', 'PJSIP/102-00000022', {
        Uniqueid: '300.2', Linkedid: '300'
    }));
    assert.deepEqual(ended, [
        { extension: '101', direction: 'internal', queue: false },
        { extension: '102', direction: 'internal', queue: false }
    ]);
});

test('DialEnd ANSWER is enough to connect an outbound call without a Newstate', () => {
    const { tracker, ended } = makeTracker();

    tracker.handleEvent(event('Newchannel', 'PJSIP/101-00000061', {
        Uniqueid: '620', Linkedid: '620',
        Context: 'from-internal', Exten: '5550199', CallerIDNum: '101',
        ChannelState: '6', ChannelStateDesc: 'Up'
    }));
    tracker.handleEvent(event('Newchannel', 'PJSIP/trunk-00000062', {
        Uniqueid: '620.2', Linkedid: '620',
        Context: 'from-internal', Exten: '5550199', CallerIDNum: '101',
        ChannelState: '5', ChannelStateDesc: 'Ringing'
    }));
    assert.equal(tracker.isBusy('101'), false);

    tracker.handleEvent(event('DialEnd', 'PJSIP/101-00000061', {
        Uniqueid: '620', Linkedid: '620',
        CallerIDNum: '101', DialStatus: 'ANSWER'
    }));
    assert.equal(tracker.isBusy('101'), true);

    tracker.handleEvent(event('Hangup', 'PJSIP/101-00000061', {
        Uniqueid: '620', Linkedid: '620'
    }));
    assert.deepEqual(ended, [{ extension: '101', direction: 'outbound', queue: false }]);
});

test('unanswered calls never emit, even with duplicate and non-terminal hangup events', () => {
    const { tracker, ended } = makeTracker();

    tracker.handleEvent(event('Newchannel', 'PJSIP/trunk-00000031', {
        Uniqueid: '400.1', Linkedid: '400',
        Context: 'from-trunk', Exten: '101', CallerIDNum: '5550101',
        ChannelState: '6', ChannelStateDesc: 'Up'
    }));
    tracker.handleEvent(event('Newchannel', 'PJSIP/101-00000032', {
        Uniqueid: '400.2', Linkedid: '400',
        Context: 'from-internal', Exten: '101', CallerIDNum: '5550101',
        ChannelState: '5', ChannelStateDesc: 'Ringing'
    }));
    tracker.handleEvent(event('DialEnd', 'PJSIP/trunk-00000031', {
        Uniqueid: '400.1', Linkedid: '400', DialStatus: 'NOANSWER'
    }));
    tracker.handleEvent(event('HangupRequest', 'PJSIP/101-00000032', {
        Uniqueid: '400.2', Linkedid: '400'
    }));
    tracker.handleEvent(event('Hangup', 'PJSIP/101-00000032', {
        Uniqueid: '400.2', Linkedid: '400'
    }));
    tracker.handleEvent(event('ChannelDestroy', 'PJSIP/trunk-00000031', {
        Uniqueid: '400.1', Linkedid: '400'
    }));

    assert.equal(tracker.isBusy('101'), false);
    assert.deepEqual(ended, []);
});

test('late bridge or state events cannot resurrect a call that already ended', () => {
    const { tracker, ended } = makeTracker();
    inboundAnswered(tracker, '420');

    tracker.handleEvent(event('Hangup', 'PJSIP/101-00000002', {
        Uniqueid: '420.2', Linkedid: '420'
    }));
    tracker.handleEvent(event('Hangup', 'PJSIP/trunk-00000001', {
        Uniqueid: '420.1', Linkedid: '420'
    }));
    assert.deepEqual(ended, [{ extension: '101', direction: 'inbound', queue: false }]);

    tracker.handleEvent(event('BridgeEnter', 'PJSIP/101-00000002', {
        Uniqueid: '420.2', Linkedid: '420'
    }));
    tracker.handleEvent(event('Newstate', 'PJSIP/101-00000002', {
        Uniqueid: '420.2', Linkedid: '420',
        ChannelState: '6', ChannelStateDesc: 'Up'
    }));

    assert.equal(tracker.isBusy('101'), false);
    assert.deepEqual(ended, [{ extension: '101', direction: 'inbound', queue: false }]);
});

test('hold and unhold keep the connected call busy and do not emit early', () => {
    const { tracker, ended } = makeTracker();
    inboundAnswered(tracker, '500');

    tracker.handleEvent(event('Hold', 'PJSIP/101-00000002', {
        Uniqueid: '500.2', Linkedid: '500'
    }));
    tracker.handleEvent(event('MusicOnHoldStart', 'PJSIP/101-00000002', {
        Uniqueid: '500.2', Linkedid: '500'
    }));
    assert.equal(tracker.isBusy('101'), true);
    assert.deepEqual(ended, []);

    tracker.handleEvent(event('Unhold', 'PJSIP/101-00000002', {
        Uniqueid: '500.2', Linkedid: '500'
    }));
    tracker.handleEvent(event('MusicOnHoldStop', 'PJSIP/101-00000002', {
        Uniqueid: '500.2', Linkedid: '500'
    }));
    assert.equal(tracker.isBusy('101'), true);

    tracker.handleEvent(event('Hangup', 'PJSIP/101-00000002', {
        Uniqueid: '500.2', Linkedid: '500'
    }));
    assert.deepEqual(ended, [{ extension: '101', direction: 'inbound', queue: false }]);
});

test('overlapping calls keep the agent busy until the last connected call ends', () => {
    const { tracker, ended } = makeTracker();
    inboundAnswered(tracker, '600');
    outboundAnswered(tracker, '610');

    tracker.handleEvent(event('Hangup', 'PJSIP/101-00000002', {
        Uniqueid: '600.2', Linkedid: '600'
    }));
    assert.equal(tracker.isBusy('101'), true, 'the outbound call is still connected');
    assert.deepEqual(ended, []);

    tracker.handleEvent(event('Hangup', 'PJSIP/101-00000011', {
        Uniqueid: '610', Linkedid: '610'
    }));
    assert.equal(tracker.isBusy('101'), false);
    assert.deepEqual(ended, [{ extension: '101', direction: 'outbound', queue: false }]);
});

test('transfer leg churn does not release the agent between the two call legs', () => {
    const { tracker, ended } = makeTracker();
    inboundAnswered(tracker, '700');

    tracker.handleEvent(event('Newchannel', 'PJSIP/101-00000041', {
        Uniqueid: '710', Linkedid: '710',
        Context: 'from-internal', Exten: '102', CallerIDNum: '101',
        ChannelState: '6', ChannelStateDesc: 'Up'
    }));
    tracker.handleEvent(event('Newchannel', 'PJSIP/102-00000042', {
        Uniqueid: '710.2', Linkedid: '710',
        Context: 'from-internal', Exten: '102', CallerIDNum: '101',
        ChannelState: '6', ChannelStateDesc: 'Up'
    }));
    assert.equal(tracker.isBusy('101'), true);

    tracker.handleEvent(event('AttendedTransfer', 'PJSIP/101-00000041', {
        Uniqueid: '710', Linkedid: '710',
        TransfereeChannel: 'PJSIP/trunk-00000001',
        TransfereeUniqueid: '700.1',
        TransfereeLinkedid: '700',
        DestChannel: 'PJSIP/102-00000042',
        DestUniqueid: '710.2',
        DestLinkedid: '710'
    }));
    assert.equal(tracker.isBusy('101'), true, 'the transfer merge must not release the agent');

    tracker.handleEvent(event('Hangup', 'PJSIP/101-00000002', {
        Uniqueid: '700.2', Linkedid: '700'
    }));
    assert.equal(tracker.isBusy('101'), true, 'the consult leg is still connected');
    assert.deepEqual(ended, []);

    tracker.handleEvent(event('Hangup', 'PJSIP/101-00000041', {
        Uniqueid: '710', Linkedid: '710'
    }));
    assert.equal(tracker.isBusy('101'), false);
    assert.deepEqual(ended, [{ extension: '101', direction: 'inbound', queue: false }]);
});

test('a queue call carries queue=true and never makes the caller leg count as an agent call', () => {
    const { tracker, ended } = makeTracker();

    tracker.handleEvent({
        Event: 'QueueCallerJoin',
        Queue: '500',
        Channel: 'PJSIP/trunk-00000051',
        Uniqueid: '800.1',
        Linkedid: '800'
    });
    tracker.handleEvent(event('Newchannel', 'PJSIP/trunk-00000051', {
        Uniqueid: '800.1', Linkedid: '800',
        Context: 'from-trunk', Exten: '500', CallerIDNum: '5550102',
        ChannelState: '6', ChannelStateDesc: 'Up'
    }));
    tracker.handleEvent(event('Newchannel', 'PJSIP/107-00000052', {
        Uniqueid: '800.2', Linkedid: '800',
        Context: 'from-queue', Exten: '107', CallerIDNum: '5550102',
        ChannelState: '5', ChannelStateDesc: 'Ringing'
    }));
    assert.equal(tracker.isBusy('107'), false);

    tracker.handleEvent(event('Newstate', 'PJSIP/107-00000052', {
        Uniqueid: '800.2', Linkedid: '800',
        ChannelState: '6', ChannelStateDesc: 'Up'
    }));
    assert.equal(tracker.isBusy('107'), true);

    tracker.handleEvent(event('Hangup', 'PJSIP/107-00000052', {
        Uniqueid: '800.2', Linkedid: '800'
    }));
    assert.deepEqual(ended, [{ extension: '107', direction: 'inbound', queue: true }]);
});

test('a FreePBX from-queue local member marks the call as a queue call', () => {
    const { tracker, ended } = makeTracker();

    tracker.handleEvent(event('Newchannel', 'PJSIP/trunk-00000101', {
        Uniqueid: '810.1', Linkedid: '810',
        Context: 'from-trunk', Exten: '500', CallerIDNum: '5550103',
        ChannelState: '6', ChannelStateDesc: 'Up'
    }));
    tracker.handleEvent(event('Newchannel', 'Local/107@from-queue/n', {
        Uniqueid: '810.2', Linkedid: '810',
        Context: 'from-queue', Exten: '107', CallerIDNum: '5550103',
        ChannelState: '5', ChannelStateDesc: 'Ringing'
    }));
    tracker.handleEvent(event('Newchannel', 'PJSIP/107-00000102', {
        Uniqueid: '810.3', Linkedid: '810',
        Context: 'from-queue', Exten: '107', CallerIDNum: '5550103',
        ChannelState: '5', ChannelStateDesc: 'Ringing'
    }));
    tracker.handleEvent(event('Newstate', 'PJSIP/107-00000102', {
        Uniqueid: '810.3', Linkedid: '810',
        ChannelState: '6', ChannelStateDesc: 'Up'
    }));
    assert.equal(tracker.isBusy('107'), true);

    tracker.handleEvent(event('Hangup', 'PJSIP/107-00000102', {
        Uniqueid: '810.3', Linkedid: '810'
    }));
    assert.deepEqual(ended, [{ extension: '107', direction: 'inbound', queue: true }]);
});

test('supervision is excluded: spying on an agent neither ends nor marks the agent call', () => {
    const { tracker, ended } = makeTracker();
    inboundAnswered(tracker, '900');

    tracker.handleEvent({
        Event: 'ChanSpyStart',
        SpyerChannel: 'PJSIP/sv12345678-00000091',
        SpyerUniqueid: '901',
        SpyerLinkedid: '901',
        SpyeeChannel: 'PJSIP/101-00000002',
        SpyeeUniqueid: '900.2',
        SpyeeLinkedid: '900'
    });

    assert.equal(tracker.isBusy('101'), true, 'the monitored agent is still on the real call');
    assert.deepEqual(ended, []);

    tracker.handleEvent(event('Hangup', 'PJSIP/101-00000002', {
        Uniqueid: '900.2', Linkedid: '900'
    }));
    assert.deepEqual(ended, [{ extension: '101', direction: 'inbound', queue: false }]);
});

test('a supervisor extension using a supervision context is never treated as an agent call', () => {
    const { tracker, ended } = makeTracker();

    tracker.handleEvent(event('Newchannel', 'PJSIP/305-00000092', {
        Uniqueid: '910', Linkedid: '910',
        Context: 'from-sokrat-supervise-session', Exten: 'supervise',
        CallerIDNum: '305', ChannelState: '6', ChannelStateDesc: 'Up'
    }));
    tracker.handleEvent(event('Newstate', 'PJSIP/305-00000092', {
        Uniqueid: '910', Linkedid: '910',
        ChannelState: '6', ChannelStateDesc: 'Up'
    }));
    assert.equal(tracker.isBusy('305'), false);

    tracker.handleEvent(event('Hangup', 'PJSIP/305-00000092', {
        Uniqueid: '910', Linkedid: '910'
    }));
    assert.deepEqual(ended, []);
});

test('reset clears busy state without emitting, and reconcile marks lost calls ended once', () => {
    const { tracker, ended } = makeTracker();
    inboundAnswered(tracker, '1000');

    tracker.reset();
    assert.equal(tracker.isBusy('101'), false);
    assert.deepEqual(ended, [], 'reset is silent');

    inboundAnswered(tracker, '1010');
    const result = tracker.reconcile([], { emitEnded: true });
    assert.deepEqual(result.busy, []);
    assert.deepEqual(result.ended, [{ extension: '101', direction: 'inbound', queue: false }]);
    assert.deepEqual(ended, [{ extension: '101', direction: 'inbound', queue: false }]);
    assert.equal(tracker.isBusy('101'), false);
});

test('reconcile from live channel records restores busy state and keeps a surviving call silent', () => {
    const { tracker, ended } = makeTracker();
    inboundAnswered(tracker, '1100');

    const result = tracker.reconcile([
        {
            Channel: 'PJSIP/trunk-00001101',
            Uniqueid: '1110.1',
            Linkedid: '1110',
            Context: 'from-trunk',
            Exten: '101',
            CallerIDNum: '5550104',
            ChannelState: '6',
            ChannelStateDesc: 'Up'
        },
        {
            Channel: 'PJSIP/101-00001102',
            Uniqueid: '1110.2',
            Linkedid: '1110',
            Context: 'from-internal',
            Exten: '101',
            CallerIDNum: '5550104',
            ChannelState: '6',
            ChannelStateDesc: 'Up'
        }
    ]);

    assert.deepEqual(result.busy, ['101']);
    assert.deepEqual(result.ended, [], 'the agent is still on a call after reconnect');
    assert.deepEqual(ended, []);
    assert.equal(tracker.isBusy('101'), true);
});

test('reconcile accepts normalized CoreShowChannels rows (lowercase fields)', () => {
    const { tracker, ended } = makeTracker();

    const result = tracker.reconcile([
        {
            channel: 'PJSIP/trunk-00001201',
            uniqueid: '1200',
            linkedid: '1200',
            state: 'Up',
            application: 'AppDial',
            data: 'PJSIP/101-00001202',
            exten: '101',
            bridgeId: 'bridge-1200'
        },
        {
            channel: 'PJSIP/101-00001202',
            uniqueid: '1200.2',
            linkedid: '1200',
            state: 'Up',
            application: 'AppDial',
            data: 'PJSIP/trunk-00001201',
            exten: '101',
            bridgeId: 'bridge-1200'
        }
    ]);

    assert.deepEqual(result.busy, ['101']);
    assert.equal(tracker.isBusy('101'), true);

    const cleared = tracker.reconcile([]);
    assert.deepEqual(cleared.ended, [{ extension: '101', direction: 'inbound', queue: false }]);
    assert.deepEqual(ended, [{ extension: '101', direction: 'inbound', queue: false }]);
});

test('reconcile accepts the extension-level snapshot shape used by the call-state helper', () => {
    const { tracker, ended } = makeTracker();

    const result = tracker.reconcile([
        { extension: '107', state: 'In Call', queue: true }
    ]);

    assert.deepEqual(result.busy, ['107']);
    assert.equal(tracker.isBusy('107'), true);

    const cleared = tracker.reconcile([]);
    assert.deepEqual(cleared.ended, [{ extension: '107', direction: 'inbound', queue: true }]);
    assert.deepEqual(ended, [{ extension: '107', direction: 'inbound', queue: true }]);
});
