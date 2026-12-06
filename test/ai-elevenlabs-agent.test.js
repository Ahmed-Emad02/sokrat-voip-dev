'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const agentModule = require('../lib/ai/elevenlabs-agent');
const { callLlm } = require('../lib/ai/llm');
const { validateEvaluation, buildPrompt } = require('../lib/ai/evaluation');

// Fake ElevenLabs: REST via fetch, conversation via WebSocket.
function installFakes({ agents = [], createStatus = 200, reply = '{"ok":true}', streamOnly = false } = {}) {
    const calls = [];
    const sent = [];
    const realFetch = global.fetch;
    const RealWebSocket = global.WebSocket;
    global.fetch = async (url, init = {}) => {
        calls.push({ url: String(url), method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
        const u = new URL(url);
        const json = (status, body) => ({ ok: status < 400, status, json: async () => body });
        if (u.pathname === '/v1/convai/agents' && init.method === 'GET') return json(200, { agents });
        if (u.pathname === '/v1/convai/agents/create') return createStatus === 200 ? json(200, { agent_id: 'agent_new' }) : json(createStatus, { detail: 'secret echo' });
        if (u.pathname === '/v1/convai/conversation/get-signed-url') return json(200, { signed_url: 'wss://api.elevenlabs.io/v1/convai/conversation?conversation_signature=x' });
        return json(404, {});
    };
    global.WebSocket = class {
        constructor(url) {
            this.url = url;
            this.handlers = {};
            setTimeout(() => this.emit('open'), 0);
        }
        addEventListener(type, fn) { (this.handlers[type] ||= []).push(fn); }
        emit(type, data) { for (const fn of this.handlers[type] || []) fn(data === undefined ? {} : { data: JSON.stringify(data) }); }
        send(raw) {
            const msg = JSON.parse(raw);
            sent.push(msg);
            if (msg.type === 'conversation_initiation_client_data') {
                setTimeout(() => {
                    this.emit('message', { type: 'ping', ping_event: { event_id: 7, ping_ms: 1 } });
                    this.emit('message', { type: 'conversation_initiation_metadata', conversation_initiation_metadata_event: {} });
                }, 0);
            }
            if (msg.type === 'user_message') {
                setTimeout(() => {
                    const half = Math.ceil(reply.length / 2);
                    this.emit('message', { type: 'agent_chat_response_part', text_response_part: { type: 'delta', text: reply.slice(0, half) } });
                    this.emit('message', { type: 'agent_chat_response_part', text_response_part: { type: 'delta', text: reply.slice(half) } });
                    this.emit('message', { type: 'agent_response', agent_response_event: { agent_response: streamOnly ? '' : reply } });
                }, 0);
            }
        }
        close() { this.closed = true; }
    };
    return {
        calls,
        sent,
        restore() { global.fetch = realFetch; global.WebSocket = RealWebSocket; agentModule._test.agentCache.clear(); }
    };
}

test('ElevenLabs scoring creates a text-only evaluator agent once and returns the reply', async () => {
    const fakes = installFakes();
    try {
        const settings = { provider: 'elevenlabs', api_key: 'xi-test-key', model: 'claude-sonnet-4-5' };
        const text = await callLlm(settings, 'SYSTEM', 'USER');
        assert.equal(text, '{"ok":true}');
        const create = fakes.calls.find(c => c.url.endsWith('/v1/convai/agents/create'));
        assert.equal(create.headers['xi-api-key'], 'xi-test-key');
        assert.equal(create.body.conversation_config.conversation.text_only, true, 'no audio pricing');
        assert.equal(create.body.conversation_config.agent.first_message, '', 'agent waits for the message');
        assert.equal(create.body.conversation_config.agent.prompt.llm, 'claude-sonnet-4-5');
        assert.deepEqual(fakes.sent.find(m => m.type === 'pong'), { type: 'pong', event_id: 7 }, 'pings are answered');
        assert.equal(fakes.sent.find(m => m.type === 'user_message').text, 'SYSTEM\n\nUSER');

        await callLlm(settings, 'SYSTEM', 'AGAIN');
        assert.equal(fakes.calls.filter(c => c.url.endsWith('/agents/create')).length, 1, 'the agent is reused');
    } finally {
        fakes.restore();
    }
});

test('an existing evaluator agent for the model is reused instead of creating another', async () => {
    const fakes = installFakes({ agents: [{ agent_id: 'agent_old', name: 'Sokrat Call Quality Evaluator (glm-52)' }] });
    try {
        await callLlm({ provider: 'elevenlabs', api_key: 'k', model: 'glm-52' }, 'S', 'U');
        assert.equal(fakes.calls.some(c => c.url.endsWith('/agents/create')), false);
        assert.ok(fakes.calls.some(c => c.url.includes('agent_id=agent_old')));
    } finally {
        fakes.restore();
    }
});

test('streamed reply parts are used when the final event has no text', async () => {
    const fakes = installFakes({ reply: '{"overall_score":80}', streamOnly: true });
    try {
        assert.equal(await callLlm({ provider: 'elevenlabs', api_key: 'k', model: 'glm-52' }, 'S', 'U'), '{"overall_score":80}');
    } finally {
        fakes.restore();
    }
});

test('a rejected model gives a clear message and never the provider body', async () => {
    const fakes = installFakes({ createStatus: 422 });
    try {
        await assert.rejects(
            callLlm({ provider: 'elevenlabs', api_key: 'k', model: 'not-a-model' }, 'S', 'U'),
            err => /did not accept the evaluation model "not-a-model"/.test(err.message) && !/secret echo/.test(err.message)
        );
    } finally {
        fakes.restore();
    }
});

test('evaluations list agent mistakes with the better line, flagging paraphrased quotes', () => {
    const profile = { rubric: [{ key: 'closing', label: 'Closing', weight: 1 }] };
    const transcript = 'Agent: Anything else? Fine, bye.\nCustomer: OK, bye.';
    const prompt = buildPrompt(profile, transcript, [], {});
    assert.match(prompt.userPrompt, /"should_have_said"/);
    assert.match(prompt.userPrompt, /CALL CONTEXT AND SCRIPT/);
    assert.match(prompt.userPrompt, /QUALITY STANDARD/);
    const evaluation = validateEvaluation({
        criteria: [{ key: 'closing', score: 2, evidence: [], comment: 'Rushed.' }],
        mistakes: [
            { quote: 'Anything else? Fine, bye.', criterion: 'closing', issue: 'Ended without waiting.', should_have_said: 'هل في أي حاجة تانية أقدر أساعد حضرتك فيها؟' },
            { quote: 'Goodbye forever', criterion: 'nope', issue: 'Invented.', should_have_said: 'x' },
            { issue: '', should_have_said: '' }
        ]
    }, prompt, profile, transcript);
    assert.equal(evaluation.mistakes.length, 2, 'empty entries are dropped');
    assert.equal(evaluation.mistakes[0].quote_verified, true);
    assert.equal(evaluation.mistakes[0].criterion, 'closing');
    assert.equal(evaluation.mistakes[0].should_have_said, 'هل في أي حاجة تانية أقدر أساعد حضرتك فيها؟');
    assert.equal(evaluation.mistakes[1].quote_verified, false, 'quotes not in the transcript are marked');
    assert.equal(evaluation.mistakes[1].criterion, null, 'unknown rubric keys are cleared');
});
