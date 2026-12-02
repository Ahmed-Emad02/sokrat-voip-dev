'use strict';

/**
 * Per-extension SMS history removal for the desktop app.
 *
 * The SMS inbox is shared (sms_inbox.json, also shown on the dashboard), so an
 * agent "removing" a conversation in the app must not delete it for everyone.
 * Instead the message ids are hidden for that extension only. A new message
 * from the same number has a new id and shows up again.
 */

const TABLE = '`asterisk`.`sokrat_sms_hidden`';
const MAX_IDS = 2000;

async function ensureSchema(pool) {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS ${TABLE} (
            extension VARCHAR(20) NOT NULL,
            message_id VARCHAR(64) NOT NULL,
            hidden_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (extension, message_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `);
}

async function hiddenIds(pool, extension) {
    const [rows] = await pool.query(`SELECT message_id FROM ${TABLE} WHERE extension = ?`, [String(extension)]);
    return new Set((rows || []).map((row) => String(row.message_id)));
}

async function hideMessages(pool, extension, ids) {
    const list = [...new Set((ids || []).map((id) => String(id || '').trim()).filter((id) => id && id.length <= 64))]
        .slice(0, MAX_IDS);
    if (!list.length) return 0;
    const values = list.map((id) => [String(extension), id]);
    await pool.query(`INSERT IGNORE INTO ${TABLE} (extension, message_id) VALUES ?`, [values]);
    return list.length;
}

function smsDigits(value) {
    return String(value || '').replace(/[^\d]/g, '');
}

/** Same matching the app uses: equal digits, or one ends with the other. */
function samePeer(a, b) {
    const da = smsDigits(a);
    const db = smsDigits(b);
    if (!da || !db) return String(a || '') === String(b || '');
    if (da === db) return true;
    const shorter = da.length < db.length ? da : db;
    // Require a meaningful overlap so "1" never matches every number.
    return shorter.length >= 7 && (da.endsWith(db) || db.endsWith(da));
}

function messagePeer(message) {
    return message && message.direction === 'outgoing'
        ? (message.recipient || message.endpoint || '')
        : (message && (message.sender || message.endpoint)) || '';
}

module.exports = { ensureSchema, hiddenIds, hideMessages, samePeer, messagePeer };
