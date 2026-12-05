'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    defaultAppFeatures,
    parseAppFeatures,
    computePresenceState,
    mailboxEnabled,
    AppFeaturesError
} = require('../lib/app-features');
const { parseDndOutput } = require('../lib/app-presence');

test('app features defaults match the desktop app contract', () => {
    assert.deepEqual(defaultAppFeatures(), {
        presence: { enabled: true, show_away_reason: true }
    });
    assert.deepEqual(parseAppFeatures({}), defaultAppFeatures());
});

test('app features parse keeps explicit values', () => {
    const parsed = parseAppFeatures({ presence: { enabled: false, show_away_reason: false } });
    assert.deepEqual(parsed, { presence: { enabled: false, show_away_reason: false } });
});

test('a stored row that still carries call waiting parses to presence only', () => {
    const parsed = parseAppFeatures({
        presence: { enabled: true, show_away_reason: false },
        call_waiting: { enabled: true, extensions: ['101'], actions: { transfer: false } },
        managed_cw: ['101']
    });
    assert.deepEqual(parsed, { presence: { enabled: true, show_away_reason: false } });
});

test('app features reject non-boolean values', () => {
    assert.throws(
        () => parseAppFeatures({ presence: { enabled: 'maybe' } }),
        (error) => error instanceof AppFeaturesError && error.code === 'invalid_app_features'
    );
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

test('DND AstDB output parses only the DND family', () => {
    assert.deepEqual(parseDndOutput([
        '/DND/101 : YES',
        '/DND/102 : NO',
        '/CW/103 : ENABLED',
        '0 results found.'
    ].join('\n')), { 101: true, 102: false });
});
