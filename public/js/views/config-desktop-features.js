'use strict';

/**
 * Desktop app features tab (root super user only).
 *
 * All values come from /api/root/app-features. Only the root config view loads
 * this file, so non-root users never see the controls.
 */
(function () {
    const isRtl = document.documentElement.dir === 'rtl';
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
        const presence = (features && features.presence) || {};
        setChecked('daPresenceEnabled', presence.enabled);
        setChecked('daPresenceAwayReason', presence.show_away_reason);
    }

    window.initDesktopAppFeaturesTab = async function initDesktopAppFeaturesTab() {
        try {
            applySettings(await loadFeatures());
        } catch (error) {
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
})();
