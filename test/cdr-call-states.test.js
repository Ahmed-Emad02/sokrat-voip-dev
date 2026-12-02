'use strict';

// Runs the shared Call History SQL (lib/cdr-history-sql.js) against a scratch
// copy of the CDR table, with rows shaped like the ones Asterisk 18 writes for
// queues, click-to-call originates, voicemail and supervision.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const cdrSql = require('../lib/cdr-history-sql');

const serverJs = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
const FIXTURE = '`asteriskcdrdb`.`__sokrat_test_cdr_states`';
const buildCdrHistoryFiltersSql = cdrSql.createCdrHistoryFiltersBuilder({
    cdrTable: FIXTURE,
    tableName: (db, t) => `\`${db}\`.\`${t}\``
});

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

    // 4a. Other supervision kinds.
    { src: '102', dst: '223101', channel: 'PJSIP/102-00000040', lastapp: 'ChanSpy', lastdata: 'PJSIP/101,qwv(2)', duration: 9, billsec: 9, disposition: 'ANSWERED', uniqueid: '1800000003.42', linkedid: '1800000003.42', sequence: 32 },
    { src: '102', dst: '224101', channel: 'PJSIP/102-00000041', lastapp: 'ChanSpy', lastdata: 'PJSIP/101,qBv(2)', duration: 9, billsec: 9, disposition: 'ANSWERED', uniqueid: '1800000003.43', linkedid: '1800000003.43', sequence: 33 },
    { src: 'supervisor', dst: 'supervise', dcontext: 'from-sokrat-supervise', channel: 'PJSIP/sv62acb5a7-00000036', dstchannel: 'SIP/103-0000000e', lastapp: 'BridgeAdd', lastdata: 'SIP/151-0000000d', duration: 6, billsec: 6, disposition: 'ANSWERED', uniqueid: '1800000003.44', linkedid: '1800000003.44', sequence: 34 },
    { src: '150', dst: '225103', channel: 'PJSIP/150-00000006', lastapp: 'Bridge', lastdata: 'SIP/105-00000034,p', duration: 11, billsec: 11, disposition: 'ANSWERED', uniqueid: '1800000003.45', linkedid: '1800000003.45', sequence: 34 },
    { src: 'supervisor', dst: 'supervise', dcontext: 'from-sokrat-supervise', channel: 'PJSIP/sv62acb5a7-00000037', lastapp: 'Hangup', lastdata: '21', duration: 0, disposition: 'NO ANSWER', uniqueid: '1800000003.46', linkedid: '1800000003.46', sequence: 34 },

    // 4c. Sessions since the dialplan labels itself: SUP<user id>, caller
    //     name "Supervision <mode>", dst = monitored extension. A remote
    //     session is a Dial to the peer, known only by its caller name.
    { src: 'SUP1', clid: '"Supervision whisper" <SUP1>', dst: '101', dcontext: 'from-sokrat-supervise-session', channel: 'PJSIP/sv62acb5a7-00000040', lastapp: 'ChanSpy', lastdata: 'PJSIP/101-00000077,quwESv(2)', duration: 20, billsec: 20, disposition: 'ANSWERED', uniqueid: '1800000006.70', linkedid: '1800000006.70', sequence: 50 },
    { src: 'SUP1', clid: '"Supervision barge" <SUP1>', dst: '151', dcontext: 'from-sokrat-supervise-session', channel: 'PJSIP/sv62acb5a7-00000041', dstchannel: 'IAX2/fed_out_site30-00000003', lastapp: 'Dial', lastdata: 'IAX2/fed_out_site30/SOKRATSUPaaaa,30', duration: 30, billsec: 28, disposition: 'ANSWERED', uniqueid: '1800000006.71', linkedid: '1800000006.71', sequence: 51 },
    //     A harness session on a Local channel: the non-supervision half
    //     must not surface as a call.
    { src: '', dst: '1', dcontext: 'sokrat-harness', channel: 'Local/1@sokrat-harness-00000001;1', lastapp: 'Wait', lastdata: '3', duration: 3, billsec: 3, disposition: 'ANSWERED', uniqueid: '1800000006.72', linkedid: '1800000006.72', sequence: 52 },
    { src: 'SUP1', clid: '"Supervision listen" <SUP1>', dst: '101', dcontext: 'from-sokrat-supervise-session', channel: 'Local/1@sokrat-harness-00000001;2', lastapp: 'ChanSpy', lastdata: 'PJSIP/101,quESv(2)', duration: 3, disposition: 'ANSWERED', uniqueid: '1800000006.73', linkedid: '1800000006.72', sequence: 53 },

    // 4b. A supervisor on a federated peer monitoring a call here: both
    //     halves of the inbound leg carry the SOKRATSUP<key> one-time exten.
    { dst: 'SOKRATSUP07d4d89e9d021330fc400083a26ed95b', dcontext: 'from-federation-site30', channel: 'Local/SOKRATSUP07d4d89e9d021330fc400083a26ed95b@from-federation-site30-000001dd', lastapp: 'Wait', duration: 1, billsec: 1, disposition: 'ANSWERED', uniqueid: '1800000005.60', linkedid: '1800000005.60', sequence: 35 },
    { dst: 'supervise', dcontext: 'from-sokrat-supervise', channel: 'Local/SOKRATSUP07d4d89e9d021330fc400083a26ed95b@from-federation-site30-000001dd', lastapp: 'ChanSpy', lastdata: 'Local/agent@sokrat-e2e-000001dc;2,quESv(2)', duration: 1, billsec: 1, disposition: 'ANSWERED', uniqueid: '1800000005.61', linkedid: '1800000005.60', sequence: 36 },

    // 6. Unanswered calls: only a call the PBX or network could not carry is
    //    a failure. An agent cancelling a call (Asterisk NO ANSWER, cause 44 on
    //    the agent's leg) is NO ANSWER; a customer call that rang an agent 10s
    //    and was abandoned is a missed call even with cause 34; the network
    //    refusing an inbound call at once is CONGESTION, as is a GSM rejection
    //    of an outbound call.
    { src: '102', dst: '01011719380', channel: 'PJSIP/102-0000002c', lastdata: 'dongle/i:868402004059530/01011719380,300,TRRb', duration: 4, disposition: 'NO ANSWER', userfield: '44', uniqueid: '1800000007.80', linkedid: '1800000007.80', sequence: 60 },
    { src: '02400', dst: '200', dcontext: 'from-did-direct', channel: 'Dongle/dongle0-010000001c', lastdata: 'PJSIP/200,,trb', duration: 10, disposition: 'CONGESTION', userfield: '34', uniqueid: '1800000007.81', linkedid: '1800000007.81', sequence: 61 },
    { src: '01119917671', dst: '200', dcontext: 'from-did-direct', channel: 'Dongle/dongle1-0100000000', lastdata: 'PJSIP/200,,trb', duration: 0, disposition: 'CONGESTION', userfield: '34', uniqueid: '1800000007.82', linkedid: '1800000007.82', sequence: 62 },
    { src: '01018194258', dst: '111', dcontext: 'from-did-direct', channel: 'Dongle/dongle1-0100000005', lastapp: 'Wait', lastdata: '0.2', duration: 3, disposition: 'FAILED', userfield: '31', uniqueid: '1800000007.83', linkedid: '1800000007.83', sequence: 63 },
    { src: '102', dst: '01026050585', channel: 'PJSIP/102-00000020', lastdata: 'dongle/i:868402004059530/01026050585,300,TRRb', duration: 4, disposition: 'CONGESTION', userfield: '34', uniqueid: '1800000007.84', linkedid: '1800000007.84', sequence: 64 },
    { src: '', dst: '102', channel: 'Local/102@from-internal-00000010;2', lastapp: 'AppDial2', lastdata: '(Outgoing Line)', duration: 30, disposition: 'FAILED', uniqueid: '1800000007.85', linkedid: '1800000007.85', sequence: 65 },
    { src: '102', dst: '*43*', channel: 'PJSIP/102-0000003e', lastapp: 'Hangup', duration: 0, disposition: 'FAILED', uniqueid: '1800000007.86', linkedid: '1800000007.86', sequence: 66 },

    // 7. Customer calls the PBX answered but no phone took: hung up during a
    //    ring group's announcement (ABANDONED, recorded); matched no inbound
    //    route and got "not in service" (ABANDONED; the old NO ROUTE state is gone);
    //    answered for an announcement, then rang 150 and nobody picked up
    //    (NO ANSWER, not ANSWERED). An outbound dongle test on 's' stays hidden.
    { src: '01011719380', dst: '600', dcontext: 'ext-group', channel: 'Dongle/dongle0-0100000010', lastapp: 'Playback', lastdata: 'custom/welcome', duration: 8, billsec: 6, disposition: 'ANSWERED', recordingfile: '/var/spool/asterisk/monitor/in-test.wav', uniqueid: '1800000008.90', linkedid: '1800000008.90', sequence: 70 },
    { src: '0225964411', dst: 's', dcontext: 'from-trunk', channel: 'Dongle/dongle1-0100000011', lastapp: 'SayAlpha', lastdata: '+01229769056', duration: 11, billsec: 10, disposition: 'ANSWERED', recordingfile: '/var/spool/asterisk/monitor/in-noroute.wav', uniqueid: '1800000008.91', linkedid: '1800000008.91', sequence: 71 },
    { src: '0225964411', dst: '150', dcontext: 'from-did-direct', channel: 'Dongle/dongle0-0100000012', lastapp: 'Dial', lastdata: 'SIP/150,15,trb', duration: 11, billsec: 10, disposition: 'ANSWERED', uniqueid: '1800000008.92', linkedid: '1800000008.92', sequence: 72 },
    { src: '', dst: 's', dcontext: 'from-dongle-custom', channel: 'Dongle/dongle2-0100000013', lastapp: 'Wait', lastdata: '5', duration: 6, billsec: 5, disposition: 'ANSWERED', uniqueid: '1800000008.93', linkedid: '1800000008.93', sequence: 73 },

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
    const [rows] = await conn.query(`
        SELECT c.uniqueid, c.linkedid, c.channel, c.dstchannel, c.billsec,
               ${cdrSql.CDR_DISPOSITION_SQL} AS disposition,
               ${cdrSql.CDR_SUPERVISION_MODE_SQL} AS supervision_mode,
               ${cdrSql.CDR_COMPAT_DISPOSITION_SQL} AS crm_disposition,
               ${cdrSql.CDR_VOICEMAIL_SQL} AS is_voicemail,
               ${cdrSql.CDR_EFFECTIVE_DST_SQL} AS effective_dst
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
        const modes = Object.fromEntries(withSupervision
            .filter(row => row.disposition === 'SUPERVISION')
            .map(row => [row.linkedid, row.supervision_mode]));
        assert.equal(modes['1800000003.41'], 'LISTEN', 'ChanSpy without w/B is listen');
        assert.equal(modes['1800000003.42'], 'WHISPER', 'ChanSpy w is whisper');
        assert.equal(modes['1800000003.43'], 'BARGE', 'ChanSpy B is barge');
        assert.equal(modes['1800000003.44'], 'BARGE', 'BridgeAdd is barge');
        assert.equal(modes['1800000003.45'], 'HIJACK', 'the hijack AGI ends in Bridge');
        assert.equal(modes['1800000003.46'], 'DENIED', 'a refused session ends in Hangup(21)');
        assert.ok(rows.every(row => row.supervision_mode === null), 'calls carry no supervision kind');
        assert.equal(modes['1800000006.70'], 'WHISPER');
        assert.equal(modes['1800000006.71'], 'BARGE', 'a remote session takes its kind from the caller name');
        assert.equal(byCall.has('1800000006.72'), false, 'a Local-channel supervision session is not a call');
        const harness = withSupervision.filter(row => row.linkedid === '1800000006.72');
        assert.equal(harness.length, 1, 'it is listed once, as supervision');
        assert.equal(harness[0].uniqueid, '1800000006.73');
        assert.equal(harness[0].supervision_mode, 'LISTEN');

        const vm = rows.find(row => row.linkedid === '1800000002.30');
        assert.equal(vm.crm_disposition, 'NO ANSWER', 'the CRM keeps reporting voicemail as NO ANSWER');
        assert.equal(Number(vm.is_voicemail), 1, 'and flags it as voicemail');
        assert.equal(queue[0].crm_disposition, 'ANSWERED');
        assert.equal(originated[0].effective_dst, '+201011719380', 'the dialled number of a click-to-call');

        const state = id => (byCall.get(id) || [])[0]?.disposition;
        assert.equal(state('1800000007.80'), 'NO ANSWER', 'a cause on the agent leg does not override Asterisk NO ANSWER');
        assert.equal(state('1800000007.81'), 'NO ANSWER', 'an abandoned inbound call is missed, not failed');
        assert.equal(state('1800000007.82'), 'CONGESTION', 'an inbound call refused at once is a failure');
        assert.equal(state('1800000007.83'), 'NO ANSWER', 'a caller hanging up in the IVR is a missed call');
        assert.equal(state('1800000007.84'), 'CONGESTION', 'a GSM rejection of an outbound call stays a failure');
        assert.equal(state('1800000007.85'), 'NO ANSWER', 'an originate that rang the agent 30s is NO ANSWER');
        assert.equal(byCall.has('1800000007.86'), false, 'a feature-code dial is not a call');

        assert.equal(state('1800000008.90'), 'ABANDONED', 'a caller hanging up during the announcement is abandoned');
        assert.equal(byCall.get('1800000008.90')[0].crm_disposition, 'NO ANSWER', 'the CRM keeps its existing states');
        assert.equal(state('1800000008.91'), 'ABANDONED', 'a catch-all call the caller hung up on is abandoned');
        assert.equal(byCall.get('1800000008.91')[0].crm_disposition, 'NO ANSWER');
        assert.equal(state('1800000008.92'), 'NO ANSWER', 'an announcement followed by unanswered ringing is not answered');
        assert.equal(byCall.has('1800000008.93'), false, 'an outbound dongle test on s stays hidden');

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
