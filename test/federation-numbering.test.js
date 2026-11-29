'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    parseExtensionRange,
    rangeToDialPatterns,
    validateExtensionRange,
    remoteDialAlias
} = require('../lib/federation-numbering');
const { generateDialplanConfig } = require('../lib/federation-engine');

// Expand an Asterisk pattern list over every number of `digits` length.
function coveredNumbers(patterns, digits) {
    const regexes = patterns.map(p => {
        if (!p.startsWith('_')) return new RegExp(`^${p}$`);
        const body = p.slice(1)
            .replace(/X/g, '[0-9]')
            .replace(/Z/g, '[1-9]')
            .replace(/N/g, '[2-9]');
        return new RegExp(`^${body}$`);
    });
    const hits = [];
    for (let n = 10 ** (digits - 1); n < 10 ** digits; n++) {
        const s = String(n);
        if (regexes.some(r => r.test(s))) hits.push(n);
    }
    return hits;
}

test('Numbering: range patterns cover exactly the configured block', () => {
    const cases = [['2000', '2999'], ['2050', '2149'], ['1234', '1876'], ['300', '300'], ['105', '397']];
    for (const [start, end] of cases) {
        const { range } = parseExtensionRange(start, end);
        const covered = coveredNumbers(rangeToDialPatterns(range), range.digits);
        assert.equal(covered[0], Number(start), `${start}-${end} starts at ${start}`);
        assert.equal(covered[covered.length - 1], Number(end), `${start}-${end} ends at ${end}`);
        assert.equal(covered.length, Number(end) - Number(start) + 1, `${start}-${end} has no gaps or extras`);
    }
    assert.deepEqual(rangeToDialPatterns(parseExtensionRange('2000', '2999').range), ['_2XXX']);
});

test('Numbering: ranges reject egress prefixes, mixed lengths and short codes', () => {
    assert.match(parseExtensionRange('9000', '9999').error, /cannot start with 0 or 9/);
    assert.match(parseExtensionRange('0100', '0199').error, /cannot start with 0 or 9/);
    assert.match(parseExtensionRange('100', '1999').error, /same length/);
    assert.match(parseExtensionRange('10', '19').error, /3-6 digit/);
    assert.match(parseExtensionRange('2999', '2000').error, /greater than/);
    assert.equal(parseExtensionRange('', '').range, null);
});

test('Numbering: validation blocks feature codes, overlaps and local numbers', () => {
    const reserved = new Map([['7777', 'feature code simu_pstn'], ['555', 'feature code chanspy']]);
    const localNumbers = new Map([['101', 'extension'], ['600', 'ring group']]);
    const claims = [{ label: 'this PBX', range: parseExtensionRange('1000', '1999').range }];

    const featureClash = validateExtensionRange(parseExtensionRange('7000', '7999').range, { reserved, localNumbers, claims });
    assert.match(featureClash.errors.join(' '), /7777/);

    const overlap = validateExtensionRange(parseExtensionRange('1500', '2500').range, { reserved, localNumbers, claims });
    assert.match(overlap.errors.join(' '), /overlaps this PBX/);

    const localClash = validateExtensionRange(parseExtensionRange('600', '699').range, { reserved, localNumbers, claims });
    assert.match(localClash.errors.join(' '), /600 \(ring group\)/);

    const clean = validateExtensionRange(parseExtensionRange('2000', '2999').range, { reserved, localNumbers, claims });
    assert.deepEqual(clean.errors, []);

    const local = validateExtensionRange(parseExtensionRange('1000', '1999').range, { reserved, localNumbers, isLocal: true });
    assert.deepEqual(local.errors, []);
    assert.match(local.warnings.join(' '), /outside 1000-1999/);
});

test('Numbering: range mode dials peers natively and skips unreachable numbers', () => {
    const range = parseExtensionRange('2000', '2999').range;
    assert.equal(remoteDialAlias({ mode: 'range', siteCode: '20', range }, '2001'), '2001');
    assert.equal(remoteDialAlias({ mode: 'range', siteCode: '20', range }, '101'), null);
    assert.equal(remoteDialAlias({ mode: 'site_code', siteCode: '20', range }, '101'), '20101');
});

test('Dialplan Engine: range mode routes native numbers without site prefixes', () => {
    const peers = [
        { id: 1, node_name: 'Branch', site_code: '20', iax_peer_outbound: 'fed_out_site20', allow_internal_dialing: 1, allow_outbound_egress: 1, ext_range_start: '2000', ext_range_end: '2999' },
        { id: 2, node_name: 'NoRange', site_code: '30', iax_peer_outbound: 'fed_out_site30', allow_internal_dialing: 1, allow_outbound_egress: 0 }
    ];
    const settings = { local_site_code: '10', numbering_mode: 'range', local_ext_range_start: '1000', local_ext_range_end: '1999' };
    const dialplan = generateDialplanConfig(peers, settings, [], ['101', '2500']);

    assert.match(dialplan, /exten => _2XXX,1,NoOp/, 'peer range is routed');
    assert.ok(dialplan.includes('same => n,Goto(peer_20,${EXTEN},1)'), 'native number crosses the trunk unchanged');
    assert.doesNotMatch(dialplan, /_20XX\./, 'no site-code prefix route in range mode');
    assert.doesNotMatch(dialplan, /_30XX\./, 'peer without range gets no prefix route');
    assert.match(dialplan, /Site 30 has no extension range assigned/);
    assert.match(dialplan, /exten => 2500,1,Goto\(from-internal-additional,2500,1\)/, 'local number inside a peer range stays local');
    assert.doesNotMatch(dialplan, /exten => 101,1,Goto/, 'unrelated local extension is not pinned');
    assert.match(dialplan, /exten => _920\.,1,NoOp/, 'remote egress keeps the 9<site> prefix');
});

test('Dialplan Engine: every paired PBX accepts hub supervisor calls in both numbering modes', () => {
    const peers = [
        { id: 1, node_name: 'Branch', site_code: '20', iax_peer_outbound: 'fed_out_site20', allow_internal_dialing: 1, ext_range_start: '2000', ext_range_end: '2999' },
        { id: 2, node_name: 'NoRange', site_code: '30', iax_peer_outbound: 'fed_out_site30', allow_internal_dialing: 1 }
    ];
    for (const numbering_mode of ['range', 'site_code']) {
        const dialplan = generateDialplanConfig(peers, { local_site_code: '10', numbering_mode, local_ext_range_start: '1000', local_ext_range_end: '1999' }, [], []);
        for (const site of ['20', '30']) {
            const context = dialplan.split(`[from-federation-site${site}]`)[1].split(/\n\[/)[0];
            assert.ok(context.includes(`exten => _SOKRATSUP.,1,Set(SOKRAT_SUP_FROM_SITE=${site})`), `${numbering_mode}: site ${site} tags supervisor calls with its site`);
            assert.ok(context.includes('same => n,Goto(from-sokrat-supervise-fed,${EXTEN},1)'), `${numbering_mode}: site ${site} hands off to the supervisor context`);
        }
    }
});
