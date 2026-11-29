const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('./fixtures/view-source').fs;
const path = require('node:path');
const ejs = require('./fixtures/view-source').ejs;

const rootDir = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(rootDir, rel), 'utf8');

test('contacts export endpoint returns an xlsx attachment', () => {
    const server = read('server.js');
    const route = server.match(/app\.get\('\/api\/contacts\/export'[\s\S]*?\n\}\);/);
    assert.ok(route, 'GET /api/contacts/export must exist');
    const handler = route[0];

    // Same access rule as viewing the address book.
    assert.match(handler, /requireAuth, requireTabPermission\('contacts'\)/);

    // Real workbook, not a CSV with an xlsx name. The workbook builder and
    // sender are shared with the selected-contacts bulk export.
    const builder = server.match(/function buildContactsXlsxBuffer\(contacts\)[\s\S]*?\n\}/);
    assert.ok(builder, 'buildContactsXlsxBuffer must exist');
    assert.match(builder[0], /XLSX\.utils\.book_new\(\)/);
    assert.match(builder[0], /XLSX\.utils\.aoa_to_sheet\(dataRows\)/);
    assert.match(builder[0], /bookType: 'xlsx'/);
    assert.match(builder[0], /XLSX\.utils\.book_append_sheet\(wb, ws, 'Contacts'\)/);
    assert.match(builder[0], /\[\['First Name', 'Last Name', 'Phone'\]\]/);

    const sender = server.match(/function sendContactsXlsx\(res, contacts, filenamePrefix = 'contacts'\)[\s\S]*?\n\}/);
    assert.ok(sender, 'sendContactsXlsx must exist');
    assert.match(sender[0], /application\/vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet/);
    assert.match(sender[0], /Content-Disposition/);
    assert.match(sender[0], /\$\{filenamePrefix\}_\$\{moment\(\)\.format\('YYYYMMDD_HHmmss'\)\}\.xlsx/);
    assert.match(sender[0], /Cache-Control', 'no-store'|Cache-Control', 'no-store"/);
    assert.match(handler, /sendContactsXlsx\(res, contacts\)/);

    // Every contact, not the paginated list view.
    assert.match(handler, /await loadContactsCached\(\)/);
});

test('the contacts toolbar offers a bilingual export button', async () => {
    const view = read('views/contacts.ejs');
    assert.match(view, /<button onclick="exportContactsXlsx\(\)" id="contactsExportBtn"/);
    assert.match(view, /Export all contacts \(Excel\)/);
    assert.match(view, /تصدير كل جهات الاتصال \(Excel\)/);
    assert.match(view, /window\.exportContactsXlsx = exportContactsXlsx;/);
    assert.match(view, /const url = '\/api\/contacts\/export';/);

    // The button sits outside the super-admin-only block so any contacts viewer
    // can export.
    const superAdminBlock = view.indexOf('<% if (isSuperAdmin) { %>');
    const exportBtn = view.indexOf('contactsExportBtn');
    assert.ok(exportBtn > 0 && exportBtn < superAdminBlock, 'export button must render for all contacts viewers');

    // Toolbar spacing is uniform: the export button is a direct child of the
    // gap-3 row (not nested in the gap-less search group), and the teardrop uses
    // the same 0.75rem rhythm.
    const toolbar = view.slice(view.indexOf('<div class="flex items-center gap-3 h-10 shrink-0">'), exportBtn);
    assert.ok(!/gap-3 h-10 shrink-0">[\s\S]*contactsExportBtn/.test(toolbar.replace('<div class="flex items-center gap-3 h-10 shrink-0">', '')), 'export button must not sit inside another wrapper');
    assert.match(view, /\.contacts-search-drop\.is-open \{[\s\S]*?margin-inline-start: 0\.75rem/);

    for (const lang of ['en', 'ar']) {
        const html = await ejs.renderFile(path.join(rootDir, 'views', 'contacts.ejs'), {
            currentPage: '/contacts', currentLang: lang, lang, isRtl: lang === 'ar', theme: 'dark',
            currentUser: 'root', isRoot: true, isSuperAdmin: false, userGroup: 'agents',
            userPermissions: ['contacts'], allowedTabs: ['contacts'], isTabAllowed: () => true,
            contacts: [], moment: require('moment'), t: {}
        });
        assert.ok(html.includes('contactsExportBtn'), `${lang} page must render the export button`);
    }
});
