'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { enqueueEvaluationJobs } = require('../scripts/stt-worker');

// A pool that answers the mode lookup and the active-profile lookup, and
// records any evaluation job inserts.
function fakePool({ enabled = 1, autoEvaluate = 0 } = {}) {
    const inserts = [];
    return {
        inserts,
        async query(sql, params) {
            if (/auto_evaluate FROM/.test(sql)) return [[{ enabled, auto_evaluate: autoEvaluate }]];
            if (/FROM `asterisk`.`evaluation_profiles`/.test(sql)) {
                return [[{ id: 1, version: 1, scope_type: 'global', sampling_percent: 100, min_duration_sec: 0, direction: 'any', name: 'General' }]];
            }
            if (/INSERT IGNORE INTO `asteriskcdrdb`.`evaluation_jobs`/.test(sql)) { inserts.push(params); return [{ affectedRows: 1 }]; }
            return [[]];
        }
    };
}

test('manual evaluation mode (the default) never queues an evaluation on its own', async () => {
    const pool = fakePool({ autoEvaluate: 0 });
    assert.equal(await enqueueEvaluationJobs(pool, 'call', 10, { uniqueid: 'u1', duration: 60 }), 0);
    assert.equal(pool.inserts.length, 0, 'no credits are spent without a click');
});

test('automatic mode queues new transcripts for evaluation', async () => {
    const pool = fakePool({ autoEvaluate: 1 });
    assert.equal(await enqueueEvaluationJobs(pool, 'call', 11, { uniqueid: 'u2', duration: 60 }), 1);
    assert.equal(pool.inserts.length, 1);
});

test('automatic mode does nothing while evaluation is switched off', async () => {
    const pool = fakePool({ enabled: 0, autoEvaluate: 1 });
    assert.equal(await enqueueEvaluationJobs(pool, 'call', 12, { uniqueid: 'u3', duration: 60 }), 0);
});
