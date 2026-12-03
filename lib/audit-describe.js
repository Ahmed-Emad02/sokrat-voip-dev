'use strict';

/**
 * Plain-language summary of an audit entry for the root Audit Log page:
 * "root updated Ring group 7000" plus the fields that changed. The raw
 * route, status and submitted fields stay available as technical details.
 */

const RESOURCES = {
    ringgroups: ['Ring group', 'مجموعة الاتصال'],
    queues: ['Queue', 'قائمة الانتظار'],
    extensions: ['Extension', 'التحويلة'],
    trunks: ['Trunk', 'خط الربط'],
    inbound: ['Inbound route', 'المسار الوارد'],
    'inbound-routes': ['Inbound route', 'المسار الوارد'],
    incoming: ['Inbound route', 'المسار الوارد'],
    outbound: ['Outbound route', 'المسار الصادر'],
    'outbound-routes': ['Outbound route', 'المسار الصادر'],
    routes: ['Route', 'المسار'],
    ivr: ['IVR', 'الرد الآلي'],
    ivrs: ['IVR', 'الرد الآلي'],
    announcements: ['Announcement', 'الإعلان'],
    'time-conditions': ['Time condition', 'شرط الوقت'],
    timeconditions: ['Time condition', 'شرط الوقت'],
    'time-groups': ['Time group', 'مجموعة الوقت'],
    timegroups: ['Time group', 'مجموعة الوقت'],
    moh: ['Music on hold', 'موسيقى الانتظار'],
    recordings: ['Recording', 'التسجيل'],
    users: ['User', 'المستخدم'],
    groups: ['User group', 'مجموعة المستخدمين'],
    'api-keys': ['API key', 'مفتاح API'],
    'extension-policies': ['Extension policy', 'سياسة التحويلة'],
    'extension-policies-bulk': ['Extension policies', 'سياسات التحويلات'],
    voicemail: ['Voicemail', 'البريد الصوتي'],
    'voicemail-storage': ['Voicemail storage', 'تخزين البريد الصوتي'],
    'gsm-dongles': ['GSM dongle', 'شريحة GSM'],
    dongles: ['GSM dongle', 'شريحة GSM'],
    contacts: ['Contact', 'جهة الاتصال'],
    campaigns: ['Campaign', 'الحملة'],
    dialer: ['Auto-dial', 'الاتصال التلقائي'],
    settings: ['Settings', 'الإعدادات'],
    federation: ['Federation', 'الربط بين السيرفرات'],
    peers: ['Federation peer', 'سيرفر مرتبط'],
    tenants: ['Tenant', 'العميل'],
    sms: ['SMS', 'الرسائل'],
    cdr: ['Call record', 'سجل المكالمة'],
    reload: ['PBX configuration', 'إعدادات المقسم'],
    config: ['PBX configuration', 'إعدادات المقسم']
};

const FIELDS = {
    description: ['Description', 'الوصف'],
    name: ['Name', 'الاسم'],
    grplist: ['Members', 'الأعضاء'],
    grptime: ['Ring time (s)', 'مدة الرنين (ث)'],
    strategy: ['Ring strategy', 'طريقة الرنين'],
    annmsg_id: ['Announcement', 'الإعلان'],
    ringing: ['Music on hold', 'موسيقى الانتظار'],
    postdest: ['If no answer', 'عند عدم الرد'],
    destination: ['Destination', 'الوجهة'],
    extension: ['Extension', 'التحويلة'],
    username: ['Username', 'اسم المستخدم'],
    email: ['Email', 'البريد الإلكتروني'],
    group: ['Group', 'المجموعة'],
    auto_answer: ['Auto answer', 'الرد التلقائي'],
    dnd: ['Do not disturb', 'عدم الإزعاج'],
    disable_outbound_ringing_cancel: ['Outbound ring cancel', 'إنهاء الرنين الصادر'],
    show_dongle_number: ['Dongle number in history', 'رقم الشريحة في السجل'],
    show_recordings: ['Call recordings in app', 'تسجيلات المكالمات في التطبيق'],
    sms_dongles: ['SMS dongles', 'شرائح الرسائل'],
    musicclass: ['Music on hold', 'موسيقى الانتظار'],
    timeout: ['Timeout', 'المهلة'],
    enabled: ['Enabled', 'مفعل'],
    max_messages: ['Max messages', 'أقصى عدد للرسائل'],
    max_duration_sec: ['Max duration (s)', 'أقصى مدة (ث)'],
    retention_days: ['Retention (days)', 'مدة الاحتفاظ (أيام)'],
    auto_purge_enabled: ['Auto purge', 'الحذف التلقائي']
};

const OUTCOMES = {
    success: { en: 'Done', ar: 'تم', cls: 'audit-outcome-success' },
    failed: { en: 'Failed', ar: 'فشل', cls: 'audit-outcome-failed' },
    partial: { en: 'Saved, not applied', ar: 'حُفظ ولم يُطبّق', cls: 'audit-outcome-partial' },
    aborted: { en: 'Cancelled', ar: 'أُلغي', cls: 'audit-outcome-aborted' }
};

const VERBS = {
    create: ['added', 'أضاف'],
    update: ['updated', 'عدّل'],
    delete: ['deleted', 'حذف'],
    action: ['ran', 'نفّذ'],
    logout: ['signed out', 'سجّل الخروج'],
    reveal: ['revealed', 'كشف']
};

const pick = (pair, lang) => (lang === 'ar' ? pair[1] : pair[0]);

function humanize(key) {
    const text = String(key || '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
    return text ? text.charAt(0).toUpperCase() + text.slice(1) : '';
}

function fieldLabel(key, lang) {
    const known = FIELDS[String(key).toLowerCase()];
    return known ? pick(known, lang) : humanize(key);
}

function display(value) {
    if (value === null || value === undefined || value === '') return '—';
    if (Array.isArray(value)) return value.length ? value.join(', ') : '—';
    if (typeof value === 'object') return JSON.stringify(value);
    return String(value);
}

function parseRoute(route) {
    const parts = String(route || '').split('/').filter(Boolean);
    const literal = parts.filter((p) => !p.startsWith(':'));
    // Skip transport prefixes: api, admin, v1 …
    const meaningful = literal.filter((p) => !/^(api|admin|v\d+)$/i.test(p));
    let resourceKey = null;
    for (let i = meaningful.length - 1; i >= 0; i -= 1) {
        if (RESOURCES[meaningful[i].toLowerCase()]) { resourceKey = meaningful[i].toLowerCase(); break; }
    }
    const last = parts[parts.length - 1] || '';
    // A trailing literal after the resource (".../dongles/:id/restart") is an action.
    let action = null;
    if (last && !last.startsWith(':') && resourceKey && last.toLowerCase() !== resourceKey && !RESOURCES[last.toLowerCase()]) {
        action = last;
    }
    if (!resourceKey) resourceKey = meaningful[meaningful.length - 1] ? meaningful[meaningful.length - 1].toLowerCase() : '';
    return { resourceKey, action };
}

function targetText(target) {
    if (!target || typeof target !== 'object') return '';
    const values = Object.values(target).filter((v) => v !== null && v !== undefined && v !== '');
    return values.map(String).join(' · ');
}

/**
 * @param {object} entry  an audit entry from listUserActionAudit
 * @param {'en'|'ar'} lang
 */
function describeAuditEntry(entry, lang = 'en') {
    const e = entry || {};
    const method = String(e.method || '').toUpperCase();
    const route = String(e.route || '');
    const { resourceKey, action } = parseRoute(route);
    const resource = RESOURCES[resourceKey] ? pick(RESOURCES[resourceKey], lang) : humanize(resourceKey);
    const target = targetText(e.target);

    let verbKey = 'update';
    if (/\/logout\/?$/.test(route) || route === '/logout') verbKey = 'logout';
    else if (/\/reveal\/?$/.test(route)) verbKey = 'reveal';
    else if (action && method === 'POST') verbKey = 'action';
    else if (method === 'DELETE') verbKey = 'delete';
    else if (method === 'POST') verbKey = e.target ? 'update' : 'create';

    let subject = [resource, target].filter(Boolean).join(' ');
    if (verbKey === 'action') {
        const actionText = humanize(action).toLowerCase();
        subject = lang === 'ar' ? `«${actionText}» على ${subject}` : `“${actionText}” on ${subject}`;
    }
    if (verbKey === 'logout') subject = '';

    const changes = e.changes && typeof e.changes === 'object' ? e.changes : {};
    const before = changes.before && typeof changes.before === 'object' ? changes.before : null;
    const hasAfter = Object.prototype.hasOwnProperty.call(changes, 'after');
    const after = changes.after && typeof changes.after === 'object' ? changes.after : null;

    // Fields that changed, from the before/after snapshot of the item.
    const diff = [];
    if (before || after) {
        const keys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
        keys.forEach((key) => {
            diff.push({ label: fieldLabel(key, lang), before: display(before ? before[key] : null), after: display(after ? after[key] : null) });
        });
    }
    const removed = Boolean(before && hasAfter && changes.after === null);

    // Without a snapshot, show what was submitted (redacted values stay redacted).
    const submitted = Object.keys(changes)
        .filter((key) => key !== 'before' && key !== 'after')
        .map((key) => ({ label: fieldLabel(key, lang), value: display(changes[key]) }));

    const outcome = OUTCOMES[e.outcome] || { en: humanize(e.outcome) || 'Unknown', ar: humanize(e.outcome) || 'غير معروف', cls: '' };
    return {
        actor: e.actor || (lang === 'ar' ? 'غير معروف' : 'Unknown'),
        verb: pick(VERBS[verbKey], lang),
        subject,
        outcome: { label: lang === 'ar' ? outcome.ar : outcome.en, cls: outcome.cls },
        diff,
        removed,
        submitted
    };
}

module.exports = { describeAuditEntry };
