'use strict';

/**
 * Channel selection for extension call deflection and dongle-call labelling.
 *
 * Input rows are normalized channel snapshots (from AMI CoreShowChannels):
 *   { channel, uniqueid, linkedid, state, application, data, exten, bridgedChannel }
 *
 * Pure functions only: no IO, no AMI, no database.
 */

const DONGLE_CHANNEL_RE = /^Dongle\/([^-\s]+)-/i;
const ENDPOINT_CHANNEL_RE = /^(?:SIP|PJSIP)\/(\d{1,12})-/i;

function normalizeAmiChannelRow(event) {
    const bridgeId = String((event && event.BridgeId) || '').trim();
    return {
        channel: String((event && event.Channel) || '').trim(),
        uniqueid: String((event && event.Uniqueid) || '').trim(),
        linkedid: String((event && (event.Linkedid || event.Uniqueid)) || '').trim(),
        state: String((event && (event.ChannelStateDesc || event.State)) || '').trim(),
        application: String((event && event.Application) || '').trim(),
        data: String((event && event.ApplicationData) || '').trim(),
        exten: String((event && (event.Exten || event.Extension)) || '').trim(),
        bridgeId: /^(?:<none>|-|none)$/i.test(bridgeId) ? '' : bridgeId
    };
}

function isRinging(state) {
    return /^ring(?:ing)?$/i.test(String(state || '').trim());
}

function isUp(state) {
    return /^up$/i.test(String(state || '').trim());
}

function isLocalChannel(channel) {
    return /^Local\//i.test(String(channel || ''));
}

// Local/<x>@<ctx>-<id>;2 is the dialplan helper leg of a Local pair.
function isLocalHelperLeg(channel) {
    return /^Local\/.*;2$/i.test(String(channel || ''));
}

function isExtensionChannel(channel, extension) {
    const match = String(channel || '').match(ENDPOINT_CHANNEL_RE);
    return Boolean(match && match[1] === extension);
}

function dialsExtension(row, extension) {
    const app = String(row.application || '').toLowerCase();
    if (app !== 'dial' && app !== 'appdial' && app !== 'queue') return false;
    const data = String(row.data || '');
    if (!data) return false;
    const pattern = new RegExp(`(?:^|[/,=:&])${extension}(?:$|[-@,&])`);
    return pattern.test(data) || pattern.test(data.split(',')[0] || '');
}

function usableRows(rows) {
    return (Array.isArray(rows) ? rows : []).filter(row => row && String(row.channel || '').trim());
}

/**
 * Pick the callee leg ringing the extension and the caller leg to deflect.
 * @returns {{ calleeChannel: string|null, callerChannel: string|null, linkedid: string, reason: string }}
 */
function selectDeflectChannels(rows, extension) {
    const ext = String(extension || '').trim();
    const empty = { calleeChannel: null, callerChannel: null, linkedid: '', reason: 'no_ringing_call' };
    if (!/^\d{1,12}$/.test(ext)) return { ...empty, reason: 'invalid_extension' };

    const list = usableRows(rows);
    const callee = list.find(row => isExtensionChannel(row.channel, ext) && isRinging(row.state)) || null;
    // An answered (Up) or absent extension channel is not a deflectable inbound ring.
    if (!callee) return empty;

    const linkedid = String(callee.linkedid || callee.uniqueid || '');
    if (!linkedid) return empty;

    const candidates = list.filter(row =>
        row.channel !== callee.channel &&
        String(row.linkedid || '') === linkedid &&
        !isExtensionChannel(row.channel, ext)
    );
    if (candidates.length === 0) return { ...empty, calleeChannel: callee.channel, linkedid };

    // Prefer the channel that originated the call (uniqueid == linkedid): the
    // trunk/dongle channel for inbound calls, or the internal caller.
    let caller = candidates.find(row =>
        row.uniqueid && row.uniqueid === linkedid && !isLocalChannel(row.channel)) || null;

    // Otherwise the channel running Dial/Queue toward this extension.
    if (!caller) {
        caller = candidates.find(row => !isLocalChannel(row.channel) && dialsExtension(row, ext)) || null;
    }

    // Any non-Local leg of the same call (trunk or peer endpoint).
    if (!caller) {
        caller = candidates.find(row => !isLocalChannel(row.channel)) || null;
    }

    // Local pairs: the ;1 leg is the caller side; the ;2 helper is the last resort.
    if (!caller) {
        caller = candidates.find(row => !isLocalHelperLeg(row.channel)) ||
            candidates.find(row => isLocalHelperLeg(row.channel)) || null;
    }

    if (!caller) return { ...empty, calleeChannel: callee.channel, linkedid };
    return {
        calleeChannel: callee.channel,
        callerChannel: caller.channel,
        linkedid,
        reason: 'ok'
    };
}

/**
 * Find the GSM dongle channel carrying the extension's current call.
 * @returns {{ id: string, channel: string }|null}
 */
function findDongleChannel(rows, extension) {
    const ext = String(extension || '').trim();
    if (!/^\d{1,12}$/.test(ext)) return null;
    const list = usableRows(rows);
    const own = list.filter(row => isExtensionChannel(row.channel, ext));
    if (own.length === 0) return null;

    const ordered = own.slice().sort((a, b) => (isUp(b.state) ? 1 : 0) - (isUp(a.state) ? 1 : 0));
    for (const channel of ordered) {
        const linkedid = String(channel.linkedid || channel.uniqueid || '');
        if (linkedid) {
            const match = list.find(row =>
                row.channel !== channel.channel &&
                String(row.linkedid || '') === linkedid &&
                DONGLE_CHANNEL_RE.test(row.channel)
            );
            if (match) return { id: match.channel.match(DONGLE_CHANNEL_RE)[1], channel: match.channel };
        }
        const bridgeId = String(channel.bridgeId || '');
        if (bridgeId) {
            const bridged = list.find(row =>
                row.channel !== channel.channel &&
                String(row.bridgeId || '') === bridgeId &&
                DONGLE_CHANNEL_RE.test(row.channel)
            );
            if (bridged) return { id: bridged.channel.match(DONGLE_CHANNEL_RE)[1], channel: bridged.channel };
        }
    }
    return null;
}

/**
 * SIM number as the app may show it. Asterisk prints `Unknown`/`-`/`None`
 * for a modem that cannot read its SIM, and some SIMs store their own number
 * with a stray leading `+0` (`+0122...`).
 * @param {unknown} value
 * @returns {string} normalized number, '' when unknown
 */
function normalizeSimNumber(value) {
    const number = String(value == null ? '' : value).trim();
    if (!number || /^(?:-|unknown|none)$/i.test(number)) return '';
    return number.replace(/^\+0/, '0');
}

/**
 * Public call-state payload for a dongle call.
 * @param {object} dongleNumbers lowercase dongle name -> SIM phone number
 * @returns {{ id: string, number: string }|null}
 */
function buildViaDongle(rows, extension, dongleNumbers) {
    const found = findDongleChannel(rows, extension);
    if (!found) return null;
    const map = dongleNumbers && typeof dongleNumbers === 'object' ? dongleNumbers : {};
    const key = String(found.id || '').toLowerCase();
    const raw = map[key] !== undefined ? map[key] : map[found.id];
    return { id: found.id, number: normalizeSimNumber(raw) };
}

/**
 * FreePBX creates `vmu<ext>` in `ext-local` for extensions with a mailbox.
 * Redirecting the ringing caller there leaves the caller a message.
 * @returns {{ context: string, exten: string, priority: number }|null}
 */
function buildVoicemailRedirect(extension) {
    const ext = String(extension || '').trim();
    if (!/^\d{1,12}$/.test(ext)) return null;
    return { context: 'ext-local', exten: `vmu${ext}`, priority: 1 };
}

module.exports = {
    normalizeAmiChannelRow,
    selectDeflectChannels,
    findDongleChannel,
    normalizeSimNumber,
    buildViaDongle,
    buildVoicemailRedirect
};
