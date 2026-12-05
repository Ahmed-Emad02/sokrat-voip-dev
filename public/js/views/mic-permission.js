/* Sokrat VoIP microphone permission.
 *
 * The dashboard asks for the microphone once after login, so the browser
 * prompt is out of the way before a call needs it: at call time the softphone
 * only asks again when the permission was never decided (or was reset).
 * A denied permission is never re-prompted — the browser would ignore it — so
 * the call UI is left to explain how to allow it.
 */
(function () {
    'use strict';

    var KEY = 'sokratMicAsked';

    function supported() {
        return Boolean(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
    }

    function state() {
        if (!supported()) return Promise.resolve('unsupported');
        if (!navigator.permissions || !navigator.permissions.query) return Promise.resolve('prompt');
        return navigator.permissions.query({ name: 'microphone' })
            .then(function (status) { return status.state; })
            .catch(function () { return 'prompt'; });
    }

    function askedThisSession() {
        try { return sessionStorage.getItem(KEY) === '1'; } catch (_) { return false; }
    }

    function rememberAsked() {
        try { sessionStorage.setItem(KEY, '1'); } catch (_) {}
    }

    // Opens the microphone just long enough to settle the permission, then
    // releases it so no device is held while no call is running.
    function ask() {
        if (!supported()) return Promise.resolve('unsupported');
        return navigator.mediaDevices.getUserMedia({ audio: true, video: false })
            .then(function (stream) {
                stream.getTracks().forEach(function (track) { track.stop(); });
                return 'granted';
            })
            .catch(function (error) {
                return String((error && error.name) || '');
            });
    }

    /**
     * Ensures the permission is decided. With `force` it asks even if it was
     * already asked this session (used right before a call).
     */
    function ensure(force) {
        return state().then(function (current) {
            if (current !== 'prompt') return current;
            if (!force && askedThisSession()) return 'asked';
            rememberAsked();
            return ask();
        });
    }

    window.sokratMic = { ensure: ensure, state: state, ask: ask, supported: supported };

    // Login-time prompt: the dashboard includes this script on every page, but
    // the browser is only asked once per session.
    void ensure(false);
})();
