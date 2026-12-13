'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { createDndWatcher, dndListFromMap } = require('../lib/dnd-watcher');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function fakeExec(outputs) {
    let i = 0;
    return async () => {
        const out = outputs[Math.min(i, outputs.length - 1)];
        i += 1;
        if (out instanceof Error) throw out;
        return out;
    };
}

test('dndListFromMap keeps only enabled extensions, sorted', () => {
    assert.deepEqual(dndListFromMap({ 150: true, 101: true, 102: false }), ['101', '150']);
    assert.deepEqual(dndListFromMap(null), []);
});

test('watcher broadcasts only when the DND set changes', async () => {
    const sent = [];
    const watcher = createDndWatcher({
        asteriskBin: 'asterisk',
        broadcast: (list) => sent.push(list),
        execFileAsync: fakeExec([
            '/DND/150                                          : YES   \n1 results found.\n',
            '/DND/150                                          : YES   \n1 results found.\n',
            '/DND/150 : YES\n/DND/101 : YES\n2 results found.\n',
            '0 results found.\n',
        ]),
    });
    await watcher.refresh();
    await watcher.refresh();
    assert.deepEqual(sent, [['150']]);
    await watcher.refresh();
    assert.deepEqual(watcher.snapshot(), ['101', '150']);
    await watcher.refresh();
    assert.deepEqual(sent, [['150'], ['101', '150'], []]);
});

test('a CLI failure keeps the last known DND state', async () => {
    const sent = [];
    const watcher = createDndWatcher({
        asteriskBin: 'asterisk',
        broadcast: (list) => sent.push(list),
        execFileAsync: fakeExec(['/DND/150 : YES\n', new Error('unable to connect')]),
    });
    await watcher.refresh();
    await watcher.refresh();
    assert.deepEqual(watcher.snapshot(), ['150']);
    assert.equal(sent.length, 1);
});

test('accepts execFile results shaped as { stdout }', async () => {
    const watcher = createDndWatcher({
        asteriskBin: 'asterisk',
        broadcast: () => {},
        execFileAsync: async () => ({ stdout: '/DND/120 : YES\n' }),
    });
    assert.deepEqual(await watcher.refresh(), ['120']);
});

test('live panel cards carry a DND tag driven by the dndStatus socket event', () => {
    const view = read('views/operator.ejs');
    assert.match(view, /class="dnd-tag [^"]*"\s+data-dnd-ext="<%= emp\.extension %>"/);
    assert.match(view, /socket\.on\('dndStatus'/);
    assert.match(view, /dndExtensions\.includes\(String\(emp\.extension\)\)/);
    const server = read('server.js');
    assert.match(server, /socket\.emit\('dndStatus', dndWatcher\.snapshot\(\)\)/);
    assert.match(server, /dndExtensions: dndWatcher \? dndWatcher\.snapshot\(\) : \[\]/);
    assert.match(read('public/css/views/operator.css'), /#switchboardGrid \.dnd-tag \{/);
});
