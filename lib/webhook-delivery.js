'use strict';

/**
 * Outbound webhook delivery for Sokrat VoIP.
 *
 * The dashboard sends two streams to one customer endpoint: GSM inbound calls
 * (`incoming_call`) and SIP/PJSIP trunk lifecycle events
 * (`call_ringing` / `call_answered` / `call_ended`). Both are signed with
 * HMAC-SHA256 over the exact bytes sent, in the `X-Sokrat-Signature` header.
 *
 * Delivery is best-effort but not single-shot: a network error, timeout, 429 or
 * 5xx is retried with a short backoff. A 4xx is not retried, because the
 * request itself is wrong and repeating it only delays the next call.
 */

const crypto = require('crypto');
const http = require('http');
const https = require('https');

const USER_AGENT = 'SokratVoIP-Webhook/1.0';
const DEFAULT_TIMEOUT_MS = 10000;
// Delay before attempt 2 and 3. Attempt 1 is immediate.
const DEFAULT_RETRY_DELAYS_MS = [1000, 3000];

/** Hex HMAC-SHA256 of the raw request body. */
function signPayload(secret, body) {
    return crypto.createHmac('sha256', String(secret)).update(body).digest('hex');
}

/** A retry cannot turn a rejected request into an accepted one. */
function isRetryableStatus(status) {
    return status === 408 || status === 425 || status === 429 || status >= 500;
}

function postOnce(url, body, { secret = '', timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    return new Promise((resolve, reject) => {
        let parsed;
        try {
            parsed = new URL(url);
        } catch (_) {
            reject(new Error('Invalid webhook URL'));
            return;
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            reject(new Error('Webhook URL must use http or https'));
            return;
        }
        const isHttps = parsed.protocol === 'https:';
        const headers = {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
            'User-Agent': USER_AGENT
        };
        if (secret) headers['X-Sokrat-Signature'] = signPayload(secret, body);

        const transport = isHttps ? https : http;
        const req = transport.request({
            protocol: parsed.protocol,
            hostname: parsed.hostname,
            port: parsed.port || (isHttps ? 443 : 80),
            path: parsed.pathname + parsed.search,
            method: 'POST',
            headers,
            timeout: timeoutMs
        }, (resp) => {
            let text = '';
            resp.setEncoding('utf8');
            resp.on('data', (chunk) => {
                if (text.length < 500) text += chunk;
            });
            resp.on('end', () => {
                resolve({ status: resp.statusCode || 0, body: text });
            });
        });
        req.on('error', reject);
        req.on('timeout', () => {
            req.destroy(new Error(`Webhook timed out after ${timeoutMs}ms`));
        });
        req.write(body);
        req.end();
    });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Deliver one payload, retrying transient failures.
 *
 * Never throws: the callers are AMI event handlers that must not be able to
 * take the dashboard down, so every outcome is reported as a result object.
 *
 * @returns {Promise<{ok: boolean, status: number|null, attempts: number, error: string|null, deliveredAt: string|null}>}
 */
async function deliver(url, body, {
    secret = '',
    attempts = 3,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    retryDelaysMs = DEFAULT_RETRY_DELAYS_MS
} = {}) {
    const maxAttempts = Math.max(1, Math.min(Number(attempts) || 1, 5));
    let lastStatus = null;
    let lastError = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        if (attempt > 1) {
            const delay = retryDelaysMs[Math.min(attempt - 2, retryDelaysMs.length - 1)];
            if (delay > 0) await sleep(delay);
        }
        try {
            const { status, body: text } = await postOnce(url, body, { secret, timeoutMs });
            lastStatus = status;
            if (status >= 200 && status < 300) {
                return { ok: true, status, attempts: attempt, error: null, deliveredAt: new Date().toISOString() };
            }
            const detail = String(text || '').trim().slice(0, 200);
            lastError = `HTTP ${status}${detail ? `: ${detail}` : ''}`;
            if (!isRetryableStatus(status)) {
                return { ok: false, status, attempts: attempt, error: lastError, deliveredAt: null };
            }
        } catch (error) {
            lastStatus = null;
            lastError = error && error.message ? error.message : 'request failed';
        }
    }

    return { ok: false, status: lastStatus, attempts: maxAttempts, error: lastError, deliveredAt: null };
}

/**
 * Welcome a secret the settings form left blank.
 *
 * The form never receives the stored secret (the API masks it), so it cannot
 * send it back. An explicit empty string clears the secret; leaving the field
 * out keeps whatever is stored. Getting this backwards silently strips the
 * signature from every later delivery, which receivers reject.
 */
function resolveSavedSecret(provided, stored) {
    if (provided === undefined || provided === null) return String(stored || '');
    return String(provided);
}

module.exports = {
    USER_AGENT,
    DEFAULT_TIMEOUT_MS,
    DEFAULT_RETRY_DELAYS_MS,
    signPayload,
    isRetryableStatus,
    deliver,
    resolveSavedSecret
};
