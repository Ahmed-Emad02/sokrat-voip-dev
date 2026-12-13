'use strict';

/**
 * Campaign lock for agent status changes.
 *
 * While a progressive dialer campaign is running, the desktop app and the
 * Chrome extension may only switch the agent back to `available`; every other
 * status change is rejected with `agent_status_campaign_locked`. The lock is
 * additive on GET /status and must never turn a DB error into a blocked
 * status change.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const express = require('express');

const { buildCanonical, signRequest } = require('../lib/extension-auth');
const createExtensionAgentStatusRouter = require('../routes/extension-agent-status');
const {
    parseAssignedAgents,
    findCampaignLockForExtension,
} = require('../lib/dialer-campaign-lock');

const EXTENSION = '150';
const PASSWORD = 'campaign-lock-secret';
const ROUTER_PATH = '/api/extension-agent-status/v1';

// ---------------------------------------------------------------------------
// Campaign rows
// ---------------------------------------------------------------------------

function campaign(overrides = {}) {
    return {
        id: 7,
        name: 'Evening Push',
        status: 'running',
        mode: 'progressive',
        agent_kind: 'human',
        assigned_agents: '["150"]',
        ...overrides,
    };
}

function campaignPool(rows) {
    const calls = [];
    return {
        calls,
        async query(sql, params = []) {
            calls.push({ sql: String(sql), params });
            if (/FROM `asterisk`\.`dialer_campaigns`/.test(String(sql))) return [rows];
            throw new Error('unexpected query: ' + sql);
        },
    };
}

const SQL_ERROR_POOL = {
    async query() {
        throw new Error('dialer_campaigns unavailable');
    },
};

// ---------------------------------------------------------------------------
// parseAssignedAgents
// ---------------------------------------------------------------------------

test('parseAssignedAgents reads the pacer JSON-array format', () => {
    const assigned = parseAssignedAgents('["101", 102, " 103 "]');
    assert.deepEqual([...assigned], ['101', '102', '103']);
});

test('parseAssignedAgents reads a comma-separated list with blanks trimmed', () => {
    const assigned = parseAssignedAgents('101, 102 ,,103');
    assert.deepEqual([...assigned], ['101', '102', '103']);
});

test('parseAssignedAgents returns the empty set for empty, blank, null and empty-array values', () => {
    for (const raw of [null, undefined, '', '   ', '[]', 'null', []]) {
        assert.equal(parseAssignedAgents(raw).size, 0, `expected no assignments for ${JSON.stringify(raw)}`);
    }
});

test('parseAssignedAgents accepts an already-parsed array', () => {
    assert.deepEqual([...parseAssignedAgents([101, '102'])], ['101', '102']);
});

// ---------------------------------------------------------------------------
// findCampaignLockForExtension
// ---------------------------------------------------------------------------

test('lock is found for an extension listed in the campaign', async () => {
    const pool = campaignPool([campaign({ assigned_agents: '["149","150"]' })]);

    assert.deepEqual(await findCampaignLockForExtension(pool, EXTENSION), {
        campaign_id: 7,
        campaign_name: 'Evening Push',
    });
});

test('lock is found for a comma-separated assignment list', async () => {
    const pool = campaignPool([campaign({ assigned_agents: '149, 150' })]);

    assert.deepEqual(await findCampaignLockForExtension(pool, EXTENSION), {
        campaign_id: 7,
        campaign_name: 'Evening Push',
    });
});

test('an empty assignment list locks every agent, like the pacer', async () => {
    for (const assigned_agents of [null, '', '[]']) {
        const pool = campaignPool([campaign({ assigned_agents })]);
        assert.deepEqual(await findCampaignLockForExtension(pool, '999'), {
            campaign_id: 7,
            campaign_name: 'Evening Push',
        });
    }
});

test('a NULL agent_kind counts as human', async () => {
    const pool = campaignPool([campaign({ agent_kind: null })]);

    assert.deepEqual(await findCampaignLockForExtension(pool, EXTENSION), {
        campaign_id: 7,
        campaign_name: 'Evening Push',
    });
});

test('an extension outside the assignment list is not locked', async () => {
    const pool = campaignPool([campaign({ assigned_agents: '["149","151"]' })]);

    assert.equal(await findCampaignLockForExtension(pool, EXTENSION), null);
});

test('paused, predictive and AI campaigns never lock status', async () => {
    const pool = campaignPool([
        campaign({ id: 1, status: 'paused', assigned_agents: null }),
        campaign({ id: 2, mode: 'predictive', assigned_agents: null }),
        campaign({ id: 3, mode: null, agent_kind: 'ai', assigned_agents: null }),
    ]);

    assert.equal(await findCampaignLockForExtension(pool, EXTENSION), null);
});

test('the first matching running campaign wins, in id order', async () => {
    const pool = campaignPool([
        campaign({ id: 4, name: 'Older', assigned_agents: '["150"]' }),
        campaign({ id: 9, name: 'Newer', assigned_agents: null }),
    ]);

    assert.deepEqual(await findCampaignLockForExtension(pool, EXTENSION), {
        campaign_id: 4,
        campaign_name: 'Older',
    });
});

test('a campaign-table error returns null instead of blocking status changes', async () => {
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
        assert.equal(await findCampaignLockForExtension(SQL_ERROR_POOL, EXTENSION), null);
    } finally {
        console.warn = originalWarn;
    }
});

// ---------------------------------------------------------------------------
// Router: real HTTP with signed extension requests
// ---------------------------------------------------------------------------

function createRouterPool({ campaigns = [], password = PASSWORD } = {}) {
    const state = { status: null, lastUpdate: null };
    const statementLog = [];

    const conn = {
        async beginTransaction() {},
        async commit() {},
        async rollback() {},
        release() {},
        async query(sql, params = []) {
            const text = String(sql);
            statementLog.push({ sql: text, params });
            if (/synq_agent_status_log/.test(text)) return [{}];
            if (/FROM `asterisk`\.`synq_agent_status`[\s\S]*FOR UPDATE/.test(text)) {
                return [state.status
                    ? [{ status: state.status, display_name: 'SIP Agent', last_update: state.lastUpdate }]
                    : []];
            }
            if (/FROM `asterisk`\.`users`/.test(text)) return [[{ name: 'SIP Agent' }]];
            if (/extension_policies/.test(text)) return [[{ dnd: 'user_choice' }]];
            if (/INSERT INTO `asterisk`\.`synq_agent_status`/.test(text)) {
                state.status = params[2];
                state.lastUpdate = new Date();
                return [{}];
            }
            return [{}];
        },
    };

    return {
        statementLog,
        state,
        async getConnection() {
            return conn;
        },
        async query(sql, params = []) {
            const text = String(sql);
            statementLog.push({ sql: text, params });
            if (/FROM `asterisk`\.`ps_auths`/.test(text)) return [[{ password }]];
            if (/FROM `asterisk`\.`dialer_campaigns`/.test(text)) return [campaigns];
            if (/FROM `asterisk`\.`devices`/.test(text)) return [[{ tech: 'sip' }]];
            if (/FROM `asterisk`\.`ps_endpoints`/.test(text)) return [[]];
            if (/FROM `asterisk`\.`employee_extras`/.test(text)) return [[]];
            if (/synq_agent_status_definitions/.test(text)) {
                return [[{
                    key: 'meeting', label_ar: 'اجتماع', label_en: 'Meeting',
                    color: '#8b5cf6', sort_order: 3,
                }]];
            }
            if (/synq_agent_status_automation_state/.test(text)) return [[]];
            if (/FROM `asterisk`\.`synq_agent_status`[\s\S]*LIMIT 1/.test(text)) {
                return [state.status
                    ? [{ extension: EXTENSION, display_name: 'SIP Agent', status: state.status, last_update: state.lastUpdate }]
                    : []];
            }
            if (/FROM `asterisk`\.`users`/.test(text)) return [[{ name: 'SIP Agent' }]];
            if (/extension_policies/.test(text)) return [[{ dnd: 'user_choice' }]];
            if (/queues_details/.test(text)) return [[]];
            if (/FROM `asterisk`\.`sip`/.test(text)) return [[]];
            return [{}];
        },
    };
}

async function withRouter(pool, fn, options = {}) {
    const app = express();
    app.use(express.json());
    app.use(ROUTER_PATH, createExtensionAgentStatusRouter(pool, {
        execFileAsync: async () => ({ stdout: '' }),
        ...options,
    }));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        return await fn(server.address().port);
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
}

function signedRequest(port, method, body) {
    const urlPath = `${ROUTER_PATH}/status`;
    const timestamp = String(Date.now());
    const signature = signRequest(PASSWORD, buildCanonical(EXTENSION, timestamp, method, urlPath));
    const payload = body === undefined ? null : JSON.stringify(body);
    return new Promise((resolve, reject) => {
        const req = http.request({
            host: '127.0.0.1',
            port,
            method,
            path: urlPath,
            headers: {
                'Content-Type': 'application/json',
                'X-Sokrat-Extension': EXTENSION,
                'X-Sokrat-Timestamp': timestamp,
                'X-Sokrat-Signature': signature,
                ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
            },
        }, (res) => {
            let data = '';
            res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => {
                resolve({ status: res.statusCode, body: data ? JSON.parse(data) : null });
            });
        });
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });
}

test('GET /status reports the campaign lock and keeps the status payload', async () => {
    const pool = createRouterPool({ campaigns: [campaign()] });

    await withRouter(pool, async (port) => {
        const response = await signedRequest(port, 'GET');

        assert.equal(response.status, 200);
        assert.equal(response.body.success, true);
        assert.equal(response.body.extension, EXTENSION);
        assert.equal(response.body.status, 'available');
        assert.deepEqual(response.body.campaign_lock, {
            campaign_id: 7,
            campaign_name: 'Evening Push',
        });
    });
});

test('GET /status returns campaign_lock null when no campaign is running', async () => {
    const pool = createRouterPool({ campaigns: [campaign({ status: 'completed' })] });

    await withRouter(pool, async (port) => {
        const response = await signedRequest(port, 'GET');

        assert.equal(response.status, 200);
        assert.equal(response.body.campaign_lock, null);
    });
});

test('POST non-available status while locked is rejected with the campaign lock code', async () => {
    const pool = createRouterPool({ campaigns: [campaign()] });

    await withRouter(pool, async (port) => {
        const response = await signedRequest(port, 'POST', { status: 'meeting' });

        assert.equal(response.status, 409);
        assert.deepEqual(response.body, {
            success: false,
            code: 'agent_status_campaign_locked',
            error: 'لا يمكن تغيير الحالة أثناء الحملة',
            campaign_lock: { campaign_id: 7, campaign_name: 'Evening Push' },
        });
        assert.equal(pool.statementLog.some(({ sql }) => /INSERT INTO `asterisk`\.`synq_agent_status`/.test(sql)), false);
    });
});

test('POST available while locked passes through and returns the lock', async () => {
    const pool = createRouterPool({ campaigns: [campaign()] });

    await withRouter(pool, async (port) => {
        const response = await signedRequest(port, 'POST', { status: ' Available ' });

        assert.equal(response.status, 200);
        assert.equal(response.body.success, true);
        assert.equal(response.body.status, 'available');
        assert.deepEqual(response.body.campaign_lock, {
            campaign_id: 7,
            campaign_name: 'Evening Push',
        });
    });
});

test('POST a non-available status while not locked passes through', async () => {
    const pool = createRouterPool();

    await withRouter(pool, async (port) => {
        const response = await signedRequest(port, 'POST', { status: 'meeting' });

        assert.equal(response.status, 200);
        assert.equal(response.body.success, true);
        assert.equal(response.body.status, 'meeting');
        assert.equal(response.body.campaign_lock, null);
    });
});

test('a throwing injected lock lookup never blocks a status change', async () => {
    const pool = createRouterPool();

    await withRouter(pool, async (port) => {
        const response = await signedRequest(port, 'POST', { status: 'meeting' });

        assert.equal(response.status, 200);
        assert.equal(response.body.status, 'meeting');
        assert.equal(response.body.campaign_lock, null);
    }, {
        findCampaignLock: async () => { throw new Error('lookup blew up'); },
    });
});
