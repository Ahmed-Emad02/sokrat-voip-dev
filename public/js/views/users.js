        function toggleDongleChecklist(menuId, event) {
            if (event) event.stopPropagation();
            const menu = document.getElementById(menuId);
            if (!menu) return;
            const isHidden = menu.classList.contains('hidden');
            document.querySelectorAll('#createDongleDropdownMenu, #editDongleDropdownMenu, #createExtensionDropdownMenu, #editExtensionDropdownMenu').forEach(m => {
                if (m.id !== menuId) m.classList.add('hidden');
            });
            document.querySelectorAll('.dropdown-parent-active').forEach(el => {
                el.classList.remove('dropdown-parent-active');
            });
            if (isHidden) {
                menu.classList.remove('hidden');
                const parentCol = menu.closest('.dropdown-col-container') || menu.closest('.relative');
                if (parentCol) {
                    parentCol.classList.add('dropdown-parent-active');
                }
            } else {
                menu.classList.add('hidden');
            }
        }

        function toggleExtensionChecklist(menuId, event) {
            if (event) event.stopPropagation();
            const menu = document.getElementById(menuId);
            if (!menu) return;
            const isHidden = menu.classList.contains('hidden');
            document.querySelectorAll('#createDongleDropdownMenu, #editDongleDropdownMenu, #createExtensionDropdownMenu, #editExtensionDropdownMenu').forEach(m => {
                if (m.id !== menuId) m.classList.add('hidden');
            });
            document.querySelectorAll('.dropdown-parent-active').forEach(el => {
                el.classList.remove('dropdown-parent-active');
            });
            if (isHidden) {
                menu.classList.remove('hidden');
                const parentCol = menu.closest('.dropdown-col-container') || menu.closest('.relative');
                if (parentCol) {
                    parentCol.classList.add('dropdown-parent-active');
                }
            } else {
                menu.classList.add('hidden');
            }
        }

        document.addEventListener('click', (e) => {
            if (!e.target.closest('#createDongleDropdownMenu') && !e.target.closest('#createDongleDropdownBtn') &&
                !e.target.closest('#editDongleDropdownMenu') && !e.target.closest('#editDongleDropdownBtn') &&
                !e.target.closest('#createExtensionDropdownMenu') && !e.target.closest('#createExtensionDropdownBtn') &&
                !e.target.closest('#editExtensionDropdownMenu') && !e.target.closest('#editExtensionDropdownBtn')) {
                document.querySelectorAll('#createDongleDropdownMenu, #editDongleDropdownMenu, #createExtensionDropdownMenu, #editExtensionDropdownMenu').forEach(m => m.classList.add('hidden'));
                document.querySelectorAll('.dropdown-parent-active').forEach(el => {
                    el.classList.remove('dropdown-parent-active');
                });
            }
        });

        function handleDongleAllToggle(className, allCb) {
            if (allCb.checked) {
                document.querySelectorAll('.' + className).forEach(cb => {
                    if (cb !== allCb) cb.checked = false;
                });
            }
        }

        function handleDongleSingleToggle(className, cb) {
            if (cb.checked) {
                const allCb = document.querySelector('.' + className + 'All');
                if (allCb) allCb.checked = false;
            }
        }

        function selectAllDongles(className, selectAll) {
            const allCb = document.querySelector('.' + className + 'All');
            if (allCb) allCb.checked = selectAll;
            document.querySelectorAll('.' + className).forEach(cb => {
                if (cb !== allCb) cb.checked = false;
            });
        }

        function selectAllExtensions(className, selectAll) {
            document.querySelectorAll('.' + className).forEach(cb => {
                cb.checked = selectAll;
            });
        }

        function updateDongleSummary(className, summaryId) {
            const summaryEl = document.getElementById(summaryId);
            if (!summaryEl) return;
            const allCb = document.querySelector('.' + className + 'All');
            const isAllChecked = allCb && allCb.checked;
            const isArabic = document.documentElement.getAttribute('dir') === 'rtl';

            if (isAllChecked) {
                summaryEl.textContent = isArabic ? 'كافة الدونجلات (غير مقيد)' : 'All Dongles (Unrestricted)';
                summaryEl.className = 'truncate text-xs font-bold text-sky-400 font-mono';
            } else {
                const checked = Array.from(document.querySelectorAll('.' + className + ':checked'))
                    .filter(cb => cb.value !== 'ALL')
                    .map(cb => cb.value);
                if (checked.length === 0) {
                    summaryEl.textContent = isArabic ? '-- لم يتم تحديد دونجلات --' : '-- No Dongles Assigned --';
                    summaryEl.className = 'truncate text-xs font-semibold text-[var(--text-muted)]';
                } else if (checked.length === 1) {
                    summaryEl.textContent = checked[0];
                    summaryEl.className = 'truncate text-xs font-bold text-cyan-400 font-mono';
                } else {
                    summaryEl.textContent = checked.length + (isArabic ? ' دونجلات محددة' : ' Dongles Selected') + ' (' + checked.join(', ') + ')';
                    summaryEl.className = 'truncate text-xs font-bold text-cyan-400 font-mono';
                }
            }
            if (className === 'createDongles') {
                checkCreateDongleGsmHint();
            } else if (className === 'editDongles') {
                checkEditDongleGsmHint();
            }
        }

        function checkCreateDongleGsmHint() {
            const groupSelect = document.getElementById('createGroupId');
            const hint = document.getElementById('createDongleGsmHint');
            if (!groupSelect || !hint) return;
            const selectedOption = groupSelect.options[groupSelect.selectedIndex];
            if (!selectedOption) return;
            let perms = [];
            try {
                perms = JSON.parse(selectedOption.getAttribute('data-permissions') || '[]');
            } catch (_) {}
            const hasGsmTab = Array.isArray(perms) && perms.some(p => p === 'gsm-dongles' || (typeof p === 'string' && p.startsWith('gsm-')));
            const anyChecked = document.querySelectorAll('.createDongles:checked').length > 0;
            if (hasGsmTab && !anyChecked) {
                hint.classList.remove('hidden');
            } else {
                hint.classList.add('hidden');
            }
        }

        function checkEditDongleGsmHint() {
            const groupSelect = document.getElementById('editUserGroupId');
            const hint = document.getElementById('editDongleGsmHint');
            if (!groupSelect || !hint) return;
            const selectedOption = groupSelect.options[groupSelect.selectedIndex];
            if (!selectedOption) return;
            let perms = [];
            try {
                perms = JSON.parse(selectedOption.getAttribute('data-permissions') || '[]');
            } catch (_) {}
            const hasGsmTab = Array.isArray(perms) && perms.some(p => p === 'gsm-dongles' || (typeof p === 'string' && p.startsWith('gsm-')));
            const anyChecked = document.querySelectorAll('.editDongles:checked').length > 0;
            if (hasGsmTab && !anyChecked) {
                hint.classList.remove('hidden');
            } else {
                hint.classList.add('hidden');
            }
        }

        function updateExtensionSummary(className, summaryId) {
            const summaryEl = document.getElementById(summaryId);
            if (!summaryEl) return;
            const checked = Array.from(document.querySelectorAll('.' + className + ':checked')).map(cb => cb.value.trim()).filter(Boolean);
            const isArabic = document.documentElement.getAttribute('dir') === 'rtl';
            if (checked.length === 0) {
                summaryEl.textContent = isArabic ? '-- غير مرتبط بتحويلة (عام) --' : '-- None (Unrestricted) --';
                summaryEl.className = 'truncate text-xs font-semibold text-[var(--text-muted)]';
            } else if (checked.length === 1) {
                summaryEl.textContent = checked[0];
                summaryEl.className = 'truncate text-xs font-bold text-emerald-400 font-mono';
            } else {
                summaryEl.textContent = checked.length + (isArabic ? ' تحويلات محددة' : ' Extensions') + ' (' + checked.join(', ') + ')';
                summaryEl.className = 'truncate text-xs font-bold text-emerald-400 font-mono';
            }
        }

        function showEditUserFromBtn(btn) {
            const id = btn.getAttribute('data-userid');
            const username = btn.getAttribute('data-username');
            const email = btn.getAttribute('data-email');
            const groupId = btn.getAttribute('data-groupid');
            const tenantId = btn.getAttribute('data-tenantid');
            const extension = btn.getAttribute('data-extension');
            let rawDongles = [];
            let rawExtensions = [];
            try {
                rawDongles = JSON.parse(btn.getAttribute('data-dongles') || '[]');
            } catch (_) {}
            try {
                rawExtensions = JSON.parse(btn.getAttribute('data-extensions') || '[]');
            } catch (_) {
                if (extension) rawExtensions = extension.split(',').map(e => e.trim()).filter(Boolean);
            }
            if ((!rawExtensions || rawExtensions.length === 0) && extension) {
                rawExtensions = extension.split(',').map(e => e.trim()).filter(Boolean);
            }

            document.getElementById('editUserId').value = id;
            document.getElementById('editUsernameDisplay').value = username || ('User #' + id);
            document.getElementById('editUserEmail').value = email || '';
            document.getElementById('editUserGroupId').value = groupId || '';
            document.getElementById('editUserTenantId').value = tenantId || '';

            const extSet = new Set(rawExtensions.map(e => String(e).trim()));
            document.querySelectorAll('.editExtensions').forEach(cb => {
                cb.checked = extSet.has(cb.value.trim());
            });
            updateExtensionSummary('editExtensions', 'editExtensionSelectedSummary');

            const dongleSet = new Set(rawDongles.map(d => String(d).toLowerCase().trim()));
            const allCb = document.querySelector('.editDonglesAll');
            if (dongleSet.has('all') || dongleSet.has('*')) {
                if (allCb) allCb.checked = true;
                document.querySelectorAll('.editDongles').forEach(cb => {
                    if (cb !== allCb) cb.checked = false;
                });
            } else {
                if (allCb) allCb.checked = false;
                document.querySelectorAll('.editDongles').forEach(cb => {
                    if (cb !== allCb) cb.checked = dongleSet.has(cb.value.toLowerCase().trim());
                });
            }
            updateDongleSummary('editDongles', 'editDongleSelectedSummary');
            checkEditDongleGsmHint();
            document.getElementById('editUserModal').classList.remove('hidden');
        }
        function closeEditUserModal() {
            document.getElementById('editUserModal').classList.add('hidden');
        }
        document.getElementById('editUserModal').addEventListener('click', (e) => {
            if (e.target === e.currentTarget) closeEditUserModal();
        });

        function showChangePwFromBtn(btn) {
            const id = btn.getAttribute('data-userid');
            const username = btn.getAttribute('data-username');
            document.getElementById('pwUserId').value = id;
            document.getElementById('pwUsernameDisplay').value = username || ('User #' + id);
            document.getElementById('pwModal').classList.remove('hidden');
        }
        function showChangePw(id, username) {
            document.getElementById('pwUserId').value = id;
            document.getElementById('pwUsernameDisplay').value = username || ('User #' + id);
            document.getElementById('pwModal').classList.remove('hidden');
        }
        function closePwModal() {
            document.getElementById('pwModal').classList.add('hidden');
        }
        document.getElementById('pwModal').addEventListener('click', (e) => {
            if (e.target === e.currentTarget) closePwModal();
        });

        function filterUsersTable() {
            const input = document.getElementById('userSearchInput');
            const filter = input.value.toLowerCase().trim();
            const rows = document.querySelectorAll('#usersTable tbody tr.user-row');

            rows.forEach(row => {
                const userText = row.querySelector('.user-username-cell')?.textContent.toLowerCase() || '';
                const groupText = row.querySelector('.user-group-cell')?.textContent.toLowerCase() || '';
                const extText = row.querySelector('.user-ext-cell')?.textContent.toLowerCase() || '';
                const donglesText = row.querySelector('.user-dongles-cell')?.textContent.toLowerCase() || '';
                const emailText = row.querySelector('.user-email-cell')?.textContent.toLowerCase() || '';
                if (userText.includes(filter) || groupText.includes(filter) || extText.includes(filter) || donglesText.includes(filter) || emailText.includes(filter)) {
                    row.style.display = '';
                } else {
                    row.style.display = 'none';
                }
            });
        }

        // Alert Notification Auto-Dismissal (5 seconds)
        function dismissUserAlert(elOrBtn) {
            const alert = elOrBtn ? (elOrBtn.classList && elOrBtn.classList.contains('alert-notification') ? elOrBtn : (elOrBtn.closest ? elOrBtn.closest('.alert-notification') : null)) : document.querySelector('.alert-notification');
            if (!alert || alert._dismissing) return;
            alert._dismissing = true;
            alert.style.transition = 'opacity 500ms ease, transform 500ms ease, max-height 500ms ease, margin 500ms ease, padding 500ms ease';
            alert.style.opacity = '0';
            alert.style.transform = 'translateY(-6px)';
            alert.style.maxHeight = alert.scrollHeight + 'px';
            setTimeout(() => {
                alert.style.maxHeight = '0px';
                alert.style.paddingTop = '0px';
                alert.style.paddingBottom = '0px';
                alert.style.marginTop = '0px';
                alert.style.marginBottom = '0px';
                alert.style.borderWidth = '0px';
            }, 50);
            setTimeout(() => {
                if (alert && alert.parentNode) {
                    alert.parentNode.removeChild(alert);
                }
            }, 550);

            // Clean query parameters from URL without reloading
            try {
                const url = new URL(window.location.href);
                if (url.searchParams.has('success') || url.searchParams.has('error')) {
                    url.searchParams.delete('success');
                    url.searchParams.delete('error');
                    window.history.replaceState({}, '', url.pathname + (url.search ? url.search : '') + url.hash);
                }
            } catch (_) {}
        }
        const HIERARCHY_MAP = {
            operator: 'operator',
            call_history: 'call_history',
            gsm: 'gsm-dongles',
            campaigns: 'campaigns',
            contacts: 'contacts',
            voicemails: 'voicemails',
            storage: 'storage',
            config: 'config'
        };

        function getCategoryParentState(groupId, catId) {
            const parentKey = HIERARCHY_MAP[catId];
            if (!parentKey) return true; // not constrained
            const form = document.getElementById('group-form-' + groupId);
            if (!form) return true;
            const parentCheckbox = form.querySelector(`input[name="tabs"][value="${parentKey}"]`);
            if (!parentCheckbox) return true;
            return parentCheckbox.checked;
        }

        function updateCategoryHierarchyUI(groupId) {
            const form = document.getElementById('group-form-' + groupId);
            if (!form) return;

            Object.keys(HIERARCHY_MAP).forEach(catId => {
                const parentKey = HIERARCHY_MAP[catId];
                const parentCheckbox = form.querySelector(`input[name="tabs"][value="${parentKey}"]`);
                if (!parentCheckbox) return;

                const isParentChecked = parentCheckbox.checked;
                const catCard = document.getElementById(`cat-card-${groupId}-${catId}`);
                const lockBadge = document.getElementById(`cat-lock-badge-${groupId}-${catId}`);
                const actionCheckboxes = form.querySelectorAll(`.cat-${catId}-perm`);
                const quickActions = catCard ? catCard.querySelector('.cat-quick-actions') : null;

                if (!catCard) return;

                if (!isParentChecked) {
                    // Gray out action card and uncheck/disable sub-action checkboxes
                    catCard.classList.add('opacity-40', 'bg-zinc-900/30', 'pointer-events-none');
                    catCard.classList.remove('hover:border-[var(--border-accent)]');
                    if (lockBadge) lockBadge.classList.remove('hidden');
                    if (quickActions) quickActions.classList.add('invisible');
                    actionCheckboxes.forEach(cb => {
                        cb.disabled = true;
                    });
                } else {
                    // Enable action card
                    catCard.classList.remove('opacity-40', 'bg-zinc-900/30', 'pointer-events-none');
                    catCard.classList.add('hover:border-[var(--border-accent)]');
                    if (lockBadge) lockBadge.classList.add('hidden');
                    if (quickActions) quickActions.classList.remove('invisible');
                    actionCheckboxes.forEach(cb => {
                        cb.disabled = false;
                    });
                }
            });
        }

        function handlePermChange(groupId, changedKey) {
            updateCategoryHierarchyUI(groupId);
        }

        function toggleAllGroupPerms(groupId, enable) {
            const form = document.getElementById('group-form-' + groupId);
            if (!form) return;
            form.querySelectorAll('.group-' + groupId + '-perm').forEach(cb => {
                cb.checked = Boolean(enable);
            });
            updateCategoryHierarchyUI(groupId);
        }

        function toggleCatPerms(groupId, catId, enable) {
            if (!getCategoryParentState(groupId, catId)) return;
            const form = document.getElementById('group-form-' + groupId);
            if (!form) return;
            form.querySelectorAll(`.group-${groupId}-perm.cat-${catId}-perm`).forEach(cb => {
                if (!cb.disabled) cb.checked = Boolean(enable);
            });
        }

        // Initialize hierarchy state on page load
        document.addEventListener('DOMContentLoaded', () => {
            document.querySelectorAll('form[id^="group-form-"]').forEach(form => {
                const groupId = form.id.replace('group-form-', '');
                updateCategoryHierarchyUI(groupId);
            });
            checkCreateDongleGsmHint();
        });

        function initUserAlertTimer() {
            const alerts = document.querySelectorAll('.alert-notification');
            if (!alerts || alerts.length === 0) return;
            alerts.forEach(alert => {
                setTimeout(() => {
                    dismissUserAlert(alert);
                }, 5000);
            });
        }

        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', initUserAlertTimer);
        } else {
            initUserAlertTimer();
        }
    
