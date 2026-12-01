const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

// Call-state and history-filter SQL lives in lib/cdr-history-sql.js, shared
// by server.js and the CRM API; check both sources together.
const serverJs = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8')
    + '\n' + fs.readFileSync(path.join(__dirname, '../lib/cdr-history-sql.js'), 'utf8');
const cdrEjs = fs.readFileSync(path.join(__dirname, '../views/cdr.ejs'), 'utf8');

test('canceled GSM calls are never rendered as FAILED', () => {
    assert.equal(serverJs.includes("REPLACE(c.disposition, 'CONGESTION', 'FAILED')"), false, 'CONGESTION must no longer be relabeled FAILED');
    assert.equal(serverJs.includes("REPLACE(disposition, 'CONGESTION', 'FAILED')"), false, 'Unaliased relabel must be gone too');
    // Heuristic fallback: long-ringing unanswered GSM release => honest NO ANSWER
    assert.ok(serverJs.includes("WHEN c.disposition IN ('CONGESTION', 'BUSY', 'FAILED') AND c.duration >= 5 THEN 'NO ANSWER'"),
        'Long-ringing canceled legacy rows must be reported as NO ANSWER');
    // UI keeps a neutral badge for genuine congestion instead of failure red
    assert.ok(cdrEjs.includes("'CONGESTION':"), 'cdr view must style raw CONGESTION distinctly');
});

test('persisted hangup cause (userfield) drives authoritative dispositions', () => {
    // Q.850 cause mapping captured by the cdr-cause-capture hangup handler
    // Federation calls keep the shared call id in userfield and append the cause
    // after '|', so the cause is read from the last segment.
    assert.ok(serverJs.includes("SUBSTRING_INDEX(c.userfield, '|', -1)"), 'Cause must be read from the last userfield segment');
    assert.ok(serverJs.includes("= '17' OR ${CDR_CAUSE_SQL} = '21' THEN 'BUSY'"), 'Causes 17/21 must map to BUSY');
    assert.ok(serverJs.includes("IN ('18', '19') THEN 'NO ANSWER'"), 'Causes 18/19 must map to NO ANSWER');
    assert.ok(serverJs.includes(`CDR_CONGESTION_CAUSES = "('34', '38', '41', '42', '44')"`)
        && serverJs.includes("IN ${CDR_CONGESTION_CAUSES} THEN 'CONGESTION'"), 'Congestion family must map to CONGESTION');
    // A cause on the caller's leg never overrides Asterisk's own NO ANSWER, and
    // unanswered inbound customer calls are missed calls, not failures.
    assert.ok(serverJs.includes("WHEN c.disposition IN ('NO ANSWER', 'ANSWERED') THEN 'NO ANSWER'"), 'Raw NO ANSWER must win over the cause');
    assert.ok(serverJs.includes("WHEN ${CDR_INBOUND_EXTERNAL_SQL}"), 'Unanswered inbound calls must resolve as NO ANSWER');
    assert.ok(serverJs.match(/WHEN c\.billsec > 0 THEN c\.disposition/), 'Answered calls keep their raw disposition');

    // Dialplan captures causes on all monitored paths and survives reinstalls
    const confPath = '/etc/asterisk/extensions_custom.conf';
    const dialplan = fs.readFileSync(confPath, 'utf8');
    assert.equal((dialplan.match(/\[cdr-cause-capture\]/g) || []).length, 1, 'Exactly one cause-capture subroutine');
    assert.ok(dialplan.includes('Set(CDR(userfiled)=${HANGUPCAUSE})') === false && dialplan.includes('Set(CDR(userfield)=${HANGUPCAUSE})'), 'Cause must be written into CDR userfield');
    assert.ok((dialplan.match(/hangup_handler_push\)=cdr-cause-capture/g) || []).length === 3,
        'Capture handler must be pushed on outbound trunk, inbound dongle and internal call legs');

    const installer = fs.readFileSync(path.join(__dirname, '../install.sh'), 'utf8');
    assert.ok((installer.match(/cdr-cause-capture/g) || []).length >= 4, 'Installer templates must wire the capture handler everywhere');
});

test('call history and dashboard collapse multi-segment rows and hide harness noise', () => {
    const filtersCount = (serverJs.match(/CDR_HISTORY_FILTERS_SQL/g) || []).length;
    assert.ok(filtersCount >= 2, 'History filters must be defined and wired into the CDR source builder');
    const appliedFilters = (serverJs.match(/(?:cdrSource|detailSource|extOverviewSource|extStatsSource)\.filtersSql/g) || []).length;
    assert.ok(appliedFilters >= 4, 'Dashboard, history, export and extension stats queries must apply the shared filters');

    // One entry per call: keep the primary segment per shared uniqueid
    assert.ok(serverJs.includes('cx.uniqueid = c.uniqueid'), 'Dedupe must key on the shared uniqueid');
    assert.ok(serverJs.includes('function cdrSegmentKeys(alias)'), 'Segments must be ranked by shared keys');
    assert.ok(serverJs.includes("col('sequence', 0)"), 'Ties must keep the latest segment');

    // Synthetic calls and internal pseudo-channels stay out of history
    assert.ok(serverJs.includes("AND (c.channel NOT LIKE 'Local/%' OR ${originatedLeg})"), 'Local legs only stand in for calls with no other leg');
    assert.ok(serverJs.includes("'hangup'"), 'Hangup destination filtered');
    assert.ok(serverJs.includes("${alias}.dcontext NOT LIKE 'test-%'"), 'test-* contexts filtered');
    assert.ok(serverJs.includes("'*87','*88','*89'"), 'Echo-test feature codes filtered');
});

test('direction rule recognizes normalized external numbers without leading zero', () => {
    assert.ok(serverJs.includes("CDR_EXTERNAL_DST_SQL = `(c.dst REGEXP '^[0-9+]+$' AND CHAR_LENGTH(c.dst) >= 7)`"),
        'External-number test must accept any numeric/+ dial of 7+ digits');
    assert.equal((serverJs.match(/\^\[0\+\]/g) || []).length, 0, 'Old ^[0+] pattern must be fully replaced');
    // Scope stays consistent with direction via the same shared snippet
    assert.ok((serverJs.match(/NOT \$\{CDR_EXTERNAL_DST_SQL\}/g) || []).length === 1, 'Scope must negate the shared external test');
});
