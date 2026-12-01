'use strict';

// Runs the real Call History filter + disposition SQL from server.js against a
// scratch copy of the CDR table, with rows shaped like the ones Asterisk 18
// writes for queues, click-to-call originates, voicemail and supervision.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const serverJs = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
const FIXTURE = '`asteriskcdrdb`.`__sokrat_test_cdr_states`';

function loadBuilders() {
    const a = serverJs.indexOf('const CDR_CAUSE_SQL');
    const b = serverJs.indexOf('// Call-duration range filtering');
    const c = serverJs.indexOf('// Call History hygiene:');
    const d = serverJs.indexOf('const CDR_HISTORY_FILTERS_SQL =');
    assert.ok(a > 0 && b > a && c > b && d > c, 'CDR SQL builders must exist in server.js');
    const factory = new Function('tables', 'tableName', 'ASTERISK_DB', 'CDR_DB',
        `${serverJs.slice(a, b)}\n${serverJs.slice(c, d)}\nreturn { CDR_DISPOSITION_SQL, buildCdrHistoryFiltersSql };`);
    return factory({ cdr: FIXTURE }, (db, t) => `\`${db}\`.\`${t}\``, 'asterisk', 'asteriskcdrdb');
}

const BASE = {
    calldate: '2026-11-25 14:00:00', clid: '', src: '', dst: '', dcontext: 'from-internal', channel: '',
    dstchannel: '', lastapp: 'Dial', lastdata: '', duration: 0, billsec: 0, disposition: 'NO ANSWER',
    uniqueid: '', linkedid: '', sequence: 0, userfield: '', did: ''
};

const ROWS = [
    // 1. Inbound GSM call into an rrmemory queue: 102 rings 15s unanswered,
    //    110 answers and talks 7s. One caller channel, one segment per member.
    { src: '01011719380', dst: '800', dcontext: 'ext-queues', channel: 'Dongle/dongle0-0100000001', dstchannel: 'Local/102@from-queue-00000001;1', lastapp: 'Queue', duration: 15, billsec: 15, disposition: 'NO ANSWER', uniqueid: '1800000000.10', linkedid: '1800000000.10', sequence: 1 },
    { src: '01011719380', dst: '102', channel: 'Local/102@from-queue-00000001;2', dstchannel: 'SIP/102-00000001', duration: 15, disposition: 'NO ANSWER', uniqueid: '1800000000.11', linkedid: '1800000000.10', sequence: 2 },
    { src: '01011719380', dst: '800', dcontext: 'ext-queues', channel: 'Dongle/dongle0-0100000001', dstchannel: 'Local/110@from-queue-00000002;1', lastapp: 'Queue', duration: 7, billsec: 7, disposition: 'ANSWERED', uniqueid: '1800000000.10', linkedid: '1800000000.10', sequence: 3 },
    { src: '01011719380', dst: '110', channel: 'Local/110@from-queue-00000002;2', dstchannel: 'PJSIP/110-00000002', duration: 7, billsec: 6, disposition: 'ANSWERED', uniqueid: '1800000000.12', linkedid: '1800000000.10', sequence: 4 },

    // 2. Click-to-call: Originate Local/160@from-internal -> Dial(Dongle/...).
    //    Every leg is a Local half; the ;1 half carries the customer leg.
    { src: '160', dst: '160', channel: 'Local/160@from-internal-0000001c;1', lastdata: 'Dongle/dongle1/+201011719380,30', duration: 11, disposition: 'ANSWERED', uniqueid: '1800000001.20', linkedid: '1800000001.20', sequence: 10 },
    { src: '160', dst: '160', channel: 'Local/160@from-internal-0000001c;2', dstchannel: 'PJSIP/160-00000020', lastdata: 'PJSIP/160/sip:x@127.0.0.1', duration: 81, billsec: 70, disposition: 'ANSWERED', uniqueid: '1800000001.21', linkedid: '1800000001.20', sequence: 11 },
    { src: '160', dst: '160', channel: 'Local/160@from-internal-0000001c;1', dstchannel: 'Dongle/dongle1-0100000003', lastdata: 'Dongle/dongle1/+201011719380,30', duration: 70, billsec: 70, disposition: 'ANSWERED', uniqueid: '1800000001.20', linkedid: '1800000001.20', sequence: 12 },

    // 3. Extension busy, caller lands in voicemail.
    { src: '0225964411', dst: '150', channel: 'Dongle/dongle0-0100000003', dstchannel: 'SIP/150-00000009', duration: 12, disposition: 'BUSY', uniqueid: '1800000002.30', linkedid: '1800000002.30', sequence: 20 },
    { src: '0225964411', dst: '150', channel: 'Dongle/dongle0-0100000003', lastapp: 'VoiceMail', duration: 7, billsec: 7, disposition: 'ANSWERED', uniqueid: '1800000002.30', linkedid: '1800000002.30', sequence: 21 },

    // 4. A plain call and a supervisor listening to it.
    { src: '151', dst: '103', channel: 'SIP/151-0000000d', dstchannel: 'SIP/103-0000000e', duration: 121, billsec: 118, disposition: 'ANSWERED', uniqueid: '1800000003.40', linkedid: '1800000003.40', sequence: 30 },
    { src: 'supervisor', dst: 'supervise', dcontext: 'from-sokrat-supervise', channel: 'PJSIP/sv62acb5a7-00000034', lastapp: 'ChanSpy', duration: 6, billsec: 6, disposition: 'ANSWERED', uniqueid: '1800000003.41', linkedid: '1800000003.41', sequence: 31 },

    // 4b. A supervisor on a federated peer monitoring a call here: both
    //     halves of the inbound leg carry the SOKRATSUP<key> one-time exten.
    { dst: 'SOKRATSUP07d4d89e9d021330fc400083a26ed95b', dcontext: 'from-federation-site30', channel: 'Local/SOKRATSUP07d4d89e9d021330fc400083a26ed95b@from-federation-site30-000001dd', lastapp: 'Wait', duration: 1, billsec: 1, disposition: 'ANSWERED', uniqueid: '1800000005.60', linkedid: '1800000005.60', sequence: 35 },
    { dst: 'supervise', dcontext: 'from-sokrat-supervise', channel: 'Local/SOKRATSUP07d4d89e9d021330fc400083a26ed95b@from-federation-site30-000001dd', lastapp: 'ChanSpy', lastdata: 'Local/agent@sokrat-e2e-000001dc;2,quESv(2)', duration: 1, billsec: 1, disposition: 'ANSWERED', uniqueid: '1800000005.61', linkedid: '1800000005.60', sequence: 36 },

    // 5. Harness traffic stays out.
    { src: '101', dst: '101', dcontext: 'vm-test', channel: 'Local/101@vm-test-00000001;1', lastapp: 'Wait', duration: 3, billsec: 3, disposition: 'ANSWERED', uniqueid: '1800000004.51', linkedid: '1800000004.51', sequence: 41 },
    { src: '5555', dst: '5555', dcontext: 'mock-autodialer-lead', channel: 'Local/5555@mock-autodialer-lead-00000001;2', lastapp: 'Wait', duration: 1, billsec: 1, disposition: 'ANSWERED', uniqueid: '1800000004.50', linkedid: '1800000004.50', sequence: 40 }
];

async function withFixture(fn) {
    require('dotenv').config({ path: path.join(__dirname, '../.env') });
    const mysql = require('mysql2/promise');
    let conn;
    try {
        conn = await mysql.createConnection({
            host: process.env.DB_HOST || 'localhost',
            user: process.env.DB_USER || 'root',
            password: process.env.DB_PASS || 'admin'
        });
    } catch (error) {
        return { skipped: `MySQL unavailable: ${error.message}` };
    }
    try {
        await conn.query(`DROP TABLE IF EXISTS ${FIXTURE}`);
        await conn.query(`CREATE TABLE ${FIXTURE} LIKE \`asteriskcdrdb\`.\`cdr\``);
        for (const row of ROWS) {
            const full = { ...BASE, ...row };
            await conn.query(`INSERT INTO ${FIXTURE} SET ?`, [full]);
        }
        await fn(conn);
        return {};
    } finally {
        await conn.query(`DROP TABLE IF EXISTS ${FIXTURE}`).catch(() => {});
        await conn.end();
    }
}

async function history(conn, options = {}) {
    const { CDR_DISPOSITION_SQL, buildCdrHistoryFiltersSql } = loadBuilders();
    const [rows] = await conn.query(`
        SELECT c.uniqueid, c.linkedid, c.channel, c.dstchannel, c.billsec, ${CDR_DISPOSITION_SQL} AS disposition
        FROM ${FIXTURE} c
        WHERE 1 = 1 ${buildCdrHistoryFiltersSql(FIXTURE, options)}
        ORDER BY c.sequence`);
    return rows;
}

test('call history shows one accurate row per call for queues, originates, voicemail and supervision', async (t) => {
    const result = await withFixture(async (conn) => {
        const rows = await history(conn);
        const byCall = new Map();
        for (const row of rows) {
            if (!byCall.has(row.linkedid)) byCall.set(row.linkedid, []);
            byCall.get(row.linkedid).push(row);
        }

        const queue = byCall.get('1800000000.10') || [];
        assert.equal(queue.length, 1, 'a queue call is one row, not one per member attempt');
        assert.equal(queue[0].disposition, 'ANSWERED', 'a member answered, so the queue call is ANSWERED');
        assert.equal(queue[0].dstchannel, 'Local/110@from-queue-00000002;1');

        const originated = byCall.get('1800000001.20') || [];
        assert.equal(originated.length, 1, 'a click-to-call with only Local legs is shown once');
        assert.equal(originated[0].dstchannel, 'Dongle/dongle1-0100000003', 'the customer leg represents it');
        assert.equal(originated[0].disposition, 'ANSWERED');
        assert.equal(Number(originated[0].billsec), 70);

        const voicemail = byCall.get('1800000002.30') || [];
        assert.equal(voicemail.length, 1);
        assert.equal(voicemail[0].disposition, 'VOICEMAIL');

        assert.equal((byCall.get('1800000003.40') || []).length, 1, 'the supervised call itself stays');
        assert.equal(byCall.has('1800000003.41'), false, 'supervision is hidden without the permission');
        assert.equal(byCall.has('1800000004.50'), false, 'mock harness contexts are hidden');
        assert.equal(byCall.has('1800000004.51'), false, 'test harness contexts are hidden');
        assert.equal(byCall.has('1800000005.60'), false, 'a federated supervision session is not a call');

        const withSupervision = await history(conn, { includeSupervision: true });
        const session = withSupervision.filter(row => row.linkedid === '1800000003.41');
        assert.equal(session.length, 1, 'supervision is listed for permitted viewers');
        assert.equal(session[0].disposition, 'SUPERVISION');
        const federated = withSupervision.filter(row => row.linkedid === '1800000005.60');
        assert.equal(federated.length, 1, 'a federated supervision session is listed once');
        assert.equal(federated[0].disposition, 'SUPERVISION');
    });
    if (result.skipped) t.skip(result.skipped);
});

test('supervision visibility is a call-history permission and the new states have colours', () => {
    assert.ok(serverJs.includes("{ key: 'cdr-supervision-view', label: 'View Supervision Sessions'"), 'permission is registered');
    const usersView = fs.readFileSync(path.join(__dirname, '../views/users.ejs'), 'utf8');
    assert.ok(usersView.includes("key: 'cdr-supervision-view'"), 'fallback permission list includes it');
    assert.ok(serverJs.includes("perms.includes('cdr-supervision-view')"), 'history checks the permission');
    assert.equal((serverJs.match(/includeSupervision: canViewSupervisionSessions\(req\)/g) || []).length, 3,
        'history page, export and call detail honour the permission');

    const { STATUS_ORDER, getStatusStyle } = require('../lib/status-palette');
    for (const state of ['VOICEMAIL', 'SUPERVISION']) {
        assert.ok(STATUS_ORDER.includes(state), `${state} is a filterable state`);
        assert.notEqual(getStatusStyle(state).key, 'UNKNOWN', `${state} has its own colour`);
    }
});
