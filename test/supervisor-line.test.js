'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSupervisorLines, isSupervisorLine, listLines, cleanName, ABANDONED_AFTER_MS, MAX_LINES } = require('../lib/supervisor-line');

const OTHERS = '; BEGIN WEBRTC EXTENSION 160\n[160]\ntype = endpoint\n; END WEBRTC EXTENSION 160\n';

function setup({ content = OTHERS, contacts = '', loads = true } = {}) {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sup-')), 'pjsip_custom.conf');
    fs.writeFileSync(file, content);
    const state = { time: 1_800_000_000_000, contacts, commands: [] };
    const lines = createSupervisorLines({
        file,
        asteriskBin: 'asterisk',
        wait: 0,
        now: () => state.time,
        execFileAsync: async (_bin, [, command]) => {
            state.commands.push(command);
            if (command.startsWith('pjsip show auth')) return { stdout: loads ? ' password : x' : 'Unable to find' };
            if (command === 'pjsip show contacts') return { stdout: state.contacts };
            return { stdout: '' };
        }
    });
    return { lines, state, read: () => fs.readFileSync(file, 'utf8') };
}

test('a line has a random password, only feature codes, and disappears without a trace', async () => {
    const { lines, state, read } = setup();
    const a = await lines.create({ displayName: 'Mona' });
    const b = await lines.create({ displayName: 'منى' });
    assert.ok(isSupervisorLine(a.extension) && a.created && a.extension !== b.extension);

    const passwords = Array.from(read().matchAll(/^password = (.+)$/gm), (m) => m[1]);
    assert.equal(new Set(passwords).size, 2);
    passwords.forEach((p) => assert.match(p, /^[0-9a-f]{36}$/));
    assert.equal(read().match(/^context = from-internal-custom$/gm).length, 2);
    assert.doesNotMatch(read(), /^context = from-internal$/m);
    assert.match(read(), new RegExp(`callerid = منى <${b.extension}>`));

    assert.equal(await lines.remove(a.extension), true);
    assert.equal(lines.has(a.extension), false);
    assert.equal(lines.has(b.extension), true);
    await lines.remove(b.extension);
    assert.equal(read().trim(), OTHERS.trim());
    assert.equal(state.commands.filter((c) => c === 'pjsip reload').length, 4);
});

test('it never touches a real extension', async () => {
    const { lines, read } = setup();
    assert.equal(await lines.remove('160'), false);
    assert.equal(read(), OTHERS);
    assert.equal(isSupervisorLine('160'), false);
    assert.equal(isSupervisorLine('9800'), false);
});

test('asking again keeps the same line, unless it is gone', async () => {
    const { lines } = setup();
    const first = await lines.create({});
    assert.deepEqual(await lines.create({ extension: first.extension }), { extension: first.extension, created: false });
    await lines.remove(first.extension);
    assert.equal((await lines.create({ extension: first.extension })).created, true);
});

test('abandoned lines are removed, lines in use stay', async () => {
    const { lines, state } = setup();
    const used = await lines.create({});
    const left = await lines.create({});
    state.contacts = `  Contact:  ${used.extension}/sip:abc@1.2.3.4  Avail`;
    assert.deepEqual(await lines.removeAbandoned(), []);
    state.time += ABANDONED_AFTER_MS + 1;
    assert.deepEqual(await lines.removeAbandoned(), [left.extension]);
    assert.equal(lines.has(used.extension), true);
});

test('requests at the same time each get their own line, up to a limit', async () => {
    const { lines, read } = setup();
    const made = await Promise.all(Array.from({ length: 8 }, () => lines.create({})));
    assert.equal(new Set(made.map((l) => l.extension)).size, 8);
    assert.equal(listLines(read()).length, 8);
    for (let i = 8; i < MAX_LINES; i += 1) await lines.create({});
    await assert.rejects(lines.create({}), { statusCode: 429 });
});

test('a line the PBX does not load is taken back', async () => {
    const { lines, read } = setup({ loads: false });
    await assert.rejects(lines.create({}), /did not load/);
    assert.equal(read().trim(), OTHERS.trim());
});

test('a name cannot add settings to the config file', () => {
    assert.equal(cleanName('Mona\ncontext = from-internal; [x] <1>'), 'Mona context from-internal x 1');
});
