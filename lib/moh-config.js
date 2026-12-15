const fs = require('fs');

const EXT_MOH_INCLUDE_FILE = '/etc/asterisk/extensions_sokrat_ext_moh.conf';
const EXT_MOH_OVERRIDE_FILE = '/etc/asterisk/extensions_override_issabelpbx.conf';
const EXT_MOH_BEGIN_MARKER = '; BEGIN SOKRAT PER-EXTENSION MUSIC ON HOLD / RINGING INCLUDE';
const EXT_MOH_END_MARKER = '; END SOKRAT PER-EXTENSION MUSIC ON HOLD / RINGING INCLUDE';

const VALID_MOH_NAME_RE = /^[A-Za-z0-9_-]+$/;
const NUMERIC_EXT_RE = /^\d+$/;

function normalizeMohClass(value, categories = ['default', 'none'], { allowRing = false, fallback = 'default' } = {}) {
    const raw = value === undefined || value === null ? '' : String(value).trim();
    if (!raw) return fallback;
    if (allowRing && raw === 'Ring') return 'Ring';
    if (!VALID_MOH_NAME_RE.test(raw)) return null;
    const catNames = Array.isArray(categories)
        ? categories.map(c => (typeof c === 'string' ? c : (c && c.name ? String(c.name) : ''))).filter(Boolean)
        : ['default', 'none'];
    if (!catNames.includes(raw)) return null;
    return raw;
}

function buildExtensionMohDialplan(extensions = [], ringGroups = []) {
    const seenExts = new Set();
    const normalizedExts = [];
    for (const row of (Array.isArray(extensions) ? extensions : [])) {
        const ext = String(row && row.extension !== undefined ? row.extension : '').trim();
        if (!NUMERIC_EXT_RE.test(ext) || seenExts.has(ext)) continue;
        seenExts.add(ext);
        const rawMoh = String(row && row.mohclass !== undefined && row.mohclass !== null ? row.mohclass : '').trim();
        const moh = (rawMoh && rawMoh !== 'Ring' && VALID_MOH_NAME_RE.test(rawMoh)) ? rawMoh : 'Ring';
        normalizedExts.push({ ext, moh });
    }

    const activeCount = normalizedExts.filter(e => e.moh !== 'Ring').length;
    const lines = [
        '; Managed by Sokrat VoIP. Do not edit; regenerated when extension settings change.',
        '; Exact extension routes apply or reset per-extension MoH/ring options before Follow-Me / ext-local.'
    ];

    if (activeCount > 0) {
        const subLines = [
            '[sub-sokrat-ext-moh]',
            'exten => s,1,Set(SOKRAT_BASE_DIAL_OPTS=${GLOBAL(DIAL_OPTIONS)})',
            'same => n,GotoIf($["${ARG1}" = "" | "${ARG1}" = "Ring"]?use_ring)',
            'same => n,Set(SOKRAT_PREV_MOHCLASS=${IF($["${SOKRAT_EXT_MOH_APPLIED}" = "1"]?${SOKRAT_PREV_MOHCLASS}:${MOHCLASS})})',
            'same => n,Set(SOKRAT_PREV_CHAN_MOH=${IF($["${SOKRAT_EXT_MOH_APPLIED}" = "1"]?${SOKRAT_PREV_CHAN_MOH}:${CHANNEL(musicclass)})})',
            'same => n,Set(SOKRAT_EXT_MOH_APPLIED=1)',
            'same => n,Set(MOHCLASS=${ARG1})',
            'same => n,Set(CHANNEL(musicclass)=${ARG1})',
            'same => n,Set(DIAL_OPTIONS=${REPLACE(SOKRAT_BASE_DIAL_OPTS,r)}m(${ARG1}))',
            'same => n,Return()',
            'same => n(use_ring),GotoIf($["${SOKRAT_EXT_MOH_APPLIED}" != "1"]?done)',
            'same => n,Set(DIAL_OPTIONS=${SOKRAT_BASE_DIAL_OPTS})',
            'same => n,Set(MOHCLASS=${SOKRAT_PREV_MOHCLASS})',
            'same => n,Set(CHANNEL(musicclass)=${IF($["${SOKRAT_PREV_CHAN_MOH}" != ""]?${SOKRAT_PREV_CHAN_MOH}:default)})',
            'same => n,Set(SOKRAT_EXT_MOH_APPLIED=0)',
            'same => n(done),Return()'
        ];

        const internalLines = [];
        const didLines = [];
        for (const { ext, moh } of normalizedExts) {
            const target = `$["\${DIALPLAN_EXISTS(ext-findmefollow,${ext},1)}" = "1"]?ext-findmefollow,${ext},1:ext-local,${ext},1`;
            internalLines.push(`exten => ${ext},1,Gosub(sub-sokrat-ext-moh,s,1(${moh}))`);
            internalLines.push(`same => n,GotoIf(${target})`);

            didLines.push(`exten => ${ext},1,Gosub(sub-sokrat-ext-moh,s,1(${moh}))`);
            didLines.push(`same => n,GotoIf(${target})`);
        }

        const seenRgs = new Set();
        for (const row of (Array.isArray(ringGroups) ? ringGroups : [])) {
            const grpnum = String(row && typeof row === 'object' ? (row.grpnum ?? '') : (row ?? '')).trim();
            if (!NUMERIC_EXT_RE.test(grpnum) || seenExts.has(grpnum) || seenRgs.has(grpnum)) continue;
            seenRgs.add(grpnum);
            internalLines.push(`exten => ${grpnum},1,Gosub(sub-sokrat-ext-moh,s,1(Ring))`);
            internalLines.push(`same => n,Goto(ext-group,${grpnum},1)`);
        }

        lines.push(...subLines, '[from-internal-custom]', ...internalLines, '[from-did-direct]', ...didLines);
    }

    return {
        content: lines.join('\n') + '\n',
        activeCount
    };
}

function ensureExtensionMohInclude(overrideFile = EXT_MOH_OVERRIDE_FILE, includeFilename = 'extensions_sokrat_ext_moh.conf') {
    if (!fs.existsSync(overrideFile)) {
        return { changed: false, missing: true };
    }
    const existing = fs.readFileSync(overrideFile, 'utf8');
    const escapedName = includeFilename.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const includeRe = new RegExp(`^\\s*#include\\s+["']?${escapedName}["']?\\s*$`, 'm');
    if (includeRe.test(existing)) {
        return { changed: false, missing: false };
    }
    const block = `${EXT_MOH_BEGIN_MARKER}\n#include ${includeFilename}\n${EXT_MOH_END_MARKER}\n`;
    const next = `${existing.replace(/\s*$/, '')}\n\n${block}`;
    const tmp = `${overrideFile}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, next, 'utf8');
    try { fs.chmodSync(tmp, 0o644); } catch (_) {}
    fs.renameSync(tmp, overrideFile);
    return { changed: true, missing: false };
}

module.exports = {
    EXT_MOH_INCLUDE_FILE,
    EXT_MOH_OVERRIDE_FILE,
    EXT_MOH_BEGIN_MARKER,
    EXT_MOH_END_MARKER,
    normalizeMohClass,
    buildExtensionMohDialplan,
    ensureExtensionMohInclude
};
