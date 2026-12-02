'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { samePeer, messagePeer, hideMessages } = require('../lib/sms-hidden');

test('peers match on digits and long suffixes only', () => {
    assert.ok(samePeer('+201011714210', '01011714210'));
    assert.ok(samePeer('01011714210', '01011714210'));
    assert.ok(!samePeer('01011714210', '4210'));
    assert.ok(!samePeer('01011714210', '01011714211'));
    assert.ok(samePeer('VODAFONE', 'VODAFONE'));
});

test('the peer of a message depends on its direction', () => {
    assert.strictEqual(messagePeer({ direction: 'outgoing', recipient: '0100' }), '0100');
    assert.strictEqual(messagePeer({ direction: 'incoming', sender: '0111' }), '0111');
});

test('hiding inserts unique ids for the extension only', async () => {
    const calls = [];
    const pool = { query: async (sql, params) => { calls.push({ sql, params }); return [{}]; } };
    assert.strictEqual(await hideMessages(pool, '151', ['a', 'a', '', 'b']), 2);
    assert.deepStrictEqual(calls[0].params[0], [['151', 'a'], ['151', 'b']]);
    assert.strictEqual(await hideMessages(pool, '151', []), 0);
});
