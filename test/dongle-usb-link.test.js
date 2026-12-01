'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { usbLinkForPort, usbLinkWarning, annotateUsbLinkWarnings } = require('../lib/dongle-usb-link');

// sham3a, 2026-12-01: hub 2-1.3 (1a40:0201) re-enumerated at full speed
// behind the 480M root hub, dragging seven USB 2.0 modems down to 12M.
function fakeSys(t, { hubSpeed = '12', modemSpeed = '12' } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'usb-link-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const sys = path.join(root, 'sys');
    const devices = [
        ['usb2', '480', '2.00', '1d6b', '0002'],
        ['usb2/2-1', '480', '2.00', '8087', '0024'],
        ['usb2/2-1/2-1.3', hubSpeed, '2.00', '1a40', '0201'],
        ['usb2/2-1/2-1.3/2-1.3.4', hubSpeed, '2.00', '1a40', '0201'],
        ['usb2/2-1/2-1.3/2-1.3.4/2-1.3.4.4', modemSpeed, '2.00', '12d1', '1001']
    ];
    const base = path.join(sys, 'devices', 'pci0000:00', '0000:00:1d.0');
    for (const [rel, speed, version, vendor, product] of devices) {
        const dir = path.join(base, rel);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'speed'), `${speed}\n`);
        fs.writeFileSync(path.join(dir, 'version'), ` ${version}\n`);
        fs.writeFileSync(path.join(dir, 'idVendor'), `${vendor}\n`);
        fs.writeFileSync(path.join(dir, 'idProduct'), `${product}\n`);
    }
    const iface = path.join(base, 'usb2/2-1/2-1.3/2-1.3.4/2-1.3.4.4/2-1.3.4.4:1.2');
    fs.mkdirSync(path.join(iface, 'ttyUSB20'), { recursive: true });
    fs.mkdirSync(path.join(sys, 'class', 'tty', 'ttyUSB20'), { recursive: true });
    fs.symlinkSync(path.join(iface, 'ttyUSB20'), path.join(sys, 'class', 'tty', 'ttyUSB20', 'device'));
    const dev = path.join(root, 'dev');
    fs.mkdirSync(path.join(dev, 'serial', 'by-path'), { recursive: true });
    fs.writeFileSync(path.join(dev, 'ttyUSB20'), '');
    const port = path.join(dev, 'serial', 'by-path', 'pci-0000:00:1d.0-usb-0:1.3.4.4:1.2-port0');
    fs.symlinkSync('../../ttyUSB20', port);
    return { sysRoot: sys, port };
}

test('a hub stuck at full speed is reported as the bottleneck of the modem behind it', t => {
    const { sysRoot, port } = fakeSys(t);
    const link = usbLinkForPort(port, { sysRoot });
    assert.equal(link.tty, 'ttyUSB20');
    assert.equal(link.device.busPath, '2-1.3.4.4');
    assert.equal(link.device.speedMbps, 12);
    assert.equal(link.degraded, true);
    assert.equal(link.bottleneck.busPath, '2-1.3', 'the highest hub that fell back, not the modem');
    const warning = usbLinkWarning(link);
    assert.match(warning.messageEn, /12 Mbit\/s \(USB 1\.1\) instead of 480/);
    assert.match(warning.messageEn, /USB hub 2-1\.3 fell back/);
    assert.ok(warning.messageAr.length > 0);
});

test('a healthy high-speed link produces no warning', t => {
    const { sysRoot, port } = fakeSys(t, { hubSpeed: '480', modemSpeed: '480' });
    const link = usbLinkForPort(port, { sysRoot });
    assert.equal(link.degraded, false);
    assert.equal(usbLinkWarning(link), null);
});

test('a USB 1.1-only device at 12M is not mistaken for a degraded link', () => {
    assert.equal(usbLinkWarning({ degraded: false, device: { speedMbps: 12, usbVersion: 1.1, busPath: '1-1' } }), null);
});

test('missing ports and sysfs resolve to no link instead of throwing', t => {
    const { sysRoot } = fakeSys(t);
    assert.equal(usbLinkForPort('/dev/serial/by-path/does-not-exist', { sysRoot }), null);
    assert.equal(usbLinkForPort('', { sysRoot }), null);
});

test('annotation attaches and clears the warning per configured slot, never on remote rows', t => {
    const { sysRoot, port } = fakeSys(t);
    const sections = new Map([['dongle0', { data: port, audio: port }], ['dongle1', { data: '/nope', audio: '/nope' }]]);
    const devices = [{ ID: 'dongle0', State: 'Free' }, { ID: 'dongle1', State: 'Free', usbLinkWarning: { stale: true } }, { ID: 'dongle0', isRemote: true }];
    annotateUsbLinkWarnings(devices, sections, { sysRoot });
    assert.equal(devices[0].usbLinkWarning.bottleneck, '2-1.3');
    assert.equal(devices[1].usbLinkWarning, undefined, 'a slot that is no longer degraded loses its warning');
    assert.equal(devices[2].usbLinkWarning, undefined, 'remote rows keep what their own server reported');
});

test('the warning is root-only and rendered with the other dongle warnings', () => {
    const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    const strip = server.slice(server.indexOf('function stripDongleWarnings'), server.indexOf('function stripDongleWarnings') + 400);
    assert.match(strip, /delete copy\.usbLinkWarning/, 'non-root users must not receive it');
    assert.match(server, /cachedEnrichedDevices = await annotateDongleWarnings\(/);
    const view = fs.readFileSync(path.join(__dirname, '..', 'views', 'gsm-dongles.ejs'), 'utf8');
    const render = view.slice(view.indexOf('function renderDongleWarnings'), view.indexOf('function renderDongleGainControls'));
    assert.match(render, /if \(!isRootUser\) return '';/);
    assert.match(render, /dev\.usbLinkWarning/);
});
