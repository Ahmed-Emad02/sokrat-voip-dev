// Theme-matched dropdowns shared by native selects and application comboboxes.
let enhancedSelectCounter = 0;
let selectEnhanceFrame = null;
const openConfigMenus = new Set();

function closeConfigDropdownMenu(menu) {
    if (!menu) return;
    menu.classList.add('hidden');
    menu.style.removeProperty('display');
    openConfigMenus.delete(menu);
    if (menu._trigger) menu._trigger.setAttribute('aria-expanded', 'false');
}

function closeConfigDropdowns(exceptMenu = null) {
    openConfigMenus.forEach(menu => {
        if (menu !== exceptMenu) closeConfigDropdownMenu(menu);
    });
}

function positionConfigDropdown(trigger, menu, preferredHeight = 320) {
    if (!trigger || !menu || !trigger.isConnected) return;

    const margin = 8;
    const gap = 4;
    const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
    const viewportHeight = document.documentElement.clientHeight || window.innerHeight;
    const rect = trigger.getBoundingClientRect();
    const availableWidth = Math.max(0, viewportWidth - (margin * 2));
    const minWidth = (menu._select && menu._select.dataset.dropdownWidth) ? parseInt(menu._select.dataset.dropdownWidth, 10) : 280;
    const width = Math.min(Math.max(rect.width, minWidth), availableWidth);
    const isRtlPage = document.documentElement.dir === 'rtl';

    let left = isRtlPage ? rect.right - width : rect.left;
    left = Math.max(margin, Math.min(left, viewportWidth - width - margin));

    const spaceBelow = Math.max(0, viewportHeight - rect.bottom - gap - margin);
    const spaceAbove = Math.max(0, rect.top - gap - margin);
    const openAbove = spaceBelow < Math.min(preferredHeight, 200) && spaceAbove > spaceBelow;
    const availableHeight = openAbove ? spaceAbove : spaceBelow;

    menu.style.width = `${width}px`;
    menu.style.maxHeight = `${Math.max(48, Math.min(preferredHeight, availableHeight))}px`;
    menu.style.left = `${left}px`;
    menu.style.right = 'auto';

    if (openAbove) {
        menu.style.top = 'auto';
        menu.style.bottom = `${viewportHeight - rect.top + gap}px`;
    } else {
        menu.style.top = `${rect.bottom + gap}px`;
        menu.style.bottom = 'auto';
    }
}

function pruneDetachedDropdownMenus() {
    document.querySelectorAll('.config-dropdown-menu').forEach(menu => {
        if (menu._trigger) {
            if (!menu._trigger.isConnected) {
                if (menu._selectObserver) menu._selectObserver.disconnect();
                menu.remove();
            } else if (menu._trigger.closest('.hidden')) {
                menu.classList.add('hidden');
                menu._trigger.setAttribute('aria-expanded', 'false');
            }
        }
    });
}

function enhanceSelectElements(root) {
    const scope = root && typeof root.querySelectorAll === 'function' ? root : document;
    scope.querySelectorAll('select:not([multiple]):not(.enhanced-select):not(.no-enhance):not(.flatpickr-monthDropdown-months)').forEach(select => {
        if (!select.parentNode) return;
        select.classList.add('enhanced-select');

        const wrapper = document.createElement('div');
        wrapper.className = 'custom-select-wrapper relative w-full min-w-0 max-w-full';
        select.parentNode.insertBefore(wrapper, select);
        wrapper.appendChild(select);

        select.style.position = 'absolute';
        select.style.opacity = '0';
        select.style.width = '1px';
        select.style.height = '1px';
        select.style.padding = '0';
        select.style.margin = '0';
        select.style.border = 'none';
        select.style.clip = 'rect(0,0,0,0)';
        select.style.pointerEvents = 'none';

        const trigger = document.createElement('button');
        const menu = document.createElement('div');
        const menuId = `config-select-menu-${++enhancedSelectCounter}`;

        trigger.type = 'button';
        trigger.setAttribute('aria-controls', menuId);
        trigger.setAttribute('aria-haspopup', 'listbox');
        trigger.setAttribute('aria-expanded', 'false');
        trigger.className = 'custom-select-trigger config-dropdown-trigger w-full max-w-full overflow-hidden border rounded-lg px-3 py-2 flex items-center justify-between gap-2 cursor-pointer select-none transition';

        const labelSpan = document.createElement('span');
        labelSpan.className = 'config-dropdown-label flex-1 min-w-0 truncate text-start';
        const selectedOpt = select.options[select.selectedIndex] || select.options[0];
        labelSpan.textContent = selectedOpt ? selectedOpt.textContent : '';

        const arrowContainer = document.createElement('div');
        arrowContainer.innerHTML = '<svg class="w-3.5 h-3.5 shrink-0 text-zinc-400 transition-transform duration-200" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.5"><path stroke-linecap="round" stroke-linejoin="round" d="M19 9l-7 7-7-7"/></svg>';
        trigger.appendChild(labelSpan);
        trigger.appendChild(arrowContainer.firstChild);
        wrapper.appendChild(trigger);

        menu.id = menuId;
        menu.className = 'custom-select-menu config-dropdown-menu hidden';
        menu.setAttribute('role', 'listbox');
        menu._trigger = trigger;
        menu._select = select;
        menu._reposition = () => positionConfigDropdown(trigger, menu);
        menu.addEventListener('click', event => event.stopPropagation());
        document.body.appendChild(menu);

        let searchContainer = null;
        let searchInput = null;
        let optionsDirty = true;
        const optionsContainer = document.createElement('div');
        optionsContainer.className = 'custom-select-options config-dropdown-options space-y-0.5';
        menu.appendChild(optionsContainer);

        function closeMenu() {
            closeConfigDropdownMenu(menu);
        }

        function buildOptions(filterText = '') {
            optionsDirty = false;
            optionsContainer.innerHTML = '';
            const query = String(filterText || '').toLowerCase().trim();
            let matchCount = 0;

            Array.from(select.options).forEach((option, index) => {
                if (option.disabled && option.hidden) return;
                const text = option.textContent || '';
                const value = option.value || '';
                if (query && !text.toLowerCase().includes(query) && !value.toLowerCase().includes(query)) return;

                matchCount++;
                const item = document.createElement('button');
                const isSelected = select.selectedIndex === index;
                item.type = 'button';
                item.className = `custom-select-option config-dropdown-option flex items-center justify-between gap-2 transition-colors ${isSelected ? 'is-selected font-bold' : ''}`;
                item.setAttribute('role', 'option');
                item.setAttribute('aria-selected', String(isSelected));
                item.textContent = text;
                item.addEventListener('click', event => {
                    event.stopPropagation();
                    select.selectedIndex = index;
                    select.dispatchEvent(new Event('change', { bubbles: true }));
                    syncState();
                    closeMenu();
                    buildOptions();
                });
                optionsContainer.appendChild(item);
            });

            if (matchCount === 0) {
                const isArabic = document.documentElement.dir === 'rtl' || (document.documentElement.lang || '').startsWith('ar');
                const noResult = document.createElement('div');
                noResult.className = 'px-3 py-2 text-xs font-mono text-[var(--text-muted)] text-center italic';
                noResult.textContent = isArabic ? 'لا توجد نتائج خيارات' : 'No matching options';
                optionsContainer.appendChild(noResult);
            }
        }

        function setupSearchIfNecessary() {
            if (select.options.length <= 3 || searchContainer) return;

            searchContainer = document.createElement('div');
            searchContainer.className = 'p-1 shrink-0';
            searchContainer.addEventListener('click', event => event.stopPropagation());

            searchInput = document.createElement('input');
            searchInput.type = 'text';
            searchInput.id = `${select.id || 'select'}_search_${Math.random().toString(36).substring(2, 7)}`;
            searchInput.name = `${select.name || select.id || 'custom'}_search`;
            searchInput.autocomplete = 'off';
            const isArabic = document.documentElement.dir === 'rtl' || (document.documentElement.lang || '').startsWith('ar');
            searchInput.placeholder = isArabic ? 'بحث...' : 'Search...';
            searchInput.setAttribute('aria-label', isArabic ? 'بحث في الخيارات' : 'Search options');
            searchInput.className = 'custom-select-search config-dropdown-search';
            searchInput.addEventListener('click', event => event.stopPropagation());
            searchInput.addEventListener('input', event => buildOptions(event.target.value));
            searchInput.addEventListener('keydown', event => {
                if (event.key === 'Escape') {
                    closeMenu();
                    trigger.focus();
                } else if (event.key === 'Enter') {
                    event.preventDefault();
                    const firstMatch = optionsContainer.querySelector('.custom-select-option');
                    if (firstMatch) firstMatch.click();
                }
            });
            searchContainer.appendChild(searchInput);
            menu.insertBefore(searchContainer, optionsContainer);
        }

        function syncState() {
            const isDisabled = select.disabled || select.hasAttribute('disabled');
            const isHidden = select.classList.contains('hidden') || select.hasAttribute('hidden') || select.style.display === 'none';
            wrapper.classList.toggle('hidden', isHidden);
            trigger.disabled = isDisabled;
            trigger.setAttribute('aria-disabled', String(isDisabled));
            const currentOption = select.options[select.selectedIndex] || select.options[0];
            labelSpan.textContent = currentOption ? currentOption.textContent : '';
            if (isDisabled || isHidden) closeMenu();
        }

        select.addEventListener('invalid', () => {
            trigger.classList.add('border-red-500', 'ring-2', 'ring-red-500/50');
            trigger.focus();
        });
        select.addEventListener('change', () => {
            trigger.classList.remove('border-red-500', 'ring-2', 'ring-red-500/50');
            syncState();
        });
        select._customSync = syncState;
        select._customBuildOptions = () => {
            optionsDirty = true;
            if (!menu.classList.contains('hidden')) {
                setupSearchIfNecessary();
                buildOptions(searchInput ? searchInput.value : '');
            }
        };

        const selectObserver = new MutationObserver(() => {
            syncState();
            optionsDirty = true;
            if (!menu.classList.contains('hidden')) {
                setupSearchIfNecessary();
                buildOptions(searchInput ? searchInput.value : '');
                menu._reposition();
            }
        });
        selectObserver.observe(select, {
            attributes: true,
            attributeFilter: ['disabled', 'class', 'style', 'hidden'],
            childList: true,
            subtree: true
        });
        menu._selectObserver = selectObserver;

        syncState();

        trigger.addEventListener('click', event => {
            event.stopPropagation();
            syncState();
            if (select.disabled || select.hasAttribute('disabled') || select.classList.contains('hidden') || wrapper.classList.contains('hidden')) return;

            const isOpening = menu.classList.contains('hidden');
            if (!isOpening) {
                closeMenu();
                return;
            }

            closeConfigDropdowns(menu);
            setupSearchIfNecessary();
            if (searchInput) {
                if (searchInput.value) optionsDirty = true;
                searchInput.value = '';
            }
            if (optionsDirty || optionsContainer.childElementCount === 0) {
                buildOptions();
            }
            menu.classList.remove('hidden');
            openConfigMenus.add(menu);
            trigger.setAttribute('aria-expanded', 'true');
            menu._reposition();
            if (searchInput) setTimeout(() => searchInput.focus(), 0);
            const selectedItem = optionsContainer.querySelector('.is-selected');
            if (selectedItem) selectedItem.scrollIntoView({ block: 'nearest' });
        });
    });
}

function scheduleSelectEnhancement() {
    if (selectEnhanceFrame !== null) return;
    selectEnhanceFrame = window.requestAnimationFrame(() => {
        selectEnhanceFrame = null;
        pruneDetachedDropdownMenus();
        enhanceSelectElements();
    });
}

window.closeConfigDropdownMenu = closeConfigDropdownMenu;
window.closeConfigDropdowns = closeConfigDropdowns;
window.positionConfigDropdown = positionConfigDropdown;
window.enhanceSelectElements = enhanceSelectElements;
// Background tabs must not keep polling the PBX. Wraps a periodic refresh so it
// stops while the tab is hidden and runs once immediately on return.
window.sokratPoll = function(fn, ms, options) {
    const runWhenHidden = Boolean(options && options.runWhenHidden);
    let timer = null;
    let isStopped = false;
    const tick = () => { if (!isStopped) { try { fn(); } catch (_) {} } };
    const stopTimer = () => { if (timer !== null) { clearInterval(timer); timer = null; } };
    const startTimer = () => {
        if (isStopped || timer !== null) return;
        timer = setInterval(() => { if (runWhenHidden || !document.hidden) tick(); }, ms);
    };
    const onVisibilityChange = () => {
        if (isStopped) return;
        if (document.hidden) {
            stopTimer();
        } else {
            startTimer();
            tick();
        }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    const stop = () => {
        isStopped = true;
        stopTimer();
        document.removeEventListener('visibilitychange', onVisibilityChange);
    };
    startTimer();
    return { stop, start: () => { isStopped = false; startTimer(); }, trigger: tick };
};

window.syncConfigDropdownTrigger = function(el) {
    if (el && typeof el._customSync === 'function') el._customSync();
    if (el && typeof el._customBuildOptions === 'function') el._customBuildOptions();
};

function nodeMayAffectSelect(node) {
    if (!node || node.nodeType !== 1) return false;
    if (node.tagName === 'SELECT' || (node.classList && node.classList.contains('custom-select-wrapper'))) return true;
    return Boolean(node.querySelector && node.querySelector('select:not(.enhanced-select), .custom-select-wrapper'));
}

document.addEventListener('DOMContentLoaded', () => {
    scheduleSelectEnhancement();
    const observer = new MutationObserver(mutations => {
        for (const mutation of mutations) {
            for (const n of mutation.addedNodes) {
                if (nodeMayAffectSelect(n)) {
                    scheduleSelectEnhancement();
                    return;
                }
            }
            for (const n of mutation.removedNodes) {
                if (nodeMayAffectSelect(n)) {
                    scheduleSelectEnhancement();
                    return;
                }
            }
        }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    window.configSelectDomObserver = observer;
});

document.addEventListener('click', () => closeConfigDropdowns());
document.addEventListener('keydown', event => {
    if (event.key === 'Escape') closeConfigDropdowns();
});
window.addEventListener('scroll', event => {
    if (openConfigMenus.size === 0) return;
    if (event.target && event.target.closest && event.target.closest('.config-dropdown-menu')) return;
    openConfigMenus.forEach(menu => {
        const trigger = menu._trigger;
        if (!trigger || !trigger.isConnected) {
            closeConfigDropdownMenu(menu);
            return;
        }
        const rect = trigger.getBoundingClientRect();
        const visible = rect.bottom > 0 && rect.top < window.innerHeight && rect.right > 0 && rect.left < window.innerWidth;
        if (visible && typeof menu._reposition === 'function') {
            menu._reposition();
        } else {
            closeConfigDropdownMenu(menu);
        }
    });
}, { capture: true, passive: true });
window.addEventListener('resize', () => {
    if (openConfigMenus.size === 0) return;
    openConfigMenus.forEach(menu => {
        if (typeof menu._reposition === 'function') menu._reposition();
    });
});

// ── Sokrat Gateway Tunnel Modal & Handlers ───────────────────────────────────
let gwTunnelPollTimer = null;
function openGatewayTunnelModal() {
    const menu = document.getElementById('settingsMenu');
    if (menu) {
        menu.classList.remove('visible', 'opacity-100', 'scale-100');
        menu.classList.add('invisible', 'opacity-0', 'scale-95');
        menu.style.pointerEvents = 'none';
    }
    const modal = document.getElementById('gatewayTunnelModal');
    if (modal) {
        modal.classList.remove('opacity-0', 'invisible', 'hidden');
        modal.style.setProperty('display', 'flex', 'important');
        modal.style.pointerEvents = 'auto';
    }
    loadGatewayTunnelStatus();
    if (gwTunnelPollTimer) clearInterval(gwTunnelPollTimer);
    gwTunnelPollTimer = setInterval(() => {
        const m = document.getElementById('gatewayTunnelModal');
        if (m && !m.classList.contains('invisible') && !m.classList.contains('hidden')) {
            if (!document.hidden) loadGatewayTunnelStatus();
        } else if (gwTunnelPollTimer) {
            clearInterval(gwTunnelPollTimer);
            gwTunnelPollTimer = null;
        }
    }, 2500);
}
window.openGatewayTunnelModal = openGatewayTunnelModal;

function closeGatewayTunnelModal() {
    if (gwTunnelPollTimer) {
        clearInterval(gwTunnelPollTimer);
        gwTunnelPollTimer = null;
    }
    const modal = document.getElementById('gatewayTunnelModal');
    if (modal) {
        modal.classList.add('opacity-0', 'invisible', 'hidden');
        modal.style.setProperty('display', 'none', 'important');
        modal.style.pointerEvents = 'none';
    }
}
window.closeGatewayTunnelModal = closeGatewayTunnelModal;

// The pairing code is base64url(JSON{v,host,port,ca,secret}). Decode only the
// non-secret routing fields for an operator-visible confirmation - the secret is
// never displayed and the code is never stored client-side.
function gatewayPairingPreview(code) {
    if (!code || !code.startsWith('sk_pair_v2_')) return null;
    try {
        const b64 = code.slice(11).replace(/-/g, '+').replace(/_/g, '/');
        const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
        const bytes = Uint8Array.from(atob(padded), c => c.charCodeAt(0));
        const decoded = JSON.parse(new TextDecoder().decode(bytes));
        if (decoded.v !== 2 || typeof decoded.host !== 'string' || !Number.isInteger(decoded.port)) return null;
        return { host: decoded.host, port: decoded.port };
    } catch (_) {
        return null;
    }
}

function renderGatewayPairingPreview() {
    const field = document.getElementById('gwPairingCode');
    const preview = document.getElementById('gwPairingPreview');
    if (!field || !preview) return;
    const code = field.value.trim();
    if (!code) {
        preview.classList.add('hidden');
        preview.textContent = '';
        return;
    }
    const info = gatewayPairingPreview(code);
    preview.classList.remove('hidden');
    preview.textContent = info
        ? 'Gateway: ' + info.host + ':' + info.port
        : 'Pairing code not recognised yet (expects sk_pair_v2_...).';
}
window.renderGatewayPairingPreview = renderGatewayPairingPreview;

async function loadGatewayTunnelStatus() {
    const dot = document.getElementById('gwStatusDot');
    const text = document.getElementById('gwStatusText');
    const disBtn = document.getElementById('gwDisconnectBtn');
    const badge = document.getElementById('gatewayTunnelBadge');
    if (dot) dot.className = 'w-2.5 h-2.5 rounded-full bg-yellow-400 animate-pulse';
    if (text) text.textContent = 'Checking...';

    try {
        const resp = await fetch('/api/settings/gateway-tunnel');
        if (!resp.ok) {
            if (dot) dot.className = 'w-2.5 h-2.5 rounded-full bg-gray-400';
            if (text) text.textContent = 'Unavailable';
            return;
        }
        const data = await resp.json();
        const pairingSection = document.getElementById('gwPairingSection');
        const enrollmentSection = document.getElementById('gwEnrollmentSection');
        const hostEl = document.getElementById('gwEnrolledHost');
        const pbxEl = document.getElementById('gwEnrolledPbx');
        const tunnelEl = document.getElementById('gwEnrolledTunnel');
        const mediaEl = document.getElementById('gwEnrolledMedia');
        const migrateBtn = document.getElementById('gwMigrateBtn');

        // An active enrollment is authoritative: hide the one-shot pairing form
        // so an operator cannot silently re-pair. A disconnected enrollment must
        // show it again, otherwise "disconnect then paste a new code" is impossible.
        const configured = Boolean(data.configured);
        const pairingAvailable = !data.active;
        if (pairingSection) pairingSection.classList.toggle('hidden', !pairingAvailable);
        if (enrollmentSection) enrollmentSection.classList.toggle('hidden', !configured);
        const connectBtn = document.getElementById('gwConnectBtn');
        if (connectBtn) connectBtn.classList.toggle('hidden', !pairingAvailable);
        if (hostEl) hostEl.textContent = data.serverAddr ? (data.serverAddr + ':' + (data.serverPort || '')) : '-';
        if (pbxEl) pbxEl.textContent = data.pbxId || '-';
        if (tunnelEl) tunnelEl.textContent = data.active ? 'active' : (configured ? 'stopped' : '-');
        if (mediaEl) mediaEl.textContent = data.mediaActive ? 'active' : (configured ? 'stopped' : '-');
        if (migrateBtn) migrateBtn.classList.toggle('hidden', !configured || data.active);

        if (data.active) {
            if (dot) dot.className = 'w-2.5 h-2.5 rounded-full bg-emerald-500 shadow-[0_0_8px_rgba(16,185,129,0.5)]';
            if (text) text.textContent = 'Connected & Active';
            if (disBtn) disBtn.classList.remove('hidden');
            if (badge) {
                badge.className = 'ms-auto px-1.5 py-0.5 text-[9px] font-mono font-bold rounded bg-emerald-500/15 text-emerald-400 border border-emerald-500/30';
                badge.textContent = 'CONNECTED';
            }
        } else {
            if (dot) dot.className = 'w-2.5 h-2.5 rounded-full bg-red-500';
            if (text) text.textContent = data.configured ? 'Disconnected' : 'Not Configured';
            if (disBtn) disBtn.classList.add('hidden');
            if (badge) {
                badge.className = 'ms-auto px-1.5 py-0.5 text-[9px] font-mono font-bold rounded bg-gray-500/15 text-gray-400 border border-gray-500/30';
                badge.textContent = data.configured ? 'OFFLINE' : 'OFF';
            }
        }
    } catch (e) {
        if (dot) dot.className = 'w-2.5 h-2.5 rounded-full bg-red-500';
        if (text) text.textContent = 'Connection Error';
    }
}
window.loadGatewayTunnelStatus = loadGatewayTunnelStatus;

const gwPairingField = document.getElementById('gwPairingCode');
if (gwPairingField) gwPairingField.addEventListener('input', renderGatewayPairingPreview);

async function saveGatewayTunnel(event) {
    if (event && event.preventDefault) event.preventDefault();
    const btn = document.getElementById('gwConnectBtn');
    const msg = document.getElementById('gwStatusMsg');
    const btnText = document.getElementById('gwConnectBtnText');
    const origText = btnText ? btnText.textContent : 'Connect Gateway';

    const connectBtn = document.getElementById('gwConnectBtn');
    const pairingField = document.getElementById('gwPairingCode');
    const pairingCode = pairingField ? pairingField.value.trim() : '';
    if (!pairingCode) {
        if (msg) {
            msg.className = 'text-xs p-2.5 rounded-lg bg-amber-500/10 text-amber-400 border border-amber-500/20 block';
            msg.textContent = 'Paste the secure pairing code from the gateway dashboard first.';
        }
        if (pairingField) pairingField.focus();
        return false;
    }

    if (connectBtn) connectBtn.disabled = true;
    if (btnText) btnText.textContent = 'Connecting...';
    if (msg) msg.className = 'text-xs p-2.5 rounded-lg hidden';

    // Only the pairing code is sent: the gateway host, port and pinned CA are
    // taken from the signed-in-code payload and validated server-side.
    const payload = { action: 'connect', token: pairingCode };

    try {
        const resp = await fetch('/api/settings/gateway-tunnel', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        const data = await resp.json();
        if (data.success) {
            if (msg) {
                msg.className = data.warning
                    ? 'text-xs p-2.5 rounded-lg bg-amber-500/10 text-amber-400 border border-amber-500/20 block'
                    : 'text-xs p-2.5 rounded-lg bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 block';
                const message = data.message || 'Connected successfully!';
                msg.textContent = data.warning ? message + ' Warning: ' + data.warning : message;
            }
            loadGatewayTunnelStatus();
        } else {
            if (msg) {
                msg.className = 'text-xs p-2.5 rounded-lg bg-red-500/10 text-red-400 border border-red-500/20 block';
                msg.textContent = data.error || 'Failed to connect';
            }
        }
    } catch (err) {
        if (msg) {
            msg.className = 'text-xs p-2.5 rounded-lg bg-red-500/10 text-red-400 border border-red-500/20 block';
            msg.textContent = 'Network error: ' + err.message;
        }
    } finally {
        if (connectBtn) connectBtn.disabled = false;
        if (btnText) btnText.textContent = origText;
    }
    return false;
}
window.saveGatewayTunnel = saveGatewayTunnel;

async function disconnectGatewayTunnel() {
    if (!confirm('Are you sure you want to disconnect from the Sokrat Gateway?')) return;
    const msg = document.getElementById('gwStatusMsg');
    try {
        const resp = await fetch('/api/settings/gateway-tunnel', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'disconnect' })
        });
        const data = await resp.json();
        if (data.success) {
            if (msg) {
                msg.className = 'text-xs p-2.5 rounded-lg bg-gray-500/10 text-gray-400 border border-gray-500/20 block';
                msg.textContent = 'Tunnel disconnected.';
            }
            loadGatewayTunnelStatus();
        }
    } catch (e) {
        alert('Disconnect failed: ' + e.message);
    }
}
window.disconnectGatewayTunnel = disconnectGatewayTunnel;

async function migrateGatewayTunnel() {
    if (!confirm('This will back up the existing gateway assignment, stop its tunnel/media units, and clear the saved pairing so a new gateway can be connected. The PBX installation identity is preserved. Continue?')) return;
    const msg = document.getElementById('gwStatusMsg');
    try {
        const resp = await fetch('/api/settings/gateway-tunnel', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'migrate', confirm: 'MIGRATE' })
        });
        const data = await resp.json();
        if (data.success) {
            if (msg) {
                msg.className = 'text-xs p-2.5 rounded-lg bg-amber-500/10 text-amber-400 border border-amber-500/20 block';
                msg.textContent = data.message || 'Old gateway assignment retired. Paste the new pairing code.';
            }
            loadGatewayTunnelStatus();
        } else if (msg) {
            msg.className = 'text-xs p-2.5 rounded-lg bg-red-500/10 text-red-400 border border-red-500/20 block';
            msg.textContent = data.error || 'Migration failed';
        }
    } catch (e) {
        alert('Migration failed: ' + e.message);
    }
}
window.migrateGatewayTunnel = migrateGatewayTunnel;
