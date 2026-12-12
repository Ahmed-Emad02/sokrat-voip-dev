// Daybook top bar: keeps the navigation on one line. Links that do not fit
// move into a "More" menu at the end of the bar (priority+ pattern). Below
// 768px the sidebar is the original slide-in drawer and nothing moves.
(function () {
    const sidebar = document.getElementById('appSidebar');
    if (!sidebar) return;
    const nav = sidebar.querySelector('nav');
    if (!nav) return;
    const items = Array.from(nav.querySelectorAll(':scope > a.nav-item'));
    if (!items.length) return;

    items.forEach(a => {
        if (/bg-\[var\(--accent-color\)\]/.test(a.className)) a.setAttribute('aria-current', 'page');
    });

    const rtl = document.documentElement.dir === 'rtl';
    const more = document.createElement('div');
    more.className = 'db-more';
    more.innerHTML = '<button type="button" aria-haspopup="true" aria-expanded="false"></button><div class="db-more-menu" role="menu"></div>';
    const btn = more.firstElementChild;
    const menu = more.lastElementChild;
    btn.textContent = rtl ? 'المزيد' : 'More';
    nav.appendChild(more);

    const desktop = window.matchMedia('(min-width: 768px)');

    function layout() {
        items.forEach(a => a.classList.remove('db-overflow'));
        menu.textContent = '';
        more.hidden = true;
        more.classList.remove('has-current');
        if (!desktop.matches) return;

        const available = nav.clientWidth;
        const gap = parseFloat(getComputedStyle(nav).columnGap) || 24;
        more.hidden = false;
        const moreWidth = more.offsetWidth + gap;
        more.hidden = true;

        const widths = items.map(a => a.offsetWidth);
        const total = widths.reduce((s, w) => s + w + gap, 0) - gap;
        if (total <= available) return;

        let used = 0;
        let cut = items.length;
        for (let i = 0; i < items.length; i++) {
            const next = used + widths[i] + (i ? gap : 0);
            if (next + moreWidth > available) { cut = i; break; }
            used = next;
        }
        // Never hide the current page: swap it in at the end of the visible run.
        const currentIndex = items.findIndex(a => a.getAttribute('aria-current') === 'page');
        const overflow = items.slice(cut);
        overflow.forEach(a => {
            a.classList.add('db-overflow');
            const link = document.createElement('a');
            link.href = a.getAttribute('href');
            link.setAttribute('role', 'menuitem');
            link.textContent = (a.querySelector('.sidebar-text') || a).textContent.trim();
            if (a.getAttribute('aria-current') === 'page') {
                link.setAttribute('aria-current', 'page');
                more.classList.add('has-current');
            }
            menu.appendChild(link);
        });
        if (currentIndex >= cut && cut > 0) {
            // Show the current page in the bar as well, so you always see where you are.
            items[currentIndex].classList.remove('db-overflow');
            if (used + widths[currentIndex] + gap + moreWidth > available) {
                items[cut - 1].classList.add('db-overflow');
                const extra = document.createElement('a');
                extra.href = items[cut - 1].getAttribute('href');
                extra.setAttribute('role', 'menuitem');
                extra.textContent = (items[cut - 1].querySelector('.sidebar-text') || items[cut - 1]).textContent.trim();
                menu.insertBefore(extra, menu.firstChild);
            }
        }
        more.hidden = !menu.children.length;
    }

    function setOpen(open) {
        more.classList.toggle('open', open);
        btn.setAttribute('aria-expanded', String(open));
    }
    btn.addEventListener('click', e => { e.stopPropagation(); setOpen(!more.classList.contains('open')); });
    document.addEventListener('click', () => setOpen(false));
    document.addEventListener('keydown', e => { if (e.key === 'Escape') setOpen(false); });

    let frame = 0;
    const schedule = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(layout); };
    window.addEventListener('resize', schedule);
    if (desktop.addEventListener) desktop.addEventListener('change', schedule);
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(schedule);
    layout();
})();
