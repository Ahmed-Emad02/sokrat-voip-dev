'use strict';

/**
 * ElevenLabs cost model for Call Quality.
 *
 * Prices are ElevenLabs list prices in USD (checked December 2026):
 *   - Scribe v3 batch transcription: $0.20 per audio hour, billed per second;
 *     keyterm prompting adds $0.05 per hour.
 *   - Agents text-only conversations: $0.01 per text message, plus the
 *     language model's tokens at ElevenLabs' published rates.
 * Evaluations record their real cost from ElevenLabs once the conversation is
 * billed; these formulas are only used for projections and for evaluations
 * whose cost has not been reported yet.
 */

const PRICING = {
    checked: '2026-12',
    currency: 'USD',
    scribe_per_hour: 0.20,
    keyterms_per_hour: 0.05,
    agent_text_message: 0.01,
    // Per evaluation: our request and the agent's reply.
    messages_per_evaluation: 2,
    // USD per 1M tokens, from ElevenLabs' LLM price table.
    llm: {
        'claude-sonnet-4-5': { input: 3.30, output: 16.50 },
        'gpt-6.2-sol': { input: 2.00, output: 10.00 },
        'claude-opus-5-5': { input: 4.40, output: 22.00 },
        'claude-haiku-5-5': { input: 0.11, output: 0.55 },
        'glm-52': { input: 1.50, output: 30.00 },
        'deepseek-v41-flash': { input: 0.55, output: 15.00 }
    },
    // Token estimates: instructions, rubric and script, plus Egyptian Arabic
    // speech at about 4.5 tokens per second of call; a full JSON report with
    // comments and mistakes is about 1,800 tokens.
    prompt_base_tokens: 2000,
    transcript_tokens_per_second: 4.5,
    output_tokens: 1800
};

const round = (value, digits = 4) => Math.round(value * 10 ** digits) / 10 ** digits;

function transcriptionCost(seconds, { keyterms = false } = {}) {
    const hours = Math.max(0, Number(seconds) || 0) / 3600;
    return round(hours * (PRICING.scribe_per_hour + (keyterms ? PRICING.keyterms_per_hour : 0)), 6);
}

function evaluationEstimate(model, callSeconds) {
    const price = PRICING.llm[model] || PRICING.llm['claude-sonnet-4-5'];
    const inputTokens = PRICING.prompt_base_tokens + Math.max(0, Number(callSeconds) || 0) * PRICING.transcript_tokens_per_second;
    const llm = (inputTokens * price.input + PRICING.output_tokens * price.output) / 1e6;
    return round(llm + PRICING.messages_per_evaluation * PRICING.agent_text_message, 6);
}

/**
 * Monthly projection.
 * @param {object} o
 * @param {number} o.callsPerMonth      recorded, answered calls per month
 * @param {number} o.avgCallSeconds     average talk time of those calls
 * @param {number} o.transcribePercent  share of calls transcribed (0–100)
 * @param {number} o.evaluatePercent    share of transcribed calls evaluated (0–100)
 * @param {string} o.model              evaluation model id
 * @param {boolean} [o.keyterms]        keyterm prompting enabled
 * @param {number|null} [o.measuredEvaluationCost] average real cost per
 *        evaluation on this server; preferred over the estimate when known
 */
function project(o) {
    const calls = Math.max(0, Number(o.callsPerMonth) || 0);
    const avg = Math.max(0, Number(o.avgCallSeconds) || 0);
    const transcribed = calls * Math.min(100, Math.max(0, Number(o.transcribePercent) || 0)) / 100;
    const evaluated = transcribed * Math.min(100, Math.max(0, Number(o.evaluatePercent) || 0)) / 100;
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
