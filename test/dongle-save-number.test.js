'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

function route(signature) {
    const start = source.indexOf(signature);
    assert.ok(start >= 0, `missing ${signature}`);
    const next = source.indexOf('\napp.', start + signature.length);
    return source.slice(start, next < 0 ? undefined : next);
}

test('saving a SIM number restarts only that dongle, never the whole driver', () => {
    const body = route("app.post('/api/gsm-dongles/save-number'");
    assert.doesNotMatch(body, /module (un)?load chan_dongle/, 'a number save must not take every dongle offline');
    assert.match(body, /dongle restart gracefully \$\{targetDongle\}/, 'restart the one dongle once it is idle');
});

test('saving a SIM number never writes to a guessed dongle', () => {
    const body = route("app.post('/api/gsm-dongles/save-number'");
    assert.doesNotMatch(body, /\|\|\s*'dongle0'/, 'an IMSI-only save must not fall back to dongle0');
    assert.match(body, /const targetDongle = dId \|\| liveDongleId;/);
    assert.match(body, /const cmdSteps = targetDongle \? \[/, 'no AT write when the SIM is not in a live dongle');
});
