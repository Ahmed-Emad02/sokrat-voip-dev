const test = require('node:test');
const assert = require('node:assert/strict');
const { buildCallPath, attachCallPaths, formatCallPath } = require('../lib/cdr-call-path');

const groups = new Set(['600', '601', '602']);
const names = { 101: 'Ahmed', 150: 'Sara' };
const resolve = ext => names[ext] || '';
const leg = (seq, fields) => ({ linkedid: 'L1', calldate: '2026-12-01 14:55:00', sequence: seq, billsec: 0, dstchannel: '', ...fields });

test('a ring group falling through to another shows both groups and who answered', () => {
    // 601 rings 150 (busy), then its no-answer destination is group 600,
    // where 101 answers.
    const legs = [
        leg(1, { dst: '601', dcontext: 'from-internal', dstchannel: 'SIP/150-00000006' }),
        leg(2, { dst: '600', dcontext: 'ext-group', dstchannel: 'PJSIP/101-0000001f', billsec: 42 })
    ];
    const row = { linkedid: 'L1', dst: '600' };
    attachCallPaths([row], legs, groups);
    assert.deepEqual(row.callPath, { groups: ['601', '600'], answeredExt: '101' });
    assert.equal(formatCallPath(row, resolve), '601 → 600 → 101 (Ahmed)');
});

test('a group nested as a member of another group resolves the real extension', () => {
    // 600 rings a Local channel into group 602; inside it 150 answers. The
    // caller's own leg only sees the Local helper channel.
    const legs = [
        leg(1, { uniqueid: 'A', dst: '600', dcontext: 'ext-group', dstchannel: 'Local/602@from-internal-0001;1', billsec: 30 }),
        leg(2, { uniqueid: 'B', dst: '602', dcontext: 'ext-group', dstchannel: 'SIP/150-00000009', billsec: 30 })
    ];
    const row = { linkedid: 'L1', dst: '600', dstchannel: 'Local/602@from-internal-0001;1' };
    attachCallPaths([row], legs, groups);
    assert.equal(formatCallPath(row, resolve), '600 → 602 → 150 (Sara)');
});

test('three groups deep with nobody answering lists the whole path', () => {
    const legs = [
        leg(1, { dst: '600', dcontext: 'ext-group' }),
        leg(2, { dst: '601', dcontext: 'ext-group' }),
        leg(3, { dst: '602', dcontext: 'ext-group' })
    ];
    const row = { linkedid: 'L1', dst: '602' };
    attachCallPaths([row], legs, groups);
    assert.equal(formatCallPath(row, resolve), '600 → 601 → 602');
});

test('a single group keeps the existing "group (ext - name)" format', () => {
    const legs = [leg(1, { dst: '600', dcontext: 'ext-group', dstchannel: 'PJSIP/101-0001', billsec: 5 })];
    const row = { linkedid: 'L1', dst: '600' };
    attachCallPaths([row], legs, groups);
    assert.equal(formatCallPath(row, resolve), '600 (101 - Ahmed)');
});

test('calls that never touch a ring group or queue are left alone', () => {
    const legs = [leg(1, { dst: '101', dcontext: 'from-internal', dstchannel: 'PJSIP/101-0001', billsec: 9 })];
    const row = { linkedid: 'L1', dst: '101' };
    attachCallPaths([row], legs, groups);
    assert.equal(row.callPath, undefined);
    assert.equal(formatCallPath(row, resolve), null);
});

test('legs are ordered by time then sequence, and repeats collapse', () => {
    const path = buildCallPath([
        leg(3, { dst: '600', dcontext: 'ext-group' }),
        leg(1, { dst: '601', dcontext: 'from-internal' }),
        leg(2, { dst: '601', dcontext: 'ext-group' })
    ], groups);
    assert.deepEqual(path.groups, ['601', '600']);
});
