'use strict';

/*
 * Calls that reached voicemail but left no message.
 *
 * Every call that reaches the VoiceMail() app has a CDR row with
 * lastapp='VoiceMail' and lastdata like "150@default,b". A message left on
 * that call has the same caller channel (callerchan) and an origtime inside
 * the call. A call with no such message means the caller hung up before the
 * beep, or left a message too short for Asterisk to keep.
 *
 * Messages can later be deleted (retention purge, phone voicemail menu), so
 * each call -> message match is stored the first time it is seen; a stored
 * match keeps the call out of the "no message" list for good.
 */

const fs = require('node:fs');
const path = require('node:path');

const MATCH_TABLE = '`asteriskcdrdb`.`voicemail_call_matches`';
// origtime is stamped when recording starts: after the greeting and beep.
const MATCH_EARLY_SLACK_S = 5;
const MATCH_LATE_SLACK_S = 60;

function parseVoicemailTarget(lastdata) {
    const raw = String(lastdata || '').trim();
    if (!raw) return null;
    const [boxes, options = ''] = raw.split(',');
    const first = (boxes || '').split('&')[0].trim();
    const m = first.match(/^([0-9A-Za-z_*#-]+)(?:@([A-Za-z0-9_-]+))?$/);
    if (!m) return null;
    const opt = options.toLowerCase();
    const reason = opt.includes('b') ? 'busy' : opt.includes('u') ? 'unavailable' : null;
    return { mailbox: m[1], context: m[2] || 'default', reason };
}

function cleanCallerId(value) {
    return String(value || '').replace(/"/g, '').trim();
}

function parseMessageTxt(file) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (_) { return null; }
    const meta = {};
    for (const line of text.split(/\r?\n/)) {
        const i = line.indexOf('=');
        if (i > 0 && !line.startsWith(';')) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
    return meta;
}

// Every saved message in every folder (INBOX, Old, Urgent, custom folders).
function listMessageRefs(vmRoot) {
    const refs = [];
    let boxes = [];
    try { boxes = fs.readdirSync(vmRoot, { withFileTypes: true }).filter(d => d.isDirectory()); } catch (_) { return refs; }
    for (const box of boxes) {
        let folders = [];
        try { folders = fs.readdirSync(path.join(vmRoot, box.name), { withFileTypes: true }).filter(d => d.isDirectory() && d.name !== 'tmp'); } catch (_) { continue; }
        for (const folder of folders) {
            const dir = path.join(vmRoot, box.name, folder.name);
            let files = [];
            try { files = fs.readdirSync(dir).filter(f => f.endsWith('.txt')); } catch (_) { continue; }
            for (const f of files) {
                const meta = parseMessageTxt(path.join(dir, f));
                if (!meta) continue;
                refs.push({
                    mailbox: box.name,
                    msgId: meta.msg_id || `${box.name}/${folder.name}/${f}`,
                    origtime: parseInt(meta.origtime, 10) || 0,
                    callerchan: meta.callerchan || '',
                    callerid: cleanCallerId(meta.callerid)
                });
            }
        }
    }
    return refs;
}

function callerNumber(callerid) {
    const m = String(callerid || '').match(/<([^>]*)>/);
    return (m ? m[1] : String(callerid || '')).trim();
}

function findMessageFor(attempt, refs) {
    const start = attempt.startS - MATCH_EARLY_SLACK_S;
    const end = attempt.startS + attempt.duration + MATCH_LATE_SLACK_S;
    const inWindow = refs.filter(r => r.mailbox === attempt.mailbox && r.origtime >= start && r.origtime <= end);
    return inWindow.find(r => r.callerchan && r.callerchan === attempt.channel)
        // Older messages may lack callerchan: fall back to the caller number.
        || inWindow.find(r => !r.callerchan && callerNumber(r.callerid) && callerNumber(r.callerid) === attempt.src)
        || null;
}

async function ensureMatchTable(pool) {
    await pool.query(`CREATE TABLE IF NOT EXISTS ${MATCH_TABLE} (
        uniqueid VARCHAR(150) NOT NULL PRIMARY KEY,
        mailbox VARCHAR(40) NOT NULL,
        msg_id VARCHAR(80) NOT NULL,
        matched_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
}

async function fetchAttempts(pool, sinceDate) {
    const [rows] = await pool.query(
        `SELECT uniqueid, calldate, UNIX_TIMESTAMP(calldate) AS start_s, src, clid, channel, lastdata, duration, billsec
           FROM \`asteriskcdrdb\`.\`cdr\`
          WHERE lastapp = 'VoiceMail' AND calldate >= ?
          ORDER BY calldate DESC`,
        [sinceDate]
    );
    const seen = new Map();
    for (const row of rows) {
        const target = parseVoicemailTarget(row.lastdata);
        if (!target || target.context !== 'default') continue;
        const prev = seen.get(row.uniqueid);
        // One entry per call: keep the longest segment.
        if (prev && prev.duration >= (Number(row.duration) || 0)) continue;
        seen.set(row.uniqueid, {
            uniqueid: String(row.uniqueid),
            mailbox: target.mailbox,
            reason: target.reason,
            startS: Number(row.start_s) || 0,
            duration: Number(row.duration) || 0,
            billsec: Number(row.billsec) || 0,
            channel: String(row.channel || ''),
            src: String(row.src || '').trim(),
            callerid: cleanCallerId(row.clid) || String(row.src || '')
        });
    }
    return [...seen.values()];
}

/**
 * Calls that reached voicemail without leaving a message, newest first.
 * Records new call -> message matches as a side effect.
 */
async function listNoMessageCalls(pool, { vmRoot, sinceDate }) {
    await ensureMatchTable(pool);
    const attempts = await fetchAttempts(pool, sinceDate);
    if (!attempts.length) return [];

    const [matchedRows] = await pool.query(`SELECT uniqueid FROM ${MATCH_TABLE} WHERE uniqueid IN (?)`, [attempts.map(a => a.uniqueid)]);
    const matched = new Set(matchedRows.map(r => String(r.uniqueid)));
    const refs = listMessageRefs(vmRoot);

    const newMatches = [];
    const noMessage = [];
    for (const attempt of attempts) {
        if (matched.has(attempt.uniqueid)) continue;
        const ref = findMessageFor(attempt, refs);
        if (ref) newMatches.push([attempt.uniqueid, attempt.mailbox, String(ref.msgId).slice(0, 80)]);
        else noMessage.push(attempt);
    }
    if (newMatches.length) {
        await pool.query(`INSERT IGNORE INTO ${MATCH_TABLE} (uniqueid, mailbox, msg_id) VALUES ?`, [newMatches]);
    }

    return noMessage.map(a => ({
        kind: 'no_message',
        id: 'nm_' + a.uniqueid.replace(/[^0-9A-Za-z_-]/g, '_'),
        uniqueid: a.uniqueid,
        mailbox: a.mailbox,
        callerid: a.callerid,
        origtime: a.startS * 1000,
        duration: a.billsec,
        reason: a.reason,
        wavFile: null,
        transcript: ''
    }));
}

function normalizeEntryType(value) {
    return ['all', 'message', 'no_message'].includes(value) ? value : null;
}

module.exports = {
    parseVoicemailTarget,
    listMessageRefs,
    findMessageFor,
    listNoMessageCalls,
    normalizeEntryType,
    MATCH_TABLE
};
