'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { contactNameForNumber, enrichQueueSnapshot } = require('../lib/operator-queue-callers');

const contactMap = new Map([
    ['+201000000001', 'Ahmed Emad'],
    ['0100000002', 'Sara Mohamed'],
    ['0100000003', 'Nabil']
]);

test('queue callers resolve names through the same phone variants as caller ID', () => {
    assert.equal(contactNameForNumber('+201000000001', contactMap), 'Ahmed Emad');
    assert.equal(contactNameForNumber('0100000002', contactMap), 'Sara Mohamed');
    assert.equal(contactNameForNumber('201000000001', contactMap), 'Ahmed Emad');
    assert.equal(contactNameForNumber('0100000003', contactMap), 'Nabil');
    assert.equal(contactNameForNumber('+209999999999', contactMap), null);
    assert.equal(contactNameForNumber('', contactMap), null);
    assert.equal(contactNameForNumber('+201000000001', null), null);
});

test('only caller names are added and the snapshot keeps its fixed shape', () => {
    const snapshot = {
        updatedAt: '2026-12-05T10:15:30.000Z',
        queues: [
            {
                id: '700',
                name: 'Sales',
                available: true,
                waiting: [
                    { position: 1, caller: '+201000000001', waitSeconds: 42 },
                    { position: 2, caller: '0100999999', waitSeconds: 7 }
                ]
            },
            { id: '701', name: 'Support', available: false, waiting: [] }
        ]
    };
    const enriched = enrichQueueSnapshot(snapshot, contactMap);

    assert.deepEqual(enriched.queues[0].waiting[0], {
        position: 1,
        caller: '+201000000001',
        waitSeconds: 42,
        name: 'Ahmed Emad'
    });
    assert.equal(enriched.queues[0].waiting[1].name, null);
    assert.deepEqual(enriched.queues[1], snapshot.queues[1]);
    assert.equal(enriched.updatedAt, snapshot.updatedAt);
    assert.equal(snapshot.queues[0].waiting[0].name, undefined, 'the cached snapshot is not mutated');
});

test('malformed snapshots pass through untouched', () => {
    assert.equal(enrichQueueSnapshot(null, contactMap), null);
    assert.deepEqual(enrichQueueSnapshot({ queues: [] }, contactMap), { queues: [] });
    const queue = { id: '1', name: 'A', available: true, waiting: null };
    assert.deepEqual(enrichQueueSnapshot({ queues: [queue] }, contactMap).queues[0].waiting, []);
});
