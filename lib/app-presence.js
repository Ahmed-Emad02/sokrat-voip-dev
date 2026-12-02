'use strict';

/**
 * Desktop app live presence.
 *
 * Snapshot source of truth: `asterisk.users` (extension/name), live peer
 * registration, the active-call map, AstDB `DND` and `synq_agent_status`.
 * Pushes go through the authenticated /chat Socket.IO namespace, because the
 * desktop app already holds that connection.
 */

const { computePresenceState } = require('./app-features');

const ASTERISK_BIN = process.env.ASTERISK_BIN || '/usr/sbin/asterisk';
const DEBOUNCE_MS = 300;
const DND_CACHE_MS = 1000;
const EXTENSION_RE = /^\d{1,12}$/;

function parseDndOutput(output) {
    const map = {};
    for (const line of String(output || '').split('\n')) {
        const match = line.match(/^\/DND\/([^/\s]+)\s*:\s*(.*)$/);
        if (!match) continue;
        const value = String(match[2] || '').trim().toLowerCase();
        map[match[1]] = value === 'yes' || value === '1' || value === 'true' || value === 'enabled';
    }
    return map;
}

function isValidExtension(value) {
    return EXTENSION_RE.test(String(value || '').trim());
}

class AppPresenceService {
    constructor(options = {}) {
        this.pool = options.pool;
        this.execFileAsync = options.execFileAsync;
        this.asteriskBin = options.asteriskBin || ASTERISK_BIN;
        this.getPeerStatus = options.getPeerStatus || (() => ({}));
        this.getActiveCalls = options.getActiveCalls || (() => ({}));
        this.getSettings = options.getSettings || (() => ({}));
        this.broadcast = options.broadcast || (() => {});
        this.logger = options.logger || console;
        this.debounceMs = Number(options.debounceMs) || DEBOUNCE_MS;
        this.stateSince = new Map();
        this.lastStates = new Map();
        this.dndCache = { at: 0, map: {} };
        this.timer = null;
        this.flushing = false;
        this.rerun = false;
    }

    enabled() {
        const settings = this.getSettings() || {};
        return Boolean(settings.presence && settings.presence.enabled);
    }

    showAwayReason() {
        const settings = this.getSettings() || {};
        return Boolean(settings.presence && settings.presence.show_away_reason);
    }

    reset() {
        this.lastStates.clear();
        this.stateSince.clear();
        this.dndCache = { at: 0, map: {} };
    }

    scheduleBroadcast() {
        if (!this.enabled()) return;
        clearTimeout(this.timer);
        this.timer = setTimeout(() => {
            this.timer = null;
            this.flush().catch((error) => this.logger.error('[app-presence] push:', error.message));
        }, this.debounceMs);
        if (this.timer.unref) this.timer.unref();
    }

    async readDnd() {
        const now = Date.now();
        if (now - this.dndCache.at < DND_CACHE_MS) return this.dndCache.map;
        try {
            const output = await this.execFileAsync(this.asteriskBin, ['-rx', 'database show DND']);
            this.dndCache = { at: now, map: parseDndOutput(output) };
        } catch (_) {
            this.dndCache = { at: now, map: this.dndCache.map || {} };
        }
        return this.dndCache.map;
    }

    async readAgentStatuses() {
        const statuses = new Map();
        const labels = new Map();
        try {
            const [rows] = await this.pool.query(
                'SELECT extension, status FROM `asterisk`.`synq_agent_status`'
            );
            for (const row of rows || []) {
                statuses.set(String(row.extension), String(row.status || '').trim().toLowerCase());
            }
        } catch (_) {}
        try {
            const [rows] = await this.pool.query(
                'SELECT status_key, label_en FROM `asterisk`.`synq_agent_status_definitions` WHERE is_active = 1'
            );
            for (const row of rows || []) {
                const key = String(row.status_key || '').trim().toLowerCase();
                if (!key || labels.has(key)) continue;
                labels.set(key, String(row.label_en || key));
            }
        } catch (_) {}
        return { statuses, labels };
    }

    async buildSnapshot() {
        const [rows] = await this.pool.query(
            'SELECT extension, name FROM `asterisk`.`users` WHERE extension IS NOT NULL AND extension <> \'\' ' +
            'ORDER BY CAST(extension AS UNSIGNED) ASC'
        );
        const agents = await this.readAgentStatuses();
        const dnd = await this.readDnd();
        const peers = this.getPeerStatus() || {};
        const calls = this.getActiveCalls() || {};
        const showAway = this.showAwayReason();
        const now = Date.now();
        const extensions = [];

        for (const row of rows || []) {
            const extension = String(row.extension || '').trim();
            if (!isValidExtension(extension)) continue;
            const call = calls[extension];
            const online = Boolean(peers[extension]);
            const agentStatus = agents.statuses.get(extension) || '';
            const state = computePresenceState({
                online,
                callState: call && call.state,
                dnd: Boolean(dnd[extension]),
                agentStatus
            });

            let statusLabel = '';
            if (state === 'away' && showAway) {
                statusLabel = agents.labels.get(agentStatus) || agentStatus;
            }

            const previous = this.stateSince.get(extension);
            let since;
            if (previous && previous.state === state) {
                since = previous.since;
            } else {
                const callStart = call && Number(call.start);
                since = (state === 'on_call' || state === 'ringing') && callStart > 0
                    ? new Date(callStart).toISOString()
                    : new Date(now).toISOString();
            }
            this.stateSince.set(extension, { state, since });

            extensions.push({
                extension,
                name: String(row.name || '').trim() || extension,
                state,
                status_label: statusLabel,
                since
            });
        }

        return extensions;
    }

    async snapshotPayload() {
        return { success: true, extensions: await this.buildSnapshot() };
    }

    async flush() {
        if (!this.enabled()) return;
        if (this.flushing) {
            this.rerun = true;
            return;
        }
        this.flushing = true;
        try {
            const extensions = await this.buildSnapshot();
            for (const entry of extensions) {
                const key = `${entry.state}\u0000${entry.status_label}`;
                if (this.lastStates.get(entry.extension) === key) continue;
                this.lastStates.set(entry.extension, key);
                this.broadcast({
                    extension: entry.extension,
                    state: entry.state,
                    status_label: entry.status_label,
                    since: entry.since
                });
            }
        } finally {
            this.flushing = false;
            if (this.rerun) {
                this.rerun = false;
                this.scheduleBroadcast();
            }
        }
    }
}

module.exports = {
    AppPresenceService,
    parseDndOutput,
    computePresenceState
};
