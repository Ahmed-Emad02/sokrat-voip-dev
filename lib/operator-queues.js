'use strict';

/**
 * Read-only operator queue snapshot.
 *
 * Contract:
 *
 *   createOperatorQueues({
 *       pool,                  // MySQL pool with query()
 *       amiActionRequest,      // server.js correlated AMI helper
 *       timeoutMs = 2500,      // per-refresh AMI bound
 *       cacheTtlMs = 3000,     // short snapshot cache
 *       now = Date.now         // optional test clock
 *   }) -> {
 *       getSnapshot(): Promise<{
 *           updatedAt: ISO-8601 string,
 *           queues: [{
 *               id: string,
 *               name: string,
 *               available: boolean,
 *               waiting: [{ position: number, caller: string, waitSeconds: number }]
 *           }]
 *       }>
 *   }
 *
 * `amiActionRequest(kind, buildLines, onEvent, timeoutMs)` must send
 * `buildLines(actionId)` to AMI and route every packet carrying that ActionID
 * to `onEvent(event, finish, entry)`. One QueueStatus action is used per
 * refresh. Asterisk 18 echoes the ActionID on QueueParams, QueueEntry,
 * QueueMember and QueueStatusComplete, so no CLI parsing or extra dependency
 * is required.
 *
 * The configured queue list always comes from the unqualified queues_config
 * table (asteriskPool selects ASTERISK_DB). Runtime queues that are not
 * configured are ignored. A configured queue that is missing from the
 * QueueStatus reply is reported available:false (unloaded or Asterisk
 * unreachable), which is intentionally different from a loaded queue with no
 * callers (available:true, waiting:[]).
 *
 * getSnapshot() rejects on a database failure (including a cold start) rather
 * than resolving with an empty or stale list; the parent should keep showing
 * its previous snapshot as stale. A QueueStatus failure resolves with every
 * configured queue available:false. A pathological QueueStatus (more than
 * MAX_TOTAL_WAITERS callers) or queues_config (more than MAX_QUEUES queues)
 * rejects instead of silently truncating the caller list.
 *
 * All AMI/DB input is treated as untrusted: strings are stripped of control
 * characters and length-capped, and no raw channel names are exposed.
 */

const MAX_QUEUES = 1000;
const MAX_TOTAL_WAITERS = 10000;
const MAX_QUEUE_ID_LENGTH = 128;
const MAX_QUEUE_NAME_LENGTH = 120;
const MAX_CALLER_LENGTH = 256;
const MAX_POSITION = Number.MAX_SAFE_INTEGER;
const MAX_WAIT_SECONDS = Number.MAX_SAFE_INTEGER;
const MIN_TIMEOUT_MS = 1;
const MAX_TIMEOUT_MS = 30000;
const MIN_CACHE_TTL_MS = 0;
const MAX_CACHE_TTL_MS = 30000;
const DEFAULT_TIMEOUT_MS = 2500;
const DEFAULT_CACHE_TTL_MS = 3000;

// asteriskPool selects ASTERISK_DB, so the table must stay unqualified here.
const QUEUE_CONFIG_SQL =
    'SELECT extension, descr FROM queues_config ORDER BY extension ASC';

function createOperatorQueues(options = {}) {
    const pool = options.pool;
    const amiActionRequest = options.amiActionRequest;
    if (!pool || typeof pool.query !== 'function') {
        throw new TypeError('createOperatorQueues requires a pool with query()');
    }
    if (typeof amiActionRequest !== 'function') {
        throw new TypeError('createOperatorQueues requires amiActionRequest()');
    }

    const timeoutMs = boundedInteger(
        options.timeoutMs, DEFAULT_TIMEOUT_MS, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
    const cacheTtlMs = boundedInteger(
        options.cacheTtlMs, DEFAULT_CACHE_TTL_MS, MIN_CACHE_TTL_MS, MAX_CACHE_TTL_MS);
    const now = typeof options.now === 'function' ? options.now : Date.now;

    let cachedSnapshot = null;
    let cachedAt = 0;
    let inFlight = null;

    async function getSnapshot() {
        const at = timestamp(now);
        if (cachedSnapshot && at >= cachedAt && at - cachedAt < cacheTtlMs) {
            return cachedSnapshot;
        }
        if (inFlight) return inFlight;

        inFlight = refresh()
            .then((snapshot) => {
                cachedSnapshot = snapshot;
                cachedAt = timestamp(now);
                return snapshot;
            })
            .finally(() => {
                inFlight = null;
            });
        return inFlight;
    }

    async function refresh() {
        const configured = await readConfiguredQueues();
        const configuredIds = new Set(configured.map((queue) => queue.id));

        // Nothing configured means there is nothing to report; do not spend an
        // AMI round-trip on runtime queues the operator panel cannot show.
        const runtime = configured.length > 0
            ? await readRuntimeQueues(amiActionRequest, timeoutMs, configuredIds)
            : null;
        if (runtime && runtime.fatal) throw runtime.error;

        const queues = configured.map((queue) => {
            const loaded = Boolean(
                runtime &&
                runtime.ok &&
                (runtime.queues.has(queue.id) || runtime.entries.has(queue.id))
            );
            const waiting = loaded
                ? sortWaiting(runtime.entries.get(queue.id) || [])
                : [];
            return {
                id: queue.id,
                name: queue.name,
                available: loaded,
                waiting
            };
        });

        return {
            updatedAt: new Date(timestamp(now)).toISOString(),
            queues
        };
    }

    async function readConfiguredQueues() {
        const result = await pool.query(QUEUE_CONFIG_SQL);
        return normalizeConfiguredQueues(unwrapRows(result));
    }

    return { getSnapshot };
}

function readRuntimeQueues(amiActionRequest, timeoutMs, configuredIds) {
    return new Promise((resolve) => {
        let settled = false;
        let timer = null;
        const queues = new Set();
        const entries = new Map();
        let waiterCount = 0;

        function finish(value) {
            if (settled) return;
            settled = true;
            if (timer) {
                clearTimeout(timer);
                timer = null;
            }
            resolve(value);
        }

        function complete(done, value) {
            if (settled) return;
            callDone(done, value);
            finish(value);
        }

        function overflow(done) {
            if (settled) return;
            const error = new Error(
                'QueueStatus exceeded the operator queue snapshot safety limit');
            error.code = 'OPERATOR_QUEUES_OVERFLOW';
            // Never emit a truncated caller list: reject the refresh instead so
            // the caller can keep showing the previous snapshot as stale.
            complete(done, { ok: false, fatal: true, error });
        }

        function onEvent(event, done) {
            if (settled) return;
            if (!event || typeof event !== 'object') return;

            try {
                const type = String(event.Event || '');
                const response = String(event.Response || '').trim().toLowerCase();

                // The AMI parser in server.js stores raw packet fields. A
                // failure packet is { Response: 'Error', ... } with no Event,
                // while a list ack is { Response: 'Success', ... }.
                if (response === 'error' && (!type || type === 'Response')) {
                    complete(done, null);
                    return;
                }

                if (type === 'QueueParams') {
                    const id = sanitizeText(event.Queue, MAX_QUEUE_ID_LENGTH);
                    if (id && configuredIds.has(id)) queues.add(id);
                    return;
                }

                if (type === 'QueueEntry') {
                    const id = sanitizeText(event.Queue, MAX_QUEUE_ID_LENGTH);
                    if (!id || !configuredIds.has(id)) return;
                    if (waiterCount >= MAX_TOTAL_WAITERS) {
                        overflow(done);
                        return;
                    }
                    let list = entries.get(id);
                    if (!list) {
                        list = [];
                        entries.set(id, list);
                    }
                    list.push(normalizeQueueEntry(event, list.length + 1));
                    waiterCount += 1;
                    return;
                }

                if (type === 'QueueStatusComplete') {
                    complete(done, { ok: true, queues, entries });
                }
            } catch (_) {
                // A malformed AMI packet must not abort the whole snapshot.
            }
        }

        timer = setTimeout(() => finish(null), timeoutMs);

        let pending;
        try {
            pending = amiActionRequest('queue-status', (actionId) => [
                'Action: QueueStatus',
                `ActionID: ${actionId}`
            ], onEvent, timeoutMs);
        } catch (_) {
            finish(null);
            return;
        }

        Promise.resolve(pending).then((value) => {
            if (settled) return;
            if (value && value.ok === true && value.queues instanceof Set) {
                finish(value);
                return;
            }
            // The helper timed out or resolved for another terminal reason.
            finish(null);
        }).catch(() => {
            finish(null);
        });
    });
}

function normalizeConfiguredQueues(rows) {
    const configured = [];
    const seen = new Set();
    if (!Array.isArray(rows)) return configured;

    for (const row of rows) {
        if (!row || typeof row !== 'object') continue;
        const id = sanitizeText(row.extension, MAX_QUEUE_ID_LENGTH);
        if (!id || seen.has(id)) continue;
        if (configured.length >= MAX_QUEUES) {
            const error = new Error(
                'queues_config exceeds the operator queue snapshot safety limit');
            error.code = 'OPERATOR_QUEUES_CONFIG_OVERFLOW';
            throw error;
        }
        seen.add(id);
        configured.push({
            id,
            name: sanitizeText(row.descr, MAX_QUEUE_NAME_LENGTH) || id
        });
    }
    return configured;
}

function normalizeQueueEntry(event, fallbackPosition) {
    const position = boundedInteger(event.Position, fallbackPosition, 1, MAX_POSITION);
    const waitSeconds = boundedInteger(event.Wait, 0, 0, MAX_WAIT_SECONDS);
    const number = sanitizeText(event.CallerIDNum, MAX_CALLER_LENGTH);
    const name = sanitizeText(event.CallerIDName, MAX_CALLER_LENGTH);
    return {
        position,
        caller: callerLabel(number, name),
        waitSeconds
    };
}

function callerLabel(number, name) {
    const num = String(number || '').trim();
    const display = String(name || '').trim();
    if (num && num.toLowerCase() !== 'unknown') return num;
    if (display && display.toLowerCase() !== 'unknown') return display;
    return num || display;
}

function sortWaiting(waiting) {
    // No truncation here: an over-limit QueueStatus refresh is rejected, so a
    // returned snapshot always contains every caller Asterisk reported.
    return waiting
        .slice()
        .sort((left, right) => left.position - right.position);
}

function unwrapRows(result) {
    if (Array.isArray(result)) {
        // mysql2 returns [rows, fields]; small test doubles may return rows or
        // a one-element [rows] wrapper.
        if (result.length === 2 && Array.isArray(result[1])) {
            if (!Array.isArray(result[0])) throw badDatabaseResult();
            return result[0];
        }
        if (result.length === 1 && Array.isArray(result[0])) return result[0];
        return result;
    }
    if (result && Array.isArray(result.rows)) return result.rows;
    throw badDatabaseResult();
}

function badDatabaseResult() {
    const error = new Error(
        'queues_config query returned an unexpected result shape');
    error.code = 'OPERATOR_QUEUES_BAD_DB_RESULT';
    return error;
}

function sanitizeText(value, maxLength) {
    if (value === undefined || value === null) return '';
    let text = String(value);
    text = text.replace(/\u001B\[[0-9;]*[A-Za-z]/g, '');
    text = text.replace(/[\u0000-\u001F\u007F]/g, ' ');
    text = text.replace(/\s+/g, ' ').trim();
    if (text.length > maxLength) text = text.slice(0, maxLength);
    return text;
}

function boundedInteger(value, fallback, min, max) {
    const text = value === undefined || value === null
        ? ''
        : String(value).trim();
    if (!/^-?\d+$/.test(text)) return fallback;
    const number = Number(text);
    if (!Number.isFinite(number)) return fallback;
    return Math.min(max, Math.max(min, Math.trunc(number)));
}

function timestamp(now) {
    const value = now();
    const milliseconds = value instanceof Date ? value.getTime() : Number(value);
    return Number.isFinite(milliseconds) ? milliseconds : Date.now();
}

function callDone(done, value) {
    if (typeof done !== 'function') return;
    try {
        done(value);
    } catch (_) {
        // A broken helper callback must not strand the snapshot.
    }
}

module.exports = { createOperatorQueues };
