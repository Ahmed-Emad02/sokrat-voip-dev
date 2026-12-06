'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ejs = require('ejs');

const qualityView = path.join(__dirname, '../views/quality.ejs');
// Render the page with the sidebar include stubbed out (EJS 5 ignores the
// include argument of client-compiled templates, so use an includer).
const render = (data) => ejs.render(fs.readFileSync(qualityView, 'utf8'), data, {
    filename: qualityView,
    includer: () => ({ template: '' })
});
const ok = data => ({ ok: true, json: async () => data });
const failure = (status, error) => ({ ok: false, status, json: async () => ({ success: false, error }) });

async function workspace({ rtl = false, items = [], handlers = {} } = {}) {
    const html = render({ currentLang: rtl ? 'ar' : 'en', isRtl: rtl });
    const nodes = new Map();
    const doc = {
        getElementById(id) { return nodes.get(id); },
        querySelectorAll() { return []; },
        addEventListener() {}
    };
    function element() {
        const classes = new Set();
        let content = '';
        return {
            set innerHTML(value) { content = String(value); }, get innerHTML() { return content; },
            set textContent(value) { content = String(value); }, get textContent() { return content; },
            value: '', disabled: false,
            classList: {
                add: (...names) => names.forEach(name => classes.add(name)),
                remove: (...names) => names.forEach(name => classes.delete(name)),
                contains: name => classes.has(name),
                toggle(name, active) { if (active) classes.add(name); else classes.delete(name); }
            },
            addEventListener() {}, setAttribute() {}, querySelector() { return null; }, querySelectorAll() { return []; },
            closest() { return null; }, matches() { return false; }, contains() { return false; },
            hasChildNodes() { return Boolean(content); }, focus() { doc.activeElement = this; }
        };
    }
    const clicks = new Map();
    for (const [tag, id, attrs] of html.matchAll(/<[^>\n]*?\bid="([^"]+)"([^>]*?)>/g)) {
        const el = element();
        el.value = tag.match(/\bvalue="([^"]*)"/)?.[1] || '';
        nodes.set(id, el);
        const onclick = attrs.match(/\bonclick="([^"]+)"/)?.[1];
        if (onclick) clicks.set(id, onclick);
    }
    const select = nodes.get('setProvider');
    Object.defineProperty(select, 'selectedOptions', { get: () => [{ textContent: { openai: 'OpenAI', groq: 'Groq' }[select.value] }] });
    doc.body = element();
    doc.documentElement = { dir: rtl ? 'rtl' : 'ltr' };
    let approved = false;
    const prompts = [];
    const requests = [];
    const unexpected = [];
    const defaults = {
        '/api/ai/settings': () => ok({ settings: { provider: 'openai', model: 'saved-model', has_api_key: true } }),
        '/api/ai/profiles': () => ok({ profiles: [{ id: 3, name: 'Support', active: 1 }] }),
        '/api/ai/agents': () => ok({ agents: [] }),
        '/api/ai/review?limit=75': () => ok({ items }),
        '/api/config/stt': () => ok({ settings: { language: 'ar', has_api_key: 1, enabled: 1, prompt: 'Private keyterms' } })
    };
    const context = vm.createContext({
        document: doc, console, CSS: { escape: value => value },
        window: { confirm(message) { prompts.push(message); return approved; } },
        fetch(url, options) {
            const request = { url, method: options.method || 'GET', body: options.body && JSON.parse(options.body) };
            requests.push(request);
            const handler = handlers[url] || defaults[url];
            if (!handler) {
                unexpected.push(request);
                return failure(500, 'Unexpected fetch');
            }
            return handler(request);
        },
        setTimeout() {}, setInterval() {}, clearInterval() {}
    });
    const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].at(-1)[1];
    const run = source => vm.runInContext(source, context);
    run(script);
    await new Promise(resolve => setImmediate(resolve));
    return {
        run, node: id => doc.getElementById(id), prompts, requests, unexpected,
        click: id => run(clicks.get(id)), approve: () => { approved = true; }
    };
}

test('samples never auto-run or send requests after declining consent', async () => {
    const page = await workspace();
    await page.click('scoreSampleButton');
    await page.click('speechSampleButton');
    assert.deepEqual(page.requests.filter(request => request.method !== 'GET'), []);
    assert.match(page.prompts[0], /fictional conversation.*built-in scoring rubric.*OpenAI.*No customer data.*usage.*charge/);
    assert.match(page.prompts[1], /synthetic speech recording.*ElevenLabs Scribe v3.*No customer data.*usage.*charge/);
});

test('scoring uses unsaved connection settings and displays the rubric result without allowing a duplicate request', async () => {
    let respond;
    const page = await workspace({ handlers: {
        '/api/ai/settings/sample': () => new Promise(resolve => { respond = resolve; })
    } });
    page.approve();
    page.node('setProvider').value = 'groq';
    page.node('setApiUrl').value = 'https://scoring.example/v1';
    page.node('setModel').value = 'draft-model';
    page.node('setApiKey').value = 'synthetic-draft-key';
    const pending = page.click('scoreSampleButton');
    assert.equal(page.node('scoreSampleButton').disabled, true);
    assert.equal(page.node('saveProviderButton').disabled, true);
    assert.match(page.node('scoreSampleResult').textContent, /Running sample/);
    await page.click('scoreSampleButton');
    assert.equal(page.prompts.length, 1);
    assert.match(page.prompts[0], /Groq/);
    assert.deepEqual(page.requests.filter(request => request.method !== 'GET'), [{
        url: '/api/ai/settings/sample', method: 'POST',
        body: { provider: 'groq', api_url: 'https://scoring.example/v1', model: 'draft-model', api_key: 'synthetic-draft-key' }
    }]);
    respond(ok({ success: true, latencyMs: 35, result: {
        overall_score: 64, passed: false, summary: 'Needs <coaching>',
        criteria: [{ key: 'closing', label: 'Closing', score: 2, comment: 'Skipped next steps', evidence: [{ quote: 'Bye' }] }]
    } }));
    await pending;
    const result = page.node('scoreSampleResult').innerHTML;
    for (const text of ['64 / 100', 'FAIL', 'Needs &lt;coaching&gt;', 'Closing', 'Skipped next steps', 'Bye']) assert.ok(result.includes(text));
    assert.doesNotMatch(result, /synthetic-draft-key|<coaching>/);
    assert.equal(page.node('scoreSampleButton').disabled, false);
    assert.equal(page.node('saveProviderButton').disabled, false);
    assert.deepEqual(page.unexpected, []);
});

test('Arabic speech test can retry after failure and displays only recognized synthetic speech', async () => {
    let attempts = 0;
    const page = await workspace({ rtl: true, handlers: {
        '/api/config/stt/test-connection': () => ++attempts === 1
            ? failure(503, 'Upstream detail containing a fake key')
            : ok({ success: true, latencyMs: 42, sampleResult: 'Hello <sample>' })
    } });
    page.approve();
    await page.click('speechSampleButton');
    assert.match(page.node('speechSampleResult').textContent, /تعذّر إكمال الاختبار/);
    assert.doesNotMatch(page.node('speechSampleResult').textContent, /fake key/);
    assert.equal(page.node('speechSampleButton').disabled, false);
    await page.click('speechSampleButton');
    assert.equal(attempts, 2);
    assert.match(page.prompts[0], /كلام اصطناعي.*ElevenLabs Scribe v3.*بيانات للعملاء.*رسوماً/);
    const payload = page.requests.find(request => request.url.endsWith('/test-connection')).body;
    assert.equal(payload.prompt, '');
    assert.equal(payload.api_key, '');
    assert.match(page.node('speechSampleResult').innerHTML, /النص المستخرج من العينة.*Hello &lt;sample&gt;/s);
});

test('review filters preserve distinct transcription and evaluation states and prefill the selected voicemail', async () => {
    const page = await workspace({ items: [
        { kind: 'call', uniqueid: 'synthetic-call', src: '110', dst: '120', status: 'failed' },
        { kind: 'voicemail', transcription_id: 8, mailbox: '205', msg_file: 'msg0002.wav', status: 'completed', transcript: 'Fictional billing question' }
    ], handlers: { '/api/ai/evaluations/run': () => ok({ job: { id: 4, status: 'pending' } }) } });
    const list = page.node('reviewList');
    assert.match(list.innerHTML, /Failed.*Retry.*Requires a completed transcript/s);
    assert.match(list.innerHTML, /Ready.*Fictional billing question.*Not scored yet/s);
    page.run("setReviewFilter('voicemail')");
    assert.doesNotMatch(list.innerHTML, /synthetic-call/);
    page.node('reviewSearch').value = 'no match';
    page.run('onReviewSearch()');
    assert.match(list.innerHTML, /No recordings match these filters/);
    assert.doesNotMatch(list.innerHTML, /Not scored yet/);
    page.run('clearReviewFilters()');
    assert.match(list.innerHTML, /Fictional billing question/);
    page.run("selectReviewItem('voicemail:8')");
    assert.match(page.node('reviewInspector').innerHTML, /Transcription.*Fictional billing question.*Quality evaluation.*Evaluate this transcript/s);
    page.run('openSelectedRunModal()');
    page.node('runProfile').value = '3';
    await page.click('runButton');
    assert.deepEqual(page.requests.filter(request => request.url.endsWith('/evaluations/run')).map(request => request.body), [
        { target_type: 'voicemail', mailbox: '205', msg_file: 'msg0002.wav', profile_id: 3 }
    ]);
});
