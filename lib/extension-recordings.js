'use strict';

/**
 * Call recordings for the desktop app (signed extension API).
 *
 * The app knows a call by its history entry (end time, number, talk time),
 * not by an Asterisk uniqueid, so the lookup matches the extension's own CDR
 * rows around that time and then takes the recording from any leg of the same
 * call (a queue or trunk leg often holds the file). Every read is gated on the
 * `show_recordings` extension policy and on the call involving the extension.
 */

const path = require('path');

const LOOKUP_BEFORE_MS = 6 * 60 * 1000; // ringing + signature clock skew
const LOOKUP_AFTER_MS = 6 * 60 * 1000;

function ownershipSql(alias = 'c') {
    return `(${alias}.src = ? OR ${alias}.dst = ? OR ${alias}.channel LIKE ? OR ${alias}.channel LIKE ?
             OR ${alias}.dstchannel LIKE ? OR ${alias}.dstchannel LIKE ?)`;
}

function ownershipParams(extension) {
    const ext = String(extension);
    return [ext, ext, `SIP/${ext}-%`, `PJSIP/${ext}-%`, `SIP/${ext}-%`, `PJSIP/${ext}-%`];
}

async function recordingsAllowed(pool, extension) {
    const [rows] = await pool.query(
        'SELECT COALESCE(show_recordings, 0) AS show_recordings FROM `asterisk`.`extension_policies` WHERE extension = ? LIMIT 1',
        [String(extension)]
    );
    return Boolean(rows && rows[0] && Number(rows[0].show_recordings) === 1);
}

/**
 * Best-matching call of `extension` that ended around `time`.
 * `variants` are the accepted spellings of the other party's number ([] for a
 * call without a number). Returns the CDR row or null.
 */
async function findExtensionCall(pool, { extension, time, durationSec, variants }) {
    const end = Number(time);
    if (!Number.isFinite(end) || end <= 0) return null;
    const talkMs = Math.max(0, Number(durationSec) || 0) * 1000;
    const from = new Date(end - talkMs - LOOKUP_BEFORE_MS);
    const to = new Date(end + LOOKUP_AFTER_MS);
    const list = Array.isArray(variants) ? variants.filter(Boolean) : [];
    const phoneSql = list.length ? 'AND (c.src IN (?) OR c.dst IN (?) OR c.cnum IN (?) OR c.did IN (?))' : '';
    const params = [from, to, ...ownershipParams(extension)];
    if (list.length) params.push(list, list, list, list);
    const [rows] = await pool.query(
        `SELECT c.calldate, c.duration, c.billsec, c.uniqueid, c.linkedid, c.recordingfile,
                c.dstchannel, c.lastdata, c.disposition
           FROM \`asteriskcdrdb\`.\`cdr\` c
          WHERE c.calldate BETWEEN ? AND ?
            AND ${ownershipSql('c')}
            ${phoneSql}
          ORDER BY c.calldate DESC
          LIMIT 50`,
        params
    );
    let best = null;
    let bestScore = Infinity;
    for (const row of rows || []) {
        const started = new Date(row.calldate).getTime();
        const ended = started + (Number(row.duration) || 0) * 1000;
        // The app writes the entry when the call ends; prefer the closest end
        // time, and the leg whose talk time matches the app's.
        const score = Math.abs(ended - end) + Math.abs((Number(row.billsec) || 0) * 1000 - talkMs) / 4;
        if (score < bestScore) {
            best = row;
            bestScore = score;
        }
    }
    return best;
}

/** The leg of the same call that carries a recording file, if any. */
async function findRecordingLeg(pool, row) {
    if (!row) return null;
    if (row.recordingfile && String(row.recordingfile).trim()) return row;
    const linked = String(row.linkedid || row.uniqueid || '');
    if (!linked) return null;
    const [legs] = await pool.query(
        `SELECT uniqueid, linkedid, billsec, recordingfile
           FROM \`asteriskcdrdb\`.\`cdr\`
          WHERE (linkedid = ? OR uniqueid = ?) AND recordingfile IS NOT NULL AND recordingfile != ''
          ORDER BY billsec DESC
          LIMIT 1`,
        [linked, linked]
    );
    return legs && legs[0] ? legs[0] : null;
}

/** Does `uniqueid` (a recording leg) belong to a call the extension was on? */
async function extensionOwnsRecording(pool, extension, uniqueid) {
    const id = String(uniqueid || '').trim();
    if (!id || id.length > 64) return null;
    const [target] = await pool.query(
        `SELECT uniqueid, linkedid, recordingfile
           FROM \`asteriskcdrdb\`.\`cdr\`
          WHERE uniqueid = ? AND recordingfile IS NOT NULL AND recordingfile != ''
          LIMIT 1`,
        [id]
    );
    if (!target || !target[0]) return null;
    const linked = String(target[0].linkedid || target[0].uniqueid);
    const [own] = await pool.query(
        `SELECT 1 FROM \`asteriskcdrdb\`.\`cdr\` c
          WHERE (c.uniqueid = ? OR c.linkedid = ?)
            AND ${ownershipSql('c')}
          LIMIT 1`,
        [id, linked, ...ownershipParams(extension)]
    );
    return own && own.length ? target[0] : null;
}

function describeRecording(leg, filePath, size) {
    const name = path.basename(String(filePath || leg.recordingfile || ''));
    return {
        id: String(leg.uniqueid),
        filename: name,
        format: path.extname(name).replace('.', '').toLowerCase() || 'wav',
        size: Number(size) || null,
        duration: Number(leg.billsec) || 0,
    };
}

module.exports = {
    ownershipSql,
    ownershipParams,
    recordingsAllowed,
    findExtensionCall,
    findRecordingLeg,
    extensionOwnsRecording,
    describeRecording,
    LOOKUP_BEFORE_MS,
    LOOKUP_AFTER_MS,
};
