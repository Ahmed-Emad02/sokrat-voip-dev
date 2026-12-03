'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const ejs = require('ejs');

const rootDir = path.join(__dirname, '..');
const viewsDir = path.join(rootDir, 'views');
const auditLogPath = path.join(viewsDir, 'audit-log.ejs');
const sidebarPath = path.join(viewsDir, 'sidebar.ejs');

function viewData(overrides) {
    return Object.assign({
        currentLang: 'en',
        isRtl: false,
        currentPage: '/admin/audit-log',
        currentTheme: 'dark',
        assetVersion: 'test',
        isRootUser: true,
        isSuperAdmin: true,
        canViewAuditLog: true,
        currentUser: 'root',
        allowedTabs: [],
        clientName: 'Test PBX',
        clientNameConfigured: 'Test PBX',
        serverTimezone: 'UTC',
        serverTimestamp: Date.now(),
        entries: [],
        nextCursor: null,
        filters: {},
        error: null
    }, overrides || {});
}

function renderView(file, overrides) {
    return ejs.render(
        fs.readFileSync(file, 'utf8'),
        viewData(overrides),
        { filename: file }
    );
}

function htmlToUrl(href) {
    return new URL('http://sokrat.local' + href.replace(/&amp;/g, '&'));
}

function sampleEntry(overrides) {
    return Object.assign({
        id: '9007199254740993',
        createdAt: '2026-12-03T10:11:12.000Z',
        actor: '<img src=x onerror=alert(1)>',
        actorId: '7</script><script>alert(2)</script>',
        actorType: 'user<script>alert(3)</script>',
        method: 'post',
        route: '/users/<script>alert(4)</script>',
        target: {
            id: '42',
            name: '<b>Target</b>',
            nested: { value: '</pre><svg onload=alert(5)>' }
        },
        category: 'users<script>alert(6)</script>',
        status: 200,
        outcome: 'success<script>alert(7)</script>',
        durationMs: 42,
        changes: {
            name: '<script>alert(8)</script>',
            active: true,
            before: { name: '<i>old</i>', active: false },
            after: { name: '<u>new</u>', active: true }
        }
    }, overrides || {});
}

test('sidebar audit log entry follows canViewAuditLog, not root/federation fallbacks', () => {
    const source = fs.readFileSync(sidebarPath, 'utf8');

    const visible = renderView(sidebarPath, {
        canViewAuditLog: true,
        isRootUser: true,
        currentUser: 'root'
    });
    assert.match(visible, /id="auditLogSettingsBtn"/, 'local root with canViewAuditLog=true must see the Audit Log entry');
    assert.match(visible, /\/admin\/audit-log/, 'Audit Log entry must target /admin/audit-log');
    assert.match(visible, /<span class="settings-action-label">Audit Log<\/span>/, 'Audit Log label must render');

    // isRootUser/currentUser root also admit trusted federation sessions. The
    // dedicated flag is what keeps local audit logs hidden from them.
    const hiddenForFederation = renderView(sidebarPath, {
        canViewAuditLog: false,
        isRootUser: true,
        currentUser: 'root'
    });
    assert.equal(hiddenForFederation.includes('/admin/audit-log'), false, 'federation/root fallback must not expose the local audit log entry');
    assert.equal(hiddenForFederation.includes('id="auditLogSettingsBtn"'), false, 'hidden audit log entry must not render its button');

    const hiddenForAdmin = renderView(sidebarPath, {
        canViewAuditLog: false,
        isRootUser: false,
        isSuperAdmin: true,
        currentUser: 'admin'
    });
    assert.equal(hiddenForAdmin.includes('/admin/audit-log'), false, 'admin must not see the local audit log entry');

    assert.match(source, /canViewAuditLog === true/, 'sidebar must gate the entry on the strict canViewAuditLog flag');
    assert.doesNotMatch(
        source,
        /canViewAuditLogEntry\s*=\s*[^;]*isRootUser/,
        'sidebar audit entry must not derive visibility from isRootUser'
    );
});

test('audit log renders entries with escaped actor, route, target and changes', () => {
    const html = renderView(auditLogPath, {
        entries: [sampleEntry()],
        filters: { limit: '50' }
    });

    // Core recorded fields.
    assert.match(html, /9007199254740993/);
    assert.match(html, /HTTP 200/);
    assert.match(html, /42 ms/);
    assert.match(html, /POST/);
    assert.match(html, /\/users\//);
    assert.match(html, /Submitted fields/);
    assert.match(html, /Observed before/);
    assert.match(html, /Observed after/);
    assert.match(html, /non-atomic point-in-time observations/);

    // Payloads must be escaped text, never executable markup.
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.match(html, /&lt;script&gt;alert\(4\)&lt;\/script&gt;/);
    assert.match(html, /success&lt;script&gt;alert\(7\)&lt;\/script&gt;/);
    assert.match(html, /&lt;i&gt;old&lt;\/i&gt;/);
    assert.match(html, /&lt;u&gt;new&lt;\/u&gt;/);
    assert.match(html, /&lt;\/pre&gt;&lt;svg onload=alert\(5\)&gt;/);

    [
        '<img src=x onerror=alert(1)>',
        '</script><script>alert(2)</script>',
        '<script>alert(4)</script>',
        '<script>alert(8)</script>',
        '</pre><svg onload=alert(5)>'
    ].forEach((payload) => {
        assert.equal(html.includes(payload), false, `rendered audit log must not contain raw payload: ${payload}`);
    });
});

test('audit log paging links preserve all filters', () => {
    const html = renderView(auditLogPath, {
        entries: [sampleEntry()],
        nextCursor: 'cursor/+=&',
        filters: {
            limit: '25',
            actor: 'a b&c',
            method: 'post',
            resource: '/users?x=1&y=2',
            from: '2026-12-01 00:00:00',
            to: '2026-12-02 23:59:59'
        }
    });

    const hrefMatch = html.match(/href="([^"]*before=[^"]*)"/);
    assert.ok(hrefMatch, 'paging link must carry the next cursor');

    const url = htmlToUrl(hrefMatch[1]);
    assert.equal(url.pathname, '/admin/audit-log');
    assert.equal(url.searchParams.get('before'), 'cursor/+=&');
    assert.equal(url.searchParams.get('limit'), '25');
    assert.equal(url.searchParams.get('actor'), 'a b&c');
    assert.equal(url.searchParams.get('method'), 'post');
    assert.equal(url.searchParams.get('resource'), '/users?x=1&y=2');
    assert.equal(url.searchParams.get('from'), '2026-12-01 00:00:00');
    assert.equal(url.searchParams.get('to'), '2026-12-02 23:59:59');
    assert.equal(url.searchParams.get('lang'), 'en');
});

test('audit log has readable empty and escaped error states', () => {
    const empty = renderView(auditLogPath, { entries: [], filters: {} });
    assert.match(empty, /No audit entries found/);
    assert.match(empty, /No recorded mutations match/);

    const error = renderView(auditLogPath, {
        entries: [],
        error: '<b>audit database unavailable</b>'
    });
    assert.match(error, /Could not load the audit log/);
    assert.equal(error.includes('audit database unavailable'), false, 'raw storage diagnostics must never be rendered');

    // The page handler passes error: true (not diagnostics) on storage failure.
    const generic = renderView(auditLogPath, { entries: [], error: true });
    assert.match(generic, /Could not load the audit log/);
    assert.doesNotMatch(generic, />true</, 'boolean error flag must not be printed as an error detail');
    assert.doesNotMatch(generic, /data-error="(?:true|false)"/, 'sidebar flash toast must not receive the audit error flag');
});

test('audit outcome classes prioritize partial and aborted ahead of 2xx success', () => {
    const partial = renderView(auditLogPath, {
        entries: [sampleEntry({ outcome: 'partial', status: 200 })]
    });
    assert.match(partial, /class="audit-outcome is-warn[^"]*">partial</, 'partial must render as a warning even with HTTP 200');

    const abortedNeutral = renderView(auditLogPath, {
        entries: [sampleEntry({ outcome: 'aborted', status: 200 })]
    });
    assert.match(abortedNeutral, /class="audit-outcome is-neutral[^"]*">aborted</, 'aborted with 2xx must render neutral, not success');

    const abortedError = renderView(auditLogPath, {
        entries: [sampleEntry({ outcome: 'aborted', status: 499 })]
    });
    assert.match(abortedError, /class="audit-outcome is-bad[^"]*">aborted</, 'aborted with an error status must render as an error');
});

test('audit page shell stacks on mobile like the existing page layout pattern', () => {
    const html = renderView(auditLogPath, { entries: [] });
    assert.match(html, /<body class="flex flex-col md:flex-row min-h-screen m-0 p-0/, 'mobile body must stack before the desktop row layout');
    assert.match(html, /<main class="audit-log-page flex-1 min-w-0 min-h-screen md:h-screen md:overflow-hidden/, 'main must keep min-w-0 and desktop height/scroll containment');
});

test('audit log renders Arabic labels and RTL direction', () => {
    const html = renderView(auditLogPath, {
        currentLang: 'ar',
        isRtl: true,
        entries: [sampleEntry({ actor: 'مدير النظام' })],
        filters: { actor: 'مدير' }
    });

    assert.match(html, /dir="rtl"/);
    assert.match(html, /سجل التدقيق/);
    assert.match(html, /الحقول المرسلة/);
    assert.match(html, /القيمة المرصودة قبل/);
    assert.match(html, /القيمة المرصودة بعد/);
    assert.match(html, /مدير النظام/);
});
