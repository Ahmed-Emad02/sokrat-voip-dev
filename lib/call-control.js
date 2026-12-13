/**
 * Shared Call-Control Service Module
 * Handles Call Spy (Listen, Whisper, Barge), Hijack, and Hangup operations
 * for both Sokrat UI routes and CRM Live actions.
 */

const { execFile } = require('child_process');

/**
 * Resolve device dial string (e.g. PJSIP/101 or SIP/101) from Asterisk devices table
 * @param {object} pool MySQL connection pool
 * @param {string} ext Extension number
 * @returns {Promise<string>} Dial channel string
 */
async function resolveDeviceChannel(pool, ext) {
    const cleanExt = String(ext || '').trim();
    if (!/^\d{2,10}$/.test(cleanExt)) return `PJSIP/${cleanExt}`;
    try {
        const [rows] = await pool.query('SELECT dial, tech FROM `asterisk`.`devices` WHERE id = ?', [cleanExt]);
        if (rows.length > 0 && rows[0].dial) {
            return rows[0].dial;
        }
    } catch (_) {}
    return `PJSIP/${cleanExt}`;
}

/**
 * Execute Call Spy (Listen 222, Whisper 223, Barge 224)
 * @param {object} pool
 * @param {object|null} amiClient
 * @param {string} asteriskBin
 * @param {object} params { supervisorExt, targetExt, mode }
 */
async function executeCallSpy(pool, amiClient, asteriskBin, params) {
    const { supervisorExt, targetExt, mode } = params;
    const cleanSup = String(supervisorExt || '').trim();
    const cleanTarget = String(targetExt || '').trim();

    if (!/^\d{2,10}$/.test(cleanSup) || !/^\d{2,10}$/.test(cleanTarget)) {
        throw new Error('Invalid extension format');
    }

    const spyPrefixMap = { listen: '222', whisper: '223', barge: '224' };
    let prefix = spyPrefixMap[mode] || '222';
    if (pool) {
        try {
            const spyId = mode === 'whisper' ? 'spy_whisper' : (mode === 'barge' ? 'spy_barge' : 'spy_listen');
            const [rows] = await pool.query('SELECT code, enabled FROM `asterisk`.`sokrat_call_codes` WHERE id = ?', [spyId]);
            if (rows.length && rows[0].enabled && rows[0].code) {
                prefix = String(rows[0].code).replace(/\[Ext\]/gi, '').trim() || prefix;
            }
        } catch (_) {}
    }
    const spyExten = `${prefix}${cleanTarget}`;

    const supervisorChan = await resolveDeviceChannel(pool, cleanSup);

    if (amiClient) {
        const autoAnswerVars = [
            '__SIPADDHEADER=X-Call-Purpose: Monitoring',
            'PJSIP_HEADER(add,Alert-Info)=info=alert-autoanswer',
            'PJSIP_HEADER(add,Call-Info)=<sip:127.0.0.1>\\;answer-after=0',
            'SIPADDHEADER=Alert-Info: info=alert-autoanswer',
            'SIPADDHEADER=Call-Info: <sip:127.0.0.1>\\;answer-after=0'
        ].join(',');
        amiClient.write(`Action: Originate\r\nChannel: ${supervisorChan}\r\nContext: from-internal\r\nExten: ${spyExten}\r\nPriority: 1\r\nCallerID: "Call Spy" <${spyExten}>\r\nVariable: ${autoAnswerVars}\r\nAsync: true\r\n\r\n`);
    } else {
        await new Promise((resolve, reject) => {
            execFile(asteriskBin || '/usr/sbin/asterisk', ['-rx', `channel originate ${supervisorChan} extension ${spyExten}@from-internal`], (err) => {
                if (err) return reject(err);
                resolve();
            });
        });
    }
}

/**
 * Execute Call Hangup
 * @param {object|null} amiClient
 * @param {string} asteriskBin
 * @param {object|function} activeCallsObj Map or function returning activeCalls
 * @param {string} targetExt
 */
async function executeCallHangup(amiClient, asteriskBin, activeCallsObj, targetExt) {
    const cleanTarget = String(targetExt || '').trim();
    const activeCallsMap = typeof activeCallsObj === 'function' ? activeCallsObj() : activeCallsObj;
    
    let targetChan = null;
    if (activeCallsMap && activeCallsMap[cleanTarget]) {
        targetChan = activeCallsMap[cleanTarget].channel;
    }

    if (!targetChan) {
        throw new Error(`No active call channel found for extension ${cleanTarget}`);
    }

    if (amiClient) {
        amiClient.write(`Action: Hangup\r\nChannel: ${targetChan}\r\n\r\n`);
    } else {
        await new Promise((resolve, reject) => {
            execFile(asteriskBin || '/usr/sbin/asterisk', ['-rx', `channel request hangup ${targetChan}`], (err) => {
                if (err) return reject(err);
                resolve();
            });
        });
    }
}

/**
 * Execute Call Hijack (Steal Call 225)
 * @param {object} pool
 * @param {object|null} amiClient
 * @param {string} asteriskBin
 * @param {object} params { supervisorExt, targetExt, activeCallsObj }
 */
async function executeCallHijack(pool, amiClient, asteriskBin, params) {
    const { supervisorExt, targetExt, activeCallsObj } = params || {};
    const cleanSup = String(supervisorExt || '').trim();
    const cleanTarget = String(targetExt || '').trim();

    if (!/^\d{2,10}$/.test(cleanSup) || !/^\d{2,10}$/.test(cleanTarget)) {
        throw new Error('Invalid extension format');
    }

    if (activeCallsObj) {
        const activeCallsMap = typeof activeCallsObj === 'function' ? activeCallsObj() : activeCallsObj;
        if (activeCallsMap && !activeCallsMap[cleanTarget]) {
            throw new Error(`No active call found for extension ${cleanTarget}`);
        }
    }

    let prefix = '225';
    if (pool) {
        try {
            const [rows] = await pool.query('SELECT code, enabled FROM `asterisk`.`sokrat_call_codes` WHERE id = "spy_hijack"');
            if (rows.length && rows[0].enabled && rows[0].code) {
                prefix = String(rows[0].code).replace(/\[Ext\]/gi, '').trim() || prefix;
            }
        } catch (_) {}
    }
    const hijackExten = `${prefix}${cleanTarget}`;
    const supervisorChan = await resolveDeviceChannel(pool, cleanSup);

    if (amiClient) {
        const autoAnswerVars = [
            '__SIPADDHEADER=X-Call-Purpose: Monitoring',
            'PJSIP_HEADER(add,Alert-Info)=info=alert-autoanswer',
            'PJSIP_HEADER(add,Call-Info)=<sip:127.0.0.1>\\;answer-after=0',
            'SIPADDHEADER=Alert-Info: info=alert-autoanswer',
            'SIPADDHEADER=Call-Info: <sip:127.0.0.1>\\;answer-after=0'
        ].join(',');
        amiClient.write(`Action: Originate\r\nChannel: ${supervisorChan}\r\nContext: from-internal\r\nExten: ${hijackExten}\r\nPriority: 1\r\nCallerID: "Call Hijack" <${hijackExten}>\r\nVariable: ${autoAnswerVars}\r\nAsync: true\r\n\r\n`);
    } else {
        await new Promise((resolve, reject) => {
            execFile(asteriskBin || '/usr/sbin/asterisk', ['-rx', `channel originate ${supervisorChan} extension ${hijackExten}@from-internal`], (err) => {
                if (err) return reject(err);
                resolve();
            });
        });
    }
}

/**
 * Resolve channels involved in a call transfer for source extension
 * @param {string} conciseOutput Output from `core show channels concise`
 * @param {string} sourceExt Source extension number
 * @param {string} [activeChan] Known channel for source extension
 * @returns {{ sourceChan: string, channelToRedirect: string, isBridged: boolean }}
 */
function resolveTransferChannels(conciseOutput, sourceExt, activeChan) {
    const cleanSource = String(sourceExt || '').trim();
    const rows = String(conciseOutput || '')
        .split(/\r?\n/)
        .map(l => l.trim())
        .filter(Boolean)
        .map(l => l.split('!'))
        .filter(parts => parts.length >= 7)
        .map(parts => ({
            chan: parts[0].trim(),
            exten: (parts[2] || '').trim(),
            app: (parts[5] || '').trim(),
            data: (parts[6] || '').trim(),
            parts
        }));
    const isNone = v => !v || v === '(None)' || v === 'None' || v === 'none';
    // Asterisk 12+ concise columns: ...!amaflags!duration!bridgeid!uniqueid.
    // Asterisk 1.8 put the bridged peer's *name* at index 11; newer versions
    // put the duration there, so only a value that looks like a channel name
    // ("Tech/...") is ever used as a peer.
    const bridgeOf = row => (row.parts.length >= 13 ? row.parts[12].trim() : '');
    const legacyPeerOf = row => {
        const v = row.parts.length >= 12 ? row.parts[11].trim() : '';
        return !isNone(v) && v.includes('/') ? v : '';
    };

    // 1. The extension's own leg, matched by channel name only. Caller ID is
    //    never used: an outbound trunk leg inherits the agent's number as its
    //    caller ID and would otherwise be mistaken for the agent.
    const ownPrefixes = [`PJSIP/${cleanSource}-`, `SIP/${cleanSource}-`, `IAX2/${cleanSource}-`];
    const isOwnLeg = chan => ownPrefixes.some(prefix => chan.startsWith(prefix));
    const known = String(activeChan || '').trim();
    let source = rows.find(row => known && row.chan === known)
        || rows.find(row => isOwnLeg(row.chan))
        || rows.find(row => row.chan.startsWith(`Local/${cleanSource}@`))
        || null;
    // A known channel that Asterisk no longer lists is still the best guess
    // when there is no snapshot at all.
    const sourceChan = source ? source.chan : (rows.length ? '' : known);

    // 2. Answered call: the other member of the same bridge.
    let peerChan = '';
    let isBridged = false;
    const bridgeId = source ? bridgeOf(source) : '';
    if (!isNone(bridgeId)) {
        // A supervisor barging in (built-in supervisor line) shares the bridge;
        // it is never the party to transfer.
        const members = rows.filter(row => row.chan !== sourceChan && bridgeOf(row) === bridgeId);
        const peer = members.find(row => !/^PJSIP\/sv[0-9a-f]{8}-/.test(row.chan)) || null;
        if (peer) { peerChan = peer.chan; isBridged = true; }
    }
    if (!peerChan && source) {
        const legacy = legacyPeerOf(source);
        if (legacy && legacy !== sourceChan) { peerChan = legacy; isBridged = true; }
    }

    // 3. Ringing call: the caller leg that is dialing this extension.
    if (!peerChan && sourceChan) {
        const dialsSource = new RegExp(`(^|[/&])${cleanSource}([,&/]|$)`);
        const caller = rows.find(row => row.chan !== sourceChan
            && (row.app === 'Dial' || row.app === 'Queue')
            && (dialsSource.test(row.data) || row.exten === cleanSource));
        if (caller) peerChan = caller.chan;
    }

    // 4. The extension placed the call and it is still ringing out: move the
    //    extension's own leg.
    return {
        sourceChan,
        channelToRedirect: peerChan || sourceChan,
        isBridged
    };
}

function runAsteriskCli(runner, bin, command) {
    return new Promise((resolve) => {
        runner(bin, ['-rx', command], (err, stdout, stderr) => {
            resolve({ err, output: `${stdout || ''}${stderr || ''}`.trim() });
        });
    });
}

const CLI_FAILURE = /not found|failed|unable|no such|error/i;

/**
 * Execute Call Transfer (Blind Transfer to destination extension)
 * @param {object} pool MySQL connection pool
 * @param {object|null} amiClient Asterisk Manager Interface client
 * @param {string} asteriskBin Path to asterisk binary
 * @param {object} params { sourceExt, destinationExt, activeCallsObj, conciseOutput }
 */
async function executeCallTransfer(pool, amiClient, asteriskBin, params) {
    const { sourceExt, destinationExt, activeCallsObj } = params || {};
    const cleanSource = String(sourceExt || '').trim();
    const cleanDst = String(destinationExt || '').trim();

    if (!/^\d{2,10}$/.test(cleanSource)) {
        throw new Error('Invalid source extension format');
    }
    if (!/^\+?\d{2,15}$/.test(cleanDst)) {
        throw new Error('Invalid destination extension format');
    }
    if (cleanSource === cleanDst) {
        throw new Error('Cannot transfer call to the same extension');
    }

    const activeCallsMap = typeof activeCallsObj === 'function' ? activeCallsObj() : activeCallsObj;
    let knownChan = '';
    if (activeCallsMap && activeCallsMap[cleanSource]) {
        knownChan = activeCallsMap[cleanSource].channel || '';
    }

    const bin = asteriskBin || '/usr/sbin/asterisk';
    const runner = (params && typeof params.execFile === 'function') ? params.execFile : execFile;
    let conciseOutput = params?.conciseOutput !== undefined ? String(params.conciseOutput) : null;
    if (conciseOutput === null) {
        const snapshot = await runAsteriskCli(runner, bin, 'core show channels concise');
        conciseOutput = snapshot.err ? '' : snapshot.output;
    }
    const { sourceChan, channelToRedirect, isBridged } = resolveTransferChannels(conciseOutput, cleanSource, knownChan);

    if (!channelToRedirect) {
        throw new Error(`No active call or channel found for extension ${cleanSource}`);
    }

    // The CLI answers with the outcome ("successfully redirected" / "not
    // found"), so a transfer is only reported once Asterisk confirms it.
    const redirect = await runAsteriskCli(runner, bin, `channel redirect ${channelToRedirect} from-internal,${cleanDst},1`);
    if (CLI_FAILURE.test(redirect.output) || (redirect.err && !redirect.output)) {
        throw new Error(`Transfer failed: the call on extension ${cleanSource} could not be moved to ${cleanDst} (${redirect.output || (redirect.err && redirect.err.message) || 'no response from Asterisk'}).`);
    }

    // The other party is now on its way to the destination; release the
    // extension's own leg only after that succeeded.
    if (isBridged && sourceChan && sourceChan !== channelToRedirect) {
        await runAsteriskCli(runner, bin, `channel request hangup ${sourceChan}`);
    }

    return {
        success: true,
        sourceExtension: cleanSource,
        destinationExtension: cleanDst,
        redirectedChannel: channelToRedirect,
        isBridged
    };
}

module.exports = {
    resolveDeviceChannel,
    executeCallSpy,
    executeCallHangup,
    executeCallHijack,
    executeCallTransfer,
    resolveTransferChannels
};
