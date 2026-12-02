const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const ejs = require('ejs');

const configEjsPath = path.join(__dirname, '../views/config.ejs');

test('views/config.ejs renders all PBX tab sections as direct siblings at equal DOM depth', async () => {
    const content = fs.readFileSync(configEjsPath, 'utf8') + (fs.existsSync(path.join(__dirname, '..', 'views', 'scripts', 'config-page.ejs')) ? fs.readFileSync(path.join(__dirname, '..', 'views', 'scripts', 'config-page.ejs'), 'utf8') : '');

    // NOTE: config.ejs defines its own isTabAllowed() helper which gates each
    // section against the `allowedTabs` array, so the array must list every
    // tab for the full section set to render. 'stt' and 'audioprocessing' are
    // always allowed by the template.
    const html = ejs.render(content, {
        currentPage: '/config',
        currentLang: 'en',
        isRtl: false,
        isSuperAdmin: true,
        isRoot: true,
        user: { username: 'admin', isRoot: true },
        currentUser: { username: 'admin', isRoot: true },
        allowedTabs: ['extensions', 'callcodes', 'ringgroups', 'inbound', 'trunks', 'outbound', 'queues', 'timegroups', 'timeconditions', 'voicemail', 'ivr', 'recordings', 'diagram', 'announcements', 'modem', 'dongles', 'terminal', 'federation', 'stt', 'audioprocessing', 'ipscan'],
        isTabAllowed: () => true
    }, { filename: configEjsPath });

    let depth = 0;
    const sectionReport = [];

    const lines = html.split('\n');
    for (let lineNum = 0; lineNum < lines.length; lineNum++) {
        const line = lines[lineNum];
        const tags = line.match(/<\/?div\b[^>]*>/gi) || [];
        for (const tag of tags) {
            if (tag.startsWith('</')) {
                depth--;
            } else if (tag.includes('class="tab-section') || tag.includes('id="section-')) {
                const idM = tag.match(/id="([^"]+)"/);
                sectionReport.push({ id: idM ? idM[1] : 'unknown', depthAtOpen: depth });
                depth++;
            } else if (!tag.endsWith('/>')) {
                depth++;
            }
        }
    }

    const EXPECTED_SECTIONS = [
        'section-extensions',
        'section-ringgroups',
        'section-queues',
        'section-ivr',
        'section-recordings',
        'section-stt',
        'section-trunks',
        'section-inbound',
        'section-outbound',
        'section-voicemail',
        'section-diagram',
        'section-timegroups',
        'section-timeconditions',
        'section-announcements',
        'section-modem',
        'section-audioprocessing',
        'section-terminal',
        'section-desktopapp',
        'section-callcodes',
        'section-federation',
        'section-ipscan',
    ];

    const rendered = sectionReport.map(s => s.id);
    assert.deepEqual(
        rendered.slice().sort(),
        EXPECTED_SECTIONS.slice().sort(),
        `config.ejs must render exactly the expected tab sections. Rendered: ${rendered.join(', ')}`
    );
    assert.equal(sectionReport.length, EXPECTED_SECTIONS.length, 'Must render all tab sections');
    const depths = new Set(sectionReport.map(s => s.depthAtOpen));
    assert.equal(depths.size, 1, `All tab sections must open at the exact same DOM depth (got ${[...depths].join(', ')})`);
});

test('views/config.ejs and server.js provide drag and drop reordering for outbound routes', () => {
    const configContent = fs.readFileSync(configEjsPath, 'utf8') + (fs.existsSync(path.join(__dirname, '..', 'views', 'scripts', 'config-page.ejs')) ? fs.readFileSync(path.join(__dirname, '..', 'views', 'scripts', 'config-page.ejs'), 'utf8') : '');
    const serverPath = path.join(__dirname, '../server.js');
    const serverContent = fs.readFileSync(serverPath, 'utf8');

    // 1. UI Priority column & drag handles
    assert.match(configContent, /<th[^>]*>.*(Priority|الأولوية).*<\/th>/i, 'config.ejs must render Priority column header');
    assert.match(configContent, /renderOutboundRoutesTable/, 'config.ejs must define renderOutboundRoutesTable');
    assert.match(configContent, /moveOutboundRoute/, 'config.ejs must define moveOutboundRoute');
    assert.match(configContent, /saveOutboundRoutesOrder/, 'config.ejs must define saveOutboundRoutesOrder');
    assert.match(configContent, /tr\.setAttribute\('draggable',\s*'true'\)/, 'Outbound route table rows must be draggable');
    assert.match(configContent, /\/api\/config\/routes\/outbound\/reorder/, 'config.ejs must POST to reorder endpoint');

    // 2. Server reorder endpoint & sequence ordering
    assert.match(serverContent, /app\.post\('\/api\/config\/routes\/outbound\/reorder'/, 'server.js must expose POST /api/config/routes/outbound/reorder');
    assert.match(serverContent, /outbound_route_sequence/, 'server.js must persist order to outbound_route_sequence');
    assert.match(serverContent, /ORDER BY COALESCE\(s\.seq,\s*9999\)\s*ASC/, 'GET /api/config/routes/outbound must order by sequence');
});
