'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { answerOffset, normalizeMode, LEAD_IN_SECONDS } = require('../public/js/recording-answer-window');

const cdrView = fs.readFileSync(path.join(__dirname, '../views/cdr.ejs'), 'utf8');
const cdrCss = fs.readFileSync(path.join(__dirname, '../public/css/views/cdr.css'), 'utf8');

test('answer offset is file length minus billsec, minus the lead-in', () => {
    // Real calls on the dev PBX: file length (s), billsec.
    assert.equal(answerOffset(18.58, 11), Math.round((7.58 - LEAD_IN_SECONDS) * 100) / 100);
    assert.equal(answerOffset(43.58, 14), 29.08);
    assert.equal(answerOffset(190.32, 182), 7.82);
});

test('answer offset falls back to the full file when numbers do not fit', () => {
    assert.equal(answerOffset(20, 0), 0, 'unanswered');
    assert.equal(answerOffset(20, 40), 0, 'billsec longer than file (appended/parked)');
    assert.equal(answerOffset(7.2, 7), 0, 'answered immediately');
    assert.equal(answerOffset(NaN, 5), 0);
    assert.equal(answerOffset(Infinity, 5), 0);
    assert.equal(answerOffset(0, 5), 0);
    assert.equal(answerOffset(10, 'x'), 0);
});

test('billsec rounded up by up to a second still trims nothing', () => {
    assert.equal(answerOffset(10.4, 11), 0);
});

test('mode defaults to answer and accepts only known values', () => {
    assert.equal(normalizeMode(null), 'answer');
    assert.equal(normalizeMode('bogus'), 'answer');
    assert.equal(normalizeMode('full'), 'full');
    assert.equal(normalizeMode('answer'), 'answer');
});

test('call history renders the recording-start toggle and per-row billsec', () => {
    assert.match(cdrView, /id="cdrRecModeToggle"/);
    assert.match(cdrView, /data-rec-mode="answer"/);
    assert.match(cdrView, /data-rec-mode="full"/);
    assert.match(cdrView, /من الرد/);
    assert.match(cdrView, /data-billsec="<%= Number\(call\.billsec\) \|\| 0 %>"/);
    assert.match(cdrView, /data-player-ring/);
    assert.match(cdrView, /\/js\/recording-answer-window\.js/);
});

test('player seeks inside the answer window and reacts to mode changes', () => {
    assert.match(cdrView, /audio\.currentTime = windowStart\(\) \+/);
    assert.match(cdrView, /addEventListener\('cdr:recording-mode', applyRecMode\)/);
    assert.match(cdrView, /localStorage\.setItem\(RAW\.STORAGE_KEY, recMode\)/);
    assert.match(cdrCss, /\.rec-ring-shade/);
    assert.match(cdrCss, /\.rec-mode-toggle button\[aria-pressed="true"\]/);
});

test('call history player runs left-to-right in both languages', () => {
    assert.match(cdrView, /class="audio-player cdr-player <%= isRtl \? 'mr-auto' : 'ml-auto' %>" dir="ltr"/);
    assert.doesNotMatch(cdrView, /flex-row-reverse ml-auto/, 'RTL must not mirror the player controls');
    assert.match(cdrCss, /\.cdr-player \.media-slider \{[^}]*direction: ltr;/);
    assert.match(cdrCss, /\.rec-ring-shade \{[^}]*left: 0;/);
    assert.match(cdrView, /class="cdr-player-icon <%= call\.has_transcript \? 'has-transcript' : 'is-transcribe' %>"/);
    assert.match(cdrView, /btn\.classList\.add\("has-transcript"\)/);
});

test('answer marker is drawn from CDR duration before the audio loads', () => {
    assert.match(cdrView, /data-duration="<%= Number\(call\.duration\) \|\| 0 %>"/);
    assert.match(cdrView, /RAW\.answerOffset\(cdrDuration, billsec\)/);
    assert.match(cdrView, /addEventListener\('cdr:recording-mode', applyRecMode\);\n\s*applyRecMode\(\);/);
});
