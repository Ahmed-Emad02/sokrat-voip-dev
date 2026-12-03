'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const express = require('express');
const {
    ensureUserActionAudit,
    createUserActionAudit,
    listUserActionAudit
} = require('../lib/user-action-audit');

function parseInsert(sql, params) {
    const match = String(sql).match(/INSERT INTO[^(]*\(([\s\S]*?)\)\s*VALUES/i);
    if (!match) throw new Error('insert column list not found');
    const columns = match[1]
        .split(',')
        .map((column) => column.trim().replace(/`/g, ''))
        .filter(Boolean);
    const row = {};
    columns.forEach((column, index) => {
        row[column] = params[index];
    });
    return row;
}

function createFakePool(options = {}) {
    const state = {
        queries: [],
        inserts: [],
        selectRows: options.selectRows || [],
        failInsert: Boolean(options.failInsert)
    };
    const pool = {
        async execute(sql, params = []) {
            state.queries.push({ sql: String(sql), params });
            const normalized = String(sql).trim().toLowerCase();
            if (normalized.startsWith('create table')) return [{}, []];
            if (normalized.startsWith('insert into')) {
                if (state.failInsert) throw new Error('audit storage unavailable');
                state.inserts.push(parseInsert(sql, params));
                return [{ insertId: state.inserts.length }, []];
            }
            if (normalized.startsWith('select')) return [state.selectRows, []];
            return [{}, []];
        }
    };
    return { pool, state };
}

function listen(app) {
    return new Promise((resolve) => {
        const server = http.createServer(app);
        server.listen(0, '127.0.0.1', () => {
            resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}` });
        });
    });
}

function close(server) {
    return new Promise((resolve) => server.close(resolve));
}

async function waitFor(predicate, timeoutMs = 1500) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('timed out waiting for audit persistence');
}

function sessionAuth(req, res, next) {
    req.session = { userId: 7, username: 'alice' };
    next();
}

test('ensureUserActionAudit creates an idempotent default-schema table', async () => {
    const { pool, state } = createFakePool();
    await ensureUserActionAudit(pool);
    await ensureUserActionAudit(pool);

    const creates = state.queries.filter((query) => /^\s*CREATE TABLE/i.test(query.sql));
    assert.equal(creates.length, 1);
    assert.match(creates[0].sql, /CREATE TABLE IF NOT EXISTS `sokrat_user_action_audit`/);
    assert.doesNotMatch(creates[0].sql, /asterisk\./);
    assert.match(creates[0].sql, /`actor_type`/);
    assert.match(creates[0].sql, /`duration_ms`/);
    assert.match(creates[0].sql, /`changes`/);
});

test('records an authenticated action with template route, attribution, and redacted changes', async () => {
    const { pool, state } = createFakePool();
    const errors = [];
    const app = express();
    app.use(express.json());
    app.use(sessionAuth);
    app.use(createUserActionAudit({ getPool: () => pool, onError: (error) => errors.push(error) }));
    app.post('/api/config/extensions/:extension', (req, res) => {
        res.json({ success: true, message: 'RESPONSE_BODY_MUST_NOT_BE_LOGGED' });
    });

    const { server, baseUrl } = await listen(app);
    try {
        const response = await fetch(`${baseUrl}/api/config/extensions/101`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                name: 'Desk Phone',
                enabled: true,
                retries: 3,
                password: 'hunter2',
                SMTPPassword: 'smtp-secret',
                token: 'tok-123',
                nested: { arbitrary: 'blob' },
                notes: 'line one\nline two',
                grpnum: '700',
                grplist: '101-102',
                postdest: 'app-blackhole,hangup,1',
                ringing: 'Ring',
                destination: 'https://example.test/hook?token=leaked-query-token'
            })
        });
        assert.equal(response.status, 200);
        await response.text();
    } finally {
        await close(server);
    }

    await waitFor(() => state.inserts.length === 1);
    const row = state.inserts[0];
    assert.equal(row.actor, 'alice');
    assert.equal(row.actor_id, '7');
    assert.equal(row.actor_type, 'session');
    assert.equal(row.method, 'POST');
    assert.equal(row.route, '/api/config/extensions/:extension');
    assert.equal(row.category, 'extensions');
    assert.equal(row.status, 200);
    assert.equal(row.outcome, 'success');
    assert.ok(Number(row.duration_ms) >= 0);

    assert.deepEqual(JSON.parse(row.target), { extension: '101' });
    const changes = JSON.parse(row.changes);
    assert.equal(changes.name, 'Desk Phone');
    assert.equal(changes.enabled, true);
    assert.equal(changes.retries, 3);
    assert.equal(changes.password, '[redacted]');
    assert.equal(changes.SMTPPassword, '[redacted]');
    assert.equal(changes.token, '[redacted]');
    assert.equal(changes.notes, 'line one line two');
    assert.equal(changes.grpnum, '700');
    assert.equal(changes.grplist, '101-102');
    assert.equal(changes.postdest, 'app-blackhole,hangup,1');
    assert.equal(changes.ringing, 'Ring');
    assert.equal(changes.destination, '[redacted]');
    assert.equal(Object.prototype.hasOwnProperty.call(changes, 'nested'), false);
    assert.doesNotMatch(JSON.stringify(changes), /hunter2|smtp-secret|tok-123|leaked-query-token|RESPONSE_BODY_MUST_NOT_BE_LOGGED/);
    assert.equal(errors.length, 0);
});

test('distinguishes failed and partial outcomes from 2xx flag bodies', async () => {
    const { pool, state } = createFakePool();
    const app = express();
    app.use(express.json());
    app.use(sessionAuth);
    app.use(createUserActionAudit({ getPool: () => pool }));
    app.post('/api/config/fail/:id', (req, res) => res.status(400).json({ success: false, error: 'bad input' }));
    app.post('/api/config/flag/:id', (req, res) => res.json({ success: false, error: 'rejected' }));
    app.post('/api/config/partial/:id', (req, res) => res.json({ success: true, applied: false }));
    app.post('/api/config/partial-error/:id', (req, res) => res.status(400).json({ applied: false }));
    app.post('/api/config/ok/:id', (req, res) => res.json({ success: true }));

    const { server, baseUrl } = await listen(app);
    try {
        await Promise.all([
            fetch(`${baseUrl}/api/config/fail/1`, { method: 'POST' }),
            fetch(`${baseUrl}/api/config/flag/2`, { method: 'POST' }),
            fetch(`${baseUrl}/api/config/partial/3`, { method: 'POST' }),
            fetch(`${baseUrl}/api/config/partial-error/5`, { method: 'POST' }),
            fetch(`${baseUrl}/api/config/ok/4`, { method: 'POST' })
        ]).then((responses) => Promise.all(responses.map((response) => response.text())));
    } finally {
        await close(server);
    }

    await waitFor(() => state.inserts.length === 5);
    const byRoute = new Map(state.inserts.map((row) => [row.route, row]));
    assert.equal(byRoute.get('/api/config/fail/:id').outcome, 'failed');
    assert.equal(byRoute.get('/api/config/fail/:id').status, 400);
    assert.equal(byRoute.get('/api/config/flag/:id').outcome, 'failed');
    assert.equal(byRoute.get('/api/config/flag/:id').status, 200);
    assert.equal(byRoute.get('/api/config/partial/:id').outcome, 'partial');
    assert.equal(byRoute.get('/api/config/partial/:id').status, 200);
    assert.equal(byRoute.get('/api/config/partial-error/:id').outcome, 'failed');
    assert.equal(byRoute.get('/api/config/partial-error/:id').status, 400);
    assert.equal(byRoute.get('/api/config/ok/:id').outcome, 'success');
    for (const row of state.inserts) {
        assert.doesNotMatch(String(row.changes || ''), /bad input|rejected/);
    }
});

test('attributes API key and signed federation principals without reading input', async () => {
    const { pool, state } = createFakePool();
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
        if (req.path.startsWith('/api/key/')) {
            req.isApiKeyAuthenticated = true;
            req.apiKey = { id: 42, name: 'crm-bot', scopes: '*' };
        } else {
            req.isFederationAuthenticated = true;
            req.federationSiteCode = 'hub-a';
            req.federationPeer = { id: 3, site_code: 'hub-a', node_name: 'Hub A' };
        }
        next();
    });
    app.use(createUserActionAudit({ getPool: () => pool }));
    app.post('/api/key/action', (req, res) => res.json({ success: true }));
    app.post('/api/federation/action', (req, res) => res.json({ success: true }));

    const { server, baseUrl } = await listen(app);
    try {
        await Promise.all([
            fetch(`${baseUrl}/api/key/action`, { method: 'POST' }),
            fetch(`${baseUrl}/api/federation/action`, { method: 'POST' })
        ]).then((responses) => Promise.all(responses.map((response) => response.text())));
    } finally {
        await close(server);
    }

    await waitFor(() => state.inserts.length === 2);
    const byRoute = new Map(state.inserts.map((row) => [row.route, row]));
    const keyRow = byRoute.get('/api/key/action');
    assert.equal(keyRow.actor, 'crm-bot');
    assert.equal(keyRow.actor_id, '42');
    assert.equal(keyRow.actor_type, 'api_key');

    const federationRow = byRoute.get('/api/federation/action');
    assert.equal(federationRow.actor, 'hub-a');
    assert.equal(federationRow.actor_id, '3');
    assert.equal(federationRow.actor_type, 'federation');
});

test('uses a verified late extension principal at finish when no earlier identity exists', async () => {
    const { pool, state } = createFakePool();
    const app = express();
    app.use(express.json());
    app.use(createUserActionAudit({ getPool: () => pool }));
    app.post(
        '/api/extension/v1/action',
        (req, res, next) => {
            // Mirrors lib/extension-auth.js setting the verified principal.
            req.sokratExtension = '201';
            next();
        },
        (req, res) => res.json({ success: true })
    );

    const { server, baseUrl } = await listen(app);
    try {
        const response = await fetch(`${baseUrl}/api/extension/v1/action`, { method: 'POST' });
        assert.equal(response.status, 200);
        await response.text();
    } finally {
        await close(server);
    }

    await waitFor(() => state.inserts.length === 1);
    assert.equal(state.inserts[0].actor, '201');
    assert.equal(state.inserts[0].actor_id, '201');
    assert.equal(state.inserts[0].actor_type, 'extension');
});

test('records a post-response snapshot diff separately from submitted fields', async () => {
    const { pool, state } = createFakePool();
    let snapshotCaptured = false;
    const app = express();
    app.use(express.json());
    app.use(sessionAuth);
    app.use(createUserActionAudit({
        getPool: () => pool,
        captureSnapshot: async (req) => {
            snapshotCaptured = true;
            assert.equal(req.method, 'PUT');
            assert.equal(req.route, undefined, 'snapshot hook must not depend on req.route');
            return {
                values: { label: 'old', enabled: 1, unchanged: 'same' },
                readAfter: async () => ({ label: 'new', enabled: 1, unchanged: 'same' })
            };
        }
    }));
    app.put('/api/config/x/:id', (req, res) => {
        assert.equal(snapshotCaptured, true, 'snapshot must be captured before the handler');
        res.json({ success: true });
    });

    const { server, baseUrl } = await listen(app);
    try {
        const response = await fetch(`${baseUrl}/api/config/x/5`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ label: 'new' })
        });
        assert.equal(response.status, 200);
        await response.text();
    } finally {
        await close(server);
    }

    await waitFor(() => state.inserts.length === 1);
    const changes = JSON.parse(state.inserts[0].changes);
    assert.equal(changes.label, 'new');
    assert.deepEqual(changes.before, { label: 'old' });
    assert.deepEqual(changes.after, { label: 'new' });
    assert.equal(Object.prototype.hasOwnProperty.call(changes, 'observedDiff'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(changes.before, 'enabled'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(changes.after, 'unchanged'), false);
});

test('records a deleted snapshot as an observed before with a null after', async () => {
    const { pool, state } = createFakePool();
    const app = express();
    app.use(express.json());
    app.use(sessionAuth);
    app.use(createUserActionAudit({
        getPool: () => pool,
        captureSnapshot: async () => ({
            values: { name: 'Old Group', grpnum: '700', password: 'not-projected' },
            readAfter: async () => null
        })
    }));
    app.delete('/api/config/ringgroups/:grpnum', (req, res) => res.json({ success: true }));

    const { server, baseUrl } = await listen(app);
    try {
        const response = await fetch(`${baseUrl}/api/config/ringgroups/700`, { method: 'DELETE' });
        assert.equal(response.status, 200);
        await response.text();
    } finally {
        await close(server);
    }

    await waitFor(() => state.inserts.length === 1);
    const changes = JSON.parse(state.inserts[0].changes);
    assert.deepEqual(changes.before, { name: 'Old Group', grpnum: '700', password: '[redacted]' });
    assert.equal(changes.after, null);
});

test('capture and readAfter errors stay independent from saving and the business action', async () => {
    const { pool, state } = createFakePool();
    const errors = [];
    const app = express();
    app.use(express.json());
    app.use(sessionAuth);
    app.use(createUserActionAudit({
        getPool: () => pool,
        onError: (error, meta) => errors.push({ message: error.message, phase: meta && meta.phase }),
        captureSnapshot: async (req) => {
            if (req.path.includes('/no-snapshot')) throw new Error('snapshot unavailable');
            return {
                values: { label: 'before' },
                readAfter: async () => { throw new Error('post-read unavailable'); }
            };
        }
    }));
    app.post('/api/config/read-error', (req, res) => res.json({ success: true }));
    app.post('/api/config/no-snapshot', (req, res) => res.json({ success: true }));

    const { server, baseUrl } = await listen(app);
    try {
        const responses = await Promise.all([
            fetch(`${baseUrl}/api/config/read-error`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ label: 'kept' })
            }),
            fetch(`${baseUrl}/api/config/no-snapshot`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ label: 'also kept' })
            })
        ]);
        assert.deepEqual(responses.map((response) => response.status), [200, 200]);
        await Promise.all(responses.map((response) => response.text()));
    } finally {
        await close(server);
    }

    await waitFor(() => state.inserts.length === 2);
    for (const row of state.inserts) {
        const changes = JSON.parse(row.changes);
        assert.ok(changes.label);
        assert.equal(Object.prototype.hasOwnProperty.call(changes, 'observedDiff'), false);
    }
    assert.ok(errors.some((error) => error.phase === 'readAfter'));
    assert.ok(errors.some((error) => error.phase === 'captureSnapshot'));
});

test('a persistence failure warns without failing the business response', async () => {
    const { pool, state } = createFakePool({ failInsert: true });
    const errors = [];
    const app = express();
    app.use(express.json());
    app.use(sessionAuth);
    app.use(createUserActionAudit({
        getPool: () => pool,
        onError: (error, meta) => errors.push({ message: error.message, phase: meta && meta.phase })
    }));
    app.post('/api/config/action', (req, res) => res.json({ success: true }));

    const { server, baseUrl } = await listen(app);
    try {
        const response = await fetch(`${baseUrl}/api/config/action`, { method: 'POST' });
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { success: true });
    } finally {
        await close(server);
    }

    await waitFor(() => errors.length >= 1);
    assert.equal(errors[0].phase, 'persist');
    assert.equal(state.inserts.length, 0);
});

test('an aborted request is recorded as aborted and unauthenticated requests are not recorded', async () => {
    const { pool, state } = createFakePool();
    const middleware = createUserActionAudit({ getPool: () => pool });

    const makeReq = (authenticated) => ({
        method: 'POST',
        path: '/api/config/action',
        baseUrl: '',
        route: { path: '/api/config/action' },
        params: {},
        body: { label: 'x' },
        session: authenticated ? { userId: 7, username: 'alice' } : undefined
    });
    const makeRes = () => {
        const res = new EventEmitter();
        res.statusCode = 200;
        res.writableFinished = false;
        res.json = () => res;
        return res;
    };

    const unsignedRes = makeRes();
    await middleware(makeReq(false), unsignedRes, () => {});
    unsignedRes.emit('finish');
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(state.inserts.length, 0);

    const abortedRes = makeRes();
    await middleware(makeReq(true), abortedRes, () => {});
    abortedRes.emit('close');
    await waitFor(() => state.inserts.length === 1);
    assert.equal(state.inserts[0].outcome, 'aborted');
    assert.equal(state.inserts[0].status, 200);
});

test('GET is only audited when the explicit isAuditedGet predicate matches', async () => {
    const plain = createFakePool();
    const plainApp = express();
    plainApp.use(express.json());
    plainApp.use(sessionAuth);
    plainApp.use(createUserActionAudit({ getPool: () => plain.pool }));
    plainApp.get('/api/config/purge', (req, res) => res.json({ success: true }));

    const plainServer = await listen(plainApp);
    try {
        const response = await fetch(`${plainServer.baseUrl}/api/config/purge`);
        assert.equal(response.status, 200);
        await response.text();
    } finally {
        await close(plainServer.server);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(plain.state.inserts.length, 0);

    const audited = createFakePool();
    const auditedApp = express();
    auditedApp.use(express.json());
    auditedApp.use(sessionAuth);
    auditedApp.use(createUserActionAudit({
        getPool: () => audited.pool,
        isAuditedGet: (req) => req.method === 'GET' && req.path === '/api/config/purge'
    }));
    auditedApp.get('/api/config/purge', (req, res) => res.json({ success: true }));

    const auditedServer = await listen(auditedApp);
    try {
        const response = await fetch(`${auditedServer.baseUrl}/api/config/purge?extension=101&action=purge&token=secret`);
        assert.equal(response.status, 200);
        await response.text();
    } finally {
        await close(auditedServer.server);
    }

    await waitFor(() => audited.state.inserts.length === 1);
    assert.equal(audited.state.inserts[0].method, 'GET');
    assert.equal(audited.state.inserts[0].route, '/api/config/purge');
    assert.equal(audited.state.inserts[0].outcome, 'success');
    const changes = JSON.parse(audited.state.inserts[0].changes);
    assert.equal(changes.extension, '101');
    assert.equal(changes.action, 'purge');
    assert.equal(changes.token, '[redacted]');
});

test('list applies bounded filters, maps camelCase entries, and returns a cursor', async () => {
    const rows = [
        {
            id: '9',
            created_at: new Date('2026-01-02T10:00:00.000Z'),
            actor: 'alice',
            actor_id: '7',
            actor_type: 'session',
            method: 'POST',
            route: '/api/config/extensions/:extension',
            target: '{"extension":"101"}',
            category: 'extensions',
            status: 200,
            outcome: 'success',
            duration_ms: 12,
            changes: '{"name":"Desk"}'
        },
        {
            id: '8',
            created_at: new Date('2026-01-02T09:00:00.000Z'),
            actor: 'alice',
            actor_id: '7',
            actor_type: 'session',
            method: 'POST',
            route: '/api/config/extensions/:extension',
            target: null,
            category: 'extensions',
            status: 200,
            outcome: 'partial',
            duration_ms: 30,
            changes: null
        },
        {
            id: '7',
            created_at: new Date('2026-01-02T08:00:00.000Z'),
            actor: 'alice',
            actor_id: '7',
            actor_type: 'session',
            method: 'POST',
            route: '/api/config/extensions/:extension',
            target: null,
            category: 'extensions',
            status: 200,
            outcome: 'success',
            duration_ms: 5,
            changes: null
        }
    ];
    const { pool, state } = createFakePool({ selectRows: rows });

    const result = await listUserActionAudit(pool, {
        before: '100',
        limit: 2,
        actor: 'alice',
        method: 'post',
        resource: '/api/config/extensions/:extension',
        from: '2026-01-01',
        to: '2026-01-02'
    });

    assert.deepEqual(result.entries.map((entry) => entry.id), ['9', '8']);
    assert.equal(result.nextCursor, '8');
    const first = result.entries[0];
    assert.equal(first.createdAt, '2026-01-02T10:00:00.000Z');
    assert.equal(first.actorId, '7');
    assert.equal(first.actorType, 'session');
    assert.equal(first.method, 'POST');
    assert.equal(first.route, '/api/config/extensions/:extension');
    assert.deepEqual(first.target, { extension: '101' });
    assert.equal(first.category, 'extensions');
    assert.equal(first.status, 200);
    assert.equal(first.outcome, 'success');
    assert.equal(first.durationMs, 12);
    assert.deepEqual(first.changes, { name: 'Desk' });

    const select = state.queries.filter((query) => /^\s*SELECT/i.test(query.sql)).pop();
    assert.match(select.sql, /`id` < \?/);
    assert.match(select.sql, /`actor` = \?/);
    assert.match(select.sql, /`method` = \?/);
    assert.match(select.sql, /\(`route` = \? OR `category` = \?\)/);
    assert.match(select.sql, /`created_at` >= \?/);
    assert.match(select.sql, /`created_at` <= \?/);
    assert.match(select.sql, /ORDER BY `id` DESC LIMIT \?/);
    assert.deepEqual(select.params, [
        '100',
        'alice',
        'POST',
        '/api/config/extensions/:extension',
        '/api/config/extensions/:extension',
        '2026-01-01 00:00:00.000',
        '2026-01-02 23:59:59.999',
        3
    ]);

    const short = await listUserActionAudit(pool, { limit: 2 });
    // selectRows is still the three-row fixture, so the first page has a cursor.
    assert.equal(short.nextCursor, '8');
});

test('list clamps limit and ignores unbounded or unknown filter values', async () => {
    const { pool, state } = createFakePool({ selectRows: [] });
    const result = await listUserActionAudit(pool, {
        limit: 9999,
        before: '1 OR 1=1',
        method: 'TRACE',
        actor: '   ',
        resource: ''
    });

    assert.deepEqual(result, { entries: [], nextCursor: null });
    const select = state.queries.filter((query) => /^\s*SELECT/i.test(query.sql)).pop();
    assert.doesNotMatch(select.sql, /`id` < \?/);
    assert.doesNotMatch(select.sql, /`method` = \?/);
    assert.doesNotMatch(select.sql, /`actor` = \?/);
    assert.equal(select.params[select.params.length - 1], 201);
});

test('date filters use server-local time, matching how created_at is stored and shown', async () => {
    const { pool, state } = createFakePool({ selectRows: [] });
    await listUserActionAudit(pool, { from: '2026-12-03 11:00', to: '2026-12-03' });
    const select = state.queries.filter((query) => /^\s*SELECT/i.test(query.sql)).pop();
    assert.ok(select.params.includes('2026-12-03 11:00:00.000'), 'a typed time is not shifted by the UTC offset');
    assert.ok(select.params.includes('2026-12-03 23:59:59.999'), 'a date-only upper bound covers the whole local day');
});
