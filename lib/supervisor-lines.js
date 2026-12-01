'use strict';

/**
 * Sokrat built-in supervisor softphone.
 *
 * The Live Panel "Listen / Whisper / Barge / Hijack" actions previously handed
 * the browser a `sip:` URL and required MicroSIP. Instead, a dashboard user now
 * leases a hidden WebRTC PJSIP endpoint from a server-side pool and performs the
 * action from a small companion popup window (views/supervise.ejs).
 *
 * The design mirrors lib/tenant-calls.js (the E-Hotline guest pool): endpoints
 * are provisioned once and leased from a table, so an action never triggers a
 * PJSIP reload. The target extension is never chosen by the browser: the server
 * writes a one-time AstDB key (SOKRAT_SUPERVISE/<endpoint>) that the locked-down
 * dialplan context consumes and deletes, so the SIP password alone authorizes
 * only a supervisor call whose mode + target were decided server-side.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');

const {
    replaceManagedBlock,
    writeFileAtomic,
    callError,
    randomToken,
    randomHex
} = require('./tenant-calls');

const execFileAsync = promisify(execFile);

const ASTERISK_BIN = process.env.ASTERISK_BIN || '/usr/sbin/asterisk';
const DEFAULT_PJSIP_FILE = process.env.SOKRAT_SUPERVISE_PJSIP_FILE
    || process.env.SOKRAT_WEBGUEST_PJSIP_FILE
    || '/etc/asterisk/pjsip_custom_post.conf';
const DEFAULT_DIALPLAN_FILE = process.env.SOKRAT_SUPERVISE_DIALPLAN_FILE || '/etc/asterisk/extensions_sokrat_supervise.conf';
const DEFAULT_EXTENSIONS_CUSTOM = process.env.SOKRAT_EXTENSIONS_CUSTOM_FILE || '/etc/asterisk/extensions_custom.conf';

const PJSIP_BEGIN = '; BEGIN SOKRAT SUPERVISOR POOL';
const PJSIP_END = '; END SOKRAT SUPERVISOR POOL';
const DIALPLAN_INCLUDE = '#include extensions_sokrat_supervise.conf';
const ASTDB_FAMILY = 'SOKRAT_SUPERVISE';
const FED_ASTDB_FAMILY = 'SOKRAT_SUPERVISE_FED';
const SUPERVISE_EXTEN = 'supervise';
// Extension a hub dials over the IAX2 federation trunk to reach a peer's
// supervisor context: SOKRATSUP<32-hex one-time key>.
const FED_EXTEN_PREFIX = 'SOKRATSUP';
const FED_GRANT_TTL_SECONDS = 120;

const MODES = ['listen', 'whisper', 'barge', 'hijack'];
const DEFAULT_POOL_SIZE = 4;
const DEFAULT_LEASE_TTL_SECONDS = 7200; // 2 hours, sliding

const TABLE_SQL = [
    `CREATE TABLE IF NOT EXISTS \`sokrat_supervisor_endpoints\` (
        \`id\` INT UNSIGNED NOT NULL AUTO_INCREMENT,
        \`sip_username\` VARCHAR(64) NOT NULL,
        \`sip_secret_enc\` TEXT NOT NULL,
        \`status\` ENUM('free','leased') NOT NULL DEFAULT 'free',
        \`lease_id\` CHAR(32) DEFAULT NULL,
        \`lease_user\` VARCHAR(100) DEFAULT NULL,
        \`mode\` VARCHAR(16) DEFAULT NULL,
        \`target_extension\` VARCHAR(20) DEFAULT NULL,
        \`lease_expires_at\` DATETIME DEFAULT NULL,
        \`last_used_at\` DATETIME DEFAULT NULL,
        \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`uq_sokrat_supervisor_sip_username\` (\`sip_username\`),
        UNIQUE KEY \`uq_sokrat_supervisor_lease\` (\`lease_id\`),
        UNIQUE KEY \`uq_sokrat_supervisor_user\` (\`lease_user\`),
        KEY \`idx_sokrat_supervisor_status\` (\`status\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
];

function clampInt(value, min, max, fallback) {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(max, Math.max(min, parsed));
}

function normalizeMode(value) {
    const mode = String(value || '').toLowerCase().trim();
    return MODES.includes(mode) ? mode : null;
}

function isValidExtension(value) {
    return /^\d{1,20}$/.test(String(value || ''));
}

function buildSupervisorEndpointSection(username, secret) {
    const section = [
        `[${username}]`,
        'type=endpoint',
        'context=from-sokrat-supervise',
        'disallow=all',
        'allow=opus,ulaw,alaw',
        'dtmf_mode=auto_info',
        'webrtc=yes',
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
        'rtp_timeout=360',
        'rtp_timeout_hold=60',
        'rtp_keepalive=5',
        'allow_transfer=no',
        'allow_subscribe=no',
        'timers=no',
        'accountcode=SUPV',
        'callerid="Supervisor" <supervisor>',
        `auth=${username}_auth`,
        `aors=${username}`,
        '',
        `[${username}_auth]`,
        'type=auth',
        'auth_type=userpass',
        `username=${username}`,
        `password=${secret}`,
        '',
        `[${username}]`,
        'type=aor',
        'max_contacts=1',
        'remove_existing=yes',
        'qualify_frequency=30'
    ];
    return section.join('\n');
}

function renderSupervisorPjsipBlock(endpoints) {
    const lines = [PJSIP_BEGIN, '; Managed by Sokrat Supervisor Softphone. Do not edit by hand.'];
    for (const endpoint of endpoints || []) {
        if (!endpoint || !endpoint.sip_username || !endpoint.secret) continue;
        lines.push('', buildSupervisorEndpointSection(endpoint.sip_username, endpoint.secret));
    }
    lines.push('', PJSIP_END);
    return lines.join('\n');
}

function renderSupervisorDialplan() {
    const spyBlock = (label, options) => [
        ` same => n(${label}),Answer()`,
        ` same => n,ChanSpy(\${SOKRAT_SUP_AGENT},${options})`,
        ' same => n,Hangup()'
    ];

    // Call History reads each session from its CDR, so the session labels
    // itself: caller ID SUP<dashboard user id> (or SITE<code> for a supervisor
    // on a federated hub) is the supervisor, caller name "Supervision <mode>"
    // is the requested kind, and the session runs in
    // from-sokrat-supervise-session under the monitored extension so the CDR
    // dst is that agent instead of the fixed "supervise" exten.
    const lines = [
        '; Sokrat built-in supervisor softphone dialplan.',
        '; Managed by Sokrat. Do not edit by hand.',
        '',
        '[from-sokrat-supervise]',
        `exten => ${SUPERVISE_EXTEN},1,NoOp(Sokrat supervisor softphone inbound)`,
        ' same => n,Set(SOKRAT_SUP_RAW=${DB(SOKRAT_SUPERVISE/${CHANNEL(endpoint)})})',
        ' same => n,Set(SOKRAT_SUP_TOKEN=${CUT(SOKRAT_SUP_RAW,|,5)})',
        ' same => n,GotoIf($["${SOKRAT_SUP_TOKEN}" = ""]?deny)',
        ' same => n,Set(SOKRAT_SUP_PRESENTED=${FILTER(0-9a-f,${PJSIP_HEADER(read,X-Sokrat-Supervise)})})',
        ' same => n,GotoIf($["${SOKRAT_SUP_PRESENTED}" != "${SOKRAT_SUP_TOKEN}"]?deny)',
        ' same => n,Set(SOKRAT_SUP_DEL=${DB_DELETE(SOKRAT_SUPERVISE/${CHANNEL(endpoint)})})',
        ' same => n,GotoIf($["${SOKRAT_SUP_DEL}" != "${SOKRAT_SUP_RAW}"]?deny)',
        ' same => n,Set(SOKRAT_SUP_MODE=${CUT(SOKRAT_SUP_RAW,|,1)})',
        ' same => n,Set(SOKRAT_SUP_EXT=${CUT(SOKRAT_SUP_RAW,|,2)})',
        ' same => n,Set(SOKRAT_SUP_EXP=${CUT(SOKRAT_SUP_RAW,|,3)})',
        ' same => n,Set(SOKRAT_SUP_AGENT=${CUT(SOKRAT_SUP_RAW,|,6)})',
        ' same => n,Set(SOKRAT_SUP_RPEER=${CUT(SOKRAT_SUP_RAW,|,7)})',
        ' same => n,Set(SOKRAT_SUP_UID=${FILTER(0-9,${CUT(SOKRAT_SUP_RAW,|,9)})})',
        ' same => n,ExecIf($["${SOKRAT_SUP_UID}" != ""]?Set(CALLERID(num)=SUP${SOKRAT_SUP_UID}))',
        ' same => n(checks),GotoIf($["${SOKRAT_SUP_AGENT}" = ""]?deny)',
        ' same => n,GotoIf($[${EPOCH} > ${SOKRAT_SUP_EXP}]?deny)',
        ' same => n,GotoIf($["${FILTER(0-9,${SOKRAT_SUP_EXT})}" != "${SOKRAT_SUP_EXT}"]?deny)',
        ' same => n,GotoIf($["${SOKRAT_SUP_EXT}" = ""]?deny)',
        ' same => n,Set(CALLERID(name)=Supervision ${SOKRAT_SUP_MODE})',
        // The watched call lives on a federated peer: hand the call to that
        // peer over the IAX2 trunk with the one-time key the peer granted.
        ' same => n,GotoIf($["${SOKRAT_SUP_RPEER}" != ""]?remote)',
        ' same => n,GotoIf($["${CHANNELS(^${SOKRAT_SUP_AGENT}$)}" = ""]?deny)',
        ' same => n,GotoIf($["${SOKRAT_SUP_MODE}" = "listen"]?session)',
        ' same => n,GotoIf($["${SOKRAT_SUP_MODE}" = "whisper"]?session)',
        ' same => n,GotoIf($["${SOKRAT_SUP_MODE}" = "barge"]?session)',
        ' same => n,GotoIf($["${SOKRAT_SUP_MODE}" = "hijack"]?session)',
        ' same => n(deny),Hangup(21)',
        ' same => n(session),Goto(from-sokrat-supervise-session,${SOKRAT_SUP_EXT},${SOKRAT_SUP_MODE})',
        '',
        ' same => n(remote),GotoIf($["${FILTER(0-9A-Za-z_,${SOKRAT_SUP_RPEER})}" != "${SOKRAT_SUP_RPEER}"]?deny)',
        ' same => n,Set(SOKRAT_SUP_RKEY=${CUT(SOKRAT_SUP_RAW,|,8)})',
        ' same => n,GotoIf($["${FILTER(0-9a-f,${SOKRAT_SUP_RKEY})}" != "${SOKRAT_SUP_RKEY}"]?deny)',
        ' same => n,GotoIf($[${LEN(${SOKRAT_SUP_RKEY})} != 32]?deny)',
        ' same => n,Goto(from-sokrat-supervise-session,${SOKRAT_SUP_EXT},remote)',
        '',
        'exten => _X.,1,Hangup(21)',
        'exten => _.,1,Hangup(21)',
        '',
        // Only reachable by Goto from the validated paths above, at a mode
        // label; entering at priority 1 is refused.
        '[from-sokrat-supervise-session]',
        'exten => _X.,1,Hangup(21)',
        ...spyBlock('listen', 'quESv(2)'),
        '',
        ...spyBlock('whisper', 'quwESv(2)'),
        '',
        ' same => n(barge),Answer()',
        ' same => n,BridgeAdd(${SOKRAT_SUP_AGENT})',
        ' same => n,Hangup()',
        '',
        ' same => n(hijack),Answer()',
        ' same => n,AGI(hijack_call.py,${SOKRAT_SUP_EXT})',
        ' same => n,Hangup()',
        '',
        ` same => n(remote),Dial(IAX2/\${SOKRAT_SUP_RPEER}/${FED_EXTEN_PREFIX}\${SOKRAT_SUP_RKEY},30)`,
        ' same => n,Hangup()',
        'exten => _.,1,Hangup(21)',
        '',
        // Calls arriving from a federated hub. The per-site inbound context
        // (lib/federation-engine.js) sets SOKRAT_SUP_FROM_SITE and jumps here.
        '[from-sokrat-supervise-fed]',
        `exten => _${FED_EXTEN_PREFIX}.,1,NoOp(Sokrat federated supervisor call from site \${SOKRAT_SUP_FROM_SITE})`,
        ` same => n,Set(SOKRAT_SUP_KEY=\${EXTEN:${FED_EXTEN_PREFIX.length}})`,
        ' same => n,GotoIf($["${FILTER(0-9a-f,${SOKRAT_SUP_KEY})}" != "${SOKRAT_SUP_KEY}"]?deny)',
        ' same => n,GotoIf($[${LEN(${SOKRAT_SUP_KEY})} != 32]?deny)',
        ' same => n,GotoIf($["${SOKRAT_SUP_FROM_SITE}" = ""]?deny)',
        ' same => n,Set(CALLERID(num)=SITE${FILTER(0-9A-Za-z_-,${SOKRAT_SUP_FROM_SITE})})',
        ` same => n,Set(SOKRAT_SUP_RAW=\${DB_DELETE(${FED_ASTDB_FAMILY}/\${SOKRAT_SUP_KEY})})`,
        ' same => n,GotoIf($["${SOKRAT_SUP_RAW}" = ""]?deny)',
        ' same => n,GotoIf($["${CUT(SOKRAT_SUP_RAW,|,4)}" != "${SOKRAT_SUP_FROM_SITE}"]?deny)',
        ' same => n,Set(SOKRAT_SUP_MODE=${CUT(SOKRAT_SUP_RAW,|,1)})',
        ' same => n,Set(SOKRAT_SUP_EXT=${CUT(SOKRAT_SUP_RAW,|,2)})',
        ' same => n,Set(SOKRAT_SUP_EXP=${CUT(SOKRAT_SUP_RAW,|,3)})',
        ' same => n,Set(SOKRAT_SUP_AGENT=${CUT(SOKRAT_SUP_RAW,|,5)})',
        ' same => n,Set(SOKRAT_SUP_RPEER=)',
        ` same => n,Goto(from-sokrat-supervise,${SUPERVISE_EXTEN},checks)`,
        ' same => n(deny),Hangup(21)',
        'exten => _.,1,Hangup(21)',
        ''
    ];
    return lines.join('\n');
}

class SupervisorLineService {
    constructor({ db, encrypt = value => value, decrypt = value => value, config = {} } = {}) {
        if (!db) throw new Error('SupervisorLineService requires a database pool');
        this.db = db;
        this.encrypt = encrypt;
        this.decrypt = decrypt;
        // Resolve the PJSIP custom file at construction time (server.js builds the
        // service after dotenv.config()), so SOKRAT_WEBGUEST_PJSIP_FILE is visible
        // here. The webguest file is the top-level #include that `pjsip reload`
        // actually re-reads; pjsip_custom_post.conf is included inside [global]
        // and is not picked up by a live `pjsip reload`.
        const pjsipFile = config.pjsipFile
            || process.env.SOKRAT_SUPERVISE_PJSIP_FILE
            || process.env.SOKRAT_WEBGUEST_PJSIP_FILE
            || DEFAULT_PJSIP_FILE;
        this.config = {
            wssUrl: '',
            sipDomain: '',
            pjsipFile,
            dialplanFile: DEFAULT_DIALPLAN_FILE,
            extensionsCustomFile: DEFAULT_EXTENSIONS_CUSTOM,
            poolSize: clampInt(process.env.SUPERVISOR_LINE_POOL, 1, 100, DEFAULT_POOL_SIZE),
            leaseTtlSeconds: clampInt(process.env.SUPERVISOR_LINE_TTL, 30, 86400, DEFAULT_LEASE_TTL_SECONDS),
            writeFiles: true,
            reload: true,
            reaper: true,
            execFile: execFileAsync,
            asteriskBin: ASTERISK_BIN,
            ...config
        };
        this.reaperTimer = null;
        if (this.config.reaper) this.startReaper();
    }

    async ensureSchema() {
        for (const sql of TABLE_SQL) {
            await this.db.query(sql);
        }
        return true;
    }

    async ensurePool() {
        const [rows] = await this.db.query('SELECT COUNT(*) AS total FROM sokrat_supervisor_endpoints');
        const total = Number(rows[0]?.total || 0);
        const missing = Math.max(0, Number(this.config.poolSize) - total);
        for (let i = 0; i < missing; i += 1) {
            const username = `sv${randomHex(4)}`;
            const secret = randomToken(24);
            await this.db.query(
                'INSERT INTO sokrat_supervisor_endpoints (sip_username, sip_secret_enc, status) VALUES (?, ?, \'free\')',
                [username, this.encrypt(secret)]
            );
        }
        return { total: total + missing, added: missing };
    }

    async listEndpoints() {
        const [rows] = await this.db.query('SELECT id, sip_username, status, lease_id, lease_user, mode, target_extension, lease_expires_at, last_used_at, created_at FROM sokrat_supervisor_endpoints ORDER BY id ASC');
        return rows;
    }

    async syncConfig() {
        const [rows] = await this.db.query('SELECT sip_username, sip_secret_enc FROM sokrat_supervisor_endpoints ORDER BY id ASC');
        const endpoints = [];
        for (const row of rows) {
            const secret = this.decrypt(row.sip_secret_enc);
            if (!secret) {
                console.warn(`[supervisor-lines] cannot decrypt secret for endpoint ${row.sip_username}`);
                continue;
            }
            endpoints.push({ sip_username: row.sip_username, secret });
        }
        const pjsipBlock = renderSupervisorPjsipBlock(endpoints);
        const dialplanBlock = renderSupervisorDialplan();

        if (this.config.writeFiles) {
            let current = '';
            try { current = fs.readFileSync(this.config.pjsipFile, 'utf8'); } catch (_) {}
            const next = replaceManagedBlock(current, PJSIP_BEGIN, PJSIP_END, pjsipBlock);
            const pjsipChanged = next !== current;
            if (pjsipChanged) writeFileAtomic(this.config.pjsipFile, next);

            writeFileAtomic(this.config.dialplanFile, dialplanBlock);

            let custom = '';
            try { custom = fs.readFileSync(this.config.extensionsCustomFile, 'utf8'); } catch (_) {}
            const hasInclude = custom.split(/\r?\n/).some(line => line.trim() === DIALPLAN_INCLUDE);
            if (!hasInclude) {
                writeFileAtomic(this.config.extensionsCustomFile, `${custom.trimEnd()}\n\n${DIALPLAN_INCLUDE}\n`);
            }

            if (this.config.reload) {
                // Reload PJSIP only when the managed block actually changed.
                if (pjsipChanged) {
                    try {
                        await this.config.execFile(this.config.asteriskBin, ['-rx', 'pjsip reload'], { timeout: 15000 });
                    } catch (error) {
                        console.warn('[supervisor-lines] pjsip reload:', error.message);
                    }
                }
                try {
                    await this.config.execFile(this.config.asteriskBin, ['-rx', 'dialplan reload'], { timeout: 15000 });
                } catch (error) {
                    console.warn('[supervisor-lines] dialplan reload:', error.message);
                }
            }
        }
        return { endpoints: endpoints.length };
    }

    async lease({ user, mode, target, allowModeSwitch = false, targetChannel = '', remote = null }) {
        const normalizedMode = normalizeMode(mode);
        if (!normalizedMode) throw callError('INVALID_MODE', 'mode must be one of listen, whisper, barge, hijack.');
        const targetExt = String(target || '').trim();
        if (!isValidExtension(targetExt)) throw callError('INVALID_TARGET', 'targetExtension must be digits only.');
        const leaseUser = String(user || '').trim();
        if (!leaseUser) throw callError('INVALID_USER', 'A dashboard user is required to lease a supervisor line.');
        // Lease users are "u:<dashboard user id>"; only the digits reach the dialplan.
        const supervisorId = (/^u:(\d{1,10})$/.exec(leaseUser) || [])[1] || '';

        if (targetChannel && !/^(?:PJSIP|SIP)\/[A-Za-z0-9_@-]+-[0-9a-f]+$/i.test(targetChannel)) {
            throw callError('INVALID_CHANNEL', 'The target must be a local SIP channel.', 409);
        }
        if (remote && (!/^[A-Za-z0-9_]{1,64}$/.test(String(remote.peer || '')) || !/^[a-f0-9]{32}$/.test(String(remote.key || '')))) {
            throw callError('INVALID_REMOTE', 'The federated supervisor grant is invalid.', 502);
        }
        const ttlSeconds = Number(this.config.leaseTtlSeconds) || DEFAULT_LEASE_TTL_SECONDS;
        const expiresEpoch = Math.floor((Date.now() + ttlSeconds * 1000) / 1000);
        const callToken = crypto.randomBytes(16).toString('hex');

        // One line per dashboard user. A UNIQUE key on lease_user enforces this
        // even under the launcher/popup double-fetch race: the second write hits
        // ER_DUP_ENTRY and falls back to the re-point path below.
        for (let attempt = 0; attempt < 20; attempt += 1) {
            const [existingRows] = await this.db.query(
                `SELECT * FROM sokrat_supervisor_endpoints
                 WHERE lease_user = ? AND status = 'leased'
                 ORDER BY id ASC LIMIT 1`,
                [leaseUser]
            );
            if (existingRows.length) {
                const endpoint = existingRows[0];
                const [update] = await this.db.query(
                    `UPDATE sokrat_supervisor_endpoints
                     SET mode = ?, target_extension = ?, lease_expires_at = DATE_ADD(NOW(), INTERVAL ? SECOND), last_used_at = NOW()
                     WHERE id = ?`,
                    [normalizedMode, targetExt, ttlSeconds, endpoint.id]
                );
                if (update && update.affectedRows === 1) {
                    await this.writeAstDbKey(endpoint.sip_username, normalizedMode, targetExt, expiresEpoch, allowModeSwitch, callToken, targetChannel, remote, supervisorId);
                    return this.leaseDto(endpoint, normalizedMode, targetExt, ttlSeconds, allowModeSwitch, callToken);
                }
                continue;
            }

            const [freeRows] = await this.db.query(
                `SELECT * FROM sokrat_supervisor_endpoints WHERE status = 'free' ORDER BY id ASC LIMIT 1`
            );
            if (!freeRows.length) break;
            const candidate = freeRows[0];
            const leaseId = crypto.randomBytes(16).toString('hex');
            try {
                const [update] = await this.db.query(
                    `UPDATE sokrat_supervisor_endpoints
                     SET status = 'leased', lease_id = ?, lease_user = ?, mode = ?, target_extension = ?,
                         lease_expires_at = DATE_ADD(NOW(), INTERVAL ? SECOND), last_used_at = NOW()
                     WHERE id = ? AND status = 'free'`,
                    [leaseId, leaseUser, normalizedMode, targetExt, ttlSeconds, candidate.id]
                );
                if (update && update.affectedRows === 1) {
                    candidate.lease_id = leaseId;
                    await this.writeAstDbKey(candidate.sip_username, normalizedMode, targetExt, expiresEpoch, allowModeSwitch, callToken, targetChannel, remote, supervisorId);
                    return this.leaseDto(candidate, normalizedMode, targetExt, ttlSeconds, allowModeSwitch, callToken);
                }
                // Another request won the free row; retry.
            } catch (error) {
                // Another lease for the same user committed first; fall back to
                // re-pointing that lease on the next loop iteration.
                if (error && error.code === 'ER_DUP_ENTRY') continue;
                throw error;
            }
        }
        throw callError('POOL_EXHAUSTED', 'All supervisor lines are busy. Try again shortly.', 503);
    }

    async getLease(leaseId) {
        const id = String(leaseId || '').trim();
        if (!/^[a-f0-9]{32}$/.test(id)) throw callError('LEASE_NOT_FOUND', 'Supervisor lease not found.', 404);
        const [rows] = await this.db.query('SELECT * FROM sokrat_supervisor_endpoints WHERE lease_id = ? LIMIT 1', [id]);
        if (!rows.length) throw callError('LEASE_NOT_FOUND', 'Supervisor lease not found.', 404);
        const endpoint = rows[0];
        const secret = this.decrypt(endpoint.sip_secret_enc);
        if (!secret) throw callError('ENDPOINT_SECRET_UNAVAILABLE', 'Supervisor line credentials are unavailable.', 500);
        return this.leaseDto(endpoint, endpoint.mode, endpoint.target_extension, Number(this.config.leaseTtlSeconds));
    }

    // `user` (optional) scopes the call to the lease holder; server routes pass it.
    async heartbeat(leaseId, user) {
        const id = String(leaseId || '').trim();
        if (!/^[a-f0-9]{32}$/.test(id)) throw callError('LEASE_NOT_FOUND', 'Supervisor lease not found.', 404);
        const ttlSeconds = Number(this.config.leaseTtlSeconds) || DEFAULT_LEASE_TTL_SECONDS;
        const owner = user == null ? null : String(user);
        const [update] = await this.db.query(
            `UPDATE sokrat_supervisor_endpoints
             SET lease_expires_at = DATE_ADD(NOW(), INTERVAL ? SECOND), last_used_at = NOW()
             WHERE lease_id = ? AND status = 'leased'${owner == null ? '' : ' AND lease_user = ?'}`,
            owner == null ? [ttlSeconds, id] : [ttlSeconds, id, owner]
        );
        if (!update || update.affectedRows !== 1) throw callError('LEASE_NOT_FOUND', 'Supervisor lease not found.', 404);
        return { success: true, lease_id: id, lease_ttl_seconds: ttlSeconds };
    }

    async release(leaseId, user) {
        const id = String(leaseId || '').trim();
        if (!/^[a-f0-9]{32}$/.test(id)) return { success: true, released: false };
        const owner = user == null ? null : String(user);
        const [rows] = await this.db.query(
            `SELECT id, sip_username FROM sokrat_supervisor_endpoints WHERE lease_id = ?${owner == null ? '' : ' AND lease_user = ?'} LIMIT 1`,
            owner == null ? [id] : [id, owner]
        );
        if (!rows.length) return { success: true, released: false };
        const endpoint = rows[0];
        await this.db.query(
            `UPDATE sokrat_supervisor_endpoints
             SET status = 'free', lease_id = NULL, lease_user = NULL, mode = NULL, target_extension = NULL, lease_expires_at = NULL
             WHERE id = ?`,
            [endpoint.id]
        );
        await this.clearAstDbKey(endpoint.sip_username);
        await this.hangupEndpointChannels(endpoint.sip_username);
        return { success: true, released: true, lease_id: id };
    }

    async releaseByUser(user) {
        const leaseUser = String(user || '').trim();
        if (!leaseUser) return { success: true, released: 0 };
        const [rows] = await this.db.query(
            'SELECT id, sip_username FROM sokrat_supervisor_endpoints WHERE lease_user = ? AND status = \'leased\'',
            [leaseUser]
        );
        for (const endpoint of rows) {
            await this.db.query(
                `UPDATE sokrat_supervisor_endpoints
                 SET status = 'free', lease_id = NULL, lease_user = NULL, mode = NULL, target_extension = NULL, lease_expires_at = NULL
                 WHERE id = ?`,
                [endpoint.id]
            );
            await this.clearAstDbKey(endpoint.sip_username);
            await this.hangupEndpointChannels(endpoint.sip_username);
        }
        return { success: true, released: rows.length };
    }

    async reapExpired() {
        const [rows] = await this.db.query(
            `SELECT id, sip_username FROM sokrat_supervisor_endpoints
             WHERE status = 'leased' AND lease_expires_at IS NOT NULL AND lease_expires_at < NOW()`
        );
        for (const endpoint of rows) {
            await this.db.query(
                `UPDATE sokrat_supervisor_endpoints
                 SET status = 'free', lease_id = NULL, lease_user = NULL, mode = NULL, target_extension = NULL, lease_expires_at = NULL
                 WHERE id = ?`,
                [endpoint.id]
            );
            await this.clearAstDbKey(endpoint.sip_username);
            await this.hangupEndpointChannels(endpoint.sip_username);
        }
        await this.reapFederatedGrants();
        return { released: rows.length };
    }

    // Peer side: authorize one federated supervisor call. The hub dials
    // SOKRATSUP<key> over the IAX2 trunk within FED_GRANT_TTL_SECONDS; the
    // dialplan consumes the key once and checks it came from `site`.
    async grantFederated({ site, mode, target, targetChannel }) {
        const normalizedMode = normalizeMode(mode);
        if (!normalizedMode) throw callError('INVALID_MODE', 'mode must be one of listen, whisper, barge, hijack.');
        const targetExt = String(target || '').trim();
        if (!isValidExtension(targetExt)) throw callError('INVALID_TARGET', 'targetExtension must be digits only.');
        const siteCode = String(site || '').trim();
        if (!/^[A-Za-z0-9_-]{1,10}$/.test(siteCode)) throw callError('INVALID_SITE', 'Invalid federation site.', 403);
        if (!/^(?:PJSIP|SIP)\/[A-Za-z0-9_@-]+-[0-9a-f]+$/i.test(String(targetChannel || ''))) {
            throw callError('INVALID_CHANNEL', 'The target must be a local SIP channel.', 409);
        }
        const key = crypto.randomBytes(16).toString('hex');
        const expiresEpoch = Math.floor(Date.now() / 1000) + FED_GRANT_TTL_SECONDS;
        const value = `${normalizedMode}|${targetExt}|${expiresEpoch}|${siteCode}|${targetChannel}`;
        await this.config.execFile(this.config.asteriskBin, ['-rx', `database put ${FED_ASTDB_FAMILY} ${key} ${value}`], { timeout: 5000 });
        return { key, mode: normalizedMode, target: targetExt, target_channel: targetChannel };
    }

    // Grants the hub never dialed (it failed or the user closed the popup).
    async reapFederatedGrants() {
        let output = '';
        try {
            output = await this.config.execFile(this.config.asteriskBin, ['-rx', `database show ${FED_ASTDB_FAMILY}`], { timeout: 5000 });
        } catch (_) {
            return { released: 0 };
        }
        const now = Math.floor(Date.now() / 1000);
        let released = 0;
        const pattern = new RegExp(`^/${FED_ASTDB_FAMILY}/([a-f0-9]{32})\\s*:\\s*\\S+?\\|\\d+\\|(\\d+)\\|`);
        for (const line of String(output?.stdout ?? output ?? '').split(/\r?\n/)) {
            const match = pattern.exec(line.trim());
            if (!match || Number(match[2]) >= now) continue;
            await this.config.execFile(this.config.asteriskBin, ['-rx', `database del ${FED_ASTDB_FAMILY} ${match[1]}`], { timeout: 5000 }).catch(() => {});
            released += 1;
        }
        return { released };
    }

    startReaper() {
        if (this.reaperTimer) return;
        this.reaperTimer = setInterval(() => {
            this.reapExpired().catch(err => console.error('[supervisor-lines] reaper:', err.message));
        }, 30000);
        this.reaperTimer.unref?.();
    }

    stop() {
        if (this.reaperTimer) clearInterval(this.reaperTimer);
        this.reaperTimer = null;
    }

    // Fields: mode|target|expires|modeSwitch|token|agentChannel|remotePeer|remoteKey|supervisorUserId.
    // The dialplan CUTs them by position, so the remote pair is always present
    // (empty for a local session). The user id becomes the session's caller ID
    // (SUP<id>) so Call History can name the supervisor.
    async writeAstDbKey(username, mode, target, expiresEpoch, allowModeSwitch, callToken, targetChannel, remote = null, supervisorId = '') {
        const value = [
            mode, target, expiresEpoch, allowModeSwitch ? '1' : '0', callToken, targetChannel,
            remote ? remote.peer : '', remote ? remote.key : '', supervisorId
        ].join('|');
        await this.config.execFile(this.config.asteriskBin, ['-rx', `database put ${ASTDB_FAMILY} ${username} ${value}`], { timeout: 5000 });
    }

    async clearAstDbKey(username) {
        try {
            await this.config.execFile(this.config.asteriskBin, ['-rx', `database del ${ASTDB_FAMILY} ${username}`], { timeout: 5000 });
        } catch (_) {}
    }

    async hangupEndpointChannels(username) {
        try {
            const output = await this.config.execFile(this.config.asteriskBin, ['-rx', 'core show channels concise'], { timeout: 5000 });
            const lines = String(output?.stdout ?? output ?? '').split(/\r?\n/);
            const prefix = `PJSIP/${username}-`;
            for (const line of lines) {
                const channel = line.split('!')[0] || '';
                if (channel.startsWith(prefix)) {
                    await this.config.execFile(this.config.asteriskBin, ['-rx', `channel request hangup ${channel}`], { timeout: 5000 }).catch(() => {});
                }
            }
        } catch (_) {}
    }

    leaseDto(endpoint, mode, target, ttlSeconds, allowModeSwitch = false, callToken) {
        return {
            success: true,
            lease_id: endpoint.lease_id,
            extension: endpoint.sip_username,
            password: this.decrypt(endpoint.sip_secret_enc) || '',
            sip_domain: this.config.sipDomain || '',
            wss_url: this.config.wssUrl || '',
            dial: SUPERVISE_EXTEN,
            allow_mode_switch: allowModeSwitch,
            call_token: callToken,
            mode,
            target: String(target || ''),
            lease_ttl_seconds: Number(ttlSeconds) || DEFAULT_LEASE_TTL_SECONDS
        };
    }
}

module.exports = {
    SupervisorLineService,
    TABLE_SQL,
    PJSIP_BEGIN,
    PJSIP_END,
    DIALPLAN_INCLUDE,
    ASTDB_FAMILY,
    MODES,
    normalizeMode,
    isValidExtension,
    buildSupervisorEndpointSection,
    renderSupervisorPjsipBlock,
    renderSupervisorDialplan
};
