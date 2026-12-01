'use strict';

/**
 * Auto-dialer <-> Sokrat VOICE desktop <-> Chrome extension contract.
 *
 * The desktop app and the Chrome extension both read the agent's current lead
 * from GET /api/extension/v1/dialer/current and submit the post-call form to
 * POST /api/extension/v1/dialer/followup. These tests pin the parts of that
 * contract the dialer engine depends on, plus the engine rules that keep the
 * three in step (agent availability, agent-leg failures, live-call leases).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');

const { buildCanonical, signRequest } = require('../lib/extension-auth');
const { clearExtensionPasswordCache } = require('../lib/extension-password');
const createExtensionContactsRouter = require('../routes/extension-contacts');

const serverJs = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

function engineSection() {
    const start = serverJs.indexOf('// AUTO-DIALER & QUEUE CONTROL ENGINE MODULE');
    const end = serverJs.indexOf('// Middleware: Restrict Auto-Dial Campaign Management APIs');
    assert.ok(start > 0 && end > start, 'dialer engine section found');
    return serverJs.slice(start, end);
}

// ---------------------------------------------------------------------------
// Fake MySQL pool: answers by SQL shape and records every statement.
// ---------------------------------------------------------------------------
function createFakePool(state) {
    const calls = [];
    return {
        calls,
        async query(sql, params = []) {
            const text = String(sql).replace(/\s+/g, ' ');
            calls.push({ sql: text, params });
            if (/FROM `asterisk`.`ps_auths`/.test(text)) return [[{ password: state.password }]];
            if (/FROM `asterisk`.`sip`/.test(text)) return [[]];
            if (/FROM `asterisk`.`dialer_call_attempts` a JOIN `asterisk`.`dialer_leads` l/.test(text)) {
                return [state.currentRows || []];
            }
            if (/FROM `asterisk`.`dialer_call_attempts` a LEFT JOIN `asterisk`.`dialer_campaigns` c/.test(text)) {
                return [state.attemptRows || []];
            }
            if (/FROM `asterisk`.`dialer_dispositions`/.test(text)) return [[{ name: 'Interested' }]];
            if (/SELECT id, submitted_at FROM `asterisk`.`dialer_followups`/.test(text)) return [[]];
            if (/FROM `asterisk`.`dialer_followups` WHERE attempt_uuid/.test(text)) {
                return [[{ attempt_uuid: params[0], disposition: 'Interested' }]];
            }
            return [{ affectedRows: 1 }];
        }
    };
}

async function withServer(pool, options, fn) {
    const app = express();
    app.use(express.json());
    app.use('/api/extension/v1', createExtensionContactsRouter(pool, options));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        return await fn(server.address().port);
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
}

function signedRequest(port, method, urlPath, body, { extension = '201', password = 'agent-secret' } = {}) {
    const timestamp = String(Date.now());
    const signature = signRequest(password, buildCanonical(extension, timestamp, method, urlPath));
    const payload = body ? JSON.stringify(body) : null;
    return new Promise((resolve, reject) => {
        const req = http.request({
            host: '127.0.0.1', port, method, path: urlPath,
            headers: {
                'Content-Type': 'application/json',
                'X-Sokrat-Extension': extension,
                'X-Sokrat-Timestamp': timestamp,
                'X-Sokrat-Signature': signature,
                ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {})
            }
        }, (res) => {
            let data = '';
            res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => resolve({ status: res.statusCode, body: data ? JSON.parse(data) : null }));
        });
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });
}

const FOLLOWUP_FIELDS = JSON.stringify({
    version: 1,
    settings: { require_submit: true, allow_skip: true },
    fields: [{ key: 'notes', label: 'Notes', type: 'text' }]
});

// ---------------------------------------------------------------------------
// Signed client routes
// ---------------------------------------------------------------------------
test('dialer/current gives both clients the campaign wrap-up and a masked number', async () => {
    clearExtensionPasswordCache();
    const pool = createFakePool({
        password: 'agent-secret',
        currentRows: [{
            attempt_uuid: 'att_1', attempt_status: 'agent_bridged', campaign_id: 7, lead_id: 70,
            phone_number: '01001234567', first_name: 'Mona', last_name: 'Adel', company: 'ACME',
            custom_data: '{"city":"Cairo"}', campaign_name: 'Renewals',
            lead_fields: '[{"key":"city","label":"City","label_ar":"المدينة"}]',
            followup_fields: FOLLOWUP_FIELDS, mask_phone_numbers: 1, wrapup_time_sec: 45
        }]
    });
    await withServer(pool, {}, async (port) => {
        const res = await signedRequest(port, 'GET', '/api/extension/v1/dialer/current');
        assert.equal(res.status, 200);
        const lead = res.body.lead;
        // Desktop ACW timer reads wrapup_time_sec; it used to always fall back to 15 s.
        assert.equal(lead.wrapup_time_sec, 45);
        // Desktop reads `phone`, the Chrome extension reads `phone_number`.
        assert.equal(lead.phone, '010*****567');
        assert.equal(lead.phone_number, '010*****567');
        assert.equal(res.body.followup.settings.require_submit, true);
    });
});

test('followup submit closes a still-active attempt through the dialer engine, not by hand', async () => {
    clearExtensionPasswordCache();
    const finalized = [];
    const pool = createFakePool({
        password: 'agent-secret',
        attemptRows: [{
            attempt_uuid: 'att_2', agent_extension: '201', campaign_id: 7, lead_id: 71,
            status: 'agent_bridged', active_flag: 1, updated_at: new Date(),
            followup_fields: FOLLOWUP_FIELDS, wrapup_time_sec: 15, campaign_name: 'Renewals'
        }]
    });
    const options = { finalizeDialerAttempt: async (...args) => { finalized.push(args); } };
    await withServer(pool, options, async (port) => {
        const res = await signedRequest(port, 'POST', '/api/extension/v1/dialer/followup', {
            attempt_uuid: 'att_2', values: { notes: 'call back Sunday' }, disposition: ''
        });
        assert.equal(res.status, 200, JSON.stringify(res.body));
    });
    assert.deepEqual(finalized, [['att_2', 'completed', 0]]);
    const sql = pool.calls.map((c) => c.sql);
    assert.ok(!sql.some((s) => /UPDATE `asterisk`.`dialer_call_attempts` SET status = "completed", active_flag = NULL/.test(s)),
        'the route no longer closes the attempt itself (that left leads stuck in dialing)');
    const release = sql.find((s) => /UPDATE `asterisk`.`dialer_agent_states`/.test(s));
    assert.ok(release, 'agent is released after the form');
    assert.match(release, /state IN \('wrapup', 'idle'\)/, 'an agent already reserved for the next call is left alone');
});

test('followup submit for an already-finished attempt does not re-finalize it', async () => {
    clearExtensionPasswordCache();
    const finalized = [];
    const pool = createFakePool({
        password: 'agent-secret',
        attemptRows: [{
            attempt_uuid: 'att_3', agent_extension: '201', campaign_id: 7, lead_id: 72,
            status: 'no_answer', active_flag: null, updated_at: new Date(),
            followup_fields: FOLLOWUP_FIELDS, wrapup_time_sec: 15, campaign_name: 'Renewals'
        }]
    });
    await withServer(pool, { finalizeDialerAttempt: async (...args) => { finalized.push(args); } }, async (port) => {
        const res = await signedRequest(port, 'POST', '/api/extension/v1/dialer/followup', {
            attempt_uuid: 'att_3', values: { notes: 'no answer' }
        });
        assert.equal(res.status, 200, JSON.stringify(res.body));
    });
    assert.equal(finalized.length, 0, 'the real outcome (no_answer) is kept');
});

test('server wires the dialer engine into the signed client routes', () => {
    assert.match(serverJs, /createExtensionContactsRouter\(pool, \{\s*finalizeDialerAttempt: \(attemptUuid, status, cause\) => finalizeAttempt\(attemptUuid, status, cause\)/);
});

// ---------------------------------------------------------------------------
// Dialer engine rules
// ---------------------------------------------------------------------------
test('pacer skips agents who are Offline/on a break in the clients or force-DND', () => {
    const engine = engineSection();
    assert.match(engine, /FROM `asterisk`.`synq_agent_status` WHERE status <> 'available'/);
    assert.match(engine, /FROM `asterisk`.`extension_policies` WHERE dnd = 'force_on'/);
    assert.match(engine, /currentEffectiveState === 'idle' && !unavailableAgents\.has\(ext\)/);
});

test('pacing does not subtract in-flight calls from the agent count twice', () => {
    const engine = engineSection();
    assert.ok(!/availableAgents\.length - countInflight/.test(engine));
    assert.match(engine, /availableAgents\.length,\s*freeDonglesCount,\s*maxCap - countInflight/);
    assert.ok(!/availableAgents\[i\] \|\| availableAgents\[0\]/.test(engine), 'one agent is never given two calls in one cycle');
});

test('pacer cycles never overlap', () => {
    const engine = engineSection();
    assert.match(engine, /setInterval\(runDialerPacerTick, 1000\)/);
    assert.match(engine, /if \(dialerPacerRunning\) return;/);
});

test('agent leg is originated asynchronously with a ring timeout', () => {
    const engine = engineSection();
    const human = engine.match(/Context: from-autodialer-progressive[^`]*`/);
    assert.ok(human, 'progressive originate found');
    assert.match(human[0], /Timeout: 30000\\r\\nAsync: true/);
});

test('a failed agent leg requeues the lead without spending an attempt and cools the agent down', () => {
    const engine = engineSection();
    assert.match(engine, /async function releaseDialerAgentLegFailure/);
    assert.match(engine, /SET status = "pending", attempts = GREATEST\(attempts - 1, 0\) WHERE id = \? AND status = "dialing"/);
    assert.match(engine, /DIALER_AGENT_COOLDOWN_SEC \* 1000/);
    // Attempt counts used for the retry limit ignore agent-leg failures.
    const counts = engine.match(/SELECT COUNT\(\*\) AS cnt FROM `asterisk`.`dialer_call_attempts` WHERE lead_id = \?[^']*'/g) || [];
    assert.ok(counts.length >= 2);
    for (const c of counts) assert.match(c, /COALESCE\(cause_code, 0\) <> /);
    // AMI Hangup while the agent was still ringing is not the lead's fault.
    assert.match(engine, /if \(att\.status === 'originated'\) \{[\s\S]{0,400}releaseDialerAgentLegFailure\(att\.attempt_uuid, 'agent_hangup', cause\)/);
});

test('connected calls keep their lease; orphaned reserved/in_call agents are released', () => {
    const engine = engineSection();
    assert.match(engine, /att\.status !== 'originated' && isDialerAttemptLive\(att, liveChannels\)/);
    assert.match(engine, /SET lease_expires_at = NOW\(\) \+ INTERVAL 2 MINUTE WHERE attempt_uuid = \? AND active_flag = 1/);
    assert.match(engine, /WHERE s\.state IN \('reserved', 'in_call'\)\s*AND a\.attempt_uuid IS NULL/);
});

test('only the first terminal event decides the outcome', () => {
    const engine = engineSection();
    assert.match(engine, /SET active_flag = NULL, status = \?, cause_code = \?\s*WHERE attempt_uuid = \? AND active_flag = 1\s*`, \[terminalStatus, causeCode, attemptUuid\]\);[\s\S]{0,300}if \(!upd \|\| !upd\.affectedRows\) return;/);
});

test('"require submit" follow-ups hold the agent until the client submits the form', () => {
    const engine = engineSection();
    assert.match(engine, /followupConfig\.settings\.require_submit/);
    assert.match(engine, /wrapupSec = Math\.max\(wrapupSec, DIALER_FOLLOWUP_HOLD_SEC\)/);
});

test('lead data reaches only the owning agent and the root monitor', () => {
    const engine = engineSection();
    assert.match(engine, /io\.to\(dialerAgentRoom\(agentExtension\)\)\.emit\('dialerLeadPop'/);
    assert.ok(!/io\.emit\('dialerLeadPop'/.test(serverJs));
    assert.ok(!/io\.emit\('dialerAttemptUpdate'/.test(serverJs));
    assert.match(serverJs, /io\.on\('connection', async \(socket\) => \{\s*joinDialerSocketRooms\(socket\);/);
});

test('web panel dispositions are limited to the agent\'s own calls', () => {
    const start = serverJs.indexOf("app.post('/api/dialer/disposition'");
    const route = serverJs.slice(start, start + 2500);
    assert.match(route, /This call belongs to another extension/);
    assert.ok(!/req\.body\.agentExtension|const \{ attemptUuid, leadId, disposition, agentExtension \}/.test(route),
        'the agent extension comes from the attempt row, not from the client');
    assert.match(serverJs, /app\.get\('\/api\/dialer\/dispositions', requireAuth,/);
});

test('installers ship the agent-leg context the clients rely on', () => {
    for (const file of ['install.sh', 'installer-bundle/install-sokrat.sh', 'scripts/safe-upgrade.sh']) {
        const text = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
        const from = text.indexOf('[autodialer-agent-setup]');
        const ctx = text.slice(from, text.indexOf('[from-autodialer-progressive]', from));
        assert.match(ctx, /X-Sokrat-AutoDialer\)=1/, `${file}: dialer marker header`);
        assert.match(ctx, /SHARED\(BLKVM,\$\{CHANNEL\}\)=TRUE/, `${file}: voicemail blocked on the agent leg`);
        assert.match(ctx, /__CWIGNORE=TRUE/, `${file}: no call waiting on the agent leg`);
    }
    const upgrade = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'safe-upgrade.sh'), 'utf8');
    assert.match(upgrade, /Upgraded \[autodialer-agent-setup\]/, 'existing installs are upgraded in place');
});
