'use strict';

/**
 * ElevenLabs cost model for Call Quality.
 *
 * USD, checked December 2026 against ElevenLabs' price pages and a real
 * billed evaluation (GET /v1/convai/conversations/{id} → metadata.charging):
 *   - Scribe v3 batch transcription: $0.20 per audio hour on every plan,
 *     billed per second with no minimum; keyterm prompting adds $0.05/hour.
 *   - Evaluation (text-only agent): one billed text message ($0.003 as
 *     charged; the list price for API messages is $0.01) plus the model's
 *     tokens at ElevenLabs' LLM rates. Each evaluation is a new conversation,
 *     so the prompt is billed at the cache-write rate, not the input rate.
 * Every real conversation records its billed cost; these formulas only fill
 * in projections and conversations ElevenLabs has not reported yet.
 */

const PRICING = {
    checked: '2026-12',
    currency: 'USD',
    scribe_per_hour: 0.20,
    keyterms_per_hour: 0.05,
    agent_text_message: 0.003,
    agent_text_message_list: 0.01,
    // ElevenLabs bills one text message per evaluation conversation.
    messages_per_evaluation: 1,
    // USD per 1M tokens (ElevenLabs LLM price table). cache_write is what a
    // fresh evaluation prompt is billed at.
    llm: {
        'claude-sonnet-4-5': { input: 3.30, cache_write: 4.13, output: 16.50 },
        'gpt-6.2-sol': { input: 2.00, cache_write: 2.50, output: 10.00 },
        'claude-opus-5-5': { input: 4.40, cache_write: 5.50, output: 22.00 },
        'claude-haiku-5-5': { input: 0.11, cache_write: 0.14, output: 0.55 },
        'glm-52': { input: 1.50, cache_write: 1.50, output: 30.00 },
        'deepseek-v41-flash': { input: 0.55, cache_write: 0.55, output: 15.00 }
    },
    // Token estimates, fitted to a billed 37 s Egyptian Arabic call (1,977
    // prompt tokens, 2,512 output tokens): instructions, rubric and script
    // plus about 5 tokens per second of speech; a full JSON report with
    // comments and mistakes is about 2,500 tokens.
    prompt_base_tokens: 1800,
    transcript_tokens_per_second: 5,
    output_tokens: 2500
};

const round = (value, digits = 4) => Math.round(value * 10 ** digits) / 10 ** digits;

function transcriptionCost(seconds, { keyterms = false } = {}) {
    const hours = Math.max(0, Number(seconds) || 0) / 3600;
    return round(hours * (PRICING.scribe_per_hour + (keyterms ? PRICING.keyterms_per_hour : 0)), 6);
}

function evaluationEstimate(model, callSeconds) {
    const price = PRICING.llm[model] || PRICING.llm['claude-sonnet-4-5'];
    const inputTokens = PRICING.prompt_base_tokens + Math.max(0, Number(callSeconds) || 0) * PRICING.transcript_tokens_per_second;
    const llm = (inputTokens * (price.cache_write ?? price.input) + PRICING.output_tokens * price.output) / 1e6;
    return round(llm + PRICING.messages_per_evaluation * PRICING.agent_text_message, 6);
}

/**
 * Monthly projection.
 * @param {object} o
 * @param {number} o.callsPerMonth      recorded, answered calls per month
 * @param {number} o.avgCallSeconds     average talk time of those calls
 * @param {number} o.transcribePercent  share of calls transcribed (0–100)
 * @param {number} o.evaluatePercent    share of transcribed calls evaluated (0–100)
 * @param {number} [o.evaluationsPerCall] evaluations per evaluated call (one
 *        per matching scoring profile; default 1)
 * @param {string} o.model              evaluation model id
 * @param {boolean} [o.keyterms]        keyterm prompting enabled
 * @param {number|null} [o.measuredEvaluationCost] average real cost per
 *        evaluation on this server; preferred over the estimate when known
 */
function project(o) {
    const calls = Math.max(0, Number(o.callsPerMonth) || 0);
    const avg = Math.max(0, Number(o.avgCallSeconds) || 0);
    const transcribed = calls * Math.min(100, Math.max(0, Number(o.transcribePercent) || 0)) / 100;
    const perCall = Number.isFinite(Number(o.evaluationsPerCall)) ? Math.max(0, Number(o.evaluationsPerCall)) : 1;
    const evaluated = transcribed * Math.min(100, Math.max(0, Number(o.evaluatePercent) || 0)) / 100 * perCall;
    const perTranscription = transcriptionCost(avg, { keyterms: o.keyterms });
    const measured = Number(o.measuredEvaluationCost);
    const perEvaluation = Number.isFinite(measured) && measured > 0 ? measured : evaluationEstimate(o.model, avg);
    const transcriptionUsd = transcribed * perTranscription;
    const evaluationUsd = evaluated * perEvaluation;
    const total = transcriptionUsd + evaluationUsd;
    return {
        transcribed_calls: Math.round(transcribed),
        evaluated_calls: Math.round(evaluated),
        audio_hours: round(transcribed * avg / 3600, 1),
        per_transcription_usd: perTranscription,
        per_evaluation_usd: perEvaluation,
        evaluation_cost_source: Number.isFinite(measured) && measured > 0 ? 'measured' : 'estimate',
        transcription_usd: round(transcriptionUsd, 2),
        evaluation_usd: round(evaluationUsd, 2),
        total_usd: round(total, 2),
        per_call_usd: calls ? round(total / calls, 4) : 0
    };
}

module.exports = { PRICING, transcriptionCost, evaluationEstimate, project };
