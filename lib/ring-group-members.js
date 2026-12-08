'use strict';

/**
 * Ring group members are stored as one `-`-joined string in
 * `asterisk.ringgroups.grplist`.
 *
 * FreePBX ships that column as VARCHAR(255), which caps a group at 64
 * three-digit or 51 four-digit extensions. backend/install_db.sql widens it to
 * VARCHAR(1024); this module is the single place that decides whether a list
 * fits, so the API, the installer and the tenant sync all report the same
 * bound instead of letting MySQL strict mode fail the write with
 * ER_DATA_TOO_LONG (which the routes would surface as a 500).
 */

const MAX_GRPLIST_CHARS = 1024;

/** Normalise any accepted shape (array, `-`/`,`/`;`/whitespace separated) to `-`. */
function formatMembers(value) {
    const parts = Array.isArray(value)
        ? value
        : String(value == null ? '' : value).split(/[\r\n,;\s]+/);
    const seen = new Set();
    for (const part of parts) {
        for (const member of String(part == null ? '' : part).split(/-+/)) {
            const extension = member.trim();
            if (extension) seen.add(extension);
        }
    }
    return [...seen].join('-');
}

/** Members in a stored/`-`-joined value. */
function memberCount(value) {
    const formatted = formatMembers(value);
    return formatted ? formatted.split('-').length : 0;
}

/**
 * @returns {{ ok: boolean, formatted: string, count: number, error?: string }}
 */
function validateMembers(value, maxChars = MAX_GRPLIST_CHARS) {
    const formatted = formatMembers(value);
    const count = formatted ? formatted.split('-').length : 0;
    if (formatted.length > maxChars) {
        return {
            ok: false,
            formatted,
            count,
            error: `Member list is too long: ${count} extensions need ${formatted.length} characters and a ring group allows ${maxChars}. `
                + 'Remove extensions, or split the group.'
        };
    }
    return { ok: true, formatted, count };
}

module.exports = { MAX_GRPLIST_CHARS, formatMembers, memberCount, validateMembers };
