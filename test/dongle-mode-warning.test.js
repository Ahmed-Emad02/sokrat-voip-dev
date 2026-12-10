'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const view = fs.readFileSync(path.join(__dirname, '..', 'views', 'gsm-dongles.ejs'), 'utf8');

function loadHelpers({ isRootUser = true } = {}) {
    const start = view.indexOf('// chan_dongle link mode/submode');
    const modeEnd = view.indexOf('function getDongleSignalView');
    const warnStart = view.indexOf('function renderDongleWarnings');
    const warnEnd = view.indexOf('function renderDongleGainControls');
    assert.ok(start > 0 && modeEnd > start && warnStart > 0 && warnEnd > warnStart);
    const ctx = {
        isRootUser,
        isRtl: false,
        escapeHtml: value => String(value).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)
    };
    vm.createContext(ctx);
    vm.runInContext(`${view.slice(start, modeEnd)}\n${view.slice(warnStart, warnEnd)}\nthis.getDongleModeView = getDongleModeView; this.renderDongleWarnings = renderDongleWarnings;`, ctx);
    return ctx;
}

test('mode and submode are shown as code and driver name', () => {
    const { getDongleModeView } = loadHelpers();
    const view5 = getDongleModeView({ Mode: '5', Submode: '4' });
    assert.equal(view5.modeText, '5 · WCDMA');
    assert.equal(view5.submodeText, '4 · WCDMA');
    assert.equal(getDongleModeView({ Mode: '3', Submode: '3' }).modeText, '3 · GSM/GPRS');
    assert.equal(getDongleModeView({ Mode: '9', Submode: '12' }).modeText, '9 · Unknown');
    const remote = getDongleModeView({ Mode: '-', Submode: '-' });
    assert.equal(remote.modeText, '-');
    assert.equal(remote.tooLow, false);
});

test('a mode above 3 warns that the signal is way too low', () => {
    const { renderDongleWarnings } = loadHelpers();
    for (const mode of ['0', '1', '2', '3']) {
        assert.equal(renderDongleWarnings({ State: 'Free', Mode: mode, Submode: '0' }, 'dongle0'), '', `mode ${mode} must not warn`);
    }
    for (const mode of ['4', '5', '6']) {
        const html = renderDongleWarnings({ State: 'Free', Mode: mode, Submode: '4' }, 'dongle0');
        assert.match(html, /signal is way too low/, `mode ${mode} must warn`);
        assert.match(html, new RegExp(`Mode ${mode} · `));
        assert.match(html, /runAtDiag\('dongle0', 'AT\^SYSCFG=13,1,3FFFFFFF,2,4'\)/, 'the warning offers a Lock 2G action');
    }
});

test('the low-signal warning skips modems that are not bound', () => {
    const { renderDongleWarnings } = loadHelpers();
    assert.equal(renderDongleWarnings({ State: 'Not connected', Mode: '5' }, 'dongle0'), '');
    assert.equal(renderDongleWarnings({ State: 'Free', Mode: '5', slotOnly: true }, 'dongle0'), '');
});

test('the cards render mode and submode fields', () => {
    assert.match(view, /data-dongle-field="mode"/);
    assert.match(view, /data-dongle-field="submode"/);
    assert.match(view, /Mode · Submode/);
});

test('the AT console defaults to 2G preferred', () => {
    assert.match(view, /executeAtDiag\('AT\^SYSCFG=2,1,3FFFFFFF,2,4'\)[^>]*>Auto 2G\/3G \(Default\)</);
    assert.doesNotMatch(view, /Auto 3G\/2G \(Default\)/);
});
