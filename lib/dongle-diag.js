'use strict';

/**
 * "Diag": repair one GSM dongle from the desktop app's call history.
 *
 * The app shows the button when the dongle behind an outbound call is not Free.
 * The job escalates restart -> USB power cycle -> physical replug (admins are
 * alerted) and reports every step to the extension that started it. State and
 * PBX side effects are injected so the flow stays testable; server.js owns the
 * real reboot/replug routes and this module never touches Asterisk itself.
 */

const crypto = require('crypto');

const DONGLE_ID_RE = /^dongle\d+$/;
const GROUP_REF_RE = /^g\d+$/;
const MAX_STATUS_IDS = 20;
const POLL_MS = 5000;
const RESTART_TIMEOUT_MS = 90000;
const REPLUG_TIMEOUT_MS = 120000;
const COOLDOWN_MS = 10 * 60 * 1000;

const FREE_PATTERN = /^free\b/i;
const IN_USE_PATTERN = /^(ring|ringing|dialing|incoming|outgoing|active|busy|in[\s_-]?call)\b/i;

const RESULT_MESSAGES = {
    already_free: 'The dongle is free; nothing to repair.',
    fixed_by_restart: 'The modem recovered after a firmware restart.',
    fixed_by_replug: 'The modem recovered after a virtual USB replug.',
    needs_physical_replug: 'The modem is still not connected. Replug it physically.',
    blocked_call_active: 'A call is active on the dongle; repair was not started.',
    failed: 'The repair could not be completed.'
};

function normalizeDongleId(value) {
    const id = String(value == null ? '' : value).trim().toLowerCase();
    return DONGLE_ID_RE.test(id) ? id : null;
}

/** `Free` is the only usable state the contract exposes; anything else needs Diag. */
function mapDongleState(state) {
    const text = String(state == null ? '' : state).trim();
    if (FREE_PATTERN.test(text)) return 'free';
    if (IN_USE_PATTERN.test(text)) return 'in_use';
    return 'faulty';
}

/** The "Dongle number in history" policy row gates every Diag endpoint. */
function policyAllowsDiag(row) {
    return Boolean(row) && Number(row.show_dongle_number) === 1;
}

/** `Dongle/dongle1-1699...` (a channel) or `Dongle/dongle1/+2010...` (Dial data). */
function dongleRefFromValue(value) {
    const text = String(value == null ? '' : value).trim();
    if (!text) return null;
    const single = /Dongle\/(dongle\d+)(?:[-\/]|$)/i.exec(text);
    if (single) return { dongleId: single[1].toLowerCase() };
    const group = /Dongle\/(g\d+)(?:[-\/]|$)/i.exec(text);
    if (group) return { group: group[1].toLowerCase() };
    // chan_dongle by-identity targets: dongle/i:<IMEI>/... and dongle/s:<IMSI>/...
    // (what Sokrat's outbound routes actually dial).
    const imei = /Dongle\/i:(\d{6,20})(?:\/|$)/i.exec(text);
    if (imei) return { imei: imei[1] };
    const imsi = /Dongle\/s:(\d{6,20})(?:\/|$)/i.exec(text);
    if (imsi) return { imsi: imsi[1] };
    return null;
}

/**
 * The dongle of a CDR row: the answered leg's dstchannel, else the Dial target
 * a failed call left in lastdata (which may name a group instead).
 */
function dongleRefFromCdr(row) {
    const dst = dongleRefFromValue(row && row.dstchannel);
    const last = dongleRefFromValue(row && row.lastdata);
    if (dst && dst.dongleId) return dst;
    if (last && last.dongleId) return last;
    if (dst && dst.group) return dst;
    if (last && last.group) return last;
    if (last && (last.imei || last.imsi)) return last;
    return null;
}

/** `core show channels` lines for one dongle, or all dongle channels. */
function countDongleCalls(output, dongleId = null) {
    const id = dongleId ? normalizeDongleId(dongleId) : null;
    const pattern = id ? new RegExp(`Dongle/${id}-`, 'i') : /Dongle\//i;
    return String(output == null ? '' : output)
        .split('\n')
        .filter((line) => pattern.test(line))
        .length;
}

function asInventory(value) {
    if (value instanceof Map) return value;
    const map = new Map();
    for (const row of Array.isArray(value) ? value : []) {
        const id = normalizeDongleId(row && (row.id || row.ID));
        if (id) map.set(id, { ...row, id });
    }
    return map;
}

function describeDongle(inventory, dongleId) {
    const id = normalizeDongleId(dongleId);
    if (!id) return null;
    const device = inventory.get(id);
    if (!device) return { id, sim_number: null, state: 'missing', state_text: 'Missing' };
    const text = String(device.state == null ? '' : device.state).trim();
    return {
        id,
        sim_number: device.sim_number ? String(device.sim_number) : null,
        state: mapDongleState(text),
        state_text: text
    };
}

function groupMatches(rowGroup, groupRef) {
    const left = String(rowGroup == null ? '' : rowGroup).trim().toLowerCase();
    const right = String(groupRef == null ? '' : groupRef).trim().toLowerCase();
    if (!left || !right) return false;
    return left === right || `g${left}` === right || left === `g${right}`;
}


function inScope(dongleId, allowedDongles) {
    if (allowedDongles === null || allowedDongles === undefined) return true;
    const id = normalizeDongleId(dongleId);
    if (!id) return false;
    return Array.isArray(allowedDongles) && allowedDongles.includes(id);
}

function createDongleDiag(deps = {}) {
    const {
        findCall = async () => null,
        readInventory = async () => new Map(),
        rebootModem = async () => ({ ok: true }),
        virtualReplug = async () => ({ ok: true }),
        isRecovering = () => false,
        isCallActiveOn = async () => false,
        audit = () => {},
        emitJob = () => {},
        alertReplug = async () => {},
        // { imei: { '<imei>': 'dongle3' }, imsi: { ... } } from dongle.conf
        resolveIdentity = async () => ({ imei: {}, imsi: {} }),
        now = Date.now,
        sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        newId = () => crypto.randomUUID(),
        pollMs = POLL_MS,
        restartTimeoutMs = RESTART_TIMEOUT_MS,
        replugTimeoutMs = REPLUG_TIMEOUT_MS,
        cooldownMs = COOLDOWN_MS,
        maxStatusIds = MAX_STATUS_IDS
    } = deps;

    const jobs = new Map();
    const runningByDongle = new Map();
    const finishedAtByDongle = new Map();

    function timestamp() {
        return new Date(now()).toISOString();
    }

    /** Jobs are in-memory; drop the oldest finished ones so a long-lived
     *  server does not accumulate every diagnosis it ever ran. */
    function pruneJobs(limit = 200) {
        if (jobs.size <= limit) return;
        for (const [id, job] of jobs) {
            if (jobs.size <= limit) break;
            if (job.status === 'done') jobs.delete(id);
        }
    }

    function inventorySnapshot() {
        return Promise.resolve(readInventory({ fresh: false })).then(asInventory);
    }

    function inventoryFresh() {
        return Promise.resolve(readInventory({ fresh: true })).then(asInventory);
    }

    function update(job, patch, phase) {
        Object.assign(job, patch);
        if (phase) {
            audit({ type: 'diag', phase, dongleId: job.dongle_id, source: job.source, step: job.step, result: job.result });
        }
        try {
            emitJob(job.started_by, { ...job });
        } catch (_) { /* the job must finish even if no app is listening */ }
    }

    async function waitForFree(job, timeoutMs) {
        const deadline = now() + timeoutMs;
        while (now() < deadline) {
            await sleep(pollMs);
            const inventory = await inventoryFresh();
            const device = inventory.get(job.dongle_id);
            if (device && mapDongleState(device.state) === 'free') return true;
        }
        return false;
    }

    function finish(job, result) {
        runningByDongle.delete(job.dongle_id);
        finishedAtByDongle.set(job.dongle_id, now());
        update(job, {
            status: 'done',
            step: 'finished',
            result,
            message: RESULT_MESSAGES[result] || RESULT_MESSAGES.failed,
            finished_at: timestamp()
        }, result === 'already_free' ? 'already_free' : 'finished');
        if (result === 'needs_physical_replug') {
            Promise.resolve()
                .then(() => alertReplug({
                    dongleId: job.dongle_id,
                    simNumber: job.sim_number,
                    startedBy: job.started_by,
                    at: job.finished_at
                }))
                .catch(() => { /* an alert failure must not fail the job */ });
        }
        return job;
    }

    async function execute(job) {
        try {
            const inventory = await inventoryFresh();
            const device = inventory.get(job.dongle_id);
            if (device && mapDongleState(device.state) === 'free') return finish(job, 'already_free');

            const busy = await Promise.resolve(isCallActiveOn(job.dongle_id)).catch(() => null);
            if (busy) return finish(job, 'blocked_call_active');

            update(job, { step: 'restart' }, 'restart_requested');
            const restarted = await rebootModem(job.dongle_id, job.source).catch((error) => ({ ok: false, error: error.message }));
            if (!restarted || !restarted.ok) {
                audit({ type: 'diag', phase: 'restart_failed', dongleId: job.dongle_id, source: job.source, error: (restarted && restarted.error) || 'unknown' });
            }

            update(job, { step: 'wait_restart' }, 'restart_wait');
            if (await waitForFree(job, restartTimeoutMs)) return finish(job, 'fixed_by_restart');

            update(job, { step: 'replug' }, 'replug_requested');
            const replugged = await virtualReplug(job.dongle_id, job.source).catch((error) => ({ ok: false, code: 'failed', error: error.message }));
            if (replugged && !replugged.ok) {
                audit({ type: 'diag', phase: 'replug_failed', dongleId: job.dongle_id, source: job.source, code: replugged.code || null, error: replugged.error || null });
                if (replugged.code === 'active_call') return finish(job, 'blocked_call_active');
                if (replugged.code === 'device_not_found') return finish(job, 'needs_physical_replug');
            }

            update(job, { step: 'wait_replug' }, 'replug_wait');
            if (await waitForFree(job, replugTimeoutMs)) return finish(job, 'fixed_by_replug');

            return finish(job, 'needs_physical_replug');
        } catch (error) {
            audit({ type: 'diag', phase: 'failed', dongleId: job.dongle_id, source: job.source, error: error.message });
            return finish(job, 'failed');
        }
    }

    async function lookup({ extension, time, durationSec = 0, variants = [], allowedDongles = null }) {
        const row = await findCall({ extension, time, durationSec, variants });
        if (!row) return { success: true, dongle: null };
        const ref = dongleRefFromCdr(row);
        if (!ref) return { success: true, dongle: null };

        let target = ref.dongleId || null;
        if (!target && (ref.imei || ref.imsi)) {
            const map = (await resolveIdentity()) || {};
            target = (ref.imei && map.imei && map.imei[ref.imei]) || (ref.imsi && map.imsi && map.imsi[ref.imsi]) || null;
        }
        // A trunk that only names a group (Dongle/g1) never says which member
        // carried the call. Guessing a member would diagnose a dongle the call
        // never used, so report nothing: the app then shows no Diag button and
        // the per-call dongle it already recorded wins.
        if (!target) return { success: true, dongle: null };
        if (!inScope(target, allowedDongles)) return { success: true, dongle: null };

        return { success: true, dongle: describeDongle(await inventorySnapshot(), target) };
    }

    async function status(ids, { allowedDongles = null } = {}) {
        const wanted = [];
        for (const raw of Array.isArray(ids) ? ids : []) {
            const id = normalizeDongleId(raw);
            if (!id || wanted.includes(id) || !inScope(id, allowedDongles)) continue;
            wanted.push(id);
            if (wanted.length >= maxStatusIds) break;
        }
        const inventory = await inventorySnapshot();
        return { success: true, dongles: wanted.map((id) => describeDongle(inventory, id)) };
    }

    async function run({ dongleId, extension, allowedDongles = null }) {
        const id = normalizeDongleId(dongleId);
        if (!id) return { status: 400, body: { success: false, error: 'Invalid dongle ID format', code: 'invalid_dongle' } };
        if (!inScope(id, allowedDongles)) {
            return { status: 403, body: { success: false, error: 'Dongle diagnosis is not allowed for this dongle.', code: 'diag_not_allowed' } };
        }
        pruneJobs();

        const running = jobs.get(runningByDongle.get(id));
        if (running) return { status: 200, body: { success: true, job: { ...running }, joined: true } };

        const finishedAt = finishedAtByDongle.get(id);
        if (finishedAt && now() - finishedAt < cooldownMs) {
            const retryAfterSec = Math.max(1, Math.ceil((finishedAt + cooldownMs - now()) / 1000));
            return {
                status: 409,
                body: {
                    success: false,
                    error: `A diagnosis for ${id} finished recently. Retry in ${retryAfterSec}s.`,
                    code: 'diag_cooldown',
                    retry_after_s: retryAfterSec
                }
            };
        }

        if (isRecovering(id)) {
            return {
                status: 409,
                body: {
                    success: false,
                    error: `Automatic recovery is already working on ${id}.`,
                    code: 'diag_recovering'
                }
            };
        }

        const inventory = await inventoryFresh();
        const device = inventory.get(id);
        const base = {
            dongle_id: id,
            sim_number: (device && device.sim_number) || null,
            started_by: String(extension),
            source: `app:${extension}`,
            started_at: timestamp()
        };

        if (device && mapDongleState(device.state) === 'free') {
            const job = {
                id: newId(),
                ...base,
                status: 'done',
                step: 'finished',
                result: 'already_free',
                message: RESULT_MESSAGES.already_free,
                finished_at: base.started_at
            };
            jobs.set(job.id, job);
            return { status: 200, body: { success: true, job: { ...job } } };
        }

        const job = {
            id: newId(),
            ...base,
            status: 'running',
            step: 'check',
            result: null,
            message: 'Diagnosis started.',
            finished_at: null
        };
        jobs.set(job.id, job);
        runningByDongle.set(id, job.id);
        update(job, { step: 'check' }, 'check');

        execute(job).catch((error) => {
            if (job.status === 'running') {
                audit({ type: 'diag', phase: 'failed', dongleId: id, source: job.source, error: error.message });
                finish(job, 'failed');
            }
        });

        return { status: 202, body: { success: true, job: { ...job } } };
    }

    function getJob(jobId, extension) {
        const job = jobs.get(String(jobId == null ? '' : jobId));
        if (!job || String(job.started_by) !== String(extension)) return null;
        return { ...job };
    }

    return { lookup, status, run, getJob };
}

module.exports = {
    DONGLE_ID_RE,
    COOLDOWN_MS,
    POLL_MS,
    RESTART_TIMEOUT_MS,
    REPLUG_TIMEOUT_MS,
    MAX_STATUS_IDS,
    RESULT_MESSAGES,
    createDongleDiag,
    normalizeDongleId,
    mapDongleState,
    policyAllowsDiag,
    dongleRefFromValue,
    dongleRefFromCdr,
    countDongleCalls,
    describeDongle,
    inScope
};
