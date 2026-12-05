'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    APP_FEATURES,
    computePresenceState,
    mailboxEnabled,
    hasVoicemail
} = require('../lib/app-features');
const { parseDndOutput } = require('../lib/app-presence');

test('the extension app-features contract is presence, always on', () => {
    assert.deepEqual(APP_FEATURES, {
        presence: { enabled: true, show_away_reason: true }
    });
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

test('hasVoicemail reads the extension mailbox and refuses non-digit extensions', async () => {
    const asked = [];
    const pool = {
        query: async (sql, params) => {
            asked.push(params[0]);
            return [[{ voicemail: params[0] === '101' ? 'default' : 'novm' }]];
        }
    };
    assert.equal(await hasVoicemail(pool, '101'), true);
    assert.equal(await hasVoicemail(pool, '102'), false);
    assert.equal(await hasVoicemail(pool, '10a'), false, 'never queries an invalid extension');
    assert.deepEqual(asked, ['101', '102']);

    const failing = { query: async () => { throw new Error('db down'); } };
    assert.equal(await hasVoicemail(failing, '101'), false, 'a database error is "no mailbox"');
});

test('DND AstDB output parses only the DND family', () => {
    assert.deepEqual(parseDndOutput([
        '/DND/101 : YES',
        '/DND/102 : NO',
        '/CW/103 : ENABLED',
        '0 results found.'
    ].join('\n')), { 101: true, 102: false });
});
