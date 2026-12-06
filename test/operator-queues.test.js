'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createOperatorQueues } = require('../lib/operator-queues');

function makePool(queues, options = {}) {
    const calls = [];
    return {
        calls,
        async query(sql, params) {
            calls.push({ sql, params });
            if (options.error) throw options.error;
            const rows = typeof queues === 'function' ? queues(calls.length) : queues;
            return [rows.map((row) => ({ ...row })), []];
        }
    };
}

function listAck() {
    // The server.js AMI parser keeps raw fields; a list ack has Response but
    // no Event field.
    return {
        Response: 'Success',
        Message: 'Queue status will follow'
    };
}

function queueParams(queue, overrides = {}) {
    return {
        Event: 'QueueParams',
        Queue: queue,
        Max: 'unlimited',
        Strategy: 'rrmemory',
        Calls: '0',
        ...overrides
    };
}

function queueEntry(queue, position, callerIdNum, wait, overrides = {}) {
    return {
        Event: 'QueueEntry',
        Queue: queue,
        Position: String(position),
        Channel: `PJSIP/trunk-${String(position).padStart(8, '0')}`,
        Uniqueid: `${queue}.${position}`,
        CallerIDNum: callerIdNum,
        CallerIDName: 'Unknown',
        ConnectedLineNum: queue,
        ConnectedLineName: 'Queue',
        Wait: String(wait),
        Priority: '1',
        ...overrides
    };
}

function queueComplete() {
    return { Event: 'QueueStatusComplete', EventList: 'Complete', ListItems: '0' };
}

function makeAmi(options = {}) {
    const calls = [];
    function amiActionRequest(kind, buildLines, onEvent, timeoutMs) {
        const actionId = `sokrat-test-${calls.length + 1}`;
        const lines = buildLines(actionId);
        calls.push({ kind, lines, timeoutMs, actionId });
        if (options.hang) return new Promise(() => {});
        if (options.reject) return Promise.reject(options.reject);
        if (options.resolveNull) return Promise.resolve(null);
        return Promise.resolve().then(() => {
            const index = calls.length - 1;
            const events = typeof options.events === 'function'
                ? options.events(index)
                : (options.events || []);
            for (const event of events) onEvent(event, () => {}, { data: [] });
            return null;
        });
    }
    return { amiActionRequest, calls };
}

function makeDeferredAmi() {
    const calls = [];
    function amiActionRequest(kind, buildLines, onEvent, timeoutMs) {
        const actionId = `sokrat-deferred-${calls.length + 1}`;
        const lines = buildLines(actionId);
        const call = {
            kind,
            lines,
            timeoutMs,
            actionId,
            onEvent,
            settled: false
        };
        call.promise = new Promise((resolve) => {
            call.finish = (value) => {
                if (call.settled) return;
                call.settled = true;
                resolve(value);
            };
        });
        calls.push(call);
        return call.promise;
    }
    function emit(index, events) {
        const call = calls[index];
        assert.ok(call, `expected AMI call ${index} to exist`);
        for (const event of events) call.onEvent(event, call.finish, { data: [] });
    }
    return { amiActionRequest, calls, emit };
}

function tick() {
    return new Promise((resolve) => setImmediate(resolve));
}

test('builds a fixed-shape snapshot from configured queues and QueueStatus', async () => {
    const pool = makePool([{ extension: '500', descr: 'Sales' }]);
    const ami = makeAmi({
        events: [
            listAck(),
            queueParams('500'),
            {
                Event: 'QueueMember',
                Queue: '500',
                Name: '110',
                Location: 'Local/110@from-queue/n',
                Status: '1',
                Paused: '0'
            },
            queueEntry('500', 1, '09121112233', 42, {
                CallerIDName: 'Alice',
                ConnectedLineNum: '500'
            }),
            queueEntry('500', 2, 'unknown', 7, {
                CallerIDName: 'Bob'
            }),
            queueComplete()
        ]
    });
    const queues = createOperatorQueues({
        pool,
        amiActionRequest: ami.amiActionRequest,
        cacheTtlMs: 0
    });

    const snapshot = await queues.getSnapshot();

    assert.equal(typeof snapshot.updatedAt, 'string');
    assert.equal(new Date(snapshot.updatedAt).toISOString(), snapshot.updatedAt);
    assert.deepEqual(Object.keys(snapshot).sort(), ['queues', 'updatedAt']);
    assert.equal(snapshot.queues.length, 1);

    const queue = snapshot.queues[0];
    assert.deepEqual(Object.keys(queue).sort(), ['available', 'id', 'name', 'waiting']);
    assert.equal(queue.id, '500');
    assert.equal(queue.name, 'Sales');
    assert.equal(queue.available, true);
    assert.deepEqual(queue.waiting, [
        { position: 1, caller: '09121112233', waitSeconds: 42 },
        { position: 2, caller: 'Bob', waitSeconds: 7 }
    ]);
    for (const waiter of queue.waiting) {
        assert.deepEqual(
            Object.keys(waiter).sort(),
            ['caller', 'position', 'waitSeconds']
        );
        assert.equal('channel' in waiter, false);
        assert.equal('uniqueid' in waiter, false);
    }

    assert.equal(pool.calls.length, 1);
    assert.equal(pool.calls[0].sql,
        'SELECT extension, descr FROM queues_config ORDER BY extension ASC');
    assert.doesNotMatch(pool.calls[0].sql, /asterisk/i);
    assert.equal(ami.calls.length, 1);
    assert.equal(ami.calls[0].kind, 'queue-status');
    assert.equal(ami.calls[0].lines[0], 'Action: QueueStatus');
    assert.equal(ami.calls[0].lines[1], `ActionID: ${ami.calls[0].actionId}`);
    assert.ok(ami.calls[0].timeoutMs > 0);
});

test('handles multiple queues, empty queues, unloaded queues and ignores runtime-only queues', async () => {
    const pool = makePool([
        { extension: '500', descr: 'Sales' },
        { extension: '800', descr: null },
        { extension: '900', descr: 'Night' }
    ]);
    const ami = makeAmi({
        events: [
            listAck(),
            queueParams('500'),
            queueEntry('500', 2, '222', 5),
            queueEntry('500', 1, '111', 9),
            queueParams('800'),
            queueParams('777'),
            queueEntry('777', 1, '777', 1),
            queueComplete()
        ]
    });
    const queues = createOperatorQueues({
        pool,
        amiActionRequest: ami.amiActionRequest,
        cacheTtlMs: 0
    });

    const snapshot = await queues.getSnapshot();

    assert.deepEqual(snapshot.queues.map((queue) => queue.id), ['500', '800', '900']);
    assert.deepEqual(snapshot.queues, [
        {
            id: '500',
            name: 'Sales',
            available: true,
            waiting: [
                { position: 1, caller: '111', waitSeconds: 9 },
                { position: 2, caller: '222', waitSeconds: 5 }
            ]
        },
        {
            id: '800',
            name: '800',
            available: true,
            waiting: []
        },
        {
            id: '900',
            name: 'Night',
            available: false,
            waiting: []
        }
    ]);
});

test('distinguishes AMI failure from a loaded queue with no callers', async (t) => {
    const configured = [{ extension: '500', descr: 'Sales' }];
    const cases = [
        ['null result', { resolveNull: true }],
        ['rejected action', { reject: new Error('AMI down') }],
        ['raw Response: Error without Event', {
            events: [{ Response: 'Error', Message: 'denied' }]
        }],
        ['Event: Response Error', {
            events: [{ Event: 'Response', Response: 'Error', Message: 'denied' }]
        }],
        ['no completion before timeout', { hang: true }]
    ];

    for (const [label, options] of cases) {
        await t.test(label, async () => {
            const pool = makePool(configured);
            const ami = makeAmi(options);
            const queues = createOperatorQueues({
                pool,
                amiActionRequest: ami.amiActionRequest,
                cacheTtlMs: 0,
                timeoutMs: 20
            });

            const snapshot = await queues.getSnapshot();
            assert.deepEqual(snapshot.queues, [{
                id: '500',
                name: 'Sales',
                available: false,
                waiting: []
            }]);
        });
    }
});

test('coalesces concurrent reads into one DB query and one AMI action', async () => {
    const pool = makePool([{ extension: '500', descr: 'Sales' }]);
    const ami = makeDeferredAmi();
    const queues = createOperatorQueues({
        pool,
        amiActionRequest: ami.amiActionRequest,
        cacheTtlMs: 5000
    });

    const first = queues.getSnapshot();
    const second = queues.getSnapshot();
    await tick();

    assert.equal(pool.calls.length, 1);
    assert.equal(ami.calls.length, 1);

    ami.emit(0, [
        listAck(),
        queueParams('500'),
        queueEntry('500', 1, '101', 3),
        queueComplete()
    ]);

    const [left, right] = await Promise.all([first, second]);
    assert.equal(left, right);
    assert.equal(left.queues[0].waiting[0].caller, '101');

    const cached = await queues.getSnapshot();
    assert.equal(cached, left);
    assert.equal(pool.calls.length, 1);
    assert.equal(ami.calls.length, 1);
});

test('honours the short cache TTL and refreshes after it expires', async () => {
    let clock = 1000;
    const pool = makePool([{ extension: '500', descr: 'Sales' }]);
    const ami = makeAmi({
        events: [listAck(), queueParams('500'), queueComplete()]
    });
    const queues = createOperatorQueues({
        pool,
        amiActionRequest: ami.amiActionRequest,
        cacheTtlMs: 5000,
        now: () => clock
    });

    const first = await queues.getSnapshot();
    assert.equal(first.updatedAt, new Date(1000).toISOString());
    assert.equal(ami.calls.length, 1);

    clock = 5999;
    const cached = await queues.getSnapshot();
    assert.equal(cached, first);
    assert.equal(ami.calls.length, 1);

    clock = 6001;
    const refreshed = await queues.getSnapshot();
    assert.notEqual(refreshed, first);
    assert.equal(refreshed.updatedAt, new Date(6001).toISOString());
    assert.equal(ami.calls.length, 2);
});

test('reflects callers joining and leaving between refreshes', async () => {
    const rounds = [
        [
            listAck(),
            queueParams('500'),
            queueEntry('500', 1, '111', 10),
            queueComplete()
        ],
        [
            listAck(),
            queueParams('500'),
            queueEntry('500', 1, '222', 2),
            queueEntry('500', 2, '333', 4),
            queueComplete()
        ],
        [
            listAck(),
            queueParams('500'),
            queueComplete()
        ]
    ];
    const pool = makePool([{ extension: '500', descr: 'Sales' }]);
    const ami = makeAmi({ events: (index) => rounds[index] });
    const queues = createOperatorQueues({
        pool,
        amiActionRequest: ami.amiActionRequest,
        cacheTtlMs: 0
    });

    const first = await queues.getSnapshot();
    assert.deepEqual(first.queues[0].waiting, [
        { position: 1, caller: '111', waitSeconds: 10 }
    ]);
    assert.equal(first.queues[0].available, true);

    const second = await queues.getSnapshot();
    assert.deepEqual(second.queues[0].waiting, [
        { position: 1, caller: '222', waitSeconds: 2 },
        { position: 2, caller: '333', waitSeconds: 4 }
    ]);
    assert.equal(second.queues[0].available, true);

    const third = await queues.getSnapshot();
    assert.deepEqual(third.queues[0].waiting, []);
    assert.equal(third.queues[0].available, true);

    assert.equal(pool.calls.length, 3);
    assert.equal(ami.calls.length, 3);
});

test('bounds and sanitises untrusted queue, caller and waiter data', async () => {
    const filler = [];
    for (let position = 3; position <= 12; position += 1) {
        filler.push(queueEntry('500', position, String(position), position));
    }
    const pool = makePool([{
        extension: '\u001b[31m500\n',
        descr: 'X'.repeat(200)
    }]);
    const ami = makeAmi({
        events: [
            listAck(),
            queueParams('500'),
            queueEntry('500', 'not-a-number', 'A'.repeat(300), -9),
            queueEntry('500', 2, 'unknown', 999999999, {
                CallerIDName: 'Bob'
            }),
            ...filler,
            queueComplete()
        ]
    });
    const queues = createOperatorQueues({
        pool,
        amiActionRequest: ami.amiActionRequest,
        cacheTtlMs: 0
    });

    const snapshot = await queues.getSnapshot();
    const queue = snapshot.queues[0];

    assert.equal(queue.id, '500');
    assert.equal(queue.name.length, 120);
    assert.equal(queue.waiting.length, 12);
    assert.equal(queue.waiting[0].position, 1);
    assert.equal(queue.waiting[0].caller.length, 256);
    assert.equal(queue.waiting[0].waitSeconds, 0);
    assert.deepEqual(queue.waiting[1], {
        position: 2,
        caller: 'Bob',
        waitSeconds: 999999999
    });
});

test('rejects instead of truncating an over-limit waiting caller list', async () => {
    const events = [listAck(), queueParams('500')];
    for (let position = 1; position <= 10001; position += 1) {
        events.push(queueEntry('500', position, String(position), position));
    }
    events.push(queueComplete());

    const pool = makePool([{ extension: '500', descr: 'Sales' }]);
    const ami = makeAmi({ events });
    const queues = createOperatorQueues({
        pool,
        amiActionRequest: ami.amiActionRequest,
        cacheTtlMs: 0
    });

    await assert.rejects(queues.getSnapshot(), (error) => {
        assert.equal(error.code, 'OPERATOR_QUEUES_OVERFLOW');
        assert.match(error.message, /safety limit/);
        return true;
    });
    assert.equal(ami.calls.length, 1);
});

test('rejects instead of truncating an over-limit configured queue list', async () => {
    const configured = [];
    for (let index = 0; index <= 1000; index += 1) {
        configured.push({
            extension: String(10000 + index),
            descr: `Queue ${index}`
        });
    }
    const pool = makePool(configured);
    const ami = makeAmi({ events: [listAck(), queueComplete()] });
    const queues = createOperatorQueues({
        pool,
        amiActionRequest: ami.amiActionRequest,
        cacheTtlMs: 0
    });

    await assert.rejects(queues.getSnapshot(), (error) => {
        assert.equal(error.code, 'OPERATOR_QUEUES_CONFIG_OVERFLOW');
        assert.match(error.message, /safety limit/);
        return true;
    });
    assert.equal(ami.calls.length, 0);
});

test('rejects on database failure and recovers on the next refresh', async () => {
    let failing = true;
    const pool = {
        calls: 0,
        async query() {
            this.calls += 1;
            if (failing) throw new Error('database down');
            return [[{ extension: '500', descr: 'Sales' }], []];
        }
    };
    const ami = makeAmi({
        events: [listAck(), queueParams('500'), queueComplete()]
    });
    const queues = createOperatorQueues({
        pool,
        amiActionRequest: ami.amiActionRequest,
        cacheTtlMs: 0
    });

    // A cold database failure must reject; it must not look like an empty PBX.
    await assert.rejects(queues.getSnapshot(), /database down/);
    assert.equal(ami.calls.length, 0);

    failing = false;
    const loaded = await queues.getSnapshot();
    assert.deepEqual(loaded.queues.map((queue) => queue.id), ['500']);
    assert.equal(ami.calls.length, 1);

    // A warm database failure also rejects rather than reusing stale values.
    failing = true;
    await assert.rejects(queues.getSnapshot(), /database down/);
    assert.equal(ami.calls.length, 1);

    failing = false;
    const recovered = await queues.getSnapshot();
    assert.deepEqual(recovered.queues.map((queue) => queue.id), ['500']);
    assert.equal(recovered.queues[0].available, true);
    assert.equal(ami.calls.length, 2);
});

test('rejects malformed database result shapes instead of treating them as empty', async (t) => {
    const results = [
        ['null', null],
        ['undefined', undefined],
        ['unrelated object', { nope: [] }],
        ['broken [rows, fields]', [undefined, []]]
    ];

    for (const [label, result] of results) {
        await t.test(label, async () => {
            const pool = { async query() { return result; } };
            const ami = makeAmi({ events: [listAck(), queueComplete()] });
            const queues = createOperatorQueues({
                pool,
                amiActionRequest: ami.amiActionRequest,
                cacheTtlMs: 0
            });

            await assert.rejects(queues.getSnapshot(), (error) => {
                assert.equal(error.code, 'OPERATOR_QUEUES_BAD_DB_RESULT');
                return true;
            });
            assert.equal(ami.calls.length, 0);
        });
    }
});

test('accepts mysql2 and small pool result wrappers', async (t) => {
    const wrappers = [
        ['[rows, fields]', [[{ extension: '500', descr: 'Sales' }], []]],
        ['rows array', [{ extension: '500', descr: 'Sales' }]],
        ['one-element [rows]', [[{ extension: '500', descr: 'Sales' }]]],
        ['{ rows }', { rows: [{ extension: '500', descr: 'Sales' }] }]
    ];

    for (const [label, result] of wrappers) {
        await t.test(label, async () => {
            const pool = { async query() { return result; } };
            const ami = makeAmi({
                events: [listAck(), queueParams('500'), queueComplete()]
            });
            const queues = createOperatorQueues({
                pool,
                amiActionRequest: ami.amiActionRequest,
                cacheTtlMs: 0
            });

            const snapshot = await queues.getSnapshot();
            assert.deepEqual(snapshot.queues.map((queue) => queue.id), ['500']);
            assert.equal(snapshot.queues[0].name, 'Sales');
        });
    }
});

test('requires the pool and the correlated AMI helper', () => {
    assert.throws(
        () => createOperatorQueues({ amiActionRequest() {} }),
        /pool with query/
    );
    assert.throws(
        () => createOperatorQueues({ pool: { async query() {} } }),
        /amiActionRequest/
    );
});
