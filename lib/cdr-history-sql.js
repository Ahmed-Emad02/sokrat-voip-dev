'use strict';

/**
 * Shared Call History SQL: the call-state (disposition) resolution and the
 * filters that turn raw Asterisk CDR rows into one row per call.
 *
 * Call History, the dashboard, dongle analytics and the CRM API all build
 * their queries from this module so they cannot disagree about what a call
 * is or how it ended. Every snippet expects the CDR row aliased as `c`.
 */

// Disposition resolution order for unanswered calls:
//   1. Persisted Q.850 hangup cause (userfield, captured by the cdr-cause-capture
//      hangup handler) — authoritative when the driver reports a specific cause:
//      17/21 user busy or rejected => BUSY, 18/19 no reply/user busy on routing => NO ANSWER,
//      34/38/41/42/44 congestion family => CONGESTION.
//   2. Heuristic fallback for legacy rows (no userfield): a call that rang >=5s and was
//      released without answer over GSM reports CONGESTION/BUSY — report NO ANSWER.
// Federation calls keep their shared call id in `userfield` and append the
// Q.850 cause after a '|', so the cause is the last segment.
const CDR_CAUSE_SQL = "SUBSTRING_INDEX(c.userfield, '|', -1)";
// Supervision sessions (listen / whisper / barge / hijack) are not customer
// calls. The supervisor softphone runs in from-sokrat-supervise[-fed], the
// legacy feature-code spy (222/223/224 + ext, configurable) runs ChanSpy, the
// legacy hijack (225 + ext) ends in the hijack AGI's Bridge() with no dial
// target, and an agent leg handed to the supervisor dials a pooled
// `sv<8 hex>` endpoint (lib/supervisor-lines.js). A supervisor on another
// PBX reaches this one over the federation trunk dialling SOKRATSUP<key>;
// every leg of that session carries the key as its dst. They get their own
// SUPERVISION state and are hidden unless the viewer holds the
// `cdr-supervision-view` permission.
const CDR_SUPERVISION_SQL = `(c.dcontext LIKE 'from-sokrat-supervise%' OR c.dst LIKE 'SOKRATSUP%' OR c.lastapp IN ('ChanSpy', 'ExtenSpy') OR (c.lastapp = 'Bridge' AND c.dstchannel = '') OR c.dstchannel REGEXP '^PJSIP/sv[0-9a-f]{8}-')`;
// A call that ended in a voicemail box (the VoiceMail app answered it).
const CDR_VOICEMAIL_SQL = "(c.lastapp = 'VoiceMail' AND c.billsec > 0)";
const CDR_DISPOSITION_SQL = `
    CASE
        WHEN ${CDR_SUPERVISION_SQL} THEN 'SUPERVISION'
        WHEN ${CDR_VOICEMAIL_SQL} THEN 'VOICEMAIL'
        WHEN c.billsec > 0 THEN c.disposition
        WHEN ${CDR_CAUSE_SQL} = '17' OR ${CDR_CAUSE_SQL} = '21' THEN 'BUSY'
        WHEN ${CDR_CAUSE_SQL} IN ('18', '19') THEN 'NO ANSWER'
        WHEN ${CDR_CAUSE_SQL} IN ('34', '38', '41', '42', '44') THEN 'CONGESTION'
        WHEN c.disposition IN ('CONGESTION', 'BUSY') AND c.duration >= 5 THEN 'NO ANSWER'
        ELSE c.disposition
    END
`;

// The CRM contract predates the VOICEMAIL state: report a call answered by a
// voicemail box as NO ANSWER (callers add `voicemail: true` from
// CDR_VOICEMAIL_SQL), so existing clients keep working unchanged.
const CDR_COMPAT_DISPOSITION_SQL = `(CASE WHEN ${CDR_VOICEMAIL_SQL} THEN 'NO ANSWER' ELSE (${CDR_DISPOSITION_SQL}) END)`;

// The number a call actually reached. A PBX-originated call (click-to-call,
// callback) only has Local legs whose dst is the agent's own extension; the
// customer's number is the Dial() target, e.g. "Dongle/dongle1/+2010…,30".
const CDR_EFFECTIVE_DST_SQL = `(CASE
        WHEN c.channel LIKE 'Local/%'
             AND c.lastdata REGEXP '^(Dongle|DAHDI|IAX2|SIP|PJSIP)/[^/,]+/[+0-9]+(,|$)'
        THEN SUBSTRING_INDEX(SUBSTRING_INDEX(c.lastdata, ',', 1), '/', -1)
        ELSE c.dst
    END)`;

// Which kind of supervision a SUPERVISION row was. ChanSpy options carry the
// mode: `w` whisper, `B` barge, otherwise listen (`d` lets the supervisor
// switch by DTMF but starts as listen). BridgeAdd joins the call (barge);
// the hijack AGI ends in Bridge(), and the agent leg it moves dials the
// supervisor's `sv` endpoint. A session refused by the softphone dialplan
// ends in Hangup(21); one cut short before ChanSpy still shows the requested
// mode in its `SOKRAT_SUP_RAW=<mode>|…` Set(). Sessions since the dialplan
// labels itself also carry caller name "Supervision <mode>", which covers a
// remote session (a Dial to the federated peer). BINARY keeps the option
// letters case-sensitive (`b` and `B` are different ChanSpy options).
const CDR_SPY_OPTIONS_SQL = "SUBSTRING_INDEX(c.lastdata, ',', -1)";
const CDR_SUP_RAW_MODE_SQL = "UPPER(SUBSTRING_INDEX(SUBSTRING_INDEX(c.lastdata, '=', -1), '|', 1))";
const CDR_SUPERVISION_MODE_SQL = `
    CASE
        WHEN NOT ${CDR_SUPERVISION_SQL} THEN NULL
        WHEN c.lastapp = 'BridgeAdd' THEN 'BARGE'
        WHEN c.lastapp IN ('Bridge', 'AGI') THEN 'HIJACK'
        WHEN c.lastapp = 'AppDial' AND c.dstchannel REGEXP '^PJSIP/sv[0-9a-f]{8}-' THEN 'HIJACK'
        WHEN c.lastapp IN ('ChanSpy', 'ExtenSpy') AND c.lastdata LIKE '%,%' AND LOCATE(BINARY 'B', ${CDR_SPY_OPTIONS_SQL}) > 0 THEN 'BARGE'
        WHEN c.lastapp IN ('ChanSpy', 'ExtenSpy') AND c.lastdata LIKE '%,%' AND LOCATE(BINARY 'w', ${CDR_SPY_OPTIONS_SQL}) > 0 THEN 'WHISPER'
        WHEN c.lastapp IN ('ChanSpy', 'ExtenSpy') THEN 'LISTEN'
        WHEN c.lastapp = 'Set' AND c.lastdata LIKE 'SOKRAT\\_SUP\\_RAW=%' AND ${CDR_SUP_RAW_MODE_SQL} IN ('LISTEN', 'WHISPER', 'BARGE', 'HIJACK') THEN ${CDR_SUP_RAW_MODE_SQL}
        WHEN c.lastapp = 'Hangup' AND c.lastdata = '21' THEN 'DENIED'
        WHEN c.clid REGEXP '^"Supervision (listen|whisper|barge|hijack)"' THEN UPPER(SUBSTRING_INDEX(SUBSTRING_INDEX(c.clid, '"', 2), ' ', -1))
        ELSE NULL
    END
`;

// Call History hygiene:
//  - hide synthetic harness calls (test contexts, echo tests)
//  - one entry per call: Asterisk writes several segments for one channel
//    sharing a uniqueid (a queue writes one per member it tries, a failed
//    Dial is followed by a Congestion()/VoiceMail() continuation). Keep the
//    segment that was answered and bridged to someone, then the one that
//    reached a destination channel, then the longest, then the latest.
//    Picking the longest alone let a 15s unanswered queue ring hide the
//    member who answered for 7s, so the call showed as NO ANSWER.
//  - calls the PBX places itself (click-to-call, callbacks, AI agent) only
//    have `Local/` legs. Local legs are hidden as plumbing, except when the
//    call has no other leg at all; then one Local leg represents it.
//  - supervision sessions are hidden unless `includeSupervision` is set.
const CDR_HISTORY_EXCLUDED_DST = "('ussd','sms','report','s','*87','*88','*89','hangup')";

// Development and diagnostics harness contexts (vm-test, ptest-a, wtest-caller,
// sokrat-e2e, sokrat-bridgeadd-proof, dongle-audio-test, …). Their calls are
// often Local-only originates, which Call History would otherwise list as
// PBX-originated calls.
const CDR_HARNESS_CONTEXT_RE = '(^|[-_])[a-z]*test[0-9]*([-_]|$)|e2e|-proof$|^sokrat-deep-';

function cdrHygieneSql(alias) {
    return `${alias}.dst NOT IN ${CDR_HISTORY_EXCLUDED_DST}
          AND ${alias}.dcontext NOT LIKE 'test-%'
          AND ${alias}.dcontext NOT LIKE '%benchmark%'
          AND ${alias}.dcontext NOT LIKE 'mock-%'
          AND COALESCE(${alias}.dcontext, '') NOT REGEXP '${CDR_HARNESS_CONTEXT_RE}'
          AND ${alias}.dcontext <> 'play_audio'`;
}

// Segment preference keys, best first. Every key is numeric so rows compare
// lexicographically.
function cdrSegmentKeys(alias) {
    // COALESCE: federated peer rows allow NULLs, and a NULL key would make
    // every comparison unknown.
    const col = (name, fallback) => `COALESCE(${alias}.${name}, ${fallback})`;
    return [
        // Peers sync the already-resolved state, so a remote voicemail or
        // supervision segment arrives as VOICEMAIL / SUPERVISION, not ANSWERED.
        `(${col('disposition', "''")} IN ('ANSWERED', 'VOICEMAIL', 'SUPERVISION') AND ${col('billsec', 0)} > 0 AND (${col('dstchannel', "''")} <> '' OR ${col('lastapp', "''")} = 'VoiceMail'))`,
        `(${col('dstchannel', "''")} <> '')`,
        col('duration', 0),
        col('sequence', 0)
    ];
}

// SQL that is true when row `better` sorts strictly ahead of row `worse` on
// the given key lists.
function cdrLexGreaterSql(betterKeys, worseKeys) {
    let sql = '';
    for (let i = betterKeys.length - 1; i >= 0; i -= 1) {
        const gt = `${betterKeys[i]} > ${worseKeys[i]}`;
        sql = sql ? `(${gt} OR (${betterKeys[i]} = ${worseKeys[i]} AND ${sql}))` : `(${gt})`;
    }
    return sql;
}

// Picks the one leg that represents a Local-only call: answered, reached a
// channel, the `;1` half (it runs the originate target, e.g. the Dial to the
// customer), then the outermost channel (lowest channel counter in the
// uniqueid, so a queue's member leg loses to the queue leg). The added keys
// are constant inside one uniqueid, so this agrees with cdrSegmentKeys there
// and the winning leg always survives the segment dedup too.
function cdrOriginatedKeys(alias) {
    const [answered, hasDst, ...rest] = cdrSegmentKeys(alias);
    return [
        answered,
        hasDst,
        `(COALESCE(${alias}.channel, '') LIKE '%;1')`,
        `(0 - CAST(SUBSTRING_INDEX(COALESCE(${alias}.uniqueid, ''), '.', -1) AS SIGNED))`,
        ...rest
    ];
}

function createCdrHistoryFiltersBuilder({ cdrTable, tableName, asteriskDb = 'asterisk', cdrDb = 'asteriskcdrdb' }) {
    return function buildCdrHistoryFiltersSql(sourceTable, options = {}) {
        const table = sourceTable || cdrTable;
        const newerSegment = cdrLexGreaterSql(cdrSegmentKeys('cx'), cdrSegmentKeys('c'));
        // In the federated union the same uniqueid can exist on two PBXs, so a
        // probe must stay inside one node. Probe the two base tables directly: a
        // correlated probe against the UNION view materialises every CDR row on
        // each request, while the base tables answer from their indexes. EXISTS
        // over a UNION ALL equals EXISTS in either branch.
        const existsInNode = (whereSql) => options.isUnion ? `(
            EXISTS (
                SELECT 1 FROM ${cdrTable} cx
                JOIN ${tableName(asteriskDb, 'sokrat_federation_settings')} sx ON sx.id = 1
                WHERE sx.local_site_code = c.node_site_code AND ${whereSql}
            )
            OR EXISTS (
                SELECT 1 FROM ${tableName(cdrDb, 'sokrat_federation_remote_cdr')} cx
                JOIN ${tableName(asteriskDb, 'sokrat_federation_peers')} px ON px.id = cx.peer_id
                WHERE px.site_code = c.node_site_code AND ${whereSql}
            ))` : `EXISTS (SELECT 1 FROM ${table} cx WHERE ${whereSql})`;

        const segmentDedup = `
        AND NOT ${existsInNode(`cx.uniqueid = c.uniqueid AND ${newerSegment}`)}`;

        // A Local-only call that includes a supervision leg is a supervision
        // session: only its supervision legs may represent it, and they only
        // compete with each other.
        const supervisionCx = CDR_SUPERVISION_SQL.replace(/\bc\./g, 'cx.');
        const originatedLeg = `(
            c.linkedid <> ''
            AND NOT ${existsInNode(`cx.linkedid = c.linkedid AND cx.channel NOT LIKE 'Local/%' AND ${cdrHygieneSql('cx')}`)}
            AND (${CDR_SUPERVISION_SQL} OR NOT ${existsInNode(`cx.linkedid = c.linkedid AND ${supervisionCx}`)})
            AND NOT ${existsInNode(`cx.linkedid = c.linkedid AND cx.channel LIKE 'Local/%' AND ${cdrHygieneSql('cx')}
                  AND (${supervisionCx}) = (${CDR_SUPERVISION_SQL})
                  AND ${cdrLexGreaterSql(cdrOriginatedKeys('cx'), cdrOriginatedKeys('c'))}`)}
        )`;

        // A call that crosses the federation is written once per PBX. Both rows now
        // carry the shared call id (SOKRAT_FED:<id>); the receiving node marks its
        // copy as a mirrored leg. Drop the mirrored copy only when the originating
        // leg is present in the same (fleet-wide) result set, so a call is never
        // lost when one side failed to write its CDR.
        const legDedup = options.isUnion && options.dedupFederationLegs ? `
        AND NOT (
            c.fed_leg = 1
            AND c.global_call_id IS NOT NULL
            AND EXISTS (
                SELECT 1 FROM ${table} v
                WHERE v.global_call_id = c.global_call_id
                  AND v.fed_leg = 0
            )
        )` : '';
        const supervision = options.includeSupervision ? '' : `
        AND NOT ${CDR_SUPERVISION_SQL}`;
        return `
        AND ${cdrHygieneSql('c')}
        AND (c.channel NOT LIKE 'Local/%' OR ${originatedLeg})${supervision}${segmentDedup}${legDedup}
    `;
    };
}

module.exports = {
    CDR_CAUSE_SQL,
    CDR_SUPERVISION_SQL,
    CDR_SUPERVISION_MODE_SQL,
    CDR_VOICEMAIL_SQL,
    CDR_DISPOSITION_SQL,
    CDR_COMPAT_DISPOSITION_SQL,
    CDR_EFFECTIVE_DST_SQL,
    CDR_HISTORY_EXCLUDED_DST,
    CDR_HARNESS_CONTEXT_RE,
    cdrHygieneSql,
    cdrSegmentKeys,
    cdrOriginatedKeys,
    cdrLexGreaterSql,
    createCdrHistoryFiltersBuilder
};
