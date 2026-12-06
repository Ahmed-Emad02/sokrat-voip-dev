const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execSync } = require('child_process');
const ejs = require('ejs');

test('scripts/stt-worker.js and scripts/enqueue-stt.js exist and export required Cloud AI helpers', () => {
    assert.ok(fs.existsSync(path.join(__dirname, '../scripts/stt-worker.js')), 'scripts/stt-worker.js must exist');
    assert.ok(fs.existsSync(path.join(__dirname, '../scripts/enqueue-stt.js')), 'scripts/enqueue-stt.js must exist');

    const worker = require('../scripts/stt-worker');
    assert.equal(typeof worker.resolveCallAudioPath, 'function', 'resolveCallAudioPath must be exported');
    assert.equal(typeof worker.resolveVoicemailAudioPath, 'function', 'resolveVoicemailAudioPath must be exported');
    assert.equal(typeof worker.prepareAudioForUpload, 'function', 'prepareAudioForUpload must be exported');
    assert.equal(typeof worker.transcribeWithCloudAi, 'function', 'transcribeWithCloudAi must be exported');
    assert.equal(typeof worker.transcribeWithElevenLabs, 'function', 'transcribeWithElevenLabs must be exported');
    assert.equal(typeof worker.testCloudSttConnection, 'function', 'testCloudSttConnection must be exported');

    const enqueue = require('../scripts/enqueue-stt');
    assert.equal(typeof enqueue.enqueueCall, 'function', 'enqueueCall must be exported');
    assert.equal(typeof enqueue.enqueueVoicemail, 'function', 'enqueueVoicemail must be exported');
    assert.equal(typeof enqueue.scanAndEnqueueUntranscribed, 'function', 'scanAndEnqueueUntranscribed must be exported');
});

test('systemd service unit /etc/systemd/system/sokrat-stt.service exists with low CPU priority', () => {
    assert.ok(fs.existsSync('/etc/systemd/system/sokrat-stt.service'), 'sokrat-stt.service unit must exist');
    const unitContent = fs.readFileSync('/etc/systemd/system/sokrat-stt.service', 'utf8');
    assert.ok(unitContent.includes('Nice=19') || unitContent.includes('Nice=15'), 'Service must run with low CPU priority');
    assert.ok(unitContent.includes('CPUQuota=25%') || unitContent.includes('CPUShares=256'), 'Service must restrict CPU');
    assert.ok(unitContent.includes('scripts/stt-worker.js'), 'Service must execute scripts/stt-worker.js');
});

test('server.js defines all required STT REST API routes and CDR/Voicemail integrations', () => {
    const serverJs = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
    assert.ok(serverJs.includes("app.get('/api/transcripts/call/:uniqueid'"), 'GET /api/transcripts/call/:uniqueid route must exist');
    assert.ok(serverJs.includes("app.post('/api/transcripts/call/:uniqueid/transcribe'"), 'POST /api/transcripts/call/:uniqueid/transcribe route must exist');
    assert.ok(serverJs.includes("app.get('/api/transcripts/voicemail/:mailbox/:file'"), 'GET /api/transcripts/voicemail route must exist');
    assert.ok(serverJs.includes("app.post('/api/transcripts/voicemail/:mailbox/:file/transcribe'"), 'POST /api/transcripts/voicemail route must exist');
    assert.ok(serverJs.includes("app.get('/api/config/stt'"), 'GET /api/config/stt route must exist');
    assert.ok(serverJs.includes("app.put('/api/config/stt'"), 'PUT /api/config/stt route must exist');
    assert.ok(serverJs.includes("app.post('/api/config/stt/test-connection'"), 'POST /api/config/stt/test-connection route must exist');
    assert.ok(serverJs.includes("app.post('/api/transcripts/scan'"), 'POST /api/transcripts/scan route must exist');
    assert.ok(serverJs.includes('cdr_transcriptions'), 'server.js must query cdr_transcriptions table');
    assert.ok(serverJs.includes('voicemail_transcriptions'), 'server.js must query voicemail_transcriptions table');
    assert.ok(serverJs.includes('searchTranscript'), 'server.js must support searchTranscript parameter');
});

test('views/cdr.ejs renders cleanly without STT buttons or filter', async () => {
    const cdrEjsPath = path.join(__dirname, '../views/cdr.ejs');
    const moment = require('moment');

    const html = await ejs.renderFile(cdrEjsPath, {
        currentPage: '/cdr',
        currentLang: 'en',
        isRtl: false,
        isSuper: true,
        user: { username: 'admin', isRoot: true },
        t: {
            title: 'Call', subtitle: 'History',
            startTime: 'Start Time', endTime: 'End Time', roster: 'Roster',
            allExt: 'All Extensions', status: 'Status', allDisp: 'All Dispositions',
            direction: 'Direction', allDir: 'All Directions', dirOut: 'Outbound',
            dirIn: 'Inbound', dirInternal: 'Internal', scope: 'Scope', allScope: 'All Scope',
            scopeInternal: 'Internal', scopeExternal: 'External', src: 'Source',
            dst: 'Destination', did: 'DID', uid: 'Unique ID', btn: 'Apply Filters',
            pagShowing: 'Showing', pagOf: 'of', pagResults: 'results', pagPrev: 'Prev',
            pagNext: 'Next', noAudio: 'No Audio', download: 'Download', deleteBtn: 'Delete',
            footerLeft: 'Total', footerRight: 'Records'
        },
        filters: {
            startDate: '2026-08-30 00:00:00',
            endDate: '2026-08-30 23:59:59',
            targetExtension: 'ALL',
            statusFilter: 'ALL',
            searchSrc: '',
            searchDst: '',
            searchDid: '',
            searchUniqueId: '',
            directionFilter: 'ALL',
            callScopeFilter: 'ALL',
            page: 1,
            perPage: 25
        },
        pagination: { total: 1, totalPages: 1, page: 1, perPage: 25 },
        calls: [
            {
                calldate: new Date(),
                src: '101',
                dst: '01011719380',
                dcontext: 'from-internal',
                lastdata: '',
                duration: 45,
                billsec: 40,
                disposition: 'ANSWERED',
                uniqueid: '1725000000.1',
                recordingfile: '/var/spool/asterisk/monitor/2026/08/30/call-101.wav',
                channel: 'PJSIP/101-00000001',
                dstchannel: 'Dongle/dongle1/01011719380',
                did: '',
                src_name: 'Ahmed',
                direction: 'OUTBOUND',
                call_scope: 'EXTERNAL'
            }
        ],
        roster: [{ extension: '101', name: 'Ahmed' }],
        moment
    });

    assert.equal(html.includes('id="cdrSearchTranscript"'), false, 'cdr.ejs must NOT render searchTranscript input');
    assert.equal(html.includes('id="transcriptModal"'), false, 'cdr.ejs must NOT render transcriptModal');
    assert.equal(html.includes('showTranscriptModal'), false, 'cdr.ejs must NOT wire showTranscriptModal handler');
    assert.equal(html.includes('transcribeCallNow'), false, 'cdr.ejs must NOT wire transcribeCallNow handler');

    const scriptMatches = html.match(/<script[\s\S]*?>([\s\S]*?)<\/script>/gi) || [];
    for (const s of scriptMatches) {
        const code = s.replace(/<script[\s\S]*?>/i, '').replace(/<\/script>/i, '');
        assert.doesNotThrow(() => {
            new Function(code);
        }, 'Client script in cdr.ejs must have valid JS syntax');
    }
});
test('views/voicemails.ejs renders cleanly without STT buttons or transcript filter', async () => {
    const vmEjsPath = path.join(__dirname, '../views/voicemails.ejs');
    const moment = require('moment');

    const html = await ejs.renderFile(vmEjsPath, {
        currentPage: '/voicemails',
        currentLang: 'en',
        isRtl: false,
        user: { username: 'admin', isRoot: true },
        t: {
            title: 'Voice', subtitle: 'Mails',
            storageSettingsBtn: 'Storage', exportCsv: 'Export CSV',
            thMailbox: 'Mailbox', thCallerid: 'Caller ID', thDuration: 'Duration',
            thFile: 'File', thRec: 'Recording', thDate: 'Date',
            searchMailbox: 'All Mailboxes', startTime: 'Start Time', endTime: 'End Time',
            btn: 'Apply', clearBtn: 'Clear', noData: 'No Voicemails',
            download: 'Download', noAudio: 'No Audio', footerLeft: 'Total',
            footerRight: 'Messages', pagShowing: 'Showing', pagOf: 'of',
            pagResults: 'results', pagPrev: 'Prev', pagNext: 'Next'
        },
        filters: {
            searchCallerid: '',
            searchMailbox: '',
            startDate: '',
            endDate: '',
            page: 1,
            perPage: 25
        },
        pagination: { total: 1, totalPages: 1, page: 1, perPage: 25 },
        messages: [
            {
                id: 1,
                mailbox: '101',
                callerid: '01011719380',
                origtime: Date.now(),
                duration: 25,
                wavFile: 'msg0001.wav',
                txtFile: 'msg0001.txt',
                transcript: 'Please call me back as soon as possible.',
                stt_status: 'completed'
            }
        ],
        mailboxes: ['101', '102'],
        moment
    });

    assert.equal(html.includes('id="vmSearchTranscript"'), false, 'voicemails.ejs must not render vmSearchTranscript input');
    assert.equal(html.includes('id="vmTranscriptModal"'), false, 'voicemails.ejs must not render vmTranscriptModal');
    assert.equal(html.includes('showVmTranscriptModal'), false, 'voicemails.ejs must not wire showVmTranscriptModal handler');
    assert.equal(html.includes('transcribeVoicemailNow'), false, 'voicemails.ejs must not wire transcribeVoicemailNow handler');
    const scriptMatches = html.match(/<script[\s\S]*?>([\s\S]*?)<\/script>/gi) || [];
    for (const s of scriptMatches) {
        const code = s.replace(/<script[\s\S]*?>/i, '').replace(/<\/script>/i, '');
        assert.doesNotThrow(() => {
            new Function(code);
        }, 'Client script in voicemails.ejs must have valid JS syntax');
    }
});

test('speech-to-text settings live only in Call Quality; Configuration and the sidebar carry none', async () => {
    const configEjsPath = path.join(__dirname, '../views/config.ejs');
    const html = await ejs.renderFile(configEjsPath, {
        currentPage: '/config',
        currentLang: 'en',
        isRtl: false,
        isSuperAdmin: true,
        isRoot: true,
        user: { username: 'admin', isRoot: true },
        currentUser: { username: 'admin', isRoot: true },
        allowedTabs: ['extensions'],
        isTabAllowed: () => true
    });
    // The old Configuration STT tab and the sidebar STT popup are gone.
    for (const id of ['sttApiKeyModal', 'sidebarSttSettingsForm', 'sttOverviewStatusBadge', 'sttProvider', 'sttApiKey']) {
        assert.equal(html.includes(`id="${id}"`), false, `${id} must not be rendered outside Call Quality`);
    }
    assert.equal(html.includes('openSttApiKeyModal'), false, 'no sidebar entry opens an STT popup');

    // Concatenated script blocks still parse without duplicate identifiers.
    const scriptRegex = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
    let combined = '';
    let m;
    while ((m = scriptRegex.exec(html)) !== null) {
        combined += '\n;\n' + m[1];
    }
    assert.doesNotThrow(() => {
        new Function(combined);
    }, 'Combined client scripts in rendered config.ejs must parse without duplicate identifier SyntaxErrors');

    // Call Quality → Settings is the single place for transcription settings.
    const quality = fs.readFileSync(path.join(__dirname, '../views/quality.ejs'), 'utf8');
    for (const id of ['sttProviderCard', 'qpSttApiKey', 'qpSttLanguage', 'qpSttPrompt', 'qpSttCalls', 'qpSttVoicemails', 'qpSttMinDuration', 'qpSttEnabled']) {
        assert.ok(quality.includes(`id="${id}"`), `Call Quality must render ${id}`);
    }
});

test('views/sidebar.ejs no longer carries an STT settings button or popup (Call Quality owns them)', async () => {
    const sidebarEjsPath = path.join(__dirname, '../views/sidebar.ejs');
    const html = await ejs.renderFile(sidebarEjsPath, {
        currentLang: 'en',
        isRtl: false,
        isSuperAdmin: true,
        isRootUser: true,
        currentUser: 'admin',
        allowedTabs: ['dashboard', 'cdr', 'voicemails', 'config']
    });

    assert.equal(html.includes('openSttApiKeyModal()'), false, 'no STT button in the settings menu');
    assert.equal(html.includes('id="sttApiKeyModal"'), false, 'no STT popup in the sidebar');
    assert.equal(html.includes('id="sttApiKey"'), false, 'no STT key field in the sidebar');
    assert.equal(html.includes('testSttApiConnection()'), false, 'no STT test handler in the sidebar');
});

test('transcribeWithCloudAi validates API key presence and rejects empty key', async () => {
    const { transcribeWithCloudAi } = require('../scripts/stt-worker');
    await assert.rejects(async () => {
        await transcribeWithCloudAi('/tmp/dummy.mp3', { apiKey: '' });
    }, /API key is not configured/);
});

test('ElevenLabs Scribe v3 is the only accepted STT provider and sends the batch contract', async () => {
    const worker = require('../scripts/stt-worker');
    const tmp = path.join(os.tmpdir(), `elevenlabs-stt-test-${process.pid}-${Date.now()}.wav`);
    fs.writeFileSync(tmp, Buffer.from('RIFF0000WAVEfmt '));
    const originalFetch = global.fetch;
    let captured = null;
    global.fetch = async (url, options) => {
        captured = { url: String(url), options };
        return {
            ok: true,
            json: async () => ({
                text: 'إزيك يا فندم',
                language_code: 'ar',
                audio_duration_secs: 1.2,
                words: [
                    { type: 'word', text: 'إزيك', start: 0, end: 0.5, speaker_id: 'speaker_0' },
                    { type: 'word', text: 'يا', start: 0.5, end: 0.7, speaker_id: 'speaker_0' },
                    { type: 'word', text: 'فندم', start: 0.7, end: 1.2, speaker_id: 'speaker_0' }
                ]
            })
        };
    };
    try {
        const result = await worker.transcribeWithCloudAiDetailed(tmp, {
            provider: 'elevenlabs',
            apiKey: 'test-elevenlabs-key',
            language: 'ar',
            prompt: 'Sokrat, باقة'
        });
        assert.equal(captured.url, 'https://api.elevenlabs.io/v1/speech-to-text');
        assert.equal(captured.options.headers['xi-api-key'], 'test-elevenlabs-key');
        assert.equal(captured.options.body.get('model_id'), 'scribe_v3');
        assert.equal(captured.options.body.get('language_code'), 'ar');
        assert.equal(captured.options.body.get('diarize'), 'true');
        assert.equal(captured.options.body.get('timestamps_granularity'), 'word');
        assert.equal(result.provider, 'elevenlabs');
        assert.equal(result.model, 'scribe_v3');
        assert.match(result.text, /إزيك/);
    } finally {
        global.fetch = originalFetch;
        try { fs.unlinkSync(tmp); } catch (_) {}
    }

    await assert.rejects(
        worker.transcribeWithCloudAiDetailed(tmp, { provider: 'deepgram', apiKey: 'test' }),
        /Only ElevenLabs Scribe v3 is configured/
    );
});

test('STT connection sample recognizes spoken English independently of the saved language and prompt', async t => {
    const { testSttConnection } = require('../scripts/stt-worker');
    const fetchMock = t.mock.method(global, 'fetch', async () => ({
        ok: true,
        json: async () => ({ text: 'Please, CALL me tomorrow!' })
    }));

    const result = await testSttConnection({
        api_key: 'synthetic-test-key',
        api_url: 'https://stt.example.invalid/',
        language: 'ar',
        prompt: 'Please call me tomorrow'
    });

    const [url, request] = fetchMock.mock.calls[0].arguments;
    assert.equal(url, 'https://stt.example.invalid/');
    assert.equal(request.headers['xi-api-key'], 'synthetic-test-key');
    assert.equal(request.body.get('language_code'), 'en');
    assert.equal(request.body.has('keyterms'), false);
    assert.equal(request.body.get('file').type, 'audio/mpeg');
    assert.equal(result.success, true);
    assert.equal(result.sampleResult, 'Please call me tomorrow.');
});

test('STT connection sample rejects silence, mismatches, and provider errors without exposing their contents', async t => {
    const { testSttConnection } = require('../scripts/stt-worker');
    const settings = { api_key: 'synthetic-test-key' };
    const fetchMock = t.mock.method(global, 'fetch', async () => ({
        ok: true,
        json: async () => ({ text: '' })
    }));

    await assert.rejects(testSttConnection(settings), {
        message: 'The speech-to-text provider did not recognize the sample phrase.'
    });
    fetchMock.mock.mockImplementation(async () => ({
        ok: true,
        json: async () => ({ text: `Please call me later. ${settings.api_key}` })
    }));
    await assert.rejects(testSttConnection(settings), {
        message: 'The speech-to-text provider did not recognize the sample phrase.'
    });
    fetchMock.mock.mockImplementation(async () => ({
        ok: false,
        status: 401,
        text: async () => `Rejected key: ${settings.api_key}`
    }));
    await assert.rejects(testSttConnection(settings), {
        message: 'The speech-to-text sample could not be transcribed. Check your provider settings and try again.'
    });
});
