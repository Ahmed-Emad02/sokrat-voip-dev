'use strict';

/**
 * Desktop app features (live presence).
 *
 * The stored settings row is the single source of truth for the desktop app
 * contract. Presence states are pure functions so they stay testable without
 * Asterisk or MariaDB.
 */

const ASTERISK_BIN = process.env.ASTERISK_BIN || '/usr/sbin/asterisk';
const TABLE = '`asterisk`.`sokrat_app_features`';
const EXTENSION_RE = /^\d{1,12}$/;

function defaultAppFeatures() {
    return {
        presence: {
            enabled: true,
            show_away_reason: true
        }
    };
}

class AppFeaturesError extends Error {
    constructor(message, code = 'invalid_app_features', statusCode = 400) {
        super(message);
        this.name = 'AppFeaturesError';
        this.code = code;
        this.statusCode = statusCode;
    }
}

function plainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function readBoolean(value, fallback, label) {
    if (value === undefined || value === null) return fallback;
    if (typeof value === 'boolean') return value;
    if (value === 1 || value === '1' || value === 'true') return true;
    if (value === 0 || value === '0' || value === 'false') return false;
    throw new AppFeaturesError(`${label} must be a boolean.`, 'invalid_app_features');
}

/**
 * Validate a settings payload and return the canonical stored shape. Older
 * rows may still carry `call_waiting` / `managed_cw`; they are dropped.
 */
function parseAppFeatures(input) {
    const payload = input == null ? {} : input;
    if (!plainObject(payload)) {
        throw new AppFeaturesError('Features payload must be an object.', 'invalid_app_features');
    }
    const presenceIn = plainObject(payload.presence) ? payload.presence : {};
    const defaults = defaultAppFeatures();

    return {
        presence: {
            enabled: readBoolean(presenceIn.enabled, defaults.presence.enabled, 'presence.enabled'),
            show_away_reason: readBoolean(
                presenceIn.show_away_reason,
                defaults.presence.show_away_reason,
                'presence.show_away_reason'
            )
        }
    };
}

/**
 * Precedence: offline > on_call > ringing > dnd > away > available.
 */
function computePresenceState(input = {}) {
    if (!input.online) return 'offline';
    const callState = String(input.callState || '').trim().toLowerCase();
    if (callState === 'in call' || callState === 'incall' || callState === 'up' || callState === 'talking') {
        return 'on_call';
    }
    if (callState === 'ringing' || callState === 'ring' || callState === 'connecting' ||
        callState === 'connecting...' || callState === 'dialing') {
        return 'ringing';
    }
    if (input.dnd) return 'dnd';
    const agentStatus = String(input.agentStatus || '').trim().toLowerCase();
    if (agentStatus && agentStatus !== 'available') return 'away';
    return 'available';
}

/** FreePBX stores `novm` (or an empty value) for extensions without a mailbox. */
function mailboxEnabled(value) {
    const voicemail = String(value == null ? '' : value).trim().toLowerCase();
    return Boolean(voicemail) && voicemail !== 'novm';
}

class AppFeaturesService {
    constructor(options = {}) {
        this.pool = options.pool;
        this.execFileAsync = options.execFileAsync;
        this.asteriskBin = options.asteriskBin || ASTERISK_BIN;
        this.table = options.table || TABLE;
        this.onSettingsChanged = typeof options.onSettingsChanged === 'function'
            ? options.onSettingsChanged
            : null;
        this.cached = null;
        this.loading = null;
    }

    async ensureSchema() {
        await this.pool.query(
            `CREATE TABLE IF NOT EXISTS ${this.table} (` +
            'id TINYINT UNSIGNED NOT NULL PRIMARY KEY, ' +
            'features_json LONGTEXT NOT NULL, ' +
            'updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP' +
            ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4'
        );
    }

    async load(force = false) {
        if (!force && this.cached) return this.cached;
        if (this.loading) return this.loading;
        this.loading = (async () => {
            await this.ensureSchema();
            const [rows] = await this.pool.query(
                `SELECT features_json FROM ${this.table} WHERE id = 1 LIMIT 1`
            );
            if (!rows || rows.length === 0) {
                const defaults = defaultAppFeatures();
                await this.save(defaults);
                return defaults;
            }
            let stored = {};
            try {
                stored = JSON.parse(rows[0].features_json || '{}');
            } catch (_) {
                stored = {};
            }
            const parsed = parseAppFeatures(stored);
            this.cached = parsed;
            return parsed;
        })().finally(() => {
            this.loading = null;
        });
        return this.loading;
    }

    getCached() {
        return this.cached || defaultAppFeatures();
    }

    async save(settings) {
        const rows = await this.pool.query(
            `INSERT INTO ${this.table} (id, features_json) VALUES (1, ?) ` +
            'ON DUPLICATE KEY UPDATE features_json = VALUES(features_json)',
            [JSON.stringify(settings)]
        );
        this.cached = settings;
        if (this.onSettingsChanged) {
            try { this.onSettingsChanged(settings); } catch (_) {}
        }
        return rows;
    }

    async hasVoicemail(extension) {
        const ext = String(extension || '').trim();
        if (!EXTENSION_RE.test(ext)) return false;
        try {
            const [rows] = await this.pool.query(
                'SELECT voicemail FROM `asterisk`.`users` WHERE extension = ? LIMIT 1',
                [ext]
            );
            return rows && rows.length ? mailboxEnabled(rows[0].voicemail) : false;
        } catch (_) {
            return false;
        }
    }

    async start() {
        return { settings: await this.load(true) };
    }

    async update(input) {
        const parsed = parseAppFeatures(input);
        await this.save(parsed);
        return { settings: parsed, warnings: [] };
    }
}

module.exports = {
    ASTERISK_BIN,
    AppFeaturesError,
    defaultAppFeatures,
    parseAppFeatures,
    computePresenceState,
    mailboxEnabled,
    AppFeaturesService
};
