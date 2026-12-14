'use strict';

/**
 * Periodic hardware / stability probes for the health logger. Each probe
 * returns a list of event inputs; the daemon records them.
 */

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

function run(bin, args, timeout = 15000) {
    return new Promise((resolve) => {
        execFile(bin, args, { timeout, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
            resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') });
        });
    });
}

function readText(file) {
    try { return fs.readFileSync(file, 'utf8').trim(); } catch (_) { return ''; }
}

const fmtTime = ms => new Date(ms).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC');

/* ------------------------------------------------------------------ */
/* Reboots and power loss                                               */
/* ------------------------------------------------------------------ */

/**
 * Compare the saved state with the current boot. A new boot id with no clean
 * shutdown marker means the machine lost power, was hard-reset or the kernel
 * crashed.
 */
function checkBoot(state, { bootId, now = Date.now(), uptimeSeconds = 0 }) {
    const events = [];
    if (state.bootId && state.bootId !== bootId) {
        const bootedAt = now - uptimeSeconds * 1000;
        if (state.cleanShutdownAt) {
            events.push({
                severity: 'info', category: 'power', source: 'boot',
                title: 'Server rebooted (clean shutdown)',
                message: `Shut down cleanly at ${fmtTime(state.cleanShutdownAt)}; booted again at ${fmtTime(bootedAt)}.`,
                fingerprint: `boot:${bootId}`, noDedupe: true,
            });
        } else {
            const last = state.lastHeartbeat ? fmtTime(state.lastHeartbeat) : 'unknown';
            const stopped = state.loggerStoppedAt
                ? ` (the health logger itself was stopped at ${fmtTime(state.loggerStoppedAt)}, so the real time may be later)`
                : '';
            events.push({
                severity: 'critical', category: 'power', source: 'boot',
                title: 'Unexpected restart: power loss, hard reset or kernel crash',
                message: `The server went down without a clean shutdown. Last sign of life: ${last}${stopped}. Booted again at ${fmtTime(bootedAt)}.`,
                fingerprint: `boot:${bootId}`, noDedupe: true,
            });
        }
    } else if (!state.bootId) {
        events.push({
            severity: 'info', category: 'system', source: 'health-logger',
            title: 'Health logger started for the first time',
            message: 'Hardware and crash monitoring is active from now on.',
            fingerprint: 'logger:first-start', noDedupe: true,
        });
    }
    return events;
}

/**
 * Kernel panic / oops records the kernel saved in persistent storage before
 * the last reboot. Each file is reported once, then archived.
 */
function checkPstore({ pstoreDir = '/sys/fs/pstore', archiveDir }) {
    const events = [];
    let names = [];
    try { names = fs.readdirSync(pstoreDir); } catch (_) { return events; }
    for (const name of names) {
        const file = path.join(pstoreDir, name);
        const text = readText(file);
        if (!text) continue;
        const panic = /Kernel panic|Oops|BUG:/i.test(text);
        events.push({
            severity: 'critical', category: 'kernel', source: 'pstore',
            title: panic ? 'Kernel crash record found from before the last reboot' : 'Kernel crash log saved before the last reboot',
            message: `Saved by the kernel as ${name}.`,
            details: text.slice(-6000),
            fingerprint: `pstore:${name}`, noDedupe: true,
        });
        try {
            if (archiveDir) {
                fs.mkdirSync(archiveDir, { recursive: true, mode: 0o750 });
                fs.copyFileSync(file, path.join(archiveDir, `${Date.now()}-${name}`));
            }
            fs.unlinkSync(file); // frees the slot for the next crash record
        } catch (_) {}
    }
    return events;
}

/* ------------------------------------------------------------------ */
/* Disk health (SMART)                                                  */
/* ------------------------------------------------------------------ */

const ATA_COUNTERS = {
    5: 'reallocated sectors',
    187: 'uncorrectable errors',
    188: 'command timeouts',
    197: 'sectors pending reallocation',
    198: 'offline uncorrectable sectors',
};

/** Turn one `smartctl -H -A -j` report into events, using `prev` for growth. */
function evaluateSmart(device, report, prev = {}) {
    const events = [];
    const next = {};
    const label = device;
    const model = report && report.model_name ? ` (${report.model_name})` : '';
    if (!report || typeof report !== 'object') return { events, next };

    if (report.smart_status && report.smart_status.passed === false) {
        events.push({
            severity: 'critical', category: 'disk', source: 'smart',
            title: `Disk ${label}${model} failed its SMART health check`,
            message: 'The drive reports that it is failing. Back up and replace it.',
            fingerprint: `smart:failed:${label}`,
        });
    }

    const table = report.ata_smart_attributes && Array.isArray(report.ata_smart_attributes.table)
        ? report.ata_smart_attributes.table : [];
    for (const attr of table) {
        const name = ATA_COUNTERS[attr.id];
        if (!name) continue;
        const raw = Number(attr.raw && attr.raw.value) || 0;
        next[`ata${attr.id}`] = raw;
        const before = prev[`ata${attr.id}`];
        if (raw > 0 && (before === undefined || raw > before)) {
            events.push({
                severity: attr.id === 188 ? 'warning' : 'critical',
                category: 'disk', source: 'smart',
                title: `Disk ${label}${model}: ${raw} ${name}`,
                message: before === undefined
                    ? `SMART attribute ${attr.id} (${attr.name}) is ${raw}.`
                    : `SMART attribute ${attr.id} (${attr.name}) grew from ${before} to ${raw}.`,
                fingerprint: `smart:ata${attr.id}:${label}`,
            });
        }
    }

    const nvme = report.nvme_smart_health_information_log;
    if (nvme) {
        const media = Number(nvme.media_errors) || 0;
        next.nvmeMedia = media;
        if (media > 0 && (prev.nvmeMedia === undefined || media > prev.nvmeMedia)) {
            events.push({
                severity: 'critical', category: 'disk', source: 'smart',
                title: `NVMe ${label}${model}: ${media} media errors`,
                message: prev.nvmeMedia === undefined ? 'The SSD reports media/data integrity errors.' : `Media errors grew from ${prev.nvmeMedia} to ${media}.`,
                fingerprint: `smart:nvme-media:${label}`,
            });
        }
        if (Number(nvme.critical_warning) > 0) {
            events.push({
                severity: 'critical', category: 'disk', source: 'smart',
                title: `NVMe ${label}${model} raised a critical warning (0x${Number(nvme.critical_warning).toString(16)})`,
                message: 'Bits: 0x1 spare low, 0x2 temperature, 0x4 reliability degraded, 0x8 read-only, 0x10 backup power failed.',
                fingerprint: `smart:nvme-critical:${label}`,
            });
        }
        const used = Number(nvme.percentage_used);
        if (Number.isFinite(used) && used >= 90) {
            events.push({
                severity: used >= 100 ? 'critical' : 'warning', category: 'disk', source: 'smart',
                title: `NVMe ${label}${model} is ${used}% worn out`,
                message: 'The SSD is at or near the end of its rated write endurance.',
                fingerprint: `smart:nvme-wear:${label}`,
            });
        }
    }

    const temp = report.temperature && Number(report.temperature.current);
    if (Number.isFinite(temp) && temp > 0) {
        const limit = nvme ? 75 : 60;
        if (temp >= limit) {
            events.push({
                severity: temp >= limit + 10 ? 'critical' : 'warning', category: 'temperature', source: 'smart',
                title: `Disk ${label}${model} is hot: ${temp}°C`,
                message: `Drives degrade quickly above ${limit}°C. Check airflow.`,
                fingerprint: `smart:temp:${label}`,
            });
        }
    }
    return { events, next };
}

async function checkSmart(prevByDevice = {}, { smartctl = '/usr/sbin/smartctl' } = {}) {
    const result = { events: [], next: {}, devices: 0 };
    if (!fs.existsSync(smartctl)) return result;
    const scan = await run(smartctl, ['--scan', '-j']);
    let devices = [];
    try { devices = JSON.parse(scan.stdout).devices || []; } catch (_) { return result; }
    for (const dev of devices) {
        if (!dev || !dev.name) continue;
        const args = ['-H', '-A', '-j'];
        if (dev.type) args.push('-d', dev.type);
        args.push(dev.name);
        const out = await run(smartctl, args, 30000);
        let report = null;
        try { report = JSON.parse(out.stdout); } catch (_) { continue; }
        // No SMART on this device (virtual disk, USB stick): skip silently.
        if (!report.smart_status && !report.ata_smart_attributes && !report.nvme_smart_health_information_log) continue;
        result.devices += 1;
        const { events, next } = evaluateSmart(dev.name, report, prevByDevice[dev.name]);
        result.events.push(...events);
        result.next[dev.name] = next;
    }
    return result;
}

/* ------------------------------------------------------------------ */
/* Temperatures                                                         */
/* ------------------------------------------------------------------ */

function listTemperatures({ hwmonRoot = '/sys/class/hwmon', thermalRoot = '/sys/class/thermal' } = {}) {
    const sensors = [];
    let hwmons = [];
    try { hwmons = fs.readdirSync(hwmonRoot); } catch (_) {}
    for (const hw of hwmons) {
        const dir = path.join(hwmonRoot, hw);
        const chip = readText(path.join(dir, 'name')) || hw;
        let files = [];
        try { files = fs.readdirSync(dir); } catch (_) { continue; }
        for (const f of files) {
            const m = /^temp(\d+)_input$/.exec(f);
            if (!m) continue;
            const value = Number(readText(path.join(dir, f))) / 1000;
            if (!Number.isFinite(value) || value <= 0) continue;
            const num = m[1];
            const label = readText(path.join(dir, `temp${num}_label`)) || `temp${num}`;
            const crit = Number(readText(path.join(dir, `temp${num}_crit`))) / 1000 || null;
            const max = Number(readText(path.join(dir, `temp${num}_max`))) / 1000 || null;
            sensors.push({ id: `${chip}/${label}`, value, crit, max });
        }
    }
    let zones = [];
    try { zones = fs.readdirSync(thermalRoot).filter(n => n.startsWith('thermal_zone')); } catch (_) {}
    for (const zone of zones) {
        const value = Number(readText(path.join(thermalRoot, zone, 'temp'))) / 1000;
        if (!Number.isFinite(value) || value <= 0) continue;
        const type = readText(path.join(thermalRoot, zone, 'type')) || zone;
        sensors.push({ id: `${type}/${zone}`, value, crit: null, max: null });
    }
    return sensors;
}

function evaluateTemperatures(sensors) {
    const events = [];
    for (const s of sensors) {
        // Hardware limits beat generic thresholds; implausible limits are ignored.
        const crit = s.crit && s.crit > 40 && s.crit < 130 ? s.crit : null;
        const max = s.max && s.max > 40 && s.max < 130 ? s.max : null;
        let severity = null;
        if ((crit && s.value >= crit - 5) || (!crit && s.value >= 90)) severity = 'critical';
        else if ((max && s.value >= max) || s.value >= 80) severity = 'warning';
        if (!severity) continue;
        events.push({
            severity, category: 'temperature', source: 'sensors',
            title: `${s.id} at ${s.value.toFixed(0)}°C`,
            message: `${crit ? `Critical limit ${crit}°C. ` : ''}${max ? `High limit ${max}°C. ` : ''}Check fans, dust and airflow.`.trim(),
            fingerprint: `temp:${s.id}:${severity}`,
        });
    }
    return events;
}

/* ------------------------------------------------------------------ */
/* Asterisk liveness                                                    */
/* ------------------------------------------------------------------ */

function parseAsteriskUptime(output) {
    const m = /System uptime:\s*(\d+)/i.exec(String(output || ''));
    return m ? Number(m[1]) : null;
}

/**
 * Tracks Asterisk uptime. A drop means Asterisk restarted; a running unit
 * whose CLI stops answering usually means a deadlock.
 */
function evaluateAsterisk(state, { uptime, unitActive }) {
    const events = [];
    const next = { ...state };
    if (uptime === null) {
        next.failures = (state.failures || 0) + 1;
        if (unitActive && next.failures === 3) {
            events.push({
                severity: 'critical', category: 'crash', source: 'asterisk',
                title: 'Asterisk is running but not responding (possible deadlock)',
                message: 'The Asterisk CLI did not answer three checks in a row while the service is active. Calls may be stuck.',
                fingerprint: 'asterisk:unresponsive',
            });
        }
        return { events, next };
    }
    if (state.failures >= 3) {
        events.push({
            severity: 'info', category: 'crash', source: 'asterisk',
            title: 'Asterisk is responding again',
            fingerprint: 'asterisk:recovered',
        });
    }
    next.failures = 0;
    if (Number.isFinite(state.uptime) && uptime + 5 < state.uptime) {
        events.push({
            severity: 'warning', category: 'service', source: 'asterisk',
            title: 'Asterisk restarted',
            message: `Asterisk uptime went from ${state.uptime}s to ${uptime}s. Calls in progress were dropped.`,
            fingerprint: 'asterisk:restart', noDedupe: true,
        });
    }
    next.uptime = uptime;
    return { events, next };
}

async function readAsteriskUptime(bin = '/usr/sbin/asterisk') {
    const out = await run(bin, ['-rx', 'core show uptime seconds'], 8000);
    return out.err && !out.stdout ? null : parseAsteriskUptime(out.stdout);
}

async function isUnitActive(unit) {
    const out = await run('/usr/bin/systemctl', ['is-active', unit], 5000);
    return out.stdout.trim() === 'active';
}

/* ------------------------------------------------------------------ */
/* Clock and filesystems                                                */
/* ------------------------------------------------------------------ */

/** Wall clock vs monotonic clock between two ticks. */
function evaluateClockJump(prev, current, thresholdMs = 30000) {
    if (!prev) return [];
    const wall = current.wall - prev.wall;
    const mono = current.mono - prev.mono;
    const jump = wall - mono;
    if (Math.abs(jump) < thresholdMs) return [];
    const secs = Math.round(jump / 1000);
    return [{
        severity: 'warning', category: 'clock', source: 'clock',
        title: `System clock jumped ${secs > 0 ? 'forward' : 'back'} by ${Math.abs(secs)}s`,
        message: 'Call records and SIP timers around this moment may show wrong times. Check the RTC battery and time sync.',
        fingerprint: 'clock:jump',
    }];
}

async function checkTimeSync() {
    const out = await run('/usr/bin/timedatectl', ['show', '-p', 'NTPSynchronized', '--value'], 5000);
    if (out.stdout.trim() === 'no') {
        return [{
            severity: 'warning', category: 'clock', source: 'clock',
            title: 'System clock is not synchronized',
            message: 'Time sync (NTP/chrony) is not working. The clock will drift.',
            fingerprint: 'clock:unsynced',
        }];
    }
    return [];
}

function parseMounts(text) {
    return String(text || '').split('\n').map(l => l.split(' ')).filter(p => p.length >= 4)
        .map(([dev, mount, type, options]) => ({ dev, mount, type, options: options.split(',') }));
}

const LOCAL_FS = new Set(['ext4', 'ext3', 'ext2', 'xfs', 'btrfs', 'vfat']);

function checkFilesystems({ mountsText, statfs = p => fs.statfsSync(p) }) {
    const events = [];
    for (const m of parseMounts(mountsText)) {
        if (!LOCAL_FS.has(m.type) || !m.dev.startsWith('/dev/')) continue;
        if (m.options.includes('ro') && (m.mount === '/' || m.mount.startsWith('/var') || m.mount === '/home')) {
            events.push({
                severity: 'critical', category: 'filesystem', source: 'mounts',
                title: `${m.mount} is mounted read-only`,
                message: `${m.dev} is read-only. Usually the kernel did this after disk errors; recordings, logs and the database cannot be written.`,
                fingerprint: `fs:ro:${m.mount}`,
            });
        }
        try {
            const st = statfs(m.mount);
            const total = Number(st.blocks) * Number(st.bsize);
            const free = Number(st.bavail) * Number(st.bsize);
            if (total > 0) {
                const pct = Math.round((1 - free / total) * 100);
                if (pct >= 95) {
                    events.push({
                        severity: pct >= 98 ? 'critical' : 'warning', category: 'filesystem', source: 'mounts',
                        title: `${m.mount} is ${pct}% full`,
                        message: `${(free / 1073741824).toFixed(1)} GB free on ${m.dev}.`,
                        fingerprint: `fs:full:${m.mount}`,
                    });
                }
            }
            const inodes = Number(st.files);
            if (inodes > 0 && Number(st.ffree) / inodes < 0.02) {
                events.push({
                    severity: 'warning', category: 'filesystem', source: 'mounts',
                    title: `${m.mount} has run out of inodes`,
                    message: 'New files cannot be created even though space is free.',
                    fingerprint: `fs:inodes:${m.mount}`,
                });
            }
        } catch (_) {}
    }
    return events;
}

module.exports = {
    run,
    checkBoot,
    checkPstore,
    evaluateSmart,
    checkSmart,
    listTemperatures,
    evaluateTemperatures,
    parseAsteriskUptime,
    evaluateAsterisk,
    readAsteriskUptime,
    isUnitActive,
    evaluateClockJump,
    checkTimeSync,
    checkFilesystems,
};
