'use strict';

/**
 * Desktop app features (live presence + call waiting).
 *
 * The stored settings row is the single source of truth for the desktop app
 * contract. `managed_cw` records only the extensions this feature itself put
 * into AstDB `CW`, so disabling the feature never clears a call-waiting
 * setting an administrator made elsewhere.
 *
 * Pure helpers live here so validation, the CW reconcile plan and the presence
 * state machine are testable without Asterisk or MariaDB.
 */

const ASTERISK_BIN = process.env.ASTERISK_BIN || '/usr/sbin/asterisk';
const TABLE = '`asterisk`.`sokrat_app_features`';
const EXTENSION_RE = /^\d{1,12}$/;

function defaultAppFeatures() {
    return {
        presence: {
            enabled: true,
            show_away_reason: true
        },
        call_waiting: {
            enabled: false,
            extensions: [],
            actions: {
                transfer: true,
                decline: true,
                voicemail: true
            }
        },
        managed_cw: []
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

function normalizeExtensionList(value, options = {}) {
    const list = value === undefined || value === null
        ? []
        : (Array.isArray(value) ? value : [value]);
    const seen = new Set();
    const result = [];
    for (const raw of list) {
        const ext = String(raw == null ? '' : raw).trim();
        if (!EXTENSION_RE.test(ext)) {
            throw new AppFeaturesError(`Invalid extension "${ext}". Extensions must be digits.`, 'invalid_extensions');
        }
        if (seen.has(ext)) continue;
        if (options.validExtensions && !options.validExtensions.has(ext)) {
            throw new AppFeaturesError(`Extension ${ext} does not exist.`, 'invalid_extensions');
        }
        seen.add(ext);
        result.push(ext);
    }
    return result;
}

/**
 * Validate a settings payload and return the canonical stored shape.
 * `managed_cw` is never accepted from the client.
 */
function parseAppFeatures(input, options = {}) {
    const payload = input == null ? {} : input;
    if (!plainObject(payload)) {
        throw new AppFeaturesError('Features payload must be an object.', 'invalid_app_features');
    }
    const presenceIn = plainObject(payload.presence) ? payload.presence : {};
    const cwIn = plainObject(payload.call_waiting) ? payload.call_waiting : {};
    const actionsIn = plainObject(cwIn.actions) ? cwIn.actions : {};
    const defaults = defaultAppFeatures();

    const validExtensions = options.validExtensions
        ? new Set(Array.from(options.validExtensions, (ext) => String(ext).trim()).filter(Boolean))
        : null;

    return {
        presence: {
            enabled: readBoolean(presenceIn.enabled, defaults.presence.enabled, 'presence.enabled'),
            show_away_reason: readBoolean(
                presenceIn.show_away_reason,
                defaults.presence.show_away_reason,
                'presence.show_away_reason'
            )
        },
        call_waiting: {
            enabled: readBoolean(cwIn.enabled, defaults.call_waiting.enabled, 'call_waiting.enabled'),
            extensions: normalizeExtensionList(cwIn.extensions, {
                validExtensions: options.allowUnknownExtensions ? null : validExtensions
            }),
            actions: {
                transfer: readBoolean(actionsIn.transfer, defaults.call_waiting.actions.transfer, 'call_waiting.actions.transfer'),
                decline: readBoolean(actionsIn.decline, defaults.call_waiting.actions.decline, 'call_waiting.actions.decline'),
                voicemail: readBoolean(actionsIn.voicemail, defaults.call_waiting.actions.voicemail, 'call_waiting.actions.voicemail')
            }
        },
        managed_cw: []
    };
}

/**
 * Which AstDB CW keys this feature must add/remove.
 * Desired = the configured extensions only while the feature is enabled.
 */
function planCallWaitingReconcile(managedCw, settings) {
    const desired = settings && settings.call_waiting && settings.call_waiting.enabled
        ? normalizeExtensionList(settings.call_waiting.extensions, { allowUnknownExtensions: true })
        : [];
    const managed = new Set(normalizeExtensionList(managedCw, { allowUnknownExtensions: true }));
    const desiredSet = new Set(desired);
    return {
        put: desired.filter((ext) => !managed.has(ext)),
        del: Array.from(managed).filter((ext) => !desiredSet.has(ext)),
        managed: desired.slice()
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
            const parsed = parseAppFeatures(stored, { allowUnknownExtensions: true });
            const managed = normalizeExtensionList(stored.managed_cw, { allowUnknownExtensions: true });
            parsed.managed_cw = managed;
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

    async listExtensions() {
        const [rows] = await this.pool.query(
            'SELECT extension FROM `asterisk`.`users` WHERE extension IS NOT NULL AND extension <> \'\' ' +
            'UNION SELECT id AS extension FROM `asterisk`.`devices` WHERE id IS NOT NULL AND id <> \'\''
        );
        return new Set((rows || []).map((row) => String(row.extension || '').trim()).filter((ext) => EXTENSION_RE.test(ext)));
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

    async runCwCommand(ext, put) {
        if (!EXTENSION_RE.test(String(ext || ''))) {
            return `skipped invalid extension ${ext}`;
        }
        const command = put
            ? `database put CW ${ext} ENABLED`
            : `database del CW ${ext}`;
        try {
            const output = await this.execFileAsync(this.asteriskBin, ['-rx', command]);
            const text = String(output || '').trim();
            if (/\b(?:error|failed|unable|invalid)\b/i.test(text)) return text;
            return null;
        } catch (error) {
            return (error && error.message) || `Failed: ${command}`;
        }
    }

    async applyCallWaitingPlan(plan) {
        const warnings = [];
        const failedPut = new Set();
        const failedDel = new Set();
        for (const ext of plan.put) {
            const warning = await this.runCwCommand(ext, true);
            if (warning) {
                failedPut.add(ext);
                warnings.push(`put CW ${ext}: ${warning}`);
            }
        }
        for (const ext of plan.del) {
            const warning = await this.runCwCommand(ext, false);
            if (warning) {
                failedDel.add(ext);
                warnings.push(`del CW ${ext}: ${warning}`);
            }
        }
        return { warnings, failedPut, failedDel };
    }

    /** Managed list after a failed apply: failed puts retry, failed dels stay managed. */
    static settleManaged(plan, result) {
        const managed = plan.managed.filter((ext) => !result.failedPut.has(ext));
        for (const ext of result.failedDel) {
            if (!managed.includes(ext)) managed.push(ext);
        }
        return managed;
    }

    async start() {
        const settings = await this.load(true);
        const plan = planCallWaitingReconcile(settings.managed_cw, settings);
        const result = await this.applyCallWaitingPlan(plan);
        const managed = AppFeaturesService.settleManaged(plan, result);
        const changed = managed.length !== (settings.managed_cw || []).length ||
            managed.some((ext, index) => ext !== settings.managed_cw[index]);
        if (changed) {
            settings.managed_cw = managed;
            await this.save(settings);
        }
        if (result.warnings.length) console.error('[app-features] CW reconcile:', result.warnings.join('; '));
        return { settings, plan, warnings: result.warnings };
    }

    async update(input) {
        const validExtensions = await this.listExtensions();
        const parsed = parseAppFeatures(input, { validExtensions });
        const current = await this.load(true);
        const plan = planCallWaitingReconcile(current.managed_cw, parsed);
        const result = await this.applyCallWaitingPlan(plan);
        parsed.managed_cw = AppFeaturesService.settleManaged(plan, result);
        await this.save(parsed);
        return { settings: parsed, plan, warnings: result.warnings };
    }
}

module.exports = {
    ASTERISK_BIN,
    AppFeaturesError,
    defaultAppFeatures,
    parseAppFeatures,
    planCallWaitingReconcile,
    computePresenceState,
    mailboxEnabled,
    AppFeaturesService
};
