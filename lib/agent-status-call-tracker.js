'use strict';

/**
 * Agent-status call tracker.
 *
 * Sokrat's operator panel exposes an agent availability status
 * (`synq_agent_status`).  The existing `activeCalls` map in server.js is a UI
 * snapshot: it is deliberately forgiving, it shows ringing calls, it is rebuilt
 * from several heuristics and it can be corrected by a CLI reconciliation.  It
 * is not precise enough to decide when an agent actually stops talking, because
 * a duplicate Hangup, a hold/unhold pair, a transfer's intermediate legs, a
 * second overlapping call or a supervisor's spy session can all make a naive
 * tracker release the agent too early.
 *
 * This module is a pure, side-effect-free AMI reducer with one external effect:
 * it calls `onCallEnd` exactly once when an extension stops having any
 * *connected* call.  It does not know about the database or Socket.IO, so it is
 * easy to test with synthetic AMI events.
 *
 * Contract:
 *
 *   const tracker = createAgentStatusCallTracker({
 *       getExtension(value),  // -> configured SIP/PJSIP extension or ''
 *       onCallEnd({ extension, direction, queue }),
 *       // optional:
 *       onError(error),
 *       now(),
 *       logger: console
 *   });
 *
 *   tracker.handleEvent(amiEvent);        // returns the payloads emitted now
 *   tracker.isBusy(extension);            // connected call present?
 *   tracker.reset();                      // drop state, never emit
 *   tracker.reconcile(channels, options); // rebuild after AMI reconnect
 *
 * `getExtension(value)` may receive a full channel (`PJSIP/107-0000000a`), a
 * queue member (`Local/107@from-queue/n`), a dial target (`PJSIP/107,30`) or a
 * bare number (`107`).  It must return the configured extension for all of
 * those forms, or an empty value when the value is not an existing extension.
 * This is what keeps trunk channels, supervisor pool endpoints and arbitrary
 * outside numbers out of the tracker.
 *
 * Call identity is Asterisk's `Linkedid`.  A transfer, a queue member's local
 * channel, a blind transfer and a second leg of the same conversation keep the
 * same linkedid; independent/overlapping calls do not.  Channels are grouped by
 * that ID, so only the extension's own endpoint channels decide whether the
 * extension is still in the conversation.
 *
 * `direction` is derived from reliable call evidence, in this order:
 *   - a queue join/queue member leg       -> inbound
 *   - the oldest non-Local channel is a trunk/external channel -> inbound
 *   - the oldest non-Local channel is the extension itself     -> internal if
 *     the call dials another configured extension, otherwise outbound
 *   - no origin evidence                  -> internal (safe PBX-only default)
 *
 * `queue` is true when the call was seen joining a queue, or when its local
 * channel / context / dial string carries FreePBX's `from-queue` marker.
 *
 * Exclusions enforced by the state machine:
 *   - Unanswered calls: an origin channel being Up is not an answer.  An answer
 *     needs a bridge, a DialEnd ANSWER, AgentConnect, or an Up *other* channel
 *     (the agent answering an inbound call, a trunk answering an outbound call,
 *     or the callee answering an internal call).
 *   - Duplicate events: channel removal and call deletion are idempotent, and
 *     `HangupRequest`/`SoftHangupRequest` are not terminal.
 *   - Hold: Hold/Unhold/MusicOnHold never change the connected latch.
 *   - Transfer leg churn: transfer events merge the consulted and transferred
 *     calls, and an extension only becomes idle when it has no connected
 *     endpoint channel left at all.
 *   - Overlap: busy is a per-extension set of connected calls.  The callback
 *     fires only when that set becomes empty, so ending one of two calls does
 *     not release the agent.
 *   - Supervision: ChanSpy/ExtenSpy calls, `from-sokrat-supervise` contexts and
 *     the `sv<hex>` supervisor pool are excluded from agent status.  A spy
 *     attaching to an agent's real call never ends that call.
 */

const END_EVENTS = new Set(['Hangup', 'ChannelDestroy']);
const NON_TERMINAL_HANGUP_EVENTS = new Set([
    'HangupRequest', 'SoftHangupRequest', 'SoftHangup', 'ChannelHangupRequest'
]);
const TRANSFER_EVENTS = new Set(['Transfer', 'BlindTransfer', 'AttendedTransfer']);
const ANSWERING_BRIDGE_EVENTS = new Set(['Bridge', 'BridgeEnter', 'BridgeAdd', 'Link']);
const BRIDGE_LEAVE_EVENTS = new Set(['BridgeLeave', 'Unlink', 'BridgeDestroy']);
const HOLD_EVENTS = new Set(['Hold', 'Unhold', 'MusicOnHoldStart', 'MusicOnHoldStop']);

// Events that can carry useful call metadata.  Anything else is ignored before
// any channel state is changed.
const CALL_EVENTS = new Set([
    'Newchannel', 'Newstate', 'NewCallerid',
    'DialBegin', 'DialState', 'DialEnd',
    'Bridge', 'BridgeEnter', 'BridgeAdd', 'Link',
    'BridgeLeave', 'Unlink', 'BridgeDestroy',
    'Hold', 'Unhold', 'MusicOnHoldStart', 'MusicOnHoldStop',
    'QueueCallerJoin', 'QueueCallerLeave',
    'AgentCalled', 'AgentConnect', 'AgentRingNoAnswer',
    'Transfer', 'BlindTransfer', 'AttendedTransfer',
    'Masquerade', 'Rename', 'OriginateResponse',
    'ChanSpyStart', 'ChanSpyStop'
]);

// Local channels are dialplan plumbing.  We keep them for queue/context
// evidence, but they can never make an extension busy.
const LOCAL_TECH_RE = /^Local[0-9]?$/i;

// Technologies that represent a trunk / outside party.  SIP and PJSIP are
// handled separately because an unknown endpoint is a trunk, while a known
// one is an extension.
const EXTERNAL_TECHS = new Set([
    'DONGLE', 'DAHDI', 'ZAP', 'IAX2', 'IAX', 'CUSTOM', 'H323', 'MISDN',
    'UNICALL', 'MGCP', 'SKINNY', 'MOTIF', 'CONSOLE', 'SIP', 'PJSIP'
]);

const SUPERVISOR_CHANNEL_RE = /^(?:SIP|PJSIP)\/sv[0-9a-f]{8}(?:-|$)/i;
const SUPERVISION_CONTEXT_RE = /(?:^|[-_])sokrat-supervise(?:[-_]|$)|from-sokrat-supervise/i;
const SUPERVISION_APP_RE = /^(?:ChanSpy|ExtenSpy)$/i;
const SUPERVISION_CID_NAME_RE = /^"?Supervision(?:\s|"|$)/i;

const QUEUE_CONTEXT_RE = /(?:^|[@\/_-])(?:from-)?queues?(?:[@\/_-]|$)/i;

const MAX_HINT_ENTRIES = 4000;
const HINT_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const ENDED_KEY_TTL_MS = 60 * 1000;
const CREATE_EVENTS = new Set([
    'Newchannel', 'Newstate', 'DialBegin', 'DialState', 'OriginateResponse'
]);

function text(value) {
    return value == null ? '' : String(value).trim();
}

function firstField(object, ...names) {
    if (!object) return '';
    for (const name of names) {
        const value = object[name];
        if (value !== undefined && value !== null && value !== '') return value;
    }
    return '';
}

/** Split an Asterisk channel into technology and endpoint name. */
function channelEndpoint(channel) {
    const value = text(channel);
    if (!value) return null;
    const match = /^(SIP|PJSIP)\/(.+)$/i.exec(value);
    if (!match) return null;
    let endpoint = match[2].trim();
    // chan_sip/chan_pjsip append a "-<unique suffix>" to channel names.  The
    // suffix is normally hex; an endpoint itself may contain a hyphen, so only
    // strip a trailing suffix that looks like Asterisk's channel counter.
    endpoint = endpoint.replace(/-[0-9a-f]{6,}$/i, '');
    endpoint = endpoint.split('@')[0].split(';')[0].split(',')[0];
    if (!endpoint) return null;
    return { tech: match[1].toUpperCase(), endpoint };
}

/** Extension carried by a Local/... channel, e.g. Local/107@from-queue/n. */
function localChannelExtension(channel) {
    const value = text(channel);
    const match = /^Local[0-9]?\/([^@\/;,]+)(?:[@;\/,]|$)/i.exec(value);
    return match ? text(match[1]) : '';
}

function technologyOf(channel) {
    const value = text(channel);
    const slash = value.indexOf('/');
    return slash > 0 ? value.slice(0, slash).toUpperCase() : '';
}

function isChannelLike(value) {
    return /^[A-Za-z0-9_]+\//.test(text(value));
}

function isUpState(event) {
    const state = text(firstField(event, 'ChannelState', 'State'));
    const desc = text(firstField(event, 'ChannelStateDesc', 'StateDesc')).toLowerCase();
    return desc === 'up' || state === '6';
}

function isSnapshotUp(event) {
    if (isUpState(event)) return true;
    const desc = text(firstField(
        event, 'ChannelStateDesc', 'StateDesc', 'State', 'state', 'stateDesc', 'ChannelState'
    )).toLowerCase();
    return desc === 'up' || desc === 'in call' || desc === 'incall' || desc === 'talking';
}

function looksLikeQueue(...values) {
    return values.some((value) => {
        const textValue = text(value);
        return Boolean(textValue) && QUEUE_CONTEXT_RE.test(textValue);
    });
}

function isSupervisionText(...values) {
    return values.some((value) => {
        const textValue = text(value);
        if (!textValue) return false;
        return SUPERVISION_CONTEXT_RE.test(textValue) ||
            SUPERVISION_CID_NAME_RE.test(textValue);
    });
}

function isSupervisionApplication(value) {
    return SUPERVISION_APP_RE.test(text(value));
}

function callKeyList(event) {
    const channels = [];
    const uniqueids = [];
    const linkedids = [];
    const add = (array, value) => {
        const clean = text(value);
        if (clean && !array.includes(clean)) array.push(clean);
    };
    const addChannel = (value) => {
        if (isChannelLike(value)) add(channels, value);
    };

    for (const field of [
        'Channel', 'channel', 'Channel1', 'Channel2', 'DestChannel',
        'DestinationChannel', 'SourceChannel', 'Transferee', 'Transferer',
        'SpyerChannel', 'SpyeeChannel', 'MemberName', 'Interface', 'Original',
        'Clone', 'BridgedChannel', 'ConnectedChannel'
    ]) addChannel(event[field]);

    for (const field of [
        'Uniqueid', 'UniqueID', 'uniqueid', 'Uniqueid1', 'Uniqueid2',
        'DestUniqueid', 'DestinationUniqueid', 'SourceUniqueid',
        'TransfererUniqueid', 'TransfereeUniqueid', 'SpyerUniqueid',
        'SpyeeUniqueid', 'OriginalUniqueid', 'CloneUniqueid'
    ]) add(uniqueids, event[field]);

    for (const field of [
        'Linkedid', 'LinkedID', 'linkedid', 'Linkedid1', 'Linkedid2',
        'DestLinkedid', 'DestinationLinkedid', 'SourceLinkedid',
        'TransfererLinkedid', 'TransfereeLinkedid', 'SpyerLinkedid',
        'SpyeeLinkedid', 'OriginalLinkedid', 'CloneLinkedid'
    ]) add(linkedids, event[field]);

    return { channels, uniqueids, linkedids };
}

function normalizeSnapshot(input) {
    if (!input) return [];
    if (Array.isArray(input)) return input;
    if (Array.isArray(input.channels)) return input.channels;
    if (typeof input[Symbol.iterator] === 'function' && typeof input !== 'string') {
        return Array.from(input);
    }
    return [];
}

function validDirection(value) {
    const direction = text(value).toLowerCase();
    return direction === 'inbound' || direction === 'outbound' || direction === 'internal'
        ? direction
        : '';
}

class AgentStatusCallTracker {
    constructor(options = {}) {
        if (typeof options.getExtension !== 'function') {
            throw new TypeError('createAgentStatusCallTracker requires getExtension()');
        }
        if (typeof options.onCallEnd !== 'function') {
            throw new TypeError('createAgentStatusCallTracker requires onCallEnd()');
        }

        this.getExtension = options.getExtension;
        this.onCallEnd = options.onCallEnd;
        this.onError = typeof options.onError === 'function' ? options.onError : null;
        this.logger = options.logger || null;
        this.now = typeof options.now === 'function' ? options.now : Date.now;

        this.calls = new Map();            // internal call id -> call
        this.callByChannel = new Map();    // channel name -> call
        this.callByUniqueid = new Map();   // Uniqueid -> call
        this.callByLinkedid = new Map();   // Linkedid -> call
        this.busyCalls = new Map();        // extension -> Set(call id)
        this.queueHints = new Map();       // key -> timestamp
        this.supervisionHints = new Map(); // key -> timestamp
        this.endedKeys = new Map();        // key -> timestamp (late-event guard)
        this.sequence = 0;
        this._outbox = null;
    }

    // ---------------------------------------------------------------------
    // Public surface
    // ---------------------------------------------------------------------

    handleEvent(event) {
        if (!event || typeof event !== 'object') return [];
        const name = text(event.Event);
        if (!name) return [];

        const previousOutbox = this._outbox;
        this._outbox = [];
        try {
            if (NON_TERMINAL_HANGUP_EVENTS.has(name)) return this._outbox;

            if (name === 'ChanSpyStart') {
                this._handleSpyStart(event);
                return this._outbox;
            }
            if (name === 'ChanSpyStop') return this._outbox;

            if (END_EVENTS.has(name)) {
                this._handleFinalEvent(event);
                return this._outbox;
            }

            if (!CALL_EVENTS.has(name)) return this._outbox;

            if (name === 'QueueCallerJoin' || name === 'AgentCalled' || name === 'AgentConnect') {
                this._rememberQueueEvent(event);
            }

            let call = this._resolveEventCall(event, TRANSFER_EVENTS.has(name));
            if (!call && this._shouldCreateCall(name, event)) {
                call = this._createCall(event);
            }
            if (!call) return this._outbox;

            this._updateCallFromEvent(call, event, name);
            this._refreshCall(call);

            if (call.channels.size === 0) this._forgetCall(call);
            return this._outbox;
        } finally {
            this._outbox = previousOutbox;
        }
    }

    isBusy(extension) {
        const value = text(extension);
        if (!value) return false;
        const calls = this.busyCalls.get(value);
        return Boolean(calls && calls.size > 0);
    }

    /** Drop all state.  Used on shutdown, never on a normal reconnect. */
    reset() {
        this._resetState();
    }

    /**
     * Rebuild state from a live channel snapshot after an AMI reconnect.
     *
     * `channels` is an iterable of AMI-like channel records (the fields from
     * Newchannel/CoreShowChannels: Channel, Uniqueid, Linkedid, CallerIDNum,
     * Exten, Context, ChannelState, ChannelStateDesc, Application, Data,
     * Bridged, Queue, plus optional Direction/Answered/Connected).
     *
     * By default a previously connected call that is not present in the new
     * snapshot is reported through onCallEnd once, because it ended while AMI
     * was disconnected.  Pass `{ emitEnded: false }` when the snapshot may be
     * incomplete and callers will reconcile again.
     */
    reconcile(channels, options = {}) {
        const records = normalizeSnapshot(channels);
        const previousBusy = new Map();
        for (const [extension, ids] of this.busyCalls.entries()) {
            const calls = [];
            for (const id of ids) {
                const call = this.calls.get(id);
                if (call) calls.push(call);
            }
            if (calls.length) previousBusy.set(extension, this._selectPrimary(calls));
        }

        this._resetState();

        const previousOutbox = this._outbox;
        this._outbox = [];
        try {
            let index = 0;
            for (const record of records) {
                this._ingestSnapshotRecord(record, ++index);
            }
            for (const call of this.calls.values()) this._refreshCall(call);

            if (options.emitEnded !== false) {
                for (const [extension, call] of previousBusy.entries()) {
                    if (this.isBusy(extension)) continue;
                    this._emitEnd(extension, call);
                }
            }

            return {
                busy: [...this.busyCalls.keys()].sort(),
                ended: this._outbox.slice()
            };
        } finally {
            this._outbox = previousOutbox;
        }
    }

    /** Alias used by reconnect code. */
    reconnect(channels, options) {
        return this.reconcile(channels, options);
    }

    // ---------------------------------------------------------------------
    // State helpers
    // ---------------------------------------------------------------------

    _resetState() {
        this.calls.clear();
        this.callByChannel.clear();
        this.callByUniqueid.clear();
        this.callByLinkedid.clear();
        this.busyCalls.clear();
        this.queueHints.clear();
        this.supervisionHints.clear();
        this.endedKeys.clear();
        this.sequence = 0;
    }

    _rememberHint(map, key) {
        const clean = text(key);
        if (!clean) return;
        map.set(clean, this.now());
    }

    _rememberQueueEvent(event) {
        const keys = callKeyList(event);
        for (const key of keys.channels) this._rememberHint(this.queueHints, key);
        for (const key of keys.uniqueids) this._rememberHint(this.queueHints, key);
        for (const key of keys.linkedids) this._rememberHint(this.queueHints, key);
        if (text(event.Queue)) {
            const call = this._resolveEventCall(event, false);
            if (call) call.queue = true;
        }
        this._pruneHints();
    }

    _pruneHints() {
        if (this.queueHints.size > MAX_HINT_ENTRIES) {
            const cutoff = this.now() - HINT_MAX_AGE_MS;
            for (const [key, at] of this.queueHints.entries()) {
                if (at < cutoff) this.queueHints.delete(key);
            }
        }
        if (this.supervisionHints.size > MAX_HINT_ENTRIES) {
            const cutoff = this.now() - HINT_MAX_AGE_MS;
            for (const [key, at] of this.supervisionHints.entries()) {
                if (at < cutoff) this.supervisionHints.delete(key);
            }
        }
    }

    _resolveExtension(value) {
        const raw = text(value);
        if (!raw) return '';

        const candidates = [];
        const seen = new Set();
        const add = (candidate) => {
            const clean = text(candidate);
            if (!clean || seen.has(clean)) return;
            seen.add(clean);
            candidates.push(clean);
        };

        add(raw);
        const withoutOptions = raw.split('&')[0].split(',')[0];
        add(withoutOptions);
        for (const part of raw.split('&')) add(part.split(',')[0]);

        const endpoint = channelEndpoint(withoutOptions);
        if (endpoint) add(endpoint.endpoint);
        const local = localChannelExtension(withoutOptions);
        if (local) add(local);
        if (withoutOptions.includes('@')) add(withoutOptions.split('@')[0]);
        if (withoutOptions.includes('/')) add(withoutOptions.split('/').pop());

        for (const candidate of candidates) {
            try {
                const extension = text(this.getExtension(candidate));
                if (extension) return extension;
            } catch (_) {
                // A resolver that throws on an unexpected form must not break
                // the AMI event loop; try the next candidate.
            }
        }
        return '';
    }

    _channelKind(channel) {
        const value = text(channel);
        const tech = technologyOf(value);
        if (!tech) return { kind: 'other', tech: '' };
        if (SUPERVISOR_CHANNEL_RE.test(value)) return { kind: 'supervisor', tech };
        if (LOCAL_TECH_RE.test(tech)) return { kind: 'local', tech };
        if (tech === 'SIP' || tech === 'PJSIP') {
            const extension = this._resolveExtension(value);
            if (extension) return { kind: 'agent', tech, extension };
            return { kind: 'external', tech };
        }
        if (EXTERNAL_TECHS.has(tech)) return { kind: 'external', tech };
        return { kind: 'other', tech };
    }

    _callHasAgent(call) {
        for (const channel of call.channels.values()) {
            if (channel.kind === 'agent') return true;
        }
        return false;
    }

    _findCallByKeys(keys) {
        const found = [];
        const seen = new Set();
        const addCall = (call) => {
            if (!call || seen.has(call)) return;
            seen.add(call);
            found.push(call);
        };

        for (const channel of keys.channels) addCall(this.callByChannel.get(channel));
        for (const uniqueid of keys.uniqueids) addCall(this.callByUniqueid.get(uniqueid));
        for (const linkedid of keys.linkedids) addCall(this.callByLinkedid.get(linkedid));

        return found;
    }

    _resolveEventCall(event, merge) {
        const calls = this._findCallByKeys(callKeyList(event));
        if (!calls.length) return null;
        if (!merge || calls.length === 1) return calls[0];

        let primary = calls[0];
        for (let i = 1; i < calls.length; i += 1) {
            primary = this._mergeCalls(primary, calls[i]);
        }
        return primary;
    }

    _shouldCreateCall(name, event) {
        if (!CREATE_EVENTS.has(name)) return false;
        const keys = callKeyList(event);
        if (!keys.channels.length && !keys.uniqueids.length && !keys.linkedids.length) {
            return false;
        }
        const cutoff = this.now() - ENDED_KEY_TTL_MS;
        for (const key of [...keys.channels, ...keys.uniqueids, ...keys.linkedids]) {
            const endedAt = this.endedKeys.get(key);
            if (endedAt !== undefined) {
                if (endedAt >= cutoff) return false;
                this.endedKeys.delete(key);
            }
        }
        return true;
    }

    _createCall(event) {
        const keys = callKeyList(event);
        const existing = this._findCallByKeys(keys);
        if (existing.length) return existing[0];

        const id = keys.linkedids[0] || keys.uniqueids[0] ||
            keys.channels[0] || `call-${++this.sequence}`;
        const call = {
            id,
            keys: new Set(),
            channels: new Map(),
            participants: new Set(),
            seenAgentExtensions: new Set(),
            dialedExtensions: new Set(),
            dialerExtensions: new Set(),
            agentConnectExtensions: new Set(),
            externalChannels: new Set(),
            dialedExternal: false,
            originKind: '',
            originExtension: '',
            originChannel: '',
            directionOverride: '',
            queue: false,
            queueHint: false,
            supervision: false,
            answeredEvidence: false,
            bridged: false,
            connectedAt: 0,
            createdAt: this.now(),
            lastEventAt: this.now(),
            sequence: ++this.sequence,
            endedFor: new Set()
        };

        this.calls.set(call.id, call);
        for (const key of keys.linkedids) this._registerCallKey(this.callByLinkedid, call, key, call.keys);
        for (const key of keys.uniqueids) this._registerCallKey(this.callByUniqueid, call, key, call.keys);
        for (const key of keys.channels) this._registerCallKey(this.callByChannel, call, key, call.keys);

        this._applyHintKeys(call, keys);
        return call;
    }

    _registerCallKey(map, call, key, keySet) {
        if (!key) return;
        map.set(key, call);
        if (keySet) keySet.add(key);
    }

    _applyHintKeys(call, keys) {
        const allKeys = [
            ...keys.channels, ...keys.uniqueids, ...keys.linkedids
        ];
        for (const key of allKeys) {
            if (this.queueHints.has(key)) call.queue = true;
        }
        for (const key of allKeys) {
            if (this.supervisionHints.has(key)) {
                this._markSupervision(call);
                break;
            }
        }
    }

    _mergeCalls(first, second) {
        if (!first) return second;
        if (!second || first === second) return first;

        // Keep the older call as the container.  Its linkedid/uniqueid are the
        // ones Asterisk created first, which is also the best origin evidence.
        let primary = first;
        let secondary = second;
        if (secondary.createdAt < primary.createdAt ||
            (secondary.createdAt === primary.createdAt && secondary.sequence < primary.sequence)) {
            primary = second;
            secondary = first;
        }

        for (const [name, channel] of secondary.channels.entries()) {
            if (primary.channels.has(name)) continue;
            primary.channels.set(name, channel);
            channel.call = primary;
            this.callByChannel.set(name, primary);
        }

        for (const key of secondary.keys) primary.keys.add(key);
        for (const [key, call] of this.callByChannel.entries()) {
            if (call === secondary) this.callByChannel.set(key, primary);
        }
        for (const [key, call] of this.callByUniqueid.entries()) {
            if (call === secondary) this.callByUniqueid.set(key, primary);
        }
        for (const [key, call] of this.callByLinkedid.entries()) {
            if (call === secondary) this.callByLinkedid.set(key, primary);
        }

        primary.queue = primary.queue || secondary.queue;
        primary.queueHint = primary.queueHint || secondary.queueHint;
        primary.supervision = primary.supervision || secondary.supervision;
        primary.answeredEvidence = primary.answeredEvidence || secondary.answeredEvidence;
        primary.bridged = primary.bridged || secondary.bridged;
        primary.dialedExternal = primary.dialedExternal || secondary.dialedExternal;
        primary.connectedAt = primary.connectedAt || secondary.connectedAt;
        primary.createdAt = Math.min(primary.createdAt, secondary.createdAt);

        if (!primary.originKind && secondary.originKind) {
            primary.originKind = secondary.originKind;
            primary.originExtension = secondary.originExtension;
            primary.originChannel = secondary.originChannel;
        }
        if (!primary.directionOverride && secondary.directionOverride) {
            primary.directionOverride = secondary.directionOverride;
        }
        for (const ext of secondary.seenAgentExtensions) primary.seenAgentExtensions.add(ext);
        for (const ext of secondary.dialedExtensions) primary.dialedExtensions.add(ext);
        for (const ext of secondary.dialerExtensions) primary.dialerExtensions.add(ext);
        for (const ext of secondary.agentConnectExtensions) primary.agentConnectExtensions.add(ext);
        for (const channel of secondary.externalChannels) primary.externalChannels.add(channel);
        for (const ext of secondary.endedFor) primary.endedFor.add(ext);

        // Remove the absorbed call from busy bookkeeping without emitting an
        // end: this is leg churn, not the agent hanging up.
        for (const extension of secondary.participants) {
            this._removeBusy(secondary, extension, { emit: false });
        }
        secondary.participants.clear();

        if (this.calls.get(secondary.id) === secondary) this.calls.delete(secondary.id);
        this._refreshCall(primary);
        return primary;
    }

    _forgetCall(call) {
        for (const key of call.keys) {
            if (this.callByChannel.get(key) === call) this.callByChannel.delete(key);
            if (this.callByUniqueid.get(key) === call) this.callByUniqueid.delete(key);
            if (this.callByLinkedid.get(key) === call) this.callByLinkedid.delete(key);
        }
        for (const [name, candidate] of this.callByChannel.entries()) {
            if (candidate === call) this.callByChannel.delete(name);
        }
        if (this.calls.get(call.id) === call) this.calls.delete(call.id);
        for (const extension of call.participants) {
            this._removeBusy(call, extension, { emit: false });
        }
        call.participants.clear();

        // Late Bridge/Newstate/DialEnd events must not resurrect a call that
        // has already been torn down.
        const at = this.now();
        for (const key of call.keys) this.endedKeys.set(key, at);
        for (const key of call.channels.keys()) this.endedKeys.set(key, at);
        if (this.endedKeys.size > MAX_HINT_ENTRIES) {
            const cutoff = at - ENDED_KEY_TTL_MS;
            for (const [key, endedAt] of this.endedKeys.entries()) {
                if (endedAt < cutoff) this.endedKeys.delete(key);
            }
        }
    }

    _selectPrimary(calls) {
        const score = (call) => {
            let value = 0;
            if (call.queue) value += 100;
            if (call.originKind === 'external') value += 40;
            if (this._direction(call) !== 'internal') value += 20;
            return value;
        };
        let primary = null;
        let primaryScore = -1;
        for (const call of calls) {
            const value = score(call);
            if (value > primaryScore ||
                (value === primaryScore && primary && call.lastEventAt > primary.lastEventAt)) {
                primary = call;
                primaryScore = value;
            }
        }
        return primary;
    }

    // ---------------------------------------------------------------------
    // Channel / call mutation
    // ---------------------------------------------------------------------

    _addChannel(call, channelName, event, options = {}) {
        const name = text(channelName);
        if (!name) return null;
        const mapped = this.callByChannel.get(name);
        if (mapped && mapped !== call) {
            // A bridge/transfer event can mention another call's channel.  Do
            // not move that channel into this call; it belongs to its own
            // linkedid (barge supervision is the common case).
            return null;
        }
        const existing = call.channels.get(name);
        if (existing) {
            this._applyChannelFields(call, existing, event, options);
            return existing;
        }

        const details = this._channelKind(name);
        if (details.kind === 'other') return null;
        if (details.kind === 'supervisor' && this._callHasAgent(call)) return null;

        const channel = {
            name,
            call,
            kind: details.kind,
            extension: details.extension || '',
            tech: details.tech || '',
            uniqueid: '',
            linkedid: '',
            context: '',
            exten: '',
            callerId: '',
            connectedLine: '',
            dialString: '',
            cidName: '',
            app: '',
            state: '',
            stateDesc: '',
            up: false,
            held: false,
            bridged: false,
            agentConnect: false,
            dialAnswered: false,
            snapshotConnected: false,
            connected: false,
            removed: false,
            sequence: ++this.sequence
        };

        call.channels.set(name, channel);
        this.callByChannel.set(name, call);
        if (details.kind === 'agent' && details.extension) {
            call.seenAgentExtensions.add(details.extension);
        }
        if (details.kind === 'external') call.externalChannels.add(name);
        this._applyChannelFields(call, channel, event, options);
        this._applyHintKeys(call, {
            channels: [name],
            uniqueids: [channel.uniqueid],
            linkedids: [channel.linkedid]
        });
        return channel;
    }

    _applyChannelFields(call, channel, event, options = {}) {
        const mainName = text(firstField(event, 'Channel', 'channel'));
        const uniqueid = mainName === channel.name
            ? text(firstField(event, 'Uniqueid', 'UniqueID', 'uniqueid'))
            : '';
        const linkedid = mainName === channel.name
            ? text(firstField(event, 'Linkedid', 'LinkedID', 'linkedid'))
            : '';
        if (uniqueid) channel.uniqueid = uniqueid;
        if (linkedid) channel.linkedid = linkedid;

        const context = text(firstField(event, 'Context', 'context'));
        if (context) channel.context = context;
        const exten = text(firstField(event, 'Exten', 'exten'));
        if (exten) channel.exten = exten;
        const callerId = text(firstField(event, 'CallerIDNum', 'CallerIDNumber', 'callerId'));
        if (callerId) channel.callerId = callerId;
        const connectedLine = text(firstField(event, 'ConnectedLineNum', 'connectedLine'));
        if (connectedLine) channel.connectedLine = connectedLine;
        const dialString = text(firstField(event, 'DialString', 'Dial', 'dialString'));
        if (dialString) channel.dialString = dialString;
        const cidName = text(firstField(event, 'CallerIDName', 'cidName'));
        if (cidName) channel.cidName = cidName;
        const app = text(firstField(event, 'Application', 'LastApplication', 'App', 'app'));
        if (app) channel.app = app;

        const state = text(firstField(event, 'ChannelState', 'State', 'state'));
        const desc = text(firstField(event, 'ChannelStateDesc', 'StateDesc', 'stateDesc'));
        if (state) channel.state = state;
        if (desc) channel.stateDesc = desc;
        if (isSnapshotUp(event)) channel.up = true;

        if (looksLikeQueue(
            channel.name, channel.context, channel.exten, channel.dialString
        )) call.queue = true;
        if (text(event.Queue)) {
            call.queue = true;
            call.queueHint = true;
        }
        if (channel.kind === 'agent' && channel.exten) {
            const targetExtension = this._resolveExtension(channel.exten);
            if (targetExtension) {
                call.dialedExtensions.add(targetExtension);
            } else if (/^[+0-9*#]{3,}$/.test(channel.exten)) {
                // The endpoint's Exten is the dialled outside number.  This
                // keeps an outbound call outbound even if the trunk leg or its
                // DialBegin event arrived late.
                call.dialedExternal = true;
            }
        }
        if (options.snapshot) {
            if (text(event.Queue) || event.queue === true) call.queue = true;
            if (event.Answered === true || event.Connected === true) {
                channel.snapshotConnected = true;
            }
            if (event.Bridged || event.BridgeId || event.BridgeID) {
                channel.bridged = true;
                call.answeredEvidence = true;
            }
        }

        if (channel.kind === 'agent' &&
            (isSupervisionText(channel.context, channel.cidName) ||
             isSupervisionApplication(channel.app))) {
            this._markSupervision(call);
        }
    }

    _touch(call, event) {
        call.lastEventAt = this.now();
        if (!call.queue && text(event.Queue)) {
            call.queue = true;
            call.queueHint = true;
        }
        if (call.queueHint && !call.queue) call.queue = true;
    }

    _updateCallFromEvent(call, event, name) {
        this._touch(call, event);
        const keys = callKeyList(event);
        this._applyHintKeys(call, keys);

        const mainChannel = text(firstField(event, 'Channel', 'channel'));
        if (mainChannel) {
            this._addChannel(call, mainChannel, event, {
                snapshot: Boolean(event.__snapshot)
            });
        }

        if (ANSWERING_BRIDGE_EVENTS.has(name)) {
            const bridgeChannels = [];
            for (const field of ['Channel', 'Channel1', 'Channel2', 'DestChannel',
                'DestinationChannel', 'BridgedChannel']) {
                const value = text(event[field]);
                if (isChannelLike(value) && !bridgeChannels.includes(value)) {
                    bridgeChannels.push(value);
                }
            }
            for (const bridgeChannel of bridgeChannels) {
                const channel = this._addChannel(call, bridgeChannel, event, {
                    snapshot: Boolean(event.__snapshot)
                });
                if (channel && channel.kind === 'agent') channel.bridged = true;
            }
            if (this._callHasAgent(call)) {
                call.answeredEvidence = true;
                call.bridged = true;
            }
            return;
        }

        if (BRIDGE_LEAVE_EVENTS.has(name)) {
            // Leaving one bridge is normal during hold, transfer and parking.
            // Only channel removal ends anything.
            return;
        }

        if (HOLD_EVENTS.has(name)) {
            if (mainChannel) {
                const channel = call.channels.get(mainChannel);
                if (channel) channel.held = name === 'Hold';
            }
            return;
        }

        if (name === 'DialBegin' || name === 'DialState' || name === 'DialEnd') {
            this._applyDialEvent(call, event);
            return;
        }

        if (name === 'AgentConnect') {
            this._applyAgentConnect(call, event);
            return;
        }

        if (TRANSFER_EVENTS.has(name)) {
            this._applyTransferEvent(call, event);
            return;
        }

        if (name === 'Masquerade' || name === 'Rename') {
            this._applyRenameEvent(call, event, name);
            return;
        }

        if (name === 'OriginateResponse') {
            if (text(event.Response).toLowerCase() === 'success') {
                const extension = this._resolveExtension(event.Channel);
                if (extension && !call.originKind) {
                    call.originKind = 'extension';
                    call.originExtension = extension;
                    call.originChannel = mainChannel;
                }
            }
            return;
        }

        if (name === 'QueueCallerJoin' || name === 'AgentCalled' ||
            name === 'QueueCallerLeave' || name === 'AgentRingNoAnswer') {
            return;
        }

        // Newchannel / Newstate / NewCallerid just update the channel fields.
    }

    _applyDialEvent(call, event) {
        const dialerChannel = text(firstField(event, 'Channel', 'channel'));
        const dialerDetails = this._channelKind(dialerChannel);
        const dialerExtension = dialerDetails.kind === 'agent'
            ? dialerDetails.extension
            : '';
        if (dialerExtension) {
            call.dialerExtensions.add(dialerExtension);
            if (!call.originKind) {
                call.originKind = 'extension';
                call.originExtension = dialerExtension;
                call.originChannel = dialerChannel;
            }
        }

        const callerExtension = this._resolveExtension(
            firstField(event, 'CallerIDNum', 'CallerIDNumber')
        );
        if (callerExtension) {
            call.dialerExtensions.add(callerExtension);
            if (!call.originKind) {
                call.originKind = 'extension';
                call.originExtension = callerExtension;
            }
        }

        const targets = [];
        for (const field of ['DialString', 'Dial', 'Destination', 'DestinationChannel', 'Exten']) {
            const value = text(event[field]);
            if (value) targets.push(value);
        }
        for (const target of targets) {
            const extension = this._resolveExtension(target);
            if (extension) {
                call.dialedExtensions.add(extension);
            } else if (isChannelLike(target) && !LOCAL_TECH_RE.test(technologyOf(target))) {
                call.dialedExternal = true;
                call.externalChannels.add(`dial:${target}`);
            }
            if (looksLikeQueue(target)) call.queue = true;
        }

        const dialStatus = text(firstField(event, 'DialStatus', 'Dialstatus')).toUpperCase();
        if (dialStatus === 'ANSWER' || dialStatus === 'ANSWERED') {
            call.answeredEvidence = true;
            const dialerChannel = call.channels.get(text(firstField(event, 'Channel', 'channel')));
            if (dialerChannel && dialerChannel.kind === 'agent') {
                dialerChannel.dialAnswered = true;
            }
            for (const channel of call.channels.values()) {
                if (channel.kind === 'agent' && callerExtension &&
                    channel.extension === callerExtension) {
                    channel.dialAnswered = true;
                }
            }
        }
    }

    _applyAgentConnect(call, event) {
        call.queue = true;
        const memberValue = firstField(event, 'MemberName', 'Interface', 'Agent');
        const memberExtension = this._resolveExtension(memberValue);
        if (memberExtension) {
            call.agentConnectExtensions.add(memberExtension);
            call.answeredEvidence = true;
            for (const channel of call.channels.values()) {
                if (channel.kind === 'agent' && channel.extension === memberExtension) {
                    channel.agentConnect = true;
                }
            }
        }

        const mainChannel = text(firstField(event, 'Channel', 'channel'));
        const mainExtension = this._resolveExtension(mainChannel);
        if (mainChannel && mainExtension &&
            (!memberExtension || mainExtension === memberExtension)) {
            const channel = call.channels.get(mainChannel);
            if (channel && channel.kind === 'agent') {
                channel.agentConnect = true;
                call.answeredEvidence = true;
            }
        }
    }

    _applyTransferEvent(call, event) {
        // A transfer may be reported against two different linkedids (the
        // original call and the consult call).  Merge them so the agent is not
        // released when the first leg is torn down.
        const calls = this._findCallByKeys(callKeyList(event));
        for (const other of calls) {
            if (other !== call) this._mergeCalls(call, other);
        }
        for (const field of ['Extension', 'Context', 'DestChannel', 'Destination']) {
            const target = text(event[field]);
            if (!target) continue;
            const extension = this._resolveExtension(target);
            if (extension) call.dialedExtensions.add(extension);
            if (looksLikeQueue(target)) call.queue = true;
        }
    }

    _applyRenameEvent(call, event, name) {
        const oldName = name === 'Rename'
            ? text(firstField(event, 'Channel'))
            : text(firstField(event, 'Original', 'Clone'));
        const newName = name === 'Rename'
            ? text(firstField(event, 'Newname', 'NewName', 'Newchannel'))
            : text(firstField(event, 'Clone', 'Original'));
        if (!oldName || !newName || oldName === newName) return;

        const channel = call.channels.get(oldName);
        if (!channel) return;
        call.channels.delete(oldName);
        this.callByChannel.delete(oldName);
        channel.name = newName;
        channel.uniqueid = text(event.Uniqueid) || channel.uniqueid;
        channel.linkedid = text(event.Linkedid) || channel.linkedid;
        call.channels.set(newName, channel);
        this.callByChannel.set(newName, call);
    }

    _markSupervision(call) {
        if (call.supervision) return;
        call.supervision = true;
        for (const extension of call.participants) {
            this._removeBusy(call, extension, { emit: false });
        }
        call.participants.clear();
    }

    _handleSpyStart(event) {
        const keys = {
            channels: [],
            uniqueids: [],
            linkedids: []
        };
        for (const field of ['SpyerChannel', 'Spyer', 'SpyerUniqueid', 'SpyerLinkedid',
            'Channel', 'Uniqueid', 'Linkedid']) {
            const value = text(event[field]);
            if (!value) continue;
            if (field.endsWith('Uniqueid')) keys.uniqueids.push(value);
            else if (field.endsWith('Linkedid')) keys.linkedids.push(value);
            else if (isChannelLike(value)) keys.channels.push(value);
        }

        for (const key of [...keys.channels, ...keys.uniqueids, ...keys.linkedids]) {
            this._rememberHint(this.supervisionHints, key);
        }

        const spyerCall = this._findCallByKeys(keys)[0] || null;
        if (spyerCall) this._markSupervision(spyerCall);
        this._pruneHints();
    }

    _handleFinalEvent(event) {
        const channelName = text(firstField(event, 'Channel', 'channel'));
        let call = channelName ? this.callByChannel.get(channelName) : null;

        if (!call) {
            const keys = callKeyList(event);
            call = this._findCallByKeys(keys)[0] || null;
        }
        if (!call) return;

        let channel = channelName ? call.channels.get(channelName) : null;
        if (!channel) {
            const uniqueid = text(event.Uniqueid);
            if (uniqueid) {
                for (const candidate of call.channels.values()) {
                    if (candidate.uniqueid === uniqueid) {
                        channel = candidate;
                        break;
                    }
                }
            }
        }
        if (!channel) return;

        channel.removed = true;
        call.channels.delete(channel.name);
        if (this.callByChannel.get(channel.name) === call) {
            this.callByChannel.delete(channel.name);
        }

        this._refreshCall(call);
        if (call.channels.size === 0) this._forgetCall(call);
    }

    // ---------------------------------------------------------------------
    // Derived state
    // ---------------------------------------------------------------------

    _refreshCall(call) {
        if (!call) return;
        this._refreshOrigin(call);
        this._refreshQueue(call);
        this._refreshSupervision(call);
        this._refreshAnsweredEvidence(call);

        for (const channel of call.channels.values()) {
            if (channel.removed) continue;
            let connected = Boolean(
                channel.bridged || channel.agentConnect || channel.dialAnswered ||
                channel.snapshotConnected
            );
            if (!connected && channel.up && channel.kind === 'agent') {
                if (call.originKind === 'external') {
                    // The agent answered an inbound/queue call.
                    connected = true;
                } else if (call.originKind === 'extension' &&
                    channel.extension !== call.originExtension) {
                    // The callee answered an internal call.
                    connected = true;
                } else if (call.answeredEvidence) {
                    // The originator's agent channel is in a call that has an
                    // answer from another leg (trunk answered outbound, etc.).
                    connected = true;
                }
            }
            // Latch the answer: Hold/Unhold and channel-state flaps must not
            // make a connected call look idle.
            if (connected) channel.connected = true;
        }

        const next = new Set();
        if (!call.supervision) {
            for (const channel of call.channels.values()) {
                if (channel.removed || channel.kind !== 'agent' || !channel.extension) continue;
                if (channel.connected) next.add(channel.extension);
            }
            for (const extension of call.agentConnectExtensions) {
                for (const channel of call.channels.values()) {
                    if (channel.kind === 'agent' && channel.extension === extension) {
                        next.add(extension);
                        break;
                    }
                }
            }
        }

        const previous = call.participants || new Set();
        for (const extension of previous) {
            if (!next.has(extension)) this._removeBusy(call, extension);
        }
        for (const extension of next) this._addBusy(call, extension);
        call.participants = next;

        if (next.size && !call.connectedAt) call.connectedAt = this.now();
        call.direction = this._direction(call);
    }

    _refreshOrigin(call) {
        if (call.originKind) return;

        // Uniqueid === Linkedid is the channel that started the call.  This is
        // stronger than event order, especially after a reconnect snapshot.
        const channels = [...call.channels.values()].sort((a, b) => a.sequence - b.sequence);
        for (const channel of channels) {
            if (channel.uniqueid && channel.linkedid && channel.uniqueid === channel.linkedid) {
                if (channel.kind === 'agent') {
                    call.originKind = 'extension';
                    call.originExtension = channel.extension;
                    call.originChannel = channel.name;
                    return;
                }
                if (channel.kind === 'external') {
                    call.originKind = 'external';
                    call.originChannel = channel.name;
                    return;
                }
            }
        }

        // Fall back to the first non-plumbing channel.
        for (const channel of channels) {
            if (channel.kind === 'agent') {
                call.originKind = 'extension';
                call.originExtension = channel.extension;
                call.originChannel = channel.name;
                return;
            }
            if (channel.kind === 'external') {
                call.originKind = 'external';
                call.originChannel = channel.name;
                return;
            }
        }
    }

    _refreshQueue(call) {
        if (call.queue) return;
        for (const channel of call.channels.values()) {
            if (looksLikeQueue(
                channel.name, channel.context, channel.exten, channel.dialString
            )) {
                call.queue = true;
                return;
            }
        }
    }

    _refreshSupervision(call) {
        if (call.supervision) return;
        for (const channel of call.channels.values()) {
            // Only an agent's own channel marks the call as supervision.  A
            // supervisor pool channel joining an agent's real bridge must not
            // hide the customer call from status.
            if (channel.kind !== 'agent') continue;
            if (isSupervisionText(channel.context, channel.cidName) ||
                isSupervisionApplication(channel.app)) {
                this._markSupervision(call);
                return;
            }
        }
    }

    _refreshAnsweredEvidence(call) {
        if (call.answeredEvidence) return;
        for (const channel of call.channels.values()) {
            if (!channel.up) continue;
            if (channel.kind === 'external' && channel.name !== call.originChannel) {
                if (call.originKind === 'extension') {
                    // An outbound trunk/outside party answered.
                    call.answeredEvidence = true;
                    return;
                }
            }
            if (channel.kind === 'agent' && call.originKind === 'extension' &&
                channel.extension !== call.originExtension) {
                // The callee extension answered an internal call.
                call.answeredEvidence = true;
                return;
            }
        }
    }

    _direction(call) {
        if (call.directionOverride) return call.directionOverride;
        if (call.queue) return 'inbound';
        if (call.originKind === 'external') return 'inbound';

        const dialedOther = [...call.dialedExtensions].some(
            (extension) => extension !== call.originExtension
        );
        const internal = dialedOther || call.seenAgentExtensions.size > 1;

        if (call.originKind === 'extension') {
            if (call.dialedExternal || call.externalChannels.size) {
                return internal ? 'internal' : 'outbound';
            }
            return 'internal';
        }

        // No reliable origin (for example a partially observed snapshot).
        if (call.externalChannels.size && call.seenAgentExtensions.size) return 'inbound';
        return 'internal';
    }

    _addBusy(call, extension) {
        if (!call || !extension || call.supervision) return;
        let calls = this.busyCalls.get(extension);
        if (!calls) {
            calls = new Set();
            this.busyCalls.set(extension, calls);
        }
        calls.add(call.id);
    }

    _removeBusy(call, extension, options = {}) {
        const calls = this.busyCalls.get(extension);
        if (!calls || !calls.has(call.id)) return;
        calls.delete(call.id);
        if (calls.size > 0) return;
        this.busyCalls.delete(extension);
        if (options.emit !== false && !call.supervision) {
            this._emitEnd(extension, call);
        }
    }

    _emitEnd(extension, call) {
        const ext = text(extension);
        if (!ext || !call) return;
        if (call.endedFor.has(ext)) return;
        call.endedFor.add(ext);

        const payload = {
            extension: ext,
            direction: this._direction(call),
            queue: Boolean(call.queue)
        };

        if (this._outbox) this._outbox.push(payload);

        try {
            const result = this.onCallEnd(payload);
            if (result && typeof result.catch === 'function') {
                result.catch((error) => this._reportError(error));
            }
        } catch (error) {
            this._reportError(error);
        }
    }

    _reportError(error) {
        if (this.onError) {
            try {
                this.onError(error);
                return;
            } catch (_) {}
        }
        if (this.logger && typeof this.logger.error === 'function') {
            this.logger.error('[agent-status-call-tracker] onCallEnd:', error && error.message);
        }
    }

    // ---------------------------------------------------------------------
    // Reconnect snapshot
    // ---------------------------------------------------------------------

    _ingestSnapshotRecord(record, index) {
        if (!record || typeof record !== 'object') return;

        let channelName = text(firstField(record, 'Channel', 'channel'));
        let extensionOnly = '';
        if (!channelName) {
            extensionOnly = text(firstField(record, 'extension', 'Extension'));
            if (!extensionOnly) return;
            channelName = `PJSIP/${extensionOnly}-snapshot${String(index).padStart(4, '0')}`;
        }

        const linkedid = text(firstField(record, 'Linkedid', 'linkedid')) ||
            `snapshot-${channelName}`;
        const uniqueid = text(firstField(record, 'Uniqueid', 'uniqueid')) ||
            `snapshot-${index}`;
        const fakeEvent = {
            Event: 'Newchannel',
            Channel: channelName,
            Uniqueid: uniqueid,
            Linkedid: linkedid,
            CallerIDNum: firstField(record, 'CallerIDNum', 'CallerIDNumber', 'callerId'),
            ConnectedLineNum: firstField(record, 'ConnectedLineNum', 'connectedLine'),
            Exten: firstField(record, 'Exten', 'exten'),
            Context: firstField(record, 'Context', 'context'),
            ChannelState: firstField(record, 'ChannelState', 'State', 'state'),
            ChannelStateDesc: firstField(record, 'ChannelStateDesc', 'StateDesc', 'stateDesc'),
            Application: firstField(record, 'Application', 'LastApplication', 'App', 'application'),
            Data: firstField(record, 'Data', 'data'),
            CallerIDName: firstField(record, 'CallerIDName', 'cidName'),
            DialString: firstField(record, 'DialString', 'dialString'),
            Queue: firstField(record, 'Queue', 'queue'),
            Bridged: firstField(record, 'Bridged', 'bridged'),
            BridgeId: firstField(record, 'BridgeId', 'BridgeID', 'bridgeId', 'bridgeid'),
            Answered: record.Answered,
            Connected: record.Connected,
            __snapshot: true
        };

        let call = this._resolveEventCall(fakeEvent, false);
        if (!call) call = this._createCall(fakeEvent);
        this._touch(call, fakeEvent);

        this._addChannel(call, channelName, fakeEvent, { snapshot: true });
        if (extensionOnly) {
            call.seenAgentExtensions.add(extensionOnly);
            if (isSnapshotUp(record)) {
                const channel = call.channels.get(channelName);
                if (channel) channel.snapshotConnected = true;
            }
        }

        if (firstField(record, 'Queue', 'queue')) call.queue = true;
        const direction = validDirection(firstField(record, 'Direction', 'direction'));
        if (direction) call.directionOverride = direction;
        if (looksLikeQueue(
            channelName,
            firstField(record, 'Context', 'context'),
            firstField(record, 'Exten', 'exten'),
            firstField(record, 'DialString', 'dialString')
        )) call.queue = true;
    }
}

function createAgentStatusCallTracker(options) {
    return new AgentStatusCallTracker(options);
}

module.exports = {
    createAgentStatusCallTracker,
    AgentStatusCallTracker
};
