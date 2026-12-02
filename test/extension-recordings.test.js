'use strict';

const test = require('node:test');
const assert = require('node:assert');
const rec = require('../lib/extension-recordings');

function fakePool(handlers) {
    const calls = [];
    return {
        calls,
        async query(sql, params) {
            calls.push({ sql, params });
            for (const [match, result] of handlers) {
                if (sql.includes(match)) return [typeof result === 'function' ? result(params) : result];
            }
            return [[]];
        }
    };
}

test('recordings are off unless the policy row says 1', async () => {
    assert.strictEqual(await rec.recordingsAllowed(fakePool([['show_recordings', []]]), '151'), false);
    assert.strictEqual(await rec.recordingsAllowed(fakePool([['show_recordings', [{ show_recordings: 0 }]]]), '151'), false);
    assert.strictEqual(await rec.recordingsAllowed(fakePool([['show_recordings', [{ show_recordings: 1 }]]]), '151'), true);
});

test('the call whose end time matches the app entry wins', async () => {
    const end = Date.parse('2026-12-01T13:02:35Z');
    const pool = fakePool([['ORDER BY c.calldate DESC', [
        { calldate: new Date('2026-12-01T13:01:44Z'), duration: 15, billsec: 15, uniqueid: 'a', linkedid: 'a', recordingfile: 'a.wav' },
        { calldate: new Date('2026-12-01T13:02:25Z'), duration: 10, billsec: 10, uniqueid: 'b', linkedid: 'b', recordingfile: 'b.wav' },
    ]]]);
    const row = await rec.findExtensionCall(pool, { extension: '151', time: end, durationSec: 10, variants: ['150'] });
    assert.strictEqual(row.uniqueid, 'b');
    // ownership is always part of the query, and the number filter when given
    assert.ok(pool.calls[0].params.includes('PJSIP/151-%'));
    assert.ok(pool.calls[0].sql.includes('c.src IN (?)'));
});

test('a call without a number is matched on time and ownership only', async () => {
    const pool = fakePool([['ORDER BY c.calldate DESC', []]]);
    assert.strictEqual(await rec.findExtensionCall(pool, { extension: '151', time: Date.now(), durationSec: 0, variants: [] }), null);
    assert.ok(!pool.calls[0].sql.includes('c.src IN (?)'));
});

test('the recording can come from another leg of the same call', async () => {
    const pool = fakePool([['recordingfile IS NOT NULL', [{ uniqueid: 'trunk', linkedid: 'L', billsec: 30, recordingfile: 'x.wav' }]]]);
    const leg = await rec.findRecordingLeg(pool, { uniqueid: 'agent', linkedid: 'L', recordingfile: '' });
    assert.strictEqual(leg.uniqueid, 'trunk');
    assert.deepStrictEqual(pool.calls[0].params, ['L', 'L']);
});

test('audio is refused when the extension was not on the call', async () => {
    const target = [{ uniqueid: 'u1', linkedid: 'L1', recordingfile: 'x.wav' }];
    const notOwner = fakePool([['WHERE uniqueid = ? AND recordingfile', target], ['SELECT 1 FROM', []]]);
    assert.strictEqual(await rec.extensionOwnsRecording(notOwner, '151', 'u1'), null);
    const owner = fakePool([['WHERE uniqueid = ? AND recordingfile', target], ['SELECT 1 FROM', [{ 1: 1 }]]]);
    assert.strictEqual((await rec.extensionOwnsRecording(owner, '151', 'u1')).uniqueid, 'u1');
    assert.strictEqual(await rec.extensionOwnsRecording(owner, '151', ''), null);
});
