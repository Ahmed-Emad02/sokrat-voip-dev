'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseVoicemailTarget, listMessageRefs, findMessageFor, listNoMessageCalls, normalizeEntryType } = require('../lib/voicemail-calls');

const view = fs.readFileSync(path.join(__dirname, '../views/voicemails.ejs'), 'utf8');
const server = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');

function makeVmRoot(messages) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vmroot-'));
    messages.forEach(({ mailbox, folder = 'INBOX', name, callerchan, origtime, callerid = '"x" <1>', msgId }) => {
        const dir = path.join(root, mailbox, folder);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, name + '.txt'), [
            '[message]', `callerchan=${callerchan || ''}`, `callerid=${callerid}`,
            `origtime=${origtime}`, `msg_id=${msgId || origtime + '-0'}`, 'duration=5'
        ].join('\n'));
    });
    fs.mkdirSync(path.join(root, 'tmp-only', 'tmp'), { recursive: true });
    return root;
}

test('parses mailbox and reason from VoiceMail() lastdata', () => {
    assert.deepEqual(parseVoicemailTarget('150@default,b'), { mailbox: '150', context: 'default', reason: 'busy' });
    assert.deepEqual(parseVoicemailTarget('102@default,u'), { mailbox: '102', context: 'default', reason: 'unavailable' });
    assert.deepEqual(parseVoicemailTarget('150&151@default'), { mailbox: '150', context: 'default', reason: null });
    assert.equal(parseVoicemailTarget('150@other,u').context, 'other');
    assert.equal(parseVoicemailTarget(''), null);
    assert.equal(parseVoicemailTarget('bad value!'), null);
});

test('matches a message by caller channel inside the call window', () => {
    const refs = [{ mailbox: '150', origtime: 1796130111, callerchan: 'SIP/151-00000007', callerid: '151 <151>' }];
    const call = { mailbox: '150', startS: 1796130104, duration: 15, channel: 'SIP/151-00000007', src: '151' };
    assert.ok(findMessageFor(call, refs));
    assert.equal(findMessageFor({ ...call, channel: 'SIP/151-00000009' }, refs), null, 'other channel');
    assert.equal(findMessageFor({ ...call, mailbox: '102' }, refs), null, 'other mailbox');
    assert.equal(findMessageFor({ ...call, startS: call.startS - 3600 }, refs), null, 'channel name reused hours earlier');
    const noChan = [{ mailbox: '150', origtime: 1796130111, callerchan: '', callerid: '151 <151>' }];
    assert.ok(findMessageFor(call, noChan), 'falls back to caller number when callerchan is missing');
});

test('message refs cover every folder, not only INBOX', () => {
    const root = makeVmRoot([
        { mailbox: '150', name: 'msg0000', callerchan: 'A', origtime: 10 },
        { mailbox: '150', folder: 'Old', name: 'msg0000', callerchan: 'B', origtime: 20 }
    ]);
    const refs = listMessageRefs(root);
    assert.deepEqual(refs.map(r => r.callerchan).sort(), ['A', 'B']);
});

function fakePool(cdrRows, stored = []) {
    const matches = new Map(stored.map(id => [id, true]));
    return {
        inserted: [],
        async query(sql, params) {
            if (/CREATE TABLE/.test(sql)) return [[]];
            if (/FROM `asteriskcdrdb`.`cdr`/.test(sql)) return [cdrRows];
            if (/SELECT uniqueid FROM/.test(sql)) return [params[0].filter(id => matches.has(id)).map(uniqueid => ({ uniqueid }))];
            if (/INSERT IGNORE/.test(sql)) { params[0].forEach(r => { matches.set(r[0], true); this.inserted.push(r); }); return [{}]; }
            throw new Error('unexpected sql ' + sql);
        }
    };
}

const cdr = (uniqueid, startS, channel, lastdata, extra = {}) => ({
    uniqueid, start_s: startS, channel, lastdata, src: '0225964411', clid: '"dongle0" <0225964411>',
    duration: 10, billsec: 7, ...extra
});

test('lists calls without a message and remembers matched ones', async () => {
    const root = makeVmRoot([{ mailbox: '150', name: 'msg0001', callerchan: 'Dongle/dongle0-01', origtime: 1000 }]);
    const pool = fakePool([
        cdr('1.1', 995, 'Dongle/dongle0-01', '150@default,u'),
        cdr('1.2', 5000, 'Dongle/dongle0-03', '150@default,b'),
        cdr('1.2', 5000, 'Dongle/dongle0-03', '150@default,b', { duration: 3 }),
        cdr('1.3', 6000, 'SIP/x-1', '150@other,u')
    ]);
    const list = await listNoMessageCalls(pool, { vmRoot: root, sinceDate: '2026-01-01' });
    assert.equal(list.length, 1, 'one call without a message, duplicate segments merged, other contexts ignored');
    assert.equal(list[0].uniqueid, '1.2');
    assert.equal(list[0].kind, 'no_message');
    assert.equal(list[0].reason, 'busy');
    assert.equal(list[0].callerid, 'dongle0 <0225964411>');
    assert.equal(list[0].origtime, 5000 * 1000);
    assert.deepEqual(pool.inserted.map(r => r[0]), ['1.1'], 'match recorded');

    // The message is deleted later: the stored match keeps the call classified.
    fs.rmSync(path.join(root, '150'), { recursive: true });
    const again = await listNoMessageCalls(pool, { vmRoot: root, sinceDate: '2026-01-01' });
    assert.deepEqual(again.map(e => e.uniqueid), ['1.2']);
});

test('entry type accepts only known values', () => {
    assert.equal(normalizeEntryType('all'), 'all');
    assert.equal(normalizeEntryType('no_message'), 'no_message');
    assert.equal(normalizeEntryType('x'), null);
    assert.equal(normalizeEntryType(undefined), null);
});

test('voicemail tab, API and export use the combined entries', () => {
    assert.match(server, /app\.get\('\/voicemails'[\s\S]{0,200}normalizeEntryType\(req\.query\.type\) \|\| 'all'/);
    assert.match(server, /app\.get\('\/api\/voicemails'[\s\S]{0,300}normalizeEntryType\(req\.query\.type\) \|\| 'message'/);
    assert.match(server, /app\.get\('\/vm-export'[\s\S]{0,200}normalizeEntryType\(req\.query\.type\) \|\| 'all'/);
    assert.match(view, /<select id="vmEntryType" name="type"/);
    assert.match(view, /msg\.kind === 'no_message'/);
    assert.match(view, /أغلق المتصل قبل صوت التنبيه/);
});

test('voicemail time filters: whole-day defaults, inclusive end minute, new search on page 1', () => {
    assert.match(view, /flatpickr\("input\[name='startDate'\]", vmPickerOptions\(0, 0\)\)/);
    assert.match(view, /flatpickr\("input\[name='endDate'\]", vmPickerOptions\(23, 59\)\)/);
    assert.match(view, /dateFormat: "Y-m-d\\\\TH:i"/, 'picker format matches the value the page renders');
    assert.match(view, /<input type="hidden" name="page" value="1">/);
    assert.doesNotMatch(view, /name="page" value="<%= filters\.page %>"/);
    assert.equal((server.match(/const endMs = moment\(endDate\)\.endOf\('minute'\)\.valueOf\(\);/g) || []).length, 3);
    assert.doesNotMatch(server, /const endMs = moment\(endDate\)\.valueOf\(\);/);
});
