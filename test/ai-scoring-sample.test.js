'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const express = require('express');
const createRouter = require('../routes/ai-evaluation');

async function fixture(t, saved = {}) {
    const app = express();
    const queries = [];
    const decrypted = [];
    app.use(express.json());
    app.use((req, res, next) => {
        req.session = { username: req.get('test-user') || 'root' };
        next();
    });
    app.use('/api/ai', createRouter({
        pool: { query: async sql => { queries.push(sql); return [[saved]]; } },
        decrypt(value) { decrypted.push(value); return 'fake-saved-key'; }
    }));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(resolve => server.close(resolve)));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const send = (route, method, input, headers = {}) => new Promise((resolve, reject) => {
        const req = http.request(`${origin}/api/ai/settings${route}`, {
            method, headers: { origin, 'content-type': 'application/json', ...headers }
        }, res => {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', chunk => { text += chunk; });
            res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
        });
        req.on('error', reject);
        req.end(JSON.stringify(input));
    });
    const post = (input, headers) => send('/sample', 'POST', input, headers);
    const save = input => send('', 'PUT', input);
    return { post, save, queries, decrypted };
}

function providerResult(key) {
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
        overall_score: 100,
        summary: `Fictional call reviewed. ${key}`,
        criteria: [
            { key: 'greeting', score: 5, comment: key, evidence: ['How can I help?'] },
            { key: 'understanding', score: 5, evidence: ['Let me check the delivery estimate'] },
            { key: 'resolution', score: 3, evidence: ['A quote not present in the transcript'] }
        ]
    }) } }] }));
}

test('sample uses the unsaved form settings and returns only a validated synthetic evaluation', async t => {
    const { post, queries, decrypted } = await fixture(t, { api_key_enc: 'saved-ciphertext' });
    const request = t.mock.method(globalThis, 'fetch', async (_url, options) => {
        assert.match(JSON.parse(options.body).messages[1].content, /Fictional customer support call.*desk lamp/);
        return providerResult('fake-unsaved-key');
    });
    const { status, body } = await post({
        provider: ' CUSTOM ', model: ' sample-model ', api_key: ' fake-unsaved-key ',
        api_url: 'https://opencode.ai/inference/openai/v1/chat/completions/'
    });
    assert.equal(status, 200);
    assert.equal(body.success, true);
    assert.ok(Number.isFinite(body.latencyMs));
    assert.equal(body.result.overall_score, 75);
    assert.equal(body.result.passed, true);
    assert.equal(body.result.criteria[0].evidence[0].quote, 'How can I help?');
    assert.deepEqual(body.result.criteria[2].evidence, []);
    assert.doesNotMatch(JSON.stringify(body), /fake-unsaved-key/);
    assert.deepEqual(decrypted, []);
    assert.equal(queries.length, 1);
    assert.match(queries[0], /^SELECT .*ai_evaluation_settings/);
    assert.equal(request.mock.callCount(), 1);
    const [url, options] = request.mock.calls[0].arguments;
    assert.equal(url, 'https://opencode.ai/inference/openai/v1/chat/completions');
    assert.equal(options.headers.Authorization, 'Bearer fake-unsaved-key');
    assert.equal(JSON.parse(options.body).model, 'sample-model');
    assert.equal(options.redirect, 'error');
});

test('saved credentials are only decrypted for the saved provider and canonical endpoint', async t => {
    const { post, queries, decrypted } = await fixture(t, {
        provider: 'openai', api_url: 'https://provider.example/v1', model: 'saved-model', api_key_enc: 'ciphertext'
    });
    const request = t.mock.method(globalThis, 'fetch', async () => providerResult('fake-saved-key'));
    const rejected = [
        { input: {}, headers: { 'test-user': 'admin' }, status: 403 },
        { input: {}, headers: { origin: 'https://other.example' }, status: 403 },
        { input: {}, headers: { 'sec-fetch-site': 'same-site' }, status: 403 },
        { input: {}, headers: { 'content-type': 'text/plain' }, status: 415 },
        { input: { provider: 'openrouter' }, status: 400 },
        { input: { api_url: 'https://api.openai.com/v1' }, status: 400 },
        { input: { api_url: 'https://provider.example/other', api_key: 'fake-unsaved-key' }, status: 400 },
        { input: { api_url: 'http://provider.example/v1', api_key: 'fake-unsaved-key' }, status: 400 },
        { input: { api_url: 'https://user@api.openai.com/v1', api_key: 'fake-unsaved-key' }, status: 400 }
    ];
    for (const { input, headers, status } of rejected) assert.equal((await post(input, headers)).status, status);
    assert.equal(queries.length, 5);
    assert.deepEqual(decrypted, []);
    assert.equal(request.mock.callCount(), 0);

    const { status, body } = await post({ api_url: 'https://provider.example/v1/chat/completions/', api_key: ' ' });
    assert.equal(status, 200);
    assert.doesNotMatch(JSON.stringify(body), /fake-saved-key/);
    assert.deepEqual(decrypted, ['ciphertext']);
    const [url, options] = request.mock.calls[0].arguments;
    assert.equal(url, 'https://provider.example/v1/chat/completions');
    assert.equal(options.headers.Authorization, 'Bearer fake-saved-key');
    assert.equal(JSON.parse(options.body).model, 'saved-model');
});

test('sample rejects overlapping work and keeps upstream failure details private', async t => {
    const { post } = await fixture(t);
    const input = { api_key: 'synthetic-provider-key' };
    let started;
    let release;
    const called = new Promise(resolve => { started = resolve; });
    const response = new Promise(resolve => { release = resolve; });
    const request = t.mock.method(globalThis, 'fetch', async () => {
        started();
        await response;
        return new Response('Private upstream details: synthetic-provider-key', { status: 401 });
    });
    const first = post(input);
    await called;
    let overlap;
    try {
        overlap = await post(input);
    } finally {
        release();
    }
    assert.equal(overlap.status, 429);
    const failed = await first;
    assert.equal(failed.status, 502);
    assert.equal(failed.body.success, false);
    assert.doesNotMatch(JSON.stringify(failed.body), /synthetic-provider-key|Private upstream details/);
    assert.equal(request.mock.callCount(), 1);
    assert.equal((await post(input)).status, 502);
    assert.equal(request.mock.callCount(), 2);
});

test('saving a different destination requires a new key instead of reusing existing credentials', async t => {
    const { save, queries } = await fixture(t, {
        provider: 'openai', api_url: 'https://provider.example/v1', api_key_enc: 'ciphertext',
    });
    for (const input of [
        { provider: 'custom' },
        { api_url: 'https://other.example/v1', api_key: ' ' },
    ]) {
        const { status, body } = await save(input);
        assert.equal(status, 400);
        assert.equal(body.code, 'new_provider_key_required');
    }
    assert.ok(queries.every(sql => sql.startsWith('SELECT')));
    assert.equal((await save({ api_url: 'https://provider.example/v1/chat/completions/', model: 'new-model' })).status, 200);
    assert.match(queries.at(-1), /INSERT INTO/);
});
