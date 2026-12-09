'use strict';

/**
 * AI call-evaluation APIs.
 *
 * Mounted at /api/ai. Global session auth runs before this router; the router
 * adds the AI-evaluation permission layer and keeps provider secrets out of
 * list responses.
 */

const express = require('express');
const { execFile } = require('child_process');
const { normaliseRubric } = require('../lib/ai/evaluation');
const { standardSampleUrl, canonicalSampleUrl, allowedSampleUrl, scoreSample } = require('../lib/ai/scoring-sample');
const { isRootSession } = require('../lib/ai/access');
const { ELEVENLABS_EVALUATION_MODELS, DEFAULT_ELEVENLABS_MODEL, fetchSubscription } = require('../lib/ai/elevenlabs-agent');
const { PRICING, evaluationEstimate } = require('../lib/ai/elevenlabs-pricing');
const elevenLabsUsage = require('../lib/ai/elevenlabs-usage');
const { getUsdEgpRate, validRate } = require('../lib/fx-rate');

const ASTERISK_BIN = process.env.ASTERISK_BIN || '/usr/sbin/asterisk';
const SIP_ENDPOINT_RE = /^(PJSIP|SIP|IAX2)\/[A-Za-z0-9_.@:-]+$/i;
const FALLBACK_RE = /^[A-Za-z0-9_*#+][A-Za-z0-9_.*#+@-]*,[A-Za-z0-9_.-]+,[0-9]+$/;
const PROVIDERS = new Set(['elevenlabs', 'openai', 'groq', 'openrouter', 'anthropic', 'gemini', 'google', 'custom']);
const SCOPES = new Set(['global', 'campaign', 'queue', 'did', 'agent', 'team']);
const DIRECTIONS = new Set(['any', 'inbound', 'outbound', 'internal']);

function parseJson(value, fallback) {
    if (value === null || value === undefined || value === '') return fallback;
    if (typeof value === 'object') return value;
    try { return JSON.parse(value); } catch (_) { return fallback; }
}

function int(value, fallback, min, max) {
    const n = parseInt(value, 10);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
}

function string(value, max = 1000) {
    return String(value === null || value === undefined ? '' : value).trim().slice(0, max);
}

function bool(value, fallback = false) {
    if (value === true || value === 1 || value === '1' || value === 'true') return true;
    if (value === false || value === 0 || value === '0' || value === 'false') return false;
    return fallback;
}

function normaliseProfileInput(body = {}, existing = null) {
    const rubric = normaliseRubric(body.rubric ?? body.rubric_json ?? parseJson(existing?.rubric_json, []));
    if (!rubric.length) throw new Error('At least one rubric criterion is required.');
    const thresholds = body.thresholds ?? parseJson(existing?.thresholds_json, {});
    return {
        name: string(body.name ?? existing?.name, 120),
        description: string(body.description ?? existing?.description, 4000),
        scope_type: SCOPES.has(body.scope_type) ? body.scope_type : (existing?.scope_type || 'global'),
        scope_id: body.scope_id === undefined ? (existing?.scope_id || null) : (string(body.scope_id, 64) || null),
        direction: DIRECTIONS.has(body.direction) ? body.direction : (existing?.direction || 'any'),
        language: string(body.language ?? existing?.language ?? 'ar', 16) || 'ar',
        context_text: string(body.context_text ?? body.context ?? existing?.context_text, 20000),
        instructions_text: string(body.instructions_text ?? body.instructions ?? existing?.instructions_text, 20000),
        rubric_json: JSON.stringify(rubric),
        thresholds_json: JSON.stringify({
            pass_score: Number.isFinite(Number(thresholds?.pass_score)) ? Number(thresholds.pass_score) : 75,
            critical_fail_fails_call: thresholds?.critical_fail_fails_call === undefined ? true : bool(thresholds.critical_fail_fails_call, true)
        }),
        sampling_percent: int(body.sampling_percent ?? existing?.sampling_percent, 100, 0, 100),
        min_duration_sec: int(body.min_duration_sec ?? existing?.min_duration_sec, 30, 0, 86_400),
        temperature: Math.min(2, Math.max(0, Number(body.temperature ?? existing?.temperature ?? 0) || 0)),
        active: body.active === undefined ? (existing ? Boolean(existing.active) : true) : bool(body.active, true)
    };
}

function serialiseProfile(row) {
    if (!row) return null;
    return {
        ...row,
        active: Boolean(row.active),
        rubric: parseJson(row.rubric_json, []),
        thresholds: parseJson(row.thresholds_json, {}),
        rubric_json: undefined,
        thresholds_json: undefined
    };
}

module.exports = function createAiEvaluationRouter({ pool, encrypt, decrypt }) {
    const router = express.Router();

    // AI surfaces are root-only. Deliberately do not accept super-admin
    // group membership, federation trust, or API-key scopes here.
    const canSuper = (req) => isRootSession(req);

    const denyRootOnly = (res) => res.status(403).json({ success: false, error: 'Forbidden: AI features are restricted to the root user.' });
    const gate = (req, res, next) => canSuper(req) ? next() : denyRootOnly(res);
    const gateManage = gate;
    const gateRun = gate;
    let scoringSampleInFlight = false;

    // With ElevenLabs scoring, the transcription key covers evaluation too,
    // so a customer only pastes one ElevenLabs key.
    async function transcriptionKey() {
        try {
            const [rows] = await pool.query('SELECT api_key FROM `asterisk`.`stt_settings` WHERE id = 1');
            return String(rows?.[0]?.api_key || '').trim();
        } catch (_) {
            return '';
        }
    }


    function runAsterisk(command) {
        return new Promise(resolve => {
            execFile(ASTERISK_BIN, ['-rx', command], { timeout: 5000 }, () => resolve());
        });
    }

    function normaliseAgent(body = {}, existing = null) {
        const sipEndpoint = string(body.sip_endpoint ?? existing?.sip_endpoint, 255);
        if (!SIP_ENDPOINT_RE.test(sipEndpoint)) {
            throw new Error('sip_endpoint must be a PJSIP/, SIP/, or IAX2/ endpoint name without spaces.');
        }
        const direction = ['inbound', 'outbound', 'both'].includes(body.direction)
            ? body.direction
            : (existing?.direction || 'both');
        const fallbackTarget = string(body.fallback_target ?? existing?.fallback_target, 128) || null;
        if (fallbackTarget && !FALLBACK_RE.test(fallbackTarget)) {
            throw new Error('fallback_target must be exten,context,priority.');
        }
        return {
            name: string(body.name ?? existing?.name, 120),
            description: string(body.description ?? existing?.description, 4000),
            direction,
            language: string(body.language ?? existing?.language ?? 'ar', 16) || 'ar',
            voice: string(body.voice ?? existing?.voice, 80) || null,
            persona_prompt: string(body.persona_prompt ?? existing?.persona_prompt, 20000),
            sip_endpoint: sipEndpoint,
            transfer_target: string(body.transfer_target ?? existing?.transfer_target, 128) || null,
            fallback_target: fallbackTarget,
            max_concurrency: int(body.max_concurrency ?? existing?.max_concurrency, 1, 1, 1000),
            recording_disclosure: body.recording_disclosure === undefined
                ? Boolean(existing ? existing.recording_disclosure : true)
                : bool(body.recording_disclosure, true),
            active: body.active === undefined ? (existing ? Boolean(existing.active) : true) : bool(body.active, true)
        };
    }

    async function syncAgentAstdb(agent) {
        await runAsterisk(`database put AI_AGENT ${agent.id}/sip_endpoint ${agent.sip_endpoint}`);
        await runAsterisk(`database put AI_AGENT ${agent.id}/direction ${agent.direction}`);
        await runAsterisk(`database put AI_AGENT ${agent.id}/active ${agent.active ? '1' : '0'}`);
        if (agent.transfer_target) await runAsterisk(`database put AI_AGENT ${agent.id}/transfer_target ${agent.transfer_target}`);
        else await runAsterisk(`database del AI_AGENT ${agent.id}/transfer_target`);
        if (agent.fallback_target) await runAsterisk(`database put AI_AGENT ${agent.id}/fallback_target ${agent.fallback_target}`);
        else await runAsterisk(`database del AI_AGENT ${agent.id}/fallback_target`);
    }

    router.get('/agents', gate, async (req, res) => {
        try {
            const [rows] = await pool.query('SELECT * FROM `asterisk`.`ai_agents` ORDER BY active DESC, id DESC');
            res.json({
                success: true,
                agents: rows.map(row => ({ ...row, active: Boolean(row.active), recording_disclosure: Boolean(row.recording_disclosure) }))
            });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    router.post('/agents', gateManage, async (req, res) => {
        try {
            const agent = normaliseAgent(req.body || {});
            if (!agent.name) return res.status(400).json({ success: false, error: 'Agent name is required.' });
            const [result] = await pool.query(
                `INSERT INTO \`asterisk\`.\`ai_agents\`
                 (name, description, direction, language, voice, persona_prompt, sip_endpoint,
                  transfer_target, fallback_target, max_concurrency, recording_disclosure, active)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [agent.name, agent.description, agent.direction, agent.language, agent.voice,
                 agent.persona_prompt, agent.sip_endpoint, agent.transfer_target, agent.fallback_target,
                 agent.max_concurrency, agent.recording_disclosure ? 1 : 0, agent.active ? 1 : 0]
            );
            await syncAgentAstdb({ ...agent, id: result.insertId });
            const [rows] = await pool.query('SELECT * FROM `asterisk`.`ai_agents` WHERE id = ?', [result.insertId]);
            res.status(201).json({ success: true, agent: rows[0] });
        } catch (err) {
            res.status(400).json({ success: false, error: err.message });
        }
    });

    router.put('/agents/:id', gateManage, async (req, res) => {
        try {
            const id = int(req.params.id, 0, 1, Number.MAX_SAFE_INTEGER);
            const [rows] = await pool.query('SELECT * FROM `asterisk`.`ai_agents` WHERE id = ?', [id]);
            if (!rows?.length) return res.status(404).json({ success: false, error: 'AI agent not found.' });
            const agent = normaliseAgent(req.body || {}, rows[0]);
            if (!agent.name) return res.status(400).json({ success: false, error: 'Agent name is required.' });
            await pool.query(
                `UPDATE \`asterisk\`.\`ai_agents\`
                 SET name = ?, description = ?, direction = ?, language = ?, voice = ?, persona_prompt = ?,
                     sip_endpoint = ?, transfer_target = ?, fallback_target = ?, max_concurrency = ?,
                     recording_disclosure = ?, active = ?
                 WHERE id = ?`,
                [agent.name, agent.description, agent.direction, agent.language, agent.voice,
                 agent.persona_prompt, agent.sip_endpoint, agent.transfer_target, agent.fallback_target,
                 agent.max_concurrency, agent.recording_disclosure ? 1 : 0, agent.active ? 1 : 0, id]
            );
            await syncAgentAstdb({ ...agent, id });
            const [updated] = await pool.query('SELECT * FROM `asterisk`.`ai_agents` WHERE id = ?', [id]);
            res.json({ success: true, agent: updated[0] });
        } catch (err) {
            res.status(400).json({ success: false, error: err.message });
        }
    });

    router.delete('/agents/:id', gateManage, async (req, res) => {
        try {
            const id = int(req.params.id, 0, 1, Number.MAX_SAFE_INTEGER);
            await pool.query('UPDATE `asterisk`.`ai_agents` SET active = 0 WHERE id = ?', [id]);
            await runAsterisk(`database deltree AI_AGENT ${id}`);
            res.json({ success: true, message: 'AI agent deactivated.' });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    router.get('/settings', gate, async (req, res) => {
        try {
            const [rows] = await pool.query('SELECT * FROM `asterisk`.`ai_evaluation_settings` WHERE id = 1');
            const row = rows?.[0] || {};
            const provider = row.provider || 'elevenlabs';
            const sharedKey = provider === 'elevenlabs' && !row.api_key_enc ? Boolean(await transcriptionKey()) : false;
            res.json({
                success: true,
                elevenlabs_models: ELEVENLABS_EVALUATION_MODELS,
                settings: {
                    enabled: Boolean(row.enabled),
                    provider,
                    api_url: row.api_url || standardSampleUrl(provider),
                    model: row.model || (provider === 'elevenlabs' ? DEFAULT_ELEVENLABS_MODEL : 'gpt-4o-mini'),
                    temperature: Number(row.temperature || 0),
                    max_tokens: Number(row.max_tokens || 4096),
                    monthly_budget_usd: Number(row.monthly_budget_usd || 0),
                    require_evidence: Boolean(Number(row.require_evidence ?? 1)),
                    has_api_key: Boolean(row.api_key_enc) || sharedKey,
                    auto_evaluate: Boolean(Number(row.auto_evaluate)),
                    uses_transcription_key: sharedKey
                }
            });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    router.put('/settings', gateManage, async (req, res) => {
        try {
            const body = req.body || {};
            const [rows] = await pool.query('SELECT * FROM `asterisk`.`ai_evaluation_settings` WHERE id = 1');
            const existing = rows?.[0] || {};
            const existingProvider = String(existing.provider || 'openai').trim().toLowerCase();
            const provider = String(body.provider ?? existingProvider).trim().toLowerCase();
            if (!PROVIDERS.has(provider)) return res.status(400).json({ success: false, error: 'Unsupported scoring provider.' });
            if (body.api_key !== undefined && typeof body.api_key !== 'string') {
                return res.status(400).json({ success: false, error: 'Invalid scoring API key.' });
            }
            const key = String(body.api_key || '').trim();
            const previousUrl = string(existing.api_url, 255);
            const apiUrl = string(body.api_url ?? previousUrl, 255);
            if (!key && existing.api_key_enc && provider !== 'elevenlabs') {
                const previousTarget = canonicalSampleUrl(existingProvider, previousUrl);
                const target = canonicalSampleUrl(provider, apiUrl);
                if (provider !== existingProvider || (target && previousTarget ? target !== previousTarget : apiUrl !== previousUrl)) {
                    return res.status(400).json({
                        success: false,
                        code: 'new_provider_key_required',
                        error: 'Enter a new API key when changing the scoring provider or endpoint.'
                    });
                }
            }
            const apiKeyEnc = key ? encrypt(key) : (existing.api_key_enc || null);
            const model = string(body.model ?? existing.model, 128) || 'gpt-4o-mini';
            await pool.query(
                `INSERT INTO \`asterisk\`.\`ai_evaluation_settings\`
                 (id, enabled, provider, api_key_enc, api_url, model, temperature, max_tokens, monthly_budget_usd, require_evidence)
                 VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE
                  enabled = VALUES(enabled), provider = VALUES(provider), api_key_enc = VALUES(api_key_enc),
                  api_url = VALUES(api_url), model = VALUES(model), temperature = VALUES(temperature),
                  max_tokens = VALUES(max_tokens), monthly_budget_usd = VALUES(monthly_budget_usd),
                  require_evidence = VALUES(require_evidence)`,
                [
                    bool(body.enabled, Boolean(existing.enabled)) ? 1 : 0,
                    provider,
                    apiKeyEnc,
                    apiUrl,
                    model,
                    Math.min(2, Math.max(0, Number(body.temperature ?? existing.temperature ?? 0) || 0)),
                    int(body.max_tokens ?? existing.max_tokens, 4096, 256, 32_000),
                    Math.max(0, Number(body.monthly_budget_usd ?? existing.monthly_budget_usd ?? 0) || 0),
                    bool(body.require_evidence, Boolean(Number(existing.require_evidence ?? 1))) ? 1 : 0
                ]
            );
            res.json({ success: true, message: 'AI evaluation settings saved.' });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    // Cost calculator: the ElevenLabs account balance, what this server has
    // spent, and the call volume that drives the monthly projection.
    let subscriptionCache = { at: 0, key: '', value: null };
    router.get('/costs', gate, async (req, res) => {
        try {
            const [[evalRow = {}]] = await pool.query('SELECT provider, model, enabled, auto_evaluate, api_key_enc FROM `asterisk`.`ai_evaluation_settings` WHERE id = 1');
            const [[stt = {}]] = await pool.query('SELECT enabled, transcribe_calls, transcribe_voicemails, min_duration_sec, prompt, api_key FROM `asterisk`.`stt_settings` WHERE id = 1');
            const model = evalRow.provider === 'elevenlabs' ? (evalRow.model || DEFAULT_ELEVENLABS_MODEL) : DEFAULT_ELEVENLABS_MODEL;
            const minSeconds = Math.max(0, Number(stt.min_duration_sec) || 0);

            // Recorded, answered calls in the last 30 days (one row per call leg).
            const [[volume = {}]] = await pool.query(`
                SELECT COUNT(*) AS calls, COALESCE(SUM(billsec), 0) AS seconds
                FROM (SELECT uniqueid, MAX(billsec) AS billsec FROM \`asteriskcdrdb\`.\`cdr\`
                      WHERE calldate >= NOW() - INTERVAL 30 DAY AND billsec > 0 AND recordingfile <> ''
                      GROUP BY uniqueid) calls
                WHERE billsec >= ?`, [minSeconds]);
            const calls30 = Number(volume.calls) || 0;
            const avgSeconds = calls30 ? Math.round(Number(volume.seconds) / calls30) : 0;

            // Everything ElevenLabs billed, from the usage ledger: retries,
            // failed evaluations, samples and re-transcriptions included.
            const [[avgEval = {}]] = await pool.query(
                `SELECT AVG(cost_usd) AS usd, COUNT(cost_usd) AS n FROM \`asteriskcdrdb\`.\`elevenlabs_usage\`
                 WHERE kind IN ('evaluation', 'sample') AND cost_usd IS NOT NULL AND model = ?`, [model]);
            const measuredEval = Number(avgEval.n) >= 3 ? Number(avgEval.usd) : null;
            const spent = {};
            for (const [period, where] of [
                ['month', "created_at >= DATE_FORMAT(NOW(), '%Y-%m-01')"],
                ['last_30_days', 'created_at >= NOW() - INTERVAL 30 DAY'],
                ['all_time', '1 = 1']
            ]) {
                const [[t = {}]] = await pool.query(`
                    SELECT COUNT(*) AS n, COALESCE(SUM(cost_usd), 0) AS usd, COALESCE(SUM(audio_seconds), 0) AS seconds
                    FROM \`asteriskcdrdb\`.\`elevenlabs_usage\` WHERE kind = 'transcription' AND ${where}`);
                const [[e = {}]] = await pool.query(`
                    SELECT COUNT(*) AS n, COALESCE(SUM(cost_usd), 0) AS usd, COUNT(cost_usd) AS measured,
                           COALESCE(SUM(cost_credits), 0) AS credits, SUM(kind = 'sample') AS samples
                    FROM \`asteriskcdrdb\`.\`elevenlabs_usage\` WHERE kind IN ('evaluation', 'sample') AND ${where}`);
                const measuredCount = Number(e.measured) || 0;
                const unmeasured = (Number(e.n) || 0) - measuredCount;
                // Not yet billed: the server's measured average, else the estimate.
                const perEval = measuredCount ? Number(e.usd) / measuredCount : evaluationEstimate(model, avgSeconds);
                const transcriptionUsd = Number(t.usd) || 0;
                const evaluationUsd = (Number(e.usd) || 0) + unmeasured * perEval;
                spent[period] = {
                    transcriptions: Number(t.n) || 0,
                    audio_hours: Math.round(Number(t.seconds) / 36) / 100,
                    transcription_usd: Math.round(transcriptionUsd * 10000) / 10000,
                    evaluations: Number(e.n) || 0,
                    evaluations_measured: measuredCount,
                    evaluation_samples: Number(e.samples) || 0,
                    evaluation_usd: Math.round(evaluationUsd * 10000) / 10000,
                    total_usd: Math.round((transcriptionUsd + evaluationUsd) * 10000) / 10000
                };
            }
            // Automatic mode scores a call once per matching active profile,
            // each at its sampling rate. Only global profiles match every call.
            const [profileRows] = await pool.query(
                "SELECT sampling_percent FROM `asterisk`.`evaluation_profiles` WHERE active = 1 AND (scope_type = 'global' OR scope_type IS NULL)");
            const profiles = profileRows.length;
            const avgSampling = profiles
                ? profileRows.reduce((sum, r) => sum + Math.min(100, Math.max(0, Number(r.sampling_percent ?? 100))), 0) / profiles
                : 100;
            const fx = await getUsdEgpRate(pool).catch(() => ({ rate: null, source: null, updated_at: null, stale: true }));

            // Live balance from ElevenLabs (cached for a minute).
            let account = null;
            const key = String(stt.api_key || '').trim();
            if (key) {
                if (subscriptionCache.key === key && Date.now() - subscriptionCache.at < 60_000) {
                    account = subscriptionCache.value;
                } else {
                    try { account = await fetchSubscription(key); } catch (err) { account = { error: err.status === 401 ? 'invalid_key' : 'unavailable' }; }
                    subscriptionCache = { at: Date.now(), key, value: account };
                }
            }

            res.json({
                success: true,
                pricing: PRICING,
                models: ELEVENLABS_EVALUATION_MODELS,
                account,
                spent,
                volume: { calls_30_days: calls30, avg_call_seconds: avgSeconds, min_duration_sec: minSeconds },
                current: {
                    model,
                    transcription_mode: Number(stt.transcribe_calls) ? 'automatic' : 'manual',
                    evaluation_mode: Number(evalRow.auto_evaluate) ? 'automatic' : 'manual',
                    sampling_percent: Math.round(avgSampling),
                    evaluations_per_call: Math.max(1, profiles),
                    keyterms: String(stt.prompt || '').trim().length > 0,
                    measured_evaluation_usd: measuredEval == null ? null : Math.round(measuredEval * 1e6) / 1e6
                },
                fx
            });
        } catch (err) {
            res.status(500).json({ success: false, error: 'Could not calculate costs.' });
        }
    });

    // Manual (default) or automatic evaluation of newly transcribed calls.
    router.post('/settings/evaluation-mode', gateManage, async (req, res) => {
        const mode = req.body?.mode;
        if (mode !== 'manual' && mode !== 'automatic') return res.status(400).json({ success: false, error: 'Mode must be manual or automatic.' });
        try {
            await pool.query('INSERT IGNORE INTO `asterisk`.`ai_evaluation_settings` (id) VALUES (1)');
            await pool.query('UPDATE `asterisk`.`ai_evaluation_settings` SET auto_evaluate = ? WHERE id = 1', [mode === 'automatic' ? 1 : 0]);
            res.json({ success: true, mode });
        } catch (_) {
            res.status(500).json({ success: false, error: 'Could not change the evaluation mode.' });
        }
    });

    // Fixed USD → EGP rate for cost display; empty or 0 goes back to the
    // daily market rate.
    router.post('/settings/fx-rate', gateManage, async (req, res) => {
        const raw = req.body?.usd_egp;
        const clear = raw === null || raw === '' || Number(raw) === 0;
        const rate = clear ? null : validRate(raw);
        if (!clear && !rate) return res.status(400).json({ success: false, error: 'Enter a rate between 1 and 10000 EGP per USD.' });
        try {
            await pool.query('INSERT IGNORE INTO `asterisk`.`ai_evaluation_settings` (id) VALUES (1)');
            await pool.query('UPDATE `asterisk`.`ai_evaluation_settings` SET fx_usd_egp_manual = ? WHERE id = 1', [rate]);
            res.json({ success: true, fx: await getUsdEgpRate(pool) });
        } catch (_) {
            res.status(500).json({ success: false, error: 'Could not save the exchange rate.' });
        }
    });

    router.post('/settings/sample', gateManage, async (req, res) => {
        const fail = (status, error) => res.status(status).json({ success: false, error });
        if (req.get('origin') !== `${req.protocol}://${req.get('host')}` ||
            (req.get('sec-fetch-site') && req.get('sec-fetch-site') !== 'same-origin')) {
            return fail(403, 'Scoring samples must be requested from this site.');
        }
        if (!req.is('application/json')) return fail(415, 'Send sample settings as JSON.');
        const body = req.body || {};
        const limits = { provider: 24, api_url: 255, model: 128, api_key: 4096 };
        for (const [field, max] of Object.entries(limits)) {
            if (body[field] !== undefined &&
                (typeof body[field] !== 'string' || body[field].trim().length > max)) {
                return fail(400, 'Invalid scoring sample settings.');
            }
        }
        if (scoringSampleInFlight) return fail(429, 'A scoring sample is already running.');
        scoringSampleInFlight = true;
        try {
            const [rows] = await pool.query(
                'SELECT provider, api_url, model, api_key_enc FROM `asterisk`.`ai_evaluation_settings` WHERE id = 1'
            );
            const saved = rows?.[0] || {};
            const savedProvider = string(saved.provider || 'openai', 24).toLowerCase();
            const provider = string(body.provider ?? savedProvider, 24).toLowerCase();
            if (!PROVIDERS.has(provider)) return fail(400, 'Unsupported scoring provider.');
            const savedTarget = canonicalSampleUrl(savedProvider, saved.api_url);
            const target = canonicalSampleUrl(provider, body.api_url ?? (provider === savedProvider ? saved.api_url : ''));
            if (!allowedSampleUrl(provider, target, savedProvider, savedTarget)) {
                return fail(400, 'Use the provider’s standard HTTPS endpoint or its saved HTTPS endpoint.');
            }

            let apiKey = string(body.api_key, 4096);
            if (!apiKey && provider === savedProvider && target === savedTarget && saved.api_key_enc) {
                try { apiKey = decrypt(saved.api_key_enc); } catch (_) {
                    return fail(400, 'Enter an API key to run this sample.');
                }
            }
            if (!apiKey && provider === 'elevenlabs') apiKey = await transcriptionKey();
            if (!apiKey) return fail(400, provider === 'elevenlabs'
                ? 'Add the ElevenLabs API key in the transcription settings first.'
                : 'Enter an API key for the selected provider and endpoint.');
            const model = string(body.model ?? (provider === savedProvider ? saved.model : ''), 128);
            const started = Date.now();
            const signal = AbortSignal.timeout(25_000);
            try {
                const result = await scoreSample({
                    provider, api_key: apiKey, api_url: target, model,
                    temperature: 0, max_tokens: 1024, retry_json_mode: false, signal,
                    // A sample is a real, billed ElevenLabs conversation.
                    onConversation: id => elevenLabsUsage.safe(
                        elevenLabsUsage.recordConversation(pool, { kind: 'sample', conversationId: id, model: model || DEFAULT_ELEVENLABS_MODEL }), 'sample')
                });
                return res.json({ success: true, latencyMs: Date.now() - started, result });
            } catch (err) {
                if (signal.aborted) return fail(504, 'The scoring provider timed out.');
                if (err.status === 401 || err.status === 403) {
                    return fail(502, 'The scoring provider rejected the API key or access to this model.');
                }
                if (err.status === 429) return fail(502, 'The scoring provider rate-limited this sample.');
                return fail(502, 'The scoring provider could not complete the sample. Check the provider, model, and endpoint.');
            }
        } catch (_) {
            return fail(500, 'Could not read scoring settings.');
        } finally {
            scoringSampleInFlight = false;
        }
    });

    router.get('/profiles', gate, async (req, res) => {
        try {
            const [rows] = await pool.query(
                'SELECT * FROM `asterisk`.`evaluation_profiles` ORDER BY active DESC, updated_at DESC, id DESC'
            );
            res.json({ success: true, profiles: rows.map(serialiseProfile) });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    router.post('/profiles', gateManage, async (req, res) => {
        try {
            const profile = normaliseProfileInput(req.body || {});
            if (!profile.name) return res.status(400).json({ success: false, error: 'Profile name is required.' });
            const [result] = await pool.query(
                `INSERT INTO \`asterisk\`.\`evaluation_profiles\`
                 (name, description, scope_type, scope_id, direction, language, context_text,
                  instructions_text, rubric_json, thresholds_json, sampling_percent,
                  min_duration_sec, temperature, active, version)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
                [
                    profile.name, profile.description, profile.scope_type, profile.scope_id,
                    profile.direction, profile.language, profile.context_text, profile.instructions_text,
                    profile.rubric_json, profile.thresholds_json, profile.sampling_percent,
                    profile.min_duration_sec, profile.temperature, profile.active ? 1 : 0
                ]
            );
            const [rows] = await pool.query('SELECT * FROM `asterisk`.`evaluation_profiles` WHERE id = ?', [result.insertId]);
            res.status(201).json({ success: true, profile: serialiseProfile(rows[0]) });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    router.put('/profiles/:id', gateManage, async (req, res) => {
        try {
            const id = int(req.params.id, 0, 1, Number.MAX_SAFE_INTEGER);
            const [rows] = await pool.query('SELECT * FROM `asterisk`.`evaluation_profiles` WHERE id = ?', [id]);
            if (!rows?.length) return res.status(404).json({ success: false, error: 'Profile not found.' });
            const existing = rows[0];
            const profile = normaliseProfileInput(req.body || {}, existing);
            await pool.query(
                `UPDATE \`asterisk\`.\`evaluation_profiles\`
                 SET name = ?, description = ?, scope_type = ?, scope_id = ?, direction = ?, language = ?,
                     context_text = ?, instructions_text = ?, rubric_json = ?, thresholds_json = ?,
                     sampling_percent = ?, min_duration_sec = ?, temperature = ?, active = ?,
                     version = version + 1
                 WHERE id = ?`,
                [
                    profile.name, profile.description, profile.scope_type, profile.scope_id,
                    profile.direction, profile.language, profile.context_text, profile.instructions_text,
                    profile.rubric_json, profile.thresholds_json, profile.sampling_percent,
                    profile.min_duration_sec, profile.temperature, profile.active ? 1 : 0, id
                ]
            );
            const [updated] = await pool.query('SELECT * FROM `asterisk`.`evaluation_profiles` WHERE id = ?', [id]);
            res.json({ success: true, profile: serialiseProfile(updated[0]) });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    router.delete('/profiles/:id', gateManage, async (req, res) => {
        try {
            const id = int(req.params.id, 0, 1, Number.MAX_SAFE_INTEGER);
            await pool.query('UPDATE `asterisk`.`evaluation_profiles` SET active = 0 WHERE id = ?', [id]);
            res.json({ success: true, message: 'Profile deactivated.' });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    // Unified voice review: recent call transcripts/evaluations and voicemail
    // transcripts in one payload for the quality workspace.
    router.get('/review', gate, async (req, res) => {
        try {
            const limit = int(req.query.limit, 50, 1, 100);
            const [callRows] = await pool.query(`
                SELECT 'call' AS kind, t.id AS transcription_id, t.uniqueid, t.status,
                       t.transcript, t.duration_sec, t.created_at, t.completed_at,
                       t.engine, t.model_used, t.error_message,
                       c.calldate, c.src, c.dst,
                       e.id AS evaluation_id, e.overall_score, e.pass, e.profile_id,
                       p.name AS profile_name
                FROM \`asteriskcdrdb\`.\`cdr_transcriptions\` t
                LEFT JOIN \`asteriskcdrdb\`.\`cdr\` c ON c.uniqueid = t.uniqueid
                LEFT JOIN \`asteriskcdrdb\`.\`call_evaluations\` e ON e.id = (
                    SELECT MAX(e2.id) FROM \`asteriskcdrdb\`.\`call_evaluations\` e2
                    WHERE e2.target_type = 'call' AND e2.uniqueid = t.uniqueid
                )
                LEFT JOIN \`asterisk\`.\`evaluation_profiles\` p ON p.id = e.profile_id
                ORDER BY t.id DESC LIMIT ?
            `, [limit]);
            const [untranscribedRows] = await pool.query(`
                SELECT 'call' AS kind, NULL AS transcription_id, c.uniqueid, 'none' AS status,
                       '' AS transcript, MAX(c.duration) AS duration_sec,
                       NULL AS created_at, NULL AS completed_at, NULL AS engine,
                       NULL AS model_used, NULL AS error_message,
                       MAX(c.calldate) AS calldate, MAX(c.src) AS src, MAX(c.dst) AS dst,
                       NULL AS evaluation_id, NULL AS overall_score, NULL AS pass,
                       NULL AS profile_id, NULL AS profile_name
                FROM \`asteriskcdrdb\`.\`cdr\` c
                LEFT JOIN \`asteriskcdrdb\`.\`cdr_transcriptions\` t ON t.uniqueid = c.uniqueid
                WHERE c.recordingfile IS NOT NULL AND c.recordingfile <> ''
                  AND c.calldate >= NOW() - INTERVAL 30 DAY
                  AND t.id IS NULL
                GROUP BY c.uniqueid
                ORDER BY calldate DESC
                LIMIT ?
            `, [limit]);
            const [vmRows] = await pool.query(`
                SELECT 'voicemail' AS kind, v.id AS transcription_id, v.mailbox, v.msg_file,
                       v.callerid, v.status, v.transcript, v.created_at, v.completed_at,
                       v.engine, v.model_used, v.error_message,
                       e.id AS evaluation_id, e.overall_score, e.pass, e.profile_id,
                       p.name AS profile_name
                FROM \`asteriskcdrdb\`.\`voicemail_transcriptions\` v
                LEFT JOIN \`asteriskcdrdb\`.\`call_evaluations\` e ON e.id = (
                    SELECT MAX(e2.id) FROM \`asteriskcdrdb\`.\`call_evaluations\` e2
                    WHERE e2.target_type = 'voicemail'
                      AND e2.target_id = CONCAT(v.mailbox, '/', v.msg_file)
                )
                LEFT JOIN \`asterisk\`.\`evaluation_profiles\` p ON p.id = e.profile_id
                ORDER BY v.id DESC LIMIT ?
            `, [limit]);
            const [evalStats] = await pool.query(`
                SELECT COUNT(*) AS total,
                       ROUND(AVG(overall_score), 1) AS avg_score,
                       ROUND(SUM(pass = 1) / NULLIF(COUNT(*), 0) * 100, 1) AS pass_rate,
                       SUM(critical_fail = 1) AS critical_fails
                FROM \`asteriskcdrdb\`.\`call_evaluations\`
            `);
            const [vmStats] = await pool.query(`
                SELECT COUNT(*) AS total,
                       SUM(status = 'completed') AS completed,
                       SUM(status IN ('pending', 'processing')) AS queued
                FROM \`asteriskcdrdb\`.\`voicemail_transcriptions\`
            `);
            // A CDR uniqueid can have several rows (channels). Keep one row per
            // transcription id so the review queue does not show duplicates.
            const seen = new Set();
            const items = [...callRows, ...untranscribedRows, ...vmRows]
                .filter(item => {
                    const key = item.kind + ':' + (item.transcription_id ?? item.uniqueid);
                    if (seen.has(key)) return false;
                    seen.add(key);
                    return true;
                })
                .sort((a, b) => {
                    const at = new Date(a.calldate || a.completed_at || a.created_at || 0).getTime();
                    const bt = new Date(b.calldate || b.completed_at || b.created_at || 0).getTime();
                    return bt - at;
                });
            res.json({
                success: true,
                items,
                stats: {
                    evaluations: Number(evalStats?.[0]?.total || 0),
                    avg_score: evalStats?.[0]?.avg_score ?? null,
                    pass_rate: evalStats?.[0]?.pass_rate ?? null,
                    critical_fails: Number(evalStats?.[0]?.critical_fails || 0),
                    voicemails: Number(vmStats?.[0]?.total || 0),
                    voicemails_completed: Number(vmStats?.[0]?.completed || 0),
                    voicemails_queued: Number(vmStats?.[0]?.queued || 0)
                }
            });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    router.get('/evaluations', gate, async (req, res) => {
        try {
            const limit = int(req.query.limit, 50, 1, 500);
            const where = [];
            const params = [];
            if (req.query.uniqueid) { where.push('e.uniqueid = ?'); params.push(string(req.query.uniqueid, 64)); }
            if (req.query.profile_id) { where.push('e.profile_id = ?'); params.push(int(req.query.profile_id, 0, 1, Number.MAX_SAFE_INTEGER)); }
            if (req.query.pass === '1' || req.query.pass === '0') { where.push('e.pass = ?'); params.push(Number(req.query.pass)); }
            if (req.query.from) { where.push('e.created_at >= ?'); params.push(req.query.from); }
            if (req.query.to) { where.push('e.created_at <= ?'); params.push(req.query.to); }
            const sql = `
                SELECT e.*, p.name AS profile_name,
                       c.src, c.dst, c.calldate, c.billsec, c.disposition, c.recordingfile
                FROM \`asteriskcdrdb\`.\`call_evaluations\` e
                LEFT JOIN \`asterisk\`.\`evaluation_profiles\` p ON p.id = e.profile_id
                LEFT JOIN \`asteriskcdrdb\`.\`cdr\` c ON c.uniqueid = e.uniqueid
                ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
                ORDER BY e.id DESC LIMIT ?`;
            const [rows] = await pool.query(sql, [...params, limit]);
            res.json({ success: true, evaluations: rows });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    router.get('/evaluations/:id', gate, async (req, res) => {
        try {
            const id = int(req.params.id, 0, 1, Number.MAX_SAFE_INTEGER);
            const [rows] = await pool.query(
                `SELECT e.*, p.name AS profile_name, p.context_text, p.instructions_text
                 FROM \`asteriskcdrdb\`.\`call_evaluations\` e
                 LEFT JOIN \`asterisk\`.\`evaluation_profiles\` p ON p.id = e.profile_id
                 WHERE e.id = ?`,
                [id]
            );
            if (!rows?.length) return res.status(404).json({ success: false, error: 'Evaluation not found.' });
            const evaluation = rows[0];
            const [scores] = await pool.query(
                'SELECT * FROM `asteriskcdrdb`.`evaluation_scores` WHERE evaluation_id = ? ORDER BY id ASC',
                [id]
            );
            let transcript = null;
            let segments = [];
            if (evaluation.target_type === 'call' && evaluation.uniqueid) {
                const [tr] = await pool.query(
                    'SELECT * FROM `asteriskcdrdb`.`cdr_transcriptions` WHERE uniqueid = ? ORDER BY id DESC LIMIT 1',
                    [evaluation.uniqueid]
                );
                transcript = tr?.[0] || null;
            }
            if (!transcript && evaluation.target_type === 'voicemail') {
                const [vm] = await pool.query(
                    `SELECT * FROM \`asteriskcdrdb\`.\`voicemail_transcriptions\`
                     WHERE CONCAT(mailbox, '/', msg_file) = ? OR msg_file = ? ORDER BY id DESC LIMIT 1`,
                    [evaluation.target_id, evaluation.target_id]
                );
                transcript = vm?.[0] || null;
            }
            if (transcript) {
                const [segmentRows] = await pool.query(
                    `SELECT seq, speaker, start_ms, end_ms, text, confidence
                     FROM \`asteriskcdrdb\`.\`transcript_segments\`
                     WHERE transcription_type = ? AND transcription_id = ?
                     ORDER BY seq ASC`,
                    [evaluation.target_type, transcript.id]
                );
                segments = segmentRows;
            }
            res.json({ success: true, evaluation, scores, transcript, segments });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    router.post('/evaluations/run', gateRun, async (req, res) => {
        try {
            const profileId = int(req.body?.profile_id, 0, 1, Number.MAX_SAFE_INTEGER);
            if (!profileId) return res.status(400).json({ success: false, error: 'profile_id is required.' });
            const [profiles] = await pool.query('SELECT * FROM `asterisk`.`evaluation_profiles` WHERE id = ? AND active = 1', [profileId]);
            if (!profiles?.length) return res.status(404).json({ success: false, error: 'Active profile not found.' });
            const profile = profiles[0];
            const targetType = req.body?.target_type === 'voicemail' ? 'voicemail' : 'call';
            let transcriptionId;
            let targetId;
            let uniqueid = null;
            if (targetType === 'call') {
                uniqueid = string(req.body?.uniqueid, 64);
                if (!uniqueid) return res.status(400).json({ success: false, error: 'uniqueid is required.' });
                const [rows] = await pool.query(
                    'SELECT id FROM `asteriskcdrdb`.`cdr_transcriptions` WHERE uniqueid = ? AND status = "completed" ORDER BY id DESC LIMIT 1',
                    [uniqueid]
                );
                if (!rows?.length) return res.status(404).json({ success: false, error: 'Completed call transcript not found.' });
                transcriptionId = rows[0].id;
                targetId = uniqueid;
            } else {
                const mailbox = string(req.body?.mailbox, 20);
                const msgFile = string(req.body?.msg_file, 100);
                if (!mailbox || !msgFile) return res.status(400).json({ success: false, error: 'mailbox and msg_file are required.' });
                const [rows] = await pool.query(
                    'SELECT id FROM `asteriskcdrdb`.`voicemail_transcriptions` WHERE mailbox = ? AND msg_file = ? AND status = "completed" ORDER BY id DESC LIMIT 1',
                    [mailbox, msgFile]
                );
                if (!rows?.length) return res.status(404).json({ success: false, error: 'Completed voicemail transcript not found.' });
                transcriptionId = rows[0].id;
                targetId = `${mailbox}/${msgFile}`;
            }
            await pool.query(
                `INSERT IGNORE INTO \`asteriskcdrdb\`.\`evaluation_jobs\`
                 (target_type, target_id, transcription_id, uniqueid, profile_id, profile_version,
                  profile_snapshot_json, status)
                 VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`,
                [targetType, targetId, transcriptionId, uniqueid, profileId, profile.version || 1,
                 JSON.stringify({
                     name: profile.name,
                     context_text: profile.context_text,
                     instructions_text: profile.instructions_text,
                     rubric_json: profile.rubric_json,
                     thresholds_json: profile.thresholds_json,
                     language: profile.language,
                     temperature: profile.temperature
                 })]
            );
            const [jobs] = await pool.query(
                `SELECT id, status FROM \`asteriskcdrdb\`.\`evaluation_jobs\`
                 WHERE profile_id = ? AND target_type = ? AND target_id = ? AND profile_version = ?`,
                [profileId, targetType, targetId, profile.version || 1]
            );
            res.json({ success: true, job: jobs?.[0] || null });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    router.post('/evaluations/:id/override', gateManage, async (req, res) => {
        try {
            const id = int(req.params.id, 0, 1, Number.MAX_SAFE_INTEGER);
            const score = Number(req.body?.human_score);
            if (!Number.isFinite(score) || score < 0 || score > 100) {
                return res.status(400).json({ success: false, error: 'human_score must be 0-100.' });
            }
            await pool.query(
                `UPDATE \`asteriskcdrdb\`.\`call_evaluations\`
                 SET human_score = ?, human_notes = ?, reviewer_id = ?, reviewed_at = NOW()
                 WHERE id = ?`,
                [score, string(req.body?.human_notes, 8000), req.session?.userId || null, id]
            );
            res.json({ success: true, message: 'Human review saved.' });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    router.get('/scorecards', gate, async (req, res) => {
        try {
            const [profiles] = await pool.query(`
                SELECT e.profile_id, p.name AS profile_name, COUNT(*) AS evaluations,
                       ROUND(AVG(e.overall_score), 1) AS avg_score,
                       ROUND(SUM(e.pass = 1) / COUNT(*) * 100, 1) AS pass_rate,
                       SUM(e.critical_fail = 1) AS critical_fails,
                       ROUND(AVG(e.human_score), 1) AS avg_human_score
                FROM \`asteriskcdrdb\`.\`call_evaluations\` e
                LEFT JOIN \`asterisk\`.\`evaluation_profiles\` p ON p.id = e.profile_id
                GROUP BY e.profile_id, p.name
                ORDER BY evaluations DESC`
            );
            const [agents] = await pool.query(`
                SELECT c.src AS agent_extension, COUNT(*) AS evaluations,
                       ROUND(AVG(e.overall_score), 1) AS avg_score,
                       ROUND(SUM(e.pass = 1) / COUNT(*) * 100, 1) AS pass_rate,
                       SUM(e.critical_fail = 1) AS critical_fails
                FROM \`asteriskcdrdb\`.\`call_evaluations\` e
                JOIN \`asteriskcdrdb\`.\`cdr\` c ON c.uniqueid = e.uniqueid
                WHERE c.src IS NOT NULL AND c.src != ''
                GROUP BY c.src
                ORDER BY evaluations DESC
                LIMIT 100`
            );
            res.json({ success: true, profiles, agents });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    return router;
};
