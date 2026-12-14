'use strict';

/**
 * Sokrat health event store.
 *
 * Events are appended to one JSON-lines file per day under LOG_DIR, so they
 * survive reboots and never depend on MariaDB (a crashed database is one of
 * the things being logged). The dashboard reads the same files.
 *
 * Event shape:
 *   { id, ts, severity: 'critical'|'warning'|'info', category, source,
 *     title, message, details?, fingerprint, count }
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_LOG_DIR = '/var/log/sokrat/health';
const DEFAULT_STATE_DIR = '/var/lib/sokrat-health';
const DEFAULT_RETENTION_DAYS = 90;
const DEDUPE_WINDOW_MS = 10 * 60 * 1000;
const SEVERITIES = ['critical', 'warning', 'info'];
const FILE_RE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;

function dayKey(ms) {
    const d = new Date(ms);
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function clip(value, max) {
    const text = String(value == null ? '' : value);
    return text.length > max ? `${text.slice(0, max)}…` : text;
}

function createStore({ logDir = DEFAULT_LOG_DIR, now = () => Date.now(), dedupeWindowMs = DEDUPE_WINDOW_MS } = {}) {
    // fingerprint -> { lastWritten, suppressed, event }
    const recent = new Map();

    function ensureDir() {
        fs.mkdirSync(logDir, { recursive: true, mode: 0o750 });
    }

    function write(event) {
        ensureDir();
        const file = path.join(logDir, `${dayKey(event.ts)}.jsonl`);
        // One appendFileSync per event: each line is complete on disk before
        // the next fault can take the machine down.
        fs.appendFileSync(file, `${JSON.stringify(event)}\n`, { mode: 0o640 });
        return event;
    }

    function normalize(input, ts) {
        const severity = SEVERITIES.includes(input.severity) ? input.severity : 'warning';
        const category = clip(input.category || 'system', 40);
        const title = clip(input.title || input.message || 'Event', 200);
        const fingerprint = input.fingerprint
            ? clip(input.fingerprint, 200)
            : `${category}:${title}`;
        const event = {
            id: crypto.randomBytes(8).toString('hex'),
            ts,
            severity,
            category,
            source: clip(input.source || 'health-logger', 60),
            title,
            message: clip(input.message || '', 2000),
            fingerprint,
            count: Math.max(1, Number(input.count) || 1),
        };
        if (input.details !== undefined) {
            const details = typeof input.details === 'string' ? input.details : JSON.stringify(input.details);
            event.details = clip(details, 8000);
        }
        return event;
    }

    /**
     * Record an event. The same fingerprint inside the dedupe window is
     * counted instead of written again; the count is flushed later as one
     * "repeated N times" event so a storm never floods the log.
     */
    function record(input) {
        // Backfilled journal entries carry their own time (`at`).
        const at = Number(input && input.at);
        const ts = Number.isFinite(at) && at > 0 ? at : now();
        const event = normalize(input || {}, ts);
        const seen = recent.get(event.fingerprint);
        if (seen && ts - seen.lastWritten < dedupeWindowMs && !input.noDedupe) {
            seen.suppressed += event.count;
            seen.event = event;
            return null;
        }
        if (seen && seen.suppressed > 0) flushOne(event.fingerprint, seen);
        recent.set(event.fingerprint, { lastWritten: ts, suppressed: 0, event });
        return write(event);
    }

    function flushOne(fingerprint, seen) {
        const repeat = {
            ...seen.event,
            id: crypto.randomBytes(8).toString('hex'),
            // Stamped with the last repeat's own time, so history read back
            // from the journal lands at the right place on the timeline.
            ts: seen.event.ts,
            count: seen.suppressed,
            repeat: true,
            message: `Repeated ${seen.suppressed} more time${seen.suppressed === 1 ? '' : 's'} since ${new Date(seen.lastWritten).toISOString()}. ${seen.event.message}`.trim(),
        };
        seen.suppressed = 0;
        seen.lastWritten = Math.max(seen.lastWritten, repeat.ts);
        write(repeat);
    }

    /** Write pending repeat counts whose window has closed (or all, on exit). */
    function flush(all = false) {
        const ts = now();
        for (const [fingerprint, seen] of recent) {
            if (seen.suppressed > 0 && (all || ts - seen.lastWritten >= dedupeWindowMs)) flushOne(fingerprint, seen);
            if (!seen.suppressed && ts - seen.lastWritten > dedupeWindowMs * 6) recent.delete(fingerprint);
        }
    }

    return { record, flush, logDir };
}

function listDayFiles(logDir) {
    let names = [];
    try { names = fs.readdirSync(logDir); } catch (_) { return []; }
    return names.filter(name => FILE_RE.test(name)).sort();
}

/**
 * Read events between fromMs and toMs (inclusive), newest first.
 * Corrupt or half-written lines (power cut mid-write) are skipped.
 */
function readEvents({ logDir = DEFAULT_LOG_DIR, fromMs = 0, toMs = Date.now(), severity, category, limit = 2000 } = {}) {
    const fromDay = dayKey(fromMs);
    const toDay = dayKey(toMs);
    const out = [];
    for (const name of listDayFiles(logDir).reverse()) {
        const day = name.slice(0, 10);
        if (day > toDay) continue;
        if (day < fromDay) break;
        let text = '';
        try { text = fs.readFileSync(path.join(logDir, name), 'utf8'); } catch (_) { continue; }
        const lines = text.split('\n');
        for (let i = lines.length - 1; i >= 0; i -= 1) {
            const line = lines[i].trim();
            if (!line) continue;
            let event;
            try { event = JSON.parse(line); } catch (_) { continue; }
            if (!event || typeof event.ts !== 'number') continue;
            if (event.ts < fromMs || event.ts > toMs) continue;
            if (severity && event.severity !== severity) continue;
            if (category && event.category !== category) continue;
            out.push(event);
        }
    }
    out.sort((a, b) => b.ts - a.ts);
    return out.slice(0, limit);
}

function pruneOld({ logDir = DEFAULT_LOG_DIR, retentionDays = DEFAULT_RETENTION_DAYS, now = Date.now() } = {}) {
    const cutoff = dayKey(now - retentionDays * 86400000);
    let removed = 0;
    for (const name of listDayFiles(logDir)) {
        if (name.slice(0, 10) < cutoff) {
            try { fs.unlinkSync(path.join(logDir, name)); removed += 1; } catch (_) {}
        }
    }
    return removed;
}

/* Acknowledgements are kept by the dashboard in the state dir. */
function ackFile(stateDir) { return path.join(stateDir, 'acks.json'); }

function readAcks(stateDir = DEFAULT_STATE_DIR) {
    try {
        const data = JSON.parse(fs.readFileSync(ackFile(stateDir), 'utf8'));
        return data && typeof data === 'object' ? data : {};
    } catch (_) {
        return {};
    }
}

function acknowledge(ids, { stateDir = DEFAULT_STATE_DIR, user = '', now = Date.now() } = {}) {
    const acks = readAcks(stateDir);
    for (const id of ids) {
        if (/^[a-f0-9]{16}$/.test(String(id))) acks[id] = { at: now, by: clip(user, 60) };
    }
    // Acks for events past retention are useless; keep the file small.
    const cutoff = now - (DEFAULT_RETENTION_DAYS + 1) * 86400000;
    for (const [id, ack] of Object.entries(acks)) {
        if (!ack || ack.at < cutoff) delete acks[id];
    }
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o750 });
    const tmp = `${ackFile(stateDir)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(acks), { mode: 0o640 });
    fs.renameSync(tmp, ackFile(stateDir));
    return acks;
}

module.exports = {
    createStore,
    readEvents,
    pruneOld,
    readAcks,
    acknowledge,
    dayKey,
    DEFAULT_LOG_DIR,
    DEFAULT_STATE_DIR,
    DEFAULT_RETENTION_DAYS,
    SEVERITIES,
};
