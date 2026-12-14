'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');

const rules = require('../lib/health/rules');
const store = require('../lib/health/store');
const probes = require('../lib/health/probes');
const { createHealthLogRouter } = require('../routes/health-log');

const ROOT = path.join(__dirname, '..');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sokrat-health-'));

/* ---------------- kernel rules (real log lines) ---------------- */

const KERNEL_SAMPLES = [
    ['mce: [Hardware Error]: Machine check events logged', 'critical', 'cpu'],
    ['EDAC MC0: 1 CE memory read error on CPU_SrcID#0_Ha#0_Chan#1_DIMM#0', 'warning', 'memory'],
    ['EDAC MC0: 1 UE memory read error on CPU_SrcID#0_Ha#0_Chan#1_DIMM#0', 'critical', 'memory'],
    ['blk_update_request: I/O error, dev sda, sector 123456 op 0x0:(READ) flags 0x0 phys_seg 1 prio class 0', 'critical', 'disk', 'Disk I/O error on sda'],
    ['print_req_error: critical medium error, dev sdb, sector 9988', 'critical', 'disk', 'Disk I/O error on sdb'],
    ['Buffer I/O error on dev sda1, logical block 0, async page read', 'critical', 'disk', 'Disk I/O error on sda1'],
    ['ata1.00: exception Emask 0x0 SAct 0x0 SErr 0x0 action 0x6 frozen', 'warning', 'disk', 'SATA link problem on ata1'],
    ['ata2: hard resetting link', 'warning', 'disk'],
    ['nvme nvme0: I/O 12 QID 3 timeout, aborting', 'critical', 'disk', 'NVMe controller problem on nvme0'],
    ['EXT4-fs error (device dm-0): ext4_find_entry:1455: inode #2: comm systemd: reading directory lblock 0', 'critical', 'filesystem', 'Filesystem error on dm-0'],
    ['EXT4-fs (dm-0): Remounting filesystem read-only', 'critical', 'filesystem', 'Filesystem switched to read-only'],
    ['XFS (dm-0): Corruption detected. Unmount and run xfs_repair', 'critical', 'filesystem', 'Filesystem error on dm-0'],
    ['Kernel panic - not syncing: Fatal exception', 'critical', 'kernel'],
    ['BUG: unable to handle kernel NULL pointer dereference at 0000000000000008', 'critical', 'kernel'],
    ['watchdog: BUG: soft lockup - CPU#2 stuck for 23s! [kworker/2:1:123]', 'critical', 'kernel', 'CPU lockup / stall detected'],
    ['INFO: task jbd2/dm-0-8:512 blocked for more than 120 seconds.', 'warning', 'kernel'],
    ['Out of memory: Killed process 2394 (asterisk) total-vm:2345kB, anon-rss:100kB', 'critical', 'memory', 'Out of memory: kernel killed asterisk'],
    ['Out of memory: Killed process 777 (chrome) total-vm:2345kB', 'warning', 'memory'],
    ['asterisk[2394]: segfault at 10 ip 00007f sp 00007ffd error 4 in libc-2.28.so[7f+1b]', 'critical', 'crash', 'asterisk crashed (segfault)'],
    ['traps: python3[4411] general protection fault ip:7f sp:7ffc error:0 in libpython', 'critical', 'crash'],
    ['CPU3: Core temperature above threshold, cpu clock throttled (total events = 1)', 'warning', 'temperature'],
    ['thermal thermal_zone0: critical temperature reached (105 C), shutting down', 'critical', 'temperature'],
    ['usb 1-1.2: USB disconnect, device number 7', 'warning', 'usb', 'USB device disconnected from port 1-1.2'],
    ['usb 1-1.3: device descriptor read/64, error -71', 'warning', 'usb'],
    ['usb 2-1: over-current condition on port 1', 'critical', 'usb'],
    ['e1000e 0000:00:19.0 eno1: NIC Link is Down', 'warning', 'network', 'Network link down on eno1'],
    ['NETDEV WATCHDOG: eno1 (e1000e): transmit queue 0 timed out', 'critical', 'network'],
    ['pcieport 0000:00:1c.0: AER: Uncorrected (Non-Fatal) error received: 0000:01:00.0', 'critical', 'pcie'],
];

test('kernel rules classify real hardware and crash lines', () => {
    for (const [line, severity, category, title] of KERNEL_SAMPLES) {
        const event = rules.classifyKernel(line);
        assert.ok(event, `no event for: ${line}`);
        assert.equal(event.severity, severity, line);
        assert.equal(event.category, category, line);
        if (title) assert.equal(event.title, title, line);
    }
});

test('ordinary kernel chatter is not logged', () => {
    for (const line of [
        'usb 1-1.2: new high-speed USB device number 8 using ehci-pci',
        'e1000e 0000:00:19.0 eno1: NIC Link is Up 1000 Mbps Full Duplex',
        'EXT4-fs (dm-0): mounted filesystem with ordered data mode',
        'audit: type=1130 audit(1797182443.195:9): pid=1 uid=0',
        'IPv6: ADDRCONF(NETDEV_CHANGE): eno1: link becomes ready',
    ]) {
        assert.equal(rules.classifyKernel(line), null, line);
    }
});

/* ---------------- systemd / coredump / mariadb ---------------- */

test('systemd: signal deaths are crashes, normal stops and one-shot noise are not', () => {
    const seg = rules.classifySystemd('asterisk.service: Main process exited, code=killed, status=11/SEGV');
    assert.equal(seg.severity, 'critical');
    assert.equal(seg.category, 'crash');
    assert.equal(seg.title, 'asterisk crashed (signal SEGV)');
    assert.equal(rules.classifySystemd('mariadb.service: Main process exited, code=dumped, status=6/ABRT').title, 'mariadb crashed (signal ABRT)');
    assert.equal(rules.classifySystemd('sokrat-voip.service: Main process exited, code=killed, status=15/TERM'), null);
    assert.equal(rules.classifySystemd('sokrat-voip.service: Main process exited, code=exited, status=0/SUCCESS'), null);
    const exit = rules.classifySystemd('sokrat-voip.service: Main process exited, code=exited, status=1/FAILURE');
    assert.equal(exit.severity, 'warning');
    assert.equal(exit.unit, 'sokrat-voip');
    assert.equal(rules.classifySystemd('some-random.service: Main process exited, code=exited, status=1/FAILURE'), null);
    const limit = rules.classifySystemd("asterisk.service: Failed with result 'start-limit-hit'.");
    assert.equal(limit.severity, 'critical');
    assert.match(limit.title, /gave up restarting/);
    assert.equal(rules.classifySystemd("sokrat-asterisk-logrotate.service: Failed with result 'exit-code'."), null);
});

test('coredump entries become crash events', () => {
    const event = rules.classifyJournalEntry({
        SYSLOG_IDENTIFIER: 'systemd-coredump', COREDUMP_EXE: '/usr/sbin/asterisk', COREDUMP_COMM: 'asterisk',
        COREDUMP_SIGNAL_NAME: 'SIGSEGV', COREDUMP_PID: '2394', COREDUMP_UNIT: 'asterisk.service',
        MESSAGE: 'Process 2394 (asterisk) of user 0 dumped core.\n\nStack trace of thread 2394:\n#0 0x7f abort',
        __REALTIME_TIMESTAMP: '1797182443195000',
    });
    assert.equal(event.severity, 'critical');
    assert.equal(event.title, 'asterisk crashed with a core dump (SIGSEGV) in asterisk.service');
    assert.equal(event.at, 1797182443195);
    assert.match(event.details, /Stack trace/);
});

test('journal entries are routed by transport', () => {
    assert.equal(rules.classifyJournalEntry({ _TRANSPORT: 'kernel', MESSAGE: 'ata2: hard resetting link' }).category, 'disk');
    assert.equal(rules.classifyJournalEntry({ _PID: '1', MESSAGE: 'asterisk.service: Main process exited, code=killed, status=6/ABRT' }).category, 'crash');
    // A user-space program printing a kernel-looking line is not a kernel event.
    assert.equal(rules.classifyJournalEntry({ _TRANSPORT: 'stdout', MESSAGE: 'Kernel panic - not syncing' }), null);
});

test('MariaDB error log lines', () => {
    assert.equal(rules.classifyMariadb('201214 10:43:20 [ERROR] mysqld got signal 11 ;').title, 'MariaDB crashed (signal 11)');
    assert.equal(rules.classifyMariadb("2026-12-14 10:43:20 0 [ERROR] mysqld: Table './asterisk/cdr' is marked as crashed and should be repaired").severity, 'critical');
    assert.equal(rules.classifyMariadb('2026-12-14 10:43:20 0 [ERROR] InnoDB: Database page corruption on disk or a failed file read').category, 'database');
    assert.equal(rules.classifyMariadb('2026-12-14 10:43:20 0 [Note] /usr/libexec/mysqld: Normal shutdown'), null);
});

/* ---------------- store ---------------- */

test('store writes one file per day, merges repeats and reads newest first', () => {
    const dir = tmp();
    let clock = Date.parse('2026-12-14T10:00:00Z');
    const s = store.createStore({ logDir: dir, now: () => clock, dedupeWindowMs: 60000 });
    assert.ok(s.record({ severity: 'warning', category: 'usb', title: 'USB device disconnected from port 1-1', fingerprint: 'usb:1-1' }));
    for (let i = 0; i < 5; i += 1) {
        clock += 1000;
        assert.equal(s.record({ severity: 'warning', category: 'usb', title: 'USB device disconnected from port 1-1', fingerprint: 'usb:1-1' }), null);
    }
    clock += 61000;
    s.flush();
    const events = store.readEvents({ logDir: dir, fromMs: 0, toMs: clock });
    assert.equal(events.length, 2);
    assert.equal(events[0].count, 5);
    assert.equal(events[0].repeat, true);
    assert.match(events[0].message, /Repeated 5 more times/);
    assert.equal(fs.readdirSync(dir).length, 1);
});

test('store keeps backfilled events at their real time and survives a torn last line', () => {
    const dir = tmp();
    const s = store.createStore({ logDir: dir });
    const at = Date.parse('2026-12-10T08:00:00Z');
    s.record({ severity: 'critical', category: 'disk', title: 'Disk I/O error on sda', at });
    const file = path.join(dir, `${store.dayKey(at)}.jsonl`);
    fs.appendFileSync(file, '{"id":"half-writ'); // power cut mid-write
    const events = store.readEvents({ logDir: dir, fromMs: 0, toMs: Date.now() });
    assert.equal(events.length, 1);
    assert.equal(events[0].ts, at);
});

test('severity/category filters, pruning and acknowledgements', () => {
    const dir = tmp();
    const stateDir = tmp();
    const s = store.createStore({ logDir: dir });
    const old = Date.now() - 100 * 86400000;
    s.record({ severity: 'info', category: 'power', title: 'old', at: old });
    const a = s.record({ severity: 'critical', category: 'disk', title: 'a' });
    s.record({ severity: 'warning', category: 'usb', title: 'b' });
    assert.equal(store.readEvents({ logDir: dir, severity: 'critical' }).length, 1);
    assert.equal(store.readEvents({ logDir: dir, category: 'usb' }).length, 1);
    assert.equal(store.pruneOld({ logDir: dir, retentionDays: 90 }), 1);
    assert.equal(store.readEvents({ logDir: dir, fromMs: 0 }).length, 2);
    store.acknowledge([a.id, '../etc/passwd'], { stateDir, user: 'root' });
    const acks = store.readAcks(stateDir);
    assert.ok(acks[a.id]);
    assert.equal(Object.keys(acks).length, 1);
});

/* ---------------- probes ---------------- */

test('boot check tells a clean reboot from a power cut', () => {
    const unclean = probes.checkBoot({ bootId: 'old', lastHeartbeat: Date.parse('2026-12-14T09:00:00Z') }, { bootId: 'new', uptimeSeconds: 60 });
    assert.equal(unclean[0].severity, 'critical');
    assert.match(unclean[0].title, /power loss/);
    assert.match(unclean[0].message, /2026-12-14 09:00:00 UTC/);
    const clean = probes.checkBoot({ bootId: 'old', cleanShutdownAt: Date.now() - 120000 }, { bootId: 'new', uptimeSeconds: 60 });
    assert.equal(clean[0].severity, 'info');
    assert.deepEqual(probes.checkBoot({ bootId: 'same' }, { bootId: 'same' }), []);
    assert.equal(probes.checkBoot({}, { bootId: 'first' })[0].fingerprint, 'logger:first-start');
});

test('pstore crash records are reported once and archived', () => {
    const pstore = tmp();
    const archive = tmp();
    fs.writeFileSync(path.join(pstore, 'dmesg-efi-1'), 'Oops: 0002 [#1] SMP\nKernel panic - not syncing');
    const events = probes.checkPstore({ pstoreDir: pstore, archiveDir: archive });
    assert.equal(events.length, 1);
    assert.equal(events[0].severity, 'critical');
    assert.equal(fs.readdirSync(pstore).length, 0);
    assert.equal(fs.readdirSync(archive).length, 1);
    assert.equal(probes.checkPstore({ pstoreDir: pstore, archiveDir: archive }).length, 0);
});

test('SMART: failing health, growing bad sectors, NVMe wear and heat', () => {
    const report = {
        model_name: 'WDC WD10EZEX',
        smart_status: { passed: false },
        ata_smart_attributes: { table: [
            { id: 5, name: 'Reallocated_Sector_Ct', raw: { value: 8 } },
            { id: 197, name: 'Current_Pending_Sector', raw: { value: 0 } },
        ] },
        temperature: { current: 63 },
    };
    const first = probes.evaluateSmart('/dev/sda', report, undefined);
    const titles = first.events.map(e => e.title);
    assert.ok(titles.some(t => /failed its SMART health check/.test(t)));
    assert.ok(titles.some(t => /8 reallocated sectors/.test(t)));
    assert.ok(titles.some(t => /is hot: 63°C/.test(t)));
    // Same counters next time: nothing new about sectors.
    const again = probes.evaluateSmart('/dev/sda', { ...report, smart_status: { passed: true }, temperature: {} }, first.next);
    assert.equal(again.events.length, 0);
    const grown = probes.evaluateSmart('/dev/sda', { ata_smart_attributes: { table: [{ id: 5, name: 'Reallocated_Sector_Ct', raw: { value: 12 } }] } }, first.next);
    assert.match(grown.events[0].message, /grew from 8 to 12/);
    const nvme = probes.evaluateSmart('/dev/nvme0', { nvme_smart_health_information_log: { media_errors: 2, critical_warning: 4, percentage_used: 95 } }, {});
    assert.equal(nvme.events.length, 3);
});

test('temperature thresholds use hardware limits when present', () => {
    const events = probes.evaluateTemperatures([
        { id: 'coretemp/Core 0', value: 97, crit: 100, max: 84 },
        { id: 'coretemp/Core 1', value: 86, crit: 100, max: 84 },
        { id: 'acpitz/thermal_zone0', value: 45, crit: null, max: null },
        { id: 'nct/odd', value: 82, crit: null, max: null },
    ]);
    assert.deepEqual(events.map(e => [e.title, e.severity]), [
        ['coretemp/Core 0 at 97°C', 'critical'],
        ['coretemp/Core 1 at 86°C', 'warning'],
        ['nct/odd at 82°C', 'warning'],
    ]);
    const root = tmp();
    fs.mkdirSync(path.join(root, 'hwmon0'));
    fs.writeFileSync(path.join(root, 'hwmon0', 'name'), 'coretemp');
    fs.writeFileSync(path.join(root, 'hwmon0', 'temp1_input'), '91000');
    fs.writeFileSync(path.join(root, 'hwmon0', 'temp1_label'), 'Package id 0');
    fs.writeFileSync(path.join(root, 'hwmon0', 'temp1_crit'), '100000');
    const sensors = probes.listTemperatures({ hwmonRoot: root, thermalRoot: path.join(root, 'none') });
    assert.deepEqual(sensors, [{ id: 'coretemp/Package id 0', value: 91, crit: 100, max: null }]);
});

test('Asterisk restart and hang detection', () => {
    assert.equal(probes.parseAsteriskUptime('System uptime: 325152\nLast reload: 1200'), 325152);
    let r = probes.evaluateAsterisk({}, { uptime: 500, unitActive: true });
    assert.equal(r.events.length, 0);
    r = probes.evaluateAsterisk(r.next, { uptime: 12, unitActive: true });
    assert.equal(r.events[0].title, 'Asterisk restarted');
    let s = r.next;
    for (let i = 0; i < 3; i += 1) {
        r = probes.evaluateAsterisk(s, { uptime: null, unitActive: true });
        s = r.next;
        assert.equal(r.events.length, i === 2 ? 1 : 0);
    }
    assert.match(r.events[0].title, /not responding/);
    r = probes.evaluateAsterisk(s, { uptime: 200, unitActive: true });
    assert.equal(r.events[0].title, 'Asterisk is responding again');
    // A stopped Asterisk is reported by systemd, not as a hang.
    s = {};
    for (let i = 0; i < 4; i += 1) { r = probes.evaluateAsterisk(s, { uptime: null, unitActive: false }); s = r.next; }
    assert.equal(r.events.length, 0);
});

test('clock jumps and read-only / full filesystems', () => {
    assert.deepEqual(probes.evaluateClockJump({ wall: 0, mono: 0 }, { wall: 30000, mono: 30000 }), []);
    assert.match(probes.evaluateClockJump({ wall: 0, mono: 0 }, { wall: 3630000, mono: 30000 })[0].title, /forward by 3600s/);
    const mounts = [
        '/dev/mapper/rl-root / xfs ro,relatime 0 0',
        '/dev/sda1 /boot xfs rw,relatime 0 0',
        'tmpfs /run tmpfs rw 0 0',
    ].join('\n');
    const statfs = p => (p === '/boot'
        ? { blocks: 100, bsize: 4096, bavail: 1, files: 100, ffree: 50 }
        : { blocks: 100, bsize: 4096, bavail: 50, files: 100, ffree: 50 });
    const events = probes.checkFilesystems({ mountsText: mounts, statfs });
    assert.deepEqual(events.map(e => e.title), ['/ is mounted read-only', '/boot is 99% full']);
});

/* ---------------- dashboard API ---------------- */

function serve(router) {
    const app = express();
    app.use('/api/health-log', router);
    return new Promise(resolve => {
        const server = app.listen(0, '127.0.0.1', () => resolve(server));
    });
}

function request(server, method, url, body) {
    return new Promise((resolve, reject) => {
        const { port } = server.address();
        const req = http.request({ host: '127.0.0.1', port, method, path: url, headers: body ? { 'Content-Type': 'application/json' } : {} }, (res) => {
            let data = '';
            res.on('data', d => { data += d; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
        });
        req.on('error', reject);
        if (body) req.write(JSON.stringify(body));
        req.end();
    });
}

test('API lists, summarises, acknowledges and exports events', async () => {
    const logDir = tmp();
    const stateDir = tmp();
    fs.writeFileSync(path.join(stateDir, 'state.json'), JSON.stringify({ lastHeartbeat: Date.now() }));
    const s = store.createStore({ logDir });
    const crit = s.record({ severity: 'critical', category: 'disk', title: 'Disk I/O error on sda', message: 'a "quoted" line' });
    s.record({ severity: 'warning', category: 'usb', title: 'USB device disconnected from port 1-1' });
    const server = await serve(createHealthLogRouter({ logDir, stateDir }));
    try {
        let res = await request(server, 'GET', '/api/health-log/summary');
        let data = JSON.parse(res.body);
        assert.deepEqual(data.unacked, { critical: 1, warning: 1, info: 0 });
        assert.equal(data.logger.running, true);

        res = await request(server, 'GET', '/api/health-log/events?days=7&severity=critical');
        data = JSON.parse(res.body);
        assert.equal(data.events.length, 1);
        assert.equal(data.events[0].acked, false);

        res = await request(server, 'POST', '/api/health-log/ack', { ids: [crit.id] });
        assert.equal(JSON.parse(res.body).success, true);
        data = JSON.parse((await request(server, 'GET', '/api/health-log/events?unacked=1')).body);
        assert.deepEqual(data.events.map(e => e.category), ['usb']);
        data = JSON.parse((await request(server, 'GET', '/api/health-log/summary')).body);
        assert.equal(data.unacked.critical, 0);

        res = await request(server, 'GET', '/api/health-log/export.csv?days=1');
        assert.match(res.headers['content-type'], /text\/csv/);
        assert.match(res.body, /"a ""quoted"" line"/);

        res = await request(server, 'POST', '/api/health-log/ack', {});
        assert.equal(res.status, 400);
    } finally {
        server.close();
    }
});

test('API reports a stopped logger', async () => {
    const stateDir = tmp();
    fs.writeFileSync(path.join(stateDir, 'state.json'), JSON.stringify({ lastHeartbeat: Date.now() - 10 * 60000 }));
    const server = await serve(createHealthLogRouter({ logDir: tmp(), stateDir }));
    try {
        const data = JSON.parse((await request(server, 'GET', '/api/health-log/summary')).body);
        assert.equal(data.logger.running, false);
        assert.equal(data.logger.installed, true);
    } finally {
        server.close();
    }
});

/* ---------------- wiring ---------------- */

test('logger is observe-only and wired into the app, installers and SysMon', () => {
    const daemon = fs.readFileSync(path.join(ROOT, 'scripts/health-logger.js'), 'utf8');
    assert.doesNotMatch(daemon, /systemctl['"],\s*\[\s*['"](restart|start|stop|reload)/, 'the logger must never restart services');
    assert.doesNotMatch(daemon, /telegram|nodemailer|sendmail/i, 'the logger sends no notifications');
    const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    assert.match(server, /app\.use\('\/api\/health-log', requireAuth, requireTabPermission\('storage'\)/);
    for (const file of ['install.sh', 'installer-bundle/install-sokrat.sh', 'scripts/safe-upgrade.sh']) {
        assert.match(fs.readFileSync(path.join(ROOT, file), 'utf8'), /scripts\/install-health-logger\.sh/, file);
    }
    assert.match(fs.readFileSync(path.join(ROOT, 'uninstall.sh'), 'utf8'), /disable --now sokrat-healthlog/);
    const unit = fs.readFileSync(path.join(ROOT, 'scripts/systemd/sokrat-healthlog.service'), 'utf8');
    assert.match(unit, /ExecStart=\/usr\/bin\/node scripts\/health-logger\.js/);
    assert.match(fs.readFileSync(path.join(ROOT, 'scripts/systemd/journald/sokrat-persistent.conf'), 'utf8'), /Storage=persistent/);
    const view = fs.readFileSync(path.join(ROOT, 'views/storage.ejs'), 'utf8');
    assert.match(view, /id="panel-health"/);
    assert.match(view, /\/js\/views\/health-log\.js/);
    assert.match(fs.readFileSync(path.join(ROOT, 'views/sidebar.ejs'), 'utf8'), /id="sidebarHealthDot"/);
    const client = fs.readFileSync(path.join(ROOT, 'public/js/views/health-log.js'), 'utf8');
    assert.doesNotMatch(client, /innerHTML/, 'log text must never be inserted as HTML');
});
