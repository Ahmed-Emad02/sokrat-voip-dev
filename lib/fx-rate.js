'use strict';

/**
 * USD → EGP exchange rate for showing ElevenLabs costs in Egyptian pounds.
 *
 * Order of preference: a rate the admin typed in (fixed), otherwise the daily
 * market rate from open.er-api.com (no key, updated once a day), refreshed at
 * most every 6 hours and stored so a server without internet keeps showing
 * the last known rate.
 */

const RATE_URL = 'https://open.er-api.com/v6/latest/USD';
const REFRESH_MS = 6 * 60 * 60 * 1000;
const MIN_RATE = 1;
const MAX_RATE = 10_000;

let inflight = null;

function validRate(value) {
    const n = Number(value);
    return Number.isFinite(n) && n >= MIN_RATE && n <= MAX_RATE ? n : null;
}

async function fetchMarketRate(signal) {
    const response = await fetch(RATE_URL, { redirect: 'error', signal: signal || AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error(`Exchange rate service returned HTTP ${response.status}.`);
    const data = await response.json();
    const rate = validRate(data?.rates?.EGP);
    if (data?.result !== 'success' || !rate) throw new Error('Exchange rate service did not return a USD/EGP rate.');
    const updated = Number(data.time_last_update_unix) ? new Date(Number(data.time_last_update_unix) * 1000) : new Date();
    return { rate, updated };
}

/**
 * Returns { rate, source: 'manual'|'market'|null, updated_at, stale }.
 * `pool` reads/writes asterisk.ai_evaluation_settings (id = 1).
 */
async function getUsdEgpRate(pool, { fetchRate = fetchMarketRate, now = Date.now() } = {}) {
    const [[row = {}]] = await pool.query(
        'SELECT fx_usd_egp, fx_usd_egp_at, fx_usd_egp_manual FROM `asterisk`.`ai_evaluation_settings` WHERE id = 1');
    const manual = validRate(row.fx_usd_egp_manual);
    if (manual) return { rate: manual, source: 'manual', updated_at: null, stale: false };

    const stored = validRate(row.fx_usd_egp);
    const storedAt = row.fx_usd_egp_at ? new Date(row.fx_usd_egp_at) : null;
    if (stored && storedAt && now - storedAt.getTime() < REFRESH_MS) {
        return { rate: stored, source: 'market', updated_at: storedAt.toISOString(), stale: false };
    }
    try {
        if (!inflight) inflight = fetchRate().finally(() => { inflight = null; });
        const fresh = await inflight;
        await pool.query(
            'UPDATE `asterisk`.`ai_evaluation_settings` SET fx_usd_egp = ?, fx_usd_egp_at = ? WHERE id = 1',
            [fresh.rate, new Date(now)]);
        return { rate: fresh.rate, source: 'market', updated_at: fresh.updated.toISOString(), stale: false };
    } catch (_) {
        if (stored) return { rate: stored, source: 'market', updated_at: storedAt ? storedAt.toISOString() : null, stale: true };
        return { rate: null, source: null, updated_at: null, stale: true };
    }
}

module.exports = { getUsdEgpRate, fetchMarketRate, validRate, REFRESH_MS };
