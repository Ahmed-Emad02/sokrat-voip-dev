const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const ejs = require('./fixtures/view-source').ejs;
const moment = require('moment');

const dashboardPath = path.join(__dirname, '../views/dashboard.ejs');

const mockStats = {
    totalCalls: 100,
    answeredCalls: 80,
    inboundCount: 60,
    outboundCount: 30,
    internalCount: 10,
    externalCount: 90,
    inboundMin: 120,
    outboundMin: 60,
    internalMin: 15,
    externalMin: 165,
    noAnswerCalls: 12,
    busyCalls: 5,
    failedCalls: 3,
    totalTalkMin: 180,
    totalTalkSec: 10800,
    avgTalkSec: 135
};

const mockRoster = [
    { extension: '101', name: 'Alice Smith', online: true },
    { extension: '102', name: 'Bob Jones', online: false },
    { extension: '103', name: 'Charlie Brown', online: true }
];

const defaultData = {
    currentLang: 'en',
    currentPage: '/',
    user: { username: 'admin', role: 'admin' },
    isSuperAdmin: true,
    stats: mockStats,
    roster: mockRoster,
    filters: {
        startDate: moment().startOf('day').format('YYYY-MM-DD HH:mm:ss'),
        endDate: moment().endOf('day').format('YYYY-MM-DD HH:mm:ss'),
        targetExtension: 'ALL',
        statusFilter: 'ALL',
        searchSrc: '',
        searchDst: '',
        searchDid: '',
        searchUniqueId: '',
        directionFilter: 'ALL',
        callScopeFilter: 'ALL',
        durationMin: '',
        durationMax: '',
        trunkFilter: 'ALL'
    },
    moment,
    trendData: JSON.stringify([]),
    dispositionData: JSON.stringify([]),
    hourlyData: JSON.stringify([]),
    topTalkers: JSON.stringify([]),
    durationData: JSON.stringify([]),
    scopeData: JSON.stringify([{ name: 'Internal', value: 10 }, { name: 'External', value: 90 }])
};

test('Dashboard renders visible Row 1 and expandable drawer with rows 2-3 and duration from-to in English (en)', async () => {
    const html = await ejs.renderFile(dashboardPath, defaultData);

    // Form element
    assert.ok(html.includes('id="dashFilterForm"'), 'Form dashFilterForm exists');

    // Row 1 Primary filters (always visible)
    assert.ok(html.includes('filter-grid-row1'), 'Row 1 grid renders');
    assert.ok(html.includes('id="dashStartDate"'), 'dashStartDate input exists');
    assert.ok(html.includes('id="dashEndDate"'), 'dashEndDate input exists');
    assert.ok(html.includes('id="dashTargetExtensionSelect"'), 'dashTargetExtensionSelect exists');
    assert.ok(html.includes('id="dashStatusFilterSelect"'), 'dashStatusFilterSelect exists');

    // Collapsible body now contains all three rows.
    assert.ok(html.includes('id="dashFilterBody" class="hidden'), 'dashFilterBody is hidden when empty');
    assert.ok(html.includes('id="dashSecondaryFilters"'), 'secondary rows are nested in the body');
    assert.ok(html.indexOf('id="dashFilterBody"') < html.indexOf('filter-grid-row1'), 'Row 1 is inside the body');
    assert.ok(html.indexOf('filter-grid-row1') < html.indexOf('id="dashFilterActionBar"'), 'body closes before the action bar');
    assert.ok(html.includes('filter-grid-row2'), 'Row 2 grid is inside the body');
    assert.ok(html.includes('filter-grid-row3'), 'Row 3 grid is inside the body');

    // Row 2 Routing / Line / Duration (from - to)
    assert.ok(html.includes('id="dashDirectionFilter"'), 'dashDirectionFilter exists');
    assert.ok(html.includes('id="dashScopeFilter"'), 'dashScopeFilter exists');
    assert.ok(html.includes('id="dashTrunkFilter"'), 'dashTrunkFilter exists');
    assert.ok(html.includes('id="dashDurationMin"'), 'dashDurationMin exists');
    assert.ok(html.includes('id="dashDurationMax"'), 'dashDurationMax exists');
    assert.ok(html.includes('id="dashDurationUnit"'), 'dashDurationUnit exists');
    assert.ok(html.includes('value="s"'), 'Contains seconds option');
    assert.ok(html.includes('value="m"'), 'Contains minutes option');
    assert.ok(html.includes('value="h"'), 'Contains hours option');
    assert.ok(html.includes('placeholder="From"'), 'Duration min input has From placeholder');
    assert.ok(html.includes('placeholder="To"'), 'Duration max input has To placeholder');

    // Row 3 Search filters
    assert.ok(html.includes('id="dashSearchSrc"'), 'dashSearchSrc exists');
    assert.ok(html.includes('id="dashSearchDst"'), 'dashSearchDst exists');
    assert.ok(html.includes('id="dashSearchDid"'), 'dashSearchDid exists');
    assert.ok(html.includes('id="dashSearchUid"'), 'dashSearchUid exists');

    // Action Bar toggle button
    assert.ok(html.includes('id="dashToggleMoreBtn"'), 'dashToggleMoreBtn exists');
    assert.ok(html.includes('id="dashToggleMoreLabel">Filters<'), 'Filters label shown when collapsed');
    assert.ok(html.includes('id="dashApplyFiltersBtn"'), 'Apply Filters button exists');
    assert.ok(html.includes('#dashFilterForm.filters-collapsed #dashApplyFiltersBtn'), 'Apply Filters button is hidden while collapsed');
    assert.ok(html.includes('id="dashResetFiltersBtn"'), 'Reset Filters button exists');
    assert.ok(html.includes('#dashFilterForm.filters-collapsed #dashResetFiltersBtn'), 'Reset Filters button is hidden while collapsed');
    assert.ok(html.indexOf('id="dashToggleMoreBtn"') < html.indexOf('id="dashResetFiltersBtn"'), 'Hide Filters appears before Reset Filters when expanded');
    assert.ok(html.indexOf('id="dashApplyFiltersBtn"') < html.indexOf('id="dashExportBtn"'), 'Apply Filters appears before Export Dashboard when expanded');

    // Checklist menus
    assert.ok(html.includes('id="dashExtChecklistBtn"'), 'dashExtChecklistBtn exists');
    assert.ok(html.includes('id="dashExtChecklistMenu"'), 'dashExtChecklistMenu exists');
    assert.ok(html.includes('id="dashStatusChecklistBtn"'), 'dashStatusChecklistBtn exists');
    assert.ok(html.includes('id="dashStatusChecklistMenu"'), 'dashStatusChecklistMenu exists');
});

test('Dashboard renders in Arabic (ar) with localized filter labels and duration from-to', async () => {
    const arData = {
        ...defaultData,
        currentLang: 'ar'
    };
    const html = await ejs.renderFile(dashboardPath, arData);

    assert.ok(html.includes('قائمة الموظفين'), 'Arabic roster label rendered');
    assert.ok(html.includes('حالة المكالمة'), 'Arabic status label rendered');
    assert.ok(html.includes('الاتجاه'), 'Arabic direction label rendered');
    assert.ok(html.includes('نطاق المكالمة'), 'Arabic scope label rendered');
    assert.ok(html.includes('المصدر'), 'Arabic src label rendered');
    assert.ok(html.includes('الوجهة'), 'Arabic dst label rendered');
    assert.ok(html.includes('رقم DID'), 'Arabic did label rendered');
    assert.ok(html.includes('المعرف الفريد'), 'Arabic uid label rendered');
    assert.ok(html.includes('مدة المكالمة'), 'Arabic duration label rendered');
    assert.ok(html.includes('ثانية'), 'Arabic seconds option rendered');
    assert.ok(html.includes('دقيقة'), 'Arabic minutes option rendered');
    assert.ok(html.includes('ساعة'), 'Arabic hours option rendered');
    assert.ok(html.includes('placeholder="من"'), 'Arabic duration from placeholder');
    assert.ok(html.includes('placeholder="إلى"'), 'Arabic duration to placeholder');
    assert.ok(html.includes('id="dashToggleMoreLabel">الفلاتر<'), 'Arabic Filters rendered');
    assert.ok(html.includes('إعادة ضبط'), 'Arabic Reset rendered');
});

test('Dashboard secondary filters drawer auto-expands and shows active badge when duration from-to or search filters are set', async () => {
    const activeSecondaryData = {
        ...defaultData,
        filters: {
            ...defaultData.filters,
            searchSrc: '101',
            searchDst: '01012345678',
            directionFilter: 'OUTBOUND',
            durationMin: '60'
        }
    };
    const html = await ejs.renderFile(dashboardPath, activeSecondaryData);

    // Should NOT have hidden class on dashFilterBody
    assert.ok(!html.includes('id="dashFilterBody" class="hidden'), 'dashFilterBody is visible when active');
    assert.ok(html.includes('4 Active'), 'Active filter count badge displays 4 Active');
    assert.ok(html.includes('Hide Filters'), 'Toggle button shows Hide Filters when expanded');
    assert.ok(html.includes('value="60"'), 'Duration min input retains value 60');
});

test('Dashboard preserves multiple selected extensions and statuses accurately', async () => {
    const multiFilterData = {
        ...defaultData,
        filters: {
            ...defaultData.filters,
            targetExtension: ['101', '103'],
            statusFilter: ['ANSWERED', 'FAILED'],
            directionFilter: 'OUTBOUND',
            callScopeFilter: 'EXTERNAL',
            searchDid: '998877',
            searchUniqueId: 'unique-123'
        }
    };
    const html = await ejs.renderFile(dashboardPath, multiFilterData);

    // Extension options & checkboxes
    assert.ok(html.includes('<option value="101" selected>101 - Alice Smith</option>'), '101 is selected in select');
    assert.ok(html.includes('<option value="103" selected>103 - Charlie Brown</option>'), '103 is selected in select');
    assert.ok(html.includes('<input type="checkbox" id="dash_ext_chk_101" name="dash_ext_chk" value="101" checked'), '101 checkbox is checked');
    assert.ok(html.includes('<input type="checkbox" id="dash_ext_chk_103" name="dash_ext_chk" value="103" checked'), '103 checkbox is checked');
    assert.ok(!html.includes('<input type="checkbox" id="dash_ext_chk_102" name="dash_ext_chk" value="102" checked'), '102 checkbox is not checked');

    // Status options & checkboxes
    assert.ok(html.includes('<option value="ANSWERED" selected>ANSWERED</option>'), 'ANSWERED option is selected');
    assert.ok(html.includes('<option value="FAILED" selected>FAILED</option>'), 'FAILED option is selected');
    assert.ok(html.includes('<input type="checkbox" id="dash_status_chk_ans" name="dash_status_chk" value="ANSWERED" checked'), 'ANSWERED checkbox is checked');
    assert.ok(html.includes('<input type="checkbox" id="dash_status_chk_failed" name="dash_status_chk" value="FAILED" checked'), 'FAILED checkbox is checked');

    // Direction and Scope
    assert.ok(html.includes('<option value="OUTBOUND" selected>'), 'OUTBOUND direction selected');
    assert.ok(html.includes('<option value="EXTERNAL" selected>'), 'EXTERNAL scope selected');

    // Search inputs
    assert.ok(html.includes('value="998877"'), 'searchDid input has value');
    assert.ok(html.includes('value="unique-123"'), 'searchUniqueId input has value');

    // Metric card baseUrl drilldown includes search filters and target extensions
    assert.ok(html.includes('targetExtension=101'), 'baseUrl includes targetExtension 101');
    assert.ok(html.includes('targetExtension=103'), 'baseUrl includes targetExtension 103');
    assert.ok(html.includes('searchDid=998877'), 'baseUrl includes searchDid');
    assert.ok(html.includes('searchUniqueId=unique-123'), 'baseUrl includes searchUniqueId');
});

test('Inline script blocks in views/dashboard.ejs have valid JavaScript syntax', async () => {
    const html = await ejs.renderFile(dashboardPath, defaultData);
    const scriptMatches = Array.from(html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi));

    assert.ok(scriptMatches.length > 0, 'Found inline script blocks');
    for (const match of scriptMatches) {
        const jsCode = match[1];
        assert.doesNotThrow(() => {
            new Function(jsCode);
        }, `Inline script threw syntax error`);
    }
});

test('Dashboard trunk filter dropdown renders clean select with zero emojis', async () => {
    const html = await ejs.renderFile(dashboardPath, {
        ...defaultData,
        availableTrunks: [
            { id: 'dongle:Dongle-0', label: 'Dongle-0 (01012345678)', type: 'dongle' },
            { id: 'trunk:1', label: 'Trunk-1 (sip)', type: 'sip' }
        ]
    });

    assert.ok(!html.includes('📱'), 'Must not contain mobile phone emoji');
    assert.ok(!html.includes('🌐'), 'Must not contain globe emoji');
    assert.ok(html.includes('id="dashTrunkFilter"'), 'Must contain clean dashTrunkFilter select');
});

test('Dashboard drilldown link carries the duration range into Call History', () => {
    const fs = require('./fixtures/view-source').fs;
    const src = fs.readFileSync(dashboardPath, 'utf8');
    assert.ok(
        src.includes("if (filters.durationMin) baseUrl += '&durationMin=' + encodeURIComponent(filters.durationMin);"),
        'baseUrl must forward durationMin so drilldown keeps the lower bound'
    );
    assert.ok(
        src.includes("if (filters.durationMax) baseUrl += '&durationMax=' + encodeURIComponent(filters.durationMax);"),
        'baseUrl must forward durationMax so drilldown keeps the upper bound'
    );
});
