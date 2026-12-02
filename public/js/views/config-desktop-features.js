'use strict';

/**
 * Desktop app features tab (root super user only).
 *
 * All values come from /api/root/app-features; the extension picker reuses the
 * configuration page's extension list. Only the root config view loads this
 * file, so non-root users never see the controls.
 */
(function () {
    const isRtl = document.documentElement.dir === 'rtl';
    let extensions = [];
    let extensionsLoaded = false;
    let busy = false;

    function t(en, ar) {
        return isRtl ? ar : en;
    }

    function byId(id) {
        return document.getElementById(id);
    }

    function toast(message, type) {
        try {
            if (typeof window.showToast === 'function') window.showToast(message, type || 'info');
        } catch (_) {}
    }

    function setChecked(id, value) {
        const el = byId(id);
        if (el) el.checked = Boolean(value);
    }

    function isChecked(id) {
        const el = byId(id);
        return Boolean(el && el.checked);
    }

    function selectedExtensions() {
        return Array.from(document.querySelectorAll('.da-ext-checkbox'))
            .filter((el) => el.checked)
            .map((el) => String(el.value));
    }

    function renderExtensionList(selected) {
        const list = byId('daCwList');
        if (!list) return;
        const chosen = new Set(selected || []);
        list.textContent = '';

        if (extensions.length === 0) {
            const empty = document.createElement('p');
            empty.className = 'text-xs text-[var(--text-muted)] italic p-2';
            empty.textContent = t('No extensions found.', 'لا توجد تحويلات.');
            list.appendChild(empty);
            return;
        }

        for (const ext of extensions) {
            const label = document.createElement('label');
            label.className = 'da-ext-row flex items-center gap-2 px-2 py-1 rounded-lg hover:bg-[var(--bg-hover)] cursor-pointer text-xs';
            label.dataset.search = `${ext.extension} ${ext.name || ''}`.toLowerCase();

            const input = document.createElement('input');
            input.type = 'checkbox';
            input.value = ext.extension;
            input.className = 'da-ext-checkbox w-4 h-4 accent-emerald-500';
            input.checked = chosen.has(ext.extension);

            const number = document.createElement('span');
            number.className = 'font-mono text-[var(--text-primary)]';
            number.textContent = ext.extension;

            const name = document.createElement('span');
            name.className = 'text-[var(--text-muted)] truncate';
            name.textContent = ext.name || '';

            label.append(input, number, name);
            list.appendChild(label);
        }
        filterExtensionList();
    }

    function filterExtensionList() {
        const input = byId('daCwSearch');
        const query = String(input ? input.value : '').trim().toLowerCase();
        document.querySelectorAll('#daCwList .da-ext-row').forEach((row) => {
            row.style.display = !query || row.dataset.search.includes(query) ? '' : 'none';
        });
    }

    async function loadExtensions() {
        if (extensionsLoaded) return;
        const response = await fetch('/api/config/extensions', { headers: { Accept: 'application/json' } });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json();
        extensions = (Array.isArray(data.extensions) ? data.extensions : [])
            .map((ext) => ({
                extension: String(ext.extension || '').trim(),
                name: String(ext.name || '').trim()
            }))
            .filter((ext) => /^\d{1,12}$/.test(ext.extension));
        extensionsLoaded = true;
    }

    async function loadFeatures() {
        const response = await fetch('/api/root/app-features', { headers: { Accept: 'application/json' } });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json();
        if (!data || !data.success || !data.features) {
            throw new Error((data && data.error) || t('Failed to load settings', 'فشل تحميل الإعدادات'));
        }
        return data.features;
    }

    function applySettings(features) {
        const presence = features.presence || {};
        const cw = features.call_waiting || {};
        const actions = cw.actions || {};
        setChecked('daPresenceEnabled', presence.enabled);
        setChecked('daPresenceAwayReason', presence.show_away_reason);
        setChecked('daCwEnabled', cw.enabled);
        setChecked('daActionTransfer', actions.transfer);
        setChecked('daActionDecline', actions.decline);
        setChecked('daActionVoicemail', actions.voicemail);
        renderExtensionList(Array.isArray(cw.extensions) ? cw.extensions : []);
    }

    window.initDesktopAppFeaturesTab = async function initDesktopAppFeaturesTab() {
        const list = byId('daCwList');
        try {
            await loadExtensions();
            const features = await loadFeatures();
            applySettings(features);
        } catch (error) {
            if (list) {
                list.textContent = '';
                const message = document.createElement('p');
                message.className = 'text-xs text-red-400 p-2';
                message.textContent = error.message;
                list.appendChild(message);
            }
            toast(error.message, 'error');
        }
    };

    window.saveDesktopAppFeatures = async function saveDesktopAppFeatures() {
        if (busy) return;
        const button = byId('daSaveBtn');
        busy = true;
        if (button) button.disabled = true;
        try {
            const payload = {
                presence: {
                    enabled: isChecked('daPresenceEnabled'),
                    show_away_reason: isChecked('daPresenceAwayReason')
                },
                call_waiting: {
                    enabled: isChecked('daCwEnabled'),
                    extensions: selectedExtensions(),
                    actions: {
                        transfer: isChecked('daActionTransfer'),
                        decline: isChecked('daActionDecline'),
                        voicemail: isChecked('daActionVoicemail')
                    }
                }
            };
            const response = await fetch('/api/root/app-features', {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                body: JSON.stringify(payload)
            });
            const data = await response.json().catch(() => ({}));
            if (!response.ok || !data.success) {
                throw new Error(data.error || t('Failed to save settings', 'فشل حفظ الإعدادات'));
            }
            applySettings(data.features);
            const warnings = Array.isArray(data.warnings) ? data.warnings : [];
            if (warnings.length) {
                toast(t('Saved with warnings: ', 'تم الحفظ مع تحذيرات: ') + warnings.join('; '), 'error');
            } else {
                toast(t('Desktop app settings saved.', 'تم حفظ إعدادات تطبيق سطح المكتب.'), 'success');
            }
        } catch (error) {
            toast(error.message, 'error');
        } finally {
            busy = false;
            if (button) button.disabled = false;
        }
    };

    document.addEventListener('DOMContentLoaded', () => {
        const search = byId('daCwSearch');
        if (search) search.addEventListener('input', filterExtensionList);
    });
})();
