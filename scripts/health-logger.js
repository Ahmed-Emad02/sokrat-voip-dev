#!/usr/bin/env node
'use strict';

/**
 * Sokrat Health Logger
 *
 * Observe-only daemon that records hardware faults and crashes to
 * /var/log/sokrat/health/YYYY-MM-DD.jsonl (kept across reboots). It never
 * restarts or repairs anything and sends no notifications; the SysMon tab
 * reads the log.
 *
 * Sources:
 *   - journal (live): kernel messages, systemd unit crashes, core dumps
 *   - MariaDB error log
 *   - probes: reboots/power loss, kernel crash records (pstore), SMART,
 *     temperatures, Asterisk liveness, clock, filesystems
 */

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { spawn } = require('child_process');

const { createStore, pruneOld, DEFAULT_LOG_DIR, DEFAULT_STATE_DIR, DEFAULT_RETENTION_DAYS } = require('../lib/health/store');
const { classifyJournalEntry, classifyMariadb } = require('../lib/health/rules');
const probes = require('../lib/health/probes');

const LOG_DIR = process.env.SOKRAT_HEALTH_LOG_DIR || DEFAULT_LOG_DIR;
const STATE_DIR = process.env.SOKRAT_HEALTH_STATE_DIR || DEFAULT_STATE_DIR;
const STATE_FILE = path.join(STATE_DIR, 'state.json');
const MARIADB_LOG = process.env.SOKRAT_HEALTH_MARIADB_LOG || '/var/log/mariadb/mariadb.log';
const ASTERISK_BIN = process.env.ASTERISK_BIN || '/usr/sbin/asterisk';
const RETENTION_DAYS = Number(process.env.SOKRAT_HEALTH_RETENTION_DAYS) || DEFAULT_RETENTION_DAYS;

const store = createStore({ logDir: LOG_DIR });
let state = loadState();
let journalChild = null;
let stopping = false;
const timers = [];

function log(...args) { console.log('[health-logger]', ...args); }

function loadState() {
    try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) || {}; } catch (_) { return {}; }
}

function saveState() {
    try {
        fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o750 });
        const tmp = `${STATE_FILE}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(state));
        fs.renameSync(tmp, STATE_FILE);
    } catch (err) {
        log('state save failed:', err.message);
    }
}

function record(events) {
    for (const event of events || []) {
        try {
            const written = store.record(event);
            if (written && written.severity !== 'info') log(`${written.severity.toUpperCase()} ${written.category}: ${written.title}`);
        } catch (err) {
            log('write failed:', err.message);
        }
    }
}

function every(ms, fn, firstDelayMs = ms) {
    const safe = async () => {
        if (stopping) return;
        try { await fn(); } catch (err) { log('probe error:', err.message); }
    };
    const first = setTimeout(() => {
        safe();
        timers.push(setInterval(safe, ms));
    }, firstDelayMs);
    timers.push(first);
}

/* ---------------- boot ---------------- */

function startup() {
    const bootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    const uptimeSeconds = Number(fs.readFileSync('/proc/uptime', 'utf8').split(' ')[0]) || 0;
    record(probes.checkBoot(state, { bootId, uptimeSeconds }));
    record(probes.checkPstore({ archiveDir: path.join(STATE_DIR, 'pstore') }));
    if (state.bootId !== bootId) {
        // Asterisk uptime from the previous boot is meaningless now.
        state.asterisk = {};
    }
    state.bootId = bootId;
    state.cleanShutdownAt = null;
    state.loggerStoppedAt = null;
    state.lastHeartbeat = Date.now();
    saveState();
}

/* ---------------- journal (live) ---------------- */

// One-shot jobs (timers, helpers) finish with a non-zero status as part of
// normal life; only long-running services exiting with an error are faults.
// Signal crashes are always kept.
const unitTypeCache = new Map();
async function unitType(unit) {
    if (unitTypeCache.has(unit)) return unitTypeCache.get(unit);
    const out = await probes.run('/usr/bin/systemctl', ['show', '-p', 'Type', '--value', `${unit}.service`], 5000);
    const type = out.stdout.trim();
    unitTypeCache.set(unit, type);
    return type;
}

async function recordUnitEvent(event) {
    if (event.unit && event.fingerprint && event.fingerprint.startsWith('service:exit:')) {
        if (await unitType(event.unit) === 'oneshot') return;
    }
    record([event]);
}

function followJournal(useCursor = true) {
    if (stopping) return;
    // Kernel messages, systemd (PID 1) unit messages and core dumps.
    // --no-tail: follow mode otherwise starts with only the last 10 entries,
    // which would skip most of the backlog after a cursor or at first start.
    const args = ['-f', '--no-tail', '-o', 'json', '--no-pager', '-q'];
    if (useCursor && state.journalCursor) args.push(`--after-cursor=${state.journalCursor}`);
    else args.push('-b'); // first run, or cursor lost with a volatile journal: this boot only
    args.push('_TRANSPORT=kernel', '+', '_PID=1', '+', 'SYSLOG_IDENTIFIER=systemd-coredump');

    const startedAt = Date.now();
    const child = spawn('/usr/bin/journalctl', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    journalChild = child;
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    let lastSave = 0;
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
        let entry;
        try { entry = JSON.parse(line); } catch (_) { return; }
        const event = classifyJournalEntry(entry);
        if (event) recordUnitEvent(event);
        if (entry.__CURSOR) {
            state.journalCursor = entry.__CURSOR;
            if (event || Date.now() - lastSave > 10000) { lastSave = Date.now(); saveState(); }
        }
    });
    child.on('exit', (code) => {
        journalChild = null;
        if (stopping) return;
        const quick = Date.now() - startedAt < 5000;
        // A cursor from a previous boot is invalid when the journal is volatile.
        const cursorProblem = useCursor && state.journalCursor && quick && /cursor/i.test(stderr);
        if (cursorProblem) {
            log('journal cursor not found; reading this boot from the start');
            state.journalCursor = null;
        } else {
            log(`journalctl exited (${code}); restarting in 5s`, stderr.trim().slice(0, 200));
        }
        setTimeout(() => followJournal(!cursorProblem), cursorProblem ? 0 : 5000);
    });
}

/* ---------------- MariaDB error log ---------------- */

function tailMariadb() {
    let st;
    try { st = fs.statSync(MARIADB_LOG); } catch (_) { return; }
    const prev = state.mariadb || {};
    let offset = prev.offset;
    if (prev.inode !== st.ino || offset === undefined || offset > st.size) {
        // First run starts at the end (old history is not news); after a
        // rotation the new file is read from the start.
        offset = prev.inode === undefined ? st.size : 0;
    }
    if (st.size > offset) {
        const len = Math.min(st.size - offset, 4 * 1024 * 1024);
        const buf = Buffer.alloc(len);
        const fd = fs.openSync(MARIADB_LOG, 'r');
        try { fs.readSync(fd, buf, 0, len, offset); } finally { fs.closeSync(fd); }
        const text = buf.toString('utf8');
        const lastNl = text.lastIndexOf('\n');
        if (lastNl >= 0) {
            const complete = text.slice(0, lastNl);
            offset += Buffer.byteLength(complete, 'utf8') + 1;
            record(complete.split('\n').map(classifyMariadb).filter(Boolean));
        }
    }
    state.mariadb = { inode: st.ino, offset };
}

/* ---------------- probes ---------------- */

let lastClock = null;
function heartbeat() {
    const current = { wall: Date.now(), mono: Number(process.hrtime.bigint() / 1000000n) };
    record(probes.evaluateClockJump(lastClock, current));
    lastClock = current;
    state.lastHeartbeat = current.wall;
    store.flush();
    saveState();
}

async function asteriskProbe() {
    const uptime = await probes.readAsteriskUptime(ASTERISK_BIN);
    const unitActive = uptime === null ? await probes.isUnitActive('asterisk') : true;
    const { events, next } = probes.evaluateAsterisk(state.asterisk || {}, { uptime, unitActive });
    state.asterisk = next;
    record(events);
}

async function smartProbe() {
    const result = await probes.checkSmart(state.smart || {});
    state.smart = { ...(state.smart || {}), ...result.next };
    record(result.events);
}

function fsProbe() {
    record(probes.checkFilesystems({ mountsText: fs.readFileSync('/proc/mounts', 'utf8') }));
}

/* ---------------- shutdown ---------------- */

async function shutdown(signal) {
    if (stopping) return;
    stopping = true;
    timers.forEach(t => { clearTimeout(t); clearInterval(t); });
    if (journalChild) journalChild.kill('SIGTERM');
    // A system shutdown is the only "clean" stop; the next boot uses this to
    // tell a reboot from a power cut.
    const out = await probes.run('/usr/bin/systemctl', ['is-system-running'], 3000);
    const systemState = out.stdout.trim();
    if (systemState === 'stopping') state.cleanShutdownAt = Date.now();
    else state.loggerStoppedAt = Date.now();
    try { store.flush(true); } catch (_) {}
    saveState();
    log(`stopped (${signal}, system ${systemState || 'unknown'})`);
    process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

/* ---------------- main ---------------- */

function main() {
    fs.mkdirSync(LOG_DIR, { recursive: true, mode: 0o750 });
    startup();
    followJournal(true);
    every(30 * 1000, heartbeat, 1000);
    every(15 * 1000, tailMariadb, 2000);
    every(60 * 1000, fsProbe, 5000);
    every(60 * 1000, () => record(probes.evaluateTemperatures(probes.listTemperatures())), 10000);
    every(60 * 1000, asteriskProbe, 20000);
    every(10 * 60 * 1000, async () => record(await probes.checkTimeSync()), 60000);
    every(6 * 60 * 60 * 1000, smartProbe, 2 * 60 * 1000);
    every(24 * 60 * 60 * 1000, () => pruneOld({ logDir: LOG_DIR, retentionDays: RETENTION_DAYS }), 30000);
    log(`running; events in ${LOG_DIR}`);
}

main();
