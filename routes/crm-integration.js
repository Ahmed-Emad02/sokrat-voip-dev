/**
 * CRM Integration REST API Router
 * Handles /api/integrations/v1/* endpoints
 */

const express = require('express');
const os = require('os');
const moment = require('moment');
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);
const ASTERISK_BIN = '/usr/sbin/asterisk';
const pkg = require('../package.json');
const {
    authenticateClientToken,
    createIntegrationClient,
    createEmbedTicket,
    validateOriginUrl
} = require('../lib/integration-auth');
const { getCustomerCallHistory, getExtensionStats } = require('../lib/cdr-aggregation');
const { createMediaId, resolveRecordingPath, streamRecordingFile } = require('../lib/recordings');
const contactsStore = require('../lib/contacts');
const agentStatusService = require('../lib/agent-status');
const { getPhoneVariants, cleanPhoneString } = require('../lib/phone-normalization');
const callLifecycle = require('../lib/call-events');
const { buildWebrtcLineBlock, reconcileWebrtcDevices } = require('../lib/webrtc-dial');
const {
    CDR_COMPAT_DISPOSITION_SQL,
    CDR_VOICEMAIL_SQL,
    createCdrHistoryFiltersBuilder
} = require('../lib/cdr-history-sql');
const { createSupervisorLines, isSupervisorLine } = require('../lib/supervisor-line');

// Rate limiting map for pairing attempts (IP -> timestamps array)
const pairingRateLimitMap = new Map();

const pairingRateLimitTimer = setInterval(() => {
    const now = Date.now();
    for (const [ip, timestamps] of pairingRateLimitMap.entries()) {
        const fresh = timestamps.filter(t => now - t < 60000);
        if (fresh.length === 0) pairingRateLimitMap.delete(ip);
        else pairingRateLimitMap.set(ip, fresh);
    }
}, 5 * 60 * 1000);
if (pairingRateLimitTimer.unref) pairingRateLimitTimer.unref();

// Call states come from the same rules as Call History (lib/cdr-history-sql.js),
// with voicemail reported as NO ANSWER + `voicemail: true` for compatibility.
const CDR_DISPOSITION_SQL = CDR_COMPAT_DISPOSITION_SQL;

const CDR_EXTERNAL_DST_SQL = `(c.dst REGEXP '^[0-9+]+$' AND CHAR_LENGTH(c.dst) >= 7)`;

const CDR_DIRECTION_CASE = `
    CASE
        WHEN c.channel LIKE 'Dongle/%' OR c.channel LIKE 'DAHDI/%'
             OR c.dcontext LIKE 'from-dongle%' OR c.dcontext LIKE 'from-trunk%' OR c.dcontext LIKE 'from-pstn%'
             OR (c.did != '' AND c.did IS NOT NULL)
        THEN 'INBOUND'

        WHEN (c.channel LIKE 'SIP/%' OR c.channel LIKE 'PJSIP/%' OR c.channel LIKE 'IAX2/%' OR c.dcontext = 'from-internal' OR c.dcontext LIKE 'from-internal%')
             AND (c.dstchannel LIKE 'Dongle/%' OR c.dstchannel LIKE 'DAHDI/%' OR c.lastdata LIKE 'dongle/%' OR c.lastdata LIKE 'DAHDI/%'
                  OR ${CDR_EXTERNAL_DST_SQL})
        THEN 'OUTBOUND'

        ELSE 'INTERNAL'
    END
`;

const CDR_CALL_SCOPE_CASE = `
    CASE
        WHEN c.dcontext = 'ext-external-failover' OR c.userfield LIKE 'Failover:%'
        THEN 'FAILOVER'

        WHEN (c.channel LIKE 'SIP/%' OR c.channel LIKE 'PJSIP/%' OR c.channel LIKE 'IAX2/%' OR c.dcontext = 'from-internal' OR c.dcontext LIKE 'from-internal%' OR c.dcontext LIKE 'from-intercom%')
             AND (c.dstchannel NOT LIKE 'Dongle/%' AND c.dstchannel NOT LIKE 'DAHDI/%' AND c.lastdata NOT LIKE 'dongle/%' AND c.lastdata NOT LIKE 'DAHDI/%')
             AND (NOT ${CDR_EXTERNAL_DST_SQL} OR c.dst IN ('101','102','111','200','600','300'))
             AND c.channel NOT LIKE 'Dongle/%' AND c.channel NOT LIKE 'DAHDI/%'
             AND (c.did = '' OR c.did IS NULL)
             AND c.dcontext NOT LIKE 'from-dongle%' AND c.dcontext NOT LIKE 'from-trunk%' AND c.dcontext NOT LIKE 'from-pstn%'
        THEN 'INTERNAL'

        ELSE 'EXTERNAL'
    END
`;

// One row per call, PBX-originated calls included, supervision sessions and
// harness traffic excluded: identical to Call History for a viewer without
// the supervision permission.
const CDR_HISTORY_FILTERS_SQL = createCdrHistoryFiltersBuilder({
    cdrTable: '`asteriskcdrdb`.`cdr`',
    tableName: (db, table) => `\`${db}\`.\`${table}\``
})('`asteriskcdrdb`.`cdr`');

function parseVoicemailMeta(filePath) {
    try {
        const raw = fs.readFileSync(filePath, 'utf8');
        const meta = {};
        for (const line of raw.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith(';') || trimmed.startsWith('[')) continue;
            const idx = trimmed.indexOf('=');
            if (idx > 0) meta[trimmed.substring(0, idx).trim()] = trimmed.substring(idx + 1).trim();
        }
        return meta;
    } catch { return null; }
}

async function getGeneralCdr(pool, queryParams) {
    const page = Math.max(1, parseInt(queryParams.page, 10) || 1);
    const perPage = Math.min(200, Math.max(1, parseInt(queryParams.per_page || queryParams.perPage || queryParams.limit, 10) || 25));
    const offset = (page - 1) * perPage;

    let startDate = queryParams.startDate || queryParams.from || '';
    let endDate = queryParams.endDate || queryParams.to || '';

    if (startDate) {
        startDate = moment(startDate).format('YYYY-MM-DD HH:mm:ss');
    } else {
        startDate = moment().subtract(30, 'days').startOf('day').format('YYYY-MM-DD HH:mm:ss');
    }
    if (endDate) {
        endDate = moment(endDate).format('YYYY-MM-DD HH:mm:ss');
    } else {
        endDate = moment().endOf('day').format('YYYY-MM-DD HH:mm:ss');
    }

    const whereClauses = ['c.calldate BETWEEN ? AND ?'];
    const params = [startDate, endDate];

    const extFilter = queryParams.extension || queryParams.targetExtension;
    if (extFilter && extFilter !== 'ALL') {
        const exts = Array.isArray(extFilter) ? extFilter : [extFilter];
        const regexpPattern = exts.map(e => String(e).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
        whereClauses.push("(c.src IN (?) OR c.dst IN (?) OR c.cnum IN (?) OR c.channel REGEXP CONCAT('^[A-Za-z0-9_]+/(', ?, ')([^0-9]|$)') OR c.dstchannel REGEXP CONCAT('^[A-Za-z0-9_]+/(', ?, ')([^0-9]|$)'))");
        params.push(exts, exts, exts, regexpPattern, regexpPattern);
    }

    const statusFilter = queryParams.status || queryParams.statusFilter || queryParams.disposition;
    if (statusFilter && statusFilter !== 'ALL') {
        const statuses = Array.isArray(statusFilter) ? statusFilter : [statusFilter];
        const matchStatuses = [...statuses];
        if (matchStatuses.includes('FAILED') && !matchStatuses.includes('CONGESTION')) {
            matchStatuses.push('CONGESTION');
        }
        // `status=VOICEMAIL` narrows to voicemail calls; they also stay in NO ANSWER.
        whereClauses.push(`((${CDR_DISPOSITION_SQL}) IN (?) OR ('FAILED' IN (?) AND (${CDR_DISPOSITION_SQL}) = 'CONGESTION') OR ('VOICEMAIL' IN (?) AND ${CDR_VOICEMAIL_SQL}))`);
        params.push(matchStatuses, statuses, statuses);
    }

    const dirFilter = queryParams.direction || queryParams.directionFilter;
    if (dirFilter && dirFilter !== 'ALL') {
        whereClauses.push(`(${CDR_DIRECTION_CASE}) = ?`);
        params.push(dirFilter.toUpperCase());
    }

    const search = queryParams.search || queryParams.q;
    if (search) {
        whereClauses.push("(c.src LIKE ? OR c.dst LIKE ? OR c.did LIKE ? OR COALESCE(u.name, '') LIKE ?)");
        params.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`);
    }

    const whereSql = whereClauses.join(' AND ') + ' ' + CDR_HISTORY_FILTERS_SQL;

    const countSql = `
        SELECT 
            COUNT(*) as total,
            SUM(CASE WHEN ${CDR_DISPOSITION_SQL} = 'ANSWERED' THEN 1 ELSE 0 END) as answered_count,
            SUM(c.duration) as total_duration_sec,
            AVG(CASE WHEN ${CDR_DISPOSITION_SQL} = 'ANSWERED' THEN c.duration ELSE NULL END) as avg_duration_sec
        FROM \`asteriskcdrdb\`.\`cdr\` c
        LEFT JOIN \`asterisk\`.\`users\` u ON c.src = u.extension
        WHERE ${whereSql}
    `;
    const [countRows] = await pool.query(countSql, params);
    const total = countRows[0] ? Number(countRows[0].total) || 0 : 0;
    const answeredCount = countRows[0] ? Number(countRows[0].answered_count) || 0 : 0;
    const totalDuration = countRows[0] ? Number(countRows[0].total_duration_sec) || 0 : 0;
    const avgDuration = countRows[0] ? Math.round(Number(countRows[0].avg_duration_sec) || 0) : 0;
    const totalPages = Math.ceil(total / perPage) || 0;

    const dataSql = `
        SELECT 
            c.calldate, c.src, c.dst, c.duration, c.billsec,
            ${CDR_DISPOSITION_SQL} as disposition,
            ${CDR_VOICEMAIL_SQL} as is_voicemail,
            c.uniqueid, c.recordingfile, c.did,
            COALESCE(u.name, NULLIF(TRIM(c.cnam), ''), 'No Name') as src_name,
            ${CDR_DIRECTION_CASE} as direction,
            ${CDR_CALL_SCOPE_CASE} as call_scope,
            stt.transcript, stt.status as stt_status
        FROM \`asteriskcdrdb\`.\`cdr\` c
        LEFT JOIN \`asterisk\`.\`users\` u ON c.src = u.extension
        LEFT JOIN \`asteriskcdrdb\`.\`cdr_transcriptions\` stt ON stt.uniqueid = c.uniqueid
        WHERE ${whereSql}
        ORDER BY c.calldate DESC
        LIMIT ? OFFSET ?
    `;
    const dataParams = [...params, perPage, offset];
    const [rows] = await pool.query(dataSql, dataParams);

    const calls = rows.map(r => ({
        uniqueid: r.uniqueid,
        calldate: r.calldate,
        src: r.src,
        dst: r.dst,
        src_name: r.src_name,
        duration: Number(r.duration) || 0,
        billsec: Number(r.billsec) || 0,
        disposition: r.disposition,
        voicemail: Boolean(Number(r.is_voicemail)),
        direction: r.direction,
        call_scope: r.call_scope,
        did: r.did || '',
        recordingfile: r.recordingfile || '',
        has_recording: Boolean(r.recordingfile && r.recordingfile.length > 0),
        media_id: r.uniqueid ? createMediaId(r.uniqueid) : null,
        transcript: r.transcript || '',
        stt_status: r.stt_status || 'none'
    }));

    return {
        success: true,
        data: calls,
        meta: {
            total,
            page,
            per_page: perPage,
            total_pages: totalPages
        },
        summary: {
            total_calls: total,
            answered_calls: answeredCount,
            answer_rate: total > 0 ? Math.round((answeredCount / total) * 100) : 0,
            total_duration_sec: totalDuration,
            avg_duration_sec: avgDuration
        }
    };
}

async function getVoicemailMessages(pool, queryParams, vmRoot = '/var/spool/asterisk/voicemail/default') {
    const messages = [];
    const targetMailbox = queryParams.mailbox || queryParams.extension || '';
    const searchCaller = String(queryParams.phone || queryParams.search || queryParams.searchCallerid || queryParams.q || '').trim();
    const page = Math.max(1, parseInt(queryParams.page, 10) || 1);
    const perPage = Math.min(200, Math.max(1, parseInt(queryParams.per_page || queryParams.perPage, 10) || 25));

    const mailboxes = new Set();
    if (fs.existsSync(vmRoot)) {
        const extDirs = fs.readdirSync(vmRoot, { withFileTypes: true }).filter(d => d.isDirectory());
        for (const ext of extDirs) {
            mailboxes.add(ext.name);
            if (targetMailbox && targetMailbox !== 'ALL' && ext.name !== targetMailbox) {
                continue;
            }
            const inbox = path.join(vmRoot, ext.name, 'INBOX');
            if (!fs.existsSync(inbox)) continue;
            const files = fs.readdirSync(inbox).filter(f => f.endsWith('.txt'));
            for (const txt of files) {
                const meta = parseVoicemailMeta(path.join(inbox, txt));
                if (!meta) continue;

                let wavFile = null;
                for (const audioExt of ['.wav', '.WAV', '.gsm', '.mp3', '.sln']) {
                    const candidate = txt.replace(/\.txt$/, audioExt);
                    if (fs.existsSync(path.join(inbox, candidate))) {
                        wavFile = candidate;
                        break;
                    }
                }

                const duration = parseInt(meta.duration, 10) || 0;
                const origtime = meta.origtime ? parseInt(meta.origtime, 10) * 1000 : 0;
                const callerid = (meta.callerid || '').replace(/"/g, '');

                const cleanPhone = cleanPhoneString ? cleanPhoneString(callerid) : callerid.replace(/[^\d+]/g, '');
                messages.push({
                    mailbox: ext.name,
                    callerid,
                    clean_phone: cleanPhone,
                    origdate: meta.origdate || '',
                    origtime,
                    duration,
                    context: meta.context || '',
                    extension: meta.extension || '',
                    wavFile,
                    txtFile: txt,
                    transcript: '',
                    stt_status: 'none'
                });
            }
        }
    }

    try {
        const [transcripts] = await pool.query('SELECT mailbox, msg_file, transcript, status FROM `asteriskcdrdb`.`voicemail_transcriptions`');
        const transMap = new Map();
        for (const t of transcripts) {
            transMap.set(`${t.mailbox}:${t.msg_file}`, t);
        }
        for (const m of messages) {
            if (m.wavFile) {
                const tr = transMap.get(`${m.mailbox}:${m.wavFile}`);
                if (tr) {
                    m.transcript = tr.transcript || '';
                    m.stt_status = tr.status || 'completed';
                }
            }
        }
    } catch (_) {}

    let filtered = messages;
    if (searchCaller) {
        const cleanSearch = cleanPhoneString ? cleanPhoneString(searchCaller) : searchCaller.replace(/[^\d+]/g, '');
        const searchVariants = cleanSearch.length >= 7 ? getPhoneVariants(cleanSearch) : [searchCaller.toLowerCase()];
        filtered = filtered.filter(m => {
            const rawCaller = (m.callerid || '').toLowerCase();
            const cleanCaller = m.clean_phone || (cleanPhoneString ? cleanPhoneString(rawCaller) : rawCaller.replace(/[^\d+]/g, ''));
            if (rawCaller.includes(searchCaller.toLowerCase())) return true;
            if (cleanSearch && cleanCaller && searchVariants.some(v => cleanCaller.includes(v) || v.includes(cleanCaller))) return true;
            return false;
        });
    }
    if (queryParams.startDate) {
        const startMs = moment(queryParams.startDate).valueOf();
        filtered = filtered.filter(m => m.origtime && m.origtime >= startMs);
    }
    if (queryParams.endDate) {
        const endMs = moment(queryParams.endDate).valueOf();
        filtered = filtered.filter(m => m.origtime && m.origtime <= endMs);
    }

    filtered.sort((a, b) => (b.origtime || 0) - (a.origtime || 0));

    const total = filtered.length;
    const totalPages = Math.ceil(total / perPage) || 1;
    const paged = filtered.slice((page - 1) * perPage, page * perPage);

    return {
        success: true,
        messages: paged,
        mailboxes: [...mailboxes].sort((a, b) => parseInt(a, 10) - parseInt(b, 10)),
        pagination: {
            total,
            totalPages,
            page,
            perPage
        }
    };
}

async function getTelephonyReportsSummary(pool, queryParams) {
    let startDate = queryParams.startDate || queryParams.from || '';
    let endDate = queryParams.endDate || queryParams.to || '';

    if (startDate) {
        startDate = moment(startDate).format('YYYY-MM-DD HH:mm:ss');
    } else {
        startDate = moment().subtract(30, 'days').startOf('day').format('YYYY-MM-DD HH:mm:ss');
    }
    if (endDate) {
        endDate = moment(endDate).format('YYYY-MM-DD HH:mm:ss');
    } else {
        endDate = moment().endOf('day').format('YYYY-MM-DD HH:mm:ss');
    }

    const params = [startDate, endDate];

    const totalsSql = `
        SELECT 
            COUNT(*) as total_calls,
            SUM(CASE WHEN ${CDR_DISPOSITION_SQL} = 'ANSWERED' THEN 1 ELSE 0 END) as answered_calls,
            SUM(CASE WHEN (${CDR_DIRECTION_CASE}) = 'INBOUND' THEN 1 ELSE 0 END) as inbound_calls,
            SUM(CASE WHEN (${CDR_DIRECTION_CASE}) = 'OUTBOUND' THEN 1 ELSE 0 END) as outbound_calls,
            SUM(CASE WHEN (${CDR_DIRECTION_CASE}) = 'INBOUND' AND ${CDR_DISPOSITION_SQL} != 'ANSWERED' THEN 1 ELSE 0 END) as missed_inbound_calls,
            SUM(c.duration) as total_duration_sec,
            AVG(CASE WHEN ${CDR_DISPOSITION_SQL} = 'ANSWERED' THEN c.duration ELSE NULL END) as avg_talk_sec
        FROM \`asteriskcdrdb\`.\`cdr\` c
        WHERE c.calldate BETWEEN ? AND ? ${CDR_HISTORY_FILTERS_SQL}
    `;
    const [totalsRows] = await pool.query(totalsSql, params);
    const totals = totalsRows[0] || {};

    const hourlySql = `
        SELECT 
            HOUR(c.calldate) as hour_num,
            SUM(CASE WHEN (${CDR_DIRECTION_CASE}) = 'INBOUND' THEN 1 ELSE 0 END) as inbound_count,
            SUM(CASE WHEN (${CDR_DIRECTION_CASE}) = 'OUTBOUND' THEN 1 ELSE 0 END) as outbound_count,
            COUNT(*) as total_count
        FROM \`asteriskcdrdb\`.\`cdr\` c
        WHERE c.calldate BETWEEN ? AND ? ${CDR_HISTORY_FILTERS_SQL}
        GROUP BY HOUR(c.calldate)
        ORDER BY hour_num ASC
    `;
    const [hourlyRows] = await pool.query(hourlySql, params);
    const hourlyMap = {};
    for (const h of hourlyRows) {
        hourlyMap[h.hour_num] = {
            inbound: Number(h.inbound_count) || 0,
            outbound: Number(h.outbound_count) || 0,
            total: Number(h.total_count) || 0
        };
    }
    const hourlyDistribution = [];
    for (let h = 0; h < 24; h++) {
        hourlyDistribution.push({
            hour: h,
            label: `${String(h).padStart(2, '0')}:00`,
            inbound: hourlyMap[h]?.inbound || 0,
            outbound: hourlyMap[h]?.outbound || 0,
            total: hourlyMap[h]?.total || 0
        });
    }

    const extSql = `
        SELECT 
            c.src as extension,
            COALESCE(u.name, c.src) as name,
            COUNT(*) as total_calls,
            SUM(CASE WHEN ${CDR_DISPOSITION_SQL} = 'ANSWERED' THEN 1 ELSE 0 END) as answered_calls,
            SUM(c.duration) as total_talk_sec,
            AVG(CASE WHEN ${CDR_DISPOSITION_SQL} = 'ANSWERED' THEN c.duration ELSE NULL END) as avg_talk_sec
        FROM \`asteriskcdrdb\`.\`cdr\` c
        LEFT JOIN \`asterisk\`.\`users\` u ON c.src = u.extension
        WHERE c.calldate BETWEEN ? AND ? ${CDR_HISTORY_FILTERS_SQL}
          AND c.src REGEXP '^[0-9]{3,4}$'
        GROUP BY c.src, u.name
        ORDER BY total_calls DESC
        LIMIT 25
    `;
    const [extRows] = await pool.query(extSql, params);
    const extensionStats = extRows.map(r => ({
        extension: r.extension,
        name: r.name,
        total_calls: Number(r.total_calls) || 0,
        answered_calls: Number(r.answered_calls) || 0,
        answer_rate: Number(r.total_calls) > 0 ? Math.round((Number(r.answered_calls) / Number(r.total_calls)) * 100) : 0,
        total_talk_sec: Number(r.total_talk_sec) || 0,
        avg_talk_sec: Math.round(Number(r.avg_talk_sec) || 0)
    }));

    const dispSql = `
        SELECT 
            ${CDR_DISPOSITION_SQL} as disp,
            COUNT(*) as count
        FROM \`asteriskcdrdb\`.\`cdr\` c
        WHERE c.calldate BETWEEN ? AND ? ${CDR_HISTORY_FILTERS_SQL}
        GROUP BY disp
    `;
    const [dispRows] = await pool.query(dispSql, params);
    const dispositionBreakdown = {};
    for (const d of dispRows) {
        dispositionBreakdown[d.disp] = Number(d.count) || 0;
    }

    return {
        success: true,
        date_range: { start_date: startDate, end_date: endDate },
        totals: {
            total_calls: Number(totals.total_calls) || 0,
            answered_calls: Number(totals.answered_calls) || 0,
            answer_rate: Number(totals.total_calls) > 0 ? Math.round((Number(totals.answered_calls) / Number(totals.total_calls)) * 100) : 0,
            inbound_calls: Number(totals.inbound_calls) || 0,
            outbound_calls: Number(totals.outbound_calls) || 0,
            missed_inbound_calls: Number(totals.missed_inbound_calls) || 0,
            total_duration_sec: Number(totals.total_duration_sec) || 0,
            avg_talk_sec: Math.round(Number(totals.avg_talk_sec) || 0)
        },
        hourly_distribution: hourlyDistribution,
        extension_stats: extensionStats,
        disposition_breakdown: dispositionBreakdown
    };
}

function ensurePjsipSectionOptions(content, sectionName, sectionType, options) {
    const normalized = String(content || '').replace(/\r\n/g, '\n');
    const lines = normalized.split('\n');
    const header = `[${sectionName}]`;
    const sectionHeaderPattern = /^\s*\[[^\]]+\]\s*(?:\(\+\))?\s*$/;

    for (let start = 0; start < lines.length; start += 1) {
        if (lines[start].trim() !== header) continue;

        let end = start + 1;
        while (end < lines.length && !sectionHeaderPattern.test(lines[end])) end += 1;

        let typeIndex = -1;
        let detectedType = '';
        for (let lineIndex = start + 1; lineIndex < end; lineIndex += 1) {
            const typeMatch = lines[lineIndex].match(/^\s*type\s*=\s*([^;#\s]+)\s*$/i);
            if (typeMatch) {
                typeIndex = lineIndex;
                detectedType = typeMatch[1].toLowerCase();
                break;
            }
        }

        if (detectedType !== String(sectionType).toLowerCase()) continue;

        let changed = false;
        let insertAt = typeIndex >= 0 ? typeIndex + 1 : start + 1;
        for (const [key, value] of Object.entries(options)) {
            const keyPattern = new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&')}\\s*=`, 'i');
            let optionIndex = -1;
            for (let lineIndex = start + 1; lineIndex < end; lineIndex += 1) {
                if (keyPattern.test(lines[lineIndex])) {
                    optionIndex = lineIndex;
                    break;
                }
            }

            const desiredLine = `${key}=${value}`;
            if (optionIndex >= 0) {
                if (lines[optionIndex].trim() !== desiredLine) {
                    lines[optionIndex] = desiredLine;
                    changed = true;
                }
            } else {
                lines.splice(insertAt, 0, desiredLine);
                insertAt += 1;
                end += 1;
                changed = true;
            }
        }

        return { content: lines.join('\n'), found: true, changed };
    }

    return { content: normalized, found: false, changed: false };
}

function createCrmRouter(pool, options = {}) {
    const getPeerStatus = typeof options === 'function' ? options : (options.getPeerStatus || (() => options.peerStatus || {}));
    const getActiveCalls = typeof options === 'object' && typeof options.getActiveCalls === 'function'
        ? options.getActiveCalls
        : (() => options.activeCalls || {});
    const getAmiClient = typeof options === 'object' && typeof options.getAmiClient === 'function'
        ? options.getAmiClient
        : (() => options.amiClient || null);
    const router = express.Router();

    // 1. PUBLIC HEALTH ENDPOINT
function getDetectedNetworkInterfaces() {
    const interfaces = [];
    try {
        const ifaces = os.networkInterfaces();
        for (const [ifaceName, addrs] of Object.entries(ifaces)) {
            if (/^(docker0|br-[a-f0-9]+|veth)/i.test(ifaceName)) continue;
            for (const a of addrs || []) {
                if (a && (a.family === 'IPv4' || a.family === 4) && !a.internal && a.address) {
                    const addr = a.address;
                    let type = 'lan';
                    let label = 'شبكة المكتب المحلية (Local LAN)';
                    if (/^100\.(6[4-9]|[7-9][0-9]|1[0-1][0-9]|12[0-7])\./.test(addr) || /^tailscale/i.test(ifaceName)) {
                        type = 'vpn';
                        label = 'نفق Tailscale VPN';
                    } else if (/^zt/i.test(ifaceName)) {
                        type = 'vpn';
                        label = 'نفق ZeroTier VPN';
                    }
                    interfaces.push({
                        interface: ifaceName,
                        ip: addr,
                        type: type,
                        label: label,
                        ws_url: `ws://${addr}:8088/ws`,
                        wss_url: `wss://${addr}:8089/ws`
                    });
                }
            }
        }
    } catch (_) {}
    return interfaces;
}

    router.get('/health', (req, res) => {
        res.json({
            service: 'sokrat-voip',
            status: 'ok',
            api_version: '1.0',
            application_version: pkg.version || '1.0.0',
            server_time: moment().format(),
            timezone: process.env.SOKRAT_TIMEZONE || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
            network_interfaces: getDetectedNetworkInterfaces()
        });
    });

    // 2. PAIRING ENDPOINT (Public with single-use pairing code & origin validation)
    router.post('/pair', async (req, res) => {
        const ip = req.ip || req.socket.remoteAddress || '127.0.0.1';
        const now = Date.now();

        let attempts = (pairingRateLimitMap.get(ip) || []).filter(t => now - t < 60000);
        if (attempts.length >= 5) {
            return res.status(429).json({ success: false, error: 'Too many pairing attempts. Please try again later.' });
        }
        attempts.push(now);
        pairingRateLimitMap.set(ip, attempts);

        const { pairing_code, name, origin, default_country_code } = req.body || {};

        if (!pairing_code || !name || !origin) {
            return res.status(400).json({ success: false, error: 'Missing required parameters: pairing_code, name, origin' });
        }

        const validOrigin = validateOriginUrl(origin);
        if (!validOrigin) {
            return res.status(400).json({ success: false, error: 'Invalid origin URL. Must be http:// or https:// without paths, queries, or wildcards.' });
        }

        try {
            const client = await createIntegrationClient(pool, {
                pairingCode: String(pairing_code).trim(),
                name: String(name).trim(),
                origin: validOrigin,
                defaultCountryCode: String(default_country_code || '20').trim()
            });

            if (!client) {
                return res.status(401).json({ success: false, error: 'Invalid, expired, or already used pairing code' });
            }

            const liveControls = (client.scopes || []).filter(s => s.startsWith('live:') && s !== 'live:read').map(s => s.substring(5));

            const pbxSipHost = String(process.env.PBX_SIP_HOST || req.hostname || '').trim();
            const pbxSipPort = Number(process.env.PBX_SIP_PORT || 5066);

            return res.json({
                client_id: client.clientId,
                client_secret: client.bearerToken,
                api_version: '1.1',
                sip_host: pbxSipHost,
                sip_port: Number.isInteger(pbxSipPort) && pbxSipPort > 0 && pbxSipPort <= 65535 ? pbxSipPort : 5066,
                capabilities: {
                    call_history: true,
                    recordings: true,
                    extension_stats: true,
                    live_panel: true,
                    live_controls: liveControls,
                    gateway_contacts: true
                }
            });
        } catch (err) {
            console.error('CRM Pairing error:', err.message);
            return res.status(500).json({ success: false, error: 'Internal server error during pairing' });
        }
    });

    // CRM AUTHENTICATION & SCOPE MIDDLEWARE
    function requireCrmScope(requiredScope) {
        return async (req, res, next) => {
            try {
                // Support Static API Key authentication (X-API-Key, Bearer sokrat_live_...)
                if (req.isApiKeyAuthenticated && req.apiKey) {
                    const scopes = String(req.apiKey.scopes || '*').split(',').map(s => s.trim().toLowerCase());
                    if (scopes.includes('*')) {
                        req.crmClient = {
                            clientId: 'api-key-' + req.apiKey.id,
                            name: req.apiKey.name || 'Static API Key Client',
                            defaultCountryCode: '20',
                            scopes: ['calls:read', 'recordings:read', 'extensions:read', 'embed:live', 'live:read']
                        };
                        return next();
                    }
                    const reqScope = Array.isArray(requiredScope) ? requiredScope : [requiredScope];
                    const matches = reqScope.some(s => scopes.includes(s.toLowerCase()));
                    if (matches) {
                        req.crmClient = {
                            clientId: 'api-key-' + req.apiKey.id,
                            name: req.apiKey.name || 'Static API Key Client',
                            defaultCountryCode: '20',
                            scopes
                        };
                        return next();
                    }
                }

                const authHeader = req.headers.authorization || '';
                if (!authHeader.startsWith('Bearer ')) {
                    return res.status(401).json({ success: false, error: 'Unauthorized. Bearer authentication required.' });
                }

                const token = authHeader.substring(7).trim();
                if (token.length < 10 || token.length > 256 || !token.includes('.')) {
                    return res.status(401).json({ success: false, error: 'Unauthorized. Malformed bearer token.' });
                }

                const client = await authenticateClientToken(pool, token);

                if (!client) {
                    return res.status(401).json({ success: false, error: 'Unauthorized. Invalid, expired, or revoked integration credentials.' });
                }

                if (requiredScope) {
                    const hasScope = Array.isArray(requiredScope)
                        ? requiredScope.some(s => client.scopes.includes(s))
                        : client.scopes.includes(requiredScope);
                    if (!hasScope) {
                        return res.status(403).json({ success: false, error: `Forbidden. Missing required scope: ${Array.isArray(requiredScope) ? requiredScope.join(' or ') : requiredScope}` });
                    }
                }

                req.crmClient = client;
                next();
            } catch (err) {
                console.error('CRM Auth Middleware error:', err.message);
                return res.status(503).json({ success: false, error: 'Service temporarily unavailable' });
            }
        };
    }

    // 3. CAPABILITIES ENDPOINT
    router.get('/capabilities', requireCrmScope(), (req, res) => {
        const clientScopes = req.crmClient.scopes || [];
        const liveControls = clientScopes.filter(s => s.startsWith('live:') && s !== 'live:read').map(s => s.substring(5));

        const pbxSipHost = String(process.env.PBX_SIP_HOST || req.hostname || '').trim();
        const pbxSipPort = Number(process.env.PBX_SIP_PORT || 5066);

        res.json({
            api_version: '1.1',
            application_version: pkg.version || '1.0.0',
            sip_host: pbxSipHost,
            sip_port: Number.isInteger(pbxSipPort) && pbxSipPort > 0 && pbxSipPort <= 65535 ? pbxSipPort : 5066,
            supported: {
                call_history: true,
                recordings: true,
                extension_stats: true,
                live_panel: true,
                voicemails: true,
                reports_summary: true,
                gateway_contacts: true,
                supervisor_lines: true,
                live_controls: ['listen', 'whisper', 'barge', 'hangup', 'hijack']
            },
            granted_scopes: clientScopes,
            effective_live_controls: liveControls
        });
    });

    // 3b. LIVE CALL EVENT STREAM (SSE, read-only scope)
    router.get('/events', requireCrmScope('live:read'), (req, res) => {
        res.status(200);
        res.set({
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no'
        });
        if (typeof res.flushHeaders === 'function') res.flushHeaders();

        const send = (payload) => {
            if (res.writableEnded) return;
            res.write(`event: ${payload.event || 'message'}\n`);
            res.write(`data: ${JSON.stringify(payload)}\n\n`);
        };

        send({
            event: 'snapshot',
            active_calls: callLifecycle.getActiveCalls(),
            timestamp: new Date().toISOString()
        });

        const onEvent = (payload) => send(payload);
        callLifecycle.on('event', onEvent);
        const heartbeat = setInterval(() => {
            if (!res.writableEnded) res.write(': heartbeat\n\n');
        }, 25000);
        if (heartbeat.unref) heartbeat.unref();

        req.on('close', () => {
            clearInterval(heartbeat);
            callLifecycle.removeListener('event', onEvent);
        });
    });

    // 4. SAFE LIVE EXTENSION LIST
    router.get('/extensions', requireCrmScope('extensions:read'), async (req, res) => {
        try {
            const [rows] = await pool.query(`
                SELECT u.extension AS id, u.name, s.status AS agent_status, s.last_update AS agent_status_time
                FROM asterisk.users u
                LEFT JOIN asterisk.synq_agent_status s ON s.extension = u.extension
                WHERE u.extension REGEXP '^[0-9]+$'
                ORDER BY CAST(u.extension AS UNSIGNED) ASC
            `);

            const deviceTechMap = new Map();
            try {
                const [devRows] = await pool.query('SELECT id as extension, tech FROM asterisk.devices');
                devRows.forEach(d => {
                    if (d.extension) deviceTechMap.set(String(d.extension), String(d.tech || '').toLowerCase());
                });
            } catch (_) {}
            try {
                const [psRows] = await pool.query("SELECT DISTINCT id as extension FROM asterisk.ps_endpoints WHERE id REGEXP '^[0-9]{2,5}$'");
                psRows.forEach(p => {
                    if (p.extension) deviceTechMap.set(String(p.extension), 'pjsip');
                });
            } catch (_) {}

            const peerMap = typeof getPeerStatus === 'function' ? getPeerStatus() : {};
            const activeCallMap = getActiveCalls();

            const extensions = rows.map(r => {
                const ext = String(r.id);
                const peer = peerMap[ext];
                const activeCall = activeCallMap && typeof activeCallMap === 'object'
                    ? activeCallMap[ext]
                    : null;
                let isOnline = false;

                if (typeof peer === 'boolean') {
                    isOnline = peer;
                } else if (peer && typeof peer === 'object') {
                    const peerStatus = String(peer.status || '').toLowerCase();
                    isOnline = Boolean(peer.online)
                        || peerStatus.includes('ok')
                        || ['online', 'registered', 'available', 'idle', 'ready'].includes(peerStatus);
                }

                const inCall = Boolean(activeCall);
                const rawCallState = String(activeCall?.state || activeCall?.status || '').toLowerCase();
                const status = inCall
                    ? (rawCallState.includes('ring') ? 'ringing' : 'in_call')
                    : (isOnline ? 'online' : 'offline');
                const startedAt = inCall
                    ? (Number(activeCall.start || activeCall.started_at) || Date.now())
                    : null;

                const tech = deviceTechMap.get(ext) || (ext === '150' ? 'pjsip' : 'sip');
                const isPjsip = (tech === 'pjsip');

                return {
                    extension: ext,
                    name: r.name || `Extension ${ext}`,
                    technology: tech,
                    isPjsip: isPjsip,
                    isWebRtc: isPjsip,
                    agentStatus: r.agent_status || 'available',
                    agentStatusTime: r.agent_status_time ? new Date(r.agent_status_time).getTime() : null,
                    enabled: true,
                    online: isOnline || inCall,
                    in_call: inCall,
                    status,
                    call: inCall ? {
                        state: activeCall.state || activeCall.status || 'In Call',
                        partner: String(activeCall.partner || activeCall.callee || activeCall.caller || ''),
                        started_at: startedAt,
                        duration_seconds: Math.max(0, Math.floor((Date.now() - startedAt) / 1000))
                    } : null
                };
            });

            res.json({
                extensions,
                generated_at: new Date().toISOString()
            });
        } catch (err) {
            console.error('CRM Extensions fetch error:', err.message);
            res.status(500).json({ success: false, error: 'Failed to retrieve extensions' });
        }
    });

    // 5. ADDRESS BOOK / CONTACTS API
    //
    // Contacts live in the shared SQLite address book (the same table used by
    // the dashboard and the inbound caller-ID dialplan). Reads and writes reuse
    // the `extensions:read` scope on purpose: installations paired before the
    // address book existed must not be forced to re-pair to use contacts.
    router.get('/contacts', requireCrmScope('extensions:read'), async (req, res) => {
        try {
            const contacts = await contactsStore.listContacts({
                search: req.query.search || req.query.q || '',
                limit: req.query.limit || req.query.per_page || 1000
            });

            res.json({
                success: true,
                contacts,
                generated_at: new Date().toISOString()
            });
        } catch (err) {
            console.error('CRM Contacts fetch error:', err.message);
            res.status(500).json({ success: false, error: 'Failed to retrieve contacts' });
        }
    });

    router.post('/contacts', requireCrmScope('extensions:read'), async (req, res) => {
        try {
            const contact = await contactsStore.createContact(req.body || {});
            res.status(201).json({ success: true, contact });
        } catch (err) {
            const status = Number(err.statusCode) || 500;
            if (status >= 500) console.error('CRM Contact create error:', err.message);
            res.status(status).json({
                success: false,
                error: err.message,
                code: err.code || 'contact_error',
                contact: err.contact || undefined
            });
        }
    });

    router.put('/contacts/:id', requireCrmScope('extensions:read'), async (req, res) => {
        try {
            const contact = await contactsStore.updateContact(req.params.id, req.body || {});
            res.json({ success: true, contact });
        } catch (err) {
            const status = Number(err.statusCode) || 500;
            if (status >= 500) console.error('CRM Contact update error:', err.message);
            res.status(status).json({
                success: false,
                error: err.message,
                code: err.code || 'contact_error'
            });
        }
    });

    router.delete('/contacts/:id', requireCrmScope('extensions:read'), async (req, res) => {
        try {
            const contact = await contactsStore.deleteContact(req.params.id);
            res.json({ success: true, deleted_id: contact.id, contact });
        } catch (err) {
            const status = Number(err.statusCode) || 500;
            if (status >= 500) console.error('CRM Contact delete error:', err.message);
            res.status(status).json({
                success: false,
                error: err.message,
                code: err.code || 'contact_error'
            });
        }
    });

    // 5. CALL HISTORY (CDR) API (Supports both single-phone and general multi-filter CDR)
    router.get('/calls', requireCrmScope('calls:read'), async (req, res) => {
        const { phone } = req.query;
        if (phone) {
            try {
                const countryCode = req.crmClient.default_country_code || '20';
                const history = await getCustomerCallHistory(pool, req.query, countryCode);
                return res.json(history);
            } catch (err) {
                if (err.message.includes('required') || err.message.includes('End date')) {
                    return res.status(400).json({ success: false, error: err.message });
                }
                console.error('CRM Call History error:', err.message);
                return res.status(500).json({ success: false, error: 'Failed to retrieve customer call history' });
            }
        }

        try {
            const history = await getGeneralCdr(pool, req.query);
            return res.json(history);
        } catch (err) {
            console.error('CRM General CDR error:', err.message);
            return res.status(500).json({ success: false, error: 'Failed to retrieve call detail records' });
        }
    });

    router.get('/cdr', requireCrmScope('calls:read'), async (req, res) => {
        try {
            const history = await getGeneralCdr(pool, req.query);
            return res.json(history);
        } catch (err) {
            console.error('CRM General CDR error:', err.message);
            return res.status(500).json({ success: false, error: 'Failed to retrieve call detail records' });
        }
    });

    // VOICEMAIL INBOX API
    router.get('/voicemails', requireCrmScope('calls:read'), async (req, res) => {
        try {
            const VM_ROOT = options.VM_ROOT || '/var/spool/asterisk/voicemail/default';
            const result = await getVoicemailMessages(pool, req.query, VM_ROOT);
            return res.json(result);
        } catch (err) {
            console.error('CRM Voicemails fetch error:', err.message);
            return res.status(500).json({ success: false, error: 'Failed to retrieve voicemails' });
        }
    });

    // VOICEMAIL AUDIO STREAMING
    router.get('/voicemails/:mailbox/:file/audio', requireCrmScope('recordings:read'), (req, res) => {
        const { mailbox, file } = req.params;
        const safeMailbox = String(mailbox).replace(/[^a-zA-Z0-9_-]/g, '');
        const safeFile = path.basename(file);
        const VM_ROOT = options.VM_ROOT || '/var/spool/asterisk/voicemail/default';
        const filePath = path.join(VM_ROOT, safeMailbox, 'INBOX', safeFile);

        if (!fs.existsSync(filePath)) {
            return res.status(404).json({ success: false, error: 'Voicemail audio file not found' });
        }

        const ext = path.extname(filePath).toLowerCase();
        const mimeTypes = { '.wav': 'audio/wav', '.WAV': 'audio/wav', '.gsm': 'audio/x-gsm', '.mp3': 'audio/mpeg' };
        const contentType = mimeTypes[ext] || 'audio/wav';
        res.setHeader('Content-Type', contentType);
        res.setHeader('Accept-Ranges', 'bytes');
        fs.createReadStream(filePath).pipe(res);
    });

    // TELEPHONY ANALYTICS / REPORTS SUMMARY
    router.get('/reports/summary', requireCrmScope('stats:read'), async (req, res) => {
        try {
            const reports = await getTelephonyReportsSummary(pool, req.query);
            return res.json(reports);
        } catch (err) {
            console.error('CRM Telephony Reports Summary error:', err.message);
            return res.status(500).json({ success: false, error: 'Failed to generate telephony reports summary' });
        }
    });

    // 6. RECORDING STREAMING API
    router.get('/recordings/:mediaId', requireCrmScope('recordings:read'), async (req, res) => {
        const { mediaId } = req.params;
        try {
            const recordingPath = await resolveRecordingPath(mediaId, pool);
            if (!recordingPath) {
                return res.status(404).json({ success: false, error: 'Recording file not found' });
            }
            streamRecordingFile(req, res, recordingPath);
        } catch (err) {
            console.error('CRM Recording streaming error:', err.message);
            res.status(500).json({ success: false, error: 'Failed to stream recording file' });
        }
    });

    // 6b. CALL TRANSCRIPT API
    router.get('/recordings/:mediaId/transcript', requireCrmScope(['recordings:read', 'calls:read']), async (req, res) => {
        const { mediaId } = req.params;
        try {
            const [rows] = await pool.query(
                'SELECT uniqueid, recordingfile, language, transcript, status, error_message, duration_sec, created_at, completed_at FROM `asteriskcdrdb`.`cdr_transcriptions` WHERE uniqueid = ? LIMIT 1',
                [mediaId]
            );
            if (!rows.length) {
                return res.status(404).json({ success: false, error: 'Transcript not found for this call.' });
            }
            return res.json({ success: true, ...rows[0] });
        } catch (err) {
            console.error('CRM Transcript fetch error:', err.message);
            return res.status(500).json({ success: false, error: 'Failed to load call transcript' });
        }
    });

    // 7. EXTENSION STATISTICS API
    router.get('/extensions/:extension/stats', requireCrmScope('stats:read'), async (req, res) => {
        const { extension } = req.params;
        try {
            const stats = await getExtensionStats(pool, extension, req.query);
            res.json(stats);
        } catch (err) {
            if (err.message.includes('Invalid extension') || err.message.includes('Date range') || err.message.includes('direction')) {
                return res.status(400).json({ success: false, error: err.message });
            }
            console.error('CRM Extension Stats error:', err.message);
            res.status(500).json({ success: false, error: 'Failed to generate extension statistics' });
        }
    });

    // 8. EMBED TICKET GENERATOR
    router.post('/embed-tickets', requireCrmScope(['live:read', 'softphone:use']), async (req, res) => {
        const { crm_user_id, crm_user_name, supervisor_extension, requested_scopes, extension } = req.body || {};

        if (!crm_user_id || !crm_user_name) {
            return res.status(400).json({ success: false, error: 'Missing required parameters: crm_user_id, crm_user_name' });
        }

        try {
            const requestedScopes = Array.isArray(requested_scopes)
                ? requested_scopes
                : ['softphone:use', 'live:read'];
            const canIssueRequestedTicket = requestedScopes.some(scope =>
                (scope === 'softphone:use' || scope === 'live:read') &&
                req.crmClient.scopes.includes(scope)
            );
            if (!canIssueRequestedTicket) {
                return res.status(403).json({
                    success: false,
                    error: 'Forbidden. Requested embed scope is not granted to this client.'
                });
            }
            const ticket = await createEmbedTicket(pool, req.crmClient, {
                crmUserId: String(crm_user_id),
                crmUserName: String(crm_user_name),
                supervisorExtension: supervisor_extension ? String(supervisor_extension) : null,
                extension: extension ? String(extension) : null,
                requestedScopes
            });
            if (ticket.effectiveScopes.length === 0) {
                throw new Error('Embed ticket was created without an effective scope');
            }

            res.json({
                ticket: ticket.rawTicket,
                expires_at: ticket.expiresAt.toISOString(),
                effective_scopes: ticket.effectiveScopes
            });
        } catch (err) {
            console.error('CRM Embed Ticket creation error:', err.message);
            res.status(500).json({ success: false, error: 'Failed to create embed ticket' });
        }
    });

    // 9. AGENT PRESENCE & AVAILABILITY STATUS (STATIC + DYNAMIC STATUSES)
    const STATIC_AGENT_STATUSES = [
        {
            key: 'available',
            label_ar: 'متاح',
            label_en: 'Available',
            desc_ar: 'جاهز لاستقبال المكالمات',
            desc_en: 'Ready to receive calls',
            color: '#10b981',
            type: 'static',
            has_timer: false
        },
        {
            key: 'offline',
            label_ar: 'غير متاح',
            label_en: 'Offline',
            desc_ar: 'حجب المكالمات مؤقتاً',
            desc_en: 'Temporarily not taking calls',
            color: '#94a3b8',
            type: 'static',
            has_timer: false
        }
    ];

    async function getDynamicStatuses(targetGroup = null) {
        try {
            let sql = `SELECT status_key AS \`key\`, label_ar, label_en, desc_ar, desc_en, color, target_group, sort_order, is_active
                       FROM asterisk.synq_agent_status_definitions
                       WHERE is_active = 1`;
            const params = [];
            if (targetGroup) {
                sql += ` AND (target_group IS NULL OR target_group = '' OR target_group = 'all' OR target_group = ?)`;
                params.push(targetGroup);
            }
            sql += ` ORDER BY sort_order ASC, id ASC`;
            const [rows] = await pool.query(sql, params);
            return (rows || []).map(r => ({
                ...r,
                type: 'dynamic',
                has_timer: true
            }));
        } catch (_) {
            return [];
        }
    }

    router.get('/agent-statuses', requireCrmScope(['stats:read', 'live:read', 'extensions:read']), async (req, res) => {
        try {
            const ext = String(req.query.extension || '').trim();
            let targetGroup = String(req.query.group || '').trim();

            if (!targetGroup && ext) {
                const [extRows] = await pool.query(
                    'SELECT emp_group FROM asterisk.employee_extras WHERE extension = ? LIMIT 1',
                    [ext]
                );
                if (extRows && extRows[0] && extRows[0].emp_group) {
                    targetGroup = extRows[0].emp_group;
                }
            }

            const dynamic = await getDynamicStatuses(targetGroup || null);
            const availableStatic = STATIC_AGENT_STATUSES.find(s => s.key === 'available');
            const offlineStatic = STATIC_AGENT_STATUSES.find(s => s.key === 'offline');
            const all = [
                availableStatic,
                ...dynamic,
                offlineStatic
            ].filter(Boolean);

            res.json({
                success: true,
                extension: ext || null,
                group: targetGroup || null,
                static: STATIC_AGENT_STATUSES,
                dynamic: dynamic,
                statuses: all
            });
        } catch (err) {
            console.error('Fetch agent statuses error:', err.message);
            res.status(500).json({ success: false, error: err.message });
        }
    });

    router.post('/agent-statuses', requireCrmScope('stats:read'), async (req, res) => {
        const { status_key, label_ar, label_en, desc_ar, desc_en, color, sort_order } = req.body || {};
        const key = String(status_key || '').toLowerCase().trim();
        if (!key || !/^[a-z0-9_-]+$/.test(key)) {
            return res.status(400).json({ success: false, error: 'Valid status_key is required' });
        }
        if (key === 'available' || key === 'offline') {
            return res.status(400).json({ success: false, error: 'Cannot override static status (available, offline)' });
        }
        const nameAr = String(label_ar || key).trim();
        const nameEn = String(label_en || key).trim();
        const col = String(color || '#f59e0b').trim();
        const order = parseInt(sort_order, 10) || 10;

        try {
            await pool.query(
                `INSERT INTO asterisk.synq_agent_status_definitions (status_key, label_ar, label_en, desc_ar, desc_en, color, is_active, sort_order)
                 VALUES (?, ?, ?, ?, ?, ?, 1, ?)
                 ON DUPLICATE KEY UPDATE label_ar = VALUES(label_ar), label_en = VALUES(label_en), desc_ar = VALUES(desc_ar), desc_en = VALUES(desc_en), color = VALUES(color), is_active = 1, sort_order = VALUES(sort_order)`,
                [key, nameAr, nameEn, desc_ar || null, desc_en || null, col, order]
            );
            res.json({ success: true, key, label_ar: nameAr, label_en: nameEn, color: col });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    router.post('/agent-status', requireCrmScope(['stats:read', 'live:read', 'live:barge']), async (req, res) => {
        const { extension, status, display_name } = req.body || {};
        const ext = String(extension || '').trim();
        if (!ext || !/^[0-9A-Za-z*#._-]+$/.test(ext)) {
            return res.status(400).json({ success: false, error: 'Valid extension is required' });
        }

        try {
            const result = await agentStatusService.setAgentStatus(
                pool,
                ext,
                status || 'available',
                { displayName: display_name },
            );

            if (typeof options.notifyCrmLive === 'function') {
                try { options.notifyCrmLive(); } catch (_) {}
            }

            return res.json({
                ...result,
                updated_at: result.updated_at || result.last_update,
            });
        } catch (err) {
            const statusCode = Number(err && err.statusCode) || 500;
            if (statusCode >= 500) console.error('CRM Agent status update error:', err.message);
            return res.status(statusCode).json({
                success: false,
                error: err.message,
                code: err.code || 'agent_status_error',
            });
        }
    });

    router.get('/agent-status/:extension', requireCrmScope('stats:read'), async (req, res) => {
        const ext = String(req.params.extension || '').trim();
        try {
            const [rows] = await pool.query(
                'SELECT status, display_name, last_update, TIMESTAMPDIFF(SECOND, last_update, NOW()) AS elapsed_seconds FROM asterisk.synq_agent_status WHERE extension = ? LIMIT 1',
                [ext]
            );
            const currentStatus = (rows && rows[0] && rows[0].status) ? rows[0].status : 'available';
            const displayName = (rows && rows[0] && rows[0].display_name) ? rows[0].display_name : ext;
            const lastUpdate = (rows && rows[0]) ? rows[0].last_update : new Date();
            const elapsed = (rows && rows[0]) ? Number(rows[0].elapsed_seconds) || 0 : 0;
            const hasTimer = (currentStatus !== 'available' && currentStatus !== 'offline');

            res.json({
                success: true,
                extension: ext,
                status: currentStatus,
                display_name: displayName,
                last_update: lastUpdate,
                has_timer: hasTimer,
                elapsed_seconds: hasTimer ? elapsed : 0
            });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    router.get('/agent-status-stats', requireCrmScope('stats:read'), async (req, res) => {
        const { extension, from, to } = req.query;
        try {
            let sql = `
                SELECT extension, status, SUM(duration_seconds) AS total_seconds, COUNT(*) AS count
                FROM asterisk.synq_agent_status_log
                WHERE 1=1
            `;
            const params = [];
            if (extension) {
                sql += ' AND extension = ?';
                params.push(extension);
            }
            if (from) {
                sql += ' AND start_time >= ?';
                params.push(from + ' 00:00:00');
            }
            if (to) {
                sql += ' AND start_time <= ?';
                params.push(to + ' 23:59:59');
            }
            sql += ' GROUP BY extension, status';
            const [rows] = await pool.query(sql, params);
            res.json({
                success: true,
                stats: rows || []
            });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    // 10. DESKTOP TELEPHONY SESSION PROVISIONING
        // 10.0 DESKTOP TELEPHONY DEBUG DIAGNOSTIC
    router.get('/desktop-session/debug', requireCrmScope(['live:read', 'softphone:use', 'extensions:read']), async (req, res) => {
        const ext = String(req.query.extension || '222').trim();
        const results = {};
        const commands = [
            'pjsip show endpoints',
            'core show module res_pjsip.so',
            'core show module res_pjsip_endpoint_identifier_user.so',
            'core show module res_pjsip_authenticator_digest.so',
            'pjsip show transports',
            'pjsip show auths',
            `pjsip show endpoint ${ext}`,
            `pjsip show aor ${ext}`,
            `pjsip show auth ${ext}`,
            `pjsip show auth auth${ext}`,
            `pjsip show auth ${ext}-auth`,
            'pjsip show endpoint 161',
            'pjsip show auth 161-auth',
            'pjsip show auth auth161',
        ];

        for (const cmd of commands) {
            try {
                const { stdout } = await execFileAsync(ASTERISK_BIN, ['-rx', cmd]);
                results[cmd] = stdout.trim();
            } catch (err) {
                results[cmd] = 'ERROR: ' + err.message;
            }
        }

        try {
            results['pjsip_custom.conf'] = fs.readFileSync('/etc/asterisk/pjsip_custom.conf', 'utf8');
        try { results['pjsip.conf'] = fs.readFileSync('/etc/asterisk/pjsip.conf', 'utf8'); } catch (e) { results['pjsip.conf'] = e.message; }
        try { results['sorcery.conf'] = fs.readFileSync('/etc/asterisk/sorcery.conf', 'utf8'); } catch (e) { results['sorcery.conf'] = e.message; }
        try { results['pjsip_additional.conf'] = fs.readFileSync('/etc/asterisk/pjsip_additional.conf', 'utf8'); } catch (e) { results['pjsip_additional.conf'] = e.message; }
        try { results['pjsip_transport_additional.conf'] = fs.readFileSync('/etc/asterisk/pjsip_transport_additional.conf', 'utf8'); } catch (e) { results['pjsip_transport_additional.conf'] = e.message; }
        try { results['pjsip_transport_custom.conf'] = fs.readFileSync('/etc/asterisk/pjsip_transport_custom.conf', 'utf8'); } catch (e) { results['pjsip_transport_custom.conf'] = e.message; }
        try {
            const { stdout } = await execFileAsync(ASTERISK_BIN, ['-rx', 'module show like pjsip']);
            results['pjsip_modules'] = stdout.trim();
        } catch (e) { results['pjsip_modules'] = e.message; }
        try {
            const { stdout } = await execFileAsync(ASTERISK_BIN, ['-rx', 'sip show peers']);
            results['sip_peers'] = stdout.trim();
        } catch (e) { results['sip_peers'] = e.message; }
        } catch (err) {
            results['pjsip_custom.conf'] = 'ERROR: ' + err.message;
        }

        try {
            const [sipRows] = await pool.query('SELECT id, keyword, data FROM `asterisk`.`sip` WHERE id = ? OR id = "161"', [ext]);
            results['db_sip'] = sipRows;
            const [devRows] = await pool.query('SELECT * FROM `asterisk`.`devices` WHERE id = ? OR id = "161"', [ext]);
            results['db_devices'] = devRows;
        } catch (err) {
            results['db_error'] = err.message;
        }

                try {
            const { stdout } = await execFileAsync(ASTERISK_BIN, ['-rx', 'core show version']);
            results['asterisk_version'] = stdout.trim();
results['asterisk_version'] = stdout.trim();
        try {
            const { stdout } = await execFileAsync('/bin/journalctl', ['-u', 'asterisk', '-n', '50', '--no-pager']);
            results['asterisk_journal'] = stdout.trim();
        } catch (e) { results['asterisk_journal'] = e.message; }
results['asterisk_version'] = stdout.trim();
        try {
            const { stdout, stderr } = await execFileAsync(ASTERISK_BIN, ['-rx', 'module reload chan_pjsip.so']);
            results['chan_pjsip_reload'] = (stdout || '') + (stderr || '');
        } catch (e) { results['chan_pjsip_reload'] = e.message; }
        try {
            const { stdout } = await execFileAsync(ASTERISK_BIN, ['-rx', 'pjsip show aors']);
            results['pjsip_show_aors'] = stdout.trim();
        } catch (_) {}
        results['cert_exists'] = fs.existsSync('/etc/asterisk/keys/asterisk.pem');
results['cert_exists'] = fs.existsSync('/etc/asterisk/keys/asterisk.pem');
        try {
            const { stdout } = await execFileAsync(ASTERISK_BIN, ['-rx', 'core show channeltypes']);
            results['channeltypes'] = stdout.split('\n').filter(l => l.includes('PJSIP') || l.includes('SIP'));
        } catch (_) {}
        try {
            results['asterisk_log_files'] = fs.readdirSync('/var/log/asterisk');
        } catch (e) { results['asterisk_log_files'] = e.message; }
        try {
            const msgs = fs.readFileSync('/var/log/asterisk/messages', 'utf8');
            results['asterisk_messages'] = msgs.split('\n').slice(-30).join('\n');
        } catch (e) { results['asterisk_messages'] = e.message; }
        results['key_exists'] = fs.existsSync('/etc/asterisk/keys/asterisk.key');
results['asterisk_version'] = stdout.trim();
        try {
            const { stdout, stderr } = // safe reload only
                            await execFileAsync(ASTERISK_BIN, ['-rx', 'pjsip reload']);
            results['pjsip_reload_out'] = (stdout || '') + (stderr || '');
results['pjsip_reload_out'] = (stdout || '') + (stderr || '');
        try {
            const { stdout } = await execFileAsync(ASTERISK_BIN, ['-rx', 'module show']);
            results['all_modules'] = stdout.split('\n').map(l => l.split(/\s+/)[0]).filter(Boolean).filter(m => m.includes('.so'));
        } catch (_) {}
        } catch (e) { results['pjsip_reload_out'] = e.message; }
        try {
            const { stdout } = await execFileAsync(ASTERISK_BIN, ['-rx', 'core show logs']);
            results['core_show_logs'] = stdout.trim();
        } catch (e) {}
        } catch (_) {}
        try {
            const { stdout } = await execFileAsync('/bin/bash', ['-c', 'grep -i "error\|pjsip" /var/log/asterisk/full | tail -40']);
            results['asterisk_log_tail'] = stdout.trim();
        } catch (e) { results['asterisk_log_tail'] = e.message; }
        res.json({ success: true, ext, results });
    });

    // ---- CRM gateway static AOR contacts ----
    //
    // The gateway contact is a static contact on the extension's existing AOR.
    // IssabelPBX regenerates pjsip_additional.conf on Apply Config, so the
    // authenticated endpoint writes both the live contact and a small state
    // file.  A retrieve_conf post-hook re-applies the state after regeneration;
    // desktop REGISTER contacts and all other AOR options are preserved.
    const PJSIP_ADDITIONAL_CONF = '/etc/asterisk/pjsip_additional.conf';
    const GATEWAY_STATE_FILE = '/etc/asterisk/sokrat_gateway_contacts.json';
    const GATEWAY_HOOK_SOURCE = path.join(__dirname, '..', 'scripts', 'sokrat_gateway_contacts_hook.php');
    const GATEWAY_HOOK_TARGET = '/var/lib/asterisk/bin/sokrat_gateway_contacts_hook.php';
    const RETRIEVE_CONF_CUSTOM = '/var/lib/asterisk/bin/retrieve_conf_post_custom';

    function readGatewayState() {
        try {
            const parsed = JSON.parse(fs.readFileSync(GATEWAY_STATE_FILE, 'utf8'));
            if (parsed && typeof parsed === 'object' && parsed.contacts && typeof parsed.contacts === 'object') {
                return { contacts: parsed.contacts };
            }
        } catch (_) {}
        return { contacts: {} };
    }

    function writeGatewayState(state) {
        const payload = { contacts: state.contacts || {} };
        fs.writeFileSync(GATEWAY_STATE_FILE, JSON.stringify(payload, null, 2) + '\n', { mode: 0o644 });
    }

    async function ensureGatewayHook() {
        const warnings = [];

        try {
            const source = fs.readFileSync(GATEWAY_HOOK_SOURCE, 'utf8');
            let current = '';
            try { current = fs.readFileSync(GATEWAY_HOOK_TARGET, 'utf8'); } catch (_) {}
            if (current !== source) {
                fs.writeFileSync(GATEWAY_HOOK_TARGET, source, { mode: 0o644 });
            }
        } catch (err) {
            warnings.push(`gateway hook: ${err.message}`);
        }

        try {
            let custom = '';
            try { custom = fs.readFileSync(RETRIEVE_CONF_CUSTOM, 'utf8'); } catch (_) {}
            if (!custom.includes('SOKRAT GATEWAY CONTACTS')) {
                if (custom.trim() === '') {
                    custom = '<?php\n';
                } else if (!custom.includes('<?php')) {
                    custom = '<?php\n' + custom;
                }
                custom = custom.replace(/\s+$/g, '') + '\n\n'
                    + '// BEGIN SOKRAT GATEWAY CONTACTS\n'
                    + "$sokratGatewayHook = '/var/lib/asterisk/bin/sokrat_gateway_contacts_hook.php';\n"
                    + "if (file_exists($sokratGatewayHook)) {\n"
                    + "    include $sokratGatewayHook;\n"
                    + "}\n"
                    + '// END SOKRAT GATEWAY CONTACTS\n';
                fs.writeFileSync(RETRIEVE_CONF_CUSTOM, custom, { mode: 0o644 });
            }
        } catch (err) {
            warnings.push(`retrieve hook: ${err.message}`);
        }

        if (fs.existsSync('/var/lib/asterisk/bin/issabelpbx_setting')) {
            try {
                await execFileAsync('/var/lib/asterisk/bin/issabelpbx_setting', ['AMPLOCALBIN', '/var/lib/asterisk/bin'], { timeout: 15000 });
            } catch (err) {
                warnings.push(`AMPLOCALBIN: ${err.message}`);
            }
        }

        return warnings;
    }

    function updateGatewayAorContact(extension, contact, previousContact = null) {
        const lines = fs.readFileSync(PJSIP_ADDITIONAL_CONF, 'utf8').split(/\r?\n/);
        let start = -1;
        let end = -1;

        for (let i = 0; i < lines.length; i += 1) {
            if (lines[i].trim() !== `[${extension}]`) continue;
            let j = i + 1;
            let isAor = false;
            while (j < lines.length && !/^\s*\[/.test(lines[j])) {
                if (/^\s*type\s*=\s*aor\s*$/i.test(lines[j])) isAor = true;
                j += 1;
            }
            if (isAor) {
                start = i;
                end = j;
                break;
            }
        }

        if (start < 0) {
            throw new Error(`AOR ${extension} not found`);
        }

        const before = lines.slice(start, end).join('\n');
        const section = lines.slice(start, end).filter((line) => {
            const match = line.match(/^\s*contact\s*=\s*(.+?)\s*$/i);
            if (!match) return true;
            const uri = match[1].trim();
            return uri !== contact && (!previousContact || uri !== previousContact);
        });

        if (contact) {
            section.push(`contact=${contact}`);
        }

        const after = section.join('\n');
        if (after === before) return false;

        lines.splice(start, end - start, ...section);
        fs.writeFileSync(PJSIP_ADDITIONAL_CONF, lines.join('\n'), 'utf8');
        return true;
    }

    function normalizeGatewayContact(extension, host, port) {
        const ext = String(extension || '').trim();
        const sipHost = String(host || '').trim();
        const sipPort = Number(port || 0);
        if (!/^[0-9]{2,6}$/.test(ext) || !/^[A-Za-z0-9.:-]+$/.test(sipHost) || !Number.isInteger(sipPort) || sipPort < 1 || sipPort > 65535) {
            const error = new Error('A valid extension, host and port are required.');
            error.statusCode = 422;
            throw error;
        }
        return { extension: ext, host: sipHost, port: sipPort, contact: `sip:${ext}@${sipHost}:${sipPort}` };
    }

    function normalizeGatewayContacts(input) {
        if (!Array.isArray(input)) {
            const error = new Error('contacts must be an array.');
            error.statusCode = 422;
            throw error;
        }
        if (input.length > 500) {
            const error = new Error('Too many contacts.');
            error.statusCode = 422;
            throw error;
        }
        const byExtension = new Map();
        for (const item of input) {
            const contact = normalizeGatewayContact(item?.extension, item?.host, item?.port);
            byExtension.set(contact.extension, contact);
        }
        return Array.from(byExtension.values());
    }

    async function reloadPjsip() {
        await execFileAsync(ASTERISK_BIN, ['-rx', 'pjsip reload']);
    }

    router.post('/gateway/contact', requireCrmScope('extensions:read'), async (req, res) => {
        try {
            const contact = normalizeGatewayContact(req.body.extension, req.body.host, req.body.port);
            const hookWarnings = await ensureGatewayHook();
            const state = readGatewayState();
            const previous = state.contacts[contact.extension]?.contact || null;
            const changed = updateGatewayAorContact(contact.extension, contact.contact, previous);
            state.contacts[contact.extension] = { host: contact.host, port: contact.port, contact: contact.contact };
            writeGatewayState(state);
            if (changed) await reloadPjsip();
            res.json({ success: true, extension: contact.extension, contact: contact.contact, changed, hook_warnings: hookWarnings });
        } catch (err) {
            res.status(err.statusCode || 500).json({ success: false, error: err.message });
        }
    });

    router.post('/gateway/contacts', requireCrmScope('extensions:read'), async (req, res) => {
        try {
            const contacts = normalizeGatewayContacts(req.body.contacts);
            const hookWarnings = await ensureGatewayHook();
            const state = readGatewayState();
            const next = {};
            let changed = false;
            const skipped = [];

            for (const [extension, entry] of Object.entries(state.contacts)) {
                if (contacts.some((contact) => contact.extension === extension)) continue;
                try {
                    if (updateGatewayAorContact(extension, null, entry?.contact || null)) changed = true;
                } catch (err) {
                    skipped.push({ extension, error: err.message });
                }
            }

            for (const contact of contacts) {
                const previous = state.contacts[contact.extension]?.contact || null;
                try {
                    if (updateGatewayAorContact(contact.extension, contact.contact, previous)) changed = true;
                    next[contact.extension] = { host: contact.host, port: contact.port, contact: contact.contact };
                } catch (err) {
                    skipped.push({ extension: contact.extension, error: err.message });
                }
            }

            writeGatewayState({ contacts: next });
            if (changed) await reloadPjsip();
            res.json({ success: true, count: Object.keys(next).length, contacts: Object.values(next), skipped, changed, hook_warnings: hookWarnings });
        } catch (err) {
            res.status(err.statusCode || 500).json({ success: false, error: err.message });
        }
    });

    router.delete('/gateway/contact/:extension', requireCrmScope('extensions:read'), async (req, res) => {
        try {
            const extension = String(req.params.extension || '').trim();
            if (!/^[0-9]{2,6}$/.test(extension)) {
                return res.status(422).json({ success: false, error: 'Invalid extension.' });
            }
            const state = readGatewayState();
            const previous = state.contacts[extension]?.contact || null;
            const changed = updateGatewayAorContact(extension, null, previous);
            delete state.contacts[extension];
            writeGatewayState(state);
            if (changed) await reloadPjsip();
            res.json({ success: true, extension, changed });
        } catch (err) {
            res.status(err.statusCode || 500).json({ success: false, error: err.message });
        }
    });

    router.delete('/gateway/contacts', requireCrmScope('extensions:read'), async (req, res) => {
        try {
            const state = readGatewayState();
            let changed = false;
            const skipped = [];
            for (const [extension, entry] of Object.entries(state.contacts)) {
                try {
                    if (updateGatewayAorContact(extension, null, entry?.contact || null)) changed = true;
                } catch (err) {
                    skipped.push({ extension, error: err.message });
                }
            }
            writeGatewayState({ contacts: {} });
            if (changed) await reloadPjsip();
            res.json({ success: true, removed: Object.keys(state.contacts).length, skipped, changed });
        } catch (err) {
            res.status(err.statusCode || 500).json({ success: false, error: err.message });
        }
    });

    // Phones made on the spot for supervisors without an extension
    const supervisorLines = createSupervisorLines({ execFileAsync, asteriskBin: ASTERISK_BIN });
    const supervisorLinesTimer = setInterval(() => {
        supervisorLines.removeAbandoned().catch((err) => console.error('[CRM] Supervisor line clean-up failed:', err.message));
    }, 10 * 60 * 1000);
    if (supervisorLinesTimer.unref) supervisorLinesTimer.unref();

    router.post('/supervisor-lines', requireCrmScope(['live:read']), async (req, res) => {
        try {
            const { name, extension } = req.body || {};
            const line = await supervisorLines.create({ displayName: name, extension });
            res.status(line.created ? 201 : 200).json({ success: true, ...line });
        } catch (err) {
            console.error('[CRM] Could not make a supervisor line:', err.message);
            res.status(err.statusCode || 500).json({ success: false, error: err.message });
        }
    });

    router.delete('/supervisor-lines/:extension', requireCrmScope(['live:read']), async (req, res) => {
        try {
            res.json({ success: true, removed: await supervisorLines.remove(req.params.extension) });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    router.get('/desktop-session', requireCrmScope(['live:read', 'softphone:use', 'extensions:read']), async (req, res) => {
        const ext = String(req.query.extension || '').trim();
        // Never set one of these up again after it was deleted
        if (isSupervisorLine(ext) && !supervisorLines.has(ext)) {
            return res.status(404).json({ success: false, error: 'This supervisor line no longer exists.' });
        }
        try {
            let password = '';
            if (ext) {
                // 1. Try PJSIP auth object (${ext}-auth)
                try {
                    const { stdout } = await execFileAsync(ASTERISK_BIN, ['-rx', `pjsip show auth ${ext}-auth`]);
                    const match = stdout.match(/password\s*:\s*(\S+)/i);
                    if (match && match[1]) {
                        password = String(match[1]).trim();
                    }
                } catch (_) {}

                // 2. Try PJSIP auth object (${ext})
                if (!password) {
                    try {
                        const { stdout } = await execFileAsync(ASTERISK_BIN, ['-rx', `pjsip show auth ${ext}`]);
                        const match = stdout.match(/password\s*:\s*(\S+)/i);
                        if (match && match[1]) {
                            password = String(match[1]).trim();
                        }
                    } catch (_) {}
                }

                // 3. Try database secret from asterisk.sip (where Sokrat VoIP stores extension passwords)
                if (!password) {
                    try {
                        const [sRows] = await pool.query('SELECT data FROM `asterisk`.`sip` WHERE id = ? AND keyword = "secret" LIMIT 1', [ext]);
                        if (sRows && sRows[0] && sRows[0].data) {
                            password = String(sRows[0].data).trim();
                        }
                    } catch (_) {}
                }

                // 4. Try asterisk.ps_auths
                if (!password) {
                    try {
                        const [pRows] = await pool.query('SELECT password FROM `asterisk`.`ps_auths` WHERE id = ? OR id = ? LIMIT 1', [ext, `${ext}-auth`]);
                        if (pRows && pRows[0] && pRows[0].password) {
                            password = String(pRows[0].password).trim();
                        }
                    } catch (_) {}
                }

                // 5. Try asterisk.users
                if (!password) {
                    try {
                        const [uRows] = await pool.query('SELECT password FROM `asterisk`.`users` WHERE extension = ? LIMIT 1', [ext]);
                        if (uRows && uRows[0] && uRows[0].password) {
                            password = String(uRows[0].password).trim();
                        }
                    } catch (_) {}
                }
            }

            if (!password) {
                password = 'sss333';
            }

            // Auto-provision WebRTC endpoint, auth, and aor safely without creating duplicate objects
            if (ext && !isSupervisorLine(ext)) {
                try {
                    let displayName = ext;
                    try {
                        const [uRows] = await pool.query('SELECT name FROM `asterisk`.`users` WHERE extension = ? LIMIT 1', [ext]);
                        if (uRows && uRows[0] && uRows[0].name) displayName = uRows[0].name;
                    } catch (_) {}

                    const addConfPath = '/etc/asterisk/pjsip_additional.conf';
                    const custConfPath = '/etc/asterisk/pjsip_custom.conf';
                    const postConfPath = '/etc/asterisk/pjsip_custom_post.conf';

                    // Persist multi-registration settings for future FreePBX regenerations and patch this extension's AOR immediately.
                    try {
                        for (const [keyword, data] of [['max_contacts', '10'], ['remove_existing', 'no']]) {
                            await pool.query(`
                                INSERT INTO \`asterisk\`.\`sip\` (id, keyword, data, flags)
                                VALUES (?, ?, ?, 16)
                                ON DUPLICATE KEY UPDATE data = ?, flags = 16
                            `, [ext, keyword, data, data]);
                        }

                        if (fs.existsSync(addConfPath)) {
                            const currentAdditional = fs.readFileSync(addConfPath, 'utf8');
                            const aorResult = ensurePjsipSectionOptions(currentAdditional, ext, 'aor', {
                                max_contacts: '10',
                                remove_existing: 'no'
                            });
                            if (aorResult.found && aorResult.changed) {
                                fs.writeFileSync(addConfPath, aorResult.content, 'utf8');
                            }
                        }
                    } catch (aorErr) {
                        console.error(`[CRM] Failed to ensure AOR settings for ${ext}:`, aorErr.message);
                    }

                    const addC = fs.existsSync(addConfPath) ? fs.readFileSync(addConfPath, 'utf8') : '';
                    let custC = fs.existsSync(custConfPath) ? fs.readFileSync(custConfPath, 'utf8') : '';
                    let postC = fs.existsSync(postConfPath) ? fs.readFileSync(postConfPath, 'utf8') : '';

                    // pjsip_additional.conf is regenerated only by the next
                    // retrieve_conf, so right after a WebRTC -> SIP change it
                    // still lists the extension. FreePBX's devices table is
                    // updated synchronously; trust it when it is readable.
                    let pjsipDevices = null;
                    try {
                        const [devRows] = await pool.query("SELECT id FROM `asterisk`.`devices` WHERE LOWER(tech) = 'pjsip'");
                        pjsipDevices = new Set(devRows.map(r => String(r.id)));
                    } catch (_) {}
                    const isFreepbxPjsip = (e) => addC.includes(`[${e}]`) && (!pjsipDevices || pjsipDevices.has(String(e)));

                    // 1. Clean up any duplicate extensions from pjsip_custom.conf that FreePBX now defines itself
                    const addExts = (addC.match(/^\[([0-9]{2,5})\]/gm) || []).map(s => s.replace(/[\[\]]/g, '')).filter(isFreepbxPjsip);
                    let custModified = false;
                    for (const dExt of addExts) {
                        const mReg = new RegExp(`; BEGIN WEBRTC EXTENSION ${dExt}[\\s\\S]*?; END WEBRTC EXTENSION ${dExt}\\r?\\n?`, 'g');
                        if (mReg.test(custC)) { custC = custC.replace(mReg, ''); custModified = true; }
                        const bReg = new RegExp(`\\[(${dExt}|${dExt}-auth)\\][\\s\\S]*?(?=\\n\\[|\\n; BEGIN|$)`, 'g');
                        if (bReg.test(custC)) { custC = custC.replace(bReg, ''); custModified = true; }
                    }
                    if (custModified) {
                        fs.writeFileSync(custConfPath, custC.trim() + '\n', 'utf8');
                    }

                    // 2. If extension is already defined by FreePBX in pjsip_additional.conf, ensure WebRTC DTLS parameters are appended via (+) in pjsip_custom_post.conf
                    if (isFreepbxPjsip(ext)) {
                        const requiredWebrtcParams = [
                            'transport=transport-wss',
                            'webrtc=yes',
                            'inband_progress=yes',
                            'media_encryption=dtls',
                            'dtls_cert_file=/etc/asterisk/keys/asterisk.pem',
                            'dtls_private_key=/etc/asterisk/keys/asterisk.key',
                            'dtls_verify=fingerprint',
                            'dtls_setup=actpass',
                            'ice_support=yes',
                            'use_avpf=yes',
                            'rtcp_mux=yes',
                            'force_rport=yes',
                            'rewrite_contact=yes',
                            'direct_media=no',
                            'rtp_symmetric=yes',
                            'disallow=all',
                            'allow=opus,ulaw,alaw',
                            'rtp_timeout=30',
                            'rtp_timeout_hold=60',
                            'rtp_keepalive=5'
                        ];
                        const secRegex = new RegExp(`(\\[${ext}\\]\\(\\+\\)[\\s\\S]*?)(?=\\n\\[|$)`);
                        if (secRegex.test(postC)) {
                            postC = postC.replace(secRegex, (match) => {
                                let section = match;
                                for (const param of requiredWebrtcParams) {
                                    const key = param.split('=')[0];
                                    if (new RegExp(`^${key}=.*$`, 'm').test(section)) {
                                        section = section.replace(new RegExp(`^${key}=.*$`, 'm'), param);
                                    } else {
                                        section += `\n${param}`;
                                    }
                                }
                                return section;
                            });
                        } else {
                            postC = postC.trim() + `\n\n[${ext}](+)\n` + requiredWebrtcParams.join('\n') + '\n';
                        }
                        fs.writeFileSync(postConfPath, postC.trim() + '\n', 'utf8');
                        await execFileAsync(ASTERISK_BIN, ['-rx', 'pjsip reload']);
                    } else {
                        // 3. Extension is NOT in pjsip_additional.conf: provision it cleanly in pjsip_custom.conf
                        const block = buildWebrtcLineBlock({ ext, password, displayName });
                        if (!custC.includes(`[${ext}-auth]`)) {
                            custC += block;
                            fs.writeFileSync(custConfPath, custC.trim() + '\n', 'utf8');
                            await execFileAsync(ASTERISK_BIN, ['-rx', 'pjsip reload']);
                        }
                    }
                } catch (provErr) {
                    console.error('[CRM] Error auto-provisioning WebRTC PJSIP extension:', provErr.message);
                }
                // A chan_sip extension rings its WebRTC line as a second
                // FreePBX device (see lib/webrtc-dial.js); apply it now
                // instead of waiting for the periodic sync.
                try {
                    await reconcileWebrtcDevices(execFileAsync, ASTERISK_BIN, { only: ext });
                } catch (syncErr) {
                    console.error(`[CRM] Failed to sync WebRTC device for ${ext}:`, syncErr.message);
                }
            }
            let policy = { auto_answer: 'user_choice', dnd: 'user_choice', disable_outbound_ringing_cancel: 0 };
            if (ext) {
                try {
                    const [rows] = await pool.query('SELECT auto_answer, dnd, COALESCE(disable_outbound_ringing_cancel, 0) AS disable_outbound_ringing_cancel FROM `asterisk`.`extension_policies` WHERE extension = ?', [ext]);
                    if (rows && rows.length > 0) {
                        policy = rows[0];
                    }
                } catch (_) {}
            }

            // Automatically scan all host network interfaces (LAN + VPN + Overlays) for zero-configuration multi-path WebRTC
            const detectedLanHosts = [];
            const detectedVpnHosts = [];
            try {
                const ifaces = os.networkInterfaces();
                for (const [ifaceName, addrs] of Object.entries(ifaces)) {
                    if (/^(docker0|br-[a-f0-9]+|veth)/i.test(ifaceName)) continue;
                    for (const a of addrs || []) {
                        if (a && a.family === 'IPv4' && !a.internal && a.address) {
                            const addr = a.address;
                            if (/^100\.(6[4-9]|[7-9][0-9]|1[0-1][0-9]|12[0-7])\./.test(addr) || /^zt/i.test(ifaceName) || /^tailscale/i.test(ifaceName)) {
                                if (!detectedVpnHosts.includes(addr)) detectedVpnHosts.push(addr);
                            } else {
                                if (!detectedLanHosts.includes(addr)) detectedLanHosts.push(addr);
                            }
                        }
                    }
                }
            } catch (_) {}

            const requestHost = req.hostname || (req.headers.host ? req.headers.host.split(':')[0] : '192.168.100.50');
            const host = (requestHost === 'localhost' || requestHost === '127.0.0.1' || requestHost === 'host.docker.internal')
                ? '192.168.100.50'
                : requestHost;
            res.json({
                success: true,
                ws_url: `ws://${host}:8088/ws`,
                wss_url: `wss://${host}:8089/ws`,
                sip_domain: host,
                candidate_hosts: Array.from(new Set([...detectedLanHosts, host, ...detectedVpnHosts].filter(Boolean))),
                socket_urls: Array.from(new Set([...detectedLanHosts, host, ...detectedVpnHosts].filter(Boolean))).flatMap(h => [`ws://${h}:8088/ws`, `wss://${h}:8089/ws`]),
                extension: ext || '',
                password: password,
                auto_answer: policy.auto_answer || 'user_choice',
                dnd: policy.dnd || 'user_choice',
                disable_outbound_ringing_cancel: Boolean(policy.disable_outbound_ringing_cancel),
                api_url: `http://${host}:8080/api/integrations/v1`,
                softphone_api_url: `https://${host}:8443`
            });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    // 11. DESKTOP CALL TRANSFER (Server-Side Asterisk Channel Redirect)
    router.post('/transfer', requireCrmScope(['live:read', 'softphone:use', 'live:barge']), async (req, res) => {
        try {
            const { sourceExtension, targetExtension } = req.body;
            const src = String(sourceExtension || '').trim();
            const dst = String(targetExtension || '').trim();
            if (!src || !dst) {
                return res.status(400).json({ success: false, error: 'Source and target extensions are required.' });
            }
            const ami = typeof getAmiClient === 'function' ? getAmiClient() : null;
            if (!ami) {
                return res.status(503).json({ success: false, error: 'Asterisk AMI client is temporarily unavailable.' });
            }
            const { executeCallTransfer } = require('../lib/call-control');
            const result = await executeCallTransfer(pool, ami, ASTERISK_BIN, {
                sourceExt: src,
                destinationExt: dst
            });
            res.json({ success: true, message: `Call on extension ${src} successfully transferred to ${dst}.`, result });
        } catch (err) {
            console.error('[CRM Integration] Transfer error:', err.message);
            res.status(400).json({ success: false, error: err.message });
        }
    });

    // 11.1 CHANNEL ACTION (Listen, Whisper, Barge, Hangup, Transfer)
    router.post('/channels/action', requireCrmScope(['live:read']), async (req, res) => {
        try {
            const { action, targetExtension, supervisorExtension, destinationExtension } = req.body || {};
            const act = String(action || '').trim().toLowerCase();
            const target = String(targetExtension || '').trim();
            const supervisor = String(supervisorExtension || '').trim();

            if (!act || !target) {
                return res.status(400).json({ success: false, error: 'action and targetExtension are required.' });
            }

            const ami = typeof getAmiClient === 'function' ? getAmiClient() : null;
            const { executeCallSpy, executeCallHangup, executeCallTransfer } = require('../lib/call-control');

            if (act === 'hangup') {
                await executeCallHangup(ami, ASTERISK_BIN, getActiveCalls, target);
                return res.json({ success: true, message: `Call on extension ${target} hung up.` });
            }

            if (['listen', 'whisper', 'barge'].includes(act)) {
                if (!supervisor) {
                    return res.status(400).json({ success: false, error: 'supervisorExtension is required for monitoring spy actions.' });
                }
                await executeCallSpy(pool, ami, ASTERISK_BIN, {
                    supervisorExt: supervisor,
                    targetExt: target,
                    mode: act
                });
                return res.json({ success: true, message: `Spy action (${act}) initiated to supervisor ${supervisor}.` });
            }

            if (act === 'hijack') {
                if (!supervisor) {
                    return res.status(400).json({ success: false, error: 'supervisorExtension is required for hijack action.' });
                }
                const { executeCallHijack } = require('../lib/call-control');
                await executeCallHijack(pool, ami, ASTERISK_BIN, {
                    supervisorExt: supervisor,
                    targetExt: target,
                    activeCallsObj: getActiveCalls
                });
                return res.json({ success: true, message: `Call on extension ${target} hijacked to supervisor ${supervisor}.` });
            }

            if (act === 'transfer') {
                const dst = String(destinationExtension || '').trim();
                if (!dst) {
                    return res.status(400).json({ success: false, error: 'destinationExtension is required for transfer.' });
                }
                const result = await executeCallTransfer(pool, ami, ASTERISK_BIN, {
                    sourceExt: target,
                    destinationExt: dst
                });
                return res.json({ success: true, message: `Call on extension ${target} transferred to ${dst}.`, result });
            }

            return res.status(400).json({ success: false, error: `Unsupported channel action: ${act}` });
        } catch (err) {
            console.error('[CRM Integration] Channels action error:', err.message);
            res.status(400).json({ success: false, error: err.message });
        }
    });

    // 12. ADVANCED WEBRTC CALL TELEMETRY & BUSINESS STATS INGESTION
    router.post('/telemetry/call-session', requireCrmScope(['calls:read', 'softphone:use', 'live:read', 'stats:read']), async (req, res) => {
        try {
            const body = req.body || {};
            const ext = String(body.extension || '').trim();
            if (!ext) {
                return res.status(400).json({ success: false, error: 'Extension is required' });
            }

            let uniqueid = body.uniqueid ? String(body.uniqueid).trim() : null;
            const phone = body.phone ? String(body.phone).trim() : null;

            // Auto-bind to Asterisk CDR uniqueid if not provided by client
            if (!uniqueid && phone) {
                const cleanPhone = phone.replace(/[^0-9]/g, '');
                if (cleanPhone.length >= 7) {
                    const [cdrRows] = await pool.query(
                        `SELECT uniqueid FROM asteriskcdrdb.cdr
                         WHERE (src = ? OR dst = ? OR dst LIKE ? OR src LIKE ?)
                           AND calldate >= NOW() - INTERVAL 15 MINUTE
                         ORDER BY calldate DESC LIMIT 1`,
                        [ext, ext, `%${cleanPhone.slice(-8)}%`, `%${cleanPhone.slice(-8)}%`]
                    );
                    if (cdrRows && cdrRows.length > 0) {
                        uniqueid = cdrRows[0].uniqueid;
                    }
                }
            }

            const callId = body.call_id ? String(body.call_id).trim() : null;
            const direction = String(body.direction || 'outbound').toLowerCase() === 'inbound' ? 'inbound' : 'outbound';
            const leadId = body.lead_id ? Number(body.lead_id) || null : null;
            const leadName = body.lead_name ? String(body.lead_name).trim().slice(0, 150) : null;
            const holdSec = Math.max(0, parseInt(body.hold_seconds, 10) || 0);
            const holdCount = Math.max(0, parseInt(body.hold_count, 10) || 0);
            const muteSec = Math.max(0, parseInt(body.mute_seconds, 10) || 0);
            const wrapUpSec = Math.max(0, parseInt(body.wrap_up_seconds, 10) || 0);
            const jitterMs = Math.max(0, parseFloat(body.jitter_ms) || 0);
            const packetLossPct = Math.max(0, parseFloat(body.packet_loss_pct) || 0);
            const rttMs = Math.max(0, parseInt(body.rtt_ms, 10) || 0);
            const outcome = body.disposition_outcome ? String(body.disposition_outcome).trim().slice(0, 100) : null;
            const deviceName = body.audio_device_name ? String(body.audio_device_name).trim().slice(0, 150) : null;

            await pool.query(
                `INSERT INTO asterisk.crm_call_telemetry
                 (uniqueid, call_id, extension, phone, direction, lead_id, lead_name,
                  hold_seconds, hold_count, mute_seconds, wrap_up_seconds, jitter_ms,
                  packet_loss_pct, rtt_ms, disposition_outcome, audio_device_name)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [uniqueid, callId, ext, phone, direction, leadId, leadName,
                 holdSec, holdCount, muteSec, wrapUpSec, jitterMs,
                 packetLossPct, rttMs, outcome, deviceName]
            );

            res.json({
                success: true,
                message: 'Telemetry recorded successfully',
                uniqueid: uniqueid
            });
        } catch (err) {
            console.error('[CRM Integration] Telemetry ingestion error:', err.message);
            res.status(500).json({ success: false, error: err.message });
        }
    });

    // 13. RETRIEVE ADVANCED AGENT TELEMETRY STATS
    router.get('/telemetry/stats', requireCrmScope('stats:read'), async (req, res) => {
        const { extension, from, to } = req.query;
        try {
            let sql = `
                SELECT 
                    extension,
                    COUNT(*) AS telemetry_calls_count,
                    AVG(hold_seconds) AS avg_hold_sec,
                    SUM(hold_seconds) AS total_hold_sec,
                    SUM(hold_count) AS total_hold_count,
                    AVG(mute_seconds) AS avg_mute_sec,
                    SUM(mute_seconds) AS total_mute_sec,
                    AVG(wrap_up_seconds) AS avg_wrap_up_sec,
                    SUM(wrap_up_seconds) AS total_wrap_up_sec,
                    AVG(jitter_ms) AS avg_jitter_ms,
                    AVG(packet_loss_pct) AS avg_packet_loss_pct,
                    AVG(rtt_ms) AS avg_rtt_ms
                FROM asterisk.crm_call_telemetry
                WHERE 1=1
            `;
            const params = [];
            if (extension) {
                sql += ' AND extension = ?';
                params.push(extension);
            }
            if (from) {
                sql += ' AND created_at >= ?';
                params.push(from + ' 00:00:00');
            }
            if (to) {
                sql += ' AND created_at <= ?';
                params.push(to + ' 23:59:59');
            }
            sql += ' GROUP BY extension';

            const [rows] = await pool.query(sql, params);
            res.json({
                success: true,
                stats: rows || []
            });
        } catch (err) {
            console.error('[CRM Integration] Telemetry stats error:', err.message);
            res.status(500).json({ success: false, error: err.message });
        }
    });

    return router;
}

module.exports = createCrmRouter;
