const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
    EXT_MOH_BEGIN_MARKER,
    EXT_MOH_END_MARKER,
    normalizeMohClass,
    buildExtensionMohDialplan,
    ensureExtensionMohInclude
} = require('../lib/moh-config');

const ROOT = path.join(__dirname, '..');

test('normalizeMohClass validates configured categories, Ring, fallbacks, and rejects invalid values', () => {
    const cats = [{ name: 'default' }, { name: 'none' }, { name: 'jazz' }, { name: 'rock_1' }];

    assert.equal(normalizeMohClass('', cats, { fallback: 'default' }), 'default');
    assert.equal(normalizeMohClass(null, cats, { allowRing: true, fallback: 'Ring' }), 'Ring');
    assert.equal(normalizeMohClass(undefined, cats, { allowRing: true, fallback: 'Ring' }), 'Ring');

    assert.equal(normalizeMohClass('default', cats), 'default');
    assert.equal(normalizeMohClass('none', cats), 'none');
    assert.equal(normalizeMohClass('jazz', cats), 'jazz');
    assert.equal(normalizeMohClass('rock_1', cats, { allowRing: true }), 'rock_1');

    // Ring is only valid when allowRing is enabled
    assert.equal(normalizeMohClass('Ring', cats, { allowRing: true }), 'Ring');
    assert.equal(normalizeMohClass('Ring', cats, { allowRing: false }), null);

    // Unknown or unsafe names are rejected
    assert.equal(normalizeMohClass('missing', cats, { allowRing: true }), null);
    assert.equal(normalizeMohClass('jazz)m(evil', cats, { allowRing: true }), null);
    assert.equal(normalizeMohClass('jazz;rm', cats, { allowRing: true }), null);
    assert.equal(normalizeMohClass('../default', cats, { allowRing: true }), null);
});

test('buildExtensionMohDialplan emits empty stub when all extensions use Ring', () => {
    const res = buildExtensionMohDialplan(
        [
            { extension: '101', mohclass: 'Ring' },
            { extension: '102', mohclass: '' },
            { extension: '103', mohclass: null }
        ],
        [{ grpnum: '600' }]
    );

    assert.equal(res.activeCount, 0);
    assert.doesNotMatch(res.content, /\[sub-sokrat-ext-moh\]/);
    assert.doesNotMatch(res.content, /\[from-internal-custom\]/);
    assert.doesNotMatch(res.content, /\[from-did-direct\]/);
});

test('buildExtensionMohDialplan uses GLOBAL(DIAL_OPTIONS), preserves Follow-Me, and resets Ring extensions & ring groups', () => {
    const res = buildExtensionMohDialplan(
        [
            { extension: '101', mohclass: 'rock' },
            { extension: '102', mohclass: 'Ring' },
            { extension: '103', mohclass: 'jazz' },
            { extension: 'bad-ext', mohclass: 'jazz' },
            { extension: '104', mohclass: 'invalid)name' }
        ],
        [
            { grpnum: '600' },
            { grpnum: '601' },
            { grpnum: '101' } // collides with extension 101 and must be skipped
        ]
    );

    assert.equal(res.activeCount, 2);
    assert.match(res.content, /\[sub-sokrat-ext-moh\]/);
    assert.match(res.content, /Set\(SOKRAT_BASE_DIAL_OPTS=\$\{GLOBAL\(DIAL_OPTIONS\)\}\)/);
    assert.match(res.content, /Set\(DIAL_OPTIONS=\$\{REPLACE\(SOKRAT_BASE_DIAL_OPTS,r\)\}m\(\$\{ARG1\}\)\)/);
    // Must never mutate from the already-modified channel DIAL_OPTIONS variable
    assert.doesNotMatch(res.content, /REPLACE\(DIAL_OPTIONS,r\)/);
    // Restores previous MoH/channel musicclass and base DIAL_OPTIONS on Ring targets
    assert.match(res.content, /same => n\(use_ring\),GotoIf\(\$\["\$\{SOKRAT_EXT_MOH_APPLIED\}" != "1"\]\?done\)/);
    assert.match(res.content, /same => n,Set\(DIAL_OPTIONS=\$\{SOKRAT_BASE_DIAL_OPTS\}\)/);
    assert.match(res.content, /same => n,Set\(MOHCLASS=\$\{SOKRAT_PREV_MOHCLASS\}\)/);
    assert.match(res.content, /same => n,Set\(CHANNEL\(musicclass\)=\$\{IF\(\$\["\$\{SOKRAT_PREV_CHAN_MOH\}" != ""\]\?\$\{SOKRAT_PREV_CHAN_MOH\}:default\)\}\)/);

    const internalSection = res.content.split('[from-internal-custom]')[1].split('[from-did-direct]')[0];
    const didSection = res.content.split('[from-did-direct]')[1];

    // Both contexts route through sub-sokrat-ext-moh and preserve Follow-Me
    for (const section of [internalSection, didSection]) {
        assert.match(section, /exten => 101,1,Gosub\(sub-sokrat-ext-moh,s,1\(rock\)\)/);
        assert.match(section, /GotoIf\(\$\["\$\{DIALPLAN_EXISTS\(ext-findmefollow,101,1\)\}" = "1"\]\?ext-findmefollow,101,1:ext-local,101,1\)/);
        // Ring extension 102 is included so transfers from 101 -> 102 reset DIAL_OPTIONS
        assert.match(section, /exten => 102,1,Gosub\(sub-sokrat-ext-moh,s,1\(Ring\)\)/);
        assert.match(section, /exten => 103,1,Gosub\(sub-sokrat-ext-moh,s,1\(jazz\)\)/);
        // Invalid MoH falls back to Ring; non-numeric extension is ignored
        assert.match(section, /exten => 104,1,Gosub\(sub-sokrat-ext-moh,s,1\(Ring\)\)/);
        assert.doesNotMatch(section, /bad-ext/);
    }

    // Ring groups get a Ring reset entry in from-internal-custom only
    assert.match(internalSection, /exten => 600,1,Gosub\(sub-sokrat-ext-moh,s,1\(Ring\)\)\nsame => n,Goto\(ext-group,600,1\)/);
    assert.match(internalSection, /exten => 601,1,Gosub\(sub-sokrat-ext-moh,s,1\(Ring\)\)\nsame => n,Goto\(ext-group,601,1\)/);
    assert.doesNotMatch(internalSection, /Goto\(ext-group,101,1\)/);
    assert.doesNotMatch(didSection, /ext-group/);
});

test('ensureExtensionMohInclude appends include block once and handles missing files', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sokrat-moh-test-'));
    try {
        const missingFile = path.join(tmpDir, 'does-not-exist.conf');
        assert.deepEqual(ensureExtensionMohInclude(missingFile), { changed: false, missing: true });

        const overrideFile = path.join(tmpDir, 'extensions_override_issabelpbx.conf');
        fs.writeFileSync(overrideFile, '[func-apply-sipheaders]\nexten => s,1,NoOp()\n', 'utf8');

        const first = ensureExtensionMohInclude(overrideFile);
        assert.deepEqual(first, { changed: true, missing: false });
        const written = fs.readFileSync(overrideFile, 'utf8');
        assert.ok(written.includes(EXT_MOH_BEGIN_MARKER));
        assert.ok(written.includes('#include extensions_sokrat_ext_moh.conf'));
        assert.ok(written.includes(EXT_MOH_END_MARKER));

        const second = ensureExtensionMohInclude(overrideFile);
        assert.deepEqual(second, { changed: false, missing: false });
        assert.equal(fs.readFileSync(overrideFile, 'utf8'), written);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('server.js validates MoH across extensions, ringgroups, queues, inbound/outbound routes, and cleans up on category delete', () => {
    const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');

    // Extension creation & update both validate with normalizeMohClass
    const provStart = src.indexOf('async function provisionExtension(');
    const provBody = src.slice(provStart, provStart + 2200);
    assert.match(provBody, /normalizeMohClass\(mohclass,\s*\{\s*allowRing:\s*true,\s*fallback:\s*'Ring'\s*\}\)/);

    // Inbound GET normalizes blank mohclass
    const inboundGetStart = src.indexOf("app.get('/api/config/routes/inbound'");
    const inboundGetBody = src.slice(inboundGetStart, inboundGetStart + 600);
    assert.match(inboundGetBody, /COALESCE\(NULLIF\(mohclass,\s*''\),\s*'default'\)\s+AS\s+mohclass/);

    // Queues POST & PUT validate musicclass
    const queuePostStart = src.indexOf("app.post('/api/config/queues'");
    const queuePostBody = src.slice(queuePostStart, queuePostStart + 2000);
    assert.match(queuePostBody, /normalizeMohClass\(musicclass,\s*\{\s*fallback:\s*'default'\s*\}\)/);

    const queuePutStart = src.indexOf("app.put('/api/config/queues/:extension'");
    const queuePutBody = src.slice(queuePutStart, queuePutStart + 2000);
    assert.match(queuePutBody, /normalizeMohClass\(musicclass,\s*\{\s*fallback:\s*'default'\s*\}\)/);

    // Category delete cleans up references across all 5 tables and reloads
    const delStart = src.indexOf("app.delete('/api/config/moh/category/:name'");
    const delBody = src.slice(delStart, delStart + 3600);
    assert.match(delBody, /UPDATE `asterisk`\.`users` SET mohclass = 'Ring' WHERE mohclass = \?/);
    assert.match(delBody, /UPDATE `asterisk`\.`incoming` SET mohclass = 'default' WHERE mohclass = \?/);
    assert.match(delBody, /UPDATE `asterisk`\.`outbound_routes` SET mohclass = 'default' WHERE mohclass = \?/);
    assert.match(delBody, /UPDATE `asterisk`\.`ringgroups` SET ringing = 'Ring' WHERE ringing = \?/);
    assert.match(delBody, /UPDATE `asterisk`\.`queues_details` SET data = 'default'/);
    assert.match(delBody, /syncExtensionMohRoutes\(\{\s*reload:\s*false\s*\}\)/);
    assert.match(delBody, /reloadPbxConfigPromise\(\)/);
});

test('config UI and PBX Canvas expose MoH selectors with accurate copy', () => {
    const configEjs = fs.readFileSync(path.join(ROOT, 'views/config.ejs'), 'utf8');
    assert.ok(configEjs.includes('id="extMohclass"'));
    assert.ok(configEjs.includes('id="inMohclass"'));
    assert.ok(configEjs.includes('id="outMohclass"'));
    assert.ok(configEjs.includes('id="queueMoh"'));
    assert.ok(configEjs.includes('Music played to the remote party when placed on hold during calls made through this outbound route.'));

    const canvasForms = fs.readFileSync(path.join(ROOT, 'public/js/pbx-canvas-forms.js'), 'utf8');
    assert.match(canvasForms, /mohclass:\s*text\(data\.mohclass \|\| 'Ring'\)/);
    assert.match(canvasForms, /mohclass:\s*text\(data\.mohclass \|\| 'default'\)/);
});
