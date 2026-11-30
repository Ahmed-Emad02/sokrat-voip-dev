'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');

const {
    signPayload,
    isRetryableStatus,
    deliver,
    resolveSavedSecret
} = require('../lib/webhook-delivery');

// Collect every request so a test can assert on headers, body and attempt count.
function startReceiver(handler) {
    const seen = [];
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
            seen.push({ headers: req.headers, body, url: req.url });
            const { status = 200, responseBody = '' } = handler(seen.length) || {};
            res.writeHead(status, { 'Content-Type': 'application/json' });
            res.end(responseBody);
        });
    });
    return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
            resolve({ server, seen, url: `http://127.0.0.1:${server.address().port}/hook` });
        });
    });
}

const fastRetry = { retryDelaysMs: [0, 0] };

test('deliver signs the exact body and keeps the URL query string', async () => {
    const { server, seen, url } = await startReceiver(() => ({ status: 200 }));
    try {
        const body = JSON.stringify({ event: 'incoming_call', caller_number: '01011719380' });
        const result = await deliver(`${url}?tenant=7`, body, { secret: 'abc123' });
        assert.equal(result.ok, true);
        assert.equal(result.status, 200);
        assert.equal(seen.length, 1);
        assert.equal(seen[0].url, '/hook?tenant=7');
        assert.equal(seen[0].body, body, 'the body must be forwarded byte for byte');
        assert.equal(seen[0].headers['x-sokrat-signature'], crypto.createHmac('sha256', 'abc123').update(body).digest('hex'));
        assert.equal(seen[0].headers['user-agent'], 'SokratVoIP-Webhook/1.0');
    } finally {
        server.close();
    }
});

test('deliver sends no signature header when no secret is configured', async () => {
    const { server, seen, url } = await startReceiver(() => ({ status: 200 }));
    try {
        await deliver(url, '{}', { secret: '' });
        assert.equal(seen[0].headers['x-sokrat-signature'], undefined);
    } finally {
        server.close();
    }
});

test('deliver retries a 5xx and succeeds on the next attempt', async () => {
    const { server, seen, url } = await startReceiver((attempt) => (attempt === 1
        ? { status: 503, responseBody: 'upstream down' }
        : { status: 200 }));
    try {
        const result = await deliver(url, '{}', { attempts: 3, ...fastRetry });
        assert.equal(result.ok, true);
        assert.equal(result.attempts, 2);
        assert.equal(seen.length, 2);
    } finally {
        server.close();
    }
});

test('deliver gives up after the attempt limit and reports the last error', async () => {
    const { server, seen, url } = await startReceiver(() => ({ status: 502, responseBody: 'bad gateway' }));
    try {
        const result = await deliver(url, '{}', { attempts: 3, ...fastRetry });
        assert.equal(result.ok, false);
        assert.equal(result.attempts, 3);
        assert.equal(result.status, 502);
        assert.match(result.error, /HTTP 502: bad gateway/);
        assert.equal(seen.length, 3);
    } finally {
        server.close();
    }
});

test('deliver does not retry a 4xx, because repeating the request cannot fix it', async () => {
    const { server, seen, url } = await startReceiver(() => ({ status: 400, responseBody: 'no such tenant' }));
    try {
        const result = await deliver(url, '{}', { attempts: 3, ...fastRetry });
        assert.equal(result.ok, false);
        assert.equal(result.attempts, 1);
        assert.match(result.error, /HTTP 400: no such tenant/);
        assert.equal(seen.length, 1);
    } finally {
        server.close();
    }
});

test('deliver retries a refused connection and reports it without throwing', async () => {
    // Port 1 on loopback refuses instantly; the caller is an AMI event handler
    // that must survive an unreachable CRM.
    const result = await deliver('http://127.0.0.1:1/hook', '{}', { attempts: 2, timeoutMs: 2000, ...fastRetry });
    assert.equal(result.ok, false);
    assert.equal(result.attempts, 2);
    assert.match(result.error, /ECONNREFUSED|connect/i);
});

test('retryable statuses cover rate limits and server errors only', () => {
    for (const status of [408, 425, 429, 500, 502, 503, 504]) {
        assert.equal(isRetryableStatus(status), true, `${status} should retry`);
    }
    for (const status of [200, 301, 400, 401, 403, 404, 410, 422]) {
        assert.equal(isRetryableStatus(status), false, `${status} should not retry`);
    }
});

test('a blank secret field keeps the stored secret, an explicit empty string clears it', () => {
    // The dialog never receives the stored secret, so it omits the field.
    assert.equal(resolveSavedSecret(undefined, 'stored-secret'), 'stored-secret');
    assert.equal(resolveSavedSecret(null, 'stored-secret'), 'stored-secret');
    // Typing a new secret replaces it.
    assert.equal(resolveSavedSecret('new-secret', 'stored-secret'), 'new-secret');
    // The "remove saved secret" checkbox posts an empty string.
    assert.equal(resolveSavedSecret('', 'stored-secret'), '');
    assert.equal(resolveSavedSecret('', ''), '');
});

test('signPayload is stable and secret-dependent', () => {
    const body = '{"event":"test"}';
    assert.equal(signPayload('a', body), signPayload('a', body));
    assert.notEqual(signPayload('a', body), signPayload('b', body));
    assert.match(signPayload('a', body), /^[a-f0-9]{64}$/);
});
