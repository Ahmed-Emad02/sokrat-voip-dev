'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    MAX_GRPLIST_CHARS, formatMembers, memberCount, validateMembers
} = require('../lib/ring-group-members');

const range = (count, from) => Array.from({ length: count }, (_, index) => String(from + index));

test('every accepted separator normalises to the stored single-dash form', () => {
    assert.equal(formatMembers('101, 102;103\n104'), '101-102-103-104');
    assert.equal(formatMembers('101--102'), '101-102');
    assert.equal(formatMembers(' 101 - 102 '), '101-102');
});

test('the canvas array form and the stored string agree', () => {
    assert.equal(formatMembers(['101', '102', '103']), '101-102-103');
    assert.equal(formatMembers(['101', '102', '103']), formatMembers('101-102-103'));
});

test('duplicates collapse without reordering', () => {
    assert.equal(formatMembers('101-102-101-103'), '101-102-103');
    assert.equal(memberCount('101-102-101'), 2);
});

test('an empty group stays valid', () => {
    const result = validateMembers('');
    assert.equal(result.ok, true);
    assert.equal(result.formatted, '');
    assert.equal(result.count, 0);
    assert.equal(validateMembers(undefined).ok, true);
});

test('a group past the old FreePBX 255-character cap is accepted', () => {
    // 65 three-digit extensions: 259 characters, which VARCHAR(255) refused.
    const result = validateMembers(range(65, 101));
    assert.equal(result.ok, true);
    assert.equal(result.count, 65);
    assert.equal(result.formatted.length, 259);
});

test('the widened column width is the boundary', () => {
    // 4-digit extensions: n*5-1 characters.
    const exact = range(205, 1000);
    const fits = validateMembers(exact);
    assert.equal(fits.formatted.length, MAX_GRPLIST_CHARS);
    assert.equal(fits.ok, true);

    const over = validateMembers(range(206, 1000));
    assert.equal(over.formatted.length, MAX_GRPLIST_CHARS + 5);
    assert.equal(over.ok, false);
    assert.match(over.error, /too long/);
    assert.match(over.error, new RegExp(String(MAX_GRPLIST_CHARS)));
    assert.match(over.error, /206 extensions/);
});
