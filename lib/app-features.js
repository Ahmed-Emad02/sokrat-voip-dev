'use strict';

/**
 * Desktop app features: live presence.
 *
 * Presence is always on for the desktop app; there is no settings page. The
 * only switches the app reads (`GET /api/extension/v1/app-features`) are the
 * constants below, so an older app keeps its defaults and a newer one never
 * has to degrade.
 *
 * The state machine stays pure so it is testable without Asterisk or MariaDB.
 */

const EXTENSION_RE = /^\d{1,12}$/;

/** What the desktop app is told on every signed app-features read. */
const APP_FEATURES = {
    presence: {
        enabled: true,
        show_away_reason: true
    }
};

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

/** Whether an extension has a mailbox the voicemail deflect can target. */
async function hasVoicemail(pool, extension) {
    const ext = String(extension || '').trim();
    if (!EXTENSION_RE.test(ext)) return false;
    try {
        const [rows] = await pool.query(
            'SELECT voicemail FROM `asterisk`.`users` WHERE extension = ? LIMIT 1',
            [ext]
        );
        return rows && rows.length ? mailboxEnabled(rows[0].voicemail) : false;
    } catch (_) {
        return false;
    }
}

module.exports = {
    APP_FEATURES,
    EXTENSION_RE,
    computePresenceState,
    mailboxEnabled,
    hasVoicemail
};
