'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'dongle-adopt-present.js');
const CONFIG_HELPER = path.join(ROOT, 'scripts', 'dongle-config.sh');
const { run } = require(SCRIPT);

// Real character devices stand in for by-path tty links: the provisioning
// writer only accepts /dev paths and the adopter resolves them with realpath.
const DEV = { a: '/dev/null', b: '/dev/zero', c: '/dev/full', d: '/dev/random', e: '/dev/urandom', f: '/dev/tty' };

const HEADER = '[general]\ninterval=15\n\n[defaults]\ncontext=from-dongle-custom\ninitstate=start\n';

function workspace(sections) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dongle-adopt-'));
    const conf = path.join(dir, 'dongle.conf');
    fs.writeFileSync(conf, HEADER + sections);
    return { dir, conf };
}

function empty(...names) {
    return names.map(name => `\n[${name}]\ntxgain=3\nrxgain=3\nimei=\n`).join('');
}

const E173 = {
    imei: '352215044511010', imsi: '602040010993942', product: '12d1:1001', model: 'E173',
    ports: [{ port: DEV.a, baud: 115200 }, { port: DEV.c, baud: 115200 }],
    byInterface: { 0: DEV.a, 1: DEV.b, 2: DEV.c }
};
const E1506 = {
    imei: '868402004059530', imsi: '602019529273991', product: '12d1:1506', model: 'E173',
    ports: [{ port: DEV.d, baud: 115200 }, { port: DEV.f, baud: 115200 }],
    byInterface: { 0: DEV.d, 2: DEV.e, 3: DEV.f }
};

function runWith(ws, modems, extra = {}) {
    const probeJson = path.join(ws.dir, 'probe.json');
    fs.writeFileSync(probeJson, JSON.stringify(modems));
    return run({
        conf: ws.conf, rolesFile: path.join(ws.dir, 'missing-roles.json'), probeJson,
        runtimeSlots: '', dryRun: false, ...extra
    });
}

test('fresh install: both plugged-in modems fill the reserved empty slots by topology', () => {
    const ws = workspace(empty('dongle0', 'dongle1', 'dongle2', 'dongle3'));
    const result = runWith(ws, [E173, E1506]);
    assert.deepEqual(result.adopted.map(item => [item.slot, item.imei, item.audio, item.data]), [
        ['dongle0', E173.imei, DEV.b, DEV.c],
        ['dongle1', E1506.imei, DEV.e, DEV.f]
    ]);
    const text = fs.readFileSync(ws.conf, 'utf8');
    assert.match(text, /\[dongle1\]\ntxgain=3\nrxgain=3\nimei=868402004059530\naudio=\/dev\/urandom\ndata=\/dev\/tty\nimsi=602019529273991/);
    assert.match(text, /\[dongle2\]\ntxgain=3\nrxgain=3\nimei=\n/);
    assert.equal((text.match(/^\[dongle/gm) || []).length, 4, 'no slot is ever created');
});

test('a configured IMEI is never re-adopted and its section stays byte-identical', () => {
    const configured = `\n[dongle0]\nimei=${E173.imei}\naudio=/dev/ttyUSB9\ndata=/dev/ttyUSB8\n`;
    const ws = workspace(configured + empty('dongle1'));
    const before = fs.readFileSync(ws.conf, 'utf8');
    const result = runWith(ws, [E173]);
    assert.equal(result.adopted.length, 0);
    assert.match(result.skipped[0].reason, /already configured as dongle0/);
    assert.equal(fs.readFileSync(ws.conf, 'utf8'), before);
});

test('ambiguous hardware is skipped: unknown topology or a silent data interface', () => {
    const ws = workspace(empty('dongle0', 'dongle1'));
    const unknown = { ...E173, imei: '111111111111111', byInterface: { 0: DEV.a, 1: DEV.b, 2: DEV.c, 3: DEV.d } };
    const silent = { ...E1506, ports: [{ port: DEV.d, baud: 115200 }] };
    const result = runWith(ws, [unknown, silent]);
    assert.equal(result.adopted.length, 0);
    assert.match(result.skipped[0].reason, /no exact port-role topology/);
    assert.match(result.skipped[1].reason, /did not answer/);
});

test('disabled, runtime-held and missing slots are never filled', () => {
    const disabled = '\n[dongle0]\ninitstate=stop\nimei=\n';
    const ws = workspace(disabled + empty('dongle1'));
    const result = runWith(ws, [E173, E1506], { runtimeSlots: 'dongle1' });
    assert.equal(result.adopted.length, 0);
    assert.deepEqual(result.emptySlots, []);
    assert.ok(result.skipped.every(item => /no empty slot left/.test(item.reason)));
});

test('duplicate IMEI across USB devices and dry runs never write', () => {
    const ws = workspace(empty('dongle0', 'dongle1'));
    const before = fs.readFileSync(ws.conf, 'utf8');
    const dup = runWith(ws, [E173, { ...E1506, imei: E173.imei }]);
    assert.equal(dup.adopted.length, 0);
    const dry = runWith(ws, [E1506], { dryRun: true });
    assert.equal(dry.adopted.length, 1);
    assert.equal(fs.readFileSync(ws.conf, 'utf8'), before);
});

test('CLI prints ADOPTED/SUMMARY lines', () => {
    const ws = workspace(empty('dongle0'));
    const probeJson = path.join(ws.dir, 'probe.json');
    fs.writeFileSync(probeJson, JSON.stringify([E1506]));
    const out = execFileSync('node', [SCRIPT, '--conf', ws.conf, '--probe-json', probeJson,
        '--runtime-slots', '', '--roles-file', path.join(ws.dir, 'none.json')], { encoding: 'utf8' });
    assert.match(out, /^ADOPTED dongle0 868402004059530 \/dev\/urandom \/dev\/tty$/m);
    assert.match(out, /^SUMMARY \{/m);
});

test('adoption waits through the post-restart chan_dongle load and fails closed on timeout', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dongle-wait-'));
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    const fakeAsterisk = path.join(bin, 'asterisk');
    fs.writeFileSync(fakeAsterisk, [
        '#!/bin/bash',
        'count_file="$FAKE_AST_COUNT"',
        'n=0; [ -f "$count_file" ] && n=$(cat "$count_file")',
        'n=$((n+1)); printf "%s\\n" "$n" > "$count_file"',
        'if [ "$n" -ge 3 ]; then',
        '  echo "chan_dongle.so Huawei 3G Dongle Channel Driver 1 Running extended"',
        '  exit 0',
        'fi',
        'echo "No such command" >&2',
        'exit 1'
    ].join('\n') + '\n');
    fs.chmodSync(fakeAsterisk, 0o755);
    const count = path.join(dir, 'calls');
    const env = {
        ...process.env,
        PATH: bin + path.delimiter + process.env.PATH,
        FAKE_AST_COUNT: count,
        SOKRAT_DONGLE_ADOPT_READY_TIMEOUT: '5',
        SOKRAT_DONGLE_ADOPT_READY_POLL: '0.1'
    };
    const command = `. "${CONFIG_HELPER}"; dongle_config_wait_for_chan_dongle`;
    execFileSync('bash', ['-c', command], { env, stdio: 'pipe' });
    assert.ok(Number(fs.readFileSync(count, 'utf8')) >= 3, 'retried until Running');

    // A module that never becomes ready must not spin forever or report ready.
    fs.writeFileSync(fakeAsterisk, '#!/bin/bash\nexit 1\n');
    fs.chmodSync(fakeAsterisk, 0o755);
    assert.throws(() => execFileSync('bash', ['-c', command], {
        env: { ...env, SOKRAT_DONGLE_ADOPT_READY_TIMEOUT: '1' },
        stdio: 'pipe'
    }));
});

test('a module that loaded but reports Not Running is never treated as ready', () => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'dongle-notrun-'));
    fs.writeFileSync(path.join(bin, 'asterisk'), '#!/bin/bash\n'
        + 'echo "Module                         Description                              Use Count  Status      Support Level"\n'
        + 'echo "chan_dongle.so                 Huawei 3G Dongle Channel Driver          0          Not Running          extended"\n', { mode: 0o755 });
    const env = { ...process.env, PATH: bin + path.delimiter + process.env.PATH,
        SOKRAT_DONGLE_ADOPT_READY_TIMEOUT: '1', SOKRAT_DONGLE_ADOPT_READY_POLL: '0.2' };
    assert.throws(() => execFileSync('bash', ['-c', `. "${CONFIG_HELPER}"; dongle_config_wait_for_chan_dongle`], { env, stdio: 'pipe' }));
});

test('adoption skips at once when no modem is plugged in or chan_dongle is not installed', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dongle-none-'));
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'asterisk'), '#!/bin/bash\nexit 1\n', { mode: 0o755 });
    const usb = path.join(dir, 'usb');
    fs.mkdirSync(path.join(usb, '1-1'), { recursive: true });
    fs.writeFileSync(path.join(usb, '1-1', 'idVendor'), '8087\n');
    const target = path.join(dir, 'dongle.conf');
    fs.writeFileSync(target, '');
    const so = path.join(dir, 'chan_dongle.so');
    fs.writeFileSync(so, '');
    const env = { ...process.env, PATH: bin + path.delimiter + process.env.PATH,
        SOKRAT_SYSFS_USB: usb, SOKRAT_CHAN_DONGLE_SO: so, SOKRAT_DONGLE_ADOPT_READY_TIMEOUT: '30' };
    const adopt = `. "${CONFIG_HELPER}"; dongle_config_adopt_present "${target}"`;
    let started = Date.now();
    let out = execFileSync('bash', ['-c', adopt], { env, encoding: 'utf8' });
    assert.match(out, /skipped: no GSM modem plugged in/);
    assert.ok(Date.now() - started < 5000, 'no readiness wait without a modem');

    fs.writeFileSync(path.join(usb, '1-1', 'idVendor'), '12d1\n');
    started = Date.now();
    out = execFileSync('bash', ['-c', adopt], { env: { ...env, SOKRAT_CHAN_DONGLE_SO: path.join(dir, 'missing.so') }, encoding: 'utf8' });
    assert.match(out, /skipped: chan_dongle is not installed/);
    assert.ok(Date.now() - started < 5000, 'no readiness wait without chan_dongle');

    out = execFileSync('bash', ['-c', adopt], { env: { ...env, SOKRAT_DONGLE_ADOPT_READY_TIMEOUT: '1', SOKRAT_DONGLE_ADOPT_READY_POLL: '0.2' }, encoding: 'utf8' });
    assert.match(out, /did not become ready within 1s/);
});

test('all three deployment scripts run the adoption step through the shared helper', () => {
    for (const file of ['install.sh', 'installer-bundle/install-sokrat.sh', 'scripts/safe-upgrade.sh']) {
        const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
        assert.match(text, /^dongle_config_adopt_present \/etc\/asterisk\/dongle\.conf$/m, file);
    }
    const helper = fs.readFileSync(path.join(ROOT, 'scripts/dongle-config.sh'), 'utf8');
    assert.match(helper, /core show channels count/, 'adoption is skipped while calls are up');
    assert.match(helper, /SOKRAT_DONGLE_ADOPT_ON_INSTALL/);
});

test('all three deployment scripts enforce NTP and a UTC hardware clock', () => {
    for (const file of ['install.sh', 'installer-bundle/install-sokrat.sh', 'scripts/safe-upgrade.sh']) {
        const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
        assert.match(text, /time-sync\.sh/, file);
        assert.match(text, /^\s+sokrat_time_sync_configure$/m, file);
    }
    const helper = fs.readFileSync(path.join(ROOT, 'scripts/time-sync.sh'), 'utf8');
    assert.match(helper, /systemctl enable chronyd/);
    assert.match(helper, /timedatectl set-ntp true/);
    assert.match(helper, /timedatectl set-local-rtc 0(?! --adjust-system-clock)/,
        'RTC is rewritten from the (synced) system clock, never re-read');
});

test('install-time adopter reuses a slot whose stick was swapped out', () => {
    // dongle0 keeps an identity that is not on the bus and pins that no longer
    // exist; dongle1 is an untouched reservation. The plugged-in modem must take
    // the stale slot instead of being skipped for "no empty slot".
    const configured = `\n[dongle0]\ntxgain=4\nrxgain=2\nimei=359945031447504\naudio=/dev/ttyUSB9\ndata=/dev/ttyUSB8\n`;
    const ws = workspace(configured + empty('dongle1'));
    const result = runWith(ws, [E173]);
    assert.deepEqual(result.adopted.map(item => [item.slot, item.imei, item.reclaimed]), [
        ['dongle0', E173.imei, true]
    ]);
    const text = fs.readFileSync(ws.conf, 'utf8');
    assert.match(text, /\[dongle0\]\ntxgain=4\nrxgain=2\nimei=352215044511010\n/, 'slot keeps its gain settings');
    assert.match(text, /\[dongle1\]\ntxgain=3\nrxgain=3\nimei=\n/, 'the reservation is left for the next modem');
    assert.equal((text.match(/^\[dongle/gm) || []).length, 2, 'no slot is ever created');
});

test('chan_dongle states are read from the State column, not Group', () => {
    const { parseDeviceStates } = require(SCRIPT);
    const output = [
        'ID           Group State      RSSI Mode Submode Provider Name  Model      Firmware          IMEI             IMSI             Number        ',
        'dongle1      0     Free       18   0    0       EGY MobiNiL    E173       11.126.83.00.00   352215044511010  602040010993942  +01229769056  ',
        'dongle2      0     Not connec 0    0    0                                                                                               ',
        'dongle3      1     Outgoing   15   5    4       vodafone       K3765      11.126.03.10.37   354747049432170  602023416323666  Unknown       '
    ].join('\n');
    assert.deepEqual([...parseDeviceStates(output)], [
        ['dongle1', 'Free'], ['dongle2', 'Not connec'], ['dongle3', 'Outgoing']
    ]);
    assert.equal(parseDeviceStates('').size, 0);
});

test('a reclaimed slot goes to the modem on its own USB device, not the first one probed', () => {
    // dongle1 holds a stale IMEI but its pins still sit on E173's USB device;
    // a new stick (E1506) is probed first. E173 must be corrected in place and
    // the new stick must take the empty reservation, so no SIM changes slot.
    const byPath = {
        [DEV.a]: '/dev/serial/by-path/pci-0000:00:14.0-usb-0:1:1.0-port0',
        [DEV.b]: '/dev/serial/by-path/pci-0000:00:14.0-usb-0:1:1.1-port0',
        [DEV.c]: '/dev/serial/by-path/pci-0000:00:14.0-usb-0:1:1.2-port0',
        [DEV.d]: '/dev/serial/by-path/pci-0000:00:14.0-usb-0:2:1.0-port0',
        [DEV.e]: '/dev/serial/by-path/pci-0000:00:14.0-usb-0:2:1.2-port0',
        [DEV.f]: '/dev/serial/by-path/pci-0000:00:14.0-usb-0:2:1.3-port0'
    };
    const configured = `\n[dongle1]\ntxgain=5\nrxgain=1\nimei=354232040532377\naudio=${DEV.b}\ndata=${DEV.c}\n`;
    const ws = workspace(configured + empty('dongle2'));
    const result = runWith(ws, [E1506, E173], { linkOf: port => byPath[String(port || '').trim()] || null });
    assert.deepEqual(result.reclaimable, ['dongle1'], 'blank reservations are not "reclaimed"');
    assert.deepEqual(result.adopted.map(item => [item.slot, item.imei, item.reclaimed]).sort(), [
        ['dongle1', E173.imei, true],
        ['dongle2', E1506.imei, false]
    ]);
    const text = fs.readFileSync(ws.conf, 'utf8');
    assert.match(text, /\[dongle1\]\ntxgain=5\nrxgain=1\nimei=352215044511010\n/, 'the stick keeps its slot and gains');
});

test('reclaiming a slot drops the previous stick imsi and baud', () => {
    // Same slot, new stick: identity and transport of the old one must not leak
    // into the new modem's section (the driver would open it at the wrong speed).
    const configured = `\n[dongle0]\ntxgain=4\nimei=359945031447504\nimsi=602040010993942\nbaud=57600\naudio=/dev/ttyUSB9\ndata=/dev/ttyUSB8\n`;
    const ws = workspace(configured);
    const withoutIdentity = { ...E173, imsi: '' };
    const result = runWith(ws, [withoutIdentity]);
    assert.deepEqual(result.adopted.map(item => [item.slot, item.reclaimed]), [['dongle0', true]]);
    const text = fs.readFileSync(ws.conf, 'utf8');
    assert.match(text, /\[dongle0\]\ntxgain=4\nimei=352215044511010\n/, 'gain kept, IMEI replaced');
    assert.doesNotMatch(text, /imsi=/, 'stale IMSI removed');
    assert.doesNotMatch(text, /baud=/, 'stale baud removed');
});
