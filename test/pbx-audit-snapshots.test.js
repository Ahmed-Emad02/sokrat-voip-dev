'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { capturePbxAuditSnapshot } = require('../lib/pbx-audit-snapshots');

function makeRequest(method, path, body = {}) {
    return {
        method,
        path,
        originalUrl: path,
        body,
        params: {}
    };
}

function rows(rows) {
    return [rows, []];
}

test('returns null for methods and paths outside the audited slice', async () => {
    const pool = {
        async query() {
            throw new Error('unmatched routes must not query the database');
        }
    };

    assert.equal(await capturePbxAuditSnapshot(pool, makeRequest('GET', '/api/config/ringgroups/600')), null);
    assert.equal(await capturePbxAuditSnapshot(pool, makeRequest('POST', '/api/config/extensions')), null);
    assert.equal(await capturePbxAuditSnapshot(pool, makeRequest('POST', '/api/config/queues')), null);
    assert.equal(await capturePbxAuditSnapshot(pool, makeRequest('PUT', '/api/config/extensions/not-a-number')), null);
    assert.equal(await capturePbxAuditSnapshot(pool, makeRequest('DELETE', '/api/config/routes/outbound/reorder')), null);
    assert.equal(await capturePbxAuditSnapshot(null, makeRequest('PUT', '/api/config/queues/700')), null);
});

test('extension update captures only non-sensitive basic fields and works after the response', async () => {
    const state = {
        user: { extension: '101', name: 'Alice', voicemail: 'default', recording: 'out=always|in=always' },
        device: { id: '101', tech: 'pjsip', dial: 'PJSIP/101', description: 'Alice' },
        policy: {
            auto_answer: 'user_choice',
            dnd: 'force_off',
            disable_outbound_ringing_cancel: 1,
            show_dongle_number: 0,
            show_recordings: 1
        }
    };
    const queries = [];
    const pool = {
        async query(sql, params) {
            queries.push({ sql, params });
            if (sql.includes('`asterisk`.`users`')) return rows(state.user ? [{ ...state.user }] : []);
            if (sql.includes('`asterisk`.`devices`')) return rows(state.device ? [{ ...state.device }] : []);
            if (sql.includes('`asterisk`.`extension_policies`')) return rows(state.policy ? [{ ...state.policy }] : []);
            throw new Error(`Unexpected query: ${sql}`);
        }
    };

    const snapshot = await capturePbxAuditSnapshot(pool, makeRequest('PUT', '/api/config/extensions/101', {
        name: 'Alice Updated',
        secret: 'must-never-be-captured'
    }));

    assert.ok(snapshot);
    assert.equal(snapshot.entity, 'extension');
    assert.deepEqual(snapshot.identity, { extension: '101' });
    assert.deepEqual(snapshot.values, {
        extension: '101',
        name: 'Alice',
        voicemail: 'default',
        recording: 'out=always|in=always',
        tech: 'pjsip',
        dial: 'PJSIP/101',
        description: 'Alice',
        auto_answer: 'user_choice',
        dnd: 'force_off',
        disable_outbound_ringing_cancel: 1,
        show_dongle_number: 0,
        show_recordings: 1
    });

    assert.ok(Object.isFrozen(snapshot));
    assert.ok(Object.isFrozen(snapshot.identity));
    assert.ok(Object.isFrozen(snapshot.values));
    assert.equal(queries.some(query => /\bsecret\b|\bpassword\b/i.test(query.sql)), false);

    state.user.name = 'Alice Updated';
    state.device.tech = 'sip';
    state.device.dial = 'SIP/101';
    state.policy.dnd = 'user_choice';

    const after = await snapshot.readAfter();
    assert.ok(after);
    assert.equal(after.name, 'Alice Updated');
    assert.equal(after.tech, 'sip');
    assert.equal(after.dial, 'SIP/101');
    assert.equal(after.dnd, 'user_choice');
    assert.ok(Object.isFrozen(after));
});

test('ring group delete returns the deleted entity as null after the response', async () => {
    const state = {
        ringgroups: [{
            grpnum: '600',
            description: 'Sales',
            grplist: '101-102',
            strategy: 'ringall',
            grptime: 20,
            annmsg_id: 0,
            ringing: 'Ring',
            postdest: 'app-blackhole,hangup,1',
            cwignore: 'CHECKED',
            recording: 'always'
        }]
    };
    const pool = {
        async query(sql, params) {
            if (!sql.includes('`asterisk`.`ringgroups`')) throw new Error(`Unexpected query: ${sql}`);
            const [grpnum] = params;
            return rows(state.ringgroups
                .filter(group => String(group.grpnum) === String(grpnum))
                .map(group => ({ ...group })));
        }
    };

    const snapshot = await capturePbxAuditSnapshot(pool, makeRequest('DELETE', '/api/config/ringgroups/600'));
    assert.ok(snapshot);
    assert.equal(snapshot.entity, 'ringgroup');
    assert.deepEqual(snapshot.identity, { grpnum: '600' });
    assert.equal(snapshot.values.description, 'Sales');
    assert.equal(snapshot.values.grplist, '101-102');
    assert.ok(snapshot.values && Object.isFrozen(snapshot.values));

    state.ringgroups = [];
    assert.equal(await snapshot.readAfter(), null);
});

test('a failed before-lookup skips the audit entry without throwing', async () => {
    const pool = {
        async query() {
            throw Object.assign(new Error('database unavailable'), { code: 'ECONNREFUSED' });
        }
    };

    const snapshot = await capturePbxAuditSnapshot(pool, makeRequest('PUT', '/api/config/queues/700'));
    assert.equal(snapshot, null);
});

test('readAfter propagates a failed after-lookup instead of fabricating a value', async () => {
    let failReads = false;
    const state = {
        queues: [{ extension: '700', descr: 'Support', joinannounce_id: 0, maxwait: '', dest: 'app-blackhole,hangup,1', destcontinue: 'app-blackhole,hangup,1', cwignore: 1, monitor_type: 'bgrnd' }],
        details: [
            { keyword: 'strategy', data: 'rrmemory' },
            { keyword: 'member', data: 'Local/101@from-queue/n,0' },
            { keyword: 'member', data: 'Local/102@from-queue/n,0' }
        ]
    };
    const pool = {
        async query(sql, params) {
            if (failReads) throw new Error('after lookup failed');
            if (sql.includes('`asterisk`.`queues_config`')) {
                return rows(state.queues
                    .filter(queue => String(queue.extension) === String(params[0]))
                    .map(queue => ({ ...queue })));
            }
            if (sql.includes('`asterisk`.`queues_details`')) {
                return rows(state.details.map(detail => ({ ...detail })));
            }
            throw new Error(`Unexpected query: ${sql}`);
        }
    };

    const snapshot = await capturePbxAuditSnapshot(pool, makeRequest('PUT', '/api/config/queues/700'));
    assert.ok(snapshot);
    assert.equal(snapshot.values.strategy, 'rrmemory');
    assert.equal(snapshot.values.members, JSON.stringify([
        'Local/101@from-queue/n,0',
        'Local/102@from-queue/n,0'
    ]));
    assert.equal(snapshot.values.member_count, 2);

    const unchanged = await snapshot.readAfter();
    assert.deepEqual(unchanged, snapshot.values);

    failReads = true;
    await assert.rejects(() => snapshot.readAfter(), /after lookup failed/);
});

test('inbound route update reads the new composite identity after a rename', async () => {
    const state = {
        incoming: [{
            extension: '0100',
            cidnum: '555',
            destination: 'ext-local,100,1',
            description: 'Main line',
            alertinfo: '',
            ringing: '',
            mohclass: 'default',
            grppre: '',
            delay_answer: 0,
            pricid: ''
        }]
    };
    const queries = [];
    const pool = {
        async query(sql, params) {
            if (!sql.includes('`asterisk`.`incoming`')) throw new Error(`Unexpected query: ${sql}`);
            queries.push(params);
            const [extRaw, extNorm, extForNull, cidRaw, cidNorm, cidForNull] = params;
            const matches = state.incoming.filter(row => {
                const extOk = row.extension === extRaw || row.extension === extNorm || (row.extension == null && extForNull === '');
                const cidOk = row.cidnum === cidRaw || row.cidnum === cidNorm || (row.cidnum == null && cidForNull === '');
                return extOk && cidOk;
            });
            const row = matches[0];
            return rows(row ? [{
                destination: row.destination,
                description: row.description,
                alertinfo: row.alertinfo,
                ringing: row.ringing,
                mohclass: row.mohclass,
                grppre: row.grppre,
                delay_answer: row.delay_answer,
                pricid: row.pricid
            }] : []);
        }
    };

    const snapshot = await capturePbxAuditSnapshot(pool, makeRequest('PUT', '/api/config/routes/inbound', {
        originalExtension: '0100',
        originalCidnum: '555',
        extension: '0200',
        cidnum: '666',
        destination: 'ext-local,200,1'
    }));

    assert.ok(snapshot);
    assert.equal(snapshot.entity, 'inbound_route');
    assert.deepEqual(snapshot.identity, { extension: '0100', cidnum: '555' });
    assert.equal(snapshot.values.destination, 'ext-local,100,1');
    assert.equal(Object.prototype.hasOwnProperty.call(snapshot.values, 'extension'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(snapshot.values, 'cidnum'), false);

    state.incoming = [{
        extension: '0200',
        cidnum: '666',
        destination: 'ext-local,200,1',
        description: 'Main line',
        alertinfo: '',
        ringing: '',
        mohclass: 'default',
        grppre: '',
        delay_answer: 0,
        pricid: ''
    }];

    const after = await snapshot.readAfter();
    assert.ok(after);
    assert.equal(after.destination, 'ext-local,200,1');
    assert.deepEqual(queries.at(-1), ['0200', '0200', '0200', '666', '666', '666']);
});

test('outbound route captures bounded pattern/trunk summaries without pattern CID or outcid', async () => {
    const state = {
        route: {
            route_id: 3,
            name: 'Egypt',
            outcid: '+201000000000',
            outcid_mode: '',
            emergency_route: '',
            intracompany_route: '',
            mohclass: 'default'
        },
        patterns: [
            { match_pattern_prefix: '', match_pattern_pass: 'X.', match_cid: '5551234', prepend_digits: '' },
            { match_pattern_prefix: '+2', match_pattern_pass: 'X.', match_cid: '', prepend_digits: '+2' }
        ],
        trunks: [{ trunk_id: 4, seq: 0 }, { trunk_id: 5, seq: 1 }],
        sequence: [{ seq: 2 }]
    };
    const queries = [];
    const pool = {
        async query(sql, params) {
            queries.push({ sql, params });
            if (sql.includes('`asterisk`.`outbound_routes`')) {
                return rows(state.route && String(state.route.route_id) === String(params[0])
                    ? [{ ...state.route }]
                    : []);
            }
            if (sql.includes('`asterisk`.`outbound_route_patterns`')) {
                return rows(state.patterns.map(pattern => ({
                    match_pattern_prefix: pattern.match_pattern_prefix,
                    match_pattern_pass: pattern.match_pattern_pass,
                    prepend_digits: pattern.prepend_digits
                })));
            }
            if (sql.includes('`asterisk`.`outbound_route_trunks`')) {
                return rows(state.trunks.map(trunk => ({ ...trunk })));
            }
            if (sql.includes('`asterisk`.`outbound_route_sequence`')) {
                return rows(state.sequence.map(row => ({ ...row })));
            }
            throw new Error(`Unexpected query: ${sql}`);
        }
    };

    const snapshot = await capturePbxAuditSnapshot(pool, makeRequest('PUT', '/api/config/routes/outbound/3'));
    assert.ok(snapshot);
    assert.equal(snapshot.entity, 'outbound_route');
    assert.deepEqual(snapshot.identity, { route_id: 3 });
    assert.equal(snapshot.values.name, 'Egypt');
    assert.equal(Object.prototype.hasOwnProperty.call(snapshot.values, 'outcid'), false);
    assert.equal(snapshot.values.trunks, JSON.stringify([4, 5]));
    assert.equal(snapshot.values.trunk_count, 2);
    assert.equal(snapshot.values.pattern_count, 2);
    assert.equal(snapshot.values.patterns.includes('5551234'), false);
    assert.equal(queries.some(query => /match_cid|outcid\b/i.test(query.sql)), false);

    state.route = null;
    assert.equal(await snapshot.readAfter(), null);
});

test('announcement snapshot excludes TTS/free text and q string does not affect matching', async () => {
    let announcement = {
        announcement_id: 9,
        description: 'Office closed',
        recording_id: 3,
        allow_skip: 1,
        post_dest: 'app-blackhole,hangup,1',
        return_ivr: 0,
        noanswer: 0
    };
    const queries = [];
    const pool = {
        async query(sql, params) {
            queries.push({ sql, params });
            if (!sql.includes('`asterisk`.`announcement`')) throw new Error(`Unexpected query: ${sql}`);
            return rows(announcement && String(announcement.announcement_id) === String(params[0])
                ? [{ ...announcement }]
                : []);
        }
    };

    const snapshot = await capturePbxAuditSnapshot(pool,
        makeRequest('PUT', '/api/config/announcements/9?source=config'));
    assert.ok(snapshot);
    assert.equal(snapshot.values.description, 'Office closed');
    assert.equal(queries.some(query => /tts_text|repeat_msg/i.test(query.sql)), false);

    announcement = null;
    assert.equal(await snapshot.readAfter(), null);
});
