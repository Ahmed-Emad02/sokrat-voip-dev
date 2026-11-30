function openTimeModal() {
    document.getElementById('settingsMenu').classList.remove('visible', 'opacity-100', 'scale-100');
    document.getElementById('settingsMenu').classList.add('invisible', 'opacity-0', 'scale-95');
    document.getElementById('settingsMenu').style.pointerEvents = 'none';
    document.getElementById('timeModal').classList.remove('opacity-0', 'invisible');
    document.getElementById('timeModal').style.pointerEvents = 'auto';
    document.getElementById('timeModalFooter').style.display = 'none';
    document.getElementById('timeModalBody').innerHTML = '<div class="text-center py-8 text-[var(--text-muted)] text-xs"><svg class="animate-spin inline-block w-5 h-5 mr-2" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10" stroke-dasharray="31.4 31.4" stroke-linecap="round"/></svg> ' + sidebarEscapeHtml(SIDEBAR_I18N.loadingTimezone) + '</div>';
    loadTimeSettings();
}

function closeTimeModal() {
    document.getElementById('timeModal').classList.add('opacity-0', 'invisible');
    document.getElementById('timeModal').style.pointerEvents = 'none';
}

async function loadTimeSettings() {
    try {
        const resp = await fetch('/api/settings/time');
        const data = await resp.json();
        if (!data.success) throw new Error(data.error);
        renderTimeModal(data);
    } catch (e) {
        document.getElementById('timeModalBody').innerHTML = '<div class="text-center text-red-400 text-sm py-8">Failed to load: ' + e.message + '</div>';
    }
}

let currentTimezone = '';
let currentNtp = false;
let initialManualDate = '';
let initialManualTime = '';

function renderTimeModal(data) {
    currentTimezone = data.timezone;
    currentNtp = data.ntpActive;
    if (data.timezone) window.serverTimezone = data.timezone;
    if (data.timestamp) window.serverTimeOffset = data.timestamp - Date.now();
    updateClock();

    var tzOptions = data.timezoneList.map(function(tz) {
        var sel = tz === data.timezone ? 'selected' : '';
        return '<option value="' + tz + '" ' + sel + '>' + tz + '</option>';
    }).join('');

    var ntpChecked = data.ntpActive ? 'checked' : '';
    var manualDisabled = data.ntpActive ? 'disabled' : '';

    var now = new Date(data.timestamp);
    var dateStr = '';
    var timeStr = '';
    try {
        var fmt = new Intl.DateTimeFormat('en-CA', {
            timeZone: data.timezone || window.serverTimezone || undefined,
            year: 'numeric', month: '2-digit', day: '2-digit',
            hour: '2-digit', minute: '2-digit', hour12: false
        });
        var parts = fmt.formatToParts(now);
        var pMap = {};
        for (var i = 0; i < parts.length; i++) pMap[parts[i].type] = parts[i].value;
        dateStr = pMap.year + '-' + pMap.month + '-' + pMap.day;
        timeStr = pMap.hour + ':' + pMap.minute;
    } catch (_) {
        dateStr = now.getFullYear() + '-' + String(now.getMonth()+1).padStart(2,'0') + '-' + String(now.getDate()).padStart(2,'0');
        timeStr = String(now.getHours()).padStart(2,'0') + ':' + String(now.getMinutes()).padStart(2,'0');
    }
    initialManualDate = dateStr;
    initialManualTime = timeStr;

    var html =
        '<div class="flex items-center justify-between p-3 rounded-lg bg-[var(--bg-card)] border border-[var(--border-primary)]">' +
            '<span class="text-xs font-bold text-[var(--text-secondary)] uppercase tracking-wider">' + sidebarEscapeHtml(SIDEBAR_I18N.currentTime) + '</span>' +
            '<span class="text-sm font-mono text-[var(--text-primary)] font-bold" id="timeDisplay">' + data.localTime + '</span>' +
        '</div>' +

        '<div>' +
            '<label for="tzSearch" class="block text-xs font-bold text-[var(--text-secondary)] uppercase tracking-wider mb-1.5">' + sidebarEscapeHtml(SIDEBAR_I18N.timezone) + '</label>' +
            '<div class="relative">' +
                '<input type="text" id="tzSearch" oninput="filterTimezones()" placeholder="' + sidebarEscapeHtml(SIDEBAR_I18N.searchTimezone) + '" class="w-full px-3 py-2 rounded-lg text-sm bg-[var(--bg-card)] text-[var(--text-primary)] border border-[var(--border-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--accent-color)] transition mb-1.5">' +
                '<select id="timezoneSelect" size="6" class="w-full px-2 py-1 rounded-lg text-sm bg-[var(--bg-card)] text-[var(--text-primary)] border border-[var(--border-primary)] focus:outline-none focus:border-[var(--accent-color)] transition" style="scrollbar-width:thin">' + tzOptions + '</select>' +
            '</div>' +
        '</div>' +

        '<div class="flex items-center justify-between p-3 rounded-lg bg-[var(--bg-card)] border border-[var(--border-primary)]">' +
            '<div>' +
                '<span class="text-xs font-bold text-[var(--text-secondary)] uppercase tracking-wider">' + sidebarEscapeHtml(SIDEBAR_I18N.ntpSync) + '</span>' +
                '<p class="text-[10px] text-[var(--text-muted)] mt-0.5">' + (data.ntpActive ? 'Active' : 'Inactive') + '</p>' +
            '</div>' +
            '<label class="relative inline-flex items-center cursor-pointer">' +
                '<input type="checkbox" id="ntpToggle" onchange="onNtpToggle()" class="sr-only peer" ' + ntpChecked + '>' +
                '<div class="w-9 h-5 rounded-full bg-[var(--bg-card)] border border-[var(--border-primary)] peer-checked:bg-[var(--accent-color)]/40 peer-checked:border-[var(--accent-color)] transition after:content-[\'\'] after:absolute after:top-0.5 after:left-0.5 after:w-3.5 after:h-3.5 after:rounded-full after:bg-[var(--text-secondary)] after:transition-all peer-checked:after:translate-x-full peer-checked:after:bg-white"></div>' +
            '</label>' +
        '</div>' +

        '<div id="manualTimeSection" class="space-y-3 p-3 rounded-lg bg-[var(--bg-card)] border border-[var(--border-primary)] ' + (data.ntpActive ? 'opacity-40' : '') + '">' +
            '<span class="text-xs font-bold text-[var(--text-secondary)] uppercase tracking-wider">' + sidebarEscapeHtml(SIDEBAR_I18N.setManually) + '</span>' +
            '<div class="flex gap-3">' +
                '<div class="flex-1">' +
                    '<label for="manualDate" class="block text-[10px] font-bold text-[var(--text-muted)] uppercase tracking-wider mb-1">' + sidebarEscapeHtml(SIDEBAR_I18N.dateLabel) + '</label>' +
                    '<input type="date" id="manualDate" value="' + dateStr + '" ' + manualDisabled + ' class="w-full px-3 py-2 rounded-lg text-sm bg-[var(--bg-card)] text-[var(--text-primary)] border border-[var(--border-primary)] focus:outline-none focus:border-[var(--accent-color)] transition">' +
                '</div>' +
                '<div class="flex-1">' +
                    '<label for="manualTime" class="block text-[10px] font-bold text-[var(--text-muted)] uppercase tracking-wider mb-1">' + sidebarEscapeHtml(SIDEBAR_I18N.timeLabel) + '</label>' +
                    '<input type="time" id="manualTime" value="' + timeStr + '" ' + manualDisabled + ' class="w-full px-3 py-2 rounded-lg text-sm bg-[var(--bg-card)] text-[var(--text-primary)] border border-[var(--border-primary)] focus:outline-none focus:border-[var(--accent-color)] transition">' +
                '</div>' +
            '</div>' +
        '</div>';

    document.getElementById('timeModalBody').innerHTML = html;
    document.getElementById('timeModalFooter').style.display = 'flex';
}

const STT_PROVIDER_DEFAULTS = {
    elevenlabs: {
        model: 'scribe_v3',
        url: 'https://api.elevenlabs.io/v1/speech-to-text'
    }
};

function onSttProviderChange(applyDefaults = true) {
    const provider = document.getElementById('sttProvider')?.value;
    const modelEl = document.getElementById('sttModel');
    const urlEl = document.getElementById('sttApiUrl');
    const def = STT_PROVIDER_DEFAULTS.elevenlabs;
    if (applyDefaults && modelEl) modelEl.value = def.model;
    if (applyDefaults && urlEl) urlEl.value = def.url;
    const keyGroup = document.getElementById('sttApiKeyGroup');
    if (keyGroup) keyGroup.style.display = '';
}
window.onSttProviderChange = onSttProviderChange;

function togglePasswordVisibility(inputId) {
    const input = document.getElementById(inputId);
    if (!input) return;
    input.type = input.type === 'password' ? 'text' : 'password';
}
window.togglePasswordVisibility = togglePasswordVisibility;

function openSttApiKeyModal() {
    const menu = document.getElementById('settingsMenu');
    if (menu) {
        menu.classList.remove('visible', 'opacity-100', 'scale-100');
        menu.classList.add('invisible', 'opacity-0', 'scale-95');
        menu.style.pointerEvents = 'none';
    }
    const modal = document.getElementById('sttApiKeyModal');
    if (modal) {
        modal.classList.remove('opacity-0', 'invisible', 'hidden');
        modal.style.setProperty('display', 'flex', 'important');
        modal.setAttribute('aria-hidden', 'false');
        modal.style.pointerEvents = 'auto';
    }
    loadSttSettings();
}
window.openSttApiKeyModal = openSttApiKeyModal;

function closeSttApiKeyModal() {
    const modal = document.getElementById('sttApiKeyModal');
    if (modal) {
        modal.classList.add('opacity-0', 'invisible', 'hidden');
        modal.style.setProperty('display', 'none', 'important');
        modal.setAttribute('aria-hidden', 'true');
        modal.style.pointerEvents = 'none';
    }
}
window.closeSttApiKeyModal = closeSttApiKeyModal;

let sttHasSavedKey = false;

async function loadSttSettings() {
    const enabledEl = document.getElementById('sttEnabled');
    const providerEl = document.getElementById('sttProvider');
    const keyEl = document.getElementById('sttApiKey');
    const modelEl = document.getElementById('sttModel');
    const urlEl = document.getElementById('sttApiUrl');
    const langEl = document.getElementById('sttLanguage');
    const promptEl = document.getElementById('sttPrompt');
    const callsEl = document.getElementById('sttTranscribeCalls');
    const vmEl = document.getElementById('sttTranscribeVoicemails');
    const minDurEl = document.getElementById('sttMinDuration');
    const overviewBadge = document.getElementById('sttOverviewStatusBadge');
    const overviewProvider = document.getElementById('sttOverviewProvider');
    const overviewLang = document.getElementById('sttOverviewLanguage');
    const overviewTriggers = document.getElementById('sttOverviewTriggers');
    if (!enabledEl || !providerEl) return;

    try {
        const res = await fetch('/api/config/stt');
        const data = await res.json();
        if (data.success && data.settings) {
            const s = data.settings;
            enabledEl.value = String(s.enabled ? 1 : 0);
            providerEl.value = 'elevenlabs';
            sttHasSavedKey = Number(s.has_api_key) === 1;
            if (keyEl) keyEl.value = '';
            const keyState = document.getElementById('sttKeyState');
            if (keyState) keyState.textContent = sttHasSavedKey ? (isRtlLang() ? 'مفتاح محفوظ' : 'Saved key') : (isRtlLang() ? 'لا يوجد مفتاح' : 'No saved key');
            if (modelEl) modelEl.value = 'scribe_v3';
            if (urlEl) urlEl.value = 'https://api.elevenlabs.io/v1/speech-to-text';
            if (langEl) langEl.value = s.language || 'ar';
            if (promptEl && s.prompt !== undefined) promptEl.value = s.prompt || '';
            if (callsEl) callsEl.value = String(s.transcribe_calls ? 1 : 0);
            if (vmEl) vmEl.value = String(s.transcribe_voicemails ? 1 : 0);
            if (minDurEl) minDurEl.value = String(s.min_duration_sec || 3);

            // Update overview card if present on page
            if (overviewBadge) {
                if (!s.enabled) {
                    overviewBadge.textContent = isRtlLang() ? 'معطل' : 'Disabled';
                    overviewBadge.className = 'px-2 py-0.5 text-[10px] font-mono font-bold rounded bg-zinc-500/10 text-zinc-400 border border-zinc-500/20';
                } else if (!s.has_api_key) {
                    overviewBadge.textContent = isRtlLang() ? 'مطلوب مفتاح API' : 'API Key Required';
                    overviewBadge.className = 'px-2 py-0.5 text-[10px] font-mono font-bold rounded bg-amber-500/10 text-amber-400 border border-amber-500/20';
                } else {
                    overviewBadge.textContent = 'ELEVENLABS Active';
                    overviewBadge.className = 'px-2 py-0.5 text-[10px] font-mono font-bold rounded bg-emerald-500/10 text-emerald-400 border border-emerald-500/20';
                }
            }
            if (overviewProvider) {
                overviewProvider.textContent = `ELEVENLABS: scribe_v3`;
            }
            onSttProviderChange(false);
            [enabledEl, providerEl, langEl, callsEl, vmEl, minDurEl].forEach(el => {
                if (el && typeof el._customSync === 'function') el._customSync();
            });
            if (overviewLang) {
                overviewLang.textContent = s.language === 'ar' ? (isRtlLang() ? 'العربية' : 'Arabic') : (s.language === 'en' ? 'English' : (isRtlLang() ? 'كشف تلقائي' : 'Auto-Detect'));
            }
            if (overviewTriggers) {
                const trC = s.transcribe_calls;
                const trV = s.transcribe_voicemails;
                if (trC && trV) overviewTriggers.textContent = isRtlLang() ? 'مفعل للمكالمات والبريد الصوتي' : 'Calls & Voicemails';
                else if (trC) overviewTriggers.textContent = isRtlLang() ? 'المكالمات فقط' : 'Calls Only';
                else if (trV) overviewTriggers.textContent = isRtlLang() ? 'البريد الصوتي فقط' : 'Voicemails Only';
                else overviewTriggers.textContent = isRtlLang() ? 'يدوي فقط' : 'Manual Only';
            }
        }
    } catch (_) {}
}
window.loadSttSettings = loadSttSettings;

async function saveSttSettings() {
    const enabledEl = document.getElementById('sttEnabled');
    const providerEl = document.getElementById('sttProvider');
    const keyEl = document.getElementById('sttApiKey');
    const modelEl = document.getElementById('sttModel');
    const urlEl = document.getElementById('sttApiUrl');
    const langEl = document.getElementById('sttLanguage');
    const promptEl = document.getElementById('sttPrompt');
    const callsEl = document.getElementById('sttTranscribeCalls');
    const vmEl = document.getElementById('sttTranscribeVoicemails');
    const minDurEl = document.getElementById('sttMinDuration');
    if (!enabledEl || !providerEl) return;

    try {
        const payload = {
            enabled: enabledEl.value === '1' ? 1 : 0,
            provider: 'elevenlabs',
            api_key: keyEl ? keyEl.value : '',
            api_url: urlEl ? urlEl.value : '',
            model_name: 'scribe_v3',
            language: langEl ? langEl.value : 'auto',
            prompt: promptEl ? promptEl.value : '',
            transcribe_calls: callsEl.value === '1' ? 1 : 0,
            transcribe_voicemails: vmEl.value === '1' ? 1 : 0,
            min_duration_sec: parseInt(minDurEl.value, 10) || 3,
        };
        const res = await fetch('/api/config/stt', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (data.success) {
            showToast(isRtlLang() ? 'تم حفظ إعدادات تحويل الصوت إلى نص.' : 'Speech-to-Text settings saved successfully.', 'success');
        } else {
            showToast(data.error || 'Failed to save STT settings', 'error');
        }
    } catch (e) {
        showToast('Error saving STT settings: ' + e.message, 'error');
    }
}
window.saveSttSettings = saveSttSettings;

async function executeSaveSidebarSttSettings(e) {
    if (e) e.preventDefault();
    await saveSttSettings();
    closeSttApiKeyModal();
    loadSttSettings();
    return false;
}
window.executeSaveSidebarSttSettings = executeSaveSidebarSttSettings;

async function testSttApiConnection() {
    const providerEl = document.getElementById('sttProvider');
    const keyEl = document.getElementById('sttApiKey');
    const modelEl = document.getElementById('sttModel');
    const urlEl = document.getElementById('sttApiUrl');
    const langEl = document.getElementById('sttLanguage');
    const promptEl = document.getElementById('sttPrompt');
    const btnText = document.getElementById('testSttBtnText');
    // The server can test the saved key when the field is blank.

    const origText = btnText ? btnText.textContent : '';
    if (btnText) btnText.textContent = isRtlLang() ? 'جاري التحقق...' : 'Testing...';

    try {
        const res = await fetch('/api/config/stt/test-connection', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                provider: 'elevenlabs',
                api_key: keyEl ? keyEl.value.trim() : '',
                api_url: urlEl ? urlEl.value.trim() : '',
                model_name: 'scribe_v3',
                language: langEl ? langEl.value : 'auto',
                prompt: promptEl ? promptEl.value : ''
            })
        });
        const data = await res.json();
        if (data.success) {
            showToast(isRtlLang() ? `تم التحقق بنجاح! المحرك يعمل (${data.latencyMs}ms).` : `Success! STT engine verified (${data.latencyMs}ms).`, 'success');
        } else {
            showToast(data.error || 'API validation failed', 'error');
        }
    } catch (e) {
        showToast('Error testing connection: ' + e.message, 'error');
    } finally {
        if (btnText) btnText.textContent = origText;
    }
}
window.testSttApiConnection = testSttApiConnection;

function openDefaultFiltersModal() {
    const menu = document.getElementById('settingsMenu');
    if (menu) {
        menu.classList.remove('visible', 'opacity-100', 'scale-100');
        menu.classList.add('invisible', 'opacity-0', 'scale-95');
        menu.style.pointerEvents = 'none';
    }
    const modal = document.getElementById('defaultFiltersModal');
    if (modal) {
        modal.classList.remove('opacity-0', 'invisible', 'hidden');
        modal.style.setProperty('display', 'flex', 'important');
        modal.setAttribute('aria-hidden', 'false');
        modal.style.pointerEvents = 'auto';
    }
    loadDefaultFiltersSettings();
}
window.openDefaultFiltersModal = openDefaultFiltersModal;

function closeDefaultFiltersModal() {
    const modal = document.getElementById('defaultFiltersModal');
    if (modal) {
        modal.classList.add('opacity-0', 'invisible', 'hidden');
        modal.style.setProperty('display', 'none', 'important');
        modal.setAttribute('aria-hidden', 'true');
        modal.style.pointerEvents = 'none';
    }
}
window.closeDefaultFiltersModal = closeDefaultFiltersModal;

async function loadDefaultFiltersSettings() {
    try {
        const res = await fetch('/api/user/default-filters');
        const data = await res.json();
        if (data.success && data.filters) {
            const f = data.filters;
            const d = f.dashboard || {};
            const c = f.cdr || {};
            if (document.getElementById('defDashDatePreset')) document.getElementById('defDashDatePreset').value = d.datePreset || 'today';
            if (document.getElementById('defDashTargetExt')) document.getElementById('defDashTargetExt').value = Array.isArray(d.targetExtension) ? (d.targetExtension[0] || 'ALL') : (d.targetExtension || 'ALL');
            if (document.getElementById('defDashStatus')) document.getElementById('defDashStatus').value = Array.isArray(d.statusFilter) ? (d.statusFilter[0] || 'ALL') : (d.statusFilter || 'ALL');
            if (document.getElementById('defDashDirection')) document.getElementById('defDashDirection').value = d.directionFilter || 'ALL';
            if (document.getElementById('defDashScope')) document.getElementById('defDashScope').value = d.callScopeFilter || 'ALL';

            if (document.getElementById('defCdrDatePreset')) document.getElementById('defCdrDatePreset').value = c.datePreset || 'today';
            if (document.getElementById('defCdrTargetExt')) document.getElementById('defCdrTargetExt').value = Array.isArray(c.targetExtension) ? (c.targetExtension[0] || 'ALL') : (c.targetExtension || 'ALL');
            if (document.getElementById('defCdrStatus')) document.getElementById('defCdrStatus').value = Array.isArray(c.statusFilter) ? (c.statusFilter[0] || 'ALL') : (c.statusFilter || 'ALL');
            if (document.getElementById('defCdrDirection')) document.getElementById('defCdrDirection').value = c.directionFilter || 'ALL';
            if (document.getElementById('defCdrScope')) document.getElementById('defCdrScope').value = c.callScopeFilter || 'ALL';
            if (document.getElementById('defCdrPerPage')) document.getElementById('defCdrPerPage').value = String(c.perPage || 25);
        }
    } catch (_) {}
}
window.loadDefaultFiltersSettings = loadDefaultFiltersSettings;

function resetDefaultFiltersForm() {
    if (document.getElementById('defDashDatePreset')) document.getElementById('defDashDatePreset').value = 'today';
    if (document.getElementById('defDashTargetExt')) document.getElementById('defDashTargetExt').value = 'ALL';
    if (document.getElementById('defDashStatus')) document.getElementById('defDashStatus').value = 'ALL';
    if (document.getElementById('defDashDirection')) document.getElementById('defDashDirection').value = 'ALL';
    if (document.getElementById('defDashScope')) document.getElementById('defDashScope').value = 'ALL';

    if (document.getElementById('defCdrDatePreset')) document.getElementById('defCdrDatePreset').value = 'today';
    if (document.getElementById('defCdrTargetExt')) document.getElementById('defCdrTargetExt').value = 'ALL';
    if (document.getElementById('defCdrStatus')) document.getElementById('defCdrStatus').value = 'ALL';
    if (document.getElementById('defCdrDirection')) document.getElementById('defCdrDirection').value = 'ALL';
    if (document.getElementById('defCdrScope')) document.getElementById('defCdrScope').value = 'ALL';
    if (document.getElementById('defCdrPerPage')) document.getElementById('defCdrPerPage').value = '25';
}
window.resetDefaultFiltersForm = resetDefaultFiltersForm;

async function executeSaveDefaultFilters(e) {
    if (e) e.preventDefault();
    try {
        const payload = {
            dashboard: {
                datePreset: document.getElementById('defDashDatePreset')?.value || 'today',
                targetExtension: [document.getElementById('defDashTargetExt')?.value || 'ALL'],
                statusFilter: [document.getElementById('defDashStatus')?.value || 'ALL'],
                directionFilter: document.getElementById('defDashDirection')?.value || 'ALL',
                callScopeFilter: document.getElementById('defDashScope')?.value || 'ALL'
            },
            cdr: {
                datePreset: document.getElementById('defCdrDatePreset')?.value || 'today',
                targetExtension: [document.getElementById('defCdrTargetExt')?.value || 'ALL'],
                statusFilter: [document.getElementById('defCdrStatus')?.value || 'ALL'],
                directionFilter: document.getElementById('defCdrDirection')?.value || 'ALL',
                callScopeFilter: document.getElementById('defCdrScope')?.value || 'ALL',
                perPage: parseInt(document.getElementById('defCdrPerPage')?.value || '25', 10) || 25
            }
        };
        const res = await fetch('/api/user/default-filters', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (data.success) {
            showToast(isRtlLang() ? 'تم حفظ الفلاتر الافتراضية بنجاح.' : 'Default filter preferences saved successfully.', 'success');
            closeDefaultFiltersModal();
        } else {
            showToast(data.error || 'Failed to save default filters', 'error');
        }
    } catch (err) {
        showToast('Error: ' + err.message, 'error');
    }
    return false;
}
window.executeSaveDefaultFilters = executeSaveDefaultFilters;

function filterTimezones() {
    var query = document.getElementById('tzSearch').value.toLowerCase();
    var select = document.getElementById('timezoneSelect');
    var options = select.options;
    for (var i = 0; i < options.length; i++) {
        var text = options[i].text.toLowerCase();
        options[i].style.display = text.indexOf(query) > -1 ? '' : 'none';
    }
    // Select first visible
    for (var i = 0; i < options.length; i++) {
        if (options[i].style.display !== 'none') {
            select.value = options[i].value;
            break;
        }
    }
}

function onNtpToggle() {
    var ntpOn = document.getElementById('ntpToggle').checked;
    document.getElementById('manualDate').disabled = ntpOn;
    document.getElementById('manualTime').disabled = ntpOn;
    document.getElementById('manualTimeSection').style.opacity = ntpOn ? '0.4' : '1';
}

async function saveTimeSettings() {
    var btn = document.getElementById('timeSaveBtn');
    var origText = btn.textContent;
    btn.textContent = (SIDEBAR_I18N.saving || 'Saving...');
    btn.disabled = true;

    var body = {};
    var tzSelect = document.getElementById('timezoneSelect');
    if (tzSelect) {
        var newTz = tzSelect.value;
        if (newTz !== currentTimezone) body.timezone = newTz;
    }

    var ntpCheckbox = document.getElementById('ntpToggle');
    var newNtp = ntpCheckbox ? ntpCheckbox.checked : currentNtp;
    if (newNtp !== currentNtp) body.ntp = newNtp;

    var isManualActive = (!newNtp);
    if (isManualActive) {
        var manualDate = document.getElementById('manualDate');
        var manualTime = document.getElementById('manualTime');
        if (manualDate && manualTime) {
            var dateChanged = manualDate.value !== initialManualDate;
            var timeChanged = manualTime.value !== initialManualTime;
            if (dateChanged || timeChanged) {
                body.manualDate = manualDate.value;
                body.manualTime = manualTime.value;
            }
        }
    }

    if (Object.keys(body).length === 0) {
        btn.textContent = origText;
        btn.disabled = false;
        closeTimeModal();
        return;
    }

    try {
        var resp = await fetch('/api/settings/time', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        });
        var data = await resp.json();
        btn.textContent = origText;
        btn.disabled = false;
        if (data.success) {
            if (data.timezone) window.serverTimezone = data.timezone;
            if (data.timestamp) window.serverTimeOffset = data.timestamp - Date.now();
            updateClock();
            if (typeof window.showToast === 'function') window.showToast((SIDEBAR_I18N.savedSuccess || 'Saved successfully'), 'success');
            closeTimeModal();
        } else {
            if (typeof window.showToast === 'function') window.showToast(data.error || (SIDEBAR_I18N.saveFailed || 'Failed to save'), 'error');
        }
    } catch (e) {
        btn.textContent = origText;
        btn.disabled = false;
        if (typeof window.showToast === 'function') window.showToast((SIDEBAR_I18N.saveFailed || 'Failed to save'), 'error');
    }
}

function copyAddr(btn) {
    var span = btn.parentElement.querySelector('span.font-mono');
    if (!span) return;
    var text = span.textContent.trim();
    if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).catch(function(){});
    }
    var range = document.createRange();
    range.selectNodeContents(span);
    var sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    var orig = btn.innerHTML;
    btn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#22c55e" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg>';
    setTimeout(function() { btn.innerHTML = orig; }, 1500);
}

function addrRow(label, value) {
    var copySvg = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
    return '<div class="flex items-center gap-2 text-xs text-[var(--text-muted)] pl-5 py-1">' +
        '<span class="text-[11px] uppercase tracking-wider font-bold text-[var(--text-muted)]">' + label + ':</span>' +
        '<span class="text-sm font-mono text-[var(--text-secondary)] tracking-tight">' + value + '</span>' +
        '<button onclick="copyAddr(this)" class="ml-auto p-0.5 rounded hover:bg-[var(--bg-hover)] transition cursor-pointer opacity-40 hover:opacity-100" title="Copy ' + label + '">' + copySvg + '</button></div>';
}

function openSmtpModal() {
    document.getElementById('settingsMenu').classList.remove('visible', 'opacity-100', 'scale-100');
    document.getElementById('settingsMenu').classList.add('invisible', 'opacity-0', 'scale-95');
    document.getElementById('settingsMenu').style.pointerEvents = 'none';
    document.getElementById('smtpModal').classList.remove('opacity-0', 'invisible');
    document.getElementById('smtpModal').style.pointerEvents = 'auto';
    loadSmtpSettings();
}

function closeSmtpModal() {
    document.getElementById('smtpModal').classList.add('opacity-0', 'invisible');
    document.getElementById('smtpModal').style.pointerEvents = 'none';
}

async function loadSmtpSettings() {
    try {
        const resp = await fetch('/api/settings/smtp');
        const data = await resp.json();
        if (data.success) {
            if (data.email) {
                document.getElementById('smtpEmail').value = data.email;
            }
            if (data.hasPassword) {
                document.getElementById('smtpPassword').placeholder = '\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022 (Saved)';
                document.getElementById('smtpPassword').value = '';
                document.getElementById('smtpPassword').required = false;
            } else {
                document.getElementById('smtpPassword').placeholder = 'App Password';
                document.getElementById('smtpPassword').required = true;
            }
        }
    } catch (e) {
        console.error('Failed to load SMTP settings:', e);
    }
}

async function saveSmtpSettings(event) {
    event.preventDefault();
    const email = document.getElementById('smtpEmail').value;
    const password = document.getElementById('smtpPassword').value;
    const msgEl = document.getElementById('smtpStatusMsg');

    msgEl.classList.remove('hidden');
    msgEl.className = 'text-xs text-zinc-400 text-center';
    msgEl.textContent = 'Saving...';

    try {
        const resp = await fetch('/api/settings/smtp', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, password })
        });
        const data = await resp.json();
        if (data.success) {
            msgEl.className = 'text-xs text-green-400 text-center';
            msgEl.textContent = 'Saved successfully!';
            document.getElementById('smtpPassword').value = '';
            document.getElementById('smtpPassword').placeholder = '\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022 (Saved)';
            document.getElementById('smtpPassword').required = false;
            if (typeof window.showToast === 'function') {
                window.showToast('SMTP settings saved', 'success');
            }
            setTimeout(closeSmtpModal, 1200);
        } else {
            msgEl.className = 'text-xs text-red-400 text-center';
            msgEl.textContent = data.error || 'Failed to save settings.';
        }
    } catch (e) {
        msgEl.className = 'text-xs text-red-400 text-center';
        msgEl.textContent = 'Error saving settings.';
    }
}

function openIssabelAutoLogin() {
    window.open('http://' + window.location.hostname + ':3000/sokrat_sso.php', '_blank', 'noopener,noreferrer');
}
window.openIssabelAutoLogin = openIssabelAutoLogin;

function openAlertsModal() {
    const menu = document.getElementById('settingsMenu');
    if (menu) {
        menu.classList.remove('visible', 'opacity-100', 'scale-100');
        menu.classList.add('invisible', 'opacity-0', 'scale-95');
        menu.style.pointerEvents = 'none';
    }
    const modal = document.getElementById('alertsModal');
    if (modal) {
        modal.classList.remove('opacity-0', 'invisible');
        modal.style.pointerEvents = 'auto';
    }
    loadAlertsSettings();
}
window.openAlertsModal = openAlertsModal;

function closeAlertsModal() {
    const modal = document.getElementById('alertsModal');
    if (modal) {
        modal.classList.add('opacity-0', 'invisible');
        modal.style.pointerEvents = 'none';
    }
}
window.closeAlertsModal = closeAlertsModal;

async function loadAlertsSettings() {
    try {
        const resp = await fetch('/api/settings/alerts');
        const data = await resp.json();
        if (data.success) {
            const tgEl = document.getElementById('alertTelegramEnabled');
            if (tgEl) tgEl.checked = Boolean(data.telegram_enabled);
            const tokenEl = document.getElementById('alertTelegramBotToken');
            if (tokenEl) tokenEl.value = data.telegram_bot_token || '';
            const chatEl = document.getElementById('alertTelegramChatId');
            if (chatEl) chatEl.value = data.telegram_chat_id || '';
            const emEl = document.getElementById('alertEmailEnabled');
            if (emEl) emEl.checked = Boolean(data.email_enabled);
            const recEl = document.getElementById('alertEmailRecipients');
            if (recEl) recEl.value = data.email_recipients || '';
            const hcEl = document.getElementById('alertHealthchecksUrl');
            if (hcEl) hcEl.value = data.healthchecks_url || '';
            const arEl = document.getElementById('alertAutoRestart');
            if (arEl) arEl.checked = data.auto_restart !== false;
            const ciEl = document.getElementById('alertCheckInterval');
            if (ciEl) ciEl.value = String(data.check_interval_sec || 30);

            const services = data.monitored_services || ['asterisk', 'database', 'sokrat-voip', 'httpd'];
            const sAst = document.getElementById('srvAsterisk');
            if (sAst) sAst.checked = services.includes('asterisk');
            const sDb = document.getElementById('srvDatabase');
            if (sDb) sDb.checked = services.includes('database');
            const sVoip = document.getElementById('srvSokratVoip');
            if (sVoip) sVoip.checked = services.includes('sokrat-voip');
            const sHttp = document.getElementById('srvHttpd');
            if (sHttp) sHttp.checked = services.includes('httpd');
        }
    } catch (e) {
        console.error('Failed to load alert settings:', e);
    }
}

async function saveAlertsSettings(event) {
    if (event) event.preventDefault();
    const msgEl = document.getElementById('alertsStatusMsg');
    if (msgEl) {
        msgEl.classList.remove('hidden');
        msgEl.className = 'text-xs text-zinc-400 text-center py-1';
        msgEl.textContent = 'Saving alert configuration...';
    }

    const monitored_services = [];
    const sAst = document.getElementById('srvAsterisk');
    if (sAst && sAst.checked) monitored_services.push('asterisk');
    const sDb = document.getElementById('srvDatabase');
    if (sDb && sDb.checked) monitored_services.push('database');
    const sVoip = document.getElementById('srvSokratVoip');
    if (sVoip && sVoip.checked) monitored_services.push('sokrat-voip');
    const sHttp = document.getElementById('srvHttpd');
    if (sHttp && sHttp.checked) monitored_services.push('httpd');

    const payload = {
        telegram_enabled: document.getElementById('alertTelegramEnabled') ? document.getElementById('alertTelegramEnabled').checked : false,
        telegram_bot_token: document.getElementById('alertTelegramBotToken') ? document.getElementById('alertTelegramBotToken').value.trim() : '',
        telegram_chat_id: document.getElementById('alertTelegramChatId') ? document.getElementById('alertTelegramChatId').value.trim() : '',
        email_enabled: document.getElementById('alertEmailEnabled') ? document.getElementById('alertEmailEnabled').checked : false,
        email_recipients: document.getElementById('alertEmailRecipients') ? document.getElementById('alertEmailRecipients').value.trim() : '',
        healthchecks_url: document.getElementById('alertHealthchecksUrl') ? document.getElementById('alertHealthchecksUrl').value.trim() : '',
        auto_restart: document.getElementById('alertAutoRestart') ? document.getElementById('alertAutoRestart').checked : true,
        check_interval_sec: document.getElementById('alertCheckInterval') ? parseInt(document.getElementById('alertCheckInterval').value, 10) || 30 : 30,
        monitored_services
    };

    try {
        const resp = await fetch('/api/settings/alerts', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        const data = await resp.json();
        if (data.success) {
            if (msgEl) {
                msgEl.className = 'text-xs text-emerald-400 text-center py-1';
                msgEl.textContent = 'Alert settings saved successfully!';
            }
            if (typeof window.showToast === 'function') {
                window.showToast('System alerts configured', 'success');
            }
            setTimeout(closeAlertsModal, 1200);
        } else {
            if (msgEl) {
                msgEl.className = 'text-xs text-red-400 text-center py-1';
                msgEl.textContent = data.error || 'Failed to save settings.';
            }
        }
    } catch (e) {
        if (msgEl) {
            msgEl.className = 'text-xs text-red-400 text-center py-1';
            msgEl.textContent = 'Network error while saving settings.';
        }
    }
}

async function testTelegramAlert() {
    const btn = document.getElementById('testTelegramBtn');
    const origText = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = 'Sending...'; }

    const bot_token = document.getElementById('alertTelegramBotToken') ? document.getElementById('alertTelegramBotToken').value.trim() : '';
    const chat_id = document.getElementById('alertTelegramChatId') ? document.getElementById('alertTelegramChatId').value.trim() : '';

    try {
        const resp = await fetch('/api/settings/alerts/test-telegram', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ bot_token, chat_id })
        });
        const data = await resp.json();
        if (data.success) {
            if (typeof window.showToast === 'function') window.showToast('Telegram test sent!', 'success');
            else alert('Telegram test sent successfully!');
        } else {
            alert(data.error || 'Failed to send Telegram test');
        }
    } catch (e) {
        alert('Error connecting to server for Telegram test.');
    } finally {
        if (btn) { btn.disabled = false; btn.textContent = origText; }
    }
}

async function testEmailAlert() {
    const btn = document.getElementById('testEmailBtn');
    const origText = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = 'Sending...'; }

    const recipients = document.getElementById('alertEmailRecipients') ? document.getElementById('alertEmailRecipients').value.trim() : '';

    try {
        const resp = await fetch('/api/settings/alerts/test-email', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ recipients })
        });
        const data = await resp.json();
        if (data.success) {
            if (typeof window.showToast === 'function') window.showToast('Test email sent!', 'success');
            else alert('Test email sent successfully!');
        } else {
            alert(data.error || 'Failed to send test email');
        }
    } catch (e) {
        alert('Error connecting to server for email test.');
    } finally {
        if (btn) { btn.disabled = false; btn.textContent = origText; }
    }
}

async function testHeartbeatPing() {
    const btn = document.getElementById('testHeartbeatBtn');
    const origText = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = 'Pinging...'; }

    const url = document.getElementById('alertHealthchecksUrl') ? document.getElementById('alertHealthchecksUrl').value.trim() : '';

    try {
        const resp = await fetch('/api/settings/alerts/test-heartbeat', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url })
        });
        const data = await resp.json();
        if (data.success) {
            if (typeof window.showToast === 'function') window.showToast('Heartbeat ping OK!', 'success');
            else alert('Ping succeeded: HTTP ' + data.status);
        } else {
            alert(data.error || 'Failed to ping Healthchecks.io');
        }
    } catch (e) {
        alert('Error sending heartbeat test ping.');
    } finally {
        if (btn) { btn.disabled = false; btn.textContent = origText; }
    }
}
// --- WEBHOOK SETTINGS FUNCTIONS ---
function openWebhookModal() {
    const menu = document.getElementById('settingsMenu');
    if (menu) {
        menu.classList.remove('visible', 'opacity-100', 'scale-100');
        menu.classList.add('invisible', 'opacity-0', 'scale-95');
        menu.style.pointerEvents = 'none';
    }
    const modal = document.getElementById('webhookModal');
    if (modal) {
        modal.classList.remove('opacity-0', 'invisible');
        modal.style.pointerEvents = 'auto';
    }
    loadWebhookSettings();
}
window.openWebhookModal = openWebhookModal;

function closeWebhookModal() {
    const modal = document.getElementById('webhookModal');
    if (modal) {
        modal.classList.add('opacity-0', 'invisible');
        modal.style.pointerEvents = 'none';
    }
}
window.closeWebhookModal = closeWebhookModal;

async function loadWebhookSettings() {
    try {
        const resp = await fetch('/api/settings/webhook');
        const data = await resp.json();
        if (data.success) {
            const enEl = document.getElementById('webhookEnabled');
            if (enEl) enEl.checked = Boolean(data.enabled);
            const eventsEl = document.getElementById('webhookCallEventsEnabled');
            if (eventsEl) eventsEl.checked = Boolean(data.call_events_enabled);
            const urlEl = document.getElementById('webhookUrl');
            if (urlEl) urlEl.value = data.url || '';
            const secEl = document.getElementById('webhookSecret');
            if (secEl) {
                secEl.value = '';
                secEl.placeholder = data.secret ? '\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022 (Saved)' : 'Optional HMAC-SHA256 signing key';
                secEl.dataset.secretSaved = data.secret ? '1' : '';
            }
            const clearRow = document.getElementById('webhookSecretClearRow');
            if (clearRow) {
                clearRow.classList.toggle('hidden', !data.secret);
                clearRow.classList.toggle('flex', Boolean(data.secret));
            }
            const clearEl = document.getElementById('webhookSecretClear');
            if (clearEl) clearEl.checked = false;
            renderLastWebhookDelivery(data.last_delivery);
        }
    } catch (e) {
        console.error('Failed to load webhook settings:', e);
    }
}

// The API only ever returns a masked secret, so the dialog can show what the
// last real delivery did: a receiver rejecting unsigned or failing requests
// otherwise stays invisible until someone reads the journal.
function renderLastWebhookDelivery(delivery) {
    const el = document.getElementById('webhookLastDelivery');
    if (!el) return;
    if (!delivery || !delivery.at) { el.classList.add('hidden'); el.textContent = ''; return; }
    const when = new Date(delivery.at).toLocaleString();
    el.classList.remove('hidden');
    el.classList.toggle('text-emerald-400', Boolean(delivery.ok));
    el.classList.toggle('text-red-400', !delivery.ok);
    el.textContent = delivery.ok
        ? `Last delivery: ${delivery.event} OK (HTTP ${delivery.status}) at ${when}`
        : `Last delivery failed: ${delivery.event} ${delivery.error || ''} after ${delivery.attempts} attempt(s) at ${when}`;
}

async function saveWebhookSettings(event) {
    if (event) event.preventDefault();
    const msgEl = document.getElementById('webhookStatusMsg');
    if (msgEl) {
        msgEl.classList.remove('hidden');
        msgEl.className = 'text-xs text-zinc-400 text-center py-1';
        msgEl.textContent = 'Saving webhook settings...';
    }

    const secretEl = document.getElementById('webhookSecret');
    const clearEl = document.getElementById('webhookSecretClear');
    const typedSecret = secretEl ? secretEl.value.trim() : '';
    const secretSaved = Boolean(secretEl && secretEl.dataset.secretSaved);
    const payload = {
        enabled: document.getElementById('webhookEnabled') ? document.getElementById('webhookEnabled').checked : false,
        call_events_enabled: document.getElementById('webhookCallEventsEnabled') ? document.getElementById('webhookCallEventsEnabled').checked : false,
        url: document.getElementById('webhookUrl') ? document.getElementById('webhookUrl').value.trim() : ''
    };
    // Leave the field blank to keep the stored secret: the API never sends it
    // back, so posting an empty string would strip the signature.
    if (clearEl && clearEl.checked) payload.secret = '';
    else if (typedSecret) payload.secret = typedSecret;
    else if (!secretSaved) payload.secret = '';

    try {
        const resp = await fetch('/api/settings/webhook', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        const data = await resp.json();
        if (data.success) {
            if (msgEl) {
                msgEl.className = 'text-xs text-emerald-400 text-center py-1';
                msgEl.textContent = 'Webhook settings saved!';
            }
            if (typeof window.showToast === 'function') window.showToast('Webhook configured', 'success');
            setTimeout(closeWebhookModal, 1200);
        } else {
            if (msgEl) {
                msgEl.className = 'text-xs text-red-400 text-center py-1';
                msgEl.textContent = data.error || 'Failed to save webhook settings.';
            }
        }
    } catch (e) {
        if (msgEl) {
            msgEl.className = 'text-xs text-red-400 text-center py-1';
            msgEl.textContent = 'Network error saving webhook settings.';
        }
    }
}

async function testWebhook() {
    const msgEl = document.getElementById('webhookStatusMsg');
    if (msgEl) {
        msgEl.classList.remove('hidden');
        msgEl.className = 'text-xs text-zinc-400 text-center py-1';
        msgEl.textContent = 'Sending test webhook...';
    }

    const url = document.getElementById('webhookUrl') ? document.getElementById('webhookUrl').value.trim() : '';
    const secret = document.getElementById('webhookSecret') ? document.getElementById('webhookSecret').value.trim() : '';

    const secretEl = document.getElementById('webhookSecret');
    const testPayload = { url };
    if (secret) testPayload.secret = secret;
    else if (!(secretEl && secretEl.dataset.secretSaved)) testPayload.secret = '';

    try {
        const resp = await fetch('/api/settings/webhook/test', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(testPayload)
        });
        const data = await resp.json();
        if (data.success) {
            if (msgEl) {
                msgEl.className = 'text-xs text-emerald-400 text-center py-1';
                msgEl.textContent = 'Test webhook delivered successfully!';
            }
            if (typeof window.showToast === 'function') window.showToast('Test webhook sent!', 'success');
        } else {
            if (msgEl) {
                msgEl.className = 'text-xs text-red-400 text-center py-1';
                msgEl.textContent = data.error || 'Webhook test failed.';
            }
        }
    } catch (e) {
        if (msgEl) {
            msgEl.className = 'text-xs text-red-400 text-center py-1';
            msgEl.textContent = 'Network error testing webhook.';
        }
    }
}

function openClientModal() {
    const menu = document.getElementById('settingsMenu');
    if (menu) {
        menu.classList.remove('visible', 'opacity-100', 'scale-100');
        menu.classList.add('invisible', 'opacity-0', 'scale-95');
        menu.style.pointerEvents = 'none';
    }
    const modal = document.getElementById('clientModal');
    if (modal) {
        modal.classList.remove('opacity-0', 'invisible', 'hidden');
        modal.style.setProperty('display', 'flex', 'important');
        modal.style.pointerEvents = 'auto';
    }
    const sidebarEl = document.getElementById('sidebarClientName');
    const currentVal = sidebarEl ? String(sidebarEl.dataset.clientName || '') : '';
    const input = document.getElementById('clientNameInput');
    if (input) input.value = currentVal;
    loadClientSettings();
}
window.openClientModal = openClientModal;

function closeClientModal() {
    const modal = document.getElementById('clientModal');
    if (modal) {
        modal.classList.add('opacity-0', 'invisible', 'hidden');
        modal.style.setProperty('display', 'none', 'important');
        modal.style.pointerEvents = 'none';
    }
}
window.closeClientModal = closeClientModal;

async function loadClientSettings() {
    try {
        const resp = await fetch('/api/settings/client');
        const data = await resp.json();
        if (data.success && typeof data.clientName !== 'undefined') {
            const input = document.getElementById('clientNameInput');
            if (input) input.value = data.clientName || '';
        }
    } catch (e) {
        console.error('Failed to load client settings:', e);
    }
}
window.loadClientSettings = loadClientSettings;

function applySidebarClientName(name) {
    const updated = name || '';
    const sidebarEl = document.getElementById('sidebarClientName');
    if (sidebarEl) {
        sidebarEl.textContent = updated || '—';
        sidebarEl.title = updated || '—';
        sidebarEl.dataset.clientName = updated;
    }
}
window.addEventListener('storage', function(event) {
    if (event.key === 'sokrat:clientName') applySidebarClientName(event.newValue);
});

async function saveClientSettings(event) {
    if (event && event.preventDefault) event.preventDefault();
    const input = document.getElementById('clientNameInput');
    const clientName = input ? input.value.trim() : '';
    const msgEl = document.getElementById('clientStatusMsg');
    const saveBtn = document.getElementById('clientSaveBtn');

    if (msgEl) {
        msgEl.classList.remove('hidden');
        msgEl.className = 'text-xs text-zinc-400 text-center';
        msgEl.textContent = isRtlLang() ? 'جاري الحفظ...' : 'Saving...';
    }
    if (saveBtn) saveBtn.disabled = true;

    try {
        const resp = await fetch('/api/settings/client', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ clientName: clientName })
        });
        const data = await resp.json();
        if (data.success) {
            const updated = data.clientName || '';
            applySidebarClientName(updated);
            try { localStorage.setItem('sokrat:clientName', updated); } catch (_) {}
            if (msgEl) {
                msgEl.className = 'text-xs text-green-400 text-center';
                msgEl.textContent = isRtlLang() ? 'تم حفظ اسم العميل بنجاح!' : 'Client name saved successfully!';
            }
            if (typeof window.showToast === 'function') {
                window.showToast(isRtlLang() ? 'تم حفظ اسم العميل بنجاح' : 'Client name saved successfully', 'success');
            }
            setTimeout(closeClientModal, 800);
        } else {
            if (msgEl) {
                msgEl.className = 'text-xs text-red-400 text-center';
                msgEl.textContent = data.error || (isRtlLang() ? 'فشل حفظ الإعدادات.' : 'Failed to save settings.');
            }
        }
    } catch (e) {
        if (msgEl) {
            msgEl.className = 'text-xs text-red-400 text-center';
            msgEl.textContent = isRtlLang() ? 'خطأ في حفظ الإعدادات.' : 'Error saving settings.';
        }
    } finally {
        if (saveBtn) saveBtn.disabled = false;
    }
    return false;
}
window.saveClientSettings = saveClientSettings;


function openNetworkModal() {
    document.getElementById('networkModal').classList.remove('opacity-0', 'invisible');
    document.getElementById('networkModal').style.pointerEvents = 'auto';
    document.getElementById('settingsMenu').classList.remove('visible', 'opacity-100', 'scale-100');
    document.getElementById('settingsMenu').classList.add('invisible', 'opacity-0', 'scale-95');
    document.getElementById('settingsMenu').style.pointerEvents = 'none';
    loadNetworkInfo();
}

function closeNetworkModal() {
    document.getElementById('networkModal').classList.add('opacity-0', 'invisible');
    document.getElementById('networkModal').style.pointerEvents = 'none';
}

/* ------------------------------------------------------------------
   Overlay VPN (ZeroTier / Tailscale) - root only
   ------------------------------------------------------------------ */
const OVERLAY_VPN_IS_AR = SIDEBAR_I18N.isAr;

function overlayVpnEscape(text) {
    return String(text === null || text === undefined ? '' : text)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function openOverlayVpnModal() {
    const modal = document.getElementById('overlayVpnModal');
    if (!modal) return;
    modal.classList.remove('opacity-0', 'invisible');
    modal.style.pointerEvents = 'auto';
    const menu = document.getElementById('settingsMenu');
    if (menu) {
        menu.classList.remove('visible', 'opacity-100', 'scale-100');
        menu.classList.add('invisible', 'opacity-0', 'scale-95');
        menu.style.pointerEvents = 'none';
    }
    switchOverlayVpnTab(OVERLAY_VPN_ACTIVE_TAB);
}

function closeOverlayVpnModal() {
    const modal = document.getElementById('overlayVpnModal');
    if (!modal) return;
    modal.classList.add('opacity-0', 'invisible');
    modal.style.pointerEvents = 'none';
}

async function refreshOverlayVpn() {
    const body = document.getElementById('overlayVpnBody');
    if (!body) return;
    body.innerHTML = '<div class="text-center text-xs text-[var(--text-muted)] py-6">' + (OVERLAY_VPN_IS_AR ? 'جارٍ التحميل...' : 'Loading...') + '</div>';
    try {
        const res = await fetch('/api/system/overlay/status');
        const data = await res.json();
        if (!res.ok || !data.success) {
            body.innerHTML = '<div class="text-center text-xs text-rose-400 py-6">' + overlayVpnEscape(data.error || 'Failed to load the overlay status.') + '</div>';
            return;
        }
        renderOverlayVpn(data.providers || []);
    } catch (err) {
        body.innerHTML = '<div class="text-center text-xs text-rose-400 py-6">' + overlayVpnEscape(err.message) + '</div>';
    }
}

function overlayVpnChip(ok, label) {
    const cls = ok ? 'text-emerald-400' : 'text-zinc-400';
    return '<span class="text-[10px]! font-bold ' + cls + '">' + overlayVpnEscape(label) + '</span>';
}

function renderOverlayVpn(providers) {
    const body = document.getElementById('overlayVpnBody');
    if (!body) return;
    if (!providers.length) {
        body.innerHTML = '<div class="text-center text-xs text-[var(--text-muted)] py-6">' + (OVERLAY_VPN_IS_AR ? 'لا يوجد مزود متاح' : 'No providers available') + '</div>';
        return;
    }

    const cards = providers.map(function (p) {
        const statusChips = [
            overlayVpnChip(p.installed, p.installed ? (OVERLAY_VPN_IS_AR ? 'مثبّت' : 'Installed') : (OVERLAY_VPN_IS_AR ? 'غير مثبّت' : 'Not installed')),
            overlayVpnChip(p.serviceActive, p.serviceActive ? (OVERLAY_VPN_IS_AR ? 'يعمل' : 'Running') : (OVERLAY_VPN_IS_AR ? 'متوقف' : 'Stopped')),
            overlayVpnChip(p.serviceEnabled, p.serviceEnabled ? (OVERLAY_VPN_IS_AR ? 'مفعّل' : 'Enabled') : (OVERLAY_VPN_IS_AR ? 'معطّل' : 'Disabled'))
        ].join('');

        const actions = [];
        if (!p.installed) {
            actions.push(overlayVpnButton(p.id, 'install', OVERLAY_VPN_IS_AR ? 'تثبيت' : 'Install'));
        } else {
            if (!p.serviceActive) actions.push(overlayVpnButton(p.id, 'start', OVERLAY_VPN_IS_AR ? 'تشغيل' : 'Start'));
            if (p.serviceActive) actions.push(overlayVpnButton(p.id, 'stop', OVERLAY_VPN_IS_AR ? 'إيقاف' : 'Stop'));
            actions.push(overlayVpnButton(p.id, 'restart', OVERLAY_VPN_IS_AR ? 'إعادة تشغيل' : 'Restart'));
            if (!p.serviceEnabled) actions.push(overlayVpnButton(p.id, 'enable', OVERLAY_VPN_IS_AR ? 'تفعيل عند البدء' : 'Enable on boot'));
        }

        const networks = (p.networks || []).map(function (n) {
            const ips = (n.ips || []).join(', ');
            const leave = p.id === 'zerotier' && n.id
                ? ' <button type="button" onclick="overlayVpnLeave(\'' + overlayVpnEscape(p.id) + '\',\'' + overlayVpnEscape(n.id) + '\')" class="text-[10px]! font-bold text-rose-400 hover:text-rose-300 transition">' + (OVERLAY_VPN_IS_AR ? 'مغادرة' : 'Leave') + '</button>'
                : '';
            return '<div class="flex items-center gap-2 flex-wrap text-[11px]! font-mono"><span class="font-bold text-[var(--text-primary)]">' + overlayVpnEscape(n.name || n.id) + '</span>' +
                (ips ? '<span class="text-emerald-400">' + overlayVpnEscape(ips) + '</span>' : '') +
                (n.status ? '<span class="text-[var(--text-muted)]">' + overlayVpnEscape(n.status) + '</span>' : '') + leave + '</div>';
        }).join('');

        const joinField = p.id === 'zerotier'
            ? '<input id="overlayJoin_' + p.id + '" type="text" placeholder="' + (OVERLAY_VPN_IS_AR ? 'معرّف الشبكة (Network ID)' : 'Network ID') + '" class="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg text-[11px]! font-mono bg-[var(--bg-card)] text-[var(--text-primary)] border border-[var(--border-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--accent-color)] transition">' +
              '<input id="overlayJoinName_' + p.id + '" type="text" placeholder="' + (OVERLAY_VPN_IS_AR ? 'اسم محلي (اختياري)' : 'Local name (optional)') + '" class="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg text-[11px]! font-mono bg-[var(--bg-card)] text-[var(--text-primary)] border border-[var(--border-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--accent-color)] transition">'
            : '<input id="overlayJoin_' + p.id + '" type="password" autocomplete="off" placeholder="tskey-auth-…" class="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg text-[11px]! font-mono bg-[var(--bg-card)] text-[var(--text-primary)] border border-[var(--border-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:border-[var(--accent-color)] transition">';
        const joinHint = p.id === 'tailscale'
            ? '<div class="text-[10px]! text-[var(--text-muted)] leading-relaxed">' + (OVERLAY_VPN_IS_AR
                ? 'استخدم مفتاح عقدة من Tailscale Admin → Settings → Keys يبدأ بـ tskey-auth-. رموز API (tskey-api-) لا تعمل.'
                : 'Use a node auth key from Tailscale Admin → Settings → Keys (starts with tskey-auth-). API access tokens (tskey-api-) will not work.') + '</div>'
            : '';

        return '<div class="rounded-xl border border-[var(--border-primary)] p-4 space-y-3 bg-[var(--bg-primary)]/30">' +
            '<div class="flex items-center justify-between gap-2 flex-wrap">' +
                '<span class="text-sm font-black text-[var(--text-primary)]">' + overlayVpnEscape(p.label) + '</span>' +
                '<div class="flex items-center gap-3">' + statusChips + '</div>' +
            '</div>' +
            (p.error ? '<div class="text-[10px]! text-amber-400">' + overlayVpnEscape(p.error) + '</div>' : '') +
            (networks ? '<div class="space-y-1">' + networks + '</div>' : '') +
            '<div class="flex items-center gap-1.5 flex-wrap">' + actions.join('') + '</div>' +
            '<div class="flex items-center gap-1.5 flex-wrap pt-1 border-t border-[var(--border-primary)]">' + joinField +
                '<button type="button" onclick="overlayVpnJoin(\'' + overlayVpnEscape(p.id) + '\')" class="px-3 py-1.5 text-[11px]! font-bold rounded-lg bg-[var(--accent-color)] text-white hover:opacity-90 transition cursor-pointer shrink-0">' + (OVERLAY_VPN_IS_AR ? 'انضمام' : 'Join') + '</button>' +
            '</div>' +
            joinHint +
        '</div>';
    }).join('');

    body.innerHTML = cards;
}

function overlayVpnButton(provider, action, label) {
    return '<button type="button" onclick="overlayVpnAction(\'' + overlayVpnEscape(provider) + '\',\'' + overlayVpnEscape(action) + '\')" class="px-2.5 py-1 text-[10px]! font-bold rounded-lg bg-[var(--bg-card)] border border-[var(--border-primary)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:border-[var(--accent-color)] transition cursor-pointer shrink-0">' + overlayVpnEscape(label) + '</button>';
}

async function overlayVpnAction(provider, action) {
    const body = document.getElementById('overlayVpnBody');
    if (body) body.innerHTML = '<div class="text-center text-xs text-[var(--text-muted)] py-6">' + (OVERLAY_VPN_IS_AR ? 'جارٍ التنفيذ...' : 'Working...') + '</div>';
    try {
        const res = await fetch('/api/system/overlay/' + encodeURIComponent(provider) + '/action', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: action })
        });
        const data = await res.json();
        if (!res.ok || !data.success) {
            showToast(data.error || 'Action failed', 'error');
        } else {
            showToast(data.message || 'Done', 'success');
        }
    } catch (err) {
        showToast(err.message || 'Action failed', 'error');
    }
    refreshOverlayVpn();
}

async function overlayVpnJoin(provider) {
    const field = document.getElementById('overlayJoin_' + provider);
    const value = field ? String(field.value || '').trim() : '';
    if (!value) {
        showToast(OVERLAY_VPN_IS_AR ? 'أدخل قيمة أولاً' : 'Enter a value first', 'error');
        return;
    }
    if (provider === 'tailscale') {
        if (/^tskey-api-/i.test(value)) {
            showToast(OVERLAY_VPN_IS_AR
                ? 'هذا رمز API وليس مفتاح عقدة. أنشئ مفتاحاً يبدأ بـ tskey-auth- من Tailscale Admin → Settings → Keys.'
                : 'That is an API access token, not a node auth key. Generate a key starting with tskey-auth- in Tailscale Admin → Settings → Keys.', 'error');
            return;
        }
        if (/^tskey-client-/i.test(value)) {
            showToast(OVERLAY_VPN_IS_AR
                ? 'هذا سرّ عميل OAuth وليس مفتاح عقدة. أنشئ مفتاحاً يبدأ بـ tskey-auth-.'
                : 'That is an OAuth client secret, not a node auth key. Generate a key starting with tskey-auth-.', 'error');
            return;
        }
        if (!/^tskey-auth-/i.test(value)) {
            showToast(OVERLAY_VPN_IS_AR
                ? 'مفتاح Tailscale يجب أن يبدأ بـ tskey-auth-.'
                : 'A Tailscale auth key must start with tskey-auth-.', 'error');
            return;
        }
    }
    if (provider === 'zerotier' && !/^[0-9a-f]{16}$/i.test(value)) {
        showToast(OVERLAY_VPN_IS_AR
            ? 'معرّف شبكة ZeroTier يجب أن يكون 16 حرفاً ست عشرياً.'
            : 'A ZeroTier network id must be 16 hexadecimal characters.', 'error');
        return;
    }
    const nameField = document.getElementById('overlayJoinName_' + provider);
    const body = document.getElementById('overlayVpnBody');
    if (body) body.innerHTML = '<div class="text-center text-xs text-[var(--text-muted)] py-6">' + (OVERLAY_VPN_IS_AR ? 'جارٍ الانضمام...' : 'Joining...') + '</div>';
    try {
        const payload = provider === 'zerotier'
            ? { network: value, name: nameField ? String(nameField.value || '').trim() : '' }
            : { authKey: value };
        const res = await fetch('/api/system/overlay/' + encodeURIComponent(provider) + '/join', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (!res.ok || !data.success) {
            showToast(data.error || 'Join failed', 'error');
        } else {
            showToast(data.message || 'Joined', 'success');
        }
        if (field) field.value = '';
        if (nameField) nameField.value = '';
    } catch (err) {
        showToast(err.message || 'Join failed', 'error');
    }
    refreshOverlayVpn();
}

async function overlayVpnLeave(provider, networkId) {
    try {
        const res = await fetch('/api/system/overlay/' + encodeURIComponent(provider) + '/leave', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ networkId: networkId })
        });
        const data = await res.json();
        if (!res.ok || !data.success) {
            showToast(data.error || 'Leave failed', 'error');
        } else {
            showToast(data.message || 'Left the network', 'success');
        }
    } catch (err) {
        showToast(err.message || 'Leave failed', 'error');
    }
    refreshOverlayVpn();
}

// ---------------------------------------------------------------------------
// Overlay VPN modal - tabs (Overlay / Network)
// ---------------------------------------------------------------------------
var OVERLAY_VPN_ACTIVE_TAB = 'vpn';

function switchOverlayVpnTab(tab) {
    OVERLAY_VPN_ACTIVE_TAB = (tab === 'network') ? 'network' : 'vpn';
    var vpnPanel = document.getElementById('overlayVpnPanel');
    var netPanel = document.getElementById('networkManagerPanel');
    if (vpnPanel) vpnPanel.classList.toggle('hidden', OVERLAY_VPN_ACTIVE_TAB !== 'vpn');
    if (netPanel) netPanel.classList.toggle('hidden', OVERLAY_VPN_ACTIVE_TAB !== 'network');
    var tabs = document.querySelectorAll('#overlayVpnTabs .overlayVpnTab');
    for (var i = 0; i < tabs.length; i++) {
        var active = tabs[i].getAttribute('data-vpn-tab') === OVERLAY_VPN_ACTIVE_TAB;
        tabs[i].classList.toggle('border-[var(--accent-color)]', active);
        tabs[i].classList.toggle('border-transparent', !active);
        tabs[i].classList.toggle('text-[var(--text-primary)]', active);
        tabs[i].classList.toggle('text-[var(--text-muted)]', !active);
    }
    if (OVERLAY_VPN_ACTIVE_TAB === 'network') refreshNetworkManager();
    else refreshOverlayVpn();
}

function refreshOverlayVpnTab() {
    if (OVERLAY_VPN_ACTIVE_TAB === 'network') refreshNetworkManager();
    else refreshOverlayVpn();
}

// ---------------------------------------------------------------------------
// Network manager - DHCP / static IP per interface
// ---------------------------------------------------------------------------
function networkManagerLabel(en, ar) {
    return OVERLAY_VPN_IS_AR ? ar : en;
}

function networkManagerBadge(text, tone) {
    var tones = {
        emerald: 'text-emerald-400 border-emerald-500/30 bg-emerald-500/10',
        sky: 'text-sky-400 border-sky-500/30 bg-sky-500/10',
        amber: 'text-amber-400 border-amber-500/30 bg-amber-500/10',
        zinc: 'text-zinc-400 border-zinc-500/30 bg-zinc-500/10'
    };
    return '<span class="px-1.5 py-0.5 rounded border text-[10px]! font-black leading-none ' +
        (tones[tone] || tones.zinc) + '">' + overlayVpnEscape(text) + '</span>';
}

function networkManagerMethodBadge(method) {
    if (method === 'auto') return networkManagerBadge('DHCP', 'sky');
    if (method === 'manual') return networkManagerBadge(networkManagerLabel('STATIC', 'ثابت'), 'amber');
    return networkManagerBadge(networkManagerLabel('OFF', 'معطّل'), 'zinc');
}

function networkManagerStateBadge(active) {
    return active
        ? networkManagerBadge(networkManagerLabel('UP', 'تعمل'), 'emerald')
        : networkManagerBadge(networkManagerLabel('DOWN', 'متوقفة'), 'zinc');
}

function networkManagerLeaseInfo(dhcp) {
    if (!dhcp) return '';
    var parts = [];
    if (dhcp.server) {
        parts.push(networkManagerLabel('server ', 'الخادم ') + overlayVpnEscape(dhcp.server));
    }
    if (dhcp.leaseTime) {
        parts.push(networkManagerLabel('lease ', 'مدة الإيجار ') + overlayVpnEscape(String(dhcp.leaseTime)) + 's');
    }
    if (dhcp.expiresAt) {
        var left = Math.max(0, Math.round((dhcp.expiresAt * 1000 - Date.now()) / 1000));
        var mins = Math.floor(left / 60);
        parts.push(networkManagerLabel('expires in ', 'ينتهي خلال ') + overlayVpnEscape(String(mins)) + 'm');
    }
    if (!parts.length) return '';
    return '<div class="text-[10px]! text-[var(--text-muted)] font-mono">' + overlayVpnEscape(parts.join(' · ')) + '</div>';
}

function renderNetworkManager(connections) {
    var body = document.getElementById('networkManagerBody');
    if (!body) return;
    var list = (connections || []).filter(function (c) { return c.editable; });
    if (!list.length) {
        body.innerHTML = '<div class="text-center text-xs text-[var(--text-muted)] py-6">' +
            networkManagerLabel('No editable interface found', 'لا توجد واجهة قابلة للتعديل') + '</div>';
        return;
    }

    var cards = list.map(function (c) {
        var current = (c.addresses && c.addresses.length) ? c.addresses[0] : '';
        var address = current.split('/')[0] || '';
        var prefix = current.split('/')[1] || '24';
        var isManual = c.method === 'manual';

        var methodToggle =
            '<div class="inline-flex rounded-lg border border-[var(--border-primary)] overflow-hidden">' +
            '<button type="button" onclick="networkManagerSetMethod(\'' + overlayVpnEscape(c.uuid) + '\',\'auto\')" data-net-method="auto" data-net-uuid="' + overlayVpnEscape(c.uuid) + '" class="netMethodBtn px-2.5 py-1 text-[10px]! font-bold transition cursor-pointer ' + (isManual ? 'text-[var(--text-muted)] hover:text-[var(--text-primary)]' : 'bg-[var(--accent-color)] text-white') + '">' + networkManagerLabel('DHCP', 'DHCP') + '</button>' +
            '<button type="button" onclick="networkManagerSetMethod(\'' + overlayVpnEscape(c.uuid) + '\',\'manual\')" data-net-method="manual" data-net-uuid="' + overlayVpnEscape(c.uuid) + '" class="netMethodBtn px-2.5 py-1 text-[10px]! font-bold transition cursor-pointer ' + (isManual ? 'bg-[var(--accent-color)] text-white' : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]') + '">' + networkManagerLabel('STATIC', 'ثابت') + '</button>' +
            '</div>';

        var staticForm =
            '<div id="netForm_' + overlayVpnEscape(c.uuid) + '" data-protected="' + (c.protected ? '1' : '0') + '" class="space-y-2 ' + (isManual ? '' : 'hidden') + '">' +
            '<div class="grid grid-cols-2 gap-2">' +
            '<label class="block"><span class="text-[10px]! font-bold text-[var(--text-muted)] uppercase">' + networkManagerLabel('IP address', 'عنوان IP') + '</span>' +
            '<input id="netAddr_' + overlayVpnEscape(c.uuid) + '" type="text" value="' + overlayVpnEscape(address) + '" placeholder="192.168.1.10" class="mt-1 w-full px-2.5 py-1.5 rounded-lg text-[11px]! font-mono bg-[var(--bg-card)] text-[var(--text-primary)] border border-[var(--border-primary)] focus:outline-none focus:border-[var(--accent-color)] transition"></label>' +
            '<label class="block"><span class="text-[10px]! font-bold text-[var(--text-muted)] uppercase">' + networkManagerLabel('Prefix', 'البادئة') + '</span>' +
            '<input id="netPrefix_' + overlayVpnEscape(c.uuid) + '" type="number" min="0" max="32" value="' + overlayVpnEscape(prefix) + '" class="mt-1 w-full px-2.5 py-1.5 rounded-lg text-[11px]! font-mono bg-[var(--bg-card)] text-[var(--text-primary)] border border-[var(--border-primary)] focus:outline-none focus:border-[var(--accent-color)] transition"></label>' +
            '</div>' +
            '<div class="grid grid-cols-2 gap-2">' +
            '<label class="block"><span class="text-[10px]! font-bold text-[var(--text-muted)] uppercase">' + networkManagerLabel('Gateway', 'البوابة') + '</span>' +
            '<input id="netGw_' + overlayVpnEscape(c.uuid) + '" type="text" value="' + overlayVpnEscape(c.gateway || '') + '" placeholder="192.168.1.1" class="mt-1 w-full px-2.5 py-1.5 rounded-lg text-[11px]! font-mono bg-[var(--bg-card)] text-[var(--text-primary)] border border-[var(--border-primary)] focus:outline-none focus:border-[var(--accent-color)] transition"></label>' +
            '<label class="block"><span class="text-[10px]! font-bold text-[var(--text-muted)] uppercase">' + networkManagerLabel('DNS', 'DNS') + '</span>' +
            '<input id="netDns_' + overlayVpnEscape(c.uuid) + '" type="text" value="' + overlayVpnEscape((c.dns || []).join(',')) + '" placeholder="8.8.8.8,1.1.1.1" class="mt-1 w-full px-2.5 py-1.5 rounded-lg text-[11px]! font-mono bg-[var(--bg-card)] text-[var(--text-primary)] border border-[var(--border-primary)] focus:outline-none focus:border-[var(--accent-color)] transition"></label>' +
            '</div>' +
            '</div>';

        var warning = c.protected
            ? '<div class="text-[10px]! text-amber-400 leading-relaxed">' +
              networkManagerLabel('This interface carries the default route or your session - changing it can cut the connection to this server. If the interface does not come back, the old settings are restored automatically.', 'هذه الواجهة تحمل المسار الافتراضي أو جلستك - تغييرها قد يقطع الاتصال بهذا الخادم. إذا لم تعود الواجهة للعمل، تُستعاد الإعدادات السابقة تلقائياً.') +
              '</div>'
            : '';

        return '<div class="rounded-xl border border-[var(--border-primary)] p-4 space-y-3 bg-[var(--bg-primary)]/30">' +
            '<div class="flex items-center justify-between gap-2 flex-wrap">' +
                '<span class="text-sm font-black text-[var(--text-primary)]">' + overlayVpnEscape(c.name) + '</span>' +
                '<div class="flex items-center gap-1.5">' + networkManagerMethodBadge(c.method) + networkManagerStateBadge(c.active) + '</div>' +
            '</div>' +
            '<div class="text-[11px]! font-mono text-[var(--text-secondary)]">' +
                overlayVpnEscape(current || networkManagerLabel('no address', 'لا يوجد عنوان')) +
                (c.gateway ? ' · ' + networkManagerLabel('gw ', 'البوابة ') + overlayVpnEscape(c.gateway) : '') +
            '</div>' +
            networkManagerLeaseInfo(c.dhcp) +
            warning +
            staticForm +
            '<div class="flex items-center gap-2 flex-wrap pt-2.5 border-t border-[var(--border-primary)]">' + methodToggle +
                '<button type="button" onclick="networkManagerApply(\'' + overlayVpnEscape(c.uuid) + '\')" class="px-3 py-1.5 text-[11px]! font-bold rounded-lg bg-[var(--accent-color)] text-white hover:opacity-90 transition cursor-pointer">' + networkManagerLabel('Apply', 'تطبيق') + '</button>' +
                '<button type="button" onclick="networkManagerRollback(\'' + overlayVpnEscape(c.uuid) + '\')" class="px-3 py-1.5 text-[11px]! font-bold rounded-lg bg-[var(--bg-card)] border border-[var(--border-primary)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:border-[var(--accent-color)] transition cursor-pointer">' + networkManagerLabel('Revert', 'تراجع') + '</button>' +
            '</div>' +
        '</div>';
    }).join('');

    body.innerHTML = cards;
}

async function refreshNetworkManager() {
    var body = document.getElementById('networkManagerBody');
    if (!body) return;
    body.innerHTML = '<div class="text-center text-xs text-[var(--text-muted)] py-6">' + networkManagerLabel('Loading...', 'جارٍ التحميل...') + '</div>';
    try {
        var res = await fetch('/api/system/network/connections');
        var data = await res.json();
        if (!res.ok || !data.success) {
            body.innerHTML = '<div class="text-center text-xs text-rose-400 py-6">' + overlayVpnEscape(data.error || 'Failed to load the interfaces.') + '</div>';
            return;
        }
        renderNetworkManager(data.connections || []);
    } catch (err) {
        body.innerHTML = '<div class="text-center text-xs text-rose-400 py-6">' + overlayVpnEscape(err.message) + '</div>';
    }
}

function networkManagerSetMethod(uuid, method) {
    var form = document.getElementById('netForm_' + uuid);
    if (form) form.classList.toggle('hidden', method !== 'manual');
    var buttons = document.querySelectorAll('[data-net-uuid="' + uuid + '"][data-net-method]');
    for (var i = 0; i < buttons.length; i++) {
        var active = buttons[i].getAttribute('data-net-method') === method;
        buttons[i].classList.toggle('bg-[var(--accent-color)]', active);
        buttons[i].classList.toggle('text-white', active);
        buttons[i].classList.toggle('text-[var(--text-muted)]', !active);
        buttons[i].classList.toggle('hover:text-[var(--text-primary)]', !active);
    }
}

async function networkManagerApply(uuid) {
    var auto = document.querySelector('[data-net-uuid="' + uuid + '"][data-net-method="auto"]');
    var manual = document.querySelector('[data-net-uuid="' + uuid + '"][data-net-method="manual"]');
    var method = 'auto';
    if (auto && auto.classList.contains('bg-[var(--accent-color)]')) method = 'auto';
    else if (manual && manual.classList.contains('bg-[var(--accent-color)]')) method = 'manual';

    var payload = { method: method };
    if (method === 'manual') {
        var addr = document.getElementById('netAddr_' + uuid);
        var prefix = document.getElementById('netPrefix_' + uuid);
        var gw = document.getElementById('netGw_' + uuid);
        var dns = document.getElementById('netDns_' + uuid);
        payload.address = addr ? String(addr.value || '').trim() : '';
        payload.prefix = prefix ? String(prefix.value || '').trim() : '';
        payload.gateway = gw ? String(gw.value || '').trim() : '';
        payload.dns = dns ? String(dns.value || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean) : [];
    }

    var ok = true;
    var isProtected = document.getElementById('netForm_' + uuid) &&
        document.getElementById('netForm_' + uuid).getAttribute('data-protected') === '1';
    if (isProtected) {
        ok = await window.sokratConfirm({
            title: networkManagerLabel('Confirm the change', 'تأكيد التغيير'),
            message: networkManagerLabel(
                'This interface carries the default route. The change can cut your connection to this server. Continue?',
                'هذه الواجهة تحمل المسار الافتراضي. يمكن أن يؤدي التغيير إلى قطع اتصالك بهذا الخادم. هل تريد المتابعة؟'),
            confirmText: networkManagerLabel('Continue', 'متابعة'),
            cancelText: networkManagerLabel('Cancel', 'إلغاء'),
            type: 'warning'
        });
        if (!ok) return;
        payload.force = true;
    }

    var body = document.getElementById('networkManagerBody');
    if (body) body.innerHTML = '<div class="text-center text-xs text-[var(--text-muted)] py-6">' + networkManagerLabel('Applying...', 'جارٍ التطبيق...') + '</div>';
    try {
        var res = await fetch('/api/system/network/connection/' + encodeURIComponent(uuid) + '/configure', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        var data = await res.json();
        if (!res.ok || !data.success) {
            showToast(data.error || networkManagerLabel('The change failed', 'فشل التغيير'), 'error');
        } else if (data.rolledBack) {
            showToast(data.error || networkManagerLabel('The interface did not come back - the previous settings were restored', 'لم تعود الواجهة للعمل - تم استعادة الإعدادات السابقة'), 'error');
        } else {
            showToast(networkManagerLabel('The interface was updated', 'تم تحديث الواجهة'), 'success');
            if (data.warnings && data.warnings.length) {
                showToast(data.warnings.join(' '), 'error');
            }
        }
        renderNetworkManager(data.connections || []);
    } catch (err) {
        showToast(err.message || networkManagerLabel('The change failed', 'فشل التغيير'), 'error');
        refreshNetworkManager();
    }
}

async function networkManagerRollback(uuid) {
    try {
        var res = await fetch('/api/system/network/connection/' + encodeURIComponent(uuid) + '/rollback', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({})
        });
        var data = await res.json();
        if (!res.ok || !data.success) {
            showToast(data.error || networkManagerLabel('Nothing to revert', 'لا يوجد ما يمكن التراجع عنه'), 'error');
        } else {
            showToast(networkManagerLabel('The previous settings were restored', 'تمت استعادة الإعدادات السابقة'), 'success');
        }
        renderNetworkManager(data.connections || []);
    } catch (err) {
        showToast(err.message || networkManagerLabel('The revert failed', 'فشل التراجع'), 'error');
        refreshNetworkManager();
    }
}
async function triggerDashboardUpdate() {
    const isAr = SIDEBAR_I18N.isAr;
    const confirmMsg = isAr
        ? 'هل أنت متأكد من بدء الترقية الآمنة لـ Sokrat VoIP؟ سيتم أخذ نسخة احتياطية كاملة وتطبيق أحدث التحديثات وإصلاحات الاستقرار.'
        : 'Are you sure you want to perform a safe upgrade of Sokrat VoIP? A full pre-upgrade backup will be taken automatically before applying updates.';
    const ok = await window.sokratConfirm({
        title: isAr ? 'تأكيد الترقية الآمنة' : 'Confirm Safe Upgrade',
        message: confirmMsg,
        confirmText: isAr ? 'بدء الترقية' : 'Start Upgrade',
        cancelText: isAr ? 'إلغاء' : 'Cancel',
        type: 'warning'
    });
    if (!ok) return;

    const sm = document.getElementById('settingsMenu');
    if (sm) {
        sm.classList.remove('visible', 'opacity-100', 'scale-100');
        sm.classList.add('invisible', 'opacity-0', 'scale-95');
        sm.style.pointerEvents = 'none';
    }

    let overlay = document.getElementById('updateOverlay');
    if (!overlay) {
        overlay = document.createElement('div');
        overlay.id = 'updateOverlay';
        overlay.className = 'fixed inset-0 bg-black/85 backdrop-blur-md z-[99999] flex flex-col items-center justify-center p-6 text-white font-mono text-center transition-opacity duration-300';
        document.body.appendChild(overlay);
    }
    overlay.innerHTML = `
        <div class="w-12 h-12 border-4 border-emerald-500 border-t-transparent rounded-full animate-spin mb-4"></div>
        <h3 class="text-xl font-bold mb-2">${isAr ? 'جاري الترقية الآمنة لـ Sokrat VoIP...' : 'Performing Sokrat VoIP Safe Upgrade...'}</h3>
        <p class="text-sm text-zinc-400 max-w-md">${isAr ? 'جاري حفظ نسخة احتياطية وتطبيق التحديثات وترقية الجداول وإعادة تشغيل الخدمات. يرجى الانتظار...' : 'Creating pre-upgrade snapshot, applying migrations, and restarting services. Please wait...'}</p>
    `;

    const pollAndReload = () => {
        let attempts = 0;
        const maxAttempts = 40;
        setTimeout(() => {
            const interval = setInterval(async () => {
                attempts++;
                try {
                    const res = await fetch('/api/network-info', { cache: 'no-store' });
                    if (res.ok) {
                        clearInterval(interval);
                        window.location.reload();
                    }
                } catch (e) {
                    // Server restarting
                }
                if (attempts >= maxAttempts) {
                    clearInterval(interval);
                    window.location.reload();
                }
            }, 2000);
        }, 3000);
    };

    fetch('/api/system/update', { method: 'POST' })
        .then(res => res.json())
        .then(data => {
            if (data.success) {
                pollAndReload();
            } else {
                if (overlay) overlay.remove();
                alert(data.error || (isAr ? 'فشل بدء الترقية' : 'Failed to trigger upgrade'));
            }
        })
        .catch(err => {
            pollAndReload();
        });
}

async function triggerRestoreBackup() {
    const isAr = SIDEBAR_I18N.isAr;
    const confirmMsg = isAr
        ? 'هل أنت متأكد من استعادة النسخة الاحتياطية السابقة للترقية؟ سيتم استرجاع إعدادات المقسم وقواعد البيانات السابقة وإعادة تشغيل الخدمات.'
        : 'Are you sure you want to restore the pre-upgrade backup? This will revert PBX dialplans and database schemas to the snapshot taken before the last upgrade.';
    const ok = await window.sokratConfirm({
        title: isAr ? 'استعادة النسخة الاحتياطية' : 'Restore Pre-Upgrade Snapshot',
        message: confirmMsg,
        confirmText: isAr ? 'استعادة الآن' : 'Restore Now',
        cancelText: isAr ? 'إلغاء' : 'Cancel',
        type: 'danger'
    });
    if (!ok) return;

    const sm = document.getElementById('settingsMenu');
    if (sm) {
        sm.classList.remove('visible', 'opacity-100', 'scale-100');
        sm.classList.add('invisible', 'opacity-0', 'scale-95');
        sm.style.pointerEvents = 'none';
    }

    let overlay = document.getElementById('updateOverlay');
    if (!overlay) {
        overlay = document.createElement('div');
        overlay.id = 'updateOverlay';
        overlay.className = 'fixed inset-0 bg-black/85 backdrop-blur-md z-[99999] flex flex-col items-center justify-center p-6 text-white font-mono text-center transition-opacity duration-300';
        document.body.appendChild(overlay);
    }
    overlay.innerHTML = `
        <div class="w-12 h-12 border-4 border-amber-500 border-t-transparent rounded-full animate-spin mb-4"></div>
        <h3 class="text-xl font-bold mb-2">${isAr ? 'جاري استعادة النسخة الاحتياطية...' : 'Restoring Pre-Upgrade Backup...'}</h3>
        <p class="text-sm text-zinc-400 max-w-md">${isAr ? 'جاري استرجاع قواعد البيانات والإعدادات وإعادة تشغيل الخدمات. يرجى الانتظار...' : 'Restoring database schemas, Asterisk dialplans, and reloading PBX services. Please wait...'}</p>
    `;

    const pollAndReload = () => {
        let attempts = 0;
        const maxAttempts = 40;
        setTimeout(() => {
            const interval = setInterval(async () => {
                attempts++;
                try {
                    const res = await fetch('/api/network-info', { cache: 'no-store' });
                    if (res.ok) {
                        clearInterval(interval);
                        window.location.reload();
                    }
                } catch (e) {
                    // Server restarting
                }
                if (attempts >= maxAttempts) {
                    clearInterval(interval);
                    window.location.reload();
                }
            }, 2000);
        }, 3000);
    };

    fetch('/api/system/restore-backup', { method: 'POST' })
        .then(res => res.json())
        .then(data => {
            if (data.success) {
                pollAndReload();
            } else {
                if (overlay) overlay.remove();
                alert(data.error || (isAr ? 'فشل استعادة النسخة الاحتياطية' : 'Failed to trigger backup restore'));
            }
        })
        .catch(err => {
            pollAndReload();
        });
}

async function loadNetworkInfo() {
    var container = document.getElementById('networkInfoContent');
    try {
        var resp = await fetch('/api/network-info');
        var data = await resp.json();
        if (!data.success) throw new Error(data.error);
        if (!data.interfaces || data.interfaces.length === 0) {
            container.innerHTML = '<div class="text-center text-[var(--text-muted)] text-sm py-8">No network interfaces found</div>';
            return;
        }
        var html = '';
        if (data.gateway) {
            html += '<div class="flex items-center gap-2.5 px-3 py-2.5 mb-3 rounded-lg bg-[var(--bg-card)] border border-[var(--border-primary)]">';
            html += '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--accent-color)" stroke-width="2"><path d="M12 2L2 7l10 5 10-5-10-5z"/><path d="M2 17l10 5 10-5"/><path d="M2 12l10 5 10-5"/></svg>';
            html += '<span class="text-[11px] font-bold text-[var(--text-muted)] uppercase tracking-wider">Gateway:</span>';
            html += '<span class="text-sm font-mono text-[var(--text-primary)] tracking-tight">' + data.gateway + '</span>';
            html += '<button onclick="copyAddr(this)" class="ml-auto p-0.5 rounded hover:bg-[var(--bg-hover)] transition cursor-pointer opacity-40 hover:opacity-100" title="Copy gateway"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg></button></div>';
        }
        html += '<div class="space-y-2.5">';
        for (var i = 0; i < data.interfaces.length; i++) {
            var iface = data.interfaces[i];
            html += '<div class="px-3 py-3 rounded-lg bg-[var(--bg-card)] border border-[var(--border-primary)]">';
            html += '<div class="flex items-center justify-between mb-2">';
            html += '<div class="flex items-center gap-2.5">';
            html += '<span class="w-2.5 h-2.5 rounded-full z-10 ' + (iface.state === 'up' ? 'bg-green-400' : 'bg-red-400') + '"></span>';
            html += '<span class="text-sm font-bold text-[var(--text-primary)] font-mono">' + iface.name + '</span>';
            html += '<span class="text-[11px] ' + (iface.state === 'up' ? 'text-green-400' : 'text-red-400') + ' uppercase font-bold">' + iface.state + '</span>';
            html += '</div></div>';
            if (iface.mac) html += addrRow('MAC', iface.mac);
            if (iface.ip4) html += addrRow('IPv4', iface.ip4);
            if (iface.ip6) html += addrRow('IPv6', iface.ip6);
            html += '</div>';
        }
        html += '</div>';
        container.innerHTML = html;
    } catch (e) {
        container.innerHTML = '<div class="text-center text-red-400 text-sm py-8">Failed to load network info: ' + e.message + '</div>';
    }
}

window.addEventListener('keydown', function(e) {
    if (e.key === 'Escape') {
        closeNetworkModal();
        if (typeof closeTimeModal === 'function') closeTimeModal();
        if (typeof closeRecordingModal === 'function') closeRecordingModal();
        if (typeof closeClientModal === 'function') closeClientModal();
    }
});
