'use strict';

/**
 * Watches Asterisk's DND flags (AstDB family `DND`) and pushes the set of
 * extensions with DND on to the Live Panel. DND can be toggled from a phone
 * feature code (*76/*78), the admin UI or agent-status automation, and none of
 * those raise an AMI event we track, so the database is polled and only real
 * changes are broadcast.
 */

const { parseDndOutput } = require('./app-presence');

const DEFAULT_INTERVAL_MS = 5000;

function dndListFromMap(map) {
    return Object.keys(map || {})
        .filter((ext) => map[ext] === true)
        .sort();
}

function createDndWatcher({ execFileAsync, asteriskBin, broadcast, intervalMs = DEFAULT_INTERVAL_MS, logger = console }) {
    let current = [];
    let key = '';
    let timer = null;
    let soonTimer = null;
    let running = false;

    async function refresh() {
        if (running) return current;
        running = true;
        try {
            const out = await execFileAsync(asteriskBin, ['-rx', 'database show DND']);
            const text = out && typeof out === 'object' ? out.stdout : out;
            const next = dndListFromMap(parseDndOutput(text));
            const nextKey = next.join(',');
            if (nextKey !== key) {
                current = next;
                key = nextKey;
                try { broadcast(current); } catch (err) { logger.error('[dnd-watcher] broadcast:', err.message); }
            }
        } catch (err) {
            // Asterisk unreachable: keep the last known state rather than
            // clearing every tag on a transient CLI failure.
        } finally {
            running = false;
        }
        return current;
    }

    function refreshSoon(delayMs = 400) {
        clearTimeout(soonTimer);
        soonTimer = setTimeout(() => { refresh(); }, delayMs);
        if (soonTimer.unref) soonTimer.unref();
    }

    function start() {
        if (timer) return;
        refresh();
        timer = setInterval(refresh, intervalMs);
        if (timer.unref) timer.unref();
    }

    function stop() {
        clearInterval(timer);
        clearTimeout(soonTimer);
        timer = null;
    }

    return {
        start,
        stop,
        refresh,
        refreshSoon,
        snapshot: () => current.slice(),
    };
}

module.exports = { createDndWatcher, dndListFromMap };
