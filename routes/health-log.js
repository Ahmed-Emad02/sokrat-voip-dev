'use strict';

/**
 * Dashboard API for the Sokrat health log (hardware faults and crashes).
 * Reads the JSON-lines files written by scripts/health-logger.js.
 */

const fs = require('fs');
const path = require('path');
const express = require('express');
const {
    readEvents, readAcks, acknowledge, DEFAULT_LOG_DIR, DEFAULT_STATE_DIR, SEVERITIES,
} = require('../lib/health/store');

const MAX_DAYS = 90;
const SUMMARY_CACHE_MS = 30 * 1000;
const HEARTBEAT_STALE_MS = 2 * 60 * 1000;

function createHealthLogRouter({ logDir = DEFAULT_LOG_DIR, stateDir = DEFAULT_STATE_DIR, now = () => Date.now() } = {}) {
    const router = express.Router();
    let summaryCache = { at: 0, value: null };

    function loggerStatus() {
        let state = {};
        try { state = JSON.parse(fs.readFileSync(path.join(stateDir, 'state.json'), 'utf8')) || {}; } catch (_) {}
        const last = Number(state.lastHeartbeat) || 0;
        return {
            running: last > 0 && now() - last < HEARTBEAT_STALE_MS,
            lastHeartbeat: last || null,
            installed: last > 0,
        };
    }

    function rangeFromQuery(query) {
        const days = Math.min(MAX_DAYS, Math.max(1, Number(query.days) || 7));
        const toMs = now();
        return { fromMs: toMs - days * 86400000, toMs, days };
    }

    function filtered(query) {
        const { fromMs, toMs, days } = rangeFromQuery(query);
        const severity = SEVERITIES.includes(query.severity) ? query.severity : undefined;
        const category = /^[a-z]{2,20}$/.test(String(query.category || '')) ? query.category : undefined;
        const acks = readAcks(stateDir);
        let events = readEvents({ logDir, fromMs, toMs, severity, category, limit: 5000 })
            .map(e => ({ ...e, acked: Boolean(acks[e.id]) }));
        if (query.unacked === '1') events = events.filter(e => !e.acked);
        return { events, days };
    }

    function summary() {
        if (summaryCache.value && now() - summaryCache.at < SUMMARY_CACHE_MS) return summaryCache.value;
        const acks = readAcks(stateDir);
        const events = readEvents({ logDir, fromMs: now() - 30 * 86400000, toMs: now(), limit: 20000 });
        const counts = { critical: 0, warning: 0, info: 0 };
        for (const e of events) {
            if (!acks[e.id] && counts[e.severity] !== undefined) counts[e.severity] += 1;
        }
        const value = { unacked: counts, logger: loggerStatus() };
        summaryCache = { at: now(), value };
        return value;
    }

    router.get('/summary', (req, res) => {
        res.set('Cache-Control', 'no-store');
        res.json({ success: true, ...summary() });
    });

    router.get('/events', (req, res) => {
        res.set('Cache-Control', 'no-store');
        const { events, days } = filtered(req.query);
        const categories = [...new Set(events.map(e => e.category))].sort();
        res.json({ success: true, days, events: events.slice(0, 1000), total: events.length, categories, logger: loggerStatus() });
    });

    router.post('/ack', express.json(), (req, res) => {
        const body = req.body || {};
        let ids = Array.isArray(body.ids) ? body.ids.map(String).slice(0, 5000) : [];
        if (body.all === true) {
            ids = readEvents({ logDir, fromMs: now() - MAX_DAYS * 86400000, toMs: now(), limit: 50000 }).map(e => e.id);
        }
        if (!ids.length) return res.status(400).json({ success: false, error: 'No events selected.' });
        const user = (req.session && (req.session.username || req.session.userId)) || '';
        try {
            acknowledge(ids, { stateDir, user: String(user) });
            summaryCache = { at: 0, value: null };
            res.json({ success: true, acknowledged: ids.length });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    router.get('/export.csv', (req, res) => {
        const { events, days } = filtered(req.query);
        const esc = v => `"${String(v == null ? '' : v).replace(/"/g, '""').replace(/\r?\n/g, ' ')}"`;
        const rows = [['Time (UTC)', 'Severity', 'Category', 'Source', 'Title', 'Message', 'Count', 'Acknowledged'].map(esc).join(',')];
        for (const e of events) {
            rows.push([new Date(e.ts).toISOString(), e.severity, e.category, e.source, e.title, e.message, e.count, e.acked ? 'yes' : 'no'].map(esc).join(','));
        }
        res.set('Content-Type', 'text/csv; charset=utf-8');
        res.set('Content-Disposition', `attachment; filename="sokrat-health-${days}d.csv"`);
        res.send(`﻿${rows.join('\r\n')}\r\n`);
    });

    return router;
}

module.exports = { createHealthLogRouter };
