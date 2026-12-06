'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { PRICING, transcriptionCost, evaluationEstimate, project } = require('../lib/ai/elevenlabs-pricing');
const { fetchConversationCost, fetchSubscription } = require('../lib/ai/elevenlabs-agent');
const { refreshEvaluationCost } = require('../scripts/stt-worker');

test('transcription is $0.20 per audio hour, per second, keyterms add $0.05/h', () => {
    assert.equal(transcriptionCost(3600), 0.2);
    assert.equal(transcriptionCost(90), 0.005);
    assert.equal(transcriptionCost(3600, { keyterms: true }), 0.25);
    assert.equal(transcriptionCost(-5), 0);
});

test('evaluation estimate = model tokens + two text messages', () => {
    // Claude Sonnet 4.5, 60 s call: (2000 + 270) in, 1800 out.
    const expected = (2270 * 3.30 + 1800 * 16.50) / 1e6 + 2 * 0.01;
    assert.ok(Math.abs(evaluationEstimate('claude-sonnet-4-5', 60) - expected) < 1e-6);
    assert.ok(evaluationEstimate('claude-haiku-5-5', 60) < evaluationEstimate('claude-opus-5-5', 60), 'cheaper models cost less');
    assert.equal(evaluationEstimate('unknown-model', 60), evaluationEstimate('claude-sonnet-4-5', 60), 'unknown models fall back to the default');
});

test('projection scales with volume and prefers the measured evaluation cost', () => {
    const base = { callsPerMonth: 1000, avgCallSeconds: 120, transcribePercent: 100, evaluatePercent: 50, model: 'claude-sonnet-4-5' };
    const p = project(base);
    assert.equal(p.transcribed_calls, 1000);
    assert.equal(p.evaluated_calls, 500);
    assert.equal(p.audio_hours, 33.3);
    assert.equal(p.transcription_usd, Math.round(1000 * transcriptionCost(120) * 100) / 100);
    assert.equal(p.evaluation_cost_source, 'estimate');
    const doubled = project({ ...base, callsPerMonth: 2000 });
    assert.ok(Math.abs(doubled.total_usd - 2 * p.total_usd) <= 0.02, 'cost grows linearly with calls');
    const measured = project({ ...base, measuredEvaluationCost: 0.04 });
    assert.equal(measured.evaluation_cost_source, 'measured');
    assert.equal(measured.evaluation_usd, 20);
    assert.equal(project({ ...base, transcribePercent: 0 }).total_usd, 0, 'manual with nothing transcribed costs nothing');
    assert.equal(PRICING.scribe_per_hour, 0.2);
});

function withFetch(body, fn) {
    const real = global.fetch;
    global.fetch = async () => ({ ok: true, status: 200, json: async () => body });
    return fn().finally(() => { global.fetch = real; });
}

test('real evaluation cost comes from the ElevenLabs conversation record', async () => {
    await withFetch({ status: 'done', metadata: { cost: 31, cost_fiat: 0.0412, charging: { llm_price: 0.0312 } } }, async () => {
        assert.deepEqual(await fetchConversationCost('k', 'conv_1'), { final: true, cost_usd: 0.0412, credits: 31 });
    });
    await withFetch({ status: 'processing', metadata: { charging: { llm_price: 0.03, platform_price: 0.02 } } }, async () => {
        const cost = await fetchConversationCost('k', 'conv_2');
        assert.equal(cost.final, false, 'not final while processing');
        assert.ok(Math.abs(cost.cost_usd - 0.05) < 1e-9, 'falls back to LLM + platform price');
    });
});

test('account balance is read from the subscription', async () => {
    await withFetch({ tier: 'creator', character_count: 1200, character_limit: 100000, next_character_count_reset_unix: 1800000000, currency: 'usd', current_overage: { amount: '0', currency: 'usd' }, max_credit_limit_extension: 0 }, async () => {
        const a = await fetchSubscription('k');
        assert.equal(a.tier, 'creator');
        assert.equal(a.credits_used, 1200);
        assert.equal(a.credits_limit, 100000);
        assert.equal(a.resets_at, new Date(1800000000 * 1000).toISOString());
        assert.equal(a.usage_based_billing, false);
    });
});

test('the worker stores the billed cost once final, otherwise retries later', async () => {
    const updates = [];
    const pool = {
        async query(sql, params) {
            if (/el_conversation_id FROM/.test(sql)) return [[{ id: 9, el_conversation_id: 'conv_9' }]];
            if (/FROM `asterisk`.`ai_evaluation_settings`/.test(sql)) return [[{ enabled: 1, provider: 'elevenlabs', api_key_enc: null, model: 'claude-sonnet-4-5' }]];
            if (/FROM `asterisk`.`stt_settings`/.test(sql)) return [[{ api_key: 'xi' }]];
            if (/^UPDATE/.test(sql.trim())) { updates.push({ sql, params }); return [{ affectedRows: 1 }]; }
            return [[]];
        }
    };
    await withFetch({ status: 'done', metadata: { cost: 20, cost_fiat: 0.03 } }, () => refreshEvaluationCost(pool));
    assert.match(updates[0].sql, /SET cost_usd = \?, cost_credits = \?/);
    assert.deepEqual(updates[0].params, [0.03, 20, 9]);
    updates.length = 0;
    await withFetch({ status: 'processing', metadata: {} }, () => refreshEvaluationCost(pool));
    assert.match(updates[0].sql, /cost_attempts = cost_attempts \+ 1/);
});
