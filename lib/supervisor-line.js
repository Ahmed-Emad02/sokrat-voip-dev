'use strict';

// A phone for a CRM supervisor who has no extension, made when they click
// Listen, Whisper, Barge, Take over or Intercom and deleted after the call
// (POST/DELETE /api/integrations/v1/supervisor-lines).
//
// It is only a PJSIP endpoint in pjsip_custom.conf between its own markers: no
// FreePBX user or device, so it shows in no extension list, has no voicemail
// and nothing dials it. The password is random. It sits in
// from-internal-custom, which holds the feature codes but no outbound routes,
// so it cannot call out through a trunk.

const crypto = require('crypto');
const fs = require('fs');
const { PJSIP_CUSTOM_CONF, buildWebrtcLineBlock } = require('./webrtc-dial');

const MAX_LINES = 30;
// Longer than any call setup; a line in use has a registered contact.
const ABANDONED_AFTER_MS = 10 * 60 * 1000;

// Reserved numbers: eight digits, longer than real extensions.
const isSupervisorLine = (ext) => /^9800\d{4}$/.test(String(ext || ''));

const BLOCK = /\n?; BEGIN SUPERVISOR LINE (\d+) (\d+)\r?\n[\s\S]*?; END SUPERVISOR LINE \1\r?\n?/g;

function listLines(content) {
    return Array.from(String(content || '').matchAll(BLOCK), (m) => ({ ext: m[1], createdAt: Number(m[2]) }));
}

function removeLines(content, exts) {
    const gone = new Set(exts.map(String));
    return String(content || '').replace(BLOCK, (block, ext) => (gone.has(ext) ? '\n' : block));
}

// Goes into a config file: one line, no characters with a meaning there.
function cleanName(name) {
    return String(name || '').replace(/[^\p{L}\p{M}\p{N} .'-]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
}

function buildLine({ ext, password, displayName, now }) {
    const body = buildWebrtcLineBlock({ ext, password, displayName })
        .replace(/^; (BEGIN|END) WEBRTC EXTENSION \d+\n/gm, '')
        .replace('context = from-internal\n', 'context = from-internal-custom\n')
        .replace('max_contacts = 10\nremove_existing = no\n', 'max_contacts = 1\nremove_existing = yes\n')
        .trim();
    return `\n; BEGIN SUPERVISOR LINE ${ext} ${now}\n${body}\n; END SUPERVISOR LINE ${ext}\n`;
}

function createSupervisorLines({ execFileAsync, asteriskBin, file = PJSIP_CUSTOM_CONF, now = Date.now, wait = 100 }) {
    const asterisk = async (command) => {
        const result = await execFileAsync(asteriskBin, ['-rx', command]);
        return String(typeof result === 'string' ? result : result.stdout || '');
    };
    const read = () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
    // Every change reads and writes without a pause between, so requests that
    // arrive together cannot undo each other.
    const write = (content) => fs.writeFileSync(file, `${content.trim()}\n`, 'utf8');
    const has = (ext) => isSupervisorLine(ext) && listLines(read()).some((line) => line.ext === String(ext));

    const isLoaded = async (ext) => (await asterisk(`pjsip show auth ${ext}-auth`)).includes('password');

    async function removeAbandoned() {
        const old = listLines(read()).filter((line) => now() - line.createdAt > ABANDONED_AFTER_MS);
        if (!old.length) return [];
        const contacts = await asterisk('pjsip show contacts');
        const gone = old.map((line) => line.ext).filter((ext) => !contacts.includes(`${ext}/`));
        if (gone.length) {
            write(removeLines(read(), gone));
            await asterisk('pjsip reload');
        }
        return gone;
    }

    async function create({ displayName, extension } = {}) {
        // The caller still has one: keep it if it is still here
        if (extension && has(extension)) return { extension: String(extension), created: false };

        await removeAbandoned();
        const lines = listLines(read());
        if (lines.length >= MAX_LINES) {
            throw Object.assign(new Error('Too many supervisor lines are in use.'), { statusCode: 429 });
        }
        const taken = new Set(lines.map((line) => line.ext));
        let ext;
        do { ext = `9800${crypto.randomInt(1000, 10000)}`; } while (taken.has(ext));

        const password = crypto.randomBytes(18).toString('hex');
        write(read().trim() + '\n' + buildLine({ ext, password, displayName: cleanName(displayName) || ext, now: now() }));
        await asterisk('pjsip reload');
        // The reload goes on after the command returns
        for (let i = 0; i < 40; i += 1) {
            if (await isLoaded(ext)) return { extension: ext, created: true };
            await new Promise((resolve) => setTimeout(resolve, wait));
            // Asterisk ignores a reload that arrives during another one
            if (i % 10 === 9) await asterisk('pjsip reload');
        }
        await remove(ext);
        throw new Error('The PBX did not load the new line in time.');
    }

    async function remove(ext) {
        if (!has(ext)) return false;
        write(removeLines(read(), [ext]));
        await asterisk('pjsip reload');
        return true;
    }

    return { create, remove, removeAbandoned, has };
}

module.exports = { createSupervisorLines, isSupervisorLine, listLines, removeLines, buildLine, cleanName, ABANDONED_AFTER_MS, MAX_LINES };
