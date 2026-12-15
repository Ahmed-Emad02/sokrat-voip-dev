    // Prevent theme flickering
    (function() {
        const theme = localStorage.getItem('theme') || 'dark';
        if (theme === 'light') {
            document.documentElement.classList.add('light-theme');
            document.addEventListener('DOMContentLoaded', () => {
                document.body.classList.add('light-theme');
                updateThemeUI(true);
            });
        } else {
            document.addEventListener('DOMContentLoaded', () => {
                updateThemeUI(false);
            });
        }
    })();

    function updateThemeUI(isLight) {
        const modeLabels = document.querySelectorAll('.settings-control-subtitle[data-light-label]');
        const tracks = document.querySelectorAll('.settings-theme-switch');
        const thumbs = document.querySelectorAll('.settings-switch-thumb');

        tracks.forEach(track => {
            track.setAttribute('aria-checked', isLight ? 'false' : 'true');
            track.style.backgroundColor = '';
            track.style.borderColor = '';
            track.style.boxShadow = '';
        });

        thumbs.forEach(thumb => {
            thumb.style.transform = isLight ? 'translateX(0px)' : 'translateX(26px)';
            const glyph = thumb.querySelector('.settings-switch-thumb-glyph');
            if (glyph) {
                glyph.innerHTML = isLight 
                    ? '<circle cx="12" cy="12" r="4" fill="#fef3c7"></circle><path d="M12 2v2M12 20v2M4.93 4.93l1.42 1.42M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.42-1.42M17.66 6.34l1.41-1.41"></path>'
                    : '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" fill="#0284c7"></path>';
            }
        });

        modeLabels.forEach(modeLabel => {
            modeLabel.textContent = isLight ? modeLabel.dataset.lightLabel : modeLabel.dataset.darkLabel;
        });
    }

    function toggleTheme(e) {
        const isLight = document.body.classList.toggle('light-theme');
        document.documentElement.classList.toggle('light-theme', isLight);
        const newTheme = isLight ? 'light' : 'dark';
        try {
            localStorage.setItem('theme', newTheme);
            document.cookie = 'theme=' + newTheme + ';path=/;max-age=31536000;SameSite=Lax';
            fetch('/api/user/theme-lang', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ theme: newTheme })
            }).catch(() => {});
        } catch (_) {}
        updateThemeUI(isLight);

        if (window.pieChart) {
            location.reload();
        }
        if (window.location.pathname === '/ext-stats') {
            if (window.currentExtension) {
                window.loadStats(window.currentExtension);
            } else {
                window.loadOverview();
            }
        }
    }

    // Settings dropdown
    function initSidebarControls() {
        updateThemeUI(localStorage.getItem('theme') === 'light');

        const settingsBtn = document.getElementById('settingsBtn');
        const settingsMenu = document.getElementById('settingsMenu');
        if (settingsBtn && settingsMenu) {
            function positionMenu() {
                settingsMenu.style.width = ''; // reset to auto first
                const rect = settingsBtn.getBoundingClientRect();
                const gap = 8;
                const menuWidth = settingsMenu.offsetWidth || (settingsMenu.classList.contains('settings-menu-wide') ? 590 : 280);
                const menuHeight = settingsMenu.offsetHeight || 360;

                const isRtl = document.documentElement.dir === 'rtl';
                let left;
                if (isRtl) {
                    left = rect.right - menuWidth;
                    if (left + menuWidth > window.innerWidth - gap) {
                        left = window.innerWidth - menuWidth - gap;
                    }
                    if (left < gap) left = gap;
                } else {
                    left = rect.left;
                    if (left + menuWidth > window.innerWidth - gap) {
                        left = window.innerWidth - menuWidth - gap;
                    }
                    if (left < gap) left = gap;
                }
                settingsMenu.style.left = left + 'px';

                let top = rect.top - menuHeight - gap;
                if (top < gap) {
                    top = rect.bottom + gap;
                    if (top + menuHeight > window.innerHeight - gap) {
                        top = Math.max(gap, window.innerHeight - menuHeight - gap);
                    }
                }
                settingsMenu.style.top = top + 'px';
                settingsMenu.style.maxHeight = (window.innerHeight - 2 * gap) + 'px';
            }
            function setSettingsMenuOpen(isOpen) {
                const wasOpen = settingsMenu.classList.contains('visible');
                if (isOpen) {
                    settingsMenu.classList.add('visible');
                    settingsMenu.classList.remove('invisible', 'opacity-0', 'scale-95');
                    settingsMenu.classList.add('opacity-100', 'scale-100');
                    positionMenu();
                    if (!settingsMenu.dataset.gwLoaded && document.getElementById('gatewayTunnelBadge') && typeof window.loadGatewayTunnelStatus === 'function') {
                        settingsMenu.dataset.gwLoaded = '1';
                        window.loadGatewayTunnelStatus();
                    }
                } else {
                    settingsMenu.classList.remove('visible', 'opacity-100', 'scale-100');
                    settingsMenu.classList.add('invisible', 'opacity-0', 'scale-95');
                }
                settingsMenu.style.pointerEvents = isOpen ? 'auto' : 'none';
                settingsBtn.setAttribute('aria-expanded', String(isOpen));
                if (wasOpen !== isOpen) {
                    // Replay the launcher feedback on both open and close.
                    settingsBtn.classList.remove('settings-launcher-animating');
                    void settingsBtn.offsetWidth;
                    settingsBtn.classList.add('settings-launcher-animating');
                }
            }
            settingsBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                setSettingsMenuOpen(!settingsMenu.classList.contains('visible'));
            });
            document.addEventListener('click', () => setSettingsMenuOpen(false));
            document.addEventListener('keydown', (e) => {
                if (e.key === 'Escape' && settingsMenu.classList.contains('visible')) {
                    setSettingsMenuOpen(false);
                    settingsBtn.focus();
                }
            });
            settingsMenu.addEventListener('click', (e) => e.stopPropagation());
            settingsMenu.querySelectorAll('.settings-action').forEach(action => {
                action.addEventListener('click', () => setSettingsMenuOpen(false));
            });
            window.addEventListener('scroll', () => {
                if (settingsMenu.classList.contains('visible')) positionMenu();
            });
            window.addEventListener('resize', () => {
                if (settingsMenu.classList.contains('visible')) positionMenu();
            });
        }

        // Sidebar Collapse / Expand Toggle
        function updateCollapseButtonIcon(isCollapsed) {
            const icon = document.getElementById('collapseIcon');
            const btn = document.getElementById('toggleSidebarCollapseBtn');
            if (!icon || !btn) return;
            const isRtl = document.documentElement.dir === 'rtl';
            const expandText = (SIDEBAR_I18N.expandLink || 'Expand Sidebar');
            const collapseText = (SIDEBAR_I18N.collapseLink || 'Collapse Sidebar');
            const text = isCollapsed ? expandText : collapseText;
            btn.setAttribute('title', text);
            if (isCollapsed) {
                icon.style.transform = 'rotate(180deg)';
            } else {
                icon.style.transform = 'none';
            }
        }

        window.toggleSidebarCollapse = function() {
            const sidebar = document.getElementById('appSidebar');
            if (!sidebar) return;
            const isCollapsed = sidebar.classList.toggle('sidebar-collapsed');
            document.documentElement.classList.toggle('sidebar-collapsed', isCollapsed);
            localStorage.setItem('sidebar_collapsed', String(isCollapsed));
            updateCollapseButtonIcon(isCollapsed);

            // Defer chart and layout reflow until after the CSS transition finishes
            // so the 60fps animation runs without main-thread chart redraw stutter.
            let resized = false;
            const triggerResize = () => {
                if (resized) return;
                resized = true;
                sidebar.removeEventListener('transitionend', onTransitionEnd);
                window.dispatchEvent(new Event('resize'));
            };
            const onTransitionEnd = (e) => {
                if (e && e.target === sidebar && e.propertyName === 'width') {
                    triggerResize();
                }
            };
            sidebar.addEventListener('transitionend', onTransitionEnd);
            setTimeout(triggerResize, 280);
        };

        if (localStorage.getItem('sidebar_collapsed') === 'true') {
            const sidebar = document.getElementById('appSidebar');
            if (sidebar) sidebar.classList.add('sidebar-collapsed');
            document.documentElement.classList.add('sidebar-collapsed');
            updateCollapseButtonIcon(true);
        }

        // Mobile Sidebar Drawer Toggle & Swipe Gestures
        const sidebar = document.getElementById('appSidebar');
        const overlay = document.getElementById('sidebarOverlay');
        const isRtl = document.documentElement.dir === 'rtl';

        function isSidebarOpen() {
            return sidebar && !sidebar.classList.contains(isRtl ? 'translate-x-full' : '-translate-x-full');
        }

        function openSidebar() {
            if (sidebar && overlay) {
                sidebar.classList.remove(isRtl ? 'translate-x-full' : '-translate-x-full');
                sidebar.classList.add('translate-x-0');
                overlay.classList.remove('hidden');
                document.body.style.overflow = 'hidden';
            }
        }

        function closeSidebar() {
            if (sidebar && overlay) {
                sidebar.classList.remove('translate-x-0');
                sidebar.classList.add(isRtl ? 'translate-x-full' : '-translate-x-full');
                overlay.classList.add('hidden');
                document.body.style.overflow = '';
            }
        }

        window.openAppSidebar = openSidebar;
        window.closeAppSidebar = closeSidebar;

        if (overlay) overlay.addEventListener('click', closeSidebar);

        // Mobile Edge & Surface Swipe Gestures
        let touchStartX = 0;
        let touchStartY = 0;
        let isTrackingSwipe = false;
        let swipeMode = null;

        document.addEventListener('touchstart', function(e) {
            if (window.innerWidth >= 768) return;
            if (!e.touches || e.touches.length !== 1) return;

            touchStartX = e.touches[0].clientX;
            touchStartY = e.touches[0].clientY;
            isTrackingSwipe = true;

            const isOpen = isSidebarOpen();
            if (!isOpen) {
                // To open: touch must start near the edge (< 70px in LTR, or right edge in RTL)
                // OR touch starts on the mobile-topbar
                const isNearEdge = isRtl
                    ? (touchStartX >= window.innerWidth - 70)
                    : (touchStartX <= 70);
                const isOnTopBar = e.target.closest && e.target.closest('.mobile-topbar');

                if (isNearEdge || isOnTopBar) {
                    swipeMode = 'open';
                } else {
                    isTrackingSwipe = false;
                    swipeMode = null;
                }
            } else {
                // When open: any horizontal swipe across drawer or overlay can close it
                swipeMode = 'close';
            }
        }, { passive: true });

        document.addEventListener('touchend', function(e) {
            if (!isTrackingSwipe || !swipeMode) return;
            if (!e.changedTouches || e.changedTouches.length !== 1) return;

            const touchEndX = e.changedTouches[0].clientX;
            const touchEndY = e.changedTouches[0].clientY;
            const deltaX = touchEndX - touchStartX;
            const deltaY = touchEndY - touchStartY;

            isTrackingSwipe = false;

            // Only respond when horizontal swipe movement dominates vertical scroll
            if (Math.abs(deltaX) < 35 || Math.abs(deltaX) < Math.abs(deltaY) * 1.2) {
                swipeMode = null;
                return;
            }

            if (swipeMode === 'open') {
                if (!isRtl && deltaX > 40) {
                    openSidebar();
                } else if (isRtl && deltaX < -40) {
                    openSidebar();
                }
            } else if (swipeMode === 'close') {
                if (!isRtl && deltaX < -35) {
                    closeSidebar();
                } else if (isRtl && deltaX > 35) {
                    closeSidebar();
                }
            }

            swipeMode = null;
        }, { passive: true });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initSidebarControls);
    } else {
        initSidebarControls();
    }
