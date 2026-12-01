'use strict';

/*
 * Detect a modem whose USB link negotiated below high speed.
 *
 * Huawei modems are USB 2.0 devices. When a hub (or the modem) fails the
 * high-speed handshake -- a marginal cable, a power dip, a flaky hub -- it
 * falls back to 12 Mbit/s full speed and every modem behind it shares that
 * link. Calls then sound choppy and AT replies arrive late (CCWA/CHUP
 * timeouts), while chan_dongle itself reports nothing unusual.
 *
 * Read-only: everything comes from sysfs.
 */

const fs = require('fs');
const path = require('path');

const HIGH_SPEED_MBPS = 480;

function readAttr(dir, name) {
    try {
        return fs.readFileSync(path.join(dir, name), 'utf8').trim();
    } catch (_) {
        return '';
    }
}

/** A USB device directory (not an interface like 2-1.3:1.2) has speed + idVendor. */
function isUsbDevice(dir) {
    return !path.basename(dir).includes(':') && readAttr(dir, 'speed') !== '' && readAttr(dir, 'idVendor') !== '';
}

function deviceInfo(dir) {
    const speed = Number(readAttr(dir, 'speed'));
    const version = Number.parseFloat(readAttr(dir, 'version'));
    return {
        busPath: path.basename(dir),
        speedMbps: Number.isFinite(speed) ? speed : null,
        usbVersion: Number.isFinite(version) ? version : null,
        vendor: readAttr(dir, 'idVendor'),
        product: readAttr(dir, 'idProduct'),
        name: readAttr(dir, 'product')
    };
}

/** USB 2.0+ capable but running slower than high speed. */
function isDegraded(info) {
    return Boolean(info) && info.speedMbps !== null && info.speedMbps < HIGH_SPEED_MBPS &&
        info.usbVersion !== null && info.usbVersion >= 2;
}

/**
 * Resolve a serial port (e.g. /dev/serial/by-path/...-port0 or /dev/ttyUSB20)
 * to its USB device and the chain of hubs above it.
 */
function usbLinkForPort(port, { sysRoot = '/sys', devRoot = '/dev' } = {}) {
    const value = String(port || '').trim();
    if (!value) return null;
    let ttyName;
    try {
        ttyName = path.basename(fs.realpathSync(value));
    } catch (_) {
        return null;
    }
    if (!/^tty[A-Za-z0-9]+$/.test(ttyName)) return null;
    let dir;
    try {
        dir = fs.realpathSync(path.join(sysRoot, 'class', 'tty', ttyName, 'device'));
    } catch (_) {
        return null;
    }
    // Walk up from the tty's interface to the USB device, then its hubs.
    const chain = [];
    const stop = path.resolve(sysRoot);
    for (let current = dir; current && current !== stop && current !== path.dirname(current); current = path.dirname(current)) {
        if (isUsbDevice(current)) chain.push(deviceInfo(current));
    }
    if (chain.length === 0) return null;
    const device = chain[0];
    // The bottleneck is the highest device in the chain that fell back: a hub
    // stuck at full speed drags every modem behind it down with it.
    const slow = chain.filter(isDegraded);
    return {
        tty: ttyName,
        device,
        hubs: chain.slice(1),
        degraded: isDegraded(device),
        bottleneck: slow.length ? slow[slow.length - 1] : null
    };
}

function speedLabel(mbps) {
    if (mbps === 12) return '12 Mbit/s (USB 1.1)';
    if (mbps === 1.5) return '1.5 Mbit/s (USB 1.0)';
    return `${mbps} Mbit/s`;
}

/** Root-only warning payload, same shape as the other per-dongle warnings. */
function usbLinkWarning(link) {
    if (!link || !link.degraded) return null;
    const speed = speedLabel(link.device.speedMbps);
    const where = link.bottleneck && link.bottleneck.busPath !== link.device.busPath
        ? { en: `USB hub ${link.bottleneck.busPath} fell back to ${speedLabel(link.bottleneck.speedMbps)}, so every modem behind it shares that slow link.`,
            ar: `محور USB رقم ${link.bottleneck.busPath} يعمل بسرعة ${speedLabel(link.bottleneck.speedMbps)}، لذلك تتشارك كل المودمات خلفه هذا الرابط البطيء.` }
        : { en: `The modem itself (USB ${link.device.busPath}) negotiated the slow speed.`,
            ar: `المودم نفسه (USB ${link.device.busPath}) يعمل بالسرعة البطيئة.` };
    return {
        busPath: link.device.busPath,
        speedMbps: link.device.speedMbps,
        bottleneck: link.bottleneck ? link.bottleneck.busPath : link.device.busPath,
        messageEn: `USB data link is running at ${speed} instead of 480 Mbit/s: audio can be choppy and commands slow. ${where.en} Replug the hub with a good USB 2.0 cable and check its power supply.`,
        messageAr: `رابط بيانات USB يعمل بسرعة ${speed} بدلاً من 480 ميجابت/ث: قد يتقطع الصوت وتتأخر الأوامر. ${where.ar} أعد توصيل المحور بكابل USB 2.0 جيد وتحقق من مصدر الطاقة.`
    };
}

/**
 * Attach `usbLinkWarning` to devices whose configured data port is on a
 * degraded USB link. `sections` maps slot -> { data, audio }.
 */
function annotateUsbLinkWarnings(devices, sections, options = {}) {
    if (!Array.isArray(devices) || !sections) return devices;
    const resolve = options.resolve || (port => usbLinkForPort(port, options));
    for (const device of devices) {
        if (!device || typeof device !== 'object' || device.isRemote) continue;
        const slot = String(device.ID || '').toLowerCase();
        const section = typeof sections.get === 'function' ? sections.get(slot) : sections[slot];
        if (!section) continue;
        const link = resolve(section.data) || resolve(section.audio);
        const warning = usbLinkWarning(link);
        if (warning) device.usbLinkWarning = warning;
        else delete device.usbLinkWarning;
    }
    return devices;
}

module.exports = { HIGH_SPEED_MBPS, usbLinkForPort, usbLinkWarning, annotateUsbLinkWarnings, isDegraded };
