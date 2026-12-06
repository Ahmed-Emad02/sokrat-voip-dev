'use strict';

const { evaluateTranscript } = require('./evaluation');

const STANDARD_URLS = new Map([
    ['openai', 'https://api.openai.com/v1'],
    ['groq', 'https://api.groq.com/openai/v1'],
    ['openrouter', 'https://openrouter.ai/api/v1'],
    ['anthropic', 'https://api.anthropic.com/v1/messages'],
    ['gemini', 'https://generativelanguage.googleapis.com/v1beta'],
    ['google', 'https://generativelanguage.googleapis.com/v1beta'],
    ['elevenlabs', 'https://api.elevenlabs.io']
]);
const OPENCODE_ENDPOINTS = new Set([
    'https://opencode.ai/inference/openai/v1/chat/completions',
    'https://opencode.ai/inference/go/openai/v1/chat/completions'
]);

const PROFILE = {
    context_text: 'Fictional customer support call about delivery of a desk lamp.',
    language: 'en',
    thresholds: { pass_score: 75 },
    rubric: [
        { key: 'greeting', label: 'Greeting', description: 'Did the agent greet the customer and offer help?', weight: 20 },
        { key: 'understanding', label: 'Understanding', description: 'Did the agent identify what the customer needed?', weight: 30 },
        { key: 'resolution', label: 'Resolution', description: 'Did the agent provide a clear answer and confirm it addressed the question?', weight: 50 }
    ]
};
const TRANSCRIPT = [
    'Agent: Thanks for calling Example Home. How can I help?',
    'Customer: I ordered a desk lamp. Do you know when it will arrive?',
    'Agent: Let me check the delivery estimate for your desk lamp.',
    'Agent: It is due tomorrow afternoon. Anything else? Fine, bye.',
    'Customer: Oh. OK, bye.'
].join('\n');

function standardSampleUrl(provider) {
    return STANDARD_URLS.get(provider) || '';
}

function canonicalSampleUrl(provider, value) {
    const raw = String(value || '').trim() || standardSampleUrl(provider);
    if (!raw || !/^https:\/\//i.test(raw) || /[?#\\\s]/.test(raw)) return null;
    let url;
    try { url = new URL(raw); } catch (_) { return null; }
    if (url.username || url.password) return null;
    const base = url.href.replace(/\/+$/, '');
    if (['anthropic', 'gemini', 'google', 'elevenlabs'].includes(provider)) return base;
    return base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
}

function allowedSampleUrl(provider, target, savedProvider, savedTarget) {
    if (!target) return false;
    if (target === canonicalSampleUrl(provider, '')) return true;
    if ((provider === 'openai' || provider === 'custom') && OPENCODE_ENDPOINTS.has(target)) return true;
    return provider === savedProvider && target === savedTarget;
}

async function scoreSample(llmSettings) {
    const { evaluation } = await evaluateTranscript({
        profile: PROFILE,
        transcript: TRANSCRIPT,
        metadata: { synthetic: true },
        llmSettings
    });
    const { overall_score, pass: passed, summary, criteria, mistakes = [] } = evaluation;
    // The provider response is untrusted, even on success; never relay an echoed key.
    const redact = value => value.replaceAll(llmSettings.api_key, '[redacted]');
    return {
        overall_score,
        passed,
        summary: redact(summary),
        criteria: criteria.map(criterion => ({
            ...criterion,
            comment: redact(criterion.comment),
            evidence: criterion.evidence.map(item => ({ ...item, quote: redact(item.quote), speaker: redact(item.speaker) }))
        })),
        mistakes: mistakes.map(item => ({
            ...item,
            quote: redact(item.quote),
            issue: redact(item.issue),
            should_have_said: redact(item.should_have_said)
        }))
    };
}

module.exports = { standardSampleUrl, canonicalSampleUrl, allowedSampleUrl, scoreSample };
