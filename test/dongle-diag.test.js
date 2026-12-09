'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    createDongleDiag,
    mapDongleState,
    policyAllowsDiag,
    dongleRefFromCdr,
    countDongleCalls,
    normalizeDongleId,
    RESULT_MESSAGES
} = require('../lib/dongle-diag');

function harness(overrides = {}) {
    const state = overrides.state || {};
    const audits = [];
    const emitted = [];
    const alerts = [];
    const calls = { reboot: [], replug: [] };
    const sleeps = [];
    let seq = 0;
    const defaults = {
        findCall: async () => null,
        readInventory: async () => new Map(Object.entries(state).map(([id, device]) => [id, { id, ...device }])),
        rebootModem: async (id) => { calls.reboot.push(id); return { ok: true }; },
        virtualReplug: async (id) => { calls.replug.push(id); return { ok: true }; },
        isRecovering: () => false,
        isCallActiveOn: async () => false,
        audit: (entry) => audits.push(entry),
        emitJob: (extension, job) => emitted.push({ extension, ...job }),
        alertReplug: async (event) => { alerts.push(event); },
        newId: () => `job-${++seq}`,
        sleep: async (ms) => { sleeps.push(ms); },
        pollMs: 1,
        restartTimeoutMs: 5,
        replugTimeoutMs: 5
    };
    const service = createDongleDiag({ ...defaults, ...overrides });
    return { service, state, audits, emitted, alerts, calls, sleeps };
}

async function waitDone(service, job, extension = '151') {
    for (let i = 0; i < 2000; i += 1) {
        const current = service.getJob(job.id, extension);
        if (current && current.status === 'done') return current;
        await new Promise((resolve) => setImmediate(resolve));
    }
    throw new Error('job did not finish');
}

async function flush() {
    await new Promise((resolve) => setImmediate(resolve));
}

test('dongle states map to the four contract states', () => {
    assert.equal(mapDongleState('Free'), 'free');
    for (const busy of ['Ring', 'Dialing', 'Incoming', 'Outgoing', 'Active', 'Busy', 'In call', 'In Call']) {
        assert.equal(mapDongleState(busy), 'in_use', busy);
    }
    for (const broken of ['GSM Not Registered', 'Not connected', 'Not Initialized', 'Initializing', 'Unknown', '']) {
        assert.equal(mapDongleState(broken), 'faulty', broken);
    }
});

test('status reports mapping, sim number and missing dongles within scope', async () => {
    const { service } = harness({
        state: {
            dongle1: { state: 'Free', sim_number: '+201000000001' },
            dongle2: { state: 'GSM Not Registered', sim_number: '+201000000002' },
            dongle3: { state: 'Ring' }
        }
    });
    const result = await service.status(['DONGLE1', 'dongle2', 'dongle3', 'dongle4', 'dongle1', 'bad id'], {});
    assert.equal(result.success, true);
    assert.deepEqual(result.dongles.map((d) => [d.id, d.state, d.sim_number]), [
        ['dongle1', 'free', '+201000000001'],
        ['dongle2', 'faulty', '+201000000002'],
        ['dongle3', 'in_use', null],
        ['dongle4', 'missing', null]
    ]);

    const scoped = await service.status(['dongle1', 'dongle2'], { allowedDongles: ['dongle1'] });
    assert.deepEqual(scoped.dongles.map((d) => d.id), ['dongle1']);
});

test('status caps a request at 20 ids', async () => {
    const state = {};
    for (let i = 0; i < 30; i += 1) state[`dongle${i}`] = { state: 'Free' };
    const { service } = harness({ state });
    const result = await service.status(Object.keys(state), {});
    assert.equal(result.dongles.length, 20);
});

test('the CDR dongle comes from dstchannel, then lastdata, then a dial group', () => {
    assert.deepEqual(
        dongleRefFromCdr({ dstchannel: 'Dongle/dongle2-1699999999.12', lastdata: 'Dongle/dongle1/+20100' }),
        { dongleId: 'dongle2' }
    );
    assert.deepEqual(
        dongleRefFromCdr({ dstchannel: '', lastdata: 'Dongle/dongle1/+201001234567' }),
        { dongleId: 'dongle1' }
    );
    assert.deepEqual(
        dongleRefFromCdr({ dstchannel: '', lastdata: 'Dongle/g1/+201001234567' }),
        { group: 'g1' }
    );
    assert.equal(dongleRefFromCdr({ dstchannel: 'SIP/150-00000a1', lastdata: 'Dial' }), null);
    assert.equal(dongleRefFromCdr({}), null);
});

test('normalizeDongleId accepts only dongle slots', () => {
    assert.equal(normalizeDongleId('Dongle1'), 'dongle1');
    assert.equal(normalizeDongleId('dongle12'), 'dongle12');
    for (const bad of ['', 'dongle', 'dongle1x', 'g1', null, undefined, 'Dongle/1']) {
        assert.equal(normalizeDongleId(bad), null, String(bad));
    }
});

test('the Diag policy is the existing show_dongle_number flag', () => {
    assert.equal(policyAllowsDiag({ show_dongle_number: 1 }), true);
    assert.equal(policyAllowsDiag({ show_dongle_number: '1' }), true);
    assert.equal(policyAllowsDiag({ show_dongle_number: 0 }), false);
    assert.equal(policyAllowsDiag({}), false);
    assert.equal(policyAllowsDiag(undefined), false);
});

test('lookup resolves a single dongle and a missing one, never a group guess', async () => {
    const state = {
        dongle1: { state: 'Free', sim_number: '+201000000001' },
        dongle2: { state: 'GSM Not Registered', group: '1', sim_number: '+201000000002' },
        dongle3: { state: 'Free', group: '1' }
    };
    const { service } = harness({
        state,
        findCall: async () => ({ dstchannel: 'Dongle/dongle1-1699.1', lastdata: '' })
    });
    const single = await service.lookup({ extension: '151', time: Date.now(), variants: [] });
    assert.equal(single.dongle.id, 'dongle1');
    assert.equal(single.dongle.state, 'free');
    assert.equal(single.dongle.sim_number, '+201000000001');

    const missing = harness({ state, findCall: async () => ({ dstchannel: 'Dongle/dongle9-1', lastdata: '' }) });
    const absent = await missing.service.lookup({ extension: '151', time: Date.now(), variants: [] });
    assert.equal(absent.dongle.state, 'missing');

    // A trunk that only names the group never says which member carried the
    // call: no dongle, so the app keeps the per-call dongle it recorded.
    const group = harness({
        state,
        findCall: async () => ({ dstchannel: '', lastdata: 'Dongle/g1/+201001234567' })
    });
    assert.deepEqual(
        await group.service.lookup({ extension: '151', time: Date.now(), variants: [] }),
        { success: true, dongle: null }
    );
});

test('lookup keeps an out-of-scope dongle but marks it in_scope false', async () => {
    const { service } = harness({
        state: { dongle1: { state: 'Faulty' } },
        findCall: async () => ({ dstchannel: 'Dongle/dongle1-1', lastdata: '' })
    });
    const result = await service.lookup({ extension: '151', time: Date.now(), variants: [], allowedDongles: ['dongle7'] });
    assert.deepEqual(result, {
        success: true,
        dongle: { id: 'dongle1', sim_number: null, state: 'faulty', state_text: 'Faulty', in_scope: false }
    });

    // History labelling must keep working when the caller scope allows none.
    const unscoped = await service.lookup({ extension: '151', time: Date.now(), variants: [], allowedDongles: [] });
    assert.equal(unscoped.dongle.in_scope, false);

    const inScope = await service.lookup({ extension: '151', time: Date.now(), variants: [], allowedDongles: ['dongle1'] });
    assert.equal(inScope.dongle.in_scope, true);
});

test('lookup returns null when the call never touched a dongle', async () => {
    const { service } = harness({ findCall: async () => ({ dstchannel: 'SIP/150-1', lastdata: '' }) });
    assert.deepEqual(await service.lookup({ extension: '151', time: Date.now() }), { success: true, dongle: null });
});

test('a group with an all-free membership has no dongle to diagnose', async () => {
    const state = { dongle1: { state: 'Free', group: 'g2' }, dongle2: { state: 'Free', group: 'g2' } };
    const { service } = harness({
        state,
        findCall: async () => ({ dstchannel: '', lastdata: 'Dongle/g2/+201001234567' })
    });
    assert.deepEqual(await service.lookup({ extension: '151', time: Date.now() }), { success: true, dongle: null });
});

test('a running job is joined instead of duplicated', async () => {
    let release;
    const state = { dongle1: { state: 'GSM Not Registered' } };
    const { service } = harness({ state, rebootModem: () => new Promise((resolve) => { release = () => resolve({ ok: true }); }) });

    const first = await service.run({ dongleId: 'dongle1', extension: '151' });
    assert.equal(first.status, 202);
    await flush();
    assert.equal(first.body.job.status, 'running');
    assert.equal(first.body.job.step, 'check');

    const second = await service.run({ dongleId: 'dongle1', extension: '151' });
    assert.equal(second.status, 200);
    assert.equal(second.body.joined, true);
    assert.equal(second.body.job.id, first.body.job.id);

    release();
    await waitDone(service, first.body.job);
});

test('a repair is refused for 10 minutes after it finished', async () => {
    const state = { dongle1: { state: 'GSM Not Registered' } };
    const { service } = harness({
        state,
        rebootModem: async () => { state.dongle1.state = 'Free'; return { ok: true }; }
    });
    const started = await service.run({ dongleId: 'dongle1', extension: '151' });
    const done = await waitDone(service, started.body.job);
    assert.equal(done.result, 'fixed_by_restart');

    const again = await service.run({ dongleId: 'dongle1', extension: '151' });
    assert.equal(again.status, 409);
    assert.equal(again.body.code, 'diag_cooldown');
    assert.ok(again.body.retry_after_s > 0 && again.body.retry_after_s <= 600, String(again.body.retry_after_s));
});

test('an autonomous recovery in progress refuses Diag', async () => {
    const { service } = harness({ state: { dongle1: { state: 'GSM Not Registered' } }, isRecovering: () => true });
    const result = await service.run({ dongleId: 'dongle1', extension: '151' });
    assert.equal(result.status, 409);
    assert.equal(result.body.code, 'diag_recovering');
});

test('a dongle the extension may not see is refused with diag_not_allowed', async () => {
    const { service } = harness({ state: { dongle1: { state: 'GSM Not Registered' } } });
    const result = await service.run({ dongleId: 'dongle1', extension: '151', allowedDongles: ['dongle2'] });
    assert.equal(result.status, 403);
    assert.equal(result.body.code, 'diag_not_allowed');

    const invalid = await service.run({ dongleId: 'not-a-dongle', extension: '151', allowedDongles: null });
    assert.equal(invalid.status, 400);
});

test('a free dongle finishes immediately as already_free', async () => {
    const { service, calls } = harness({ state: { dongle1: { state: 'Free' } } });
    const result = await service.run({ dongleId: 'dongle1', extension: '151' });
    assert.equal(result.status, 200);
    assert.equal(result.body.job.status, 'done');
    assert.equal(result.body.job.result, 'already_free');
    assert.equal(result.body.job.step, 'finished');
    assert.deepEqual(calls.reboot, []);
    assert.deepEqual(calls.replug, []);
});

test('a restart that brings the modem back stops before the replug', async () => {
    const state = { dongle1: { state: 'GSM Not Registered', sim_number: '+201000000001' } };
    const { service, calls, emitted, audits } = harness({
        state,
        rebootModem: async () => { state.dongle1.state = 'Free'; return { ok: true }; }
    });
    const started = await service.run({ dongleId: 'dongle1', extension: '151' });
    const job = await waitDone(service, started.body.job);

    assert.equal(job.result, 'fixed_by_restart');
    assert.equal(job.message, RESULT_MESSAGES.fixed_by_restart);
    assert.equal(job.sim_number, '+201000000001');
    assert.equal(job.started_by, '151');
    assert.deepEqual(calls.replug, []);
    assert.ok(emitted.some((event) => event.step === 'restart' && event.extension === '151'));
    assert.ok(emitted.some((event) => event.step === 'wait_restart'));
    assert.ok(emitted.some((event) => event.result === 'fixed_by_restart' && event.status === 'done'));
    assert.ok(audits.some((entry) => entry.type === 'diag' && entry.phase === 'restart_requested' && entry.source === 'app:151'));
    assert.ok(audits.some((entry) => entry.phase === 'finished' && entry.result === 'fixed_by_restart'));
});

test('a virtual replug is the second escalation step', async () => {
    const state = { dongle1: { state: 'NOT CONNECTED' } };
    const { service, calls } = harness({
        state,
        virtualReplug: async (id) => { calls.replug.push(id); state.dongle1.state = 'Free'; return { ok: true, method: 'authorized-cycle' }; }
    });
    const started = await service.run({ dongleId: 'dongle1', extension: '151' });
    const job = await waitDone(service, started.body.job);

    assert.equal(job.result, 'fixed_by_replug');
    assert.deepEqual(calls.reboot, ['dongle1']);
    assert.deepEqual(calls.replug, ['dongle1']);
});

test('still broken after both steps alerts the admins for a physical replug', async () => {
    const { service, alerts } = harness({ state: { dongle1: { state: 'Not connected', sim_number: '+201000000001' } } });
    const started = await service.run({ dongleId: 'dongle1', extension: '151' });
    const job = await waitDone(service, started.body.job);
    await flush();

    assert.equal(job.result, 'needs_physical_replug');
    assert.equal(job.message, RESULT_MESSAGES.needs_physical_replug);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].dongleId, 'dongle1');
    assert.equal(alerts[0].simNumber, '+201000000001');
    assert.equal(alerts[0].startedBy, '151');
    assert.equal(alerts[0].at, job.finished_at);

    // A physical replug is a real attempt: the next try waits out the cooldown.
    const again = await service.run({ dongleId: 'dongle1', extension: '151' });
    assert.equal(again.status, 409);
    assert.equal(again.body.code, 'diag_cooldown');
});

test('a replug refused by a live dongle call is reported as blocked', async () => {
    const { service } = harness({
        state: { dongle1: { state: 'GSM Not Registered' } },
        virtualReplug: async () => ({ ok: false, code: 'active_call', error: 'A dongle call is in progress' })
    });
    const started = await service.run({ dongleId: 'dongle1', extension: '151' });
    const job = await waitDone(service, started.body.job);
    assert.equal(job.result, 'blocked_call_active');
});

test('a dongle without a resolvable USB device needs a physical replug at once', async () => {
    const state = { dongle1: { state: 'Not connected' } };
    const { service, calls } = harness({
        state,
        virtualReplug: async (id) => { calls.replug.push(id); return { ok: false, code: 'device_not_found', error: 'No USB device' }; }
    });
    const started = await service.run({ dongleId: 'dongle1', extension: '151' });
    const job = await waitDone(service, started.body.job);
    assert.equal(job.result, 'needs_physical_replug');
    assert.deepEqual(calls.replug, ['dongle1']);
});

test('a call on this dongle blocks the repair before anything is sent', async () => {
    const { service, calls } = harness({
        state: { dongle1: { state: 'Active' } },
        isCallActiveOn: async (id) => id === 'dongle1'
    });
    const started = await service.run({ dongleId: 'dongle1', extension: '151' });
    const job = await waitDone(service, started.body.job);
    assert.equal(job.result, 'blocked_call_active');
    assert.deepEqual(calls.reboot, []);
    assert.deepEqual(calls.replug, []);
});

test('an unknown call state blocks the repair instead of rebooting', async () => {
    const { service, calls } = harness({
        state: { dongle1: { state: 'GSM Not Registered' } },
        isCallActiveOn: async () => null
    });
    const started = await service.run({ dongleId: 'dongle1', extension: '151' });
    assert.equal(started.status, 202);
    const job = await waitDone(service, started.body.job);
    assert.equal(job.result, 'blocked_call_active');
    assert.deepEqual(calls.reboot, []);
    assert.deepEqual(calls.replug, []);
});

test('isRunning reports the dongle being repaired and clears when the job ends', async () => {
    let release;
    const state = { dongle1: { state: 'Not connected' } };
    const { service } = harness({
        state,
        rebootModem: () => new Promise((resolve) => { release = () => resolve({ ok: true }); })
    });

    assert.equal(service.isRunning('DONGLE1'), false);
    const started = await service.run({ dongleId: 'dongle1', extension: '151' });
    await flush();
    assert.equal(service.isRunning('dongle1'), true);
    assert.equal(service.isRunning('dongle2'), false);
    assert.equal(service.isRunning('not-a-dongle'), false);

    release();
    await waitDone(service, started.body.job);
    assert.equal(service.isRunning('dongle1'), false);
});

test('a failing command still escalates, and ends as failed when the flow throws', async () => {
    const { service } = harness({
        state: { dongle1: { state: 'Not connected' } },
        rebootModem: async () => { throw new Error('asterisk down'); },
        virtualReplug: async () => { throw new Error('sysfs write failed'); }
    });
    const started = await service.run({ dongleId: 'dongle1', extension: '151' });
    const job = await waitDone(service, started.body.job);
    assert.equal(job.status, 'done');
    assert.ok(['needs_physical_replug', 'failed'].includes(job.result), job.result);
});

test('a job is only readable by the extension that started it', async () => {
    const { service } = harness({ state: { dongle1: { state: 'Free' } } });
    const result = await service.run({ dongleId: 'dongle1', extension: '151' });
    assert.equal(service.getJob(result.body.job.id, '151').id, result.body.job.id);
    assert.equal(service.getJob(result.body.job.id, '152'), null);
    assert.equal(service.getJob('nope', '151'), null);
});

test('active dongle channels are counted per dongle and globally', () => {
    const output = [
        'Channel              Location         State   Application(Data)',
        'Dongle/dongle1-1699.1  151@from-dongle Up      AppDial((Outgoing Line))',
        'Dongle/dongle1-1699.2  151@from-dongle Up      AppDial((Outgoing Line))',
        'Dongle/dongle2-1699.3  152@from-dongle Up      AppDial((Outgoing Line))',
        'SIP/150-00000a1        151@from-internal Ringing AppDial((Outgoing Line))',
        '3 active channels',
        '1 call processing'
    ].join('\n');
    assert.equal(countDongleCalls(output), 3);
    assert.equal(countDongleCalls(output, 'dongle1'), 2);
    assert.equal(countDongleCalls(output, 'dongle2'), 1);
    assert.equal(countDongleCalls(output, 'dongle3'), 0);
    assert.equal(countDongleCalls('', 'dongle1'), 0);
});

test('IMEI / IMSI dial targets (dongle/i:..., dongle/s:...) map to the slot', async () => {
    const diag = require('../lib/dongle-diag');
    assert.deepStrictEqual(diag.dongleRefFromCdr({ dstchannel: '', lastdata: 'dongle/i:868402004059530/01011719380,300,TRR' }), { imei: '868402004059530' });
    assert.deepStrictEqual(diag.dongleRefFromCdr({ dstchannel: '', lastdata: 'dongle/s:602019529273991/0100' }), { imsi: '602019529273991' });
    assert.deepStrictEqual(diag.dongleRefFromCdr({ dstchannel: 'Dongle/dongle3-0100000015', lastdata: 'dongle/i:1/x' }), { dongleId: 'dongle3' });
    const service = diag.createDongleDiag({
        findCall: async () => ({ dstchannel: '', lastdata: 'dongle/i:868402004059530/0101,300' }),
        readInventory: async () => new Map([['dongle3', { state: 'Not connected', number: null }]]),
        resolveIdentity: async () => ({ imei: { '868402004059530': 'dongle3' }, imsi: {} }),
    });
    const res = await service.lookup({ extension: '102', time: Date.now() });
    assert.strictEqual(res.dongle && res.dongle.id, 'dongle3');
    assert.strictEqual(res.dongle.state, 'faulty');
    const unknown = diag.createDongleDiag({
        findCall: async () => ({ dstchannel: '', lastdata: 'dongle/i:359945031447504/0101,300' }),
        resolveIdentity: async () => ({ imei: {}, imsi: {} }),
    });
    assert.strictEqual((await unknown.lookup({ extension: '102', time: Date.now() })).dongle, null);
});

test('a joiner can read the job and receives its events', async () => {
    let release;
    const state = { dongle1: { state: 'Not connected' } };
    const { service, emitted } = harness({
        state,
        rebootModem: () => new Promise((resolve) => { release = () => resolve({ ok: true }); })
    });

    const first = await service.run({ dongleId: 'dongle1', extension: '151' });
    await flush();
    const joined = await service.run({ dongleId: 'dongle1', extension: '152' });

    assert.equal(joined.status, 200);
    assert.equal(joined.body.joined, true);
    assert.equal(joined.body.job.id, first.body.job.id);
    // Participants stay internal, as before.
    assert.equal(joined.body.job.participants, undefined);
    assert.equal(service.getJob(first.body.job.id, '152').id, first.body.job.id);
    assert.equal(service.getJob(first.body.job.id, '153'), null);

    release();
    const done = await waitDone(service, first.body.job, '152');
    assert.equal(done.result, 'needs_physical_replug');
    assert.ok(emitted.some((event) => event.extension === '152' && event.step === 'wait_restart'));
    assert.ok(emitted.some((event) => event.extension === '152' && event.status === 'done'));
});

test('only a real repair attempt starts the cooldown', async () => {
    // blocked_call_active
    const blocked = harness({ state: { dongle1: { state: 'Active' } }, isCallActiveOn: async () => true });
    const firstBlocked = await blocked.service.run({ dongleId: 'dongle1', extension: '151' });
    assert.equal((await waitDone(blocked.service, firstBlocked.body.job)).result, 'blocked_call_active');
    const retryBlocked = await blocked.service.run({ dongleId: 'dongle1', extension: '151' });
    assert.equal(retryBlocked.status, 202);
    assert.notEqual(retryBlocked.body.code, 'diag_cooldown');

    // already_free
    const free = harness({ state: { dongle1: { state: 'Free' } } });
    const firstFree = await free.service.run({ dongleId: 'dongle1', extension: '151' });
    assert.equal(firstFree.body.job.result, 'already_free');
    const retryFree = await free.service.run({ dongleId: 'dongle1', extension: '151' });
    assert.equal(retryFree.status, 200);
    assert.equal(retryFree.body.job.result, 'already_free');

    // failed
    const failed = harness({
        state: { dongle1: { state: 'Not connected' } },
        sleep: async () => { throw new Error('poll failed'); }
    });
    const firstFailed = await failed.service.run({ dongleId: 'dongle1', extension: '151' });
    assert.equal((await waitDone(failed.service, firstFailed.body.job)).result, 'failed');
    const retryFailed = await failed.service.run({ dongleId: 'dongle1', extension: '151' });
    assert.equal(retryFailed.status, 202);
    assert.equal((await waitDone(failed.service, retryFailed.body.job)).result, 'failed');
});

test('Diag requires a recent outbound call through the dongle', async () => {
    const seen = [];
    const { service } = harness({
        state: { dongle1: { state: 'GSM Not Registered' } },
        hadRecentCallVia: async (args) => { seen.push(args); return false; }
    });
    const denied = await service.run({ dongleId: 'dongle1', extension: '151' });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.code, 'diag_no_recent_call');
    assert.equal(denied.body.error, 'Diag is only available for a dongle your own recent call used.');
    assert.equal(seen[0].extension, '151');
    assert.equal(seen[0].dongleId, 'dongle1');
    const lookback = Date.now() - seen[0].sinceMs;
    assert.ok(lookback >= 2 * 60 * 60 * 1000 - 1000 && lookback <= 2 * 60 * 60 * 1000 + 5000, String(lookback));

    // Joining an already-running job needs the joiner's own recent call too.
    let release;
    const caller = harness({
        state: { dongle1: { state: 'Not connected' } },
        hadRecentCallVia: async ({ extension }) => extension === '151',
        rebootModem: () => new Promise((resolve) => { release = () => resolve({ ok: true }); })
    });
    const first = await caller.service.run({ dongleId: 'dongle1', extension: '151' });
    assert.equal(first.status, 202);
    await flush();
    const joinDenied = await caller.service.run({ dongleId: 'dongle1', extension: '152' });
    assert.equal(joinDenied.status, 403);
    assert.equal(joinDenied.body.code, 'diag_no_recent_call');

    release();
    await waitDone(caller.service, first.body.job);
});

test('a fourth started run within 30 minutes is rate limited', async () => {
    const state = {};
    for (const id of ['dongle1', 'dongle2', 'dongle3', 'dongle4']) state[id] = { state: 'GSM Not Registered' };
    const { service } = harness({ state, isCallActiveOn: async () => true });

    for (const id of ['dongle1', 'dongle2', 'dongle3']) {
        const result = await service.run({ dongleId: id, extension: '151' });
        assert.equal(result.status, 202, id);
        await waitDone(service, result.body.job);
    }
    const fourth = await service.run({ dongleId: 'dongle4', extension: '151' });
    assert.equal(fourth.status, 429);
    assert.equal(fourth.body.code, 'diag_rate_limited');
    assert.ok(fourth.body.retry_after_s > 0 && fourth.body.retry_after_s <= 1800, String(fourth.body.retry_after_s));

    // Another extension has its own window.
    assert.equal((await service.run({ dongleId: 'dongle4', extension: '152' })).status, 202);
});

test('already-free diagnoses do not consume the rate limit', async () => {
    const state = {};
    for (const id of ['dongle1', 'dongle2', 'dongle3', 'dongle4']) state[id] = { state: 'Free' };
    const { service } = harness({
        state,
        rebootModem: async (id) => { state[id].state = 'Free'; return { ok: true }; }
    });

    for (const id of ['dongle1', 'dongle2', 'dongle3', 'dongle4']) {
        const result = await service.run({ dongleId: id, extension: '151' });
        assert.equal(result.status, 200, id);
        assert.equal(result.body.job.result, 'already_free');
    }

    state.dongle1.state = 'GSM Not Registered';
    const real = await service.run({ dongleId: 'dongle1', extension: '151' });
    assert.equal(real.status, 202);
    assert.notEqual(real.body.code, 'diag_rate_limited');
    await waitDone(service, real.body.job);
});

test('recovery starting before the restart hands the job over', async () => {
    let checks = 0;
    const { service, calls } = harness({
        state: { dongle1: { state: 'Not connected' } },
        isRecovering: () => { checks += 1; return checks > 1; }
    });
    const started = await service.run({ dongleId: 'dongle1', extension: '151' });
    const job = await waitDone(service, started.body.job);

    assert.equal(job.result, 'handed_to_recovery');
    assert.equal(job.message, RESULT_MESSAGES.handed_to_recovery);
    assert.deepEqual(calls.reboot, []);
    assert.deepEqual(calls.replug, []);

    // No cooldown: the recovery guard is what answers next.
    const again = await service.run({ dongleId: 'dongle1', extension: '151' });
    assert.equal(again.status, 409);
    assert.equal(again.body.code, 'diag_recovering');
});

test('recovery starting before the replug hands the job over without touching USB', async () => {
    let recovering = false;
    const state = { dongle1: { state: 'Not connected' } };
    const { service, calls } = harness({
        state,
        isRecovering: () => recovering,
        rebootModem: async (id) => { calls.reboot.push(id); recovering = true; return { ok: true }; }
    });
    const started = await service.run({ dongleId: 'dongle1', extension: '151' });
    const job = await waitDone(service, started.body.job);

    assert.equal(job.result, 'handed_to_recovery');
    assert.equal(job.message, RESULT_MESSAGES.handed_to_recovery);
    assert.deepEqual(calls.reboot, ['dongle1']);
    assert.deepEqual(calls.replug, []);
});

test('a failed reboot skips the restart wait and replugs at once', async () => {
    const refusedState = { dongle1: { state: 'Not connected' } };
    const refusedReboots = [];
    const refusedReplugs = [];
    const refused = harness({
        state: refusedState,
        rebootModem: async (id) => { refusedReboots.push(id); return { ok: false, error: 'modem busy' }; },
        virtualReplug: async (id) => { refusedReplugs.push(id); refusedState.dongle1.state = 'Free'; return { ok: true }; }
    });
    const refusedStart = await refused.service.run({ dongleId: 'dongle1', extension: '151' });
    const refusedJob = await waitDone(refused.service, refusedStart.body.job);
    assert.equal(refusedJob.result, 'fixed_by_replug');
    assert.deepEqual(refusedReboots, ['dongle1']);
    assert.deepEqual(refusedReplugs, ['dongle1']);
    assert.equal(refused.sleeps.length, 1);
    assert.ok(refused.audits.some((entry) => entry.phase === 'restart_failed'));

    const thrownState = { dongle2: { state: 'Not connected' } };
    const thrownReplugs = [];
    const thrown = harness({
        state: thrownState,
        rebootModem: async () => { throw new Error('asterisk down'); },
        virtualReplug: async (id) => { thrownReplugs.push(id); thrownState.dongle2.state = 'Free'; return { ok: true }; }
    });
    const thrownStart = await thrown.service.run({ dongleId: 'dongle2', extension: '151' });
    const thrownJob = await waitDone(thrown.service, thrownStart.body.job);
    assert.equal(thrownJob.result, 'fixed_by_replug');
    assert.deepEqual(thrownReplugs, ['dongle2']);
    assert.equal(thrown.sleeps.length, 1);
    assert.ok(thrown.audits.some((entry) => entry.phase === 'restart_failed' && /asterisk down/.test(entry.error)));
});
