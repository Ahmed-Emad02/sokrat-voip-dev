'use strict';

/**
 * Custom contact fields.
 *
 * The contacts themselves live in Issabel's SQLite address book, whose schema
 * belongs to FreePBX and must not be altered. Extra fields therefore live in
 * MySQL, keyed by the SQLite contact id, with a definition table that decides
 * the label, order, whether the field is a column in the dashboard and whether
 * the desktop app shows it on an incoming call.
 *
 * Definitions are configured by the root user only; values are ordinary
 * contact data and follow the contact-edit permission.
 */

const KEY_RE = /^[a-z][a-z0-9_]{0,31}$/;
const MAX_VALUE_LENGTH = 500;
const MAX_DEFINITIONS = 30;

const TABLE_SQL = [
    `CREATE TABLE IF NOT EXISTS \`sokrat_contact_field_defs\` (
        \`field_key\` VARCHAR(32) NOT NULL,
        \`label_en\` VARCHAR(80) NOT NULL,
        \`label_ar\` VARCHAR(80) NOT NULL,
        \`sort_order\` INT NOT NULL DEFAULT 0,
        \`show_column\` TINYINT(1) NOT NULL DEFAULT 1,
        \`show_in_app\` TINYINT(1) NOT NULL DEFAULT 1,
        \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (\`field_key\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    `CREATE TABLE IF NOT EXISTS \`sokrat_contact_field_values\` (
        \`contact_id\` VARCHAR(32) NOT NULL,
        \`field_key\` VARCHAR(32) NOT NULL,
        \`value\` VARCHAR(500) NOT NULL DEFAULT '',
        \`updated_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (\`contact_id\`, \`field_key\`),
        KEY \`idx_sokrat_contact_field_values_key\` (\`field_key\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
];

function fieldError(message, statusCode = 422) {
    const error = new Error(message);
    error.statusCode = statusCode;
    error.code = 'contact_field_error';
    return error;
}

function normalizeKey(value) {
    return String(value || '').trim().toLowerCase();
}

function normalizeText(value, fallback = '') {
    const text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
    return text.slice(0, 80) || fallback;
}

function toBool(value, fallback = true) {
    if (value === undefined || value === null || value === '') return fallback;
    return value === true || value === 1 || value === '1' || value === 'true' || value === 'on';
}

function mapDefinition(row) {
    return {
        key: String(row.field_key),
        label_en: String(row.label_en || row.field_key),
        label_ar: String(row.label_ar || row.label_en || row.field_key),
        sort_order: Number(row.sort_order) || 0,
        show_column: Number(row.show_column) === 1,
        show_in_app: Number(row.show_in_app) === 1
    };
}

class ContactFieldService {
    constructor({ db } = {}) {
        if (!db) throw new Error('ContactFieldService requires a database pool');
        this.db = db;
    }

    async ensureSchema() {
        for (const sql of TABLE_SQL) await this.db.query(sql);
        return true;
    }

    async listDefinitions() {
        const [rows] = await this.db.query(
            'SELECT field_key, label_en, label_ar, sort_order, show_column, show_in_app FROM sokrat_contact_field_defs ORDER BY sort_order ASC, field_key ASC'
        );
        return (rows || []).map(mapDefinition);
    }

    /** Definitions the desktop app should render on an incoming call. */
    async listAppDefinitions() {
        const definitions = await this.listDefinitions();
        return definitions.filter((definition) => definition.show_in_app);
    }

    async saveDefinition(input = {}) {
        const key = normalizeKey(input.key);
        if (!KEY_RE.test(key)) {
            throw fieldError('Field key must be lowercase letters, digits or underscore, starting with a letter.');
        }
        const label_en = normalizeText(input.label_en, key);
        const label_ar = normalizeText(input.label_ar, label_en);
        const existing = await this.getDefinition(key);
        const [countRows] = await this.db.query('SELECT COUNT(*) AS total FROM sokrat_contact_field_defs');
        if (!existing && Number(countRows?.[0]?.total || 0) >= MAX_DEFINITIONS) {
            throw fieldError(`At most ${MAX_DEFINITIONS} custom fields are supported.`, 409);
        }
        const sortOrder = input.sort_order != null
            ? Number(input.sort_order) || 0
            : (existing ? existing.sort_order : (Number(countRows?.[0]?.total || 0) + 1));
        const showColumn = toBool(input.show_column, existing ? existing.show_column : true);
        const showInApp = toBool(input.show_in_app, existing ? existing.show_in_app : true);

        await this.db.query(
            `INSERT INTO sokrat_contact_field_defs (field_key, label_en, label_ar, sort_order, show_column, show_in_app)
             VALUES (?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE label_en = VALUES(label_en), label_ar = VALUES(label_ar),
                 sort_order = VALUES(sort_order), show_column = VALUES(show_column), show_in_app = VALUES(show_in_app)`,
            [key, label_en, label_ar, sortOrder, showColumn ? 1 : 0, showInApp ? 1 : 0]
        );
        return this.getDefinition(key);
    }

    async getDefinition(key) {
        const [rows] = await this.db.query(
            'SELECT field_key, label_en, label_ar, sort_order, show_column, show_in_app FROM sokrat_contact_field_defs WHERE field_key = ? LIMIT 1',
            [normalizeKey(key)]
        );
        return rows && rows[0] ? mapDefinition(rows[0]) : null;
    }

    async deleteDefinition(key) {
        const fieldKey = normalizeKey(key);
        await this.db.query('DELETE FROM sokrat_contact_field_defs WHERE field_key = ?', [fieldKey]);
        await this.db.query('DELETE FROM sokrat_contact_field_values WHERE field_key = ?', [fieldKey]);
        return { success: true, key: fieldKey };
    }

    /** Values for one contact as `{ field_key: value }`. */
    async getContactValues(contactId) {
        const id = String(contactId || '').trim();
        if (!id) return {};
        const [rows] = await this.db.query(
            'SELECT field_key, value FROM sokrat_contact_field_values WHERE contact_id = ?',
            [id]
        );
        const values = {};
        for (const row of rows || []) values[String(row.field_key)] = String(row.value || '');
        return values;
    }

    /**
     * Replace the custom values of one contact. Keys that are not defined are
     * ignored, so a stale app cannot create orphan columns.
     */
    async setContactValues(contactId, values = {}) {
        const id = String(contactId || '').trim();
        if (!id) throw fieldError('A contact id is required.');
        const definitions = await this.listDefinitions();
        const known = new Map(definitions.map((definition) => [definition.key, definition]));
        const entries = Object.entries(values || {})
            .map(([key, value]) => [normalizeKey(key), String(value == null ? '' : value).trim().slice(0, MAX_VALUE_LENGTH)])
            .filter(([key]) => known.has(key));

        for (const [key, value] of entries) {
            if (!value) {
                await this.db.query(
                    'DELETE FROM sokrat_contact_field_values WHERE contact_id = ? AND field_key = ?',
                    [id, key]
                );
                continue;
            }
            await this.db.query(
                `INSERT INTO sokrat_contact_field_values (contact_id, field_key, value) VALUES (?, ?, ?)
                 ON DUPLICATE KEY UPDATE value = VALUES(value)`,
                [id, key, value]
            );
        }
        return this.getContactValues(id);
    }

    /** Values for many contacts at once: `Map<contactId, { key: value }>`. */
    async getValuesForContacts(contactIds) {
        const ids = [...new Set((contactIds || []).map((id) => String(id || '').trim()).filter(Boolean))];
        const map = new Map();
        if (!ids.length) return map;
        const placeholders = ids.map(() => '?').join(',');
        const [rows] = await this.db.query(
            `SELECT contact_id, field_key, value FROM sokrat_contact_field_values WHERE contact_id IN (${placeholders})`,
            ids
        );
        for (const row of rows || []) {
            const id = String(row.contact_id);
            const current = map.get(id) || {};
            current[String(row.field_key)] = String(row.value || '');
            map.set(id, current);
        }
        return map;
    }

    /** Attach `fields` to contact rows without a query per contact. */
    async attachFields(contacts = []) {
        const values = await this.getValuesForContacts(contacts.map((contact) => contact.id));
        return contacts.map((contact) => ({
            ...contact,
            fields: values.get(String(contact.id)) || {}
        }));
    }
}

module.exports = {
    ContactFieldService,
    TABLE_SQL,
    KEY_RE,
    MAX_VALUE_LENGTH,
    MAX_DEFINITIONS
};
