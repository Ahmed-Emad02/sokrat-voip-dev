            (function() {
                const layout = localStorage.getItem('pbx_nav_layout') || 'topbar';
                if (layout === 'topbar') {
                    document.documentElement.classList.add('config-layout-topbar');
                } else {
                    document.documentElement.classList.add('config-layout-sidebar');
                }
            })();
            function updateConfigSubCollapseButtonIcon(isCollapsed) {
                const icon = document.getElementById('configSubCollapseIcon');
                const btn = document.getElementById('toggleConfigSubSidebarBtn');
                if (!icon || !btn) return;
                const isRtl = document.documentElement.dir === 'rtl';
                const text = isCollapsed ? (isRtl ? 'توسيع القائمة' : 'Expand Sub Sidebar') : (isRtl ? 'تصغير القائمة' : 'Collapse Sub Sidebar');
                btn.setAttribute('title', text);
                if (isCollapsed) {
                    icon.style.transform = 'rotate(180deg)';
                } else {
                    icon.style.transform = 'none';
                }
            }

            window.toggleConfigSubSidebar = function() {
                const sidebar = document.getElementById('configSubSidebar');
                if (!sidebar) return;
                const isCollapsed = sidebar.classList.toggle('subsidebar-collapsed');
                document.documentElement.classList.toggle('config-subsidebar-collapsed', isCollapsed);
                localStorage.setItem('config_subsidebar_collapsed', String(isCollapsed));
                updateConfigSubCollapseButtonIcon(isCollapsed);
                window.dispatchEvent(new Event('resize'));
            };

            (function() {
                if (localStorage.getItem('config_subsidebar_collapsed') === 'true') {
                    document.getElementById('configSubSidebar')?.classList.add('subsidebar-collapsed');
                    document.documentElement.classList.add('config-subsidebar-collapsed');
                    document.addEventListener('DOMContentLoaded', function() {
                        updateConfigSubCollapseButtonIcon(true);
                    });
                }
            })();
        
