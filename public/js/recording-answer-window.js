/*
 * Answer point inside a call recording.
 *
 * Asterisk starts MixMonitor before Dial, so recordings include ringing and
 * early media, and the file ends at hangup. billsec is answer -> hangup, so
 * the answer point is (file length - billsec). billsec is whole seconds, so a
 * small lead-in keeps the first word from being clipped.
 */
(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.RecordingAnswerWindow = api;
}(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    const LEAD_IN_SECONDS = 0.5;
    // Ignore offsets this small: nothing worth skipping.
    const MIN_OFFSET_SECONDS = 0.75;
    const STORAGE_KEY = 'cdrRecordingMode';
    const MODES = ['answer', 'full'];

    function answerOffset(duration, billsec) {
        const length = Number(duration);
        const talk = Number(billsec);
        if (!Number.isFinite(length) || length <= 0) return 0;
        // No answered segment, or numbers that don't fit (appended/parked
        // recordings): fall back to the full file.
        if (!Number.isFinite(talk) || talk <= 0 || talk > length + 1.5) return 0;
        const offset = length - talk - LEAD_IN_SECONDS;
        if (offset < MIN_OFFSET_SECONDS) return 0;
        return Math.round(offset * 100) / 100;
    }

    function normalizeMode(value) {
        return MODES.includes(value) ? value : 'answer';
    }

    return { answerOffset, normalizeMode, LEAD_IN_SECONDS, STORAGE_KEY, MODES };
}));
