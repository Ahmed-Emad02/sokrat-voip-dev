'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { callLlm } = require('../lib/ai/llm');

test('OpenAI-compatible evaluation honors the test output budget and caller deadline', async t => {
    const signal = new AbortController().signal;
    const fetch = t.mock.method(global, 'fetch', async (_url, options) => {
        assert.equal(options.signal, signal);
        assert.equal(options.redirect, 'error');
        assert.equal(JSON.parse(options.body).max_tokens, 1024);
        return Response.json({ choices: [{ message: { content: '{"score":100}' } }] });
    });
    const text = await callLlm({ provider: 'custom', api_url: 'https://evaluation.example.test/v1', api_key: 'fixture', max_tokens: 1024, signal }, 'Evaluate', 'Synthetic transcript');
    assert.equal(JSON.parse(text).score, 100);
    assert.equal(fetch.mock.calls.length, 1);
});

test('a single-request evaluation sample does not retry or expose a provider error body', async t => {
    const fetch = t.mock.method(global, 'fetch', async (_url, options) => {
        assert.equal(JSON.parse(options.body).max_completion_tokens, 1024);
        return new Response('response_format rejected; sensitive remote diagnostic', { status: 400 });
    });
    await assert.rejects(callLlm({ provider: 'openai', api_key: 'fixture', max_tokens: 1024, retry_json_mode: false }, 'Evaluate', 'Synthetic transcript'), {
        status: 400,
        message: 'openai API error (HTTP 400).',
    });
    assert.equal(fetch.mock.calls.length, 1);
});

test('Gemini sends API credentials only in the dedicated header', async t => {
    t.mock.method(global, 'fetch', async (url, options) => {
        assert.equal(new URL(url).search, '');
        assert.equal(options.headers['x-goog-api-key'], 'fixture');
        assert.equal(options.redirect, 'error');
        return Response.json({ candidates: [{ content: { parts: [{ text: 'result' }] } }] });
    });
    assert.equal(await callLlm({ provider: 'gemini', api_key: 'fixture' }, 'Evaluate', 'Synthetic transcript'), 'result');
});
