'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    defaultAppFeatures,
    parseAppFeatures,
    planCallWaitingReconcile,
    computePresenceState,
    mailboxEnabled,
    AppFeaturesService,
    AppFeaturesError
} = require('../lib/app-features');
const { parseDndOutput } = require('../lib/app-presence');

test('app features defaults match the desktop app contract', () => {
    assert.deepEqual(defaultAppFeatures(), {
        presence: { enabled: true, show_away_reason: true },
        call_waiting: {
            enabled: false,
            extensions: [],
            actions: { transfer: true, decline: true, voicemail: true }
        },
        managed_cw: []
    });
    assert.deepEqual(parseAppFeatures({}), defaultAppFeatures());
});

test('app features parse keeps explicit values and normalizes extensions', () => {
    const parsed = parseAppFeatures({
        presence: { enabled: false, show_away_reason: false },
        call_waiting: {
            enabled: true,
            extensions: [101, '101', '102'],
            actions: { transfer: false, decline: true, voicemail: false }
        }
    }, { validExtensions: new Set(['101', '102']) });

    assert.deepEqual(parsed.presence, { enabled: false, show_away_reason: false });
    assert.deepEqual(parsed.call_waiting.extensions, ['101', '102']);
    assert.deepEqual(parsed.call_waiting.actions, { transfer: false, decline: true, voicemail: false });
    assert.deepEqual(parsed.managed_cw, []);
});

test('app features reject non-digit, unknown and non-boolean values', () => {
    assert.throws(
        () => parseAppFeatures({ call_waiting: { extensions: ['10a'] } }),
        (error) => error instanceof AppFeaturesError && error.code === 'invalid_extensions'
    );
    assert.throws(
        () => parseAppFeatures({ call_waiting: { extensions: ['103'] } }, { validExtensions: new Set(['101']) }),
        (error) => error instanceof AppFeaturesError && error.code === 'invalid_extensions'
    );
    assert.throws(
        () => parseAppFeatures({ presence: { enabled: 'maybe' } }),
        (error) => error instanceof AppFeaturesError && error.code === 'invalid_app_features'
    );
});

test('CW reconcile only touches previously managed extensions', () => {
    const enabled = {
        call_waiting: { enabled: true, extensions: ['101', '102'], actions: {} }
    };
    assert.deepEqual(planCallWaitingReconcile(['101'], enabled), {
        put: ['102'],
        del: [],
        managed: ['101', '102']
    });

    const removed = {
        call_waiting: { enabled: true, extensions: ['101'], actions: {} }
    };
    assert.deepEqual(planCallWaitingReconcile(['101', '102'], removed), {
        put: [],
        del: ['102'],
        managed: ['101']
    });

    const disabled = {
        call_waiting: { enabled: false, extensions: ['101', '102'], actions: {} }
    };
    assert.deepEqual(planCallWaitingReconcile(['101', '102'], disabled), {
        put: [],
        del: ['101', '102'],
        managed: []
    });

    // An unmanaged Asterisk setting is never in `del`.
    assert.deepEqual(planCallWaitingReconcile([], enabled).del, []);
});

test('presence precedence is offline > on_call > ringing > dnd > away > available', () => {
    assert.equal(computePresenceState({
        online: false, callState: 'Up', dnd: true, agentStatus: 'busy'
    }), 'offline');
    assert.equal(computePresenceState({
        online: true, callState: 'In Call', dnd: true, agentStatus: 'busy'
    }), 'on_call');
    assert.equal(computePresenceState({
        online: true, callState: 'Ringing', dnd: true, agentStatus: 'busy'
    }), 'ringing');
    assert.equal(computePresenceState({
        online: true, callState: '', dnd: true, agentStatus: 'busy'
    }), 'dnd');
    assert.equal(computePresenceState({
        online: true, callState: '', dnd: false, agentStatus: 'break'
    }), 'away');
    assert.equal(computePresenceState({
        online: true, callState: '', dnd: false, agentStatus: 'available'
    }), 'available');
});

test('mailboxEnabled treats novm and empty as no mailbox', () => {
    assert.equal(mailboxEnabled('novm'), false);
    assert.equal(mailboxEnabled('NOVM'), false);
    assert.equal(mailboxEnabled(''), false);
    assert.equal(mailboxEnabled(null), false);
    assert.equal(mailboxEnabled('default'), true);
    assert.equal(mailboxEnabled('enabled'), true);
});

test('failed CW writes are retried instead of being recorded as managed', () => {
    const plan = { put: ['101', '102'], del: ['103'], managed: ['101', '102'] };
    const result = {
        warnings: ['put CW 102: failed'],
        failedPut: new Set(['102']),
        failedDel: new Set(['103'])
    };
    assert.deepEqual(AppFeaturesService.settleManaged(plan, result), ['101', '103']);
});

test('DND AstDB output parses only the DND family', () => {
    assert.deepEqual(parseDndOutput([
        '/DND/101 : YES',
        '/DND/102 : NO',
        '/CW/103 : ENABLED',
        '0 results found.'
    ].join('\n')), { 101: true, 102: false });
});
