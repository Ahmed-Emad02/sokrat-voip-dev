'use strict';

/**
 * Classifiers that turn raw log lines into health events. Pure functions so
 * every rule can be tested against real log samples.
 */

// Long-running services whose non-zero exit is worth logging. Short timers and
// one-shot helpers exit non-zero routinely and would only add noise; signal
// deaths (segfault, abort, kill) are logged for every unit.
const WATCHED_SERVICES = /^(asterisk|mariadb|mysqld|httpd|frpc|sokrat-[\w.-]+)$/;
const CRASH_SIGNALS = new Set(['SEGV', 'ABRT', 'BUS', 'ILL', 'FPE', 'KILL', 'SYS', 'TRAP', 'XCPU', 'XFSZ']);
const CORE_PROCESSES = /^(asterisk|mysqld|mariadbd|node|httpd|frpc|python3?)$/;

const KERNEL_RULES = [
    // --- CPU / memory hardware ---
    {
        re: /mce: \[Hardware Error\]|Machine check events logged|Machine Check Exception|\[Hardware Error\]/i,
        event: () => ({ severity: 'critical', category: 'cpu', title: 'CPU / machine-check hardware error' }),
    },
    {
        re: /EDAC .*\b(UE|uncorrectable|Uncorrected)\b/i,
        event: () => ({ severity: 'critical', category: 'memory', title: 'Uncorrectable memory (RAM) error' }),
    },
    {
        re: /EDAC .*\b(CE|corrected)\b/i,
        event: () => ({ severity: 'warning', category: 'memory', title: 'Corrected memory (RAM) error' }),
    },
    {
        re: /AER: (Uncorrected|Multiple Uncorrected)\b.*error/i,
        event: () => ({ severity: 'critical', category: 'pcie', title: 'Uncorrected PCIe bus error' }),
    },
    {
        re: /AER: (Corrected|Multiple Corrected)\b.*error/i,
        event: () => ({ severity: 'warning', category: 'pcie', title: 'Corrected PCIe bus error' }),
    },

    // --- Disks and filesystems ---
    {
        re: /(?:blk_update_request|print_req_error): (?:critical )?(?:medium |I\/O |target )?error,? dev (\w+)|I\/O error, dev (\w+)|Buffer I\/O error on dev(?:ice)? (\w+)|critical medium error, dev (\w+)/i,
        event: m => {
            const dev = m[1] || m[2] || m[3] || m[4] || 'disk';
            return { severity: 'critical', category: 'disk', title: `Disk I/O error on ${dev}`, fingerprint: `disk:io:${dev}` };
        },
    },
    {
        re: /\b(nvme\d+)(?:n\d+)?: .*(I\/O \d+ QID \d+ timeout|controller is down|resetting controller|Device not ready|failed to set APST)/i,
        event: m => ({ severity: 'critical', category: 'disk', title: `NVMe controller problem on ${m[1]}`, fingerprint: `disk:nvme:${m[1]}` }),
    },
    {
        re: /\b(ata\d+)(?:\.\d+)?: (exception Emask|failed command|SError:|hard resetting link|COMRESET failed|link is slow to respond|limiting SATA link speed)/i,
        event: m => ({ severity: 'warning', category: 'disk', title: `SATA link problem on ${m[1]}`, fingerprint: `disk:ata:${m[1]}` }),
    },
    {
        re: /Remounting filesystem read-only|EXT4-fs \(([\w-]+)\): Remounting filesystem read-only/i,
        event: () => ({ severity: 'critical', category: 'filesystem', title: 'Filesystem switched to read-only', fingerprint: 'fs:readonly' }),
    },
    {
        re: /EXT4-fs error \(device ([\w-]+)\)|EXT4-fs \(([\w-]+)\): (?:error|ext4_journal_check_start|Delayed block allocation failed)|XFS \(([\w-]+)\): (Corruption|metadata I\/O error|Internal error|log I\/O error)|BTRFS (?:error|critical) \(device ([\w-]+)\)/i,
        event: m => {
            const dev = m[1] || m[2] || m[3] || m[5] || 'fs';
            return { severity: 'critical', category: 'filesystem', title: `Filesystem error on ${dev}`, fingerprint: `fs:error:${dev}` };
        },
    },

    // --- Kernel stability ---
    {
        re: /Kernel panic|kernel BUG at|BUG: unable to handle|BUG: kernel NULL pointer|Oops: \d+|general protection fault:? [0-9a-fx]+ \[#\d+\]/i,
        event: () => ({ severity: 'critical', category: 'kernel', title: 'Kernel crash (oops / BUG / panic)' }),
    },
    {
        re: /soft lockup - CPU#\d+ stuck|Watchdog detected hard LOCKUP|NMI watchdog: .*LOCKUP|rcu_(?:sched|preempt) (?:self-)?detected (?:stalls|stall)/i,
        event: () => ({ severity: 'critical', category: 'kernel', title: 'CPU lockup / stall detected' }),
    },
    {
        re: /INFO: task (\S+?):\d+ blocked for more than (\d+) seconds/i,
        event: m => ({ severity: 'warning', category: 'kernel', title: `Task ${m[1]} hung for over ${m[2]}s (usually slow or failing disk)`, fingerprint: `kernel:hung:${m[1]}` }),
    },

    // --- Memory exhaustion ---
    {
        re: /Out of memory: Kill(?:ed)? process (\d+) \(([^)]+)\)|oom-kill:.*task=([^,\s]+)|Memory cgroup out of memory: Kill(?:ed)? process (\d+) \(([^)]+)\)/i,
        event: m => {
            const proc = m[2] || m[3] || m[5] || 'process';
            const core = CORE_PROCESSES.test(proc);
            return {
                severity: core ? 'critical' : 'warning',
                category: 'memory',
                title: `Out of memory: kernel killed ${proc}`,
                fingerprint: `memory:oom:${proc}`,
            };
        },
    },

    // --- Process crashes seen by the kernel ---
    {
        re: /(?:^|\s)([\w.\-/]+)\[(\d+)\]: segfault at|traps: ([\w.\-/]+)\[(\d+)\] (general protection|trap|invalid opcode)/i,
        event: m => {
            const proc = m[1] || m[3] || 'process';
            const core = CORE_PROCESSES.test(proc);
            return {
                severity: core ? 'critical' : 'warning',
                category: 'crash',
                title: `${proc} crashed (${m[5] || 'segfault'})`,
                fingerprint: `crash:kernel:${proc}`,
            };
        },
    },

    // --- Temperature / power ---
    {
        re: /critical temperature reached|Critical temperature|thermal thermal_zone\d+: critical/i,
        event: () => ({ severity: 'critical', category: 'temperature', title: 'Critical temperature reached' }),
    },
    {
        re: /(?:Core|Package) temperature above threshold, cpu clock throttled|temperature above threshold/i,
        event: () => ({ severity: 'warning', category: 'temperature', title: 'CPU overheating: clock throttled' }),
    },
    {
        re: /Under-?voltage detected|power supply .*(?:fail|fault)|ACPI: .*Critical battery/i,
        event: () => ({ severity: 'warning', category: 'power', title: 'Power supply / voltage problem' }),
    },

    // --- USB (GSM dongles, hubs) ---
    {
        re: /usb (\S+?): over-current|over-current (?:condition|change) on port (\d+)/i,
        event: m => ({ severity: 'critical', category: 'usb', title: `USB over-current on port ${m[1] || m[2]}`, fingerprint: `usb:overcurrent:${m[1] || m[2]}` }),
    },
    {
        re: /usb (\S+?): (?:device descriptor read\/\w+, error|device not accepting address|unable to enumerate USB device|can't set config|Cannot enable\. Maybe the USB cable is bad)|usb usb\d+-port(\d+): (?:cannot reset|unable to enumerate|Cannot enable)/i,
        event: m => ({ severity: 'warning', category: 'usb', title: `USB device on ${m[1] || `port ${m[2]}`} failed to start (cable, hub or power)`, fingerprint: `usb:enum:${m[1] || m[2]}` }),
    },
    {
        re: /usb (\S+?): USB disconnect, device number (\d+)/i,
        event: m => ({ severity: 'warning', category: 'usb', title: `USB device disconnected from port ${m[1]}`, fingerprint: `usb:disconnect:${m[1]}` }),
    },

    // --- Network hardware ---
    {
        re: /NETDEV WATCHDOG: (\S+)|(\S+): transmit queue \d+ timed out|Detected Hardware Unit Hang|(\S+): (?:Reset adapter|adapter reset)/i,
        event: m => ({ severity: 'critical', category: 'network', title: `Network card hang on ${m[1] || m[2] || m[3] || 'NIC'}`, fingerprint: `net:hang:${m[1] || m[2] || m[3] || 'nic'}` }),
    },
    {
        re: /(?:^|\s)(\w+): (?:NIC )?Link is Down/i,
        event: m => ({ severity: 'warning', category: 'network', title: `Network link down on ${m[1]}`, fingerprint: `net:link:${m[1]}` }),
    },
];

function classifyKernel(message) {
    const text = String(message || '');
    if (!text) return null;
    for (const rule of KERNEL_RULES) {
        const m = rule.re.exec(text);
        if (m) {
            const event = rule.event(m);
            return { source: 'kernel', message: text, fingerprint: `${event.category}:${event.title}`, ...event };
        }
    }
    return null;
}

/** systemd (PID 1) unit lifecycle messages. */
function classifySystemd(message, unitField) {
    const text = String(message || '');
    let m = /^(?:([\w@.\-\\]+)\.service: )?Main process exited, code=(killed|dumped|exited), status=(\d+)\/(\w+)/.exec(text);
    if (m) {
        const unit = (m[1] || String(unitField || '').replace(/\.service$/, '')) || 'service';
        const [, , code, status, name] = m;
        if (code === 'exited') {
            if (status === '0' || !WATCHED_SERVICES.test(unit)) return null;
            return {
                severity: 'warning', category: 'service', source: 'systemd',
                title: `${unit} exited with error status ${status}`,
                message: text, fingerprint: `service:exit:${unit}`, unit,
            };
        }
        if (!CRASH_SIGNALS.has(name)) return null; // TERM/INT/HUP: a normal stop
        return {
            severity: WATCHED_SERVICES.test(unit) ? 'critical' : 'warning',
            category: 'crash', source: 'systemd',
            title: `${unit} crashed (signal ${name})`,
            message: text, fingerprint: `crash:service:${unit}`, unit,
        };
    }
    m = /^(?:([\w@.\-\\]+)\.service: )?(?:Failed with result '(start-limit-hit|oom-kill|watchdog|timeout)'|Start request repeated too quickly)/.exec(text);
    if (m) {
        const unit = (m[1] || String(unitField || '').replace(/\.service$/, '')) || 'service';
        const result = m[2] || 'start-limit-hit';
        if (!WATCHED_SERVICES.test(unit)) return null;
        const titles = {
            'start-limit-hit': `${unit} kept crashing; systemd gave up restarting it`,
            'oom-kill': `${unit} was killed for running out of memory`,
            watchdog: `${unit} stopped responding (watchdog timeout)`,
            timeout: `${unit} timed out starting or stopping`,
        };
        return {
            severity: 'critical', category: 'service', source: 'systemd',
            title: titles[result], message: text, fingerprint: `service:${result}:${unit}`, unit,
        };
    }
    return null;
}

/** systemd-coredump entry (has COREDUMP_* fields). */
function classifyCoredump(entry) {
    if (!entry || !entry.COREDUMP_EXE && !entry.COREDUMP_COMM) return null;
    const exe = String(entry.COREDUMP_EXE || entry.COREDUMP_COMM);
    const comm = String(entry.COREDUMP_COMM || exe.split('/').pop());
    const signal = String(entry.COREDUMP_SIGNAL_NAME || entry.COREDUMP_SIGNAL || '?').replace(/^SIG/, '');
    const unit = entry.COREDUMP_UNIT ? ` in ${entry.COREDUMP_UNIT}` : '';
    return {
        severity: CORE_PROCESSES.test(comm) ? 'critical' : 'warning',
        category: 'crash', source: 'coredump',
        title: `${comm} crashed with a core dump (SIG${signal})${unit}`,
        message: `${exe} (pid ${entry.COREDUMP_PID || '?'}) dumped core. Inspect with: coredumpctl info ${entry.COREDUMP_PID || ''}`.trim(),
        details: String(entry.MESSAGE || '').slice(0, 6000),
        fingerprint: `crash:coredump:${comm}`,
    };
}

const MARIADB_RULES = [
    { re: /mysqld got (?:signal|exception) (\d+)/i, title: m => `MariaDB crashed (signal ${m[1]})`, severity: 'critical' },
    { re: /InnoDB: (?:Database page corruption|Your database may be corrupt|Page \[page id: .*\] log sequence number .* is in the future)/i, title: () => 'MariaDB data corruption (InnoDB)', severity: 'critical' },
    { re: /InnoDB: Assertion failure|\[ERROR\] .*Assertion failure/i, title: () => 'MariaDB internal assertion failure', severity: 'critical' },
    { re: /Table '([^']+)' is marked as crashed|Table '([^']+)' is crashed/i, title: m => `MariaDB table ${m[1] || m[2]} is marked as crashed`, severity: 'critical', fp: m => `database:crashed:${m[1] || m[2]}` },
    { re: /\[ERROR\] .*(?:Disk full|Got error 28|No space left on device)/i, title: () => 'MariaDB cannot write: disk full', severity: 'critical' },
    { re: /\[ERROR\] .*(?:Out of memory|Cannot allocate memory)/i, title: () => 'MariaDB ran out of memory', severity: 'critical' },
    { re: /InnoDB: .*(?:Operating system error number 5|Error number 5 means 'Input\/output error')/i, title: () => 'MariaDB hit a disk I/O error', severity: 'critical' },
];

function classifyMariadb(line) {
    const text = String(line || '');
    for (const rule of MARIADB_RULES) {
        const m = rule.re.exec(text);
        if (m) {
            const title = rule.title(m);
            return {
                severity: rule.severity, category: 'database', source: 'mariadb',
                title, message: text.slice(0, 2000),
                fingerprint: rule.fp ? rule.fp(m) : `database:${title}`,
            };
        }
    }
    return null;
}

/** Route one `journalctl -o json` entry to the right classifier. */
function classifyJournalEntry(entry) {
    if (!entry || typeof entry !== 'object') return null;
    const message = Array.isArray(entry.MESSAGE) ? '' : String(entry.MESSAGE || '');
    let event = null;
    if (entry.COREDUMP_EXE || entry.COREDUMP_COMM || entry.SYSLOG_IDENTIFIER === 'systemd-coredump') {
        event = classifyCoredump(entry);
    } else if (entry._TRANSPORT === 'kernel') {
        event = classifyKernel(message);
    } else if (String(entry._PID) === '1' || entry.SYSLOG_IDENTIFIER === 'systemd') {
        event = classifySystemd(message, entry.UNIT);
    }
    if (event && entry.__REALTIME_TIMESTAMP) {
        event.at = Math.floor(Number(entry.__REALTIME_TIMESTAMP) / 1000);
    }
    return event;
}

module.exports = {
    classifyKernel,
    classifySystemd,
    classifyCoredump,
    classifyMariadb,
    classifyJournalEntry,
    WATCHED_SERVICES,
};
