function isRtlLang() {
    if (typeof isRtl !== 'undefined' && typeof isRtl === 'boolean') return isRtl;
    return document.documentElement.getAttribute('dir') === 'rtl' || document.documentElement.dir === 'rtl';
}

window.sokratConfirm = function(optionsOrMessage, extraOptions = {}) {
    return new Promise((resolve) => {
        let opts = {};
        if (typeof optionsOrMessage === 'string') {
            opts = { message: optionsOrMessage, ...extraOptions };
        } else if (typeof optionsOrMessage === 'object' && optionsOrMessage !== null) {
            opts = { ...optionsOrMessage };
        }

        const modal = document.getElementById('sokratConfirmModal');
        const card = document.getElementById('sokratConfirmCard');
        const titleEl = document.getElementById('sokratConfirmTitle');
        const msgEl = document.getElementById('sokratConfirmMessage');
        const iconBox = document.getElementById('sokratConfirmIconBox');
        const iconEl = document.getElementById('sokratConfirmIcon');
        const cancelBtn = document.getElementById('sokratConfirmCancelBtn');
        const actionBtn = document.getElementById('sokratConfirmActionBtn');
        const cancelTextEl = document.getElementById('sokratConfirmCancelText');
        const actionTextEl = document.getElementById('sokratConfirmActionText');

        if (!modal || !card) {
            return resolve(window.confirm(opts.message || ''));
        }

        const isRtl = (typeof isRtlLang === 'function') ? isRtlLang() : (document.documentElement.dir === 'rtl');
        const type = opts.type || (opts.danger ? 'danger' : (opts.warning ? 'warning' : 'danger'));

        const defaultTitles = {
            danger: isRtl ? 'تأكيد الإجراء الحرج' : 'Confirm Critical Action',
            warning: isRtl ? 'تحذير وتأكيد' : 'Warning Confirmation',
            info: isRtl ? 'تأكيد الإجراء' : 'Confirm Action',
            success: isRtl ? 'تأكيد واستئناف' : 'Confirmation'
        };

        const defaultConfirmText = {
            danger: isRtl ? 'تأكيد وتنفيذ' : 'Confirm',
            warning: isRtl ? 'متابعة' : 'Proceed',
            info: isRtl ? 'موافق' : 'Confirm',
            success: isRtl ? 'استئناف' : 'Confirm'
        };

        titleEl.textContent = opts.title || defaultTitles[type] || (isRtl ? 'تأكيد' : 'Confirmation');
        msgEl.textContent = opts.message || '';
        cancelTextEl.textContent = opts.cancelText || (isRtl ? 'إلغاء' : 'Cancel');
        actionTextEl.textContent = opts.confirmText || defaultConfirmText[type] || (isRtl ? 'تأكيد' : 'Confirm');

        const typeThemes = {
            danger: {
                box: 'w-10 h-10 rounded-xl flex items-center justify-center shrink-0 border bg-rose-500/15 border-rose-500/30 text-rose-400',
                btn: 'px-4 py-2 rounded-xl text-xs font-bold text-white transition flex items-center gap-1.5 cursor-pointer shadow-sm bg-rose-600 hover:bg-rose-700 shadow-rose-900/30',
                svg: '<svg class="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.5"><path stroke-linecap="round" stroke-linejoin="round" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z"/></svg>'
            },
            warning: {
                box: 'w-10 h-10 rounded-xl flex items-center justify-center shrink-0 border bg-amber-500/15 border-amber-500/30 text-amber-400',
                btn: 'px-4 py-2 rounded-xl text-xs font-bold text-white transition flex items-center gap-1.5 cursor-pointer shadow-sm bg-amber-600 hover:bg-amber-700 shadow-amber-900/30',
                svg: '<svg class="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>'
            },
            success: {
                box: 'w-10 h-10 rounded-xl flex items-center justify-center shrink-0 border bg-emerald-500/15 border-emerald-500/30 text-emerald-400',
                btn: 'px-4 py-2 rounded-xl text-xs font-bold text-white transition flex items-center gap-1.5 cursor-pointer shadow-sm bg-emerald-600 hover:bg-emerald-700 shadow-emerald-900/30',
                svg: '<svg class="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.5"><path stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7"/></svg>'
            },
            info: {
                box: 'w-10 h-10 rounded-xl flex items-center justify-center shrink-0 border bg-purple-500/15 border-purple-500/30 text-purple-400',
                btn: 'px-4 py-2 rounded-xl text-xs font-bold text-white transition flex items-center gap-1.5 cursor-pointer shadow-sm bg-purple-600 hover:bg-purple-700 shadow-purple-900/30',
                svg: '<svg class="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>'
            }
        };

        const theme = typeThemes[type] || typeThemes.danger;
        iconBox.className = theme.box;
        actionBtn.className = theme.btn;
        iconEl.innerHTML = theme.svg;

        modal.style.visibility = 'visible';
        modal.classList.remove('opacity-0', 'pointer-events-none');
        card.classList.remove('scale-95', 'opacity-0');

        let settled = false;
        function finish(result) {
            if (settled) return;
            settled = true;

            modal.classList.add('opacity-0', 'pointer-events-none');
            card.classList.add('scale-95', 'opacity-0');
            setTimeout(() => {
                if (modal.classList.contains('opacity-0')) {
                    modal.style.visibility = 'hidden';
                }
            }, 200);

            cleanup();
            resolve(result);
        }

        function onConfirm() { finish(true); }
        function onCancel() { finish(false); }
        function onBackdrop(e) {
            if (e.target === modal) finish(false);
        }
        function onKey(e) {
            if (e.key === 'Escape') finish(false);
            else if (e.key === 'Enter' && !e.shiftKey) finish(true);
        }

        actionBtn.addEventListener('click', onConfirm);
        cancelBtn.addEventListener('click', onCancel);
        modal.addEventListener('click', onBackdrop);
        document.addEventListener('keydown', onKey);

        function cleanup() {
            actionBtn.removeEventListener('click', onConfirm);
            cancelBtn.removeEventListener('click', onCancel);
            modal.removeEventListener('click', onBackdrop);
            document.removeEventListener('keydown', onKey);
        }

        setTimeout(() => { actionBtn.focus(); }, 100);
    });
};

// Intercept standard form submissions with onsubmit="return confirm(...)"
document.addEventListener('submit', function(e) {
    const form = e.target;
    if (!form || form.dataset.sokratConfirmed === 'true') return;

    const onsubmitAttr = form.getAttribute('onsubmit') || '';
    const match = onsubmitAttr.match(/return\s+confirm\((.*?)\)/);
    if (match) {
        e.preventDefault();
        e.stopImmediatePropagation();
        let rawPrompt = match[1];
        try { rawPrompt = Function(`"use strict"; return (${rawPrompt});`)(); }
        catch (_) { rawPrompt = rawPrompt.replace(/^['"]|['"]$/g, ''); }

        const isRtl = (typeof isRtlLang === 'function') ? isRtlLang() : (document.documentElement.dir === 'rtl');
        window.sokratConfirm({
            title: isRtl ? 'تأكيد الحذف' : 'Confirm Deletion',
            message: rawPrompt,
            confirmText: isRtl ? 'حذف' : 'Delete',
            type: 'danger'
        }).then((confirmed) => {
            if (confirmed) {
                form.dataset.sokratConfirmed = 'true';
                form.submit();
            }
        });
    }
}, true);


function showToast(msg, type) {
    var toastContainer = document.getElementById('toastContainer') || document.getElementById('toast-container');
    if (!toastContainer) return;
    var el = document.createElement('div');
    el.className = 'pointer-events-auto px-5 py-3 rounded-xl text-sm font-semibold shadow-xl backdrop-blur-md flex items-center gap-2.5';
    var initialX = isRtlLang() ? 'translateX(-120%)' : 'translateX(120%)';
    el.style.opacity = '0';
    el.style.transition = 'all 0.3s';
    var isLight = document.documentElement.classList.contains('light-theme');

    if (type === 'error') {
        el.style.backgroundColor = isLight ? '#fee2e2' : 'rgba(239, 68, 68, 0.20)';
        el.style.border = isLight ? '1px solid #f87171' : '1px solid rgba(239, 68, 68, 0.45)';
        el.style.color = isLight ? '#991b1b' : '#fca5a5';
    } else if (type === 'warning') {
        el.style.backgroundColor = isLight ? '#fef3c7' : 'rgba(245, 158, 11, 0.20)';
        el.style.border = isLight ? '1px solid #fbbf24' : '1px solid rgba(245, 158, 11, 0.45)';
        el.style.color = isLight ? '#92400e' : '#fde047';
    } else if (type === 'info') {
        el.style.backgroundColor = isLight ? '#e0f2fe' : 'rgba(14, 165, 233, 0.20)';
        el.style.border = isLight ? '1px solid #38bdf8' : '1px solid rgba(14, 165, 233, 0.45)';
        el.style.color = isLight ? '#0369a1' : '#38bdf8';
    } else {
        el.style.backgroundColor = isLight ? '#dcfce7' : 'rgba(16, 185, 129, 0.20)';
        el.style.border = isLight ? '1px solid #34d399' : '1px solid rgba(16, 185, 129, 0.45)';
        el.style.color = isLight ? '#166534' : '#6ee7b7';
    }
    el.innerHTML = '<span style="color: inherit !important;">' + String(msg || '').replace(/</g, '&lt;').replace(/>/g, '&gt;') + '</span>';
    toastContainer.appendChild(el);
    requestAnimationFrame(function() {
        el.style.transform = 'translateX(0)';
        el.style.opacity = '1';
    });
    setTimeout(function() {
        el.style.transform = initialX;
        el.style.opacity = '0';
        setTimeout(function() { if (el && el.parentNode) el.parentNode.removeChild(el); }, 300);
    }, 5000);
}
window.showToast = showToast;

document.addEventListener('DOMContentLoaded', function() {
    var toastContainer = document.getElementById('toastContainer');
    if (!toastContainer) return;

    var flash = document.getElementById('flashData');
    var msg = flash ? (flash.dataset.success || flash.dataset.error) : '';
    var type = flash && flash.dataset.error ? 'error' : 'success';
    if (!msg) return;

    showToast(msg, type);
});
